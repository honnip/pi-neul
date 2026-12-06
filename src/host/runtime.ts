import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import {
  AssistantEntry,
  Harness,
  ToolResultEntry,
  createRegistry,
  type Conversation,
  type Cursor,
  type EntryId,
  type TaskId,
  type ToolDiagnostic,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import {
  type ActivateOptions,
  ArtifactStore,
  type AskOwnerInput,
  type BoardServiceV1,
  type CallerScope,
  type ChatRecord,
  type CommandRecord,
  type CreateTaskFromChatInput,
  type CreateTaskResult,
  DecisionConflictError,
  type InstructionMode,
  type InstructionRecord,
  Ledger,
  type NeulPlugin,
  type NotificationRecord,
  PluginManager,
  type PrivacyTier,
  type ProjectRecord,
  type ProjectsServiceV1,
  type RegisterProjectInput,
  ROLE_ALLOWED_TOOLS,
  SecretStore,
  type StoredCommandRecord,
  type TaskActivityRecord,
  type TaskDiff,
  type TaskRecord,
  type TaskStatus,
  type TurnRecord,
  UNCERTAIN_WRITE_DECISION,
  canAccessTier,
  createKernelGateExtension,
  ensureStateDir,
  isProtectedPath,
  mintRef,
  tierRank,
} from "../kernel/index.ts";
import { QuestionAnsweredSignal, createBoardPlugin } from "../plugins/board/plugin.ts";
import { createFilesPlugin } from "../plugins/files/plugin.ts";
import { createProjectsPlugin, matchProjectForPath } from "../plugins/projects/plugin.ts";
import { createRefsPlugin } from "../plugins/refs/plugin.ts";
import { createSearchPlugin } from "../plugins/search/plugin.ts";
import { createShellPlugin } from "../plugins/shell/plugin.ts";
import { AuthManager, type AuthManagerOptions } from "./auth.ts";
import { ExternalCounter } from "./counter.ts";
import { CrashController, type CrashPoint } from "./crash-points.ts";
import { type ActiveCommandInfo, NeulExecutionEnv, type WritePolicy, inspectFile } from "./env.ts";
import { ModelManager } from "./models.ts";
import type { ScriptedModelHandler, ScriptedModelSpec } from "./scripted-model.ts";

export class InvalidDecisionActionError extends Error {}

export interface NeulHostOptions {
  stateDir?: string;
  cwd: string;
  scriptedModel?: ScriptedModelSpec;
  scriptedHandler?: ScriptedModelHandler;
  autoClassifyFaux?: boolean;
  privacyTier?: PrivacyTier;
  counterFile?: string;
  crashAt?: CrashPoint;
  extraPlugins?: readonly NeulPlugin[];
  grants?: ActivateOptions["grants"];
  auth?: Omit<AuthManagerOptions, "ledger" | "configDir">;
}

export interface SubmitCommandInput {
  id: string;
  scope?: string;
  type: string;
  payload: unknown;
  expectedVersion?: number | null;
}

export interface SubmitCommandResult {
  deduplicated: boolean;
  command: CommandRecord;
}

export type ResolveDecisionInput = {
  action: string;
  note?: string;
  answer?: string;
  optionId?: string;
};

type SessionIdentity = CallerScope & { workerRef: string; chatRef: string; conversationId: number };

export interface SessionInfo extends SessionIdentity {
  conversationCount: number;
  entryCount: number;
  inProcessModelCalls: number;
  counterCounts: ExternalCounter["counts"];
}

export interface NormalizedChatMessage {
  readonly entryId: number;
  readonly kind: "user" | "assistant" | "tool_result" | "decision" | "task_report";
  readonly text: string;
  readonly data?: unknown;
  readonly toolName?: string;
  readonly isError?: boolean;
  readonly toolCalls?: readonly { readonly id: string; readonly name: string; readonly arguments: unknown }[];
}

export interface SendChatMessageInput {
  readonly content: string;
  readonly mode?: InstructionMode;
  readonly targetTurnRef?: string;
  readonly clientRequestId?: string;
  readonly wait?: boolean;
}

export interface SendChatMessageResult {
  readonly ok: boolean;
  readonly chat: ChatRecord;
  readonly turnRef: string | null;
  readonly missed: boolean;
  readonly instruction: InstructionRecord;
  readonly answerText?: string;
  readonly error?: string;
}

export interface CreateTaskApiInput {
  readonly projectRef: string;
  readonly title: string;
  readonly prompt: string;
  readonly originKind?: "board" | "chat";
  readonly originChatRef?: string;
  readonly confirmTierEscalation?: boolean;
  readonly allowDuplicate?: boolean;
  readonly autoStart?: boolean;
  readonly wait?: boolean;
}

function loadRoleInstructions(roleName: "principal" | "lead"): string {
  const hostDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(hostDir, "..", "..", "roles", `${roleName}.md`),
    path.resolve(process.cwd(), "roles", `${roleName}.md`),
  ];
  for (const filePath of candidates) {
    try {
      if (fs.existsSync(filePath)) {
        const text = fs.readFileSync(filePath, "utf8").trim();
        if (text) return text;
      }
    } catch {
      // Fallback below if unreadable
    }
  }
  return roleName === "principal"
    ? "You are Neul's principal conversation worker in the owner's home directory."
    : "You are a Neul task lead operating inside an isolated task worktree.";
}

function promptText(payload: unknown): string {
  if (typeof payload === "string") return payload;
  if (payload && typeof payload === "object") {
    for (const key of ["prompt", "content", "instruction", "message"]) {
      const text = (payload as Record<string, unknown>)[key];
      if (typeof text === "string") return text;
    }
  }
  return JSON.stringify(payload);
}

async function readConversationEntries(
  conv: Conversation,
  lastId?: EntryId,
  maxEntryId?: EntryId,
): Promise<{
  output: {
    answerText: string;
    toolResults: {
      toolName: string;
      isError: boolean;
      diagnostics: readonly ToolDiagnostic[];
      text: string;
      artifactRefs: string[];
    }[];
  };
  incompleteBash: boolean;
  normalized: NormalizedChatMessage[];
}> {
  const answer: string[] = [];
  const pendingBash = new Set<string>();
  const toolResults: {
    toolName: string;
    isError: boolean;
    diagnostics: readonly ToolDiagnostic[];
    text: string;
    artifactRefs: string[];
  }[] = [];
  const normalized: NormalizedChatMessage[] = [];

  let cursor: Cursor | undefined;
  do {
    const page = await conv.entries(
      { order: "ascending", maxEntryId, minEntryId: lastId !== undefined ? ((lastId + 1) as EntryId) : undefined },
      128,
      cursor,
      context,
    );
    for (const entry of page.items) {
      const entryId = Number(entry.id);
      if (entry.kind === "neul.decision" || entry.kind === "neul.task_report") {
        const data = (entry.data ?? {}) as Record<string, unknown>;
        normalized.push({
          entryId,
          kind: entry.kind === "neul.task_report" ? "task_report" : "decision",
          text:
            entry.kind === "neul.task_report"
              ? String(data["message"] ?? data["summary"] ?? `Task ${String(data["taskRef"] ?? "")}: ${String(data["status"] ?? "")}`)
              : `Decision ${String(data["decisionRef"] ?? "")}`,
          data,
        });
      }
      for (const message of entry.model ?? []) {
        if (message.role === "user") {
          const text =
            typeof message.content === "string"
              ? message.content
              : message.content
                  .filter((b) => b.type === "text")
                  .map((b) => b.text)
                  .join("\n");
          normalized.push({ entryId, kind: "user", text });
        } else if (AssistantEntry.is(entry) && message.role === "assistant") {
          const parts: string[] = [];
          const calls: { id: string; name: string; arguments: unknown }[] = [];
          for (const block of message.content) {
            if (block.type === "text") {
              answer.push(block.text);
              parts.push(block.text);
            } else if (block.type === "toolCall") {
              calls.push({ id: block.id, name: block.name, arguments: block.arguments });
              if (block.name === "bash") pendingBash.add(block.id);
            }
          }
          normalized.push({
            entryId,
            kind: "assistant",
            text: parts.join("\n"),
            ...(calls.length > 0 ? { toolCalls: calls } : {}),
          });
        } else if (ToolResultEntry.is(entry) && message.role === "toolResult") {
          pendingBash.delete(message.toolCallId);
          const diagnostics = entry.data?.diagnostics ?? [];
          const text = message.content
            .filter((b) => b.type === "text")
            .map((b) => b.text)
            .join("\n");
          const refs = diagnostics
            .filter((d) => d.code === "artifact_ref")
            .map((d) => d.message)
            .join("\n")
            .match(/artifact:[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}/gi);
          toolResults.push({
            toolName: message.toolName,
            isError: message.isError,
            diagnostics,
            text,
            artifactRefs: [...new Set(refs)],
          });
          normalized.push({
            entryId,
            kind: "tool_result",
            toolName: message.toolName,
            isError: message.isError,
            text,
          });
        }
      }
    }
    cursor = page.next;
  } while (cursor);

  return {
    output: { answerText: answer.join("\n"), toolResults },
    incompleteBash: pendingBash.size > 0,
    normalized,
  };
}

