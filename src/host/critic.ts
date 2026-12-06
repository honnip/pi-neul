import path from "node:path";
import type { JsonObject } from "@earendil-works/pi-durable";
import {
  type AfterToolsDecision,
  type Extension,
  AssistantEntry,
  GenerationTask,
  LiveDoc,
  ToolResultEntry,
  defineTask,
  hook,
  hookTask,
} from "@earendil-works/pi-durable";
import {
  type CriticThresholds,
  type PrivacyTier,
  type WorkerRole,
  DEFAULT_CRITIC_THRESHOLDS,
} from "../kernel/index.ts";

// -- signals and verdicts -------------------------------------------------------------------------------------------

export type AnomalySignalKind = "consecutive_tool_failures" | "repeated_file_edits_without_check" | "assignment_turn_limit";

export interface AnomalySignal {
  readonly kind: AnomalySignalKind;
  /** What repeated: a failure signature, a file path, or `turns`. */
  readonly key: string;
  readonly count: number;
  readonly threshold: number;
  readonly summary: string;
  readonly details: Record<string, unknown>;
}

export interface CriticVerdict {
  readonly action: "steer" | "advise_lead" | "pause";
  readonly message: string;
  readonly rationale?: string;
}

const CRITIC_ACTIONS: ReadonlySet<string> = new Set(["steer", "advise_lead", "pause"]);
const FALLBACK_CRITIC_MESSAGE = "Pause and reconsider your current approach.";

function verdictFromValue(value: unknown): CriticVerdict | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const action = record["action"];
  const message = record["message"];
  if (typeof action !== "string" || !CRITIC_ACTIONS.has(action)) return null;
  if (typeof message !== "string" || message.trim() === "") return null;
  const rationale = record["rationale"];
  return {
    action: action as CriticVerdict["action"],
    message: message.trim(),
    ...(typeof rationale === "string" && rationale.trim() !== "" ? { rationale: rationale.trim() } : {}),
  };
}

function tryParseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Read the critic's JSON verdict from its raw answer (bare, fenced, or embedded); anything else becomes a steer. */
export function parseCriticVerdict(rawText: string): CriticVerdict {
  const trimmed = rawText.trim();
  const candidates: string[] = [];
  for (const match of trimmed.matchAll(/```(?:json|JSON)?[ \t]*\r?\n?([\s\S]*?)```/g)) {
    if (match[1] !== undefined) candidates.push(match[1].trim());
  }
  candidates.push(trimmed);
  const open = trimmed.indexOf("{");
  const close = trimmed.lastIndexOf("}");
  if (open >= 0 && close > open) candidates.push(trimmed.slice(open, close + 1));
  for (const candidate of candidates) {
    const verdict = verdictFromValue(tryParseJson(candidate));
    if (verdict) return verdict;
  }
  return { action: "steer", message: trimmed || FALLBACK_CRITIC_MESSAGE };
}

// -- mechanical anomaly detection -----------------------------------------------------------------------------------

export interface ObservedToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: Record<string, unknown>;
}

export interface ObservedToolResult {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly isError: boolean;
  readonly text: string;
  readonly details?: unknown;
  readonly backgrounded?: boolean;
}

export interface ObserveRoundInput {
  readonly conversationId: number;
  readonly runKey: string;
  /** Identifies the round (its assistant entry): observing a round again returns its first result without recounting. */
  readonly roundKey?: string;
  readonly turnCount: number;
  readonly calls: readonly ObservedToolCall[];
  readonly results: readonly ObservedToolResult[];
  readonly thresholds: CriticThresholds;
}

interface RunAnomalyState {
  readonly runKey: string;
  consecutiveFailureKey: string | null;
  consecutiveFailureCount: number;
  readonly fileEditCounts: Map<string, number>;
  lastTurnThresholdTriggered: number;
  /** Rounds already observed, with what they signalled; bounded to the newest `MAX_REMEMBERED_ROUNDS`. */
  readonly rounds: Map<string, AnomalySignal | null>;
}

const MAX_REMEMBERED_ROUNDS = 256;
const FILE_PATH_TOOLS: ReadonlySet<string> = new Set(["edit", "write", "read", "grep", "find"]);
const EDIT_TOOLS: ReadonlySet<string> = new Set(["edit", "write"]);

