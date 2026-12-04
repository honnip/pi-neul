import { AsyncLocalStorage } from 'node:async_hooks';
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { AssistantEntry, ToolResultEntry, Harness, createRegistry, type Conversation, type Cursor,
  type EntryId, type ToolDiagnostic } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { ArtifactStore, Ledger, PluginManager, createKernelGateExtension, ensureStateDir, mintRef,
  DecisionConflictError, isProtectedPath, UNCERTAIN_WRITE_DECISION, type ActivateOptions, type CallerScope, type CommandRecord,
  type NeulPlugin, type PrivacyTier, type StoredCommandRecord } from '../kernel/index.ts';
import { createFilesPlugin } from '../plugins/files/plugin.ts';
import { createShellPlugin } from '../plugins/shell/plugin.ts';
import { ExternalCounter } from './counter.ts';
import { CrashController, type CrashPoint } from './crash-points.ts';
import { inspectFile, NeulExecutionEnv, type ActiveCommandInfo } from './env.ts';
import { createScriptedModels, type ScriptedModelSpec } from './scripted-model.ts';

export class InvalidDecisionActionError extends Error {}

export interface NeulHostOptions {
  stateDir?: string;
  cwd: string;
  scriptedModel: ScriptedModelSpec;
  privacyTier?: PrivacyTier;
  counterFile?: string;
  crashAt?: CrashPoint;
  extraPlugins?: readonly NeulPlugin[];
  grants?: ActivateOptions['grants'];
}
export interface SubmitCommandInput {
  id: string;
  scope?: string;
  type: string;
  payload: unknown;
  expectedVersion?: number | null;
}
export interface SubmitCommandResult { deduplicated: boolean; command: CommandRecord }
export type ResolveDecisionInput = { action: string; note?: string };
type SessionIdentity = CallerScope & { workerRef: string; chatRef: string; conversationId: number };
export interface SessionInfo extends SessionIdentity {
  conversationCount: number;
  entryCount: number;
  inProcessModelCalls: number;
  counterCounts: ExternalCounter['counts'];
}

function promptText(payload: unknown): string {
  if (typeof payload === 'string') return payload;
  if (payload && typeof payload === 'object') {
    for (const key of ['prompt', 'content', 'instruction', 'message']) {
      const text = (payload as Record<string, unknown>)[key];
      if (typeof text === 'string') return text;
    }
  }
  return JSON.stringify(payload);
}