async function openRuntime(options: NeulHostOptions, boardBridge: { service?: BoardServiceV1; emitEvents?: () => Promise<void> }) {
  const statePaths = ensureStateDir(options.stateDir);
  const ledger = Ledger.open(statePaths.ledgerDbPath);
  let harness: Harness | undefined;
  try {
    const secretStore = new SecretStore(statePaths.secretsDir, statePaths.configDir);
    const artifacts = new ArtifactStore(statePaths.artifactsDir, ledger, secretStore.redactText);
    const counter = new ExternalCounter(options.counterFile);
    const crashController = new CrashController(options.crashAt);
    const modelManager = new ModelManager({
      statePaths,
      ledger,
      secretStore,
      scriptedModel: options.scriptedModel,
      scriptedHandler: options.scriptedHandler,
      autoClassifyFaux: options.autoClassifyFaux,
      counter,
    });
    const authManager = new AuthManager({
      ledger,
      configDir: statePaths.configDir,
      ...options.auth,
    });
    const active = new Map<number, ActiveCommandInfo>();
    const writeTool = new AsyncLocalStorage<"read" | "edit" | "write">();
    const pluginManager = new PluginManager();

    const resolveCallerScope = (id: number, forToolGate = false) => {
      const ws = ledger.getWorkerSessionByConversationId(id);
      const chat = ledger.getChatByConversationId(id);
      const task = ledger.getTaskByConversationId(id);
      const activeInfo = active.get(id);
      const baseScope = activeInfo?.scope ?? task?.taskRef ?? chat?.chatRef ?? ws?.scope;
      if (!baseScope) return undefined;
      const privacyTier = task?.privacyTier ?? chat?.privacyTier ?? ws?.privacyTier ?? "public";
      const cwd = task?.worktreePath ?? chat?.cwd ?? options.cwd;
      const role = task ? ("lead" as const) : chat || ws ? ("principal" as const) : undefined;
      const allowedScopes = task
        ? [task.taskRef, task.projectRef]
        : [
            baseScope,
            "board",
            "projects",
            ...ledger.listProjects().map((p) => p.projectRef),
            ...ledger.listTasks().map((t) => t.taskRef),
          ];

      return {
        scope: baseScope,
        privacyTier,
        allowedScopes,
        ...(forToolGate ? { cwd } : {}),
        ...(forToolGate && !(options.extraPlugins && options.extraPlugins.length > 0) && role ? { role } : {}),
        ...(forToolGate && task?.worktreePath ? { writeRoot: task.worktreePath, forbidManagedWrites: false } : {}),
        ...(forToolGate && !task ? { writeRoot: cwd, forbidManagedWrites: true } : {}),
        ...(forToolGate
          ? {
              checkReadPathTier: (targetPath: string, convCwd: string) => {
                const matched = matchProjectForPath(targetPath, convCwd, ledger.listProjects(), statePaths);
                if (!matched) return { allowed: true };
                if (canAccessTier(privacyTier, matched.privacyTier)) return { allowed: true };
                return {
                  allowed: false,
                  requiredTier: matched.privacyTier,
                  projectRef: matched.projectRef,
                  reason: `Privacy tier check failed: ${matched.projectRef} (${matched.privacyTier}) cannot be read from ${privacyTier} scope. Raise the chat's privacy tier first.`,
                };
              },
            }
          : {}),
      };
    };

    const resolveRefWithExcerpt = (rawRef: string, callerScope: CallerScope) =>
      ledger.resolveRef(rawRef, callerScope, (ref) => {
        if (!ref.startsWith("artifact:")) return undefined;
        try {
          return artifacts.readExcerpt(ref);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
          throw error;
        }
      });

    const boardProxy: BoardServiceV1 = {
      createTaskFromChat: (input) => {
        if (!boardBridge.service) throw new Error("Board service not initialized.");
        return boardBridge.service.createTaskFromChat(input);
      },
      instructTask: (input) => {
        if (!boardBridge.service) throw new Error("Board service not initialized.");
        return boardBridge.service.instructTask(input);
      },
      openQuestion: (input) => {
        if (!boardBridge.service) throw new Error("Board service not initialized.");
        return boardBridge.service.openQuestion(input);
      },
      getQuestionResolution: (decisionRef) => {
        if (!boardBridge.service) throw new Error("Board service not initialized.");
        return boardBridge.service.getQuestionResolution(decisionRef);
      },
      listTasks: (filter) => {
        if (!boardBridge.service) throw new Error("Board service not initialized.");
        return boardBridge.service.listTasks(filter);
      },
      getTask: (taskRef) => {
        if (!boardBridge.service) throw new Error("Board service not initialized.");
        return boardBridge.service.getTask(taskRef);
      },
    };

    const getSimpleScope = (id: number) => {
      const s = resolveCallerScope(id, false);
      return s ? { scope: s.scope, privacyTier: s.privacyTier, allowedScopes: s.allowedScopes } : undefined;
    };

    await pluginManager.activate(
      [
        createFilesPlugin({
          artifacts,
          getScope: getSimpleScope,
          wrapExecute: (name, _id, run) => writeTool.run(name, run),
        }),
        createShellPlugin({
          artifacts,
          getScope: getSimpleScope,
          onBeforeExec: () => counter.record("bash"),
        }),
        createSearchPlugin({
          artifacts,
          statePaths,
          getConversationScope: (id) => resolveCallerScope(id, true),
          redact: secretStore.redactText,
        }),
        createRefsPlugin({
          getCallerScope: (id) => resolveCallerScope(id, false),
          resolveRef: resolveRefWithExcerpt,
          redact: secretStore.redactText,
        }),
        createProjectsPlugin({ ledger, statePaths, secretStore, getGitIdentity: () => modelManager.getSettings().gitIdentity }),
        createBoardPlugin({ service: boardProxy, getCallerScope: (id) => resolveCallerScope(id, false) }),
        ...(options.extraPlugins ?? []),
      ],
      {
        grants: {
          "neul-files": ["fs.read", "fs.write"],
          "neul-shell": ["process.spawn"],
          "neul-search": ["fs.read"],
          "neul-projects": ["fs.read", "fs.write", "process.spawn"],
          ...options.grants,
        },
      },
    );

    const registry = createRegistry();
    registry.install(
      createKernelGateExtension({
        statePaths,
        ledger,
        pluginManager,
        redact: secretStore.redactText,
        getConversationScope: (id) => resolveCallerScope(id, true),
      }),
    );

    const installedExtensions = pluginManager.buildPiExtensions();
    for (const extension of installedExtensions) registry.install(extension);
    const allTools = installedExtensions.flatMap((ext) => ext.tools ?? []);
    const extraToolNames = new Set(
      installedExtensions
        .filter((ext) =>
          (options.extraPlugins ?? []).some((extra) => extra.manifest.name === ext.name),
        )
        .flatMap((ext) => (ext.tools ?? []).map((t) => t.name)),
    );
    const principalTools: ToolRegistration[] = allTools.filter(
      (t) => ROLE_ALLOWED_TOOLS.principal.includes(t.name) || extraToolNames.has(t.name),
    );
    const leadTools: ToolRegistration[] = allTools.filter(
      (t) => ROLE_ALLOWED_TOOLS.lead.includes(t.name) || extraToolNames.has(t.name),
    );

    const getWritePolicy = (conversationId: number): WritePolicy => {
      const task = ledger.getTaskByConversationId(conversationId);
      if (task?.worktreePath) {
        return { writeRoot: task.worktreePath, forbidManagedWrites: false };
      }
      const chat = ledger.getChatByConversationId(conversationId);
      return { writeRoot: chat?.cwd ?? options.cwd, forbidManagedWrites: true };
    };

    const storage = await openNodeSqliteStorage(statePaths.sessionsDbPath);
    harness = await Harness.open(
      storage,
      {
        models: () => modelManager.models,
        registry,
        env: (target) =>
          new NeulExecutionEnv({
            cwd: target.cwd ?? options.cwd,
            statePaths,
            ledger,
            conversationId: target.conversationId,
            getActiveCommand: (id) => active.get(id),
            getActiveWriteOp: () => (writeTool.getStore() === "edit" ? "edit" : "write"),
            getWritePolicy,
            counter,
            crashController,
          }),
      },
      context,
    );

    const principalInstructions = loadRoleInstructions("principal");
    const leadInstructions = loadRoleInstructions("lead");
    const initialModel = modelManager.scriptedModelRef;
    const root = await harness.root(context, {
      agent: {
        ...(initialModel !== undefined ? { model: initialModel } : {}),
        cwd: options.cwd,
        instructions: principalInstructions,
        tools: principalTools,
      },
    });
    let record = ledger.getPrimaryWorkerSession();
    if (record && record.conversationId !== root.id) throw new Error("Primary session conversation mismatch");
    if (!record) {
      const chatRef = mintRef("chat");
      const privacyTier = options.privacyTier ?? "public";
      ledger.registerRef({ ref: chatRef, scope: chatRef, privacyTier });
      record = ledger.getOrCreateWorkerSession({
        scope: chatRef,
        role: "principal",
        privacyTier,
        primary: true,
        conversationId: root.id,
      });
    }
    ledger.upsertChat({
      chatRef: record.scope,
      title: "Main chat",
      privacyTier: record.privacyTier,
      cwd: options.cwd,
      conversationId: root.id,
      workerSessionRef: record.workerRef,
    });
    const session = {
      workerRef: record.workerRef,
      chatRef: record.scope,
      conversationId: root.id,
      scope: record.scope,
      privacyTier: record.privacyTier,
    };
    const projectsService = pluginManager.getService<ProjectsServiceV1>("projects@1");
    if (!projectsService) throw new Error("projects@1 service missing after plugin activation");

    return {
      ledger,
      artifacts,
      secretStore,
      modelManager,
      authManager,
      active,
      harness,
      root,
      session,
      counter,
      crashController,
      storage,
      statePaths,
      cwd: options.cwd,
      pluginManager,
      projectsService,
      principalTools,
      leadTools,
      principalInstructions,
      leadInstructions,
    };
  } catch (error) {
    try {
      await harness?.close(context);
    } finally {
      ledger.close();
    }
    throw error;
  }
}