function excerpt(text: string, max = 500): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function failureSignature(toolName: string, args: Record<string, unknown>): string {
  if (toolName === "bash") {
    const command = args["command"];
    const first = typeof command === "string" ? (command.trim().split(/\r?\n/)[0]?.trim() ?? "") : "";
    return `bash:${first}`;
  }
  if (FILE_PATH_TOOLS.has(toolName)) {
    const raw = args["path"];
    return `${toolName}:${typeof raw === "string" && raw !== "" ? path.normalize(raw) : ""}`;
  }
  return toolName;
}

/** Whether a bash call only started (or auto-backgrounded into) a background job instead of finishing a check. */
function isBackgroundStart(args: Record<string, unknown>, res: ObservedToolResult): boolean {
  if (args["background"] === true || res.backgrounded === true) return true;
  if (
    res.details !== null &&
    typeof res.details === "object" &&
    !Array.isArray(res.details) &&
    (res.details as Record<string, unknown>)["backgrounded"] === true
  ) {
    return true;
  }
  return /^Command (?:moved to|already recorded as) background job job:[0-9A-Za-z-]+/.test(res.text.trimStart());
}

/** Counts per-run patterns that suggest a worker is stuck. State resets when a conversation starts a new run. */
export class AnomalyTracker {
  readonly #byConversation = new Map<number, RunAnomalyState>();

  #state(conversationId: number, runKey: string): RunAnomalyState {
    const existing = this.#byConversation.get(conversationId);
    if (existing && existing.runKey === runKey) return existing;
    const fresh: RunAnomalyState = {
      runKey,
      consecutiveFailureKey: null,
      consecutiveFailureCount: 0,
      fileEditCounts: new Map(),
      lastTurnThresholdTriggered: 0,
      rounds: new Map(),
    };
    this.#byConversation.set(conversationId, fresh);
    return fresh;
  }

  /** Whether `roundKey` was observed already in this run. */
  hasObserved(conversationId: number, runKey: string, roundKey: string): boolean {
    const state = this.#byConversation.get(conversationId);
    return state !== undefined && state.runKey === runKey && state.rounds.has(roundKey);
  }

  /** Drop everything tracked for a conversation. */
  forget(conversationId: number): void {
    this.#byConversation.delete(conversationId);
  }

  observeRound(input: ObserveRoundInput): AnomalySignal | null {
    const state = this.#state(input.conversationId, input.runKey);
    if (input.roundKey !== undefined) {
      const seen = state.rounds.get(input.roundKey);
      if (seen !== undefined || state.rounds.has(input.roundKey)) return seen ?? null;
    }
    const signal = this.#observe(state, input);
    if (input.roundKey !== undefined) {
      state.rounds.set(input.roundKey, signal);
      if (state.rounds.size > MAX_REMEMBERED_ROUNDS) {
        const oldest = state.rounds.keys().next();
        if (!oldest.done) state.rounds.delete(oldest.value);
      }
    }
    return signal;
  }

  #observe(state: RunAnomalyState, input: ObserveRoundInput): AnomalySignal | null {
    const { thresholds } = input;
    const callById = new Map(input.calls.map((call) => [call.id, call]));
    let triggered: AnomalySignal | null = null;

    for (const res of input.results) {
      const args = callById.get(res.toolCallId)?.arguments ?? {};
      const signature = failureSignature(res.toolName, args);

      if (res.isError) {
        if (signature === state.consecutiveFailureKey) {
          state.consecutiveFailureCount += 1;
        } else {
          state.consecutiveFailureKey = signature;
          state.consecutiveFailureCount = 1;
        }
        const limit = thresholds.consecutiveToolFailures;
        if (limit > 0 && state.consecutiveFailureCount >= limit) {
          state.consecutiveFailureCount = 0;
          state.consecutiveFailureKey = null;
          triggered ??= {
            kind: "consecutive_tool_failures",
            key: signature,
            count: limit,
            threshold: limit,
            summary: `${limit} consecutive failures of ${signature}`,
            details: { toolName: res.toolName, toolCallId: res.toolCallId, lastError: excerpt(res.text) },
          };
        }
      } else {
        const backgroundStart = res.toolName === "bash" && isBackgroundStart(args, res);
        // Only a foreground success of the very thing that was failing breaks the streak; unrelated successful calls
        // (reads, edits, other commands) or starting a background job must not hide a stuck loop.
        if (!backgroundStart && signature === state.consecutiveFailureKey) {
          state.consecutiveFailureCount = 0;
          state.consecutiveFailureKey = null;
        }
        // A passing foreground bash run is the intervening check that clears the edit counts. Starting a background
        // job validates nothing.
        if (res.toolName === "bash" && !backgroundStart) state.fileEditCounts.clear();
      }

      const rawPath = args["path"];
      if (EDIT_TOOLS.has(res.toolName) && typeof rawPath === "string" && rawPath !== "") {
        const filePath = path.normalize(rawPath);
        const nextCount = (state.fileEditCounts.get(filePath) ?? 0) + 1;
        state.fileEditCounts.set(filePath, nextCount);
        const limit = thresholds.repeatedFileEditsWithoutCheck;
        if (limit > 0 && nextCount >= limit && triggered === null) {
          state.fileEditCounts.set(filePath, 0);
          triggered = {
            kind: "repeated_file_edits_without_check",
            key: filePath,
            count: nextCount,
            threshold: limit,
            summary: `${nextCount} edits to ${filePath} without a passing bash check`,
            details: { toolName: res.toolName, toolCallId: res.toolCallId, path: filePath },
          };
        }
      }
    }

    const maxTurns = thresholds.maxTurnsPerAssignment;
    if (
      triggered === null &&
      maxTurns > 0 &&
      input.turnCount > maxTurns &&
      (state.lastTurnThresholdTriggered === 0 || input.turnCount >= state.lastTurnThresholdTriggered + maxTurns)
    ) {
      state.lastTurnThresholdTriggered = input.turnCount;
      triggered = {
        kind: "assignment_turn_limit",
        key: "turns",
        count: input.turnCount,
        threshold: maxTurns,
        summary: `assignment reached ${input.turnCount} turns (limit ${maxTurns})`,
        details: { turnCount: input.turnCount },
      };
    }
    return triggered;
  }
}