async function openRuntime(options: NeulHostOptions) {
  const statePaths = ensureStateDir(options.stateDir);
  const ledger = Ledger.open(statePaths.ledgerDbPath);
  let harness: Harness | undefined;
  try {
    const artifacts = new ArtifactStore(statePaths.artifactsDir, ledger);
    const counter = new ExternalCounter(options.counterFile);
    const crashController = new CrashController(options.crashAt);
    const scripted = createScriptedModels(options.scriptedModel, { counter });
    const active = new Map<number, ActiveCommandInfo>();
    const writeTool = new AsyncLocalStorage<'read' | 'edit' | 'write'>();
    const pluginManager = new PluginManager();
    const getScope = (id: number) => {
      const session = ledger.getWorkerSessionByConversationId(id);
      return session && { scope: session.scope, privacyTier: session.privacyTier };
    };
    await pluginManager.activate([
      createFilesPlugin({ artifacts, getScope, wrapExecute: (name, _id, run) => writeTool.run(name, run) }),
      createShellPlugin({ artifacts, getScope, onBeforeExec: () => counter.record('bash') }),
      ...(options.extraPlugins ?? []),
    ], { grants: { 'neul-files': ['fs.read', 'fs.write'], 'neul-shell': ['process.spawn'], ...options.grants } });
    const registry = createRegistry();
    registry.install(createKernelGateExtension({ statePaths, ledger, pluginManager, getConversationScope(id) {
      const scope = getScope(id);
      if (!scope) return undefined;
      return { ...scope, scope: active.get(id)?.scope ?? scope.scope, cwd: options.cwd };
    } }));
    for (const extension of pluginManager.buildPiExtensions()) registry.install(extension);
    const storage = await openNodeSqliteStorage(statePaths.sessionsDbPath);
    harness = await Harness.open(storage, { models: scripted.models, registry,
      env: target => new NeulExecutionEnv({ cwd: target.cwd ?? options.cwd, statePaths, ledger,
        conversationId: target.conversationId, getActiveCommand: id => active.get(id),
        getActiveWriteOp: () => writeTool.getStore() === 'edit' ? 'edit' : 'write', counter, crashController }),
    }, context);
    const root = await harness.root(context, { agent: { model: scripted.modelRef, cwd: options.cwd, instructions: 'You are Neul.' } });
    let record = ledger.getPrimaryWorkerSession();
    if (record && record.conversationId !== root.id) throw new Error('Primary session conversation mismatch');
    if (!record) {
      const chatRef = mintRef('chat');
      const privacyTier = options.privacyTier ?? 'public';
      ledger.registerRef({ ref: chatRef, scope: chatRef, privacyTier });
      record = ledger.getOrCreateWorkerSession({ scope: chatRef, role: 'principal', privacyTier, primary: true, conversationId: root.id });
    }
    const session = { workerRef: record.workerRef, chatRef: record.scope, conversationId: root.id, scope: record.scope, privacyTier: record.privacyTier };
    return { ledger, artifacts, active, harness, root, session, counter, crashController, scripted, storage, statePaths, cwd: options.cwd, pluginManager };
  } catch (error) {
    try { await harness?.close(context); } finally { ledger.close(); }
    throw error;
  }
}

async function commandOutput(root: Conversation, lastId?: EntryId, maxEntryId?: EntryId) {
  const answer: string[] = [];
  const pendingBash = new Set<string>();
  const toolResults: { toolName: string; isError: boolean; diagnostics: readonly ToolDiagnostic[]; text: string; artifactRefs: string[] }[] = [];
  let cursor: Cursor | undefined;
  do {
    const page = await root.entries({ order: 'ascending', maxEntryId, minEntryId: lastId !== undefined ? ((lastId + 1) as EntryId) : undefined }, 128, cursor, context);
    for (const entry of page.items) {
      for (const message of entry.model ?? []) {
        if (AssistantEntry.is(entry) && message.role === 'assistant') {
          for (const block of message.content) {
            if (block.type === 'text') answer.push(block.text);
            if (block.type === 'toolCall' && block.name === 'bash') pendingBash.add(block.id);
          }
        } else if (ToolResultEntry.is(entry) && message.role === 'toolResult') {
          pendingBash.delete(message.toolCallId);
          const diagnostics = entry.data?.diagnostics ?? [];
          const text = message.content.filter(b => b.type === 'text').map(b => b.text).join('\n');
          const refs = diagnostics.filter(d => d.code === 'artifact_ref').map(d => d.message).join('\n').match(/artifact:[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}/gi);
          toolResults.push({ toolName: message.toolName, isError: message.isError, diagnostics, text, artifactRefs: [...new Set(refs)] });
        }
      }
    }
    cursor = page.next;
  } while (cursor);
  return { output: { answerText: answer.join('\n'), toolResults }, incompleteBash: pendingBash.size > 0 };
}