export class NeulHost {
  readonly #runtime: Awaited<ReturnType<typeof openRuntime>>;
  readonly #scopeQueues = new Map<string, Promise<void>>();
  readonly #chatDrainActive = new Set<string>();
  readonly #chatRunners = new Map<string, Promise<void>>();
  readonly #taskRunners = new Map<string, Promise<void>>();
  #lastEmittedSeq = 0;

  private async emitEvents() {
    for (;;) {
      const events = this.ledger.listEvents({ afterSeq: this.#lastEmittedSeq });
      if (!events.length) return;
      for (const event of events) {
        await this.#runtime.pluginManager.emitEvent(event, { privacyTier: this.session.privacyTier });
        this.#lastEmittedSeq = event.seq;
      }
    }
  }

  private enqueueScope<T>(scope: string, work: () => Promise<T>): Promise<T> {
    const prev = this.#scopeQueues.get(scope) ?? Promise.resolve();
    const pending = prev.then(work, work);
    const tail = pending.then(() => {}, () => {});
    this.#scopeQueues.set(scope, tail);
    void tail.then(() => {
      if (this.#scopeQueues.get(scope) === tail) {
        this.#scopeQueues.delete(scope);
      }
    });
    return pending;
  }

  private constructor(runtime: Awaited<ReturnType<typeof openRuntime>>) {
    this.#runtime = runtime;
    for (;;) {
      const events = this.ledger.listEvents({ afterSeq: this.#lastEmittedSeq });
      if (!events.length) break;
      this.#lastEmittedSeq = events[events.length - 1]!.seq;
    }
  }

  get ledger() {
    return this.#runtime.ledger;
  }
  get session() {
    return this.#runtime.session;
  }
  get statePaths() {
    return this.#runtime.statePaths;
  }
  get secrets() {
    return this.#runtime.secretStore;
  }
  get auth() {
    return this.#runtime.authManager;
  }
  get models() {
    return this.#runtime.modelManager;
  }
  get projects() {
    return this.#runtime.projectsService;
  }
  get inProcessModelCalls() {
    return this.#runtime.modelManager.getInProcessCallCount();
  }

  static async open(options: NeulHostOptions) {
    const boardBridge: { service?: BoardServiceV1; emitEvents?: () => Promise<void> } = {};
    const host = new NeulHost(await openRuntime(options, boardBridge));
    boardBridge.service = host.#createBoardService();
    boardBridge.emitEvents = () => host.emitEvents();
    try {
      await host.reconcileOnRestart();
      return host;
    } catch (error) {
      await host.close();
      throw error;
    }
  }

  #createBoardService(): BoardServiceV1 {
    return {
      createTaskFromChat: async (input: CreateTaskFromChatInput): Promise<CreateTaskResult> => {
        const result = await this.createTask({ ...input, autoStart: true });
        return result;
      },
      instructTask: async (input) => {
        const res = await this.instructTask(input.taskRef, {
          mode: input.mode,
          message: input.message,
          ...(input.targetTurnRef ? { targetTurnRef: input.targetTurnRef } : {}),
        });
        return {
          ok: res.ok,
          task: this.ledger.getTask(input.taskRef) ?? null,
          instruction: res.instruction,
          ...(res.error ? { error: res.error } : {}),
        };
      },
      openQuestion: async (input: AskOwnerInput) => {
        const current = this.ledger.getTask(input.taskRef ?? input.scopeRef);
        const privacyTier = current?.privacyTier ?? this.ledger.getChat(input.scopeRef)?.privacyTier ?? this.session.privacyTier;
        const opened = this.ledger.openQuestionDecision({
          scopeRef: input.scopeRef,
          subjectRef: input.taskRef ?? input.scopeRef,
          privacyTier,
          question: input.question,
          options: input.options,
          allowFreeform: input.allowFreeform,
          toolCallId: input.toolCallId,
          piTaskId: input.piTaskId,
          commandId: input.toolCallId ? `ask_owner:${input.toolCallId}` : undefined,
        });
        if (input.taskRef) {
          this.ledger.appendTaskActivity(input.taskRef, "question_asked", input.question, {
            decisionRef: opened.decision.ref,
            options: input.options ?? [],
          });
        }
        await this.emitEvents();
        return {
          decisionRef: opened.decision.ref,
          notificationRef: opened.notification.notificationRef,
          status: "open" as const,
        };
      },
      getQuestionResolution: async (decisionRef: string) => {
        const dec = this.ledger.getDecision(decisionRef);
        if (!dec) return null;
        return {
          status: dec.status,
          resolution:
            dec.resolution && typeof dec.resolution === "object" && !Array.isArray(dec.resolution)
              ? (dec.resolution as Record<string, unknown>)
              : null,
        };
      },
      listTasks: async (filter) => this.ledger.listTasks(filter),
      getTask: async (taskRef) => this.ledger.getTask(taskRef) ?? null,
    };
  }

  private async getConversationForScope(scopeRef: string): Promise<Conversation | undefined> {
    if (scopeRef === this.session.chatRef) return this.#runtime.root;
    const chat = this.ledger.getChat(scopeRef);
    if (chat) return this.#runtime.harness.conversation(chat.conversationId as never, context);
    const task = this.ledger.getTask(scopeRef);
    if (task?.conversationId) return this.#runtime.harness.conversation(task.conversationId as never, context);
    return undefined;
  }

  private async reconcileOnRestart() {
    const { storage, root, statePaths, cwd, active } = this.#runtime;
    const primaryRef = this.session.chatRef;
    const retry: StoredCommandRecord[] = [];
    let abortUnsettled = false;
    for (const cmd of this.ledger.listCommandsByStatus("dispatched")) {
      const conv = (await this.getConversationForScope(cmd.scope)) ?? root;
      const targetRef = cmd.scope;
      const intents = this.ledger.listWriteIntents({ commandScope: cmd.scope, commandId: cmd.id });
      const observedStates = intents.map((intent) => {
        try {
          const guard = isProtectedPath(intent.path, cwd, statePaths, "read");
          if (guard.protected) return { path: intent.path, error: "EACCES" };
          const observed = inspectFile(guard.resolvedPath, 1024);
          return {
            path: intent.path,
            exists: true,
            observedHash: observed.hash,
            matchesBeforeHash: observed.hash === intent.beforeHash,
            matchesExpectedHash: observed.hash === intent.expectedAfterHash,
            excerpt: observed.excerpt.toString("utf8"),
          };
        } catch (error) {
          return { path: intent.path, error: (error as NodeJS.ErrnoException).code ?? "EIO" };
        }
      });
      const sub = await storage.submissionByRequest(conv.id, JSON.stringify([cmd.scope, cmd.id]), context);
      const transcript =
        !intents.length && sub?.type === "input" && sub.entry !== undefined
          ? await readConversationEntries(conv, sub.entry, sub.answer)
          : undefined;
      if (intents.length || transcript?.incompleteBash) {
        const tier =
          this.ledger.getTask(cmd.scope)?.privacyTier ??
          this.ledger.getChat(cmd.scope)?.privacyTier ??
          this.session.privacyTier;
        this.ledger.markUncertainAndOpenDecision({
          scope: cmd.scope,
          id: cmd.id,
          ref: targetRef,
          decisionKind: UNCERTAIN_WRITE_DECISION,
          details: { commandType: cmd.type, payload: cmd.payload, intents, observedStates },
          privacyTier: tier,
        });
        if (sub?.status === "placed") active.set(conv.id, { scope: cmd.scope, id: cmd.id, ref: targetRef });
      } else if (sub?.status === "done") {
        this.ledger.completeCommand(cmd.scope, cmd.id, targetRef, { status: "done", ...transcript?.output });
      } else if (!sub) {
        retry.push(cmd);
      } else {
        if (sub.status === "placed" || sub.status === "queued") abortUnsettled = true;
        this.ledger.failCommand(cmd.scope, cmd.id, targetRef, { status: sub.status });
      }
      await this.emitEvents();
    }
    try {
      if (abortUnsettled) await root.abort(context);
      this.#runtime.harness.resume();
      await this.#runtime.harness.waitForIdle(context);
    } finally {
      active.clear();
    }
    for (const cmd of [...retry, ...this.ledger.listCommandsByStatus("recorded")]) {
      if (
        (cmd.scope === primaryRef || cmd.scope.startsWith("chat:") || !cmd.scope.includes(":")) &&
        !this.ledger.hasOpenDecisionForScope(cmd.scope, UNCERTAIN_WRITE_DECISION) &&
        cmd.type !== "chat.turn" &&
        cmd.type !== "task.turn"
      ) {
        await this.executeDispatchedCommand(cmd);
      }
    }
  }

  private async executeDispatchedCommand(cmd: StoredCommandRecord) {
    const { active, root, session, ledger, modelManager } = this.#runtime;
    const chat = ledger.getChat(cmd.scope);
    const tier = chat?.privacyTier ?? session.privacyTier;
    const ref = chat?.chatRef ?? session.chatRef;
    const conv = (chat ? await this.getConversationForScope(chat.chatRef) : undefined) ?? root;

    const resolvedModel = await modelManager.resolveModelForTier(tier);
    if (!resolvedModel.ok) {
      ledger.appendEvent({
        type: "model.denied",
        ref,
        commandId: cmd.id,
        data: {
          scope: cmd.scope,
          code: resolvedModel.code,
          reason: resolvedModel.message,
          requiredTier: resolvedModel.requiredTier,
          settingsPath: resolvedModel.settingsPath,
        },
      });
      const failed = ledger.failCommand(cmd.scope, cmd.id, ref, {
        status: "no_eligible_model",
        code: resolvedModel.code,
        reason: resolvedModel.message,
        requiredTier: resolvedModel.requiredTier,
        settingsPath: resolvedModel.settingsPath,
      });
      await this.emitEvents();
      return failed;
    }
    active.set(conv.id, { id: cmd.id, scope: cmd.scope, ref });
    try {
      const currentAgent = await conv.agent(context);
      if (
        currentAgent.model?.provider !== resolvedModel.modelRef.provider ||
        currentAgent.model?.modelId !== resolvedModel.modelRef.modelId
      ) {
        await conv.configure({ model: resolvedModel.modelRef }, context);
      }
      ledger.markDispatched(cmd.scope, cmd.id, ref, { type: cmd.type });
      await this.emitEvents();
      const before = await conv.entries({}, 1, undefined, context);
      const sub = await conv.submit(
        { type: "input", content: promptText(cmd.payload), requestId: JSON.stringify([cmd.scope, cmd.id]) },
        context,
      );
      const settled = await sub.wait(context);
      const { output } = await readConversationEntries(conv, before.items[0]?.id);
      const current = ledger.getCommand(cmd.scope, cmd.id)!;
      if (current.status === "uncertain") return current;
      if (settled.status === "done") return ledger.completeCommand(cmd.scope, cmd.id, ref, { status: "done", ...output });
      return ledger.failCommand(cmd.scope, cmd.id, ref, {
        status: settled.status,
        reason: settled.reason,
        toolResults: output.toolResults,
      });
    } catch (error) {
      const current = ledger.getCommand(cmd.scope, cmd.id)!;
      if (current.status !== "dispatched") return current;
      const intents = ledger.listWriteIntents({ commandScope: cmd.scope, commandId: cmd.id });
      if (intents.length === 0) return ledger.failCommand(cmd.scope, cmd.id, ref, { reason: String(error) });
      ledger.markUncertainAndOpenDecision({
        scope: cmd.scope,
        id: cmd.id,
        ref,
        decisionKind: UNCERTAIN_WRITE_DECISION,
        privacyTier: tier,
        details: { commandType: cmd.type, payload: cmd.payload, intents, reason: String(error) },
      });
      return ledger.getCommand(cmd.scope, cmd.id)!;
    } finally {
      active.delete(conv.id);
      await this.emitEvents();
    }
  }

  async submitCommand(input: SubmitCommandInput): Promise<SubmitCommandResult> {
    const scope = input.scope ?? this.session.chatRef;
    const rec = this.ledger.recordCommand({ ...input, scope, expectedVersion: input.expectedVersion ?? null, ref: scope });
    if (rec.outcome === "deduplicated") return { deduplicated: true, command: rec.command };
    const blocked = this.ledger.hasOpenDecisionForScope(scope, UNCERTAIN_WRITE_DECISION);
    return this.enqueueScope(scope, async () => {
      await this.emitEvents();
      if (blocked || this.ledger.hasOpenDecisionForScope(scope, UNCERTAIN_WRITE_DECISION)) {
        return { deduplicated: false, command: rec.command };
      }
      this.#runtime.crashController.hit("after_intent_before_dispatch");
      const stored = this.ledger.getCommand(scope, input.id)!;
      const command = await this.executeDispatchedCommand(stored);
      this.#runtime.crashController.hit("after_result_before_reply");
      return { deduplicated: false, command };
    });
  }

  // -- projects -----------------------------------------------------------------------------------------------

  async registerProject(input: RegisterProjectInput): Promise<ProjectRecord> {
    const project = await this.#runtime.projectsService.registerProject(input);
    await this.emitEvents();
    return project;
  }

  listProjects(): readonly ProjectRecord[] {
    return this.ledger.listProjects();
  }

  getProject(projectRef: string): ProjectRecord | undefined {
    return this.ledger.getProject(projectRef);
  }

  async syncProject(projectRef: string): Promise<ProjectRecord> {
    try {
      const synced = await this.#runtime.projectsService.syncProject(projectRef);
      return synced;
    } finally {
      await this.emitEvents();
    }
  }

  // -- multi-principal chats & Queue/Steer -------------------------------------------------------------------

  async createChat(input: { title?: string; privacyTier?: PrivacyTier } = {}): Promise<ChatRecord> {
    const privacyTier = input.privacyTier ?? "public";
    const title = input.title?.trim() || `Chat ${this.ledger.listChats({ includeArchived: true }).length + 1}`;
    const chatRef = mintRef("chat");
    const conv = await this.#runtime.harness.createConversation(
      {
        ownership: { kind: "ownerless" },
        agent: {
          ...(this.models.scriptedModelRef ? { model: this.models.scriptedModelRef } : {}),
          cwd: this.#runtime.cwd,
          instructions: this.#runtime.principalInstructions,
          tools: this.#runtime.principalTools,
        },
      },
      context,
    );
    const ws = this.ledger.getOrCreateWorkerSession({
      scope: chatRef,
      role: "principal",
      privacyTier,
      conversationId: conv.id,
    });
    const chat = this.ledger.upsertChat({
      chatRef,
      title,
      privacyTier,
      cwd: this.#runtime.cwd,
      conversationId: conv.id,
      workerSessionRef: ws.workerRef,
    });
    await this.emitEvents();
    return chat;
  }

  listChats(options?: { includeArchived?: boolean }): ChatRecord[] {
    return this.ledger.listChats(options);
  }

  getChat(chatRef: string): ChatRecord | undefined {
    return this.ledger.getChat(chatRef);
  }

  async updateChat(chatRef: string, patch: { title?: string; archived?: boolean }): Promise<ChatRecord> {
    const updated = this.ledger.updateChat(chatRef, {
      ...(patch.title !== undefined ? { title: patch.title.trim() || "Chat" } : {}),
      ...(patch.archived !== undefined ? { archivedAt: patch.archived ? new Date().toISOString() : null } : {}),
    });
    await this.emitEvents();
    return updated;
  }

  async raiseChatPrivacyTier(chatRef: string, targetTier: PrivacyTier): Promise<ChatRecord> {
    const updated = this.ledger.raiseChatPrivacyTier(chatRef, targetTier);
    await this.emitEvents();
    return updated;
  }

  async listChatEntries(chatRef: string): Promise<{
    chat: ChatRecord;
    messages: NormalizedChatMessage[];
    turns: TurnRecord[];
    instructions: InstructionRecord[];
  }> {
    const chat = this.ledger.getChat(chatRef);
    if (!chat) throw new Error(`Unknown chat ${chatRef}`);
    const conv = await this.getConversationForScope(chatRef);
    if (!conv) throw new Error(`Missing conversation for chat ${chatRef}`);
    const { normalized } = await readConversationEntries(conv);
    return {
      chat,
      messages: normalized,
      turns: this.ledger.listTurns(chatRef),
      instructions: this.ledger.listInstructions(chatRef),
    };
  }

  private async runSinglePrincipalInstruction(chatRef: string, inst: InstructionRecord, preAllocatedTurnRef?: string) {
    const conv = await this.getConversationForScope(chatRef);
    if (!conv) throw new Error(`Missing conversation for chat ${chatRef}`);
    const chat = this.ledger.getChat(chatRef);
    if (!chat) throw new Error(`Unknown chat ${chatRef}`);

    const turnRef = preAllocatedTurnRef ?? `turn:${crypto.randomUUID()}`;
    const existingTurn = this.ledger.getTurn(turnRef);
    if (!existingTurn) {
      this.ledger.createTurn({
        turnRef,
        chatRef,
        scopeRef: chatRef,
        conversationId: conv.id,
        prompt: inst.content,
      });
    }
    this.ledger.updateChat(chatRef, { activeTurnRef: turnRef });
    this.ledger.recordCommand({
      id: turnRef,
      scope: chatRef,
      type: "chat.turn",
      payload: { instructionRef: inst.instructionRef, content: inst.content },
      expectedVersion: null,
      ref: chatRef,
    });
    await this.emitEvents();

    const resolvedModel = await this.models.resolveModelForTier(chat.privacyTier);
    if (!resolvedModel.ok) {
      this.ledger.appendEvent({
        type: "model.denied",
        ref: chatRef,
        commandId: turnRef,
        data: {
          scope: chatRef,
          code: resolvedModel.code,
          reason: resolvedModel.message,
          requiredTier: resolvedModel.requiredTier,
          settingsPath: resolvedModel.settingsPath,
        },
      });
      this.ledger.failCommand(chatRef, turnRef, chatRef, {
        status: "no_eligible_model",
        code: resolvedModel.code,
        reason: resolvedModel.message,
      });
      this.ledger.updateTurn(turnRef, {
        status: "failed",
        error: resolvedModel.message,
        completedAt: new Date().toISOString(),
      });
      this.ledger.updateInstruction(inst.instructionRef, { status: "failed", reason: resolvedModel.message });
      this.ledger.updateChat(chatRef, { activeTurnRef: null });
      await this.emitEvents();
      return { ok: false, turnRef, answerText: undefined, error: resolvedModel.message };
    }

    this.#runtime.active.set(conv.id, { scope: chatRef, id: turnRef, ref: chatRef });
    try {
      const currentAgent = await conv.agent(context);
      if (
        currentAgent.model?.provider !== resolvedModel.modelRef.provider ||
        currentAgent.model?.modelId !== resolvedModel.modelRef.modelId
      ) {
        await conv.configure({ model: resolvedModel.modelRef }, context);
      }
      this.ledger.markDispatched(chatRef, turnRef, chatRef, { instructionRef: inst.instructionRef });
      const before = await conv.entries({}, 1, undefined, context);
      const sub = await conv.submit(
        { type: "input", content: inst.content, requestId: JSON.stringify([chatRef, turnRef]) },
        context,
      );
      this.ledger.updateTurn(turnRef, { submissionId: sub.id });
      this.ledger.updateInstruction(inst.instructionRef, { status: "dispatched", submissionId: sub.id });
      await this.emitEvents();

      const settled = await sub.wait(context);
      const { output } = await readConversationEntries(conv, before.items[0]?.id);
      const cmd = this.ledger.getCommand(chatRef, turnRef)!;
      if (cmd.status !== "uncertain") {
        if (settled.status === "done") {
          this.ledger.completeCommand(chatRef, turnRef, chatRef, { status: "done", ...output });
        } else {
          this.ledger.failCommand(chatRef, turnRef, chatRef, {
            status: settled.status,
            reason: settled.reason,
          });
        }
      }
      if (settled.status === "done") {
        this.ledger.updateTurn(turnRef, { status: "completed", completedAt: new Date().toISOString() });
        this.ledger.updateInstruction(inst.instructionRef, { status: "completed" });
        return { ok: true, turnRef, answerText: output.answerText };
      }
      const errMsg = settled.reason || settled.status;
      this.ledger.updateTurn(turnRef, {
        status: "failed",
        error: errMsg,
        completedAt: new Date().toISOString(),
      });
      this.ledger.updateInstruction(inst.instructionRef, { status: "failed", reason: errMsg });
      return { ok: false, turnRef, answerText: output.answerText, error: errMsg };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const cmd = this.ledger.getCommand(chatRef, turnRef);
      if (cmd?.status === "dispatched") {
        const intents = this.ledger.listWriteIntents({ commandScope: chatRef, commandId: turnRef });
        if (intents.length > 0) {
          this.ledger.markUncertainAndOpenDecision({
            scope: chatRef,
            id: turnRef,
            ref: chatRef,
            decisionKind: UNCERTAIN_WRITE_DECISION,
            privacyTier: chat.privacyTier,
            details: { commandType: "chat.turn", intents, reason: msg },
          });
        } else {
          this.ledger.failCommand(chatRef, turnRef, chatRef, { reason: msg });
        }
      }
      this.ledger.updateTurn(turnRef, { status: "failed", error: msg, completedAt: new Date().toISOString() });
      this.ledger.updateInstruction(inst.instructionRef, { status: "failed", reason: msg });
      return { ok: false, turnRef, error: msg };
    } finally {
      this.#runtime.active.delete(conv.id);
      this.ledger.updateChat(chatRef, { activeTurnRef: null });
      await this.emitEvents();
    }
  }

  private ensureChatRunner(
    chatRef: string,
    targetInstRef?: string,
    preAllocatedTurnRef?: string,
  ): Promise<{ ok: boolean; turnRef: string | null; answerText?: string; error?: string }> {
    let targetResult: { ok: boolean; turnRef: string | null; answerText?: string; error?: string } | undefined;
    const runDrain = async () => {
      if (this.#chatDrainActive.has(chatRef)) {
        await this.#chatRunners.get(chatRef);
        return;
      }
      this.#chatDrainActive.add(chatRef);
      try {
        let firstPass = true;
        for (;;) {
          if (this.ledger.hasOpenDecisionForScope(chatRef, UNCERTAIN_WRITE_DECISION)) break;
          const next = this.ledger.listQueuedInstructions(chatRef).find((i) => i.mode === "queue");
          if (!next) break;
          const useTurnRef = firstPass && next.instructionRef === targetInstRef ? preAllocatedTurnRef : undefined;
          firstPass = false;
          const res = await this.runSinglePrincipalInstruction(chatRef, next, useTurnRef);
          if (next.instructionRef === targetInstRef) {
            targetResult = res;
          }
        }
      } finally {
        this.#chatDrainActive.delete(chatRef);
      }
    };

    const existing = this.#chatRunners.get(chatRef);
    const runner = (existing ?? Promise.resolve()).then(runDrain, runDrain);
    const tail = runner.then(() => {}, () => {});
    this.#chatRunners.set(chatRef, tail);
    void tail.then(() => {
      if (this.#chatRunners.get(chatRef) === tail) {
        this.#chatRunners.delete(chatRef);
      }
    });

    return runner.then(() => {
      if (targetResult) return targetResult;
      const refreshed = targetInstRef ? this.ledger.getInstruction(targetInstRef) : undefined;
      return {
        ok: refreshed?.status === "completed",
        turnRef: null,
        ...(refreshed?.reason ? { error: refreshed.reason } : {}),
      };
    });
  }

  async sendChatMessage(chatRef: string, input: SendChatMessageInput): Promise<SendChatMessageResult> {
    const chat = this.ledger.getChat(chatRef);
    if (!chat) throw new Error(`Unknown chat ${chatRef}`);
    if (chat.archivedAt) throw new Error(`Chat ${chatRef} is archived.`);
    const content = input.content.trim();
    if (!content) throw new Error("Message content cannot be empty.");
    const mode: InstructionMode = input.mode ?? "queue";
    const conv = await this.getConversationForScope(chatRef);
    if (!conv) throw new Error(`Missing conversation for chat ${chatRef}`);

    if (mode === "steer") {
      const currentChat = this.ledger.getChat(chatRef)!;
      const activeTurnRef = currentChat.activeTurnRef;
      const targetTurnRef = input.targetTurnRef ?? activeTurnRef ?? null;
      if (!activeTurnRef || (input.targetTurnRef && input.targetTurnRef !== activeTurnRef)) {
        const missed = this.ledger.createInstruction({
          scopeRef: chatRef,
          targetTurnRef,
          mode: "steer",
          content,
          clientRequestId: input.clientRequestId ?? null,
          status: "missed",
          reason: activeTurnRef ? "target_turn_already_completed" : "no_active_turn",
        });
        await this.emitEvents();
        return {
          ok: false,
          chat: currentChat,
          turnRef: activeTurnRef,
          missed: true,
          instruction: missed,
          error: "Steer target turn already finished or no turn is active; not applied to a later turn.",
        };
      }

      const inst = this.ledger.createInstruction({
        scopeRef: chatRef,
        targetTurnRef: activeTurnRef,
        mode: "steer",
        content,
        clientRequestId: input.clientRequestId ?? null,
        status: "queued",
      });
      if (inst.status !== "queued") {
        return {
          ok: inst.status !== "missed" && inst.status !== "failed",
          chat: currentChat,
          turnRef: activeTurnRef,
          missed: inst.status === "missed",
          instruction: inst,
        };
      }
      try {
        const sub = await conv.submit(
          { type: "input", content, whenBusy: "steer", whenIdle: "reject" },
          context,
        );
        const dispatched = this.ledger.updateInstruction(inst.instructionRef, {
          status: "dispatched",
          submissionId: sub.id,
        });
        await this.emitEvents();
        if (input.wait) {
          const settled = await sub.wait(context);
          const finalStatus = settled.status === "done" ? "completed" : "failed";
          const finalInst = this.ledger.updateInstruction(inst.instructionRef, {
            status: finalStatus,
            ...(settled.status !== "done" ? { reason: settled.reason } : {}),
          });
          await this.emitEvents();
          return {
            ok: settled.status === "done",
            chat: this.ledger.getChat(chatRef)!,
            turnRef: activeTurnRef,
            missed: false,
            instruction: finalInst,
          };
        }
        return {
          ok: true,
          chat: this.ledger.getChat(chatRef)!,
          turnRef: activeTurnRef,
          missed: false,
          instruction: dispatched,
        };
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        const missed = this.ledger.updateInstruction(inst.instructionRef, {
          status: "missed",
          reason: `steer_rejected:${msg}`,
        });
        await this.emitEvents();
        return {
          ok: false,
          chat: this.ledger.getChat(chatRef)!,
          turnRef: activeTurnRef,
          missed: true,
          instruction: missed,
          error: msg,
        };
      }
    }

    // Queue mode
    const inst = this.ledger.createInstruction({
      scopeRef: chatRef,
      mode: "queue",
      content,
      clientRequestId: input.clientRequestId ?? null,
      status: "queued",
    });

    let turnRef = this.ledger.getChat(chatRef)!.activeTurnRef;
    if (inst.status === "queued" && !turnRef && !this.#chatDrainActive.has(chatRef)) {
      turnRef = `turn:${crypto.randomUUID()}`;
      this.ledger.createTurn({
        turnRef,
        chatRef,
        scopeRef: chatRef,
        conversationId: conv.id,
        prompt: inst.content,
      });
      this.ledger.updateChat(chatRef, { activeTurnRef: turnRef });
    }
    await this.emitEvents();

    const runnerPromise = this.ensureChatRunner(chatRef, inst.instructionRef, turnRef ?? undefined);
    if (input.wait) {
      const res = await runnerPromise;
      return {
        ok: res.ok,
        chat: this.ledger.getChat(chatRef)!,
        turnRef: res.turnRef ?? turnRef,
        missed: false,
        instruction: this.ledger.getInstruction(inst.instructionRef)!,
        ...(res.answerText !== undefined ? { answerText: res.answerText } : {}),
        ...(res.error ? { error: res.error } : {}),
      };
    }

    return {
      ok: true,
      chat: this.ledger.getChat(chatRef)!,
      turnRef,
      missed: false,
      instruction: this.ledger.getInstruction(inst.instructionRef)!,
    };
  }

  async cancelChatInstruction(chatRef: string, instructionRef: string): Promise<InstructionRecord | undefined> {
    const current = this.ledger.getInstruction(instructionRef);
    if (!current || current.scopeRef !== chatRef) return undefined;
    const cancelled = this.ledger.cancelQueuedInstruction(instructionRef, "owner_cancelled");
    if (cancelled) await this.emitEvents();
    return cancelled;
  }

  async waitForChatIdle(chatRef: string): Promise<void> {
    await this.#chatRunners.get(chatRef);
  }

  // -- tasks, leads & passive reports ------------------------------------------------------------------------

  private async postPassiveTaskReport(task: TaskRecord, message: string) {
    if (task.originKind !== "chat" || !task.originChatRef) return;
    const chat = this.ledger.getChat(task.originChatRef);
    if (!chat) return;
    const conv = await this.getConversationForScope(chat.chatRef);
    if (!conv) return;

    const safeTierAllowed = canAccessTier(chat.privacyTier, task.privacyTier);
    const displayText = safeTierAllowed
      ? message
      : `Task ${task.taskRef} updated status to ${task.status}. (Private task details withheld.)`;
    const sub = await conv.submit(
      {
        type: "write",
        entry: {
          kind: "neul.task_report",
          data: {
            taskRef: task.taskRef,
            projectRef: task.projectRef,
            status: task.status,
            title: safeTierAllowed ? task.title : "[Private task]",
            summary: safeTierAllowed ? (task.summary ?? null) : null,
            error: safeTierAllowed ? (task.error ?? null) : null,
            message: displayText,
          },
        },
      },
      context,
    );
    await sub.wait(context);
    this.ledger.appendEvent({
      type: "chat.task_report",
      ref: chat.chatRef,
      data: {
        taskRef: task.taskRef,
        projectRef: task.projectRef,
        status: task.status,
        message: displayText,
      },
    });
    await this.emitEvents();
  }

  async createTask(input: CreateTaskApiInput): Promise<CreateTaskResult> {
    const project = this.ledger.getProject(input.projectRef);
    if (!project) throw new Error(`Unknown project ${input.projectRef}`);
    const originKind = input.originKind ?? "board";
    const originChatRef = originKind === "chat" ? (input.originChatRef ?? null) : null;
    const duplicateMatches = this.ledger.findSimilarTasks(project.projectRef, input.title, input.prompt);

    if (originKind === "chat") {
      if (!originChatRef) throw new Error("chat-origin task requires originChatRef.");
      const originChat = this.ledger.getChat(originChatRef);
      if (!originChat) throw new Error(`Unknown origin chat ${originChatRef}`);
      if (!canAccessTier(originChat.privacyTier, project.privacyTier)) {
        if (!input.confirmTierEscalation) {
          return {
            kind: "confirmation_required",
            reason: "tier_escalation",
            chatRef: originChat.chatRef,
            currentTier: originChat.privacyTier,
            targetTier: project.privacyTier,
            projectRef: project.projectRef,
            draft: {
              projectRef: project.projectRef,
              title: input.title.trim(),
              prompt: input.prompt.trim(),
            },
            duplicateMatches,
          };
        }
        this.ledger.raiseChatPrivacyTier(originChat.chatRef, project.privacyTier);
      }
    }

    const taskRef = mintRef("task");
    const task = this.ledger.createTask({
      taskRef,
      projectRef: project.projectRef,
      originKind,
      originChatRef,
      title: input.title.trim(),
      prompt: input.prompt.trim(),
      status: "queued",
      privacyTier: project.privacyTier,
      deliveryMode: project.deliveryMode,
    });
    this.ledger.appendTaskActivity(taskRef, "created", `Created task for ${project.projectRef}`, {
      originKind,
      originChatRef,
      duplicateCount: duplicateMatches.length,
    });
    await this.emitEvents();

    if (input.autoStart !== false) {
      const startPromise = this.startTask(taskRef);
      if (input.wait) {
        const finalTask = await startPromise;
        return { kind: "created", task: finalTask, duplicateMatches };
      }
      void startPromise.catch(() => {});
    }

    return { kind: "created", task: this.ledger.getTask(taskRef)!, duplicateMatches };
  }

  startTask(taskRef: string): Promise<TaskRecord> {
    const runner = this.enqueueScope(taskRef, () => this.#executeTaskLead(taskRef, undefined));
    const tail = runner.then(() => {}, () => {});
    this.#taskRunners.set(taskRef, tail);
    void tail.then(() => {
      if (this.#taskRunners.get(taskRef) === tail) this.#taskRunners.delete(taskRef);
    });
    return runner;
  }

  async waitForTaskIdle(taskRef: string): Promise<void> {
    await this.#taskRunners.get(taskRef);
  }

  async #executeTaskLead(taskRef: string, resumeMessage?: string): Promise<TaskRecord> {
    const task = this.ledger.getTask(taskRef);
    if (!task) throw new Error(`Unknown task ${taskRef}`);
    if (task.status === "cancelled" || task.status === "completed") return task;

    try {
      let worktreePath = task.worktreePath;
      let branch = task.branch;
      let baseCommit = task.baseCommit;
      if (!worktreePath || !branch || !baseCommit) {
        await this.projects.fetchBeforeTask(task.projectRef);
        const alloc = await this.projects.allocateTaskWorktree(task.projectRef, taskRef);
        worktreePath = alloc.worktreePath;
        branch = alloc.branch;
        baseCommit = alloc.baseCommit;
      }

      const resolvedModel = await this.models.resolveModelForTier(task.privacyTier);
      if (!resolvedModel.ok) {
        this.ledger.appendEvent({
          type: "model.denied",
          ref: taskRef,
          data: {
            scope: taskRef,
            code: resolvedModel.code,
            reason: resolvedModel.message,
            requiredTier: resolvedModel.requiredTier,
            settingsPath: resolvedModel.settingsPath,
          },
        });
        const failed = this.ledger.updateTask(taskRef, {
          status: "failed",
          worktreePath,
          branch,
          baseCommit,
          headCommit: baseCommit,
          error: resolvedModel.message,
          completedAt: new Date().toISOString(),
        });
        this.ledger.appendTaskActivity(taskRef, "failed", resolvedModel.message);
        await this.postPassiveTaskReport(failed, `Task ${task.title} failed: ${resolvedModel.message}`);
        await this.emitEvents();
        return failed;
      }

      let conv: Conversation;
      let workerRef = task.workerSessionRef;
      if (task.conversationId) {
        const existing = await this.#runtime.harness.conversation(task.conversationId as never, context);
        if (!existing) throw new Error(`Conversation ${task.conversationId} missing for task ${taskRef}`);
        conv = existing;
      } else {
        conv = await this.#runtime.harness.createConversation(
          {
            ownership: { kind: "ownerless" },
            agent: {
              model: resolvedModel.modelRef,
              cwd: worktreePath,
              instructions: `${this.#runtime.leadInstructions}\n\nTask ref: ${taskRef}\nProject: ${task.projectRef}\nTitle: ${task.title}`,
              tools: this.#runtime.leadTools,
            },
          },
          context,
        );
        const ws = this.ledger.getOrCreateWorkerSession({
          scope: taskRef,
          role: "lead",
          privacyTier: task.privacyTier,
          conversationId: conv.id,
        });
        workerRef = ws.workerRef;
      }

      this.ledger.updateTask(taskRef, {
        status: "running",
        branch,
        baseCommit,
        headCommit: task.headCommit ?? baseCommit,
        worktreePath,
        workerSessionRef: workerRef,
        conversationId: conv.id,
      });
      this.ledger.appendTaskActivity(taskRef, resumeMessage ? "resumed" : "started", `Lead running in ${worktreePath}`);
      const turnRef = `turn:${crypto.randomUUID()}`;
      const prompt = resumeMessage ?? task.prompt;
      this.ledger.recordCommand({
        id: turnRef,
        scope: taskRef,
        type: "task.turn",
        payload: { prompt },
        expectedVersion: null,
        ref: taskRef,
      });
      await this.emitEvents();

      this.#runtime.active.set(conv.id, { scope: taskRef, id: turnRef, ref: taskRef });
      try {
        const currentAgent = await conv.agent(context);
        if (
          currentAgent.model?.provider !== resolvedModel.modelRef.provider ||
          currentAgent.model?.modelId !== resolvedModel.modelRef.modelId
        ) {
          await conv.configure({ model: resolvedModel.modelRef }, context);
        }
        this.ledger.markDispatched(taskRef, turnRef, taskRef, { taskRef });
        await this.emitEvents();
        const before = await conv.entries({}, 1, undefined, context);
        const sub = await conv.submit(
          { type: "input", content: prompt, requestId: JSON.stringify([taskRef, turnRef]) },
          context,
        );
        const settled = await sub.wait(context);
        const { output } = await readConversationEntries(conv, before.items[0]?.id);
        const cmd = this.ledger.getCommand(taskRef, turnRef);
        if (cmd && cmd.status !== "uncertain") {
          if (settled.status === "done") {
            this.ledger.completeCommand(taskRef, turnRef, taskRef, { status: "done", ...output });
          } else {
            this.ledger.failCommand(taskRef, turnRef, taskRef, { status: settled.status, reason: settled.reason });
          }
        }

        const latest = this.ledger.getTask(taskRef)!;
        if (latest.status === "paused" || latest.status === "cancelled" || latest.status === "completed") {
          return latest;
        }
        if (settled.status !== "done") {
          const errMsg = settled.reason || settled.status;
          const failed = this.ledger.updateTask(taskRef, {
            status: "failed",
            error: errMsg,
            completedAt: new Date().toISOString(),
          });
          this.ledger.appendTaskActivity(taskRef, "failed", errMsg);
          await this.postPassiveTaskReport(failed, `Task "${task.title}" failed: ${errMsg}`);
          await this.emitEvents();
          return failed;
        }

        // Complete task and perform local delivery if configured
        return await this.completeTask(taskRef, {
          summary: output.answerText || "Task completed.",
          deliver: task.deliveryMode === "local_merge",
        });
      } finally {
        this.#runtime.active.delete(conv.id);
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const latest = this.ledger.getTask(taskRef);
      if (!latest || latest.status === "paused" || latest.status === "cancelled" || latest.status === "completed") {
        return latest ?? task;
      }
      const failed = this.ledger.updateTask(taskRef, {
        status: "failed",
        error: msg,
        completedAt: new Date().toISOString(),
      });
      this.ledger.appendTaskActivity(taskRef, "failed", msg);
      await this.postPassiveTaskReport(failed, `Task "${task.title}" failed: ${msg}`);
      await this.emitEvents();
      return failed;
    }
  }

  listTasks(filter?: { projectRef?: string; status?: TaskStatus; originChatRef?: string }): TaskRecord[] {
    return this.ledger.listTasks(filter);
  }

  getTask(taskRef: string): TaskRecord | undefined {
    return this.ledger.getTask(taskRef);
  }

  getTaskActivity(taskRef: string): TaskActivityRecord[] {
    return this.ledger.listTaskActivity(taskRef);
  }

  async getTaskDiff(taskRef: string, options?: { includePatch?: boolean }): Promise<TaskDiff> {
    const task = this.ledger.getTask(taskRef);
    if (!task) throw new Error(`Unknown task ${taskRef}`);
    if (!task.branch || !task.baseCommit || !task.worktreePath) {
      const project = this.ledger.getProject(task.projectRef);
      return {
        taskRef,
        projectRef: task.projectRef,
        baseCommit: project?.headCommit ?? "",
        headCommit: project?.headCommit ?? null,
        objectFormat: project?.objectFormat ?? "sha256",
        hasUncommittedChanges: false,
        files: [],
        patch: "",
        truncated: false,
      };
    }
    return this.projects.computeWorktreeDiff(
      {
        projectRef: task.projectRef,
        taskRef: task.taskRef,
        worktreePath: task.worktreePath,
        baseCommit: task.baseCommit,
        branch: task.branch,
      },
      options,
    );
  }

  async instructTask(
    taskRef: string,
    input: { mode?: InstructionMode; message: string; targetTurnRef?: string },
  ): Promise<{ ok: boolean; instruction: InstructionRecord | null; error?: string }> {
    const task = this.ledger.getTask(taskRef);
    if (!task) return { ok: false, instruction: null, error: `Unknown task ${taskRef}` };
    const mode: InstructionMode = input.mode ?? "queue";
    const message = input.message.trim();
    if (!message) return { ok: false, instruction: null, error: "Instruction message is required." };

    const activeTurnRef = task.conversationId !== null ? (this.#runtime.active.get(task.conversationId)?.id ?? null) : null;
    if (mode === "steer") {
      const targetTurnRef = input.targetTurnRef ?? activeTurnRef;
      if (task.status !== "running" || !activeTurnRef || (input.targetTurnRef && input.targetTurnRef !== activeTurnRef)) {
        const missed = this.ledger.createInstruction({
          scopeRef: taskRef,
          mode: "steer",
          content: message,
          targetTurnRef,
          status: "missed",
          reason: !activeTurnRef ? "no_active_turn" : "target_turn_already_completed",
        });
        await this.emitEvents();
        return {
          ok: false,
          instruction: missed,
          error: "Steer target turn already finished or no turn is active; not applied to a later turn.",
        };
      }

      const inst = this.ledger.createInstruction({
        scopeRef: taskRef,
        mode: "steer",
        content: message,
        targetTurnRef,
        status: "queued",
      });
      try {
        const conv = await this.getConversationForScope(taskRef);
        if (!conv) throw new Error(`Missing conversation for task ${taskRef}`);
        const sub = await conv.submit({ type: "input", content: message, whenBusy: "steer", whenIdle: "reject" }, context);
        const updated = this.ledger.updateInstruction(inst.instructionRef, {
          status: "dispatched",
          submissionId: sub.id,
        });
        this.ledger.appendTaskActivity(taskRef, "instructed", `[steer] ${message}`);
        await this.emitEvents();
        return { ok: true, instruction: updated };
      } catch (error) {
        const err = error instanceof Error ? error.message : String(error);
        const missed = this.ledger.updateInstruction(inst.instructionRef, {
          status: "missed",
          reason: `steer_rejected:${err}`,
        });
        await this.emitEvents();
        return { ok: false, instruction: missed, error: err };
      }
    }

    if (task.status === "cancelled" || task.status === "completed" || task.status === "failed") {
      return { ok: false, instruction: null, error: `Task ${taskRef} is already ${task.status}.` };
    }

    const inst = this.ledger.createInstruction({
      scopeRef: taskRef,
      mode,
      content: message,
      targetTurnRef: input.targetTurnRef ?? null,
      status: "queued",
    });

    if (task.conversationId && task.status === "running") {
      const conv = await this.#runtime.harness.conversation(task.conversationId as never, context);
      if (conv) {
        try {
          const sub = await conv.submit(
            {
              type: "input",
              content: message,
              whenBusy: "followUp",
            },
            context,
          );
          const updated = this.ledger.updateInstruction(inst.instructionRef, {
            status: "dispatched",
            submissionId: sub.id,
          });
          this.ledger.appendTaskActivity(taskRef, "instructed", `[${mode}] ${message}`);
          await this.emitEvents();
          return { ok: true, instruction: updated };
        } catch (error) {
          const err = error instanceof Error ? error.message : String(error);
          const missed = this.ledger.updateInstruction(inst.instructionRef, { status: "missed", reason: err });
          await this.emitEvents();
          return { ok: false, instruction: missed, error: err };
        }
      }
    }

    if (task.status === "paused") {
      this.ledger.appendTaskActivity(taskRef, "instructed", `Queued follow-up while paused: ${message}`);
      await this.emitEvents();
      return { ok: true, instruction: inst };
    }

    this.ledger.appendTaskActivity(taskRef, "instructed", message);
    await this.emitEvents();
    return { ok: true, instruction: inst };
  }

  async pauseTask(taskRef: string): Promise<TaskRecord> {
    const task = this.ledger.getTask(taskRef);
    if (!task) throw new Error(`Unknown task ${taskRef}`);
    if (task.status === "cancelled" || task.status === "completed" || task.status === "failed") {
      throw new Error(`Cannot pause task in terminal state ${task.status}`);
    }
    const paused = this.ledger.updateTask(taskRef, { status: "paused" });
    if (task.conversationId) {
      const conv = await this.#runtime.harness.conversation(task.conversationId as never, context);
      await conv?.abort(context);
    }
    this.ledger.appendTaskActivity(taskRef, "paused", "Task paused; worktree retained.");
    await this.emitEvents();
    return paused;
  }

  async resumeTask(taskRef: string, options: { message?: string; wait?: boolean } = {}): Promise<TaskRecord> {
    const task = this.ledger.getTask(taskRef);
    if (!task) throw new Error(`Unknown task ${taskRef}`);
    if (task.status !== "paused" && task.status !== "queued") {
      throw new Error(`Task ${taskRef} is ${task.status}, cannot resume.`);
    }
    const queuedInsts = this.ledger.listQueuedInstructions(taskRef);
    const queuedText = queuedInsts.map((i) => i.content).join("\n");
    for (const q of queuedInsts) {
      this.ledger.updateInstruction(q.instructionRef, { status: "dispatched" });
    }
    const prompt = options.message?.trim() || queuedText || "Resume your work in the existing worktree.";
    const p = this.enqueueScope(taskRef, () => this.#executeTaskLead(taskRef, prompt));
    const tail = p.then(() => {}, () => {});
    this.#taskRunners.set(taskRef, tail);
    void tail.then(() => {
      if (this.#taskRunners.get(taskRef) === tail) this.#taskRunners.delete(taskRef);
    });
    if (options.wait) return p;
    void p.catch(() => {});
    return this.ledger.getTask(taskRef)!;
  }

  async completeTask(taskRef: string, options: { summary?: string; deliver?: boolean } = {}): Promise<TaskRecord> {
    const task = this.ledger.getTask(taskRef);
    if (!task) throw new Error(`Unknown task ${taskRef}`);
    if (task.status === "completed") return task;
    if (task.status === "cancelled") throw new Error(`Cannot complete cancelled task ${taskRef}`);

    let mergedCommit = task.headCommit;
    if (task.branch && task.baseCommit && task.worktreePath) {
      const project = this.ledger.getProject(task.projectRef)!;
      if (options.deliver !== false && task.deliveryMode === "local_merge") {
        const merged = await this.projects.mergeCandidateLocally({
          projectRef: task.projectRef,
          taskRef: task.taskRef,
          worktreePath: task.worktreePath,
          baseCommit: task.baseCommit,
          branch: task.branch,
          baseBranch: project.defaultBranch,
        });
        mergedCommit = merged.mergedCommit;
        this.ledger.appendTaskActivity(taskRef, "merged", `Merged ${task.branch} locally into ${project.defaultBranch}`, {
          mergedCommit,
          filesChanged: merged.diff.files.length,
        });
      }
      await this.projects.removeTaskWorktree(
        {
          projectRef: task.projectRef,
          worktreePath: task.worktreePath,
          branch: task.branch,
        },
        { force: true, deleteBranch: false },
      );
      this.ledger.appendTaskActivity(taskRef, "worktree_cleaned", "Cleaned up task worktree after completion.");
    }

    const summary = options.summary ?? task.summary ?? "Completed";
    const completed = this.ledger.updateTask(taskRef, {
      status: "completed",
      headCommit: mergedCommit,
      worktreeDirty: false,
      summary,
      completedAt: new Date().toISOString(),
    });
    this.ledger.appendTaskActivity(taskRef, "completed", summary);
    await this.postPassiveTaskReport(completed, `Task "${completed.title}" completed: ${summary}`);
    await this.emitEvents();
    return completed;
  }

  async cancelTask(taskRef: string, options: { forceWorktreeCleanup?: boolean; reason?: string } = {}): Promise<TaskRecord> {
    const task = this.ledger.getTask(taskRef);
    if (!task) throw new Error(`Unknown task ${taskRef}`);
    if (task.status === "cancelled") return task;

    const reason = options.reason ?? "task_cancelled";
    const cancelledDecisions = this.ledger.cancelOpenDecisionsForScope(taskRef, reason);
    for (const dec of cancelledDecisions) {
      if (dec.kind === "question") {
        const piTaskId =
          dec.details && typeof dec.details === "object" && typeof (dec.details as Record<string, unknown>)["piTaskId"] === "number"
            ? ((dec.details as Record<string, unknown>)["piTaskId"] as number)
            : undefined;
        if (piTaskId !== undefined) {
          try {
            await this.#runtime.harness.signal(
              piTaskId as TaskId,
              QuestionAnsweredSignal,
              dec.ref,
              { cancelled: true, reason },
              context,
            );
          } catch {
            // Task might already be aborted or completed
          }
        }
      }
    }

    if (task.conversationId) {
      const conv = await this.#runtime.harness.conversation(task.conversationId as never, context);
      await conv?.abort(context);
    }

    let worktreeDirty = task.worktreeDirty;
    if (task.worktreePath && task.branch) {
      const cleanup = await this.projects.removeTaskWorktree(
        {
          projectRef: task.projectRef,
          worktreePath: task.worktreePath,
          branch: task.branch,
        },
        { force: options.forceWorktreeCleanup, deleteBranch: false },
      );
      if (cleanup.removed) {
        worktreeDirty = false;
        this.ledger.appendTaskActivity(taskRef, "worktree_cleaned", "Removed clean worktree on cancellation.");
      } else {
        worktreeDirty = true;
        this.ledger.appendTaskActivity(taskRef, "worktree_retained", "Retained dirty worktree on cancellation.");
      }
    }

    const cancelled = this.ledger.updateTask(taskRef, {
      status: "cancelled",
      worktreeDirty,
      completedAt: new Date().toISOString(),
    });
    this.ledger.appendTaskActivity(taskRef, "cancelled", `Task cancelled (${reason}).`);
    await this.postPassiveTaskReport(cancelled, `Task "${cancelled.title}" was cancelled.`);
    await this.emitEvents();
    return cancelled;
  }

  // -- notifications & decisions ------------------------------------------------------------------------------

  listNotifications(filter?: { status?: "unread" | "read" | "resolved"; kind?: string; scopeRef?: string }): NotificationRecord[] {
    return this.ledger.listNotifications(filter);
  }

  async markNotificationRead(notificationRef: string): Promise<NotificationRecord | undefined> {
    const updated = this.ledger.markNotificationRead(notificationRef);
    if (updated) await this.emitEvents();
    return updated;
  }

  async resolveDecision(decisionRef: string, resolution: ResolveDecisionInput) {
    const preCheck = this.ledger.getDecision(decisionRef);
    if (!preCheck || preCheck.status !== "open") {
      throw new DecisionConflictError(decisionRef, preCheck?.status ?? "missing");
    }

    if (preCheck.kind === "question") {
      if (resolution.action !== "answer") {
        throw new InvalidDecisionActionError("Expected action 'answer' for question decision");
      }
      const answer = resolution.answer ?? resolution.note;
      const optionId = resolution.optionId;
      if (!answer && !optionId) {
        throw new InvalidDecisionActionError("Question answer requires 'answer' text or 'optionId'");
      }
      const resolved = this.ledger.resolveDecision(
        decisionRef,
        { action: "answer", ...(answer ? { answer } : {}), ...(optionId ? { optionId } : {}) },
        { status: "answered", decisionRef, ...(answer ? { answer } : {}), ...(optionId ? { optionId } : {}) },
      );
      if (resolved.subjectRef.startsWith("task:")) {
        const t = this.ledger.getTask(resolved.subjectRef);
        if (t && t.status === "waiting_owner") {
          this.ledger.updateTask(t.taskRef, { status: "running" });
        }
        this.ledger.appendTaskActivity(resolved.subjectRef, "question_answered", answer ?? optionId ?? "Answered", {
          decisionRef,
        });
      }
      const piTaskId =
        preCheck.details &&
        typeof preCheck.details === "object" &&
        typeof (preCheck.details as Record<string, unknown>)["piTaskId"] === "number"
          ? ((preCheck.details as Record<string, unknown>)["piTaskId"] as number)
          : undefined;
      if (piTaskId !== undefined) {
        await this.#runtime.harness.signal(
          piTaskId as TaskId,
          QuestionAnsweredSignal,
          decisionRef,
          { ...(answer ? { answer } : {}), ...(optionId ? { optionId } : {}) },
          context,
        );
      }
      await this.emitEvents();
      return { decision: resolved, command: this.ledger.getCommand(resolved.commandScope, resolved.commandId)! };
    }

    return this.enqueueScope(preCheck.commandScope, async () => {
      const decision = this.ledger.getDecision(decisionRef);
      if (!decision || decision.status !== "open") {
        throw new DecisionConflictError(decisionRef, decision?.status ?? "missing");
      }
      if (decision.kind === UNCERTAIN_WRITE_DECISION && resolution.action !== "keep_current_state") {
        throw new InvalidDecisionActionError("Expected keep_current_state for uncertain_write");
      }
      const resolved = this.ledger.resolveDecision(decisionRef, resolution, {
        status: resolution.action,
        decisionRef,
        resolution,
        observedState: decision.details ?? null,
      });
      await this.emitEvents();
      const conv = (await this.getConversationForScope(resolved.commandScope)) ?? this.#runtime.root;
      const sub = await conv.submit(
        { type: "write", entry: { kind: "neul.decision", data: { decisionRef, resolution } } },
        context,
      );
      await sub.wait(context);
      return { decision: resolved, command: this.ledger.getCommand(resolved.commandScope, resolved.commandId)! };
    });
  }

  async getSessionInfo(): Promise<SessionInfo> {
    const { storage, root, counter, modelManager } = this.#runtime;
    let conversationCount = 0;
    let entryCount = 0;
    let cursor: Cursor | undefined;
    do {
      const page = await storage.scanConversations({}, 256, cursor, context);
      conversationCount += page.items.length;
      cursor = page.next;
    } while (cursor);
    cursor = undefined;
    do {
      const page = await root.entries({}, 256, cursor, context);
      entryCount += page.items.length;
      cursor = page.next;
    } while (cursor);
    return {
      ...this.session,
      conversationCount,
      entryCount,
      inProcessModelCalls: modelManager.getInProcessCallCount(),
      counterCounts: { ...counter.counts },
    };
  }

  resolveRef(rawRef: string, callerScope: CallerScope) {
    return this.ledger.resolveRef(rawRef, callerScope, (ref) => {
      if (!ref.startsWith("artifact:")) return undefined;
      try {
        return this.#runtime.artifacts.readExcerpt(ref);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      }
    });
  }

  async close() {
    await Promise.allSettled([...this.#chatRunners.values(), ...this.#taskRunners.values(), ...this.#scopeQueues.values()]);
    try {
      await this.#runtime.harness.close(context);
    } finally {
      this.ledger.close();
    }
  }
}