// -- watchdog task and extension ------------------------------------------------------------------------------------

/** The worker a conversation belongs to, as the watchdog sees it. */
export interface CriticWatchdogWorkerContext {
  readonly conversationId: number;
  readonly scopeRef: string;
  readonly workerRef: string;
  readonly role: WorkerRole;
  readonly privacyTier: PrivacyTier;
}

export interface CriticRunInput {
  readonly conversationId: number;
  readonly scopeRef: string;
  readonly targetWorkerRef: string;
  readonly targetRole: WorkerRole;
  readonly privacyTier: PrivacyTier;
  readonly signal: AnomalySignal;
  /** Aborted when the watchdog task is aborted or its invocation ends. */
  readonly abortSignal: AbortSignal;
}

export interface CriticRunResult {
  readonly verdict: CriticVerdict;
  /** The read-only critic worker that produced the verdict; null when none ran. */
  readonly criticWorkerRef: string | null;
  /** The critic's full answer or report, when stored. */
  readonly artifactRef: string | null;
}

export interface CriticAdvisoryInput {
  readonly scopeRef: string;
  readonly targetWorkerRef: string;
  readonly criticWorkerRef: string | null;
  readonly signal: AnomalySignal;
  readonly verdict: CriticVerdict;
  readonly artifactRef: string | null;
}

export interface CriticExtensionOptions {
  /** Extension name; default `neul.critic-watchdog`. */
  readonly name?: string;
  /** The worker behind a conversation; undefined for conversations the watchdog ignores. */
  readonly getWorkerContext: (
    conversationId: number,
  ) => CriticWatchdogWorkerContext | undefined | Promise<CriticWatchdogWorkerContext | undefined>;
  /** Default `DEFAULT_CRITIC_THRESHOLDS`. */
  readonly getThresholds?: (worker: CriticWatchdogWorkerContext) => CriticThresholds | Promise<CriticThresholds>;
  /** Run the read-only critic on a signal and return its verdict. */
  readonly runCritic: (input: CriticRunInput) => Promise<CriticRunResult>;
  readonly recordAdvisory: (advisory: CriticAdvisoryInput) => void | Promise<void>;
  /**
   * Submit `message` to the worker's conversation as a steer (`whenBusy: "steer"`); `requestId` is stable across
   * reruns of the same watchdog task, for idempotent admission.
   */
  readonly submitSteer: (
    conversationId: number,
    message: string,
    options?: { readonly requestId?: string },
  ) => Promise<unknown>;
  readonly onTriggered?: (worker: CriticWatchdogWorkerContext, signal: AnomalySignal) => void | Promise<void>;
  /** Called before the watchdog ends the worker's run on a `pause` verdict. */
  readonly onPause?: (
    worker: CriticWatchdogWorkerContext,
    signal: AnomalySignal,
    verdict: CriticVerdict,
  ) => void | Promise<void>;
  /** Failures the watchdog absorbs (a critic that failed, a steer that was rejected). */
  readonly onError?: (error: unknown, stage: string) => void;
}