export class NeulHost {
  readonly #runtime: Awaited<ReturnType<typeof openRuntime>>;
  #queue: Promise<void> = Promise.resolve();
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
  private enqueue<T>(work: () => Promise<T>) {
    const pending = this.#queue.then(work);
    this.#queue = pending.then(() => {}, () => {});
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
  get ledger() { return this.#runtime.ledger; }
  get session() { return this.#runtime.session; }
  static async open(options: NeulHostOptions) {
    const host = new NeulHost(await openRuntime(options));
    try {
      await host.reconcileOnRestart();
      return host;
    } catch (error) {
      await host.close();
      throw error;
    }
  }

  private async reconcileOnRestart() {
    const { storage, root, statePaths, cwd, active } = this.#runtime;
    const ref = this.session.chatRef;
    const retry: StoredCommandRecord[] = [];
    let abortUnsettled = false;
    for (const cmd of this.ledger.listCommandsByStatus('dispatched')) {
      const intents = this.ledger.listWriteIntents({ commandScope: cmd.scope, commandId: cmd.id });
      const observedStates = intents.map(intent => {
        try {
          const guard = isProtectedPath(intent.path, cwd, statePaths, 'read');
          if (guard.protected) return { path: intent.path, error: 'EACCES' };
          const observed = inspectFile(guard.resolvedPath, 1024);
          return { path: intent.path, exists: true, observedHash: observed.hash, matchesBeforeHash: observed.hash === intent.beforeHash,
            matchesExpectedHash: observed.hash === intent.expectedAfterHash, excerpt: observed.excerpt.toString('utf8') };
        } catch (error) { return { path: intent.path, error: (error as NodeJS.ErrnoException).code ?? 'EIO' }; }
      });
      const sub = await storage.submissionByRequest(root.id, JSON.stringify([cmd.scope, cmd.id]), context);
      const transcript = !intents.length && sub?.type === 'input' && sub.entry !== undefined
        ? await commandOutput(root, sub.entry, sub.answer) : undefined;
      if (intents.length || transcript?.incompleteBash) {
        this.ledger.markUncertainAndOpenDecision({ scope: cmd.scope, id: cmd.id, ref, decisionKind: UNCERTAIN_WRITE_DECISION,
          details: { commandType: cmd.type, payload: cmd.payload, intents, observedStates }, privacyTier: this.session.privacyTier });
        if (sub?.status === 'placed') active.set(root.id, { scope: cmd.scope, id: cmd.id, ref });
      } else if (sub?.status === 'done') {
        this.ledger.completeCommand(cmd.scope, cmd.id, ref, { status: 'done', ...transcript?.output });
      } else if (!sub) {
        retry.push(cmd);
      } else {
        if (sub.status === 'placed' || sub.status === 'queued') abortUnsettled = true;
        this.ledger.failCommand(cmd.scope, cmd.id, ref, { status: sub.status });
      }
      await this.emitEvents();
    }
    try {
      if (abortUnsettled) await root.abort(context);
      this.#runtime.harness.resume();
      await this.#runtime.harness.waitForIdle(context);
    } finally { active.delete(root.id); }
    for (const cmd of [...retry, ...this.ledger.listCommandsByStatus('recorded')]) {
      if (!this.ledger.hasOpenDecisionForScope(cmd.scope, UNCERTAIN_WRITE_DECISION)) await this.executeDispatchedCommand(cmd);
    }
  }

  private async executeDispatchedCommand(cmd: StoredCommandRecord) {
    const { active, root, session, ledger } = this.#runtime;
    active.set(root.id, { id: cmd.id, scope: cmd.scope, ref: session.chatRef });
    try {
      ledger.markDispatched(cmd.scope, cmd.id, session.chatRef, { type: cmd.type });
      await this.emitEvents();
      const before = await root.entries({}, 1, undefined, context);
      const sub = await root.submit({ type: 'input', content: promptText(cmd.payload), requestId: JSON.stringify([cmd.scope, cmd.id]) }, context);
      const settled = await sub.wait(context);
      const { output } = await commandOutput(root, before.items[0]?.id);
      const current = ledger.getCommand(cmd.scope, cmd.id)!;
      if (current.status === 'uncertain') return current;
      if (settled.status === 'done') return ledger.completeCommand(cmd.scope, cmd.id, session.chatRef, { status: 'done', ...output });
      return ledger.failCommand(cmd.scope, cmd.id, session.chatRef, { status: settled.status, reason: settled.reason, toolResults: output.toolResults });
    } catch (error) {
      const current = ledger.getCommand(cmd.scope, cmd.id)!;
      if (current.status !== 'dispatched') return current;
      const intents = ledger.listWriteIntents({ commandScope: cmd.scope, commandId: cmd.id });
      if (intents.length === 0) return ledger.failCommand(cmd.scope, cmd.id, session.chatRef, { reason: String(error) });
      ledger.markUncertainAndOpenDecision({ scope: cmd.scope, id: cmd.id, ref: session.chatRef,
        decisionKind: UNCERTAIN_WRITE_DECISION, privacyTier: session.privacyTier,
        details: { commandType: cmd.type, payload: cmd.payload, intents, reason: String(error) } });
      return ledger.getCommand(cmd.scope, cmd.id)!;
    } finally {
      active.delete(root.id);
      await this.emitEvents();
    }
  }

  async submitCommand(input: SubmitCommandInput): Promise<SubmitCommandResult> {
    const scope = input.scope ?? this.session.chatRef;
    const rec = this.ledger.recordCommand({ ...input, scope, expectedVersion: input.expectedVersion ?? null, ref: this.session.chatRef });
    if (rec.outcome === 'deduplicated') return { deduplicated: true, command: rec.command };
    const blocked = this.ledger.hasOpenDecisionForScope(scope, UNCERTAIN_WRITE_DECISION);
    return this.enqueue(async () => {
      await this.emitEvents();
      if (blocked || this.ledger.hasOpenDecisionForScope(scope, UNCERTAIN_WRITE_DECISION)) {
        return { deduplicated: false, command: rec.command };
      }
      this.#runtime.crashController.hit('after_intent_before_dispatch');
      const stored = this.ledger.getCommand(scope, input.id)!;
      const command = await this.executeDispatchedCommand(stored);
      this.#runtime.crashController.hit('after_result_before_reply');
      return { deduplicated: false, command };
    });
  }

  async resolveDecision(decisionRef: string, resolution: ResolveDecisionInput) {
    return this.enqueue(async () => {
      const decision = this.ledger.getDecision(decisionRef);
      if (!decision || decision.status !== 'open') throw new DecisionConflictError(decisionRef, decision?.status ?? 'missing');
      if (decision.kind === UNCERTAIN_WRITE_DECISION && resolution.action !== 'keep_current_state') {
        throw new InvalidDecisionActionError('Expected keep_current_state for uncertain_write');
      }
      const resolved = this.ledger.resolveDecision(decisionRef, resolution, { status: resolution.action, decisionRef, resolution,
        observedState: decision?.details ?? null });
      await this.emitEvents();
      const sub = await this.#runtime.root.submit({ type: 'write', entry: { kind: 'neul.decision', data: { decisionRef, resolution } } }, context);
      await sub.wait(context);
      return { decision: resolved, command: this.ledger.getCommand(resolved.commandScope, resolved.commandId)! };
    });
  }

  async getSessionInfo(): Promise<SessionInfo> {
    const { storage, root, counter, scripted } = this.#runtime;
    let conversationCount = 0, entryCount = 0;
    let cursor: Cursor | undefined;
    do {
      const page = await storage.scanConversations({}, 256, cursor, context);
      conversationCount += page.items.length;
      cursor = page.next;
    } while (cursor);
    do {
      const page = await root.entries({}, 256, cursor, context);
      entryCount += page.items.length;
      cursor = page.next;
    } while (cursor);
    return { ...this.session, conversationCount, entryCount, inProcessModelCalls: scripted.getInProcessCallCount(), counterCounts: { ...counter.counts } };
  }
  resolveRef(rawRef: string, callerScope: CallerScope) {
    return this.ledger.resolveRef(rawRef, callerScope, ref => {
      if (!ref.startsWith('artifact:')) return undefined;
      try { return this.#runtime.artifacts.readExcerpt(ref); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw error;
      }
    });
  }
  async close() {
    await this.#queue;
    try { await this.#runtime.harness.close(context); } finally { this.ledger.close(); }
  }
}