export const CRITIC_WATCHDOG_EXTENSION_NAME = "neul.critic-watchdog";
export const CRITIC_WATCHDOG_TASK_NAME = "neul.critic-watchdog";

type CriticSignalJson = {
  readonly kind: AnomalySignalKind;
  readonly key: string;
  readonly count: number;
  readonly threshold: number;
  readonly summary: string;
  readonly details: JsonObject;
};

type CriticTaskInput = {
  readonly conversationId: number;
  readonly signal: CriticSignalJson;
};

type CriticTaskCheckpoint = { readonly phase: "run" };

type CriticResultJson = {
  readonly verdict: JsonObject;
  readonly criticWorkerRef: string | null;
  readonly artifactRef: string | null;
};

function toJsonObject(value: Record<string, unknown>): JsonObject {
  try {
    const parsed: unknown = JSON.parse(JSON.stringify(value));
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as JsonObject) : {};
  } catch {
    return {};
  }
}

function signalToJson(signal: AnomalySignal): CriticSignalJson {
  return {
    kind: signal.kind,
    key: signal.key,
    count: signal.count,
    threshold: signal.threshold,
    summary: signal.summary,
    details: toJsonObject(signal.details),
  };
}

function signalFromJson(json: CriticSignalJson): AnomalySignal {
  return { ...json, details: { ...json.details } };
}

function resultToJson(result: CriticRunResult): CriticResultJson {
  const verdict: JsonObject = { action: result.verdict.action, message: result.verdict.message };
  if (result.verdict.rationale !== undefined) verdict["rationale"] = result.verdict.rationale;
  return { verdict, criticWorkerRef: result.criticWorkerRef, artifactRef: result.artifactRef };
}

function resultFromJson(json: CriticResultJson): CriticRunResult {
  return {
    verdict: verdictFromValue(json.verdict) ?? { action: "steer", message: FALLBACK_CRITIC_MESSAGE },
    criticWorkerRef: json.criticWorkerRef,
    artifactRef: json.artifactRef,
  };
}

const COMPLETED_NO_DECISION = { status: "terminal", outcome: { status: "completed", result: {} } } as const;
const COMPLETED_TERMINATE = { status: "terminal", outcome: { status: "completed", result: { terminate: true } } } as const;

function textOf(content: readonly unknown[]): string {
  const parts: string[] = [];
  for (const block of content) {
    if (block !== null && typeof block === "object" && (block as { type?: unknown }).type === "text") {
      const text = (block as { text?: unknown }).text;
      if (typeof text === "string") parts.push(text);
    }
  }
  return parts.join("\n");
}

export function createCriticWatchdogExtension(options: CriticExtensionOptions): {
  extension: Extension;
  tracker: AnomalyTracker;
} {
  const tracker = new AnomalyTracker();
  const reportError = (error: unknown, stage: string): void => {
    try {
      options.onError?.(error, stage);
    } catch {
      // A failing reporter must not break the watchdog.
    }
  };

  const CriticWatchdogTask = defineTask<CriticTaskInput, CriticTaskCheckpoint, AfterToolsDecision>({
    name: CRITIC_WATCHDOG_TASK_NAME,
    version: 1,
    initial: () => ({ phase: "run" }),
    phases: {
      run: async (task, runtime, context) => {
        const { conversationId } = task.input;
        const signal = signalFromJson(task.input.signal);
        const worker = await options.getWorkerContext(conversationId);
        if (!worker) {
          await runtime.commit(() => COMPLETED_NO_DECISION, context);
          return;
        }

        // The critic runs once per task: a rerun after a crash reuses its stored verdict.
        let stored = await runtime.memo<CriticResultJson>("critic-result", context);
        if (stored === undefined) {
          let result: CriticRunResult;
          try {
            result = await options.runCritic({
              conversationId,
              scopeRef: worker.scopeRef,
              targetWorkerRef: worker.workerRef,
              targetRole: worker.role,
              privacyTier: worker.privacyTier,
              signal,
              abortSignal: runtime.signal,
            });
          } catch (error) {
            if (runtime.signal.aborted) throw error;
            reportError(error, "run_critic");
            result = {
              verdict: { action: "steer", message: `${signal.summary}. ${FALLBACK_CRITIC_MESSAGE}` },
              criticWorkerRef: null,
              artifactRef: null,
            };
          }
          stored = await runtime.memo<CriticResultJson>("critic-result", resultToJson(result), context);
        }
        const { verdict, criticWorkerRef, artifactRef } = resultFromJson(stored);

        const recorded = await runtime.memo<boolean>("advisory-recorded", context);
        if (recorded !== true) {
          await options.recordAdvisory({
            scopeRef: worker.scopeRef,
            targetWorkerRef: worker.workerRef,
            criticWorkerRef,
            signal,
            verdict,
            artifactRef,
          });
          await runtime.memo<boolean>("advisory-recorded", true, context);
        }

        if (verdict.action === "pause") {
          // No steer here: the run ends at this round, and a queued steer would start a new run at the final boundary.
          try {
            await options.onPause?.(worker, signal, verdict);
          } catch (error) {
            reportError(error, "on_pause");
          }
          await runtime.commit(() => COMPLETED_TERMINATE, context);
          return;
        }

        // Admitted while the generation still owns the run, so the `postTools` boundary that ends this round places it
        // before the next model request.
        try {
          await options.submitSteer(
            conversationId,
            `[Critic Watchdog — ${verdict.action}] (${signal.summary})\n${verdict.message}`,
            { requestId: JSON.stringify(["critic-watchdog", runtime.taskId]) },
          );
        } catch (error) {
          // The conversation may have gone idle or been paused meanwhile (`ConversationIdle`); the advisory is recorded.
          reportError(error, "submit_steer");
        }
        await runtime.commit(() => COMPLETED_NO_DECISION, context);
      },
    },
    abort: async (_task, runtime, context) => {
      await runtime.commit(() => COMPLETED_NO_DECISION, context);
    },
  });

  const afterTools = hook(GenerationTask, {
    afterTools: async (assistantId, resultIds, api, context) => {
      try {
        const conversationId: number = api.conversationId;
        const worker = await options.getWorkerContext(conversationId);
        if (!worker || worker.role === "critic" || worker.role === "researcher") return undefined;

        const live = await api.snapshot(LiveDoc, api.conversationId, context);
        const runKey = String(live?.run?.first ?? "run");
        const turnCount = live?.run?.turns ?? 1;
        const roundKey = String(assistantId);
        const alreadyObserved = tracker.hasObserved(conversationId, runKey, roundKey);

        const assistantEntry = await api.entry(AssistantEntry, assistantId, context);
        const resultEntries = await Promise.all(resultIds.map((id) => api.entry(ToolResultEntry, id, context)));

        const calls: ObservedToolCall[] = [];
        const assistantMessage = assistantEntry?.model?.[0];
        if (assistantMessage?.role === "assistant") {
          for (const block of assistantMessage.content) {
            if (block.type === "toolCall") calls.push({ id: block.id, name: block.name, arguments: block.arguments });
          }
        }
        const results: ObservedToolResult[] = [];
        for (const entry of resultEntries) {
          const message = entry?.model?.[0];
          if (message?.role !== "toolResult") continue;
          const details = (message as { details?: unknown }).details;
          const hasJobRefDiagnostic = entry?.data?.diagnostics?.some((d) => d.code === "job_ref") === true;
          results.push({
            toolCallId: message.toolCallId,
            toolName: message.toolName,
            isError: message.isError,
            text: textOf(message.content),
            ...(details !== undefined ? { details } : {}),
            ...(hasJobRefDiagnostic ? { backgrounded: true } : {}),
          });
        }

        const thresholds = (await options.getThresholds?.(worker)) ?? DEFAULT_CRITIC_THRESHOLDS;
        const signal = tracker.observeRound({ conversationId, runKey, roundKey, turnCount, calls, results, thresholds });
        if (!signal) return undefined;

        if (!alreadyObserved) {
          try {
            await options.onTriggered?.(worker, signal);
          } catch (error) {
            reportError(error, "on_triggered");
          }
        }
        const input: CriticTaskInput = { conversationId, signal: signalToJson(signal) };
        return { tasks: [hookTask(CriticWatchdogTask, input)] };
      } catch (error) {
        reportError(error, "after_tools");
        return undefined;
      }
    },
  });

  const extension: Extension = {
    name: options.name ?? CRITIC_WATCHDOG_EXTENSION_NAME,
    hooks: [afterTools],
    tasks: [CriticWatchdogTask],
  };
  return { extension, tracker };
}

