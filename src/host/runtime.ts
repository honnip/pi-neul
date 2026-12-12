import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createAssistantMessageEventStream,
  isContextOverflow,
  isRetryableAssistantError,
  type Api,
  type AssistantMessage,
  type Model,
  type Models,
} from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import {
  AssistantEntry,
  Harness,
  ProviderDoc,
  ToolResultEntry,
  UserEntry,
  createRegistry,
  type Conversation,
  type ConversationId,
  type Cursor,
  type EntryId,
  type Extension,
  type ModelRef,
  type SubmissionId,
  type SubmissionRecord,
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
  CHECK_SAMPLE_PREFIX,
  type CallerScope,
  type ChatRecord,
  type CheckOutcomeKind,
  type CommandRecord,
  type ConversationScope,
  type CreateTaskFromChatInput,
  type CreateTaskResult,
  DEFAULT_MAX_CONCURRENT_IMPL,
  DecisionConflictError,
  GitIsolationDeferredError,
  TaskTransitionError,
  type DecisionRecord,
  type DelegateInput,
  type DelegateResult,
  type DelegateRole,
  type DelegateUnitInput,
  type DelegateUnitResult,
  type DelegationServiceV1,
  type EventRecord,
  type InstructionMode,
  type InstructionRecord,
  type IntegrateImplInput,
  type IntegrateImplResult,
  type JobKind,
  type JobRecord,
  type JobStatus,
  Ledger,
  type LoadedSkill,
  type NeulPlugin,
  type NotificationRecord,
  PluginManager,
  type PrivacyTier,
  type ProjectReadinessSummary,
  type ProjectRecord,
  type ProjectsServiceV1,
  type BudgetCallContext,
  type BudgetCapTrigger,
  type BudgetsServiceV1,
  type ErrorRecord,
  type ErrorsServiceV1,
  type OwnerRuleRecord,
  type RuleActivityRecord,
  type BudgetStatus,
  type ProviderRateLimits,
  type SpendSummary,
  BUDGET_CAP_DECISION,
  REASONING_EFFORTS,
  type ReadinessRow,
  type ReasoningEffort,
  type RoleOutcomeInput,
  type RefExcerpt,
  type RegisterProjectInput,
  ROLE_ALLOWED_TOOLS,
  type RoleModelRef,
  type RoleOverridesMap,
  type RoleSettingsRecord,
  SecretStore,
  type SkillSummary,
  type StoredCommandRecord,
  type TaskActivityRecord,
  type TaskCheckRecord,
  type TaskDeliveryResult,
  type TaskDiff,
  type TaskRecord,
  type TaskStatus,
  type TurnRecord,
  UNCERTAIN_WRITE_DECISION,
  type UpdateProjectInput,
  WORKER_ROLES,
  type WorkerRole,
  type WorkerSessionRecord,
  type WorktreeAllocation,
  canAccessTier,
  canonicalizePathForGuard,
  createKernelGateExtension,
  ensureStateDir,
  isCanonicalRef,
  isPrivacyTier,
  isProtectedPath,
  isReasoningEffort,
  isValidGitHash,
  isWorkerRole,
  mintRef,
  tierRank,
  utf8SafePrefix,
} from "../kernel/index.ts";
import { QuestionAnsweredSignal, createBoardPlugin } from "../plugins/board/plugin.ts";
import { createFilesPlugin } from "../plugins/files/plugin.ts";
import { createOrchestrationPlugin } from "../plugins/orchestration/plugin.ts";
import { ForgeError, parseGitHubRemote, type ForgeAdapter } from "../plugins/projects/forge.ts";
import { runGit, sanitizeGitUrl, worktreeOwnerRepo } from "../plugins/projects/git.ts";
import { ProjectGrantError, createProjectsPlugin } from "../plugins/projects/plugin.ts";
import { DEFAULT_NEUL_REPO_ROOT } from "../plugins/projects/self-repo.ts";
import {
  SelfUpdateError, applyUpdate, changedPaths, inspectCheckout, needsRestart, planUpdate, rollbackCheckout, rollbackTarget,
  type AcceptedDelivery, type SelfUpdateStatus,
} from "./self-update.ts";
import { createBudgetsPlugin } from "../plugins/budgets/plugin.ts";
import { createErrorsPlugin } from "../plugins/errors/plugin.ts";
import { BUILTIN_RULES, OwnerRules } from "./rules.ts";
import { errorClass, failureCategory, type TaskAuditSummary } from "./audit.ts";
import { runGuardedProjectGit } from "../plugins/projects/self-repo.ts";
import { createRefsPlugin } from "../plugins/refs/plugin.ts";
import { createSearchPlugin } from "../plugins/search/plugin.ts";
import { createShellPlugin } from "../plugins/shell/plugin.ts";
import {
  hasLiveGroupMembers, readProcStartTicks, readProcStat, resolveBashExecutable, terminateProcessGroup,
} from "../plugins/shell/process-utils.ts";
import { discoverSkills, isValidSkillName, loadSkillFile } from "../plugins/skills/loader.ts";
import { createSkillsPlugin } from "../plugins/skills/plugin.ts";
import { AuthManager, type AuthManagerOptions } from "./auth.ts";
import { ExternalCounter } from "./counter.ts";
import { CrashController, type CrashPoint } from "./crash-points.ts";
import {
  type CriticAdvisoryInput,
  type CriticRunInput,
  type CriticRunResult,
  type CriticVerdict,
  type CriticWatchdogWorkerContext,
  type AnomalySignal,
  createCriticWatchdogExtension,
  parseCriticVerdict,
} from "./critic.ts";
import { type ActiveCommandInfo, NeulExecutionEnv, type WritePolicy, inspectFile } from "./env.ts";
import { BackgroundJobManager, isPidPresent } from "./jobs.ts";
import {
  type EligibleModelOption,
  ModelManager,
  type ModelUsage,
  type ProviderSettingsView,
  type RoleModelResolutionResult,
  SettingsError,
} from "./models.ts";
import { buildRoleSystemPrompt, loadRoleMarkdown } from "./roles.ts";
import type { ScriptedModelHandler, ScriptedModelSpec, ScriptedProviderSpec } from "./scripted-model.ts";

export class InvalidDecisionActionError extends Error {}

/** A named model the owner asked for cannot run the work; never replaced by another model. */
export class ModelSelectionError extends Error {
  readonly status: number;
  readonly code: string;
  readonly requiredTier: PrivacyTier;
  readonly alternatives: readonly EligibleModelOption[];

  constructor(resolution: FailedResolution) {
    super(resolution.message);
    this.name = "ModelSelectionError";
    this.code = resolution.code;
    this.status = resolution.code === "model_not_found"
      ? 404
      : resolution.code === "under_tier_model" || resolution.code === "unclassified_model" ? 403 : 400;
    this.requiredTier = resolution.requiredTier;
    this.alternatives = resolution.alternatives;
  }
}

/** Role overrides are pre-start settings: once a task has started they can no longer change. */
export class TaskRoleOverrideConflictError extends Error {
  readonly status = 409;
  readonly code = "task_already_started";

  constructor(taskRef: string, status: TaskStatus | "starting") {
    super(`Task ${taskRef} is ${status}; role overrides can only change while it is queued.`);
    this.name = "TaskRoleOverrideConflictError";
  }
}

export class PrivacyTierConflictError extends Error {
  readonly status = 409;
  readonly code = "privacy_tier_conflict";
}

export class StaleDecisionError extends Error {
  readonly status = 409;
  readonly code = "stale_decision";
  readonly freshDecisionRef?: string;
  readonly newBaseCommit?: string;

  constructor(freshDecisionRef?: string, newBaseCommit?: string) {
    super("This delivery approval is stale. Review the task against the current base before approving delivery.");
    this.name = "StaleDecisionError";
    this.freshDecisionRef = freshDecisionRef;
    this.newBaseCommit = newBaseCommit;
  }
}

export class CheckRequiredError extends Error {
  readonly status = 400;
  readonly code = "check_required";
}

export interface NeulHostOptions {
  stateDir?: string;
  cwd: string;
  scriptedModel?: ScriptedModelSpec;
  scriptedHandler?: ScriptedModelHandler;
  autoClassifyFaux?: boolean;
  /** Further scripted providers next to `faux`, for multi-provider routing fixtures. */
  extraProviders?: readonly ScriptedProviderSpec[];
  privacyTier?: PrivacyTier;
  counterFile?: string;
  crashAt?: CrashPoint;
  extraPlugins?: readonly NeulPlugin[];
  grants?: ActivateOptions["grants"];
  forge?: ForgeAdapter;
  neulRepoRoot?: string | null;
  auth?: Omit<AuthManagerOptions, "ledger" | "configDir">;
  /** Directory of role Markdown files; default the repository's `roles/`. Read fresh on every turn. */
  rolesDir?: string;
  /** Owner's custom skills directory; default `<config>/skills`. The repository's `skills/` is always discovered. */
  skillsDir?: string;
  /** How long a foreground `bash` call runs before it moves to a background job; default 5000 ms. */
  shellAutoBackgroundMs?: number;
  /** SIGTERM → SIGKILL grace when stopping a shell process group; default 1500 ms. */
  shellCancelGraceMs?: number;
  /** Leave background shell processes running on `close()` (as a crash would); default false. */
  preserveShellProcessesOnClose?: boolean;
  /** Test hook: how candidate check process groups are stopped; default `terminateProcessGroup`. */
  terminateCheckProcessGroup?: typeof terminateProcessGroup;
  /** Clock for budget periods, provider cooldowns and Wait resumes; default `Date.now`. */
  now?: () => number;
  /**
   * Restarts the process (the CLI closes the host and starts the same command again). Without it, Settings can apply
   * an update but the owner restarts the server by hand.
   */
  onRestartRequested?: () => void;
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
  /** `raise_cap` on a budget cap decision: the one-time raise in USD. */
  raiseUsd?: number;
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
  readonly kind: "user" | "assistant" | "tool_result" | "decision" | "task_report" | "job_update";
  readonly text: string;
  readonly data?: unknown;
  readonly toolName?: string;
  readonly toolCallId?: string;
  readonly details?: unknown;
  readonly isError?: boolean;
  readonly toolCalls?: readonly { readonly id: string; readonly name: string; readonly arguments: unknown }[];
  // `job_update` rows only.
  readonly id?: string;
  readonly createdAt?: string | null;
  readonly jobRef?: string;
  readonly jobKind?: JobKind;
  readonly status?: JobStatus;
  readonly originToolCallId?: string | null;
  readonly workerRef?: string | null;
  readonly exitCode?: number | null;
  readonly durationMs?: number | null;
  readonly summary?: string | null;
  readonly artifactRef?: string | null;
  readonly errorMessage?: string | null;
}

/** Payload of a `neul.job_update` transcript entry; shell and researcher jobs share it. */
export interface JobUpdatePayload {
  readonly jobRef: string;
  readonly kind: JobKind;
  readonly status: JobStatus;
  readonly label: string;
  readonly originToolCallId: string | null;
  readonly workerRef: string | null;
  readonly exitCode: number | null;
  readonly durationMs: number | null;
  readonly summary: string | null;
  readonly artifactRef: string | null;
  readonly errorMessage: string | null;
  readonly createdAt: string;
}

export const JOB_UPDATE_ENTRY_KIND = "neul.job_update";

export interface RoleDefaultsView {
  readonly roles: Record<WorkerRole, RoleSettingsRecord>;
  readonly workerRoles: readonly WorkerRole[];
  readonly reasoningEfforts: readonly ReasoningEffort[];
  readonly availableModels: { readonly public: readonly unknown[]; readonly private: readonly unknown[] };
  readonly catalog: readonly ProviderSettingsView[];
}

export interface TaskDetail {
  readonly candidateRepoPath?: string | null;
  readonly task: TaskRecord;
  readonly activity: TaskActivityRecord[];
  readonly instructions: InstructionRecord[];
  readonly leadWorker: WorkerSessionRecord | null;
  readonly workers: WorkerSessionRecord[];
  readonly jobs: JobRecord[];
  readonly checks: TaskCheckRecord[];
  readonly overlapFiles: string[];
  readonly overlapByWorker: Record<string, string[]>;
  readonly deliveryResult: TaskDeliveryResult | null;
  readonly peakConcurrentImpl: number;
  /** The task's model spend (each child worker counted once) and its own cap, if any. */
  readonly spend: SpendSummary & { readonly capUsd: number | null };
}

export interface TaskEntries {
  readonly task: TaskRecord;
  readonly messages: NormalizedChatMessage[];
  readonly instructions: InstructionRecord[];
  readonly jobs: JobRecord[];
}

export interface WorkerDetail {
  readonly worker: WorkerSessionRecord;
  readonly diff: TaskDiff | null;
  readonly messages: NormalizedChatMessage[];
  readonly jobs: JobRecord[];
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
  readonly effectiveTier?: PrivacyTier;
  readonly contentTier?: PrivacyTier;
  readonly referencedRefs?: readonly string[];
  readonly confirmTierEscalation?: boolean;
  readonly allowDuplicate?: boolean;
  readonly autoStart?: boolean;
  readonly wait?: boolean;
  /** Pre-start role settings for this task; validated against the task's tier. */
  readonly roleOverrides?: unknown;
  /** Set by the host for a task an owner rule opens; never taken from a request. */
  readonly originRuleRef?: string;
}

/** Whether a chat's model still qualifies for the chat's tier (after a raise, say). */
export interface ChatModelCompatibility {
  readonly eligible: boolean;
  readonly model: RoleModelRef | null;
  readonly code?: string;
  readonly message?: string;
  readonly alternatives: readonly EligibleModelOption[];
  /** Offer to continue in a new chat when the current model no longer qualifies. */
  readonly suggestNewChat: boolean;
}

export interface ProjectReadinessOptions {
  /** The draft's tier when already known. */
  readonly effectiveTier?: PrivacyTier;
  /** The origin chat whose content is passed to the draft. */
  readonly chatRef?: string;
  readonly originChatRef?: string;
  /** Tier of conversation content passed to the draft. */
  readonly contentTier?: PrivacyTier;
  /** Refs the draft references; only their tiers are read. */
  readonly referencedRefs?: readonly string[];
}

const REPO_SKILLS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "skills");

/** Delegated roles that never write or spawn processes. */
const READ_ONLY_ROLES: ReadonlySet<string> = new Set<WorkerRole>(["planner", "reviewer", "researcher", "critic"]);
const LEAD_DELEGATE_ROLES: ReadonlySet<string> = new Set<DelegateRole>(["researcher", "planner", "reviewer", "impl"]);
const DELIVERY_DECISION_KINDS = ["merge", "unchecked_merge", "self_change"] as const;
/** Actions that approve a delivery decision (the same set accepts a self-change and recognizes it afterwards). */
const DELIVERY_APPROVAL_ACTIONS: ReadonlySet<string> = new Set(["approve", "merge", "deliver"]);
type DeliveryDecisionKind = typeof DELIVERY_DECISION_KINDS[number];
const TERMINAL_TASK_STATUSES: ReadonlySet<TaskStatus> = new Set(["completed", "failed", "cancelled"]);
const CHECK_OUTPUT_PREVIEW_BYTES = 16 * 1024;

/** Whether a check's leader is gone (exited, reaped or its PID reused) and its process group has no live member. */
function checkProcessStopped(pid: number, pgid: number, procStartTicks: string | null): boolean {
  const stat = readProcStat(pid);
  const leaderGone = stat === null || stat.state === "Z" || stat.state === "X" ||
    (procStartTicks !== null && stat.startTicks !== procStartTicks);
  return leaderGone && !hasLiveGroupMembers(pgid);
}
/** A worker answer longer than this is stored as an artifact and summarized. */
const INLINE_ANSWER_LIMIT = 2000;
const SUMMARY_LIMIT = 400;

function warn(message: string, error: unknown): void {
  const detail = error instanceof Error ? error.message : String(error);
  process.emitWarning(`${message}: ${detail}`, { code: "NEUL_HOST" });
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function higherTier(a: PrivacyTier, b: PrivacyTier | undefined): PrivacyTier {
  return b !== undefined && tierRank(b) > tierRank(a) ? b : a;
}

/** One concise line of `text`, at most `max` characters. */
function summarize(text: string, max = SUMMARY_LIMIT): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  return collapsed.length > max ? `${collapsed.slice(0, max - 1)}…` : collapsed;
}

function firstLine(text: string, max = 80): string {
  const line = text.trim().split(/\r?\n/)[0]?.trim() ?? "";
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

function decisionDetails(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" ? value as Record<string, unknown> : {};
}

function isDeliveryDecision(kind: string): kind is DeliveryDecisionKind {
  return DELIVERY_DECISION_KINDS.some((value) => value === kind);
}

function classifyRiskNotices(diff: TaskDiff, checkCommandChanged: boolean): {
  riskNotices: string[];
  requiresRestart: boolean;
} {
  const files = [...new Set(diff.files.flatMap(({ path, oldPath }) => oldPath ? [oldPath, path] : [path]))].sort();
  const kernel = files.filter((file) => /^(?:src\/(?:kernel|plugins|host)\/|scripts\/|package(?:-lock)?\.json$|tsconfig)/.test(file));
  const safetyTests = files.filter((file) =>
    /^test\/(?:(?:stage2a|plugins-boundary|recovery-fixture|kernel)\.test\.ts$|.*(?:security|safety|kernel|recovery|boundary))/i.test(file),
  );
  const policy = files.filter((file) => /(?:^|\/)\.neul(?:[./]|$)|(?:^|\/)(?:project[-.]config|neul\.config)/i.test(file));
  const riskNotices: string[] = [];
  if (kernel.length) riskNotices.push(`Kernel or tooling changes: ${kernel.join(", ")}`);
  if (safetyTests.length) riskNotices.push(`Safety test changes: ${safetyTests.join(", ")}`);
  if (policy.length) riskNotices.push(`Project policy changes: ${policy.join(", ")}`);
  if (checkCommandChanged || kernel.length || safetyTests.length || policy.length) {
    riskNotices.push("Policy-change risk: Review changes to project policy, safety tests, or check tooling against the accepted project configuration.");
  }
  return {
    riskNotices,
    requiresRestart: files.some((file) => !/^(?:roles\/[^/]+\.md|skills\/[^/]+\/SKILL\.md)$/.test(file)),
  };
}

type FailedResolution = Extract<RoleModelResolutionResult, { ok: false }>;
type OkResolution = Extract<RoleModelResolutionResult, { ok: true }>;

/** Denials caused by momentary availability (rate limit, concurrency, budget), not by the model's configuration. */
const WITHHELD_WORKER_RESULT = "Result withheld: task privacy tier rose above the active turn's tier; finish this turn so the lead resumes at the raised tier.";

const AVAILABILITY_DENIALS: ReadonlySet<string> = new Set(["rate_limited", "concurrency_full", "budget_cap_reached"]);
/** A principal command's outcome sample key; the same on the live path and in restart recovery. */
function principalSampleKey(cmd: Pick<StoredCommandRecord, "type" | "scope" | "id">): string {
  return cmd.type === "chat.turn" ? `chat-turn:${cmd.id}` : `command:${JSON.stringify([cmd.scope, cmd.id])}`;
}

/** Validation passes over a task's role overrides before giving up on a model configuration that keeps changing. */
const ROLE_OVERRIDE_VALIDATION_PASSES = 5;

/** Whether two snapshots of a chat select its principal model the same way, for the same tier. */
function sameChatModelInputs(a: ChatRecord, b: ChatRecord): boolean {
  return a.privacyTier === b.privacyTier && a.modelMode === b.modelMode &&
    a.model?.provider === b.model?.provider && a.model?.modelId === b.model?.modelId;
}

function describeResolutionFailure(resolution: FailedResolution): string {
  return `[${resolution.code}] ${resolution.message} (requiredTier=${resolution.requiredTier}, settings=${resolution.settingsPath})`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isModelRefValue(value: unknown): value is RoleModelRef {
  return isRecord(value) && typeof value["provider"] === "string" && typeof value["modelId"] === "string";
}

/** The tier recorded for a canonical ref (or a `<ref>#<suffix>` key), from the entity first and the refs table last. */
function refTier(ledger: Ledger, raw: string): PrivacyTier | undefined {
  const ref = raw.split("#")[0]!;
  return ledger.getTask(ref)?.privacyTier ?? ledger.getChat(ref)?.privacyTier ?? ledger.getProject(ref)?.privacyTier ??
    ledger.getWorkerSession(ref)?.privacyTier ?? ledger.getJob(ref)?.privacyTier ?? ledger.getDecision(ref)?.privacyTier ??
    ledger.getRefRecord(ref)?.privacyTier;
}

function isSameOrInside(candidate: string, root: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function pinnedLower(pinned?: PrivacyTier, target?: PrivacyTier): boolean {
  return pinned !== undefined && target !== undefined && tierRank(pinned) < tierRank(target);
}

const PINNED_TURN_LOWER_TIER = "pinned_turn_lower_tier";
const pinnedSteerError = (role: "lead" | "chat") =>
  `The active ${role} turn is pinned to a lower privacy tier; queue the instruction instead so it runs on a qualifying model.`;

/**
 * The tier of an event's data: the highest tier of every entity it names. Secrets and auth events are private, `owner`
 * settings events are public, and a ref the ledger cannot place fails closed to `private`.
 */
function eventPrivacyTier(ledger: Ledger, event: EventRecord): PrivacyTier {
  if (event.type.startsWith("settings.secret.") || event.type.startsWith("auth.")) return "private";
  if (event.ref === "owner" ? !event.type.startsWith("settings.") : refTier(ledger, event.ref) !== "public") {
    return "private";
  }
  const pending: unknown[] = [event.data];
  const seen = new WeakSet<object>();
  while (pending.length > 0) {
    const value = pending.pop();
    if (isCanonicalRef(value) && refTier(ledger, value) !== "public") return "private";
    if (value === null || typeof value !== "object" || seen.has(value)) continue;
    seen.add(value);
    if (Array.isArray(value)) {
      for (const item of value) pending.push(item);
    } else if (isRecord(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value))) {
      if (value["privacyTier"] === "private" || value["requiredTier"] === "private" ||
          value["conversationTier"] === "private") return "private";
      for (const item of Object.values(value)) pending.push(item);
    }
  }
  return "public";
}

function jobErrorMessage(job: JobRecord): string | null {
  const value = job.metadata?.["errorMessage"];
  return typeof value === "string" ? value : null;
}

function jobUpdatePayload(job: JobRecord, createdAt: string): JobUpdatePayload {
  return {
    jobRef: job.jobRef,
    kind: job.kind,
    status: job.status,
    label: job.label,
    originToolCallId: job.originToolCallId,
    workerRef: job.workerRef,
    exitCode: job.exitCode,
    durationMs: job.durationMs,
    summary: job.summary,
    artifactRef: job.artifactRef,
    errorMessage: jobErrorMessage(job),
    createdAt,
  };
}

function jobUpdateText(payload: JobUpdatePayload): string {
  const lines = [`[Background job update] ${payload.jobRef} (${payload.kind}: ${payload.label}) ${payload.status}.`];
  if (payload.originToolCallId) lines.push(`Started by tool call ${payload.originToolCallId}.`);
  if (payload.workerRef) lines.push(`Worker: ${payload.workerRef}`);
  if (payload.exitCode !== null) lines.push(`Exit code: ${payload.exitCode}`);
  if (payload.summary) lines.push(`Summary: ${payload.summary}`);
  if (payload.errorMessage) lines.push(`Error: ${payload.errorMessage}`);
  if (payload.artifactRef) lines.push(`Full output: ${payload.artifactRef} (use resolve_ref to read it).`);
  return lines.join("\n");
}

/** The text of the last assistant message with any text, after `afterEntryId` when given. */
async function finalAssistantText(conv: Conversation, afterEntryId?: EntryId): Promise<string> {
  const { normalized } = await readConversationEntries(conv, afterEntryId);
  for (let i = normalized.length - 1; i >= 0; i--) {
    const message = normalized[i]!;
    if (message.kind === "assistant" && message.text.trim()) return message.text;
  }
  return "";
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
      if (entry.kind === JOB_UPDATE_ENTRY_KIND) {
        // Its model message only tells the parent worker; the transcript shows the structured row.
        const data = (entry.data ?? {}) as Record<string, unknown>;
        const str = (key: string): string | null => (typeof data[key] === "string" ? (data[key] as string) : null);
        const num = (key: string): number | null => (typeof data[key] === "number" ? (data[key] as number) : null);
        const jobRef = str("jobRef") ?? "";
        const status = (str("status") ?? "completed") as JobStatus;
        const summary = str("summary");
        normalized.push({
          entryId,
          kind: "job_update",
          id: String(entryId),
          createdAt: str("createdAt"),
          text: `Job ${jobRef} ${status}${summary ? `: ${summary}` : ""}`,
          data,
          jobRef,
          jobKind: (str("kind") ?? "shell") as JobKind,
          status,
          originToolCallId: str("originToolCallId"),
          workerRef: str("workerRef"),
          exitCode: num("exitCode"),
          durationMs: num("durationMs"),
          summary,
          artifactRef: str("artifactRef"),
          errorMessage: str("errorMessage"),
        });
        continue;
      }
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
            toolCallId: message.toolCallId,
            isError: message.isError,
            text,
            ...(message.details !== undefined ? { details: message.details } : {}),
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

type ActiveRunInfo = ActiveCommandInfo & { readonly privacyTier?: PrivacyTier };

interface PinnedDeliveryDestination {
  readonly remoteName: string | null;
  readonly remoteUrl: string | null;
  readonly forgeKind: string | null;
  readonly forgeOwner: string | null;
  readonly forgeRepo: string | null;
  readonly forgeApiBaseUrl: string | null;
}

interface TrackedConvSubmission {
  readonly instructionRef: string;
  readonly mode: InstructionMode;
  readonly submissionId: number;
  readonly targetTurnRef: string | null;
  readonly wait: () => Promise<{ readonly status: string; readonly reason?: string }>;
}

const REMOTE_ASKPASS_SCRIPT = `#!/bin/sh
case "$1" in
  Username*) printf '%s\\n' 'x-access-token' ;;
  Password*) printf '%s\\n' "$NEUL_FORGE_ASKPASS_SECRET" ;;
  *) exit 1 ;;
esac
`;

/** Host behaviour the runtime's plugins and extensions call back into once the host exists. */
interface HostCallbacks {
  delegate(input: DelegateInput): Promise<DelegateResult>;
  integrateImpl(input: IntegrateImplInput): Promise<IntegrateImplResult>;
  isAnyImplRunningForTask(taskRef: string): boolean;
  deliverJobUpdate(job: JobRecord): Promise<void>;
  emitEvents(): Promise<void>;
  runCritic(input: CriticRunInput): Promise<CriticRunResult>;
  recordAdvisory(input: CriticAdvisoryInput): Promise<void>;
  onCriticTriggered(worker: CriticWatchdogWorkerContext, signal: AnomalySignal): Promise<void>;
  submitSteer(conversationId: number, message: string, options?: { readonly requestId?: string }): Promise<unknown>;
  onCriticPause(worker: CriticWatchdogWorkerContext, signal: AnomalySignal, verdict: CriticVerdict): Promise<void>;
  /** A foreground writer or background shell job of `scopeRef` exited: finishes a Git isolation it deferred. */
  onTaskWriterSettled(scopeRef: string): void;
  /** Throws `GitIsolationDeferredError` while a task or shared-repository writer could see isolation mid-command. */
  assertCanIsolateTask(projectRef: string, taskRef: string): void;
  canPruneSharedRepo(projectRef: string): boolean;
  hasPendingMergeCleanup(repoPath: string): boolean;
  /** A model call was refused for a reached spend cap; runs synchronously before the call returns its error. */
  onBudgetCapReached(trigger: BudgetCapTrigger): void;
}

interface RuntimeBridge {
  service?: BoardServiceV1;
  emitEvents?: () => Promise<void>;
  host?: HostCallbacks;
}

function modelRequestError(model: Model<Api>, errorMessage: string): AssistantMessage {
  return {
    role: "assistant",
    api: model.api,
    provider: model.provider,
    model: model.id,
    content: [],
    usage: {
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "error",
    errorMessage,
    timestamp: Date.now(),
  };
}

/** Tools whose error results are their own messages (not a command's output), so an audit may sample them. */
const AUDIT_SAMPLED_TOOLS: ReadonlySet<string> = new Set(["read", "write", "edit"]);

/** What the budget wrapper needs from the host for one call. */
interface BudgetCallHooks {
  budgets(): BudgetsServiceV1 | undefined;
  context(sessionId: string | undefined): Promise<BudgetCallContext>;
  /** Upper-bound tokens of the call and their cost (`null` when the model's price is unknown). */
  estimate(model: Model<Api>, llmContext: unknown, maxTokens: number | undefined): { tokens: number; reservedUsd: number | null };
  costUsd(model: Model<Api>, usage: AssistantMessage["usage"]): number | null;
  onCapReached(trigger: BudgetCapTrigger): void;
}

function budgetCapMessage(trigger: BudgetCapTrigger): string {
  const period = trigger.capKind === "task" ? "task" : trigger.capKind;
  return `[budget_cap_reached] Out of budget: the ${period} spend cap ($${trigger.capUsd.toFixed(2)}) is reached. ` +
    "Open the Inbox to raise the cap, wait for the reset, or stop.";
}

/**
 * Charges every model call to its scope: waits for the provider's limits, reserves the call's upper-bound cost against
 * the spend caps, then settles it to the actual usage, or releases it when the call fails or is cancelled. A call over
 * a cap is not sent; it returns a non-retryable "out of budget" error.
 */
function wrapModelsWithBudgets(models: Models, hooks: BudgetCallHooks): Models {
  return new Proxy(models, {
    get(target, prop) {
      if (prop === "complete" || prop === "completeSimple" || prop === "stream" || prop === "streamSimple") {
        return (model: Model<Api>, llmContext: Parameters<Models["streamSimple"]>[1], options?: Parameters<Models["streamSimple"]>[2]) => {
          const budgets = hooks.budgets();
          if (!budgets) return target[prop](model, llmContext, options);
          type Started = { readonly denied: AssistantMessage } | {
            readonly finish: (message: AssistantMessage | undefined, error?: unknown) => void;
          };
          const begin = async (): Promise<Started> => {
            const estimate = hooks.estimate(model, llmContext, options?.maxTokens);
            const releaseSlot = await budgets.acquireProvider(model.provider, estimate.tokens, options?.signal);
            try {
              const callContext = await hooks.context(options?.sessionId);
              const callKey = `call:${crypto.randomUUID()}`;
              const reserved = budgets.reserveCall({
                ...callContext, callKey, provider: model.provider, modelId: model.id, reservedUsd: estimate.reservedUsd,
              });
              if (!reserved.ok) {
                releaseSlot(null);
                hooks.onCapReached(reserved.trigger);
                return { denied: modelRequestError(model, budgetCapMessage(reserved.trigger)) };
              }
              let finished = false;
              return {
                finish(message, error) {
                  if (finished) return;
                  finished = true;
                  try {
                    if (message && message.stopReason !== "error" && message.stopReason !== "aborted") {
                      budgets.settleCall(callKey, {
                        actualCostUsd: hooks.costUsd(model, message.usage),
                        inputTokens: message.usage.input,
                        outputTokens: message.usage.output,
                        cacheReadTokens: message.usage.cacheRead,
                        cacheWriteTokens: message.usage.cacheWrite,
                      });
                    } else {
                      if (message?.stopReason === "error" || error !== undefined) {
                        budgets.recordRateLimit(model.provider, message?.errorMessage ?? String(error));
                      }
                      budgets.releaseCall(callKey);
                    }
                  } finally {
                    releaseSlot(message?.usage?.totalTokens ?? 0);
                  }
                },
              };
            } catch (error) {
              releaseSlot(null);
              throw error;
            }
          };
          const failure = (error: unknown): AssistantMessage => {
            const message = modelRequestError(model, error instanceof Error ? error.message : String(error));
            return options?.signal?.aborted ? { ...message, stopReason: "aborted" } : message;
          };

          if (prop === "complete" || prop === "completeSimple") {
            return (async () => {
              let started: Started;
              try {
                started = await begin();
              } catch (error) {
                return failure(error);
              }
              if ("denied" in started) return started.denied;
              try {
                const result = await target[prop](model, llmContext, options);
                started.finish(result);
                return result;
              } catch (error) {
                started.finish(undefined, error);
                throw error;
              }
            })();
          }

          const stream = createAssistantMessageEventStream();
          const fail = (message: AssistantMessage) => {
            stream.push({ type: "error", reason: message.stopReason === "aborted" ? "aborted" : "error", error: message });
            stream.end(message);
          };
          void (async () => {
            let started: Started;
            try {
              started = await begin();
            } catch (error) {
              return fail(failure(error));
            }
            if ("denied" in started) return fail(started.denied);
            try {
              const inner = target[prop](model, llmContext, options);
              for await (const event of inner) stream.push(event);
              const result = await inner.result();
              started.finish(result);
              stream.end(result);
            } catch (error) {
              started.finish(undefined, error);
              fail(failure(error));
            }
          })();
          return stream;
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function wrapModelsWithPrivacyGate(
  models: Models,
  checkRequest: (model: Model<Api>, sessionId?: string) => Promise<AssistantMessage | undefined>,
): Models {
  return new Proxy(models, {
    get(target, prop) {
      if (prop === "complete" || prop === "completeSimple" || prop === "stream" || prop === "streamSimple") {
        return (model: Model<Api>, context: Parameters<Models["streamSimple"]>[1], options?: Parameters<Models["streamSimple"]>[2]) => {
          let postHookDenial: AssistantMessage | undefined;
          const guardedOptions: NonNullable<Parameters<Models["streamSimple"]>[2]> = {
            ...options,
            async onPayload(payload, reqModel) {
              const next = options?.onPayload ? await options.onPayload(payload, reqModel) : undefined;
              const deniedAfterHook = await checkRequest(reqModel ?? model, options?.sessionId);
              if (deniedAfterHook) {
                postHookDenial = deniedAfterHook;
                throw new Error(deniedAfterHook.errorMessage || "Model privacy gate denied request.");
              }
              return next;
            },
          };
          if (prop === "complete" || prop === "completeSimple") {
            const complete = async () => {
              const denied = await checkRequest(model, options?.sessionId);
              if (denied) return denied;
              try {
                const result = await target[prop](model, context, guardedOptions);
                return postHookDenial ?? result;
              } catch (error) {
                if (postHookDenial) return postHookDenial;
                throw error;
              }
            };
            return complete();
          }

          const stream = createAssistantMessageEventStream();
          const fail = (message: AssistantMessage) => {
            stream.push({ type: "error", reason: "error", error: message });
            stream.end(message);
          };
          const forward = async () => {
            const denied = await checkRequest(model, options?.sessionId);
            if (denied) return fail(denied);
            const inner = target[prop](model, context, guardedOptions);
            for await (const event of inner) {
              if (postHookDenial) return fail(postHookDenial);
              stream.push(event);
            }
            const result = await inner.result();
            if (postHookDenial) return fail(postHookDenial);
            stream.end(result);
          };
          void forward().catch((error) => fail(postHookDenial ?? modelRequestError(model, String(error))));
          return stream;
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

async function openRuntime(options: NeulHostOptions, bridge: RuntimeBridge) {
  const statePaths = ensureStateDir(options.stateDir);
  const ledger = Ledger.open(statePaths.ledgerDbPath);
  let harness: Harness | undefined;
  let jobManager: BackgroundJobManager | undefined;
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
      ...(options.extraProviders ? { extraProviders: options.extraProviders } : {}),
      counter,
    });
    const authManager = new AuthManager({
      ledger,
      configDir: statePaths.configDir,
      ...options.auth,
    });
    const active = new Map<number, ActiveRunInfo>();
    const pinnedTurnTiers = new Map<number, PrivacyTier>();
    const writeTool = new AsyncLocalStorage<"read" | "edit" | "write">();
    const leadWrites = new Map<number, Set<Promise<unknown>>>();
    /** In-flight foreground `write`/`edit`/`bash` calls per task, across its lead and worker conversations. */
    const taskWriters = new Map<string, number>();
    const pluginManager = new PluginManager();
    const requireHost = (): HostCallbacks => {
      if (!bridge.host) throw new Error("Neul host is not initialized yet.");
      return bridge.host;
    };
    const skillDirectories = {
      repoSkillsDir: REPO_SKILLS_DIR,
      xdgSkillsDir: options.skillsDir ?? statePaths.skillsDir,
      secretsDir: statePaths.secretsDir,
    };

    /** The role driving a conversation: a delegated worker's own role, else `lead` for tasks and `principal` for chats. */
    const roleForConversation = (id: number): WorkerRole | undefined => {
      const ws = ledger.getWorkerSessionByConversationId(id);
      if (ws && isWorkerRole(ws.role) && ws.role !== "principal") return ws.role;
      if (ledger.getTaskByConversationId(id)) return "lead";
      if (ledger.getChatByConversationId(id) || ws) return "principal";
      return undefined;
    };

    let rootId: number | undefined;
    const sessionIdToConvId = new Map<string, number>();
    const findProviderConversation = async (sessionId?: string) => {
      if (!sessionId || !harness) return undefined;
      const cached = sessionIdToConvId.get(sessionId);
      if (cached !== undefined) return cached;
      // Most requests belong to a chat. Avoid loading tasks and workers unless the earlier lookups miss.
      function* knownConversationIds() {
        yield rootId;
        yield* ledger.listChats({ includeArchived: true }).map((chat) => chat.conversationId);
        yield* ledger.listTasks().map((task) => task.conversationId);
        yield* ledger.listWorkerSessions().map((ws) => ws.conversationId);
      }
      for (const id of knownConversationIds()) {
        if (id == null) continue;
        const provider = await harness.snapshot(ProviderDoc, id as ConversationId, context);
        if (!provider) continue;
        sessionIdToConvId.set(provider.sessionId, id);
        if (provider.sessionId === sessionId) return id;
      }
      return undefined;
    };
    // Set once the budgets plugin is active; calls made before then (none in practice) are not charged.
    let budgetsService: BudgetsServiceV1 | undefined;
    const budgetedModels = wrapModelsWithBudgets(modelManager.models, {
      budgets: () => budgetsService,
      async context(sessionId) {
        const id = await findProviderConversation(sessionId);
        const ws = id === undefined ? undefined : ledger.getWorkerSessionByConversationId(id);
        const task = id === undefined ? undefined : ledger.getTaskByConversationId(id);
        const chat = id === undefined ? undefined : ledger.getChatByConversationId(id);
        const scopeRef = ws?.scope ?? task?.taskRef ?? chat?.chatRef ?? "owner";
        return {
          scopeRef,
          taskRef: scopeRef.startsWith("task:") ? scopeRef : null,
          chatRef: scopeRef.startsWith("chat:") ? scopeRef : null,
          workerRef: ws?.workerRef ?? task?.workerSessionRef ?? chat?.workerSessionRef ?? null,
          role: (id === undefined ? undefined : roleForConversation(id)) ?? "principal",
        };
      },
      estimate(model, llmContext, maxTokens) {
        // A conservative upper bound on input: four characters per token for Latin text, but up to a token per character
        // for dense scripts (Hangul, CJK), which take three UTF-8 bytes each. Output is the full output budget.
        const request = JSON.stringify(llmContext ?? null);
        const inputTokens = Math.max(1, Math.ceil(request.length / 4), Math.ceil(Buffer.byteLength(request, "utf8") / 3));
        const outputTokens = maxTokens ?? (model.maxTokens || 8192);
        const pricing = modelManager.getModelPricing({ provider: model.provider, modelId: model.id });
        if (pricing.source === "unknown" || pricing.inputPerMtok === null || pricing.outputPerMtok === null) {
          return { tokens: inputTokens + outputTokens, reservedUsd: null };
        }
        // Input may be billed as a cache write, which can cost more than ordinary input.
        const inputRate = Math.max(pricing.inputPerMtok, pricing.cacheWritePerMtok ?? 0);
        return {
          tokens: inputTokens + outputTokens,
          reservedUsd: (inputTokens * inputRate + outputTokens * pricing.outputPerMtok) / 1_000_000,
        };
      },
      costUsd: (model, usage) => modelManager.estimateCost({ provider: model.provider, modelId: model.id }, {
        input: usage.input, output: usage.output, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite,
      }).costUsd,
      onCapReached: (trigger) => bridge.host?.onBudgetCapReached(trigger),
    });
    const guardedModels = wrapModelsWithPrivacyGate(budgetedModels, async (model, sessionId) => {
      const id = await findProviderConversation(sessionId);
      const ws = id === undefined ? undefined : ledger.getWorkerSessionByConversationId(id);
      const task = id === undefined ? undefined : ledger.getTaskByConversationId(id);
      const chat = id === undefined ? undefined : ledger.getChatByConversationId(id);
      const requiredTier = ws?.tierFixed ? ws.privacyTier :
        (id === undefined ? undefined : pinnedTurnTiers.get(id)) ??
        ws?.privacyTier ?? task?.privacyTier ?? chat?.privacyTier ??
        (id === undefined ? undefined : active.get(id)?.privacyTier) ?? "private";
      const check = await modelManager.validateResolvedModel({ provider: model.provider, modelId: model.id }, requiredTier);
      if (check.ok) return undefined;
      const scope = ws?.scope ?? task?.taskRef ?? chat?.chatRef ?? "owner";
      ledger.appendEvent({
        type: "model.denied",
        ref: ws?.workerRef ?? scope,
        data: {
          scope,
          role: (id === undefined ? undefined : roleForConversation(id)) ?? "principal",
          code: check.code,
          reason: check.message,
          requiredTier,
          settingsPath: "/settings",
        },
      });
      await bridge.host?.emitEvents();
      const prefix = `[model_denied:${check.code}]`;
      const message = modelRequestError(model, `${prefix} ${check.message}`);
      // Provider and model names can contain text that Pi would interpret as a transient error.
      if (isRetryableAssistantError(message) || isContextOverflow(message)) {
        message.errorMessage = `${prefix} The selected model cannot handle this request. Open Settings (/settings).`;
      }
      return message;
    });

    type ProtectedRoots = { roots: readonly string[]; tier: PrivacyTier; ref: string };
    let cachedVersion = -1;
    let cachedRoots: readonly ProtectedRoots[] = [];
    let cachedPendingIsolation: ReadonlySet<string> = new Set();
    let cachedMergeCleanup: ReadonlySet<string> = new Set();
    const privateRoots = (): readonly ProtectedRoots[] => {
      const version = ledger.topologyVersion;
      const projects = ledger.listProjects();
      const mergeCleanup = new Set(projects.filter((project) => project.privacyTier === "public" &&
        bridge.host?.hasPendingMergeCleanup(project.repoPath)).map((project) => project.projectRef));
      if (version === cachedVersion && mergeCleanup.size === cachedMergeCleanup.size &&
          [...mergeCleanup].every((ref) => cachedMergeCleanup.has(ref))) return cachedRoots;

      const entries: ProtectedRoots[] = [];
      const canonicalRoots = new Map<string, readonly string[]>();
      const addRoots = (roots: readonly string[], tier: PrivacyTier, ref: string) => {
        if (tier !== "private" || roots.length === 0) return;
        entries.push({
          roots: roots.flatMap((root) => {
            let candidates = canonicalRoots.get(root);
            if (!candidates) {
              candidates = [...new Set([path.resolve(root), canonicalizePathForGuard(root, path.dirname(root))])];
              canonicalRoots.set(root, candidates);
            }
            return candidates;
          }),
          tier,
          ref,
        });
      };
      const tasks = ledger.listTasks();
      const tasksByRef = new Map(tasks.map((task) => [task.taskRef, task]));
      const pending = new Set(tasks.filter((task) => task.gitIsolationPending).map((task) => task.projectRef));
      for (const ref of mergeCleanup) pending.add(ref);
      // While a private task's Git state may still sit in the shared repository, the whole project counts as private.
      const projectTiers = new Map(projects.map((project) =>
        [project.projectRef, pending.has(project.projectRef) ? "private" as const : project.privacyTier]));
      for (const project of projects) {
        addRoots([
          path.dirname(project.repoPath),
          path.join(statePaths.worktreesDir, project.slug),
          ...(project.sourceType === "server_path" && project.sourceUri ? [project.sourceUri] : []),
        ], projectTiers.get(project.projectRef)!, project.projectRef);
        // A public project's private tasks keep their Git objects here; it is private whatever the project's tier.
        addRoots([path.join(path.dirname(project.repoPath), "private.git")], "private", project.projectRef);
      }
      for (const task of tasks) {
        if (task.worktreePath) {
          addRoots([task.worktreePath], higherTier(task.privacyTier, projectTiers.get(task.projectRef)), task.projectRef);
        }
      }
      for (const ws of ledger.listWorkerSessions()) {
        if (!ws.worktreePath) continue;
        const task = tasksByRef.get(ws.scope);
        const tier = ws.tierFixed ? ws.privacyTier : higherTier(ws.privacyTier, task?.privacyTier);
        addRoots([ws.worktreePath], task && pending.has(task.projectRef) ? "private" : tier, task?.projectRef ?? ws.scope);
      }
      cachedRoots = entries;
      cachedPendingIsolation = pending;
      cachedMergeCleanup = mergeCleanup;
      cachedVersion = version;
      return cachedRoots;
    };

    /**
     * Blocks writes and shell commands below `private` while a private task's Git state may still sit in a project's
     * shared repository: in that project for a task-scoped caller, anywhere for a chat (its shell is not project-bound).
     */
    const isolationWriteBlock = (projectRef: string | undefined, privacyTier: PrivacyTier): string | undefined => {
      if (privacyTier === "private") return undefined;
      privateRoots();
      const blocked = projectRef === undefined ? cachedPendingIsolation.values().next().value
        : cachedPendingIsolation.has(projectRef) ? projectRef : undefined;
      return blocked === undefined ? undefined
        : `Write and shell tools are blocked: private Git state is still being isolated from ${blocked}'s shared repository.`;
    };

    // A candidate check worktree (`<worktreesDir>/<slug>/check-<taskUuid>-<checkId>`) holds its task's files under a
    // possibly public project root. Matching the path itself rather than tracking live checks covers the whole span from
    // `git worktree add` to removal, including orphans a crash left behind for restart reconciliation. A check worktree
    // whose task is unknown fails closed.
    const worktreesRoots = [...new Set([
      path.resolve(statePaths.worktreesDir),
      canonicalizePathForGuard(statePaths.worktreesDir, path.dirname(statePaths.worktreesDir)),
    ])];
    const CHECK_WORKTREE = /^check-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})-/i;
    const checkWorktreeRoot = (candidate: string): ProtectedRoots | undefined => {
      for (const worktreesRoot of worktreesRoots) {
        const rel = path.relative(worktreesRoot, candidate);
        if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) continue;
        const [slug, dir] = rel.split(path.sep);
        if (!slug || !dir?.startsWith("check-")) continue;
        const uuid = CHECK_WORKTREE.exec(dir)?.[1];
        const task = uuid ? ledger.getTask(`task:${uuid.toLowerCase()}`) : undefined;
        const tier = task ? higherTier(task.privacyTier, ledger.getProject(task.projectRef)?.privacyTier) : "private";
        if (tier !== "private") return undefined;
        const ref = task?.projectRef ?? ledger.listProjects().find((project) => project.slug === slug)?.projectRef;
        return { roots: [path.join(worktreesRoot, slug, dir)], tier, ref: ref ?? "an unknown check worktree" };
      }
      return undefined;
    };

    const readPathTierCheck = (privacyTier: PrivacyTier) => (targetPath: string, convCwd: string) => {
      if (privacyTier === "private") return { allowed: true };
      const candidates = [path.resolve(convCwd, targetPath), canonicalizePathForGuard(targetPath, convCwd)];
      const match = privateRoots().find(({ roots }) =>
        roots.some((root) => candidates.some((candidate) => isSameOrInside(candidate, root)))) ??
        candidates.map(checkWorktreeRoot).find((entry) => entry !== undefined);
      if (!match) return { allowed: true };
      return {
        allowed: false,
        requiredTier: match.tier,
        projectRef: match.ref,
        reason: `Privacy tier check failed: ${match.ref} (${match.tier}) cannot be read from ${privacyTier} scope. Raise the chat's privacy tier first.`,
      };
    };

    const taskTierWriteBlock = (taskRef: string, privacyTier: PrivacyTier) => {
      const currentTask = ledger.getTask(taskRef);
      if (currentTask && pinnedLower(privacyTier, currentTask.privacyTier)) {
        return `Write and shell tools are blocked: task ${taskRef} rose to ${currentTask.privacyTier} while this turn is pinned at ${privacyTier}.`;
      }
      return undefined;
    };

    /** Whatever the turn's tier: until isolation finishes, the task's worktree may still commit into the shared repository. */
    const taskIsolationWriteBlock = (taskRef: string | undefined) =>
      taskRef !== undefined && ledger.getTask(taskRef)?.gitIsolationPending
        ? `Write and shell tools are blocked: task ${taskRef}'s Git state is still being isolated from the shared repository.`
        : undefined;

    /** Scope of a delegated worker, including the isolated write boundary for impl workers. */
    const resolveDelegatedScope = (ws: WorkerSessionRecord, role: WorkerRole, forToolGate: boolean): ConversationScope => {
      const task = ws.scope.startsWith("task:") ? ledger.getTask(ws.scope) : undefined;
      const chat = task ? undefined : ledger.getChat(ws.scope);
      // A fixed-tier worker (a researcher) keeps the tier it started with even when its parent was raised later.
      const pinnedTier = ws.conversationId !== null ? pinnedTurnTiers.get(ws.conversationId) : undefined;
      const privacyTier =
        pinnedTier ?? (ws.tierFixed ? ws.privacyTier : higherTier(ws.privacyTier, task?.privacyTier ?? chat?.privacyTier));
      const cwd = ws.worktreePath ?? task?.worktreePath ?? chat?.cwd ?? options.cwd;
      const allowedScopes = task
        ? [...new Set([task.taskRef, task.projectRef, ws.scope, ws.workerRef])]
        : [ws.scope, ws.workerRef, "projects", ...ledger.listProjects().map((p) => p.projectRef)];
      const readOnly = READ_ONLY_ROLES.has(role);
      const roleWriteBlock = readOnly
        ? () => `Role "${role}" is read-only; writes and shell commands are not permitted.`
        : role === "impl"
          ? () => {
              const reason = task && !ws.tierFixed ? taskTierWriteBlock(task.taskRef, privacyTier) : undefined;
              if (reason) return reason;
              if (ledger.getWorkerSession(ws.workerRef)?.status !== "running" || !active.has(ws.conversationId ?? -1)) {
                return "The impl assignment is no longer active.";
              }
              return undefined;
            }
          : undefined;
      return {
        scope: ws.scope,
        privacyTier,
        allowedScopes,
        ...(forToolGate
          ? {
              cwd,
              role,
              writeRoot: ws.worktreePath ?? cwd,
              forbidManagedWrites: !ws.worktreePath,
              blockWriteReason: () => roleWriteBlock?.() ?? taskIsolationWriteBlock(task?.taskRef) ??
                isolationWriteBlock(task?.projectRef, privacyTier),
              checkReadPathTier: readPathTierCheck(privacyTier),
            }
          : {}),
      };
    };

    /** The tier a conversation's scope holds right now, ignoring the tier its running turn was pinned at. */
    const liveScopeTier = (id: number): PrivacyTier | undefined => {
      const ws = ledger.getWorkerSessionByConversationId(id);
      if (ws?.tierFixed) return ws.privacyTier;
      const task = ledger.getTaskByConversationId(id) ?? (ws ? ledger.getTask(ws.scope) : undefined);
      const scopeTier = task?.privacyTier ?? (ledger.getChatByConversationId(id) ?? (ws ? ledger.getChat(ws.scope) : undefined))?.privacyTier;
      return ws ? higherTier(ws.privacyTier, scopeTier) : scopeTier;
    };

    const assertWriteAllowed = (id: number, tool: string, callId: string) => {
      const scope = resolveCallerScope(id, true);
      const reason = scope?.blockWriteReason?.();
      if (scope && reason) {
        ledger.appendEvent({ type: "tool.denied", ref: scope.scope, data: { tool, callId, reason, blocked: true } });
        throw new Error(reason);
      }
    };

    const resolveCallerScope = (id: number, forToolGate = false): ConversationScope | undefined => {
      const ws = ledger.getWorkerSessionByConversationId(id);
      if (ws && isWorkerRole(ws.role) && ws.role !== "principal" && ws.role !== "lead") {
        return resolveDelegatedScope(ws, ws.role, forToolGate);
      }
      const chat = ledger.getChatByConversationId(id);
      const task = ledger.getTaskByConversationId(id);
      const activeInfo = active.get(id);
      const baseScope = activeInfo?.scope ?? task?.taskRef ?? chat?.chatRef ?? ws?.scope;
      if (!baseScope) return undefined;
      const privacyTier =
        pinnedTurnTiers.get(id) ??
        activeInfo?.privacyTier ??
        task?.privacyTier ??
        chat?.privacyTier ??
        ws?.privacyTier ??
        "public";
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
        ...(forToolGate && role ? { role } : {}),
        ...(forToolGate && task?.worktreePath ? { writeRoot: task.worktreePath, forbidManagedWrites: false } : {}),
        ...(forToolGate && task ? {
          blockWriteReason: () => taskTierWriteBlock(task.taskRef, privacyTier) ??
            (bridge.host?.isAnyImplRunningForTask(task.taskRef)
              ? "Writes to the task worktree are refused while an impl worker is running."
              : undefined) ?? taskIsolationWriteBlock(task.taskRef) ?? isolationWriteBlock(task.projectRef, privacyTier),
        } : {}),
        ...(forToolGate && !task ? { blockWriteReason: () => isolationWriteBlock(undefined, privacyTier) } : {}),
        ...(forToolGate && !task ? { writeRoot: cwd, forbidManagedWrites: true } : {}),
        ...(forToolGate ? { checkReadPathTier: readPathTierCheck(privacyTier) } : {}),
      };
    };

    /** Excerpt of an artifact, or of the artifact a finished `job:<uuid>` stored its output in. */
    const readRefExcerpt = (ref: string): RefExcerpt | undefined => {
      let artifactRef = ref;
      if (ref.startsWith("job:")) {
        const job = ledger.getJob(ref);
        if (!job) return undefined;
        if (!job.artifactRef) {
          const text = job.boundedOutput ?? job.summary;
          if (!text) return undefined;
          const safe = secretStore.redactText(text);
          return { content: safe, truncated: false, totalBytes: Buffer.byteLength(safe, "utf8") };
        }
        artifactRef = job.artifactRef;
      }
      if (!artifactRef.startsWith("artifact:")) return undefined;
      try {
        return artifacts.readExcerpt(artifactRef);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      }
    };

    const resolveRefWithExcerpt = (rawRef: string, callerScope: CallerScope) =>
      ledger.resolveRef(rawRef, callerScope, readRefExcerpt);

    const boardProxy: BoardServiceV1 = {
      createTaskFromChat: (input) => {
        if (!bridge.service) throw new Error("Board service not initialized.");
        return bridge.service.createTaskFromChat(input);
      },
      instructTask: (input) => {
        if (!bridge.service) throw new Error("Board service not initialized.");
        return bridge.service.instructTask(input);
      },
      openQuestion: (input) => {
        if (!bridge.service) throw new Error("Board service not initialized.");
        return bridge.service.openQuestion(input);
      },
      getQuestionResolution: (decisionRef) => {
        if (!bridge.service) throw new Error("Board service not initialized.");
        return bridge.service.getQuestionResolution(decisionRef);
      },
      listTasks: (filter) => {
        if (!bridge.service) throw new Error("Board service not initialized.");
        return bridge.service.listTasks(filter);
      },
      getTask: (taskRef) => {
        if (!bridge.service) throw new Error("Board service not initialized.");
        return bridge.service.getTask(taskRef);
      },
    };

    const delegationProxy: DelegationServiceV1 = {
      delegate: (input) => requireHost().delegate(input),
      integrateImpl: (input) => requireHost().integrateImpl(input),
    };

    const getSimpleScope = (id: number) => {
      const s = resolveCallerScope(id, false);
      return s ? { scope: s.scope, privacyTier: s.privacyTier, allowedScopes: s.allowedScopes } : undefined;
    };
    /** Shell output persists at the scope's live tier when it rose above the turn's pinned tier mid-command. */
    const getShellScope = (id: number) => {
      const s = getSimpleScope(id);
      return s && { ...s, privacyTier: higherTier(s.privacyTier, liveScopeTier(id)) };
    };

    jobManager = new BackgroundJobManager({
      ledger,
      artifacts,
      secretStore,
      statePaths,
      ...(options.shellCancelGraceMs !== undefined ? { cancelGraceMs: options.shellCancelGraceMs } : {}),
      onDeliverJobUpdate: (job) => requireHost().deliverJobUpdate(job),
      onEventsReady: () => bridge.host?.emitEvents() ?? Promise.resolve(),
      onJobSettled: (job) => bridge.host?.onTaskWriterSettled(job.scopeRef),
      onScopeSettled: (scopeRef) => bridge.host?.onTaskWriterSettled(scopeRef),
    });

    await pluginManager.activate(
      [
        createFilesPlugin({
          artifacts,
          getScope: getSimpleScope,
          wrapExecute: (name, _id, run) => writeTool.run(name, run),
        }),
        createShellPlugin({
          artifacts,
          getScope: getShellScope,
          onBeforeExec: () => counter.record("bash"),
          backgroundJobs: jobManager,
          redact: secretStore.redactText,
          ...(options.shellAutoBackgroundMs !== undefined ? { autoBackgroundMs: options.shellAutoBackgroundMs } : {}),
          ...(options.shellCancelGraceMs !== undefined ? { cancelGraceMs: options.shellCancelGraceMs } : {}),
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
        createBudgetsPlugin({ ledger, ...(options.now ? { now: options.now } : {}) }),
        createErrorsPlugin({ ledger, redact: secretStore.redactText }),
        createProjectsPlugin({
          ledger, statePaths, secretStore,
          forge: options.forge,
          neulRepoRoot: options.neulRepoRoot,
          getGitIdentity: () => modelManager.getSettings().gitIdentity,
          assertCanIsolateTask: (projectRef, taskRef) => bridge.host?.assertCanIsolateTask(projectRef, taskRef),
          canPruneSharedRepo: (projectRef) => bridge.host?.canPruneSharedRepo(projectRef) ?? false,
        }),
        createBoardPlugin({ service: boardProxy, getCallerScope: (id) => resolveCallerScope(id, false) }),
        createSkillsPlugin({
          statePaths: { ...statePaths, skillsDir: skillDirectories.xdgSkillsDir },
          repoSkillsDir: skillDirectories.repoSkillsDir,
          artifacts,
          getScope: getSimpleScope,
          redact: secretStore.redactText,
        }),
        createOrchestrationPlugin({
          service: delegationProxy,
          getCallerScope: (id) => {
            const scope = resolveCallerScope(id, false);
            const role = roleForConversation(id);
            return scope && role ? { ...scope, role } : scope;
          },
        }),
        ...(options.extraPlugins ?? []),
      ],
      {
        grants: {
          "neul-files": ["fs.read", "fs.write"],
          "neul-shell": ["process.spawn"],
          "neul-search": ["fs.read"],
          "neul-projects": ["fs.read", "fs.write", "process.spawn"],
          "neul-skills": ["fs.read"],
          "neul-orchestration": [],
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

    // The critic watchdog follows the kernel gate and precedes every plugin extension.
    const critic = createCriticWatchdogExtension({
      getWorkerContext: (conversationId) => {
        const ws = ledger.getWorkerSessionByConversationId(conversationId);
        // The critic never watches itself.
        if (!ws || !isWorkerRole(ws.role) || ws.role === "critic") return undefined;
        const scope = resolveCallerScope(conversationId, false);
        return {
          conversationId,
          scopeRef: ws.scope,
          workerRef: ws.workerRef,
          role: ws.role,
          privacyTier: scope?.privacyTier ?? ws.privacyTier,
        };
      },
      getThresholds: () => modelManager.getSettings().criticThresholds,
      runCritic: (input) => requireHost().runCritic(input),
      recordAdvisory: (advisory) => requireHost().recordAdvisory(advisory),
      onTriggered: (worker, signal) => requireHost().onCriticTriggered(worker, signal),
      submitSteer: (conversationId, message, steerOptions) => requireHost().submitSteer(conversationId, message, steerOptions),
      onPause: (worker, signal, verdict) => requireHost().onCriticPause(worker, signal, verdict),
      onError: (error, stage) => warn(`critic watchdog (${stage})`, error),
    });
    registry.install(critic.extension);

    /**
     * Whether an under-tier plugin must not run for this conversation: its manifest tier is below the conversation's
     * (an unknown conversation fails closed as `private`). Records a `plugin.denied` event when it must not.
     */
    const pluginTierDenied = (plugin: string, pluginTier: PrivacyTier, conversationId: number | undefined, what: string) => {
      const scope = conversationId === undefined ? undefined : resolveCallerScope(conversationId, false);
      const requiredTier = scope?.privacyTier ?? "private";
      if (canAccessTier(pluginTier, requiredTier)) return false;
      ledger.appendEvent({
        type: "plugin.denied",
        ref: scope?.scope ?? "owner",
        data: { plugin, what, pluginTier, requiredTier, ...(conversationId !== undefined ? { conversationId } : {}) },
      });
      return true;
    };

    /** The kernel gate checks tools; an under-tier plugin's prompt sections and hooks are checked here, per call. */
    const guardPluginTier = (extension: Extension): Extension => {
      const pluginTier = pluginManager.getManifest(extension.name)?.privacyTier ?? "public";
      if (pluginTier === "private") return extension;
      const guardHandlers = (task: string, handlers: object): object => Object.fromEntries(
        Object.entries(handlers).map(([name, handler]) => [
          name,
          typeof handler !== "function"
            ? handler
            : (...args: unknown[]) => {
                // Hook handlers receive the `HookApi` (with its conversation id) among their arguments.
                const api = args.find((arg) => isRecord(arg) && typeof arg["conversationId"] === "number");
                const conversationId = isRecord(api) ? (api["conversationId"] as number) : undefined;
                if (pluginTierDenied(extension.name, pluginTier, conversationId, `hook:${task}.${name}`)) return undefined;
                return (handler as (...rest: unknown[]) => unknown).apply(handlers, args);
              },
        ]),
      );
      return {
        ...extension,
        sections: extension.sections?.map((section) => ({
          ...section,
          render: (...args: Parameters<typeof section.render>) =>
            pluginTierDenied(extension.name, pluginTier, args[0].conversationId, `section:${section.key}`)
              ? undefined
              : section.render(...args),
        })),
        hooks: extension.hooks?.map((hook) => ({ ...hook, handlers: guardHandlers(hook.task, hook.handlers) })),
      };
    };

    /**
     * Runs `bash` so that nothing it prints after its scope rose above the tier the calling turn was pinned at (the
     * scope's tier at launch) reaches that turn: streamed output is dropped and the result, preview or artifact ref
     * included, is replaced by a notice. Persisted output and jobs already follow the live tier (see `getShellScope`).
     */
    const executeShellGuarded = async (
      tool: ToolRegistration, ...[args, api, context]: Parameters<ToolRegistration["execute"]>
    ): Promise<Awaited<ReturnType<ToolRegistration["execute"]>>> => {
      const launchTier = resolveCallerScope(api.conversationId)?.privacyTier ?? "private";
      const raised = () => {
        const live = liveScopeTier(api.conversationId);
        return live !== undefined && tierRank(live) > tierRank(launchTier);
      };
      const output: typeof api.output = (chunk, skipped) => {
        if (!raised()) api.output(chunk, skipped);
      };
      const guardedApi = new Proxy(api, {
        get(target, prop) {
          if (prop === "output") return output;
          const value: unknown = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      const result = await tool.execute(args, guardedApi, context);
      if (!raised()) return result;
      return {
        output: [{ type: "text", text: "Shell output withheld: the scope's privacy tier was raised during execution." }],
        isError: true,
      };
    };

    const installedExtensions = pluginManager.buildPiExtensions().map(guardPluginTier).map((extension) => ({
      ...extension,
      tools: extension.tools?.map((tool): ToolRegistration => {
        if (tool.name !== "write" && tool.name !== "edit" && tool.name !== "bash") return tool;
        const run: ToolRegistration["execute"] = tool.name === "bash"
          ? (args, api, context) => executeShellGuarded(tool, args, api, context)
          : (args, api, context) => tool.execute(args, api, context);
        return {
          ...tool,
          async execute(args, api, context) {
            const { conversationId } = api;
            // Parallel tool calls may have cleared the kernel gate before delegation entered its running state.
            assertWriteAllowed(conversationId, tool.name, api.callId);
            const lead = ledger.getTaskByConversationId(conversationId);
            const worker = lead ? undefined : ledger.getWorkerSessionByConversationId(conversationId);
            const taskRef = lead?.taskRef ?? (worker?.scope.startsWith("task:") ? worker.scope : undefined);
            if (taskRef === undefined) return run(args, api, context);
            // Counted while the call runs: a tier raise defers relinking the task's worktrees until it has exited.
            taskWriters.set(taskRef, (taskWriters.get(taskRef) ?? 0) + 1);
            const writes = leadWrites.get(conversationId) ?? new Set<Promise<unknown>>();
            if (lead) leadWrites.set(conversationId, writes);
            const pending = Promise.resolve().then(() => {
              assertWriteAllowed(conversationId, tool.name, api.callId);
              return run(args, api, context);
            });
            writes.add(pending);
            try {
              return await pending;
            } finally {
              writes.delete(pending);
              if (!writes.size) leadWrites.delete(conversationId);
              const left = (taskWriters.get(taskRef) ?? 1) - 1;
              if (left > 0) taskWriters.set(taskRef, left);
              else taskWriters.delete(taskRef);
              bridge.host?.onTaskWriterSettled(taskRef);
            }
          },
        };
      }),
    }));
    for (const extension of installedExtensions) registry.install(extension);
    const allTools = installedExtensions.flatMap((ext) => ext.tools ?? []);
    const extraToolNames = new Set(
      installedExtensions
        .filter((ext) =>
          (options.extraPlugins ?? []).some((extra) => extra.manifest.name === ext.name),
        )
        .flatMap((ext) => (ext.tools ?? []).map((t) => t.name)),
    );
    /** Tools a role's conversations are offered: its `ROLE_ALLOWED_TOOLS`, plus extra plugins' tools for principal/lead. */
    const toolsForRole = (role: WorkerRole): ToolRegistration[] =>
      allTools.filter(
        (t) =>
          ROLE_ALLOWED_TOOLS[role].includes(t.name) ||
          ((role === "principal" || role === "lead") && extraToolNames.has(t.name)),
      );

    const getWritePolicy = (conversationId: number): WritePolicy => {
      const ws = ledger.getWorkerSessionByConversationId(conversationId);
      if (ws && ws.role !== "principal" && ws.role !== "lead") {
        if (ws.worktreePath) return { writeRoot: ws.worktreePath, forbidManagedWrites: false };
        const scope = resolveDelegatedScope(ws, isWorkerRole(ws.role) ? ws.role : "researcher", true);
        return { writeRoot: scope.writeRoot ?? options.cwd, forbidManagedWrites: true };
      }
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
        models: () => guardedModels,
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

    const initialModel = modelManager.scriptedModelRef;
    const root = await harness.root(context, {
      agent: {
        ...(initialModel !== undefined ? { model: initialModel } : {}),
        cwd: options.cwd,
        instructions: loadRoleMarkdown("principal", options.rolesDir).trim(),
        tools: toolsForRole("principal"),
      },
    });
    rootId = root.id;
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
    budgetsService = pluginManager.getService<BudgetsServiceV1>("budgets@1");
    if (!budgetsService) throw new Error("budgets@1 service missing after plugin activation");
    const budgets = budgetsService;
    const errors = pluginManager.getService<ErrorsServiceV1>("errors@1");
    if (!errors) throw new Error("errors@1 service missing after plugin activation");
    // Reservations a crashed host left behind can never settle. They are released here, before restart recovery can
    // dispatch a model call whose own fresh reservation a later sweep would wrongly release.
    budgets.releaseOrphanedReservations();
    // Automatic routing skips a provider that is cooling down after a 429 or at an owner-set per-minute limit.
    modelManager.setAvailabilityChecker(({ provider }) => budgets.checkProvider(provider));

    return {
      ledger,
      artifacts,
      secretStore,
      modelManager,
      authManager,
      active,
      pinnedTurnTiers,
      harness,
      root,
      session,
      counter,
      crashController,
      storage,
      statePaths,
      cwd: options.cwd,
      options,
      pluginManager,
      projectsService,
      budgets,
      errors,
      jobManager,
      toolsForRole,
      skillDirectories,
      resolveCallerScope,
      readRefExcerpt,
      waitForLeadWrites: (id: number) => Promise.allSettled(leadWrites.get(id) ?? []),
      hasForegroundTaskWriters: (taskRef: string) => taskWriters.has(taskRef),
    };
  } catch (error) {
    try {
      await jobManager?.close();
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
  readonly #taskResumeSetups = new Map<string, AbortController>();
  /** Candidate checks running per task, from worktree preparation until the worktree is removed. */
  readonly #activeTaskChecks = new Map<string, number>();
  readonly #implSlots = new Map<string, {
    active: number;
    queued: { workerRef: string; start: (acquired: boolean) => void }[];
  }>();
  readonly #implRuns = new Map<string, Promise<void>>();
  readonly #manualIntegrations = new Set<string>();
  /** Detached researcher-job watchers, for bookkeeping only: `close()` never awaits them. */
  readonly #jobWatchers = new Map<string, Promise<void>>();
  /** Admitted steer / task followUp submissions that must settle before the active turn finishes. */
  readonly #activeConvSubmissions = new Map<number, TrackedConvSubmission[]>();
  /** In-flight steer / followUp submit calls per conversation so turn completion does not race their registration. */
  readonly #pendingSubmits = new Map<number, Set<Promise<unknown>>>();
  /** Listeners told the scopes of every question decision opened (an `ask_owner` call parks its worker on it). */
  readonly #questionListeners = new Set<(scopes: ReadonlySet<string>) => void>();
  #lastEmittedSeq = 0;
  readonly #mergeCleanupRetries = new Map<string, ReturnType<typeof setTimeout>>();
  /** Finished checks whose process group still has live members, by job ref. */
  readonly #lingeringCheckWatchers = new Map<string, ReturnType<typeof setInterval>>();
  readonly #lingeringCheckCleanups = new Set<Promise<void>>();
  #closing = false;
  #closed = false;
  /** Fires when a period the owner chose to Wait for resets. */
  #budgetWaitTimer: ReturnType<typeof setTimeout> | undefined;
  #rules: OwnerRules | undefined;
  /** Tasks shutdown paused while parked on an owner question; their interrupted lead is not a failure. */
  readonly #pausedForShutdown = new Set<string>();
  /** Records the host's own warnings as server errors for the errors rule. */
  #onProcessWarning: ((warning: Error & { code?: string }) => void) | undefined;

  private async emitEvents() {
    if (this.#closed) return;
    for (;;) {
      const events = this.ledger.listEvents({ afterSeq: this.#lastEmittedSeq });
      if (!events.length) return;
      for (const event of events) {
        if (event.seq <= this.#lastEmittedSeq) continue;
        this.#lastEmittedSeq = event.seq;
        // Each event carries the tier of the data it names, so a public subscriber never sees a private task's events.
        await this.#runtime.pluginManager.emitEvent(event, { privacyTier: () => eventPrivacyTier(this.ledger, event) });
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
    const bridge: RuntimeBridge = {};
    const host = new NeulHost(await openRuntime(options, bridge));
    bridge.service = host.#createBoardService();
    bridge.emitEvents = () => host.emitEvents();
    bridge.host = {
      delegate: (input) => host.#delegate(input),
      integrateImpl: (input) => host.#integrateImpl(input),
      isAnyImplRunningForTask: (taskRef) => host.#isAnyImplRunningForTask(taskRef),
      deliverJobUpdate: (job) => host.#deliverJobUpdate(job),
      emitEvents: () => host.emitEvents(),
      runCritic: (input) => host.#runCritic(input),
      recordAdvisory: (advisory) => host.#recordCriticAdvisory(advisory),
      onCriticTriggered: (worker, signal) => host.#onCriticTriggered(worker, signal),
      submitSteer: (conversationId, message, steerOptions) => host.#submitSteer(conversationId, message, steerOptions),
      onCriticPause: (worker, signal, verdict) => host.#onCriticPause(worker, signal, verdict),
      onTaskWriterSettled: (scopeRef) => host.#onTaskWriterSettled(scopeRef),
      assertCanIsolateTask: (projectRef, taskRef) => host.#assertCanIsolateTask(projectRef, taskRef),
      canPruneSharedRepo: (projectRef) => !host.#hasActiveSharedRepoWriters(projectRef),
      hasPendingMergeCleanup: (repoPath) => host.projects.hasPendingMergeCleanup(repoPath),
      onBudgetCapReached: (trigger) => host.#onBudgetCapReached(trigger),
    };
    try {
      await host.reconcileOnRestart();
      // A Wait whose period reset while the host was down resumes now.
      await host.checkBudgetResets();
      host.#startOwnerRules();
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
          ...(input.originChatRef !== undefined ? { originChatRef: input.originChatRef } : {}),
        });
        let visibleTask: TaskRecord | null = this.ledger.getTask(input.taskRef) ?? null;
        if (input.originChatRef !== undefined) {
          const originChat = this.ledger.getChat(input.originChatRef);
          const callerTier = originChat
            ? (this.#runtime.pinnedTurnTiers.get(originChat.conversationId) ?? originChat.privacyTier)
            : undefined;
          if (
            !originChat ||
            !visibleTask ||
            !callerTier ||
            !canAccessTier(callerTier, visibleTask.privacyTier) ||
            (!res.ok && tierRank(callerTier) > tierRank(visibleTask.privacyTier))
          ) {
            visibleTask = null;
          }
        }
        return {
          ok: res.ok,
          task: visibleTask,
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
          conversationId: input.conversationId,
          commandId: input.toolCallId ? `ask_owner:${input.toolCallId}` : undefined,
        });
        if (input.taskRef) {
          this.ledger.appendTaskActivity(input.taskRef, "question_asked", input.question, {
            decisionRef: opened.decision.ref,
            options: input.options ?? [],
          });
        }
        const parkedScopes: ReadonlySet<string> = new Set([
          input.scopeRef, opened.decision.commandScope, opened.decision.subjectRef, ...(input.taskRef ? [input.taskRef] : []),
        ]);
        for (const listener of [...this.#questionListeners]) listener(parkedScopes);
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

  async #reconcileImplWorkers(convsToAbort: Set<Conversation>): Promise<void> {
    const { ledger, harness } = this.#runtime;
    const interrupted: WorkerSessionRecord[] = [];
    for (const task of ledger.listTasks()) {
      for (const ws of ledger.listWorkerSessions({ scope: task.taskRef, role: "impl" })) {
        if (ws.status === "running") {
          const resolution = await this.models.resolveModelForRole("impl", task.privacyTier, {
            model: ws.modelProvider && ws.modelId ? { provider: ws.modelProvider, modelId: ws.modelId } : undefined,
            reasoningEffort: ws.requestedEffort ?? undefined,
          });
          if (resolution.ok) this.#cancelImpl(ws, "host restarted during implementation");
          else ledger.updateWorkerSession(ws.workerRef, {
            status: "failed", integrationStatus: "not_integrated", summary: describeResolutionFailure(resolution),
          });
          interrupted.push(ws);
        }
        const command = ledger.getCommand(ws.scope, ws.workerRef);
        if (command?.status === "recorded" || command?.status === "dispatched") {
          const owner = ledger.getWorkerSession(ws.workerRef)!;
          const result = { status: owner.status, summary: owner.summary, headCommit: owner.headCommit };
          if (owner.status === "answered") ledger.completeCommand(ws.scope, ws.workerRef, ws.workerRef, result);
          else ledger.failCommand(ws.scope, ws.workerRef, ws.workerRef, result);
        }
      }
      if (!TERMINAL_TASK_STATUSES.has(task.status)) await this.#integrateTaskQueue(task.taskRef, true);
    }
    await Promise.all(interrupted.map(async (ws) => {
      if (ws.conversationId === null) return;
      const conv = await harness.conversation(ws.conversationId as never, context);
      if (conv) convsToAbort.add(conv);
      await this.#stopWorkerShellJobs(ws.scope, ws.conversationId);
    }));
  }

  /**
   * The host can stop after a task's terminal status is written but before its lead sample is recorded. Records the
   * missing `task-lead:*` sample once, with the same verdict the live path would have given.
   */
  async #backfillLeadTerminalOutcomes(): Promise<void> {
    for (const task of this.ledger.listTasks()) {
      if (!TERMINAL_TASK_STATUSES.has(task.status)) continue;
      if (this.ledger.hasRoleOutcomeSample(`task-lead:${task.taskRef}`)) continue;
      if (this.#leadWorker(task.taskRef)?.conversationId == null) continue;
      if (task.status === "completed") {
        const result = task.deliveryResult;
        const candidate = result && "candidateCommit" in result ? result.candidateCommit : undefined;
        await this.#recordLeadTerminalOutcome(task, (task.changesRequestedCount ?? 0) === 0, candidate);
      } else {
        await this.#recordLeadTerminalOutcome(task, false);
      }
    }
  }

  async #backfillWorkerOutcomes(): Promise<void> {
    for (const ws of this.ledger.listWorkerSessions({ status: ["answered", "failed", "cancelled"] })) {
      if (ws.role === "lead" || ws.role === "principal") continue;
      await this.#recordWorkerOutcome(ws.workerRef);
    }
  }

  /**
   * The live path records a principal command's sample only after writing its final status, so the host can stop in
   * between. Records the missing sample of every finished principal command, under the live path's sample key, from
   * its own submission. A command that failed before its input reached the transcript ran no model and gets none.
   */
  async #backfillPrincipalOutcomes(): Promise<void> {
    const { root, storage } = this.#runtime;
    for (const cmd of this.ledger.listCommandsByStatus(["completed", "failed"])) {
      if (cmd.type === "task.turn" || cmd.type === "worker.impl") continue;
      if (this.ledger.hasRoleOutcomeSample(principalSampleKey(cmd))) continue;
      const conv = (await this.getConversationForScope(cmd.scope)) ?? root;
      const sub = await storage.submissionByRequest(conv.id, JSON.stringify([cmd.scope, cmd.id]), context);
      if (sub?.type !== "input" || sub.entry === undefined) continue;
      const currentScopeTier = this.ledger.getTask(cmd.scope)?.privacyTier ??
        this.ledger.getChat(cmd.scope)?.privacyTier ?? this.session.privacyTier;
      const privacyTier = this.ledger.getCommandAdmissionTier(cmd.scope, cmd.id) ?? currentScopeTier;
      await this.#recordSubmittedPrincipalOutcome(
        cmd, conv, sub, privacyTier, cmd.status === "completed" && sub.status === "done",
      );
    }
  }

  /**
   * Records a principal command's sample from its own submission's entries (after its input entry, up to its answer)
   * under the same key as the live path, so a command is never sampled twice. Task turns are sampled with the task's
   * lead instead; a submission that never reached the transcript has no usage to sample.
   */
  async #recordSubmittedPrincipalOutcome(
    cmd: StoredCommandRecord, conv: Conversation, sub: SubmissionRecord | undefined, privacyTier: PrivacyTier,
    firstPassAccepted: boolean,
  ): Promise<void> {
    if (cmd.type === "task.turn" || sub?.type !== "input" || sub.entry === undefined) return;
    const minEntryId = Number(sub.entry);
    const steers = cmd.type === "chat.turn"
      ? this.ledger.listInstructions(cmd.scope)
        .filter((inst) => inst.mode === "steer" && inst.targetTurnRef === cmd.id && inst.submissionId !== null)
      : [];
    const steerSubs = await Promise.all(steers.map((inst) =>
      this.#runtime.storage.submission(inst.submissionId as SubmissionId, context)));
    let lastSubmission = sub;
    let lastEntryId = minEntryId;
    let lastAnswerId = sub.answer === undefined ? undefined : Number(sub.answer);
    for (const steer of steerSubs) {
      if (steer?.type !== "input" || steer.entry === undefined) continue;
      if (Number(steer.entry) > lastEntryId) {
        lastSubmission = steer;
        lastEntryId = Number(steer.entry);
      }
      if (steer.answer !== undefined) lastAnswerId = Math.max(lastAnswerId ?? 0, Number(steer.answer));
    }
    // An unanswered final submission ends before the next turn's input.
    const maxEntryId = lastSubmission.answer === undefined
      ? await this.#entryBeforeNextUserInput(conv, lastEntryId)
      : lastAnswerId;
    const model = [...(await this.#conversationUsage(conv.id, minEntryId, maxEntryId)).values()].at(-1)?.model ??
      (await conv.agent(context)).model;
    await this.#recordPrincipalOutcome({
      sampleKey: principalSampleKey(cmd),
      scopeRef: cmd.scope,
      workerRef: (cmd.type === "chat.turn" ? this.ledger.getChat(cmd.scope)?.workerSessionRef : undefined) ??
        this.ledger.getWorkerSessionByConversationId(conv.id)?.workerRef ?? null,
      conversationId: conv.id,
      minEntryId,
      maxEntryId,
      modelProvider: model?.provider ?? null,
      modelId: model?.modelId ?? null,
      privacyTier,
      firstPassAccepted,
    });
  }

  /** The entry just before the first user input after `afterEntryId`, or `undefined` when no later input exists. */
  async #entryBeforeNextUserInput(conv: Conversation, afterEntryId: number): Promise<number | undefined> {
    const filter = { order: "ascending" as const, minEntryId: (afterEntryId + 1) as EntryId };
    let cursor: Cursor | undefined;
    for (;;) {
      const page = await conv.entries(filter, 128, cursor, context);
      for (const entry of page.items) {
        if (Number(entry.id) > afterEntryId && UserEntry.is(entry)) return Number(entry.id) - 1;
      }
      cursor = page.next;
      if (!cursor) return undefined;
    }
  }

  async #reconcileTaskChecks(): Promise<void> {
    for (const job of this.ledger.listJobs({ kind: "check", status: "running" })) {
      await this.#terminateCheckJob(job, true);
      const task = this.ledger.getTask(job.scopeRef);
      const checkId = job.metadata?.checkId;
      // Never remove a check worktree underneath a check process that could not be proven stopped.
      if (task && job.cwd && !this.#hasUnverifiedOrphanWriters(job.scopeRef)) {
        await this.projects.removeCheckWorktree({ projectRef: task.projectRef, worktreePath: job.cwd });
      }
      const summary = "Check interrupted by host restart.";
      const raw = job.outputPath && fs.existsSync(job.outputPath) ? fs.readFileSync(job.outputPath, "utf8") : summary;
      const output = this.secrets.redactText(raw);
      const artifactRef = this.#runtime.artifacts.write({
        content: output, scope: job.scopeRef, privacyTier: job.privacyTier, label: "Candidate check output",
        mediaType: "text/plain; charset=utf-8",
      }).ref;
      const completedAt = new Date().toISOString();
      const durationMs = Math.max(0, Date.now() - Date.parse(job.startedAt));
      this.ledger.updateJob(job.jobRef, {
        status: "interrupted", summary, artifactRef, outputPath: null, completedAt, durationMs,
        boundedOutput: utf8SafePrefix(Buffer.from(output), CHECK_OUTPUT_PREVIEW_BYTES).toString("utf8"),
      });
      if (job.outputPath) fs.rmSync(job.outputPath, { force: true });
      if (typeof checkId === "string" && this.ledger.getTaskCheck(checkId)) {
        this.ledger.updateTaskCheck(checkId, { status: "failed", summary, artifactRef, completedAt, durationMs });
      }
    }
    for (const check of this.ledger.listTaskChecks({ status: "running" })) {
      // The host can stop after recording the job result but before updating its check row.
      const job = check.jobRef ? this.ledger.getJob(check.jobRef) : undefined;
      const task = this.#requireTask(check.taskRef);
      const project = this.ledger.getProject(task.projectRef)!;
      const base = await this.#currentBase(project, task);
      if (base !== check.baseCommit) {
        this.#invalidateMovedBase(project.projectRef, base);
        continue;
      }
      this.ledger.updateTaskCheck(check.checkId, {
        status: job?.status === "completed" && job.exitCode === 0 ? "passed" : "failed",
        exitCode: job?.exitCode ?? null, durationMs: job?.durationMs ?? null, artifactRef: job?.artifactRef ?? null,
        summary: job?.summary ?? "Check interrupted by host restart.",
      });
    }
    // The host can also stop after a check's verdict is written but before its sample is recorded. Only checks whose
    // job ran to its own verdict count: a cancelled or restart-interrupted run, or one whose worktree or process never
    // started, says nothing about the candidate.
    for (const check of this.ledger.listTaskChecks()) {
      if (check.status !== "passed" && check.status !== "failed") continue;
      const sampleKey = `${CHECK_SAMPLE_PREFIX}${check.taskRef}:${check.checkId}`;
      if (this.ledger.hasRoleOutcomeSample(sampleKey)) continue;
      const job = check.jobRef ? this.ledger.getJob(check.jobRef) : undefined;
      if (job?.status !== "completed" && job?.status !== "failed") continue;
      if (job.metadata?.["verdictReached"] !== true) continue;
      await this.#recordOutcome({
        ws: this.#leadWorker(check.taskRef),
        modelProvider: typeof job.metadata.modelProvider === "string" || job.metadata.modelProvider === null
          ? job.metadata.modelProvider : undefined,
        modelId: typeof job.metadata.modelId === "string" || job.metadata.modelId === null
          ? job.metadata.modelId : undefined,
        checkOutcome: check.status,
        sampleKey,
        countUsage: false,
      });
    }
  }

  private async reconcileOnRestart() {
    const { storage, root, statePaths, cwd, active, pinnedTurnTiers, harness } = this.#runtime;
    const primaryRef = this.session.chatRef;
    // Orphaned shells and checks of the crashed host must stop before their worktrees are relinked or removed. One that
    // may still be running is persisted as an unverified orphan: its task and project siblings keep their isolation
    // pending (blocking lower-tier access) until its PID and process group are gone.
    await this.#runtime.jobManager.stopOrphanedWritersOnRestart();
    // Sweep legacy private Git state and interrupted isolations before anything resumes.
    for (const task of this.ledger.listTasks()) {
      if (!task.gitIsolationPending) {
        const project = this.ledger.getProject(task.projectRef);
        if (task.privacyTier !== "private" || project?.privacyTier !== "public" || task.gitIsolated ||
          (task.worktreePath === null && task.branch === null) || !fs.existsSync(project.repoPath)) continue;
        this.ledger.markTaskGitIsolationPending(task.taskRef);
      }
      if (this.#isolationBlocked(task.projectRef, task.taskRef)) {
        warn(`left the Git isolation of ${task.taskRef} pending`, "an orphaned process may still write to the shared repository");
        continue;
      }
      try {
        await this.#isolatePrivateTask(task.taskRef);
      } catch (error) {
        warn(`failed to isolate the Git state of private task ${task.taskRef}`, error);
      }
    }
    for (const project of this.ledger.listProjects()) {
      await this.#runDeferredMergeCleanup(project.projectRef);
    }
    // Check worktrees an unverified orphan kept in place, once its process has exited.
    for (const job of this.ledger.listJobs({ kind: "check" })) {
      const task = this.ledger.getTask(job.scopeRef);
      if (job.status === "running" || job.metadata?.unverifiedLiveOrphan === undefined || !task || !job.cwd ||
          !fs.existsSync(job.cwd) || this.#hasUnverifiedOrphanWriters(job.scopeRef)) continue;
      await this.projects.removeCheckWorktree({ projectRef: task.projectRef, worktreePath: job.cwd })
        .catch((error: unknown) => warn(`failed to remove the orphaned check worktree of ${job.scopeRef}`, error));
    }
    const retry: StoredCommandRecord[] = [];
    const convsToAbort = new Set<Conversation>();
    let abortUnsettled = false;
    for (const cmd of this.ledger.listCommandsByStatus("dispatched")) {
      const worker = cmd.type === "worker.impl" ? this.ledger.getWorkerSession(cmd.id) : undefined;
      const conv = worker
        ? worker.conversationId === null ? undefined : await harness.conversation(worker.conversationId as never, context)
        : (await this.getConversationForScope(cmd.scope)) ?? root;
      if (!conv) continue;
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
            excerpt: this.secrets.redactText(observed.excerpt.toString("utf8")),
          };
        } catch (error) {
          return { path: intent.path, error: (error as NodeJS.ErrnoException).code ?? "EIO" };
        }
      });
      let sub = await storage.submissionByRequest(conv.id, JSON.stringify([cmd.scope, cmd.id]), context);
      // A queued task instruction can be admitted before its turn command is recorded.
      if (!sub && cmd.type === "task.turn" && isRecord(cmd.payload) && typeof cmd.payload.instructionRef === "string") {
        const submissionId = this.ledger.getInstruction(cmd.payload.instructionRef)?.submissionId;
        if (submissionId != null) {
          const tracked = await storage.submission(submissionId as SubmissionId, context);
          if (tracked?.conversationId === conv.id) sub = tracked;
        }
      }
      const transcript =
        !intents.length && sub?.type === "input" && sub.entry !== undefined
          ? await readConversationEntries(conv, sub.entry, sub.answer)
          : undefined;
      const currentScopeTier = this.ledger.getTask(cmd.scope)?.privacyTier ??
        this.ledger.getChat(cmd.scope)?.privacyTier ?? this.session.privacyTier;
      const admittedTier = this.ledger.getCommandAdmissionTier(cmd.scope, cmd.id) ?? currentScopeTier;
      const unsettled = sub?.status === "placed" || sub?.status === "queued";
      if (unsettled) {
        const existingPin = pinnedTurnTiers.get(conv.id);
        if (existingPin === undefined || pinnedLower(admittedTier, existingPin)) {
          pinnedTurnTiers.set(conv.id, admittedTier);
        }
        const agentModel = (await conv.agent(context)).model;
        const tierEscalatedOrModelInvalid = pinnedLower(admittedTier, currentScopeTier) ||
          !agentModel || !(await this.models.validateResolvedModel(agentModel, currentScopeTier)).ok;
        if (tierEscalatedOrModelInvalid) {
          convsToAbort.add(conv);
          this.ledger.appendEvent({
            type: "model.denied",
            ref: cmd.scope,
            commandId: cmd.id,
            data: {
              requiredTier: currentScopeTier,
              admittedTier,
              reason: `The turn admitted at ${admittedTier} or its configured model cannot resume at ${currentScopeTier}.`,
            },
          });
        }
      }
      if (intents.length || transcript?.incompleteBash) {
        this.ledger.markUncertainAndOpenDecision({
          scope: cmd.scope,
          id: cmd.id,
          ref: targetRef,
          decisionKind: UNCERTAIN_WRITE_DECISION,
          details: { commandType: cmd.type, payload: cmd.payload, intents, observedStates },
          privacyTier: currentScopeTier,
        });
        if (unsettled) {
          active.set(conv.id, { scope: cmd.scope, id: cmd.id, ref: targetRef, privacyTier: admittedTier });
        }
      } else if (worker && !unsettled) {
        // The implementation recovery pass settles the command alongside its worker.
        continue;
      } else if (sub?.status === "done") {
        // Principal turns that finished before the crash still count.
        await this.#recordSubmittedPrincipalOutcome(cmd, conv, sub, admittedTier, true);
        this.ledger.completeCommand(cmd.scope, cmd.id, targetRef, { status: "done", ...transcript?.output });
      } else if (!sub) {
        retry.push(cmd);
      } else {
        if (unsettled && !worker) {
          abortUnsettled = true;
        }
        this.ledger.failCommand(cmd.scope, cmd.id, targetRef, { status: sub.status });
      }
      await this.emitEvents();
    }
    await this.#backfillPrincipalOutcomes();
    await this.#backfillLeadTerminalOutcomes();
    try {
      await this.#reconcileImplWorkers(convsToAbort);
      await this.#backfillWorkerOutcomes();
      await this.#abortCancelledResearcherJobs(convsToAbort);
      await this.#failIneligibleResearcherJobs(convsToAbort);
      await this.#reconcileTaskChecks();
      if (abortUnsettled) convsToAbort.add(root);
      if (convsToAbort.size) {
        // Conversation.abort enables scheduling. Mark all targeted work and withdraw queued inputs first.
        const aborts = new Map(Array.from(convsToAbort, (conv) => [
          conv.id, {
            conv,
            background: ["impl", "researcher"].includes(this.ledger.getWorkerSessionByConversationId(conv.id)?.role ?? ""),
          },
        ]));
        const { tasks, submissions } = await harness.inspect(context);
        for (const { record } of tasks) {
          const abort = aborts.get(record.conversationId);
          if (abort && (!record.background || abort.background)) await harness.abortTask(record.id, context);
        }
        for (const sub of submissions) {
          if (sub.status === "queued" && sub.type === "input" && aborts.has(sub.conversationId)) {
            await harness.abortSubmission(sub.id, context);
          }
        }
        for (const { conv, background } of aborts.values()) await conv.abort(context, { background });
      }
      this.#runtime.harness.resume();
      // Wait for owner-facing conversations only. Background researcher workers keep running and are watched below; a
      // harness-wide wait would block on them.
      await this.#waitForForegroundIdle();
    } finally {
      active.clear();
      pinnedTurnTiers.clear();
    }
    try {
      await this.#runtime.jobManager.reconcileShellJobsOnRestart();
    } catch (error) {
      warn("failed to reconcile shell jobs on restart", error);
    }
    await this.#reconcileResearcherJobs();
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
    const { active, pinnedTurnTiers, root, session, ledger, modelManager } = this.#runtime;
    let chat = ledger.getChat(cmd.scope);
    const liveTier = () => ledger.getChat(cmd.scope)?.privacyTier ?? session.privacyTier;
    const ref = chat?.chatRef ?? session.chatRef;
    const conv = (chat ? await this.getConversationForScope(chat.chatRef) : undefined) ?? root;

    let tier: PrivacyTier;
    let resolvedModel: RoleModelResolutionResult;
    try {
      do {
        chat = ledger.getChat(cmd.scope);
        tier = chat?.privacyTier ?? session.privacyTier;
        resolvedModel = await modelManager.resolveModelForRole("principal", tier, chat ? this.#chatModelSelection(chat) : undefined);
      } while (tier !== liveTier());
    } catch (error) {
      // Nothing was dispatched: settle the command rather than leave it recorded for every later restart.
      const current = ledger.getCommand(cmd.scope, cmd.id)!;
      const failed = current.status === "recorded" || current.status === "dispatched"
        ? ledger.failCommand(cmd.scope, cmd.id, ref, { reason: error instanceof Error ? error.message : String(error) })
        : current;
      await this.emitEvents();
      return failed;
    }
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
    active.set(conv.id, { id: cmd.id, scope: cmd.scope, ref, privacyTier: tier });
    pinnedTurnTiers.set(conv.id, tier);
    let minEntryId: number | undefined;
    let submitted = false;
    let firstPassAccepted = false;
    try {
      await this.#prepareConversationRun(conv, {
        role: "principal",
        requiredTier: tier,
        workerRef: ledger.getWorkerSessionByConversationId(conv.id)?.workerRef ?? null,
        scopeRef: ref,
        writeRoot: chat?.cwd ?? this.#runtime.cwd,
        forbidManagedWrites: true,
        resolution: resolvedModel,
      });
      ledger.markDispatched(cmd.scope, cmd.id, ref, { type: cmd.type }, tier);
      await this.emitEvents();
      const before = await conv.entries({}, 1, undefined, context);
      const denial = await this.#validateRunModel(resolvedModel, tier, ref, "principal", liveTier);
      if (denial) {
        ledger.failCommand(cmd.scope, cmd.id, ref, { status: "no_eligible_model", reason: denial });
        return ledger.getCommand(cmd.scope, cmd.id)!;
      }
      minEntryId = before.items[0] ? Number(before.items[0].id) : undefined;
      submitted = true;
      const sub = await conv.submit(
        { type: "input", content: promptText(cmd.payload), requestId: JSON.stringify([cmd.scope, cmd.id]) },
        context,
      );
      const settled = await sub.wait(context);
      firstPassAccepted = settled.status === "done";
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
        details: { commandType: cmd.type, payload: cmd.payload, intents, reason: this.secrets.redactText(String(error)) },
      });
      return ledger.getCommand(cmd.scope, cmd.id)!;
    } finally {
      if (submitted) {
        await this.#recordPrincipalOutcome({
          sampleKey: principalSampleKey(cmd),
          scopeRef: cmd.scope,
          workerRef: ledger.getWorkerSessionByConversationId(conv.id)?.workerRef ?? null,
          conversationId: conv.id,
          minEntryId,
          modelProvider: resolvedModel.modelRef.provider,
          modelId: resolvedModel.modelRef.modelId,
          privacyTier: tier,
          firstPassAccepted,
        });
      }
      active.delete(conv.id);
      pinnedTurnTiers.delete(conv.id);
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
      return await this.enqueueScope(`delivery:${projectRef}`, async () => {
        const project = await this.projects.syncProject(projectRef);
        const head = await this.projects.getBranchHead(projectRef, project.defaultBranch);
        this.#invalidateMovedBase(projectRef, head);
        return project;
      });
    } finally {
      await this.emitEvents();
    }
  }

  async updateProject(input: UpdateProjectInput): Promise<ProjectRecord> {
    try {
      return await this.enqueueScope(`delivery:${input.projectRef}`, async () => {
        const previous = this.ledger.getProject(input.projectRef);
        const project = await this.projects.updateProject(input);
        if (previous?.defaultBranch !== project.defaultBranch) {
          this.#invalidateMovedBase(project.projectRef, await this.projects.getBranchHead(project.projectRef, project.defaultBranch));
        }
        return project;
      });
    } finally {
      await this.emitEvents();
    }
  }

  #resolveDraftTier(project: ProjectRecord, options: ProjectReadinessOptions) {
    let effectiveTier = project.privacyTier;
    let tierRaisedBy: string | null = null;
    const raise = (tier: PrivacyTier | undefined, by: string) => {
      if (tier !== undefined && tierRank(tier) > tierRank(effectiveTier)) {
        effectiveTier = tier;
        tierRaisedBy = by;
      }
    };
    raise(options.effectiveTier, "draft");
    for (const chatRef of new Set([options.chatRef, options.originChatRef])) {
      if (chatRef === undefined) continue;
      const chat = this.ledger.getChat(chatRef);
      if (!chat) throw new Error(`Unknown chat ${chatRef}`);
      raise(chat.privacyTier, "chat");
    }
    raise(options.contentTier, "content");
    for (const ref of options.referencedRefs ?? []) raise(this.ledger.getRefRecord(ref)?.privacyTier, "ref");
    return { effectiveTier, tierRaisedBy };
  }

  /**
   * What the owner can do next with a project, or with a task draft at its effective tier: the higher of the project's
   * minimum, `options.effectiveTier`, the origin chat's tier, the passed content's tier and the tiers of referenced refs
   * (only their tiers are read). Runs no project code and contacts no remote; only a missing source, a default branch
   * missing from the local clone (or without any commit), or no eligible model blocks work.
   */
  async getProjectReadiness(projectRef: string, options: ProjectReadinessOptions = {}): Promise<ProjectReadinessSummary> {
    const readProject = () => {
      const project = this.ledger.getProject(projectRef);
      if (!project) throw new Error(`Unknown project ${projectRef}`);
      return project;
    };
    let project = readProject();
    let draft = this.#resolveDraftTier(project, options);
    let resolution: Awaited<ReturnType<ModelManager["resolveModelForRole"]>>;
    let catalog: Awaited<ReturnType<ModelManager["listCatalog"]>>;
    let branchHead: string | null;
    // Every await can race a tier raise, a project update or a provider/model change, so the draft and the project are
    // re-read and the selected model revalidated after all of them; the pass repeats until nothing it depended on moved.
    for (let pass = 1; ; pass++) {
      const before = project;
      // Any defaults, catalog or provider change while this pass yields can select a different model altogether (one a
      // revalidation of the old pick would not notice), so a changed revision reruns the whole selection.
      const configRevBefore = this.models.configRevision;
      resolution = await this.models.resolveModelForRole("lead", draft.effectiveTier, { scopeRef: projectRef });
      catalog = await this.models.listCatalog();
      // Reads the local server clone only; the selected branch must exist (with a commit) for a task to branch from it.
      branchHead = before.status === "ready" ? await this.projects.getBranchHead(projectRef, before.defaultBranch) : null;
      // The selection can be downgraded or disabled while the branch head is read.
      const modelStillValid = !resolution.ok ||
        (await this.models.validateResolvedModel(resolution.modelRef, draft.effectiveTier)).ok;
      project = readProject();
      const afterDraft = this.#resolveDraftTier(project, options);
      const stable = modelStillValid && afterDraft.effectiveTier === draft.effectiveTier &&
        project.status === before.status && project.defaultBranch === before.defaultBranch &&
        this.models.configRevision === configRevBefore;
      draft = afterDraft;
      if (stable) break;
      if (pass === 5) throw new Error("Project readiness inputs changed repeatedly while checking models.");
    }
    const { effectiveTier, tierRaisedBy } = draft;
    const eligibleCount = catalog.filter((view) => view.eligibleFor.includes(effectiveTier)).length;

    const imported = project.status === "ready";
    // An imported repository with no commit at all (e.g. a clone of an empty remote) has an unborn default branch that
    // no task worktree can branch from; otherwise a missing head means the branch is absent from the local clone.
    const sourceBlock = imported && branchHead === null
      ? project.headCommit === null
        ? {
            code: "empty_repo",
            summary: `The repository has no commits on ${project.defaultBranch}; create an initial commit to start tasks.`,
          }
        : { code: "missing_branch", summary: `Branch ${project.defaultBranch} does not exist in the local project clone.` }
      : null;
    const sourceReady = imported && sourceBlock === null;
    const authFailed = !imported && project.sourceType === "git_url" &&
      /auth|credential|permission|denied|401|403/i.test(project.lastError ?? "");
    const importedHead = branchHead ?? project.headCommit;
    const source: ReadinessRow = {
      status: sourceReady ? "ok" : "blocked",
      blocksWork: !sourceReady,
      summary: sourceReady
        ? `Imported ${importedHead!.slice(0, 12)} on ${project.defaultBranch}.`
        : sourceBlock
          ? sourceBlock.summary
          : this.secrets.redactText(project.lastError ?? "Import failed."),
      settingsSection: authFailed ? "secrets" : "projects",
      ...(authFailed ? { code: "auth_failed" } : sourceReady ? {} : { code: sourceBlock?.code ?? "import_failed" }),
    };

    const model: ProjectReadinessSummary["model"] = resolution.ok
      ? {
          status: "ok",
          blocksWork: false,
          summary: `${eligibleCount} model(s) qualify for ${effectiveTier} work; the lead runs on ` +
            `${resolution.modelRef.provider}/${resolution.modelRef.modelId}.`,
          settingsSection: "providers",
          eligibleCount,
          modelRef: resolution.modelRef,
        }
      : {
          status: "blocked",
          blocksWork: true,
          code: resolution.code,
          summary: resolution.message,
          settingsSection: "providers",
          eligibleCount,
          modelRef: null,
          alternatives: resolution.alternatives,
        };

    const checks: ProjectReadinessSummary["checks"] = project.checkCommand
      ? { status: "ok", blocksWork: false, summary: project.checkCommand, settingsSection: "projects", checkCommand: project.checkCommand }
      : {
          status: "warning",
          blocksWork: false,
          summary: "No check configured.",
          settingsSection: "projects",
          code: "no_check",
          checkCommand: null,
        };

    const mode = project.deliveryMode;
    const remoteName = project.forge?.remoteName || "origin";
    const destination = mode === "local_merge"
      ? `Neul's server clone (${project.defaultBranch})`
      : mode === "push"
        ? `${remoteName} (task branch)`
        : project.forge?.owner && project.forge.repo
          ? `${project.forge.owner}/${project.forge.repo}:${project.defaultBranch}`
          : `${remoteName}:${project.defaultBranch}`;
    const grantRemoteAllowed = project.grants.remoteName == null || project.grants.remoteName === remoteName;
    const grantBranchAllowed = project.grants.allowedBranches == null;
    const hasGrant = mode === "local_merge" ||
      (project.grants.remotePush && (mode === "push" || project.grants.openPr) && grantRemoteAllowed && grantBranchAllowed);
    const deliveryLabel = mode === "pr" ? "PR" : "Push";
    const delivery: ProjectReadinessSummary["delivery"] = {
      // Remote access is never probed here, so a granted remote delivery stays "unknown".
      status: mode === "local_merge" ? "ok" : hasGrant ? "unknown" : "warning",
      blocksWork: false,
      summary: mode === "local_merge"
        ? `Merge into ${destination}; no remote changes.`
        : hasGrant
          ? `${deliveryLabel} delivery to ${destination} (remote access unverified).`
          : grantBranchAllowed
            ? `${deliveryLabel} delivery needs permission (remote access unverified).`
            : `${deliveryLabel} delivery cannot push new task branches under allowedBranches ${JSON.stringify(project.grants.allowedBranches)}.`,
      settingsSection: "projects",
      ...(hasGrant ? {} : { code: "missing_grant" }),
      mode,
      destination,
      hasGrant,
      remoteVerified: false,
    };

    const canStartWork = !source.blocksWork && !model.blocksWork;
    const notes = [
      ...(hasGrant ? [] : [`${deliveryLabel} delivery needs permission`]),
      ...(project.checkCommand ? [] : ["No check configured"]),
    ];
    const headline = !sourceReady
      ? `Blocked: ${authFailed ? "source authentication failed" : "source import failed"}`
      : !resolution.ok
        ? eligibleCount > 0
          ? `Blocked: selected lead model ${resolution.code === "under_tier_model"
            ? `cannot handle ${effectiveTier} tier` : "is unavailable"} (${eligibleCount} eligible model(s) configured)`
          : `Blocked: no eligible model for ${effectiveTier} tier`
        : ["Ready for work", ...notes].join(" · ");
    return { projectRef, effectiveTier, tierRaisedBy, canStartWork, headline, source, model, checks, delivery };
  }

  // -- multi-principal chats & Queue/Steer -------------------------------------------------------------------

  /**
   * Creates a chat. `model` omitted inherits the principal default; `null` selects Automatic; an explicit model must
   * qualify for the chat's tier (an ineligible or unknown model throws `ModelSelectionError`, as in `updateChat`).
   */
  async createChat(
    input: { title?: string; privacyTier?: PrivacyTier; model?: RoleModelRef | null } = {},
  ): Promise<ChatRecord> {
    const privacyTier = input.privacyTier ?? "public";
    let model: RoleModelRef | null = null;
    if (input.model !== undefined && input.model !== null) {
      if (!isModelRefValue(input.model)) throw new SettingsError(400, "bad_request", "Expected { provider, modelId } or null for model");
      model = { provider: input.model.provider, modelId: input.model.modelId };
      await this.#checkNewChatModel(model, privacyTier);
    }
    const modelMode = input.model === undefined ? "default" : input.model === null ? "automatic" : "explicit";
    const title = input.title?.trim() || `Chat ${this.ledger.listChats({ includeArchived: true }).length + 1}`;
    const chatRef = mintRef("chat");
    const conv = await this.#runtime.harness.createConversation(
      {
        ownership: { kind: "ownerless" },
        agent: {
          ...(this.models.scriptedModelRef ? { model: this.models.scriptedModelRef } : {}),
          cwd: this.#runtime.cwd,
          instructions: loadRoleMarkdown("principal", this.#runtime.options.rolesDir).trim(),
          tools: this.#runtime.toolsForRole("principal"),
        },
      },
      context,
    );
    // Creating the conversation yields, so the model configuration can change meanwhile (a catalog downgrade): the
    // check runs again and nothing below yields before the chat is saved.
    if (model) await this.#checkNewChatModel(model, privacyTier);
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
      modelMode,
      ...(model ? { model } : {}),
    });
    await this.emitEvents();
    return chat;
  }

  /**
   * Throws unless an explicit model qualifies for a new chat's tier. The check yields, so its verdict only stands once a
   * whole check ran against the model configuration that is still current when it returns.
   */
  async #checkNewChatModel(model: RoleModelRef, privacyTier: PrivacyTier): Promise<void> {
    for (let pass = 0; ; pass++) {
      if (pass === ROLE_OVERRIDE_VALIDATION_PASSES) {
        throw new SettingsError(409, "config_changed", "Model settings kept changing while the chat model was checked; try again.");
      }
      const revBefore = this.models.configRevision;
      const resolution = await this.models.resolveModelForRole("principal", privacyTier, { model, source: "chat model" });
      if (!resolution.ok && !AVAILABILITY_DENIALS.has(resolution.code)) throw new ModelSelectionError(resolution);
      if (this.models.configRevision === revBefore) return;
    }
  }

  listChats(options?: { includeArchived?: boolean }): ChatRecord[] {
    return this.ledger.listChats(options);
  }

  getChat(chatRef: string): ChatRecord | undefined {
    return this.ledger.getChat(chatRef);
  }

  /**
   * Updates a chat. An explicit `model` must qualify for the chat's tier (it is never replaced by another model); `null`
   * returns the chat to Automatic selection.
   */
  async updateChat(
    chatRef: string,
    patch: { title?: string; archived?: boolean; model?: RoleModelRef | null },
  ): Promise<ChatRecord> {
    let chat = this.ledger.getChat(chatRef);
    if (!chat) throw new Error(`Unknown chat ${chatRef}`);
    if (patch.model !== undefined && patch.model !== null) {
      if (!isModelRefValue(patch.model)) throw new SettingsError(400, "bad_request", "Expected { provider, modelId } or null for model");
      // The check yields, so the chat's tier or the model configuration can change meanwhile; the verdict only stands
      // once a whole check ran against the tier and configuration that are still current when it is saved.
      for (let pass = 0; ; pass++) {
        if (pass === ROLE_OVERRIDE_VALIDATION_PASSES) {
          throw new SettingsError(409, "config_changed", "Model settings kept changing while the chat model was checked; try again.");
        }
        const revBefore = this.models.configRevision;
        const resolution = await this.models.resolveModelForRole("principal", chat.privacyTier, {
          model: patch.model, source: "chat model", scopeRef: chatRef,
        });
        if (!resolution.ok && !AVAILABILITY_DENIALS.has(resolution.code)) throw new ModelSelectionError(resolution);
        const current = this.ledger.getChat(chatRef)!;
        if (current.privacyTier === chat.privacyTier && this.models.configRevision === revBefore) break;
        chat = current;
      }
    }
    const updated = this.ledger.updateChat(chatRef, {
      ...(patch.title !== undefined ? { title: patch.title.trim() || "Chat" } : {}),
      ...(patch.archived !== undefined ? { archivedAt: patch.archived ? new Date().toISOString() : null } : {}),
      ...(patch.model !== undefined
        ? { model: patch.model && { provider: patch.model.provider, modelId: patch.model.modelId } }
        : {}),
    });
    await this.emitEvents();
    return updated;
  }

  /** Raises a chat's tier (never lowers it); see `getChatModelCompatibility` for whether its model still qualifies. */
  async raiseChatPrivacyTier(chatRef: string, targetTier: PrivacyTier): Promise<ChatRecord> {
    const updated = this.ledger.raiseChatPrivacyTier(chatRef, targetTier);
    await this.emitEvents();
    return updated;
  }

  /** Whether the chat's model (its explicit model, else its role default or Automatic) qualifies for its current tier. */
  async getChatModelCompatibility(chatRef: string): Promise<ChatModelCompatibility> {
    let chat = this.ledger.getChat(chatRef);
    if (!chat) throw new Error(`Unknown chat ${chatRef}`);
    // The check yields: the verdict only stands once a whole check ran against the chat's tier and model and the
    // model configuration that are still current when it returns.
    let resolution: RoleModelResolutionResult;
    for (let pass = 0; ; pass++) {
      if (pass === ROLE_OVERRIDE_VALIDATION_PASSES) {
        throw new SettingsError(409, "config_changed", "Model settings kept changing while the chat model was checked; try again.");
      }
      const revBefore = this.models.configRevision;
      resolution = await this.models.resolveModelForRole("principal", chat.privacyTier, this.#chatModelSelection(chat));
      const current = this.ledger.getChat(chatRef);
      if (!current) throw new Error(`Unknown chat ${chatRef}`);
      if (sameChatModelInputs(current, chat) && this.models.configRevision === revBefore) break;
      chat = current;
    }
    if (resolution.ok) {
      return { eligible: true, model: resolution.modelRef, alternatives: [], suggestNewChat: false };
    }
    return {
      eligible: false,
      model: chat.model ?? null,
      code: resolution.code,
      message: resolution.message,
      alternatives: resolution.alternatives,
      suggestNewChat: true,
    };
  }

  #chatModelSelection(chat: ChatRecord) {
    if (chat.model) return { model: chat.model, source: "chat model", scopeRef: chat.chatRef };
    if (chat.modelMode === "automatic") {
      return { model: null, mode: "automatic" as const, source: "chat Automatic setting", scopeRef: chat.chatRef };
    }
    return { scopeRef: chat.chatRef };
  }

  /**
   * Raises a task's tier above its origin (never lowers it). Its lead and other non-fixed workers rise with it; a
   * delegated `researcher` keeps its fixed tier. Lower-tier origin chats only get a brief notice of later reports.
   */
  async raiseTaskPrivacyTier(taskRef: string, targetTier: PrivacyTier): Promise<TaskRecord> {
    if (!isPrivacyTier(targetTier)) throw new TypeError(`Invalid privacy tier: ${String(targetTier)}`);
    const { projectRef } = this.#requireTask(taskRef);
    // Serialize the tier change and isolation with delivery. Subscribers can raise other tasks in this project.
    try {
      return await this.enqueueScope(`delivery:${projectRef}`, async () => {
        const task = this.ledger.raiseTaskPrivacyTier(taskRef, targetTier);
        // Relinking and pruning must wait for writers in this task or its siblings using the shared repository.
        if (task.gitIsolationPending && this.#isolationBlocked(projectRef, taskRef)) return task;
        await this.#isolatePrivateTask(taskRef, { emitEvents: false });
        return this.ledger.getTask(taskRef) ?? task;
      });
    } finally {
      await this.emitEvents();
    }
  }

  /**
   * In-flight foreground `write`/`edit`/`bash` calls of the task's lead or workers, its running background shells, or a
   * candidate check between worktree preparation and removal.
   */
  #hasActiveTaskWriters(taskRef: string): boolean {
    return this.#runtime.hasForegroundTaskWriters(taskRef) || this.#runtime.jobManager.hasActiveJobsForScope(taskRef) ||
      this.#activeTaskChecks.has(taskRef) || this.#hasUnverifiedOrphanWriters(taskRef);
  }

  /**
   * Writers of the project's tasks that still use the shared repository (public, pending or never isolated): isolation
   * prunes it with `git gc --prune=now`, which could delete objects they are creating. Isolated private tasks live in
   * `private.git` and never count.
   */
  #hasActiveSharedRepoWriters(projectRef: string, excludeTaskRef?: string): boolean {
    return this.ledger.listTasks({ projectRef }).some((task) => task.taskRef !== excludeTaskRef &&
      (task.privacyTier === "public" || task.gitIsolationPending || !task.gitIsolated) &&
      this.#hasActiveTaskWriters(task.taskRef));
  }

  #isolationBlocked(projectRef: string, taskRef: string): boolean {
    return this.#hasActiveTaskWriters(taskRef) || this.#hasActiveSharedRepoWriters(projectRef, taskRef);
  }

  /** The projects plugin's guard before it relinks a task's worktrees or prunes the shared repository. */
  #assertCanIsolateTask(projectRef: string, taskRef: string): void {
    if (this.#isolationBlocked(projectRef, taskRef)) throw new GitIsolationDeferredError(taskRef);
  }

  /**
   * Tracks orphaned writers of a task, and foreground shells recorded as running (a host that closed as a crash would
   * let go of them), until their recorded PID and live process group members are gone.
   */
  #hasUnverifiedOrphanWriters(scopeRef: string): boolean {
    let live = false;
    for (const job of this.ledger.listJobs({ scopeRef, includeForegroundLingering: true })) {
      const lingering = job.metadata?.lingeringGroup === true;
      const foregroundRunning = job.metadata?.foregroundRunning === true;
      const terminationPending = job.metadata?.terminationPending === true;
      if (!lingering && !foregroundRunning && !terminationPending && job.metadata?.unverifiedLiveOrphan !== true) continue;
      const pgid = job.pgid ?? job.metadata.unverifiedLivePgid;
      if ((!lingering && typeof job.pid === "number" && job.pid > 0 && isPidPresent(job.pid)) ||
          (typeof pgid === "number" && Number.isInteger(pgid) && pgid > 0 && hasLiveGroupMembers(pgid))) {
        live = true;
      } else if (job.metadata?.foregroundLingering === true) {
        // A foreground shell's hidden guard has nothing left to guard or report once its process group is gone.
        this.ledger.deleteForegroundShell(job.jobRef);
      } else {
        this.ledger.updateJob(job.jobRef, { metadata: {
          ...job.metadata, unverifiedLiveOrphan: false, lingeringGroup: false,
          ...(foregroundRunning ? { foregroundRunning: false } : {}),
          ...(terminationPending ? { terminationPending: false } : {}),
        } });
      }
    }
    return live;
  }

  #hasPendingMergeCleanup(projectRef: string): boolean {
    const project = this.ledger.getProject(projectRef);
    return project?.privacyTier === "public" && this.projects.hasPendingMergeCleanup(project.repoPath);
  }

  async #runDeferredMergeCleanup(projectRef: string): Promise<void> {
    if (this.#closing || !this.#hasPendingMergeCleanup(projectRef)) return;
    try {
      if (!this.#hasActiveSharedRepoWriters(projectRef)) {
        await this.projects.cleanupOrphanPrivateMergeRefs(projectRef);
      }
    } catch (error) {
      warn(`failed to finish private merge cleanup for ${projectRef}`, error);
      return;
    }
    if (this.#closing) return;
    if (!this.#hasPendingMergeCleanup(projectRef)) {
      clearTimeout(this.#mergeCleanupRetries.get(projectRef));
      this.#mergeCleanupRetries.delete(projectRef);
      return;
    }
    // Unverified orphan processes have no job settlement callback in this host.
    if (this.#mergeCleanupRetries.has(projectRef)) return;
    const retry = setTimeout(() => {
      this.#mergeCleanupRetries.delete(projectRef);
      if (!this.#closing) {
        void this.enqueueScope(`delivery:${projectRef}`, () => this.#runDeferredMergeCleanup(projectRef));
      }
    }, 500);
    this.#mergeCleanupRetries.set(projectRef, retry.unref());
  }

  /**
   * Finishes Git isolations a raise deferred once their writers are gone: the settled task's own, and those of its
   * project's other pending private tasks, which may have waited on this writer of the shared repository.
   */
  #onTaskWriterSettled(scopeRef: string): void {
    const projectRef = this.ledger.getTask(scopeRef)?.projectRef;
    if (this.#closing || projectRef === undefined) return;
    const ready = (taskRef: string) => {
      const task = this.ledger.getTask(taskRef);
      return !this.#closing && task?.privacyTier === "private" && task.gitIsolationPending &&
        !this.#isolationBlocked(projectRef, taskRef);
    };
    const pending = this.ledger.listTasks({ projectRef }).filter((task) => ready(task.taskRef));
    if (pending.length === 0 && !this.#hasPendingMergeCleanup(projectRef)) return;
    // Tracked in the scope queue, so `close()` awaits it.
    void this.enqueueScope(`delivery:${projectRef}`, async () => {
      for (const { taskRef } of pending) {
        if (!ready(taskRef)) continue;
        await this.#isolatePrivateTask(taskRef, { emitEvents: false })
          .catch((error: unknown) => warn(`failed to finish the deferred Git isolation of ${taskRef}`, error));
      }
      await this.#runDeferredMergeCleanup(projectRef);
    }).finally(() => this.emitEvents())
      .catch((error: unknown) => warn(`failed to finish deferred Git work for ${projectRef}`, error));
  }

  /**
   * Moves a private task's Git state on a public project out of the shared project repository and then clears its
   * `gitIsolationPending` mark. Raises, restarts and the task's Git entry points (lead, diff, check, merge) run this
   * first, so a failure (or a crash before it finished) is retried on next use. Errors propagate.
   */
  async #isolatePrivateTask(taskRef: string, { emitEvents = true }: { readonly emitEvents?: boolean } = {}): Promise<void> {
    const task = this.ledger.getTask(taskRef);
    const project = task && this.ledger.getProject(task.projectRef);
    if (!task || task.privacyTier !== "private" || (project && project.privacyTier !== "public")) return;
    // A task with no repository left (its project is gone or never cloned) has nothing in the shared store to isolate.
    if (!project || (!fs.existsSync(project.repoPath) && !this.ledger.taskHasGitState(task))) {
      if (task.gitIsolationPending) {
        this.ledger.clearTaskGitIsolationPending(task.taskRef);
        if (emitEvents) await this.emitEvents();
      }
      return;
    }
    // A never-started task that was never marked pending skips probing the shared repository (e.g. detached stashes).
    if (!task.gitIsolationPending && !this.ledger.taskHasGitState(task)) return;
    // Only a pending isolation relinks worktrees and prunes the shared repository; for an isolated task this only
    // syncs `private.git`. The projects plugin re-checks under the repository lock.
    if (task.gitIsolationPending && this.#isolationBlocked(task.projectRef, taskRef)) {
      throw new GitIsolationDeferredError(taskRef);
    }
    await this.projects.isolatePrivateTask(task.projectRef, task.taskRef);
    if (task.gitIsolationPending && emitEvents) await this.emitEvents();
  }

  /** Runs a pending isolation before a private turn; returns why the task must wait if it failed or is still pending. */
  async #finishGitIsolation(taskRef: string): Promise<string | undefined> {
    try {
      // Background shells a pre-raise turn left running would block isolation indefinitely: the private turn stops them.
      if (this.ledger.getTask(taskRef)?.gitIsolationPending) {
        await this.#runtime.jobManager.cancelShellJobsForScope(taskRef, "git_isolation");
      }
      await this.#isolatePrivateTask(taskRef);
    } catch (error) {
      return `Git isolation failed: ${this.secrets.redactText(errorText(error))}`;
    }
    return this.ledger.getTask(taskRef)?.gitIsolationPending ? "Git isolation has not finished." : undefined;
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

  #trackConvSubmit<T>(conversationId: number, work: () => Promise<T>): Promise<T> {
    let set = this.#pendingSubmits.get(conversationId);
    if (!set) {
      set = new Set();
      this.#pendingSubmits.set(conversationId, set);
    }
    const p = work();
    set.add(p);
    const cleanup = () => {
      const current = this.#pendingSubmits.get(conversationId);
      current?.delete(p);
      if (current && current.size === 0) this.#pendingSubmits.delete(conversationId);
    };
    void p.then(cleanup, cleanup);
    return p;
  }

  async #awaitPendingSubmits(conversationId: number): Promise<void> {
    for (;;) {
      const pending = this.#pendingSubmits.get(conversationId);
      if (!pending || pending.size === 0) return;
      await Promise.allSettled([...pending]);
    }
  }

  #pushTrackedSubmission(conversationId: number, item: TrackedConvSubmission): void {
    let list = this.#activeConvSubmissions.get(conversationId);
    if (!list) {
      list = [];
      this.#activeConvSubmissions.set(conversationId, list);
    }
    list.push(item);
  }

  #takeTrackedSubmissions(conversationId: number): TrackedConvSubmission[] {
    const list = this.#activeConvSubmissions.get(conversationId);
    if (!list || list.length === 0) return [];
    this.#activeConvSubmissions.delete(conversationId);
    return list;
  }

  #settleTrackedInstruction(
    instructionRef: string,
    settled: { readonly status: string; readonly reason?: string },
    mode: InstructionMode,
  ): InstructionRecord | undefined {
    const current = this.ledger.getInstruction(instructionRef);
    if (!current || current.status !== "dispatched") return current;
    if (settled.status === "done") {
      return this.ledger.updateInstruction(instructionRef, { status: "completed" });
    }
    const reason = settled.reason || settled.status;
    if (settled.status === "unanswered" && (settled.reason === "aborted" || settled.reason === "stale")) {
      return this.ledger.updateInstruction(instructionRef, {
        status: mode === "steer" ? "missed" : "cancelled",
        reason,
      });
    }
    return this.ledger.updateInstruction(instructionRef, { status: "failed", reason });
  }

  private async runSinglePrincipalInstruction(chatRef: string, inst: InstructionRecord, preAllocatedTurnRef?: string) {
    const conv = await this.getConversationForScope(chatRef);
    if (!conv) throw new Error(`Missing conversation for chat ${chatRef}`);
    const chat = this.ledger.getChat(chatRef);
    if (!chat) throw new Error(`Unknown chat ${chatRef}`);
    const turnPrivacyTier = chat.privacyTier;

    const turnRef = preAllocatedTurnRef ?? `turn:${crypto.randomUUID()}`;
    const cancelUnusedTurn = (reason: string) => {
      const existing = this.ledger.getTurn(turnRef);
      if (existing && existing.status === "running") {
        this.ledger.updateTurn(turnRef, { status: "cancelled", error: reason, completedAt: new Date().toISOString() });
      }
      const cmd = this.ledger.getCommand(chatRef, turnRef);
      if (cmd && (cmd.status === "recorded" || cmd.status === "dispatched")) {
        this.ledger.failCommand(chatRef, turnRef, chatRef, { status: "cancelled", reason });
      }
      if (this.ledger.getChat(chatRef)?.activeTurnRef === turnRef) {
        this.ledger.updateChat(chatRef, { activeTurnRef: null });
      }
    };

    const preCheckInst = this.ledger.getInstruction(inst.instructionRef);
    if (!preCheckInst || preCheckInst.status !== "queued") {
      const reason = preCheckInst?.reason ?? "cancelled";
      cancelUnusedTurn(reason);
      await this.emitEvents();
      return { ok: false, turnRef, error: reason };
    }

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
      payload: { instructionRef: inst.instructionRef, content: inst.content, privacyTier: turnPrivacyTier },
      expectedVersion: null,
      ref: chatRef,
    });
    await this.emitEvents();

    /** Settles a turn that never reached its model: command, turn, queued instruction and the chat's active turn. */
    const failUnstartedTurn = async (reason: string, result: { status?: string; code?: string } = {}) => {
      const cmd = this.ledger.getCommand(chatRef, turnRef);
      if (cmd && (cmd.status === "recorded" || cmd.status === "dispatched")) {
        this.ledger.failCommand(chatRef, turnRef, chatRef, { ...result, reason });
      }
      this.ledger.updateTurn(turnRef, { status: "failed", error: reason, completedAt: new Date().toISOString() });
      if (this.ledger.getInstruction(inst.instructionRef)?.status === "queued") {
        this.ledger.updateInstruction(inst.instructionRef, { status: "failed", reason });
      }
      if (this.ledger.getChat(chatRef)?.activeTurnRef === turnRef) {
        this.ledger.updateChat(chatRef, { activeTurnRef: null });
      }
      await this.emitEvents();
      return { ok: false, turnRef, answerText: undefined, error: reason };
    };

    let resolvedModel: RoleModelResolutionResult;
    try {
      resolvedModel = await this.models.resolveModelForRole("principal", turnPrivacyTier, this.#chatModelSelection(chat));
    } catch (error) {
      return failUnstartedTurn(error instanceof Error ? error.message : String(error));
    }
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
      return failUnstartedTurn(resolvedModel.message, { status: "no_eligible_model", code: resolvedModel.code });
    }

    this.#runtime.active.set(conv.id, { scope: chatRef, id: turnRef, ref: chatRef, privacyTier: turnPrivacyTier });
    this.#runtime.pinnedTurnTiers.set(conv.id, turnPrivacyTier);
    this.ledger.updateChat(chatRef, { selectionReason: resolvedModel.selectionReason });
    let minEntryId: number | undefined;
    let submitted = false;
    let firstPassAccepted = false;
    try {
      await this.#prepareConversationRun(conv, {
        role: "principal",
        requiredTier: turnPrivacyTier,
        workerRef: chat.workerSessionRef ?? this.ledger.getWorkerSessionByConversationId(conv.id)?.workerRef ?? null,
        scopeRef: chatRef,
        writeRoot: chat.cwd,
        forbidManagedWrites: true,
        resolution: resolvedModel,
      });
      const before = await conv.entries({}, 1, undefined, context);
      const denial = await this.#validateRunModel(resolvedModel, turnPrivacyTier, chatRef, "principal",
        () => this.ledger.getChat(chatRef)?.privacyTier ?? turnPrivacyTier);
      const beforeSubmitInst = this.ledger.getInstruction(inst.instructionRef);
      if (!beforeSubmitInst || beforeSubmitInst.status !== "queued") {
        const reason = beforeSubmitInst?.reason ?? "cancelled";
        cancelUnusedTurn(reason);
        return { ok: false, turnRef, error: reason };
      }
      if (denial) throw new Error(denial);
      this.ledger.markDispatched(chatRef, turnRef, chatRef, { instructionRef: inst.instructionRef }, turnPrivacyTier);
      // Claim the instruction before awaiting the submit so a concurrent cancel cannot land after it was admitted.
      this.ledger.updateInstruction(inst.instructionRef, { status: "dispatched" });
      minEntryId = before.items[0] ? Number(before.items[0].id) : undefined;
      submitted = true;
      const sub = await conv.submit(
        { type: "input", content: inst.content, requestId: JSON.stringify([chatRef, turnRef]) },
        context,
      );
      this.ledger.updateTurn(turnRef, { submissionId: sub.id });
      this.ledger.updateInstruction(inst.instructionRef, { submissionId: sub.id });
      await this.emitEvents();

      let finalSettled: { readonly status: string; readonly reason?: string; readonly detail?: unknown } = await sub.wait(context);
      for (;;) {
        await this.#awaitPendingSubmits(conv.id);
        const tracked = this.#takeTrackedSubmissions(conv.id);
        if (tracked.length === 0) break;
        for (const item of tracked) {
          const itemSettled = await item.wait();
          this.#settleTrackedInstruction(item.instructionRef, itemSettled, item.mode);
          finalSettled = itemSettled;
        }
      }
      firstPassAccepted = finalSettled.status === "done";
      const { output } = await readConversationEntries(conv, before.items[0]?.id);
      const cmd = this.ledger.getCommand(chatRef, turnRef)!;
      if (cmd.status !== "uncertain") {
        if (finalSettled.status === "done") {
          this.ledger.completeCommand(chatRef, turnRef, chatRef, { status: "done", ...output });
        } else {
          this.ledger.failCommand(chatRef, turnRef, chatRef, {
            status: finalSettled.status,
            reason: finalSettled.reason,
          });
        }
      }
      if (finalSettled.status === "done") {
        this.ledger.updateTurn(turnRef, { status: "completed", completedAt: new Date().toISOString() });
        this.ledger.updateInstruction(inst.instructionRef, { status: "completed" });
        return { ok: true, turnRef, answerText: output.answerText };
      }
      // A model error carries its text (e.g. "Out of budget …") in `detail`.
      // Provider text may echo credentials or request data: it is redacted before it is stored or returned.
      const detail = finalSettled.reason === "model_error" && typeof finalSettled.detail === "string"
        ? this.secrets.redactText(finalSettled.detail) : "";
      const errMsg = detail || finalSettled.reason || finalSettled.status;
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
            privacyTier: turnPrivacyTier,
            details: { commandType: "chat.turn", intents, reason: this.secrets.redactText(msg) },
          });
        } else {
          this.ledger.failCommand(chatRef, turnRef, chatRef, { reason: msg });
        }
      } else if (cmd?.status === "recorded") {
        this.ledger.failCommand(chatRef, turnRef, chatRef, { reason: msg });
      }
      this.ledger.updateTurn(turnRef, { status: "failed", error: msg, completedAt: new Date().toISOString() });
      if (this.ledger.getInstruction(inst.instructionRef)?.status !== "cancelled") {
        this.ledger.updateInstruction(inst.instructionRef, { status: "failed", reason: msg });
      }
      return { ok: false, turnRef, error: msg };
    } finally {
      if (submitted) {
        await this.#recordPrincipalOutcome({
          sampleKey: `chat-turn:${turnRef}`,
          scopeRef: chatRef,
          workerRef: chat.workerSessionRef ?? this.ledger.getWorkerSessionByConversationId(conv.id)?.workerRef ?? null,
          conversationId: conv.id,
          minEntryId,
          modelProvider: resolvedModel.modelRef.provider,
          modelId: resolvedModel.modelRef.modelId,
          privacyTier: turnPrivacyTier,
          firstPassAccepted,
        });
      }
      this.#runtime.active.delete(conv.id);
      this.#runtime.pinnedTurnTiers.delete(conv.id);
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
    let consumedPreAllocatedTurn = false;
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
          // A reached spend cap holds the chat's queued messages until the owner raises it, waits or stops.
          if (this.ledger.getBudgetPausedScope(chatRef)) break;
          const next = this.ledger.listQueuedInstructions(chatRef).find((i) => i.mode === "queue");
          if (!next) break;
          const useTurnRef = firstPass && next.instructionRef === targetInstRef ? preAllocatedTurnRef : undefined;
          if (useTurnRef) consumedPreAllocatedTurn = true;
          firstPass = false;
          const res = await this.runSinglePrincipalInstruction(chatRef, next, useTurnRef);
          if (next.instructionRef === targetInstRef) {
            targetResult = res;
          }
        }
      } finally {
        if (preAllocatedTurnRef && !consumedPreAllocatedTurn) {
          const existingTurn = this.ledger.getTurn(preAllocatedTurnRef);
          if (existingTurn && existingTurn.status === "running") {
            const inst = targetInstRef ? this.ledger.getInstruction(targetInstRef) : undefined;
            this.ledger.updateTurn(preAllocatedTurnRef, {
              status: "cancelled",
              error: inst?.reason ?? "cancelled",
              completedAt: new Date().toISOString(),
            });
          }
          if (this.ledger.getChat(chatRef)?.activeTurnRef === preAllocatedTurnRef) {
            this.ledger.updateChat(chatRef, { activeTurnRef: null });
          }
          await this.emitEvents();
        }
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
      const activeTurnPinnedLower = pinnedLower(this.#runtime.pinnedTurnTiers.get(conv.id), currentChat.privacyTier);
      if (activeTurnPinnedLower || !activeTurnRef || (input.targetTurnRef && input.targetTurnRef !== activeTurnRef)) {
        const missed = this.ledger.createInstruction({
          scopeRef: chatRef,
          targetTurnRef,
          mode: "steer",
          content,
          clientRequestId: input.clientRequestId ?? null,
          status: "missed",
          reason: activeTurnPinnedLower ? PINNED_TURN_LOWER_TIER : activeTurnRef ? "target_turn_already_completed" : "no_active_turn",
        });
        await this.emitEvents();
        return {
          ok: false,
          chat: currentChat,
          turnRef: activeTurnRef,
          missed: true,
          instruction: missed,
          error: activeTurnPinnedLower ? pinnedSteerError("chat") : "Steer target turn already finished or no turn is active; not applied to a later turn.",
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
        const sub = await this.#trackConvSubmit(conv.id, async () => {
          if (pinnedLower(this.#runtime.pinnedTurnTiers.get(conv.id), this.ledger.getChat(chatRef)?.privacyTier ?? currentChat.privacyTier)) {
            throw new Error(PINNED_TURN_LOWER_TIER);
          }
          const latestActiveTurnRef = this.ledger.getChat(chatRef)?.activeTurnRef;
          if (!latestActiveTurnRef || latestActiveTurnRef !== activeTurnRef) {
            throw new Error("target_turn_already_completed");
          }
          const latestInst = this.ledger.getInstruction(inst.instructionRef);
          if (!latestInst || latestInst.status !== "queued") {
            throw new Error(latestInst?.reason ?? "instruction_not_queued");
          }
          // Claim it synchronously after the recheck so a concurrent cancel cannot race the admitted submission.
          this.ledger.updateInstruction(inst.instructionRef, { status: "dispatched" });
          let submitted: Awaited<ReturnType<typeof conv.submit>>;
          try {
            submitted = await conv.submit(
              { type: "input", content, whenBusy: "steer", whenIdle: "reject" },
              context,
            );
          } catch (error) {
            this.ledger.updateInstruction(inst.instructionRef, { status: "missed", reason: `steer_rejected:${errorText(error)}` });
            throw error;
          }
          this.ledger.updateInstruction(inst.instructionRef, { submissionId: submitted.id });
          this.#pushTrackedSubmission(conv.id, {
            instructionRef: inst.instructionRef,
            mode: "steer",
            submissionId: submitted.id,
            targetTurnRef: activeTurnRef,
            wait: () => submitted.wait(context),
          });
          return submitted;
        });
        const dispatched = this.ledger.getInstruction(inst.instructionRef)!;
        await this.emitEvents();
        if (input.wait) {
          const settled = await sub.wait(context);
          const finalInst =
            this.#settleTrackedInstruction(inst.instructionRef, settled, "steer") ??
            this.ledger.getInstruction(inst.instructionRef)!;
          await this.emitEvents();
          return {
            ok: settled.status === "done",
            chat: this.ledger.getChat(chatRef)!,
            turnRef: activeTurnRef,
            missed: finalInst.status === "missed",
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
        const currentInst = this.ledger.getInstruction(inst.instructionRef);
        const missed =
          currentInst && currentInst.status === "queued"
            ? this.ledger.updateInstruction(inst.instructionRef, {
                status: "missed",
                reason: msg === PINNED_TURN_LOWER_TIER ? msg : `steer_rejected:${msg}`,
              })
            : (currentInst ?? inst);
        await this.emitEvents();
        return {
          ok: false,
          chat: this.ledger.getChat(chatRef)!,
          turnRef: activeTurnRef,
          missed: missed.status === "missed",
          instruction: missed,
          error: msg === PINNED_TURN_LOWER_TIER ? pinnedSteerError("chat") : msg,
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

  private async postPassiveTaskReport(task: TaskRecord, message: string, { emitEvents = true } = {}) {
    if (task.originKind !== "chat" || !task.originChatRef) return;
    const chat = this.ledger.getChat(task.originChatRef);
    if (!chat) return;
    const conv = await this.getConversationForScope(chat.chatRef);
    if (!conv) return;

    // A task raised above its origin chat reports only a link and an offer to raise the chat: no title, summary, error
    // or report text of the higher tier enters the lower-tier transcript or its events.
    const chatTier = this.#runtime.pinnedTurnTiers.get(chat.conversationId) ?? chat.privacyTier;
    const taskTier = this.ledger.getTask(task.taskRef)?.privacyTier ?? "private";
    const report: Record<string, JsonValue> = canAccessTier(chatTier, taskTier)
      ? {
          taskRef: task.taskRef,
          projectRef: task.projectRef,
          status: task.status,
          title: task.title,
          summary: task.summary ?? null,
          error: task.error ?? null,
          message,
        }
      : {
          taskRef: task.taskRef,
          projectRef: task.projectRef,
          status: task.status,
          tierWithheld: true,
          taskPrivacyTier: taskTier,
          chatPrivacyTier: chatTier,
          offerRaiseTier: true,
          title: "[Private task]",
          summary: null,
          error: null,
          message:
            `Task ${task.taskRef} updated (${task.status}). Details are withheld because the task is ${taskTier} ` +
            `and this chat is ${chatTier}. Open the task directly or raise this chat's privacy tier to ${taskTier}.`,
        };
    const sub = await conv.submit({ type: "write", entry: { kind: "neul.task_report", data: report } }, context);
    await sub.wait(context);
    const { title: _title, summary: _summary, error: _error, ...eventData } = report;
    this.ledger.appendEvent({ type: "chat.task_report", ref: chat.chatRef, data: eventData });
    if (emitEvents) await this.emitEvents();
  }

  async createTask(input: CreateTaskApiInput): Promise<CreateTaskResult> {
    const project = this.ledger.getProject(input.projectRef);
    if (!project) throw new Error(`Unknown project ${input.projectRef}`);
    const originKind = input.originKind ?? "board";
    const originChatRef = originKind === "chat" ? (input.originChatRef ?? null) : null;
    let originChat: ChatRecord | undefined;
    if (originKind === "chat") {
      if (!originChatRef) throw new Error("chat-origin task requires originChatRef.");
      originChat = this.ledger.getChat(originChatRef);
      if (!originChat) throw new Error(`Unknown origin chat ${originChatRef}`);
    }
    for (const [field, tier] of [["effectiveTier", input.effectiveTier], ["contentTier", input.contentTier]]) {
      if (tier !== undefined && !isPrivacyTier(tier)) throw new Error(`Invalid ${field}`);
    }
    if (input.referencedRefs !== undefined &&
        (!Array.isArray(input.referencedRefs) || input.referencedRefs.some((ref) => !isCanonicalRef(ref)))) {
      throw new Error("Expected canonical refs in referencedRefs");
    }
    const { effectiveTier, contentTier, referencedRefs } = input;
    const resolveTier = () => this.#resolveDraftTier(this.ledger.getProject(project.projectRef) ?? project, {
      effectiveTier,
      contentTier,
      referencedRefs,
      chatRef: originChatRef ?? undefined,
    }).effectiveTier;
    let taskPrivacyTier = resolveTier();
    let roleOverrides: RoleOverridesMap = {};
    if (input.roleOverrides !== undefined) {
      for (;;) {
        const validated = await this.#validateRoleOverrides(input.roleOverrides, taskPrivacyTier, {});
        roleOverrides = validated.roleOverrides;
        const currentTier = resolveTier();
        // Nothing awaits between here and `ledger.createTask`, so a verdict confirmed here still holds at commit.
        if (currentTier === taskPrivacyTier && this.models.configRevision === validated.configRevision) break;
        taskPrivacyTier = currentTier;
      }
    }
    if (originChat) originChat = this.ledger.getChat(originChat.chatRef)!;
    const rawDuplicateMatches = this.ledger.findSimilarTasks(project.projectRef, input.title, input.prompt);
    const filterDuplicates = (callerTier: PrivacyTier | undefined) =>
      callerTier ? rawDuplicateMatches.filter((match) => canAccessTier(callerTier, match.privacyTier)) : rawDuplicateMatches;

    let callerTierForMatches: PrivacyTier | undefined;
    if (originChat) {
      const effectiveChatTier = this.#runtime.pinnedTurnTiers.get(originChat.conversationId) ?? originChat.privacyTier;
      if (!canAccessTier(effectiveChatTier, taskPrivacyTier)) {
        if (!input.confirmTierEscalation) {
          return {
            kind: "confirmation_required",
            reason: "tier_escalation",
            chatRef: originChat.chatRef,
            currentTier: effectiveChatTier,
            targetTier: taskPrivacyTier,
            projectRef: project.projectRef,
            draft: {
              projectRef: project.projectRef,
              title: input.title.trim(),
              prompt: input.prompt.trim(),
            },
            duplicateMatches: filterDuplicates(effectiveChatTier),
          };
        }
        if (!canAccessTier(originChat.privacyTier, taskPrivacyTier)) {
          originChat = this.ledger.raiseChatPrivacyTier(originChat.chatRef, taskPrivacyTier);
        }
        callerTierForMatches = higherTier(originChat.privacyTier, taskPrivacyTier);
      } else {
        callerTierForMatches = effectiveChatTier;
      }
    }

    const duplicateMatches = filterDuplicates(callerTierForMatches);
    const taskRef = mintRef("task");
    const task = this.ledger.createTask({
      taskRef,
      projectRef: project.projectRef,
      originKind,
      originChatRef,
      title: input.title.trim(),
      prompt: input.prompt.trim(),
      status: "queued",
      privacyTier: taskPrivacyTier,
      gitIsolated: taskPrivacyTier === "private" && project.privacyTier === "public",
      deliveryMode: project.deliveryMode,
      roleOverrides,
      ...(input.originRuleRef ? { originRuleRef: input.originRuleRef } : {}),
    });
    this.ledger.appendTaskActivity(taskRef, "created", `Created task for ${project.projectRef}`, {
      ...(input.originRuleRef ? { originRuleRef: input.originRuleRef } : {}),
      originKind,
      originChatRef,
      duplicateCount: duplicateMatches.length,
    });
    // Claim startup before yielding to creation event subscribers.
    const startPromise = input.autoStart !== false ? this.startTask(taskRef) : undefined;
    await this.emitEvents();

    if (startPromise && input.wait) {
      const finalTask = await startPromise;
      return { kind: "created", task: finalTask, duplicateMatches };
    }

    return { kind: "created", task: this.ledger.getTask(taskRef)!, duplicateMatches };
  }

  /** Starts a task created with `autoStart: false`; only a queued task that is not already starting may start. */
  startQueuedTask(taskRef: string, options: { wait?: boolean } = {}): Promise<TaskRecord> {
    const task = this.#requireTask(taskRef);
    if (task.status !== "queued" || this.#taskRunners.has(taskRef)) {
      throw new TaskTransitionError(taskRef, this.#taskRunners.has(taskRef) ? "running" : task.status, "running");
    }
    const run = this.startTask(taskRef);
    if (options.wait) return run;
    void run.catch(() => {});
    return Promise.resolve(this.#requireTask(taskRef));
  }

  /**
   * Validates a `{ [role]: { model?, reasoningEffort? } | null }` patch over `base`. A named model must qualify for
   * `privacyTier` (momentary unavailability aside); an under-tier or unclassified one is refused with alternatives.
   *
   * Each check yields, so a model accepted early can be downgraded, disabled or lose its credential while a later one
   * is checked. The verdict therefore only stands once one whole pass over every named model ran without any model
   * configuration change; the returned `configRevision` lets the caller confirm nothing changed before it commits.
   */
  async #validateRoleOverrides(
    patch: unknown, privacyTier: PrivacyTier, base: RoleOverridesMap,
  ): Promise<{ roleOverrides: RoleOverridesMap; configRevision: number }> {
    const { next, named } = this.#parseRoleOverrides(patch, base);
    for (let pass = 0; pass < ROLE_OVERRIDE_VALIDATION_PASSES; pass++) {
      const configRevision = this.models.configRevision;
      for (const [role, modelRef] of named) {
        const resolution = await this.models.resolveModelForRole(role, privacyTier, {
          model: modelRef,
          source: `${role} task override`,
        });
        if (!resolution.ok && !AVAILABILITY_DENIALS.has(resolution.code)) throw new ModelSelectionError(resolution);
      }
      if (this.models.configRevision === configRevision) return { roleOverrides: next, configRevision };
    }
    throw new SettingsError(
      409, "config_changed", "Model settings kept changing while the role overrides were checked; try again.",
    );
  }

  #parseRoleOverrides(
    patch: unknown, base: RoleOverridesMap,
  ): { next: RoleOverridesMap; named: [WorkerRole, RoleModelRef][] } {
    if (!isRecord(patch)) throw new SettingsError(400, "bad_request", "Expected an object of role overrides");
    const next: RoleOverridesMap = { ...base };
    const named: [WorkerRole, RoleModelRef][] = [];
    for (const [role, entry] of Object.entries(patch)) {
      if (!isWorkerRole(role)) throw new SettingsError(400, "bad_request", `Unknown worker role: ${role}`);
      if (entry === null) {
        delete next[role];
        continue;
      }
      if (!isRecord(entry)) throw new SettingsError(400, "bad_request", `Expected an object or null for roles.${role}`);
      for (const key of Object.keys(entry)) {
        if (key !== "model" && key !== "reasoningEffort") throw new SettingsError(400, "bad_request", `Unknown field roles.${role}.${key}`);
      }
      const { model, reasoningEffort: rawEffort } = entry;
      if (rawEffort !== undefined && !isReasoningEffort(rawEffort)) {
        throw new SettingsError(400, "bad_request", `Invalid reasoning effort for roles.${role}`);
      }
      const reasoningEffort = rawEffort as ReasoningEffort | undefined;
      let modelRef: RoleModelRef | null | undefined;
      if (model === undefined || model === null) modelRef = model;
      else if (isModelRefValue(model)) modelRef = { provider: model.provider, modelId: model.modelId };
      else throw new SettingsError(400, "bad_request", `Expected { provider, modelId } or null for roles.${role}.model`);
      if (modelRef) named.push([role, modelRef]);
      next[role] = {
        ...next[role],
        ...(modelRef !== undefined ? { model: modelRef } : {}),
        ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
      };
    }
    return { next, named };
  }

  /** Changes a queued task's pre-start role settings; refused with 409 once the task has started. */
  async updateTaskRoleOverrides(taskRef: string, patch: unknown): Promise<TaskRecord> {
    const assertQueued = () => {
      const task = this.#requireTask(taskRef);
      if (this.#taskRunners.has(taskRef)) throw new TaskRoleOverrideConflictError(taskRef, "starting");
      if (task.status !== "queued") throw new TaskRoleOverrideConflictError(taskRef, task.status);
      return task;
    };
    let task = assertQueued();
    let roleOverrides: RoleOverridesMap;
    for (;;) {
      const validated = await this.#validateRoleOverrides(patch, task.privacyTier, task.roleOverrides ?? {});
      roleOverrides = validated.roleOverrides;
      const current = assertQueued();
      // Committed synchronously below, so the task and model configuration the verdict was made against still hold.
      if (current.privacyTier === task.privacyTier &&
          JSON.stringify(current.roleOverrides) === JSON.stringify(task.roleOverrides) &&
          this.models.configRevision === validated.configRevision) break;
      task = current;
    }
    const updated = this.ledger.updateTask(taskRef, { roleOverrides });
    this.ledger.appendEvent({ type: "task.roles.updated", ref: taskRef, data: { roleOverrides: updated.roleOverrides } });
    this.ledger.appendTaskActivity(taskRef, "roles_updated", "Updated role settings for this task.", {
      roleOverrides: updated.roleOverrides,
    });
    await this.emitEvents();
    return updated;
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

  async #executeTaskLead(
    taskRef: string,
    resumeMessage?: string,
    resumedInstructionRefs: readonly string[] = [],
    resumeSetupSignal?: AbortSignal,
  ): Promise<TaskRecord> {
    let task = this.#requireTask(taskRef);
    let submitted = false;
    /** Returns instructions this resume claimed but never delivered to the lead to the queue. */
    const requeueResumed = () => {
      for (const ref of resumedInstructionRefs) {
        if (this.ledger.getInstruction(ref)?.status === "dispatched") {
          this.ledger.updateInstruction(ref, { status: "queued" });
        }
      }
    };
    if (task.status === "cancelled" || task.status === "completed" ||
        (task.status === "paused" && resumeMessage === undefined)) {
      requeueResumed();
      return task;
    }

    try {
      let worktreePath = task.worktreePath;
      let branch = task.branch;
      let baseCommit = task.baseCommit;
      const allocate = !worktreePath || !branch || !baseCommit;
      if (allocate) {
        await this.enqueueScope(`delivery:${task.projectRef}`, async () => {
          const project = await this.projects.fetchBeforeTask(task.projectRef);
          this.#invalidateMovedBase(project.projectRef, project.headCommit);
        });
        const alloc = await this.projects.allocateTaskWorktree(task.projectRef, taskRef);
        worktreePath = alloc.worktreePath;
        branch = alloc.branch;
        baseCommit = alloc.baseCommit;
        this.ledger.updateTask(taskRef, { worktreePath, branch, baseCommit, headCommit: baseCommit });
        // A raise that landed during allocation saw no Git state, yet the worktree may sit in the shared repository.
        const raised = this.#requireTask(taskRef);
        const project = this.ledger.getProject(raised.projectRef);
        if (raised.privacyTier === "private" && project?.privacyTier === "public" &&
            worktreeOwnerRepo(worktreePath, [project.repoPath]) === project.repoPath) {
          this.ledger.markTaskGitIsolationPending(taskRef);
        }
      }
      if (!allocate || this.#requireTask(taskRef).gitIsolationPending) {
        // A raise whose isolation crashed or failed must not let a private lead commit into the shared repository: the
        // task stays paused with its instructions queued until a later resume finishes the isolation.
        const isolationError = await this.#finishGitIsolation(taskRef);
        if (isolationError) {
          requeueResumed();
          const paused = this.ledger.updateTask(taskRef, { status: "paused", error: isolationError });
          this.ledger.appendTaskActivity(taskRef, "paused", isolationError);
          await this.emitEvents();
          return paused;
        }
      }

      const wasPaused = task.status === "paused";
      task = this.#requireTask(taskRef);
      let resolvedModel: RoleModelResolutionResult;
      for (;;) {
        if (resumeSetupSignal?.aborted || task.status === "cancelled" || task.status === "completed" ||
            (task.status === "paused" && !wasPaused)) {
          requeueResumed();
          return task;
        }
        resolvedModel = await this.models.resolveModelForRole("lead", task.privacyTier, this.#roleSelection("lead", task, taskRef));
        const current = this.#requireTask(taskRef);
        if (!resumeSetupSignal?.aborted && current.privacyTier === task.privacyTier && current.status === task.status) break;
        task = current;
      }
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
        // Nothing reached the lead: the owner's saved answers and queued instructions wait for the next resume.
        requeueResumed();
        if (wasPaused) {
          const paused = this.ledger.updateTask(taskRef, { status: "paused", error: resolvedModel.message });
          this.ledger.appendTaskActivity(taskRef, "paused", resolvedModel.message);
          await this.emitEvents();
          return paused;
        }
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
              tools: this.#runtime.toolsForRole("lead"),
            },
          },
          context,
        );
      }

      const beforeStart = this.#requireTask(taskRef);
      if (resumeSetupSignal?.aborted || beforeStart.status === "cancelled" || beforeStart.status === "completed" ||
          (beforeStart.status === "paused" && task.status !== "paused")) {
        requeueResumed();
        return beforeStart;
      }
      const workerRef = task.conversationId ? task.workerSessionRef : this.ledger.getOrCreateWorkerSession({
        scope: taskRef,
        role: "lead",
        privacyTier: beforeStart.privacyTier,
        conversationId: conv.id,
      }).workerRef;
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
        payload: { prompt, privacyTier: task.privacyTier },
        expectedVersion: null,
        ref: taskRef,
      });
      await this.emitEvents();

      this.#runtime.active.set(conv.id, { scope: taskRef, id: turnRef, ref: taskRef, privacyTier: task.privacyTier });
      this.#runtime.pinnedTurnTiers.set(conv.id, task.privacyTier);
      const leadRun = {
        role: "lead",
        workerRef: workerRef ?? null,
        scopeRef: taskRef,
        projectRef: task.projectRef,
        writeRoot: worktreePath ?? undefined,
        forbidManagedWrites: false,
        extraContext: `Task ref: ${taskRef}\nProject: ${task.projectRef}\nTitle: ${task.title}`,
      } as const;
      const liveTier = () => this.#requireTask(taskRef).privacyTier;
      const pauseLead = async (message: string) => {
        const latest = this.#requireTask(taskRef);
        if (latest.status !== "running") return latest;
        this.ledger.updateTask(taskRef, { status: "paused", error: message });
        this.ledger.appendTaskActivity(taskRef, "paused", message);
        await this.emitEvents();
        return this.#requireTask(taskRef);
      };

      try {
        let leadResolution = resolvedModel;
        await this.#prepareConversationRun(conv, { ...leadRun, requiredTier: task.privacyTier, resolution: leadResolution });
        const before = await conv.entries({}, 1, undefined, context);
        const denial = await this.#validateRunModel(leadResolution, task.privacyTier, taskRef, "lead", liveTier);
        const beforeSubmit = this.#requireTask(taskRef);
        if (denial || beforeSubmit.status !== "running") {
          this.ledger.failCommand(taskRef, turnRef, taskRef, { reason: denial ?? beforeSubmit.status });
          requeueResumed();
          return denial ? await pauseLead(denial) : beforeSubmit;
        }
        this.ledger.markDispatched(taskRef, turnRef, taskRef, { taskRef }, task.privacyTier);
        submitted = true;
        const sub = await conv.submit(
          { type: "input", content: prompt, requestId: JSON.stringify([taskRef, turnRef]) },
          context,
        );
        await this.emitEvents();
        let settled: { readonly status: string; readonly reason?: string } = await sub.wait(context);
        for (const instRef of resumedInstructionRefs) {
          this.#settleTrackedInstruction(instRef, settled, "queue");
        }
        const initialCmd = this.ledger.getCommand(taskRef, turnRef);
        const initialEntries = await readConversationEntries(conv, before.items[0]?.id);
        if (initialCmd && initialCmd.status !== "uncertain") {
          if (settled.status === "done") {
            this.ledger.completeCommand(taskRef, turnRef, taskRef, { status: "done", ...initialEntries.output });
          } else {
            this.ledger.failCommand(taskRef, turnRef, taskRef, { status: settled.status, reason: settled.reason });
          }
        }

        // Drain any steers (including final-boundary steers) and follow-up instructions admitted while this run was active.
        let latestSettled = settled;
        let output: Awaited<ReturnType<typeof readConversationEntries>>["output"];
        for (;;) {
          for (;;) {
            await this.#awaitPendingSubmits(conv.id);
            const tracked = this.#takeTrackedSubmissions(conv.id);
            if (tracked.length > 0) {
              for (const item of tracked) {
                let itemTurnRef: string | undefined;
                if (item.mode === "queue") {
                  itemTurnRef = `turn:${crypto.randomUUID()}`;
                  const itemTier = this.#runtime.pinnedTurnTiers.get(conv.id) ?? task.privacyTier;
                  this.ledger.recordCommand({
                    id: itemTurnRef,
                    scope: taskRef,
                    type: "task.turn",
                    payload: { instructionRef: item.instructionRef, privacyTier: itemTier },
                    expectedVersion: null,
                    ref: taskRef,
                  });
                  this.ledger.markDispatched(taskRef, itemTurnRef, taskRef, { taskRef, instructionRef: item.instructionRef }, itemTier);
                  this.#runtime.active.set(conv.id, {
                    scope: taskRef,
                    id: itemTurnRef,
                    ref: taskRef,
                    privacyTier: itemTier,
                  });
                  await this.emitEvents();
                }
                const itemSettled = await item.wait();
                this.#settleTrackedInstruction(item.instructionRef, itemSettled, item.mode);
                latestSettled = itemSettled;
                if (itemTurnRef) {
                  const fCmd = this.ledger.getCommand(taskRef, itemTurnRef);
                  if (fCmd && fCmd.status !== "uncertain") {
                    if (itemSettled.status === "done") {
                      this.ledger.completeCommand(taskRef, itemTurnRef, taskRef, { status: "done" });
                    } else {
                      this.ledger.failCommand(taskRef, itemTurnRef, taskRef, {
                        status: itemSettled.status,
                        reason: itemSettled.reason,
                      });
                    }
                  }
                }
              }
              continue;
            }

            const taskState = this.ledger.getTask(taskRef);
            if (!taskState || taskState.status !== "running" || latestSettled.status !== "done") break;
            const queuedNext = this.ledger.listQueuedInstructions(taskRef).find((i) => i.mode === "queue");
            if (!queuedNext) break;

            // A raise during the turn may still be moving the task's Git state: the follow-up waits, queued, until it is done.
            if (taskState.gitIsolationPending) {
              const isolationError = await this.#finishGitIsolation(taskRef);
              if (isolationError) return await pauseLead(isolationError);
              continue;
            }
            if (this.#runtime.pinnedTurnTiers.get(conv.id) !== taskState.privacyTier) {
              const reResolved = await this.models.resolveModelForRole(
                "lead", taskState.privacyTier, this.#roleSelection("lead", taskState, taskRef),
              );
              if (this.#requireTask(taskRef).status !== "running") break;
              if (!reResolved.ok) {
                this.#recordModelDenial(taskRef, "lead", taskState.privacyTier, reResolved);
                return await pauseLead(reResolved.message);
              }
              leadResolution = reResolved;
              const active = this.#runtime.active.get(conv.id);
              if (active) this.#runtime.active.set(conv.id, { ...active, privacyTier: taskState.privacyTier });
              this.#runtime.pinnedTurnTiers.set(conv.id, taskState.privacyTier);
              await this.#prepareConversationRun(conv, {
                ...leadRun, requiredTier: taskState.privacyTier, resolution: leadResolution,
              });
            }
            const followDenial = await this.#validateRunModel(leadResolution, taskState.privacyTier, taskRef, "lead", liveTier);
            if (this.#requireTask(taskRef).status !== "running") break;
            if (liveTier() !== taskState.privacyTier) continue;
            if (followDenial) return await pauseLead(followDenial);

            // Recheck queued status immediately before submitting so a cancelled instruction is never dispatched.
            const freshQueued = this.ledger.getInstruction(queuedNext.instructionRef);
            if (!freshQueued || freshQueued.status !== "queued") continue;

            const followTurnRef = `turn:${crypto.randomUUID()}`;
            this.ledger.recordCommand({
              id: followTurnRef,
              scope: taskRef,
              type: "task.turn",
              payload: { instructionRef: freshQueued.instructionRef, prompt: freshQueued.content, privacyTier: taskState.privacyTier },
              expectedVersion: null,
              ref: taskRef,
            });
            this.#runtime.active.set(conv.id, {
              scope: taskRef,
              id: followTurnRef,
              ref: taskRef,
              privacyTier: taskState.privacyTier,
            });
            this.ledger.markDispatched(taskRef, followTurnRef, taskRef, { taskRef, instructionRef: freshQueued.instructionRef }, taskState.privacyTier);
            const stillQueued = this.ledger.getInstruction(freshQueued.instructionRef);
            if (!stillQueued || stillQueued.status !== "queued") {
              this.ledger.failCommand(taskRef, followTurnRef, taskRef, { status: "cancelled", reason: stillQueued?.reason ?? "cancelled" });
              continue;
            }
            // Claim it synchronously after the recheck so a concurrent cancel cannot race the admitted submission.
            this.ledger.updateInstruction(stillQueued.instructionRef, { status: "dispatched" });
            let followSub: Awaited<ReturnType<typeof conv.submit>>;
            try {
              followSub = await conv.submit(
                { type: "input", content: stillQueued.content, requestId: JSON.stringify([taskRef, followTurnRef]) },
                context,
              );
            } catch (error) {
              const reason = this.secrets.redactText(errorText(error));
              this.ledger.updateInstruction(stillQueued.instructionRef, { status: "failed", reason });
              this.ledger.failCommand(taskRef, followTurnRef, taskRef, { status: "failed", reason });
              throw error;
            }
            this.ledger.updateInstruction(stillQueued.instructionRef, { submissionId: followSub.id });
            await this.emitEvents();
            const followSettled = await followSub.wait(context);
            this.#settleTrackedInstruction(stillQueued.instructionRef, followSettled, "queue");
            latestSettled = followSettled;
            const fCmd = this.ledger.getCommand(taskRef, followTurnRef);
            if (fCmd && fCmd.status !== "uncertain") {
              if (followSettled.status === "done") {
                this.ledger.completeCommand(taskRef, followTurnRef, taskRef, { status: "done" });
              } else {
                this.ledger.failCommand(taskRef, followTurnRef, taskRef, {
                  status: followSettled.status,
                  reason: followSettled.reason,
                });
              }
            }
          }

          ({ output } = await readConversationEntries(conv, before.items[0]?.id));
          // Final boundary: a steer or follow-up admitted while the entries were read is drained before the turn is
          // released below (synchronously after this check), so it is never left queued behind a finished lead.
          if (
            latestSettled.status === "done" &&
            this.ledger.getTask(taskRef)?.status === "running" &&
            ((this.#activeConvSubmissions.get(conv.id)?.length ?? 0) > 0 ||
              (this.#pendingSubmits.get(conv.id)?.size ?? 0) > 0 ||
              this.ledger.listQueuedInstructions(taskRef).some((i) => i.mode === "queue"))
          ) {
            continue;
          }
          break;
        }
        const latest = this.ledger.getTask(taskRef)!;
        if (latest.status === "paused" || latest.status === "cancelled" || latest.status === "completed") {
          return latest;
        }
        if (latestSettled.status !== "done") {
          const errMsg = latestSettled.reason || latestSettled.status;
          const failed = this.ledger.updateTask(taskRef, {
            status: "failed",
            error: errMsg,
            completedAt: new Date().toISOString(),
          });
          await this.#recordLeadTerminalOutcome(failed, false);
          this.ledger.appendTaskActivity(taskRef, "failed", errMsg);
          await this.postPassiveTaskReport(failed, `Task "${task.title}" failed: ${errMsg}`);
          await this.emitEvents();
          return failed;
        }

        this.#runtime.active.delete(conv.id);
        this.#runtime.pinnedTurnTiers.delete(conv.id);
        await this.#stopTaskWorkers(taskRef, "lead_finished", { includeJobs: false });
        const afterWorkers = this.#requireTask(taskRef);
        if (afterWorkers.status === "paused" || TERMINAL_TASK_STATUSES.has(afterWorkers.status)) return afterWorkers;
        return await this.completeTask(taskRef, {
          summary: output.answerText || "Task completed.",
        });
      } finally {
        this.#runtime.active.delete(conv.id);
        this.#runtime.pinnedTurnTiers.delete(conv.id);
      }
    } catch (error) {
      // Shutdown paused this task while its turn was parked on an owner question: nothing failed, and the answer resumes
      // it after the restart. Any other error, even during shutdown, is handled as usual.
      if (this.#pausedForShutdown.has(taskRef)) return task;
      if (!submitted) requeueResumed();
      const msg = error instanceof Error ? error.message : String(error);
      const latest = this.ledger.getTask(taskRef);
      if (!latest || latest.status === "paused" || latest.status === "cancelled" || latest.status === "completed") {
        return latest ?? task;
      }
      // A raise left isolation pending behind a still-running writer: the owner resumes or completes once it exits.
      if (error instanceof GitIsolationDeferredError) {
        const reason = "Paused pending Git isolation while active task or shared-repository writers finish.";
        const paused = this.ledger.updateTask(taskRef, { status: "paused", error: reason });
        this.ledger.appendTaskActivity(taskRef, "paused", reason);
        await this.emitEvents();
        return paused;
      }
      const failed = this.ledger.updateTask(taskRef, {
        status: "failed",
        error: msg,
        completedAt: new Date().toISOString(),
      });
      await this.#recordLeadTerminalOutcome(failed, false);
      this.ledger.appendTaskActivity(taskRef, "failed", msg);
      await this.postPassiveTaskReport(failed, `Task "${task.title}" failed: ${msg}`);
      await this.emitEvents();
      return failed;
    } finally {
      if (!this.#pausedForShutdown.has(taskRef)) {
        await this.#stopTaskWorkers(taskRef, "lead_finished", { includeJobs: false });
        if (this.#settleOrphanedTaskInstructions(taskRef)) await this.emitEvents();
      }
    }
  }

  /**
   * A finished task never runs its lead again: settle instructions still queued for it (a follow-up admitted at the
   * final boundary after the lead released its turn) so none stays pending forever. Returns whether any changed.
   */
  #settleOrphanedTaskInstructions(taskRef: string): boolean {
    const task = this.ledger.getTask(taskRef);
    if (!task || !TERMINAL_TASK_STATUSES.has(task.status)) return false;
    let changed = false;
    for (const inst of this.ledger.listQueuedInstructions(taskRef)) {
      if (this.ledger.getInstruction(inst.instructionRef)?.status !== "queued") continue;
      this.ledger.updateInstruction(inst.instructionRef, { status: "missed", reason: `task_already_${task.status}` });
      changed = true;
    }
    return changed;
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

  async getTaskDiff(taskRef: string, options?: { includePatch?: boolean; maxPatchBytes?: number }): Promise<TaskDiff> {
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
    await this.#isolatePrivateTask(taskRef);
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
    input: { mode?: InstructionMode; message: string; targetTurnRef?: string; originChatRef?: string },
  ): Promise<{ ok: boolean; instruction: InstructionRecord | null; error?: string }> {
    const task = this.ledger.getTask(taskRef);
    if (input.originChatRef !== undefined) {
      const originChat = this.ledger.getChat(input.originChatRef);
      if (!originChat) {
        return { ok: false, instruction: null, error: "Task is unavailable to this conversation." };
      }
      const callerTier = this.#runtime.pinnedTurnTiers.get(originChat.conversationId) ?? originChat.privacyTier;
      if (!task || !canAccessTier(callerTier, task.privacyTier)) {
        return { ok: false, instruction: null, error: "Task is unavailable to this conversation." };
      }
      if (tierRank(callerTier) > tierRank(task.privacyTier)) {
        return { ok: false, instruction: null, error: "Private conversations cannot send instructions to public tasks." };
      }
    }
    if (!task) return { ok: false, instruction: null, error: `Unknown task ${taskRef}` };
    const mode: InstructionMode = input.mode ?? "queue";
    const message = input.message.trim();
    if (!message) return { ok: false, instruction: null, error: "Instruction message is required." };

    const activeTurnRef = task.conversationId !== null ? (this.#runtime.active.get(task.conversationId)?.id ?? null) : null;
    const pinnedTier = task.conversationId !== null ? this.#runtime.pinnedTurnTiers.get(task.conversationId) : undefined;
    const activeTurnPinnedLower = pinnedLower(pinnedTier, task.privacyTier);
    if (mode === "steer") {
      const targetTurnRef = input.targetTurnRef ?? activeTurnRef;
      if (activeTurnPinnedLower || task.status !== "running" || !activeTurnRef || (input.targetTurnRef && input.targetTurnRef !== activeTurnRef)) {
        const missed = this.ledger.createInstruction({
          scopeRef: taskRef,
          mode: "steer",
          content: message,
          targetTurnRef,
          status: "missed",
          reason: activeTurnPinnedLower ? PINNED_TURN_LOWER_TIER : !activeTurnRef ? "no_active_turn" : "target_turn_already_completed",
        });
        await this.emitEvents();
        return {
          ok: false,
          instruction: missed,
          error: activeTurnPinnedLower ? pinnedSteerError("lead") : "Steer target turn already finished or no turn is active; not applied to a later turn.",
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
        const updated = await this.#trackConvSubmit(conv.id, async () => {
          if (pinnedLower(this.#runtime.pinnedTurnTiers.get(conv.id), this.ledger.getTask(taskRef)?.privacyTier ?? task.privacyTier)) {
            throw new Error(PINNED_TURN_LOWER_TIER);
          }
          const latestActive = this.#runtime.active.get(conv.id)?.id ?? null;
          if (!latestActive || latestActive !== activeTurnRef) {
            throw new Error("target_turn_already_completed");
          }
          const latestInst = this.ledger.getInstruction(inst.instructionRef);
          if (!latestInst || latestInst.status !== "queued") {
            throw new Error(latestInst?.reason ?? "instruction_not_queued");
          }
          // Claim it synchronously after the recheck so a concurrent cancel cannot race the admitted submission.
          this.ledger.updateInstruction(inst.instructionRef, { status: "dispatched" });
          let sub: Awaited<ReturnType<typeof conv.submit>>;
          try {
            sub = await conv.submit({ type: "input", content: message, whenBusy: "steer", whenIdle: "reject" }, context);
          } catch (error) {
            this.ledger.updateInstruction(inst.instructionRef, { status: "missed", reason: `steer_rejected:${errorText(error)}` });
            throw error;
          }
          const dispatched = this.ledger.updateInstruction(inst.instructionRef, { submissionId: sub.id });
          this.#pushTrackedSubmission(conv.id, {
            instructionRef: inst.instructionRef,
            mode: "steer",
            submissionId: sub.id,
            targetTurnRef: activeTurnRef,
            wait: () => sub.wait(context),
          });
          return dispatched;
        });
        this.ledger.appendTaskActivity(taskRef, "instructed", `[steer] ${message}`);
        await this.emitEvents();
        return { ok: true, instruction: updated };
      } catch (error) {
        const err = error instanceof Error ? error.message : String(error);
        const latestInst = this.ledger.getInstruction(inst.instructionRef);
        const missed =
          latestInst && latestInst.status === "queued"
            ? this.ledger.updateInstruction(inst.instructionRef, {
                status: "missed",
                reason: err === PINNED_TURN_LOWER_TIER ? err : `steer_rejected:${err}`,
              })
            : (latestInst ?? inst);
        await this.emitEvents();
        return { ok: false, instruction: missed, error: err === PINNED_TURN_LOWER_TIER ? pinnedSteerError("lead") : err };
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

    if (task.conversationId !== null && task.status === "running" && !activeTurnPinnedLower) {
      const conv = await this.#runtime.harness.conversation(task.conversationId as never, context);
      if (conv) {
        try {
          const outcome = await this.#trackConvSubmit(conv.id, async () => {
            const latestInst = this.ledger.getInstruction(inst.instructionRef);
            if (!latestInst || latestInst.status !== "queued") {
              return { kind: "not_queued" as const, instruction: latestInst ?? inst };
            }
            const latestTask = this.ledger.getTask(taskRef);
            if (!latestTask || TERMINAL_TASK_STATUSES.has(latestTask.status)) {
              const reason = latestTask ? `task_already_${latestTask.status}` : "unknown_task";
              const missed = this.ledger.updateInstruction(inst.instructionRef, { status: "missed", reason });
              return { kind: "terminal" as const, instruction: missed, error: `Task ${taskRef} is already ${latestTask?.status ?? "missing"}.` };
            }
            if (latestTask.status !== "running" || latestTask.gitIsolationPending ||
                pinnedLower(this.#runtime.pinnedTurnTiers.get(conv.id), latestTask.privacyTier)) {
              return { kind: "stay_queued" as const, instruction: latestInst };
            }
            // Claim it synchronously after the recheck so a concurrent cancel cannot race the admitted submission; an
            // idle conversation rejects the followUp and the instruction goes back to the queue for the lead runner.
            this.ledger.updateInstruction(inst.instructionRef, { status: "dispatched" });
            let sub: Awaited<ReturnType<typeof conv.submit>>;
            try {
              sub = await conv.submit(
                {
                  type: "input",
                  content: message,
                  whenBusy: "followUp",
                  whenIdle: "reject",
                },
                context,
              );
            } catch (error) {
              this.ledger.updateInstruction(inst.instructionRef, { status: "queued" });
              throw error;
            }
            const dispatched = this.ledger.updateInstruction(inst.instructionRef, { submissionId: sub.id });
            this.#pushTrackedSubmission(conv.id, {
              instructionRef: inst.instructionRef,
              mode: "queue",
              submissionId: sub.id,
              targetTurnRef: null,
              wait: () => sub.wait(context),
            });
            return { kind: "dispatched" as const, instruction: dispatched };
          });
          if (outcome.kind === "dispatched") {
            this.ledger.appendTaskActivity(taskRef, "instructed", `[${mode}] ${message}`);
            await this.emitEvents();
            return { ok: true, instruction: outcome.instruction };
          }
          if (outcome.kind === "terminal") {
            await this.emitEvents();
            return { ok: false, instruction: outcome.instruction, error: outcome.error };
          }
          if (outcome.kind === "not_queued") {
            return {
              ok: outcome.instruction.status === "dispatched" || outcome.instruction.status === "completed",
              instruction: outcome.instruction,
              ...(outcome.instruction.status === "cancelled" ? { error: outcome.instruction.reason ?? "Instruction was cancelled." } : {}),
            };
          }
        } catch (error) {
          const latestTask = this.ledger.getTask(taskRef);
          const latestInst = this.ledger.getInstruction(inst.instructionRef);
          if (latestTask && (latestTask.status === "paused" || latestTask.status === "queued" || latestTask.status === "running")) {
            // Conversation was idle right at the boundary; keep queued so the runner or resumeTask picks it up cleanly.
            this.ledger.appendTaskActivity(taskRef, "instructed", `Queued follow-up: ${message}`);
            await this.emitEvents();
            return { ok: true, instruction: latestInst ?? inst };
          }
          const err = error instanceof Error ? error.message : String(error);
          const missed =
            latestInst && latestInst.status === "queued"
              ? this.ledger.updateInstruction(inst.instructionRef, { status: "missed", reason: err })
              : (latestInst ?? inst);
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
    const { projectRef } = this.#requireTask(taskRef);
    const paused = await this.enqueueScope(`delivery:${projectRef}`, async () => {
      const current = this.#requireTask(taskRef);
      if (TERMINAL_TASK_STATUSES.has(current.status)) throw new Error(`Cannot pause task in terminal state ${current.status}`);
      this.#taskResumeSetups.get(taskRef)?.abort();
      return this.ledger.updateTask(taskRef, { status: "paused" });
    });
    // The lead can be waiting on delegate while an impl waits for an already admitted lead write.
    await Promise.all([
      this.#stopTaskWorkers(taskRef, "task_paused", { includeJobs: false, includeShellJobs: true }),
      this.#abortTaskLead(paused),
    ]);
    // Wait for the lead runner to clear the turn pin before the owner answers a parked question.
    await this.waitForTaskIdle(taskRef);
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
    const resumedRefs: string[] = [];
    for (const q of queuedInsts) {
      if (this.ledger.getInstruction(q.instructionRef)?.status !== "queued") continue;
      this.ledger.updateInstruction(q.instructionRef, { status: "dispatched" });
      resumedRefs.push(q.instructionRef);
    }
    const message = options.message?.trim();
    const prompt = message && queuedText
      ? `${message}\n\nQueued follow-up instructions:\n${queuedText}`
      : message || queuedText || "Resume your work in the existing worktree.";
    const pendingSetup = this.#taskResumeSetups.get(taskRef);
    const setup = pendingSetup && !pendingSetup.signal.aborted ? pendingSetup : new AbortController();
    this.#taskResumeSetups.set(taskRef, setup);
    const p = this.enqueueScope(taskRef, () => this.#executeTaskLead(taskRef, prompt, resumedRefs, setup.signal));
    const tail = p.then(() => {}, () => {});
    this.#taskRunners.set(taskRef, tail);
    void tail.then(() => {
      if (this.#taskRunners.get(taskRef) === tail) {
        this.#taskRunners.delete(taskRef);
        this.#taskResumeSetups.delete(taskRef);
      }
    });
    if (options.wait) return p;
    void p.catch(() => {});
    return this.ledger.getTask(taskRef)!;
  }

  #requireTask(taskRef: string): TaskRecord {
    const task = this.ledger.getTask(taskRef);
    if (!task) throw new Error(`Unknown task ${taskRef}`);
    return task;
  }

  async #abortTaskLead(task: TaskRecord): Promise<void> {
    if (task.conversationId === null) return;
    const conv = await this.#runtime.harness.conversation(task.conversationId as never, context);
    await conv?.abort(context);
  }

  #hasActiveTaskWorkers(task: TaskRecord): boolean {
    return this.#isAnyImplRunningForTask(task.taskRef) ||
      (task.conversationId !== null && this.#runtime.active.has(task.conversationId));
  }

  async #currentBase(project: ProjectRecord, task: TaskRecord): Promise<string | null> {
    return (await this.projects.getBranchHead(project.projectRef, project.defaultBranch)) ?? task.baseCommit;
  }

  async #freezeCandidate(task: TaskRecord, options?: { readonly emitEvents?: boolean }): Promise<string | null> {
    if (!task.branch) return null;
    // Committing the worktree before a pending isolation finished would land the commit in the shared repository.
    await this.#isolatePrivateTask(task.taskRef, options);
    if (task.worktreePath && fs.existsSync(task.worktreePath)) {
      await this.projects.commitWorktreeChanges(
        { projectRef: task.projectRef, worktreePath: task.worktreePath }, `${task.taskRef}: candidate changes`,
      );
    }
    const candidate = await this.projects.getBranchHead(task.projectRef, task.branch);
    const latest = this.#requireTask(task.taskRef);
    if (candidate !== latest.headCommit || latest.worktreeDirty) {
      this.ledger.updateTask(task.taskRef, { headCommit: candidate, worktreeDirty: false });
    }
    return candidate;
  }

  listTaskChecks(taskRef: string): TaskCheckRecord[] {
    return this.ledger.listTaskChecks({ taskRef });
  }

  runTaskCheck(taskRef: string): Promise<TaskCheckRecord> {
    return this.enqueueScope(`candidate:${taskRef}`, async () => {
      const task = this.#requireTask(taskRef);
      const project = this.ledger.getProject(task.projectRef)!;
      if (!project.checkCommand) throw new CheckRequiredError("The project has no checkCommand configured.");
      if (this.#hasActiveTaskWorkers(task)) {
        throw new CheckRequiredError("Wait for the task's active workers to finish before checking its candidate.");
      }
      const candidateCommit = await this.#freezeCandidate(task);
      const baseCommit = await this.#currentBase(project, task);
      if (!candidateCommit || !baseCommit) throw new CheckRequiredError("The task has no candidate commit to check.");
      return this.#runCandidateCheck(task, project, candidateCommit, baseCommit);
    });
  }

  async #runCandidateCheck(
    task: TaskRecord, project: ProjectRecord, candidateCommit: string, baseCommit: string,
  ): Promise<TaskCheckRecord> {
    const command = project.checkCommand;
    if (!command) throw new CheckRequiredError("The project has no checkCommand configured.");
    const checkId = crypto.randomUUID();
    const jobRef = mintRef("job");
    const outputPath = path.join(this.statePaths.jobsDir, `${checkId}.check-output`);
    const startedAtMs = Date.now();
    const { ledger, artifacts } = this.#runtime;
    const lead = this.#leadWorker(task.taskRef);
    let modelProvider = lead?.modelProvider ?? null;
    let modelId = lead?.modelId ?? null;
    if ((!modelProvider || !modelId) && lead?.conversationId != null) {
      const conv = await this.#runtime.harness.conversation(lead.conversationId as never, context);
      const model = (await conv?.agent(context))?.model;
      modelProvider = model?.provider ?? modelProvider;
      modelId = model?.modelId ?? modelId;
    }
    // The task can rise while the candidate was frozen or the model looked up: the job starts at its live tier.
    ledger.createJob({
      jobRef, kind: "check", scopeRef: task.taskRef, privacyTier: this.#requireTask(task.taskRef).privacyTier,
      label: "Candidate check", command: this.secrets.redactText(command), outputPath,
      metadata: { checkId, startedAtMs, modelProvider, modelId },
    });
    ledger.createTaskCheck({ checkId, taskRef: task.taskRef, projectRef: project.projectRef, jobRef, command, candidateCommit, baseCommit });
    let worktreePath: string | undefined;
    let exitCode: number | null = null;
    let signal: NodeJS.Signals | null = null;
    // Whether the check command itself ran to an exit. Worktree preparation and spawn errors fail the check without
    // saying anything about the candidate, so they are not counted against the lead's model.
    let verdictReached = false;
    let groupLingering = false;
    let summary: string;
    let counted = false;
    let checkPgid: number | null = null;
    try {
      await this.emitEvents();
      await this.#isolatePrivateTask(task.taskRef);
      // From here until its worktree is removed, the check is a writer: a raise defers isolation instead of relinking.
      this.#activeTaskChecks.set(task.taskRef, (this.#activeTaskChecks.get(task.taskRef) ?? 0) + 1);
      counted = true;
      const prepared = await this.projects.prepareCheckWorktree({
        projectRef: project.projectRef, taskRef: task.taskRef, checkId, candidateCommit, baseCommit,
      });
      if (prepared.ok) worktreePath = prepared.worktreePath;
      if (ledger.getJob(jobRef)?.status === "cancelled" || this.#requireTask(task.taskRef).status === "cancelled") {
        summary = "Check cancelled.";
      } else if (!prepared.ok) {
        summary = `${prepared.summary} ${prepared.conflictingFiles.join(", ")}`.trim();
      } else {
        const fd = fs.openSync(outputPath, "wx", 0o600);
        try {
          const child = spawn(resolveBashExecutable().command, ["-lc", command], {
            cwd: prepared.worktreePath, detached: true, stdio: ["ignore", fd, fd],
          });
          const finished = new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
            child.once("error", reject);
            child.once("exit", (exitCode, signal) => resolve({ exitCode, signal }));
          });
          checkPgid = child.pid ?? null;
          ledger.updateJob(jobRef, {
            cwd: prepared.worktreePath, pid: child.pid ?? null, pgid: child.pid ?? null,
            procStartTicks: child.pid ? readProcStartTicks(child.pid) : null,
          });
          ({ exitCode, signal } = await finished);
          verdictReached = exitCode !== null || signal !== null;
          await this.#terminateCheckJob(ledger.getJob(jobRef)!);
        } finally {
          fs.closeSync(fd);
        }
        summary = exitCode === 0 ? "Check passed." : `Check failed (${signal ?? `exit code ${exitCode}`}).`;
      }
    } catch (error) {
      summary = `Check failed: ${errorText(error)}`;
    } finally {
      // The shell can exit (or be stopped) while another member of its process group still writes to the worktree:
      // stop the group, and if it still cannot be confirmed gone, keep the writer guard and the worktree until it is.
      const lingeringPgid = checkPgid === null ? null : await this.#stopCheckProcessGroup(checkPgid);
      groupLingering = lingeringPgid !== null;
      if (lingeringPgid !== null && counted) {
        const latest = ledger.getJob(jobRef);
        ledger.updateJob(jobRef, { metadata: {
          ...(latest?.metadata ?? {}), unverifiedLiveOrphan: true, lingeringGroup: true, unverifiedLivePgid: lingeringPgid,
        } });
        this.#watchLingeringCheck({
          jobRef, checkId, taskRef: task.taskRef, projectRef: project.projectRef, pgid: lingeringPgid, worktreePath,
        });
      } else {
        await this.#releaseCheckWriter({ checkId, taskRef: task.taskRef, projectRef: project.projectRef, worktreePath, counted });
      }
    }
    const cancelled = ledger.getJob(jobRef)?.status === "cancelled";
    const raw = fs.existsSync(outputPath) ? fs.readFileSync(outputPath, "utf8") : summary;
    const output = this.secrets.redactText(raw);
    // The task's live tier: it can rise while the check runs, and the job and its output must be stored that high.
    const liveTier = this.#requireTask(task.taskRef).privacyTier;
    ledger.raiseJobsPrivacyTier(task.taskRef, liveTier);
    const artifact = artifacts.write({
      content: output, scope: task.taskRef, privacyTier: liveTier,
      label: "Candidate check output", mediaType: "text/plain; charset=utf-8",
    });
    fs.rmSync(outputPath, { force: true });
    const durationMs = Date.now() - startedAtMs;
    // A group member still running after the shell exited can change the candidate after the verdict: the check
    // cannot pass, and delivery must not reuse or auto-merge on it.
    const passed = !cancelled && exitCode === 0 && !groupLingering;
    if (!cancelled && exitCode === 0 && groupLingering) {
      summary = "Check failed: its process group was still running after the check exited and could not be stopped.";
      verdictReached = false;
    }
    const completedAt = new Date().toISOString();
    summary = cancelled ? "Check cancelled." : this.secrets.redactText(summary);
    ledger.updateJob(jobRef, {
      status: cancelled ? "cancelled" : passed ? "completed" : "failed", exitCode, signal, durationMs, summary,
      artifactRef: artifact.ref, boundedOutput: utf8SafePrefix(Buffer.from(output), CHECK_OUTPUT_PREVIEW_BYTES).toString("utf8"),
      completedAt, outputPath: null, metadata: { ...(ledger.getJob(jobRef)?.metadata ?? {}), verdictReached },
    });
    ledger.updateTaskCheck(checkId, {
      status: passed ? "passed" : "failed", exitCode, durationMs, artifactRef: artifact.ref, summary, completedAt,
    });
    if (!cancelled && verdictReached) {
      await this.#recordOutcome({
        ws: this.#leadWorker(task.taskRef),
        modelProvider,
        modelId,
        checkOutcome: passed ? "passed" : "failed",
        sampleKey: `${CHECK_SAMPLE_PREFIX}${task.taskRef}:${checkId}`,
        countUsage: false,
      });
    }
    await this.enqueueScope(`delivery:${project.projectRef}`, async () => {
      const actualBase = await this.#currentBase(ledger.getProject(project.projectRef)!, task);
      if (actualBase !== baseCommit) this.#invalidateMovedBase(project.projectRef, actualBase);
    });
    await this.emitEvents();
    return ledger.getTaskCheck(checkId)!;
  }

  /**
   * Stops what is left of a check's process group after its shell exited or was stopped. Returns the process group
   * when members of it are still alive afterwards, otherwise `null`.
   */
  async #stopCheckProcessGroup(pgid: number): Promise<number | null> {
    if (!hasLiveGroupMembers(pgid)) return null;
    try {
      // The leader is gone (its PID cannot be reused while the group exists), so only the group is targeted.
      await this.#terminateProcessGroup(pgid, pgid, null, { graceMs: this.#runtime.options.shellCancelGraceMs });
    } catch (error) {
      warn(`failed to stop the process group ${pgid} of a candidate check`, error);
    }
    return hasLiveGroupMembers(pgid) ? pgid : null;
  }

  get #terminateProcessGroup(): typeof terminateProcessGroup {
    return this.#runtime.options.terminateCheckProcessGroup ?? terminateProcessGroup;
  }

  /** Removes a finished check's worktree, then drops its writer guard and finishes isolations it deferred. */
  async #releaseCheckWriter(input: {
    checkId: string; taskRef: string; projectRef: string; worktreePath: string | undefined; counted: boolean;
  }): Promise<void> {
    if (input.worktreePath) {
      try {
        await this.projects.removeCheckWorktree({ projectRef: input.projectRef, worktreePath: input.worktreePath });
      } catch (error) {
        warn(`failed to remove check worktree for ${input.checkId}`, this.secrets.redactText(errorText(error)));
      }
    }
    if (!input.counted) return;
    const remaining = (this.#activeTaskChecks.get(input.taskRef) ?? 1) - 1;
    if (remaining > 0) this.#activeTaskChecks.set(input.taskRef, remaining);
    else this.#activeTaskChecks.delete(input.taskRef);
    // Finishes an isolation a raise deferred while the check ran.
    this.#onTaskWriterSettled(input.taskRef);
  }

  /**
   * Keeps a check whose process group outlived it counted as a writer, with its worktree in place, until the group is
   * gone. Its job row carries a durable lingering-group guard, so a host that closes first leaves the cleanup to restart.
   */
  #watchLingeringCheck(input: {
    jobRef: string; checkId: string; taskRef: string; projectRef: string; pgid: number; worktreePath: string | undefined;
  }): void {
    const timer = setInterval(() => {
      if (this.#closing || hasLiveGroupMembers(input.pgid)) return;
      clearInterval(timer);
      this.#lingeringCheckWatchers.delete(input.jobRef);
      const cleanup = (async () => {
        const latest = this.ledger.getJob(input.jobRef);
        if (latest) {
          this.ledger.updateJob(input.jobRef, { metadata: {
            ...latest.metadata, unverifiedLiveOrphan: false, lingeringGroup: false,
          } });
        }
        await this.#releaseCheckWriter({ ...input, counted: true });
      })().catch((error: unknown) => warn(`failed to clean up the lingering check ${input.checkId}`, error))
        .finally(() => this.#lingeringCheckCleanups.delete(cleanup));
      this.#lingeringCheckCleanups.add(cleanup);
    }, 40);
    this.#lingeringCheckWatchers.set(input.jobRef, timer);
  }

  #openDeliveryDecisions(taskRef: string): DecisionRecord[] {
    return this.ledger.listDecisions({ commandScope: taskRef, status: "open" }).filter((d) => isDeliveryDecision(d.kind));
  }

  #invalidateMovedBase(projectRef: string, newBase: string | null): void {
    const invalidated = this.ledger.invalidateTaskChecksForProject(projectRef, newBase, "base_moved");
    const checkedTasks = new Set(invalidated.map((check) => check.taskRef));
    for (const task of this.ledger.listTasks({ projectRef })) {
      if (TERMINAL_TASK_STATUSES.has(task.status)) continue;
      const staleKinds = this.#openDeliveryDecisions(task.taskRef)
        .filter((decision) => decisionDetails(decision.details).baseCommit !== newBase)
        .map((decision) => decision.kind);
      this.ledger.cancelOpenDecisionsByKinds(task.taskRef, staleKinds, "base_moved");
      if (staleKinds.length || checkedTasks.has(task.taskRef)) {
        this.ledger.appendTaskActivity(task.taskRef, "base_moved", "The project base moved. Delivery approval needs a fresh review.", {
          newBaseCommit: newBase,
        });
      }
    }
  }

  async #resolveDeliveryDestination(project: ProjectRecord): Promise<PinnedDeliveryDestination> {
    if (project.deliveryMode === "local_merge") {
      return {
        remoteName: null,
        remoteUrl: null,
        forgeKind: null,
        forgeOwner: null,
        forgeRepo: null,
        forgeApiBaseUrl: null,
      };
    }
    const remoteName = project.forge?.remoteName || "origin";
    const remoteRes = await runGit(
      ["-C", project.repoPath, "remote", "get-url", "--", remoteName],
      { allowFailure: true },
    );
    const rawRemoteUrl = remoteRes.code === 0 && remoteRes.stdout.trim() ? remoteRes.stdout.trim() : null;
    const remoteUrl = rawRemoteUrl ? this.secrets.redactText(sanitizeGitUrl(rawRemoteUrl)) : null;
    const parsedRemote = rawRemoteUrl ? parseGitHubRemote(rawRemoteUrl) : null;
    const forgeKind = project.forge?.kind ?? this.#runtime.options.forge?.kind ?? "github";
    const forgeOwner = project.forge?.owner?.trim() || parsedRemote?.owner || null;
    const forgeRepo = project.forge?.repo?.trim() || parsedRemote?.repo || null;
    const defaultApiBase =
      forgeKind === "github"
        ? parsedRemote && parsedRemote.host !== "github.com"
          ? `https://${parsedRemote.host}/api/v3`
          : "https://api.github.com"
        : null;
    const forgeApiBaseUrl = project.forge?.apiBaseUrl?.trim() || defaultApiBase;
    return {
      remoteName,
      remoteUrl,
      forgeKind,
      forgeOwner,
      forgeRepo,
      forgeApiBaseUrl,
    };
  }

  #matchesDeliveryDestination(details: Record<string, unknown>, destination: PinnedDeliveryDestination): boolean {
    const strOrNull = (key: string): string | null => (typeof details[key] === "string" ? (details[key] as string) : null);
    return (
      strOrNull("remoteName") === destination.remoteName &&
      strOrNull("remoteUrl") === destination.remoteUrl &&
      strOrNull("forgeKind") === destination.forgeKind &&
      strOrNull("forgeOwner") === destination.forgeOwner &&
      strOrNull("forgeRepo") === destination.forgeRepo &&
      strOrNull("forgeApiBaseUrl") === destination.forgeApiBaseUrl
    );
  }

  async #isTaskWorktreeClean(worktreePath: string, expectedHead?: string): Promise<boolean> {
    if (!fs.existsSync(worktreePath)) return true;
    const status = await runGit(
      ["-C", worktreePath, "status", "--porcelain=v1", "--untracked-files=all"],
      { allowFailure: true },
    );
    if (status.code !== 0 || status.stdout.trim().length > 0) return false;
    if (expectedHead !== undefined) {
      const head = await runGit(["-C", worktreePath, "rev-parse", "--verify", "HEAD"], { allowFailure: true });
      if (head.code !== 0 || head.stdout.trim() !== expectedHead) return false;
    }
    return true;
  }

  async #readRemoteBranchHeads(
    project: ProjectRecord,
    remoteName: string,
    branches: readonly string[],
  ): Promise<Map<string, string | null> | null> {
    const remoteRes = await runGit(
      ["-C", project.repoPath, "remote", "get-url", "--", remoteName],
      { allowFailure: true },
    );
    const rawUrl = remoteRes.code === 0 ? remoteRes.stdout.trim() : "";
    if (!rawUrl) return null;
    const remoteUrl = /^(?:ssh|https?):\/\//i.test(rawUrl) ? sanitizeGitUrl(rawUrl) : rawUrl;
    const secretName = project.forge?.tokenSecretName ?? project.credentialSecretName;
    const secret = secretName ? this.secrets.getSecret(secretName) : undefined;
    const env: NodeJS.ProcessEnv = { LC_ALL: "C", GIT_ALLOW_PROTOCOL: "file:git:http:https:ssh" };
    let askpassDir: string | undefined;
    try {
      if (secret && /^https?:\/\//i.test(remoteUrl)) {
        askpassDir = fs.mkdtempSync(path.join(tmpdir(), "neul-remote-check-"));
        const askpassPath = path.join(askpassDir, "askpass");
        fs.writeFileSync(askpassPath, REMOTE_ASKPASS_SCRIPT, { mode: 0o700, flag: "wx" });
        env.GIT_ASKPASS = askpassPath;
        env.NEUL_FORGE_ASKPASS_SECRET = secret;
      }
      const uniqueBranches = [...new Set(branches.filter(Boolean))];
      const refArgs = uniqueBranches.map((b) => `refs/heads/${b}`);
      const stdout = await runGuardedProjectGit(
        ["-C", project.repoPath, "-c", "credential.helper=", "ls-remote", "--heads", "--", remoteUrl, ...refArgs],
        env,
      );
      const heads = new Map<string, string | null>();
      for (const b of uniqueBranches) heads.set(b, null);
      for (const line of stdout.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const [hash, ref] = trimmed.split(/\s+/, 2);
        if (!hash || !ref || !isValidGitHash(hash) || !ref.startsWith("refs/heads/")) continue;
        const name = ref.slice("refs/heads/".length);
        if (heads.has(name)) heads.set(name, hash);
      }
      return heads;
    } catch {
      return null;
    } finally {
      if (askpassDir) fs.rmSync(askpassDir, { recursive: true, force: true });
    }
  }

  completeTask(taskRef: string, options: { summary?: string; deliver?: boolean } = {}): Promise<TaskRecord> {
    return this.enqueueScope(`candidate:${taskRef}`, async () => {
      const task = this.#requireTask(taskRef);
      if (task.status === "completed") return task;
      if (TERMINAL_TASK_STATUSES.has(task.status)) throw new TaskTransitionError(taskRef, task.status, "completed");
      if (this.#hasActiveTaskWorkers(task)) {
        throw new CheckRequiredError("Wait for the task's active workers to finish before completing it.");
      }
      const project = this.ledger.getProject(task.projectRef)!;
      const candidate = await this.#freezeCandidate(task);
      const base = await this.#currentBase(project, task);
      const summary = options.summary ?? task.summary ?? "Completed";
      const diff = await this.getTaskDiff(taskRef, { includePatch: false });
      const currentDiff = base && task.branch && task.worktreePath && base !== task.baseCommit
        ? await this.projects.computeWorktreeDiff({
          projectRef: project.projectRef, taskRef, worktreePath: task.worktreePath, branch: task.branch, baseCommit: base,
        }, { includePatch: false })
        : diff;
      const current = this.#requireTask(taskRef);
      if (current.status === "cancelled") return current;
      if (!candidate || candidate === task.baseCommit ||
          (!diff.hasUncommittedChanges && (!diff.files.length || !currentDiff.files.length)) || options.deliver === false) {
        return this.enqueueScope(`delivery:${project.projectRef}`, async () => {
          const latest = this.#requireTask(taskRef);
          if (latest.status === "cancelled" || (latest.status === "paused" && task.status !== "paused")) return latest;
          this.ledger.cancelOpenDecisionsByKinds(taskRef, DELIVERY_DECISION_KINDS, "task_completed");
          return this.#finishDelivery(latest, {
            kind: "none", candidateCommit: candidate ?? "", deliveredAt: new Date().toISOString(),
            reason: options.deliver === false ? "owner_declined_delivery" : "no_changes",
          }, summary, candidate, false);
        }).finally(() => this.emitEvents());
      }
      if (!base) throw new CheckRequiredError("The project has no base commit for delivery.");
      await this.#evaluateDelivery(task, project, candidate, base, diff, summary, true);
      return this.#requireTask(taskRef);
    });
  }

  async #evaluateDelivery(
    task: TaskRecord, project: ProjectRecord, candidate: string, base: string, diff: TaskDiff,
    summary: string, allowAutoDelivery: boolean,
  ): Promise<string | undefined> {
    const { taskRef } = task;
    const isSelf = project.isSelfRepo || await this.projects.isSelfRepo(project.projectRef);
    const policyFiles = diff.files.flatMap((file) => file.oldPath ? [file.oldPath, file.path] : [file.path]);
    const checkCommandChanged = policyFiles.some((file) =>
      /(?:^|\/)\.neul(?:[./]|$)|check[_-]?command|(?:^|\/)(?:project[-.]config|neul\.config)/i.test(file) ||
      project.checkCommand?.includes(file));
    const risk = classifyRiskNotices(diff, checkCommandChanged);
    let check: TaskCheckRecord | undefined;
    if (project.checkCommand) {
      check = this.ledger.getLatestValidTaskCheck(taskRef, candidate, base, project.checkCommand);
      if (check?.status !== "passed") {
        check = await this.#runCandidateCheck(task, project, candidate, base);
      }
    }
    return this.enqueueScope(`delivery:${project.projectRef}`, async () => {
      const current = this.#requireTask(taskRef);
      if (current.status === "cancelled" || current.status === "completed" ||
          (current.status === "paused" && task.status !== "paused") || this.#hasActiveTaskWorkers(current)) return;
      const accepted = this.ledger.getProject(project.projectRef)!;
      const currentBase = await this.#currentBase(accepted, current);
      const currentCandidate = await this.#freezeCandidate(current, { emitEvents: false });
      const validCheck = check && this.ledger.getTaskCheck(check.checkId);
      let error: string | undefined;
      if (currentBase !== base) {
        this.#invalidateMovedBase(project.projectRef, currentBase);
        error = "The project base moved during review. Run a check against the current base.";
      } else if (currentCandidate !== candidate) {
        if (validCheck?.status === "passed") {
          this.ledger.updateTaskCheck(validCheck.checkId, { status: "invalidated", invalidatedReason: "candidate_changed" });
        }
        error = "The candidate changed during review. Review the latest candidate.";
      } else if (accepted.checkCommand !== project.checkCommand || accepted.isSelfRepo !== project.isSelfRepo ||
                 accepted.defaultBranch !== project.defaultBranch) {
        error = "Project settings changed during review. Review the candidate with the current settings.";
      } else if (project.checkCommand && validCheck?.status !== "passed") {
        error = validCheck?.summary ?? "The candidate requires a passing check.";
      } else if (isSelf && !validCheck) {
        error = "Neul's own repository requires a passing checkCommand before merge approval.";
      }
      if (error) {
        this.ledger.cancelOpenDecisionsByKinds(taskRef, DELIVERY_DECISION_KINDS, "check_required");
        this.ledger.updateTask(taskRef, { status: "waiting_owner", summary, error });
        this.#notifyTask(task, "check_required", error, {
          candidateCommit: candidate, baseCommit: base, checkId: validCheck?.checkId ?? null,
          artifactRef: validCheck?.artifactRef ?? null, ...risk,
        }, validCheck?.checkId ?? `${candidate}:${base}`);
        return;
      }

      const kind: DeliveryDecisionKind = isSelf ? "self_change" : validCheck ? "merge" : "unchecked_merge";
      const targetBranch = accepted.deliveryMode === "push" ? current.branch : accepted.defaultBranch;
      const destination = await this.#resolveDeliveryDestination(accepted);
      // Re-read the tier after the last await: a tier that moved since `current` was read rules out auto-delivery.
      const liveTask = this.#requireTask(taskRef);
      const tierMoved = liveTask.privacyTier !== current.privacyTier;
      // Private work never reaches a public repository without the owner explicitly approving that crossing.
      const crossesTierToPublicRepo = liveTask.privacyTier === "private" && accepted.privacyTier === "public";
      if (allowAutoDelivery && !tierMoved && validCheck && !isSelf && !crossesTierToPublicRepo && accepted.autoDelivery &&
          accepted.deliveryMode === "local_merge") {
        this.ledger.cancelOpenDecisionsByKinds(taskRef, DELIVERY_DECISION_KINDS, "auto_delivery");
        await this.#completeDelivery(liveTask, accepted, candidate, base, summary);
        return;
      }
      const matching = this.#openDeliveryDecisions(taskRef).find((decision) => {
        const details = decisionDetails(decision.details);
        return decision.kind === kind && details.candidateCommit === candidate && details.baseCommit === base &&
          details.deliveryMode === accepted.deliveryMode && details.targetBranch === targetBranch &&
          details.checkId === validCheck?.checkId && this.#matchesDeliveryDestination(details, destination) &&
          (details.privacyTierCrossing !== undefined) === crossesTierToPublicRepo;
      });
      if (matching) {
        this.ledger.updateTask(taskRef, { status: "waiting_owner", summary, error: null });
        return matching.ref;
      }
      this.ledger.cancelOpenDecisionsByKinds(taskRef, DELIVERY_DECISION_KINDS, "candidate_changed");
      const crossingNotice = `Approving this ${accepted.deliveryMode} delivery publishes a private task's work to ` +
        `${targetBranch ?? "the target branch"} of the public project ${accepted.name}.`;
      const details = {
        candidateCommit: candidate, baseCommit: base, deliveryMode: accepted.deliveryMode, targetBranch,
        baseBranch: accepted.defaultBranch, headBranch: current.branch,
        ...destination,
        diffSummary: `${diff.files.length} file(s) changed`, files: diff.files,
        ...(validCheck ? { checkId: validCheck.checkId, checkCommand: validCheck.command, artifactRef: validCheck.artifactRef } : {}),
        ...(kind === "unchecked_merge" ? { unchecked: true, label: "Unchecked merge (no checkCommand configured)" } : {}),
        ...(isSelf || risk.riskNotices.length ? risk : {}),
        ...(crossesTierToPublicRepo ? {
          privacyTierCrossing: { from: "private", to: "public" }, privacyNotice: crossingNotice,
          riskNotices: [...risk.riskNotices, `Private to public delivery: ${crossingNotice}`],
        } : {}),
      };
      const commandId = `delivery:${crypto.randomUUID()}`;
      this.ledger.recordCommand({ scope: taskRef, id: commandId, ref: taskRef, type: "task.delivery", payload: details, expectedVersion: null });
      const { decision } = this.ledger.markUncertainAndOpenDecision({
        scope: taskRef, id: commandId, ref: taskRef, decisionKind: kind, details, privacyTier: liveTask.privacyTier,
      });
      this.ledger.updateTask(taskRef, { status: "waiting_owner", summary, error: null, deliveryMode: accepted.deliveryMode });
      this.ledger.appendTaskActivity(taskRef, "delivery_approval", crossesTierToPublicRepo
        ? `Private candidate needs explicit approval before public delivery. ${crossingNotice}`
        : "Candidate ready for owner approval.", {
        decisionRef: decision.ref, candidateCommit: candidate, baseCommit: base,
        ...(crossesTierToPublicRepo ? { privacyTierCrossing: { from: "private", to: "public" } } : {}),
      });
      return decision.ref;
    }).finally(() => this.emitEvents());
  }

  #notifyTask(task: TaskRecord, kind: string, message: string, data: Record<string, unknown>, key: string): void {
    const ref = `${task.taskRef}#${kind}-${key}`;
    if (this.ledger.getNotificationByEntity(kind, ref)) return;
    this.ledger.appendTaskActivity(task.taskRef, kind, message, data);
    this.ledger.upsertNotification({ kind, ref, scopeRef: task.taskRef, title: task.title, body: message, data });
  }

  async #finishDelivery(
    task: TaskRecord, result: TaskDeliveryResult, summary: string, headCommit: string | null, forceCleanup = false,
  ): Promise<TaskRecord> {
    let completed = this.ledger.updateTask(task.taskRef, {
      status: "completed", summary, headCommit, error: null, deliveryResult: result, completedAt: new Date().toISOString(),
    });
    let dirty = false;
    if (task.worktreePath && task.branch) {
      try {
        const cleanup = await this.projects.removeTaskWorktree({
          projectRef: task.projectRef, worktreePath: task.worktreePath, branch: task.branch,
        }, { force: forceCleanup, deleteBranch: false });
        dirty = !cleanup.removed;
        this.ledger.appendTaskActivity(task.taskRef, cleanup.removed ? "worktree_cleaned" : "worktree_retained",
          cleanup.removed ? "Cleaned up task worktree after completion." : "Retained dirty task worktree after completion.");
      } catch (error) {
        dirty = true;
        this.ledger.appendTaskActivity(task.taskRef, "worktree_retained", this.secrets.redactText(errorText(error)));
      }
    }
    if (dirty !== completed.worktreeDirty) completed = this.ledger.updateTask(task.taskRef, { worktreeDirty: dirty });
    this.#settleOrphanedTaskInstructions(task.taskRef);
    const candidate = "candidateCommit" in result ? result.candidateCommit : undefined;
    await this.#recordLeadTerminalOutcome(completed, (completed.changesRequestedCount ?? 0) === 0, candidate);
    this.ledger.appendTaskActivity(task.taskRef, "completed", summary);
    await this.postPassiveTaskReport(completed, `Task "${completed.title}" completed: ${summary}`, { emitEvents: false });
    return completed;
  }

  async #completeDelivery(
    task: TaskRecord, project: ProjectRecord, candidateCommit: string, baseCommit: string, summary: string,
    approval?: { decision: DecisionRecord; resolution: ResolveDecisionInput },
  ): Promise<TaskRecord> {
    if (!task.branch || !task.worktreePath) throw new Error("The task has no delivery branch or worktree.");
    // Private work reaches a public repository only through an approval that named that crossing.
    if (this.#requireTask(task.taskRef).privacyTier === "private" && project.privacyTier === "public" &&
        decisionDetails(approval?.decision.details).privacyTierCrossing === undefined) {
      throw new StaleDecisionError(undefined, baseCommit);
    }
    await this.#isolatePrivateTask(task.taskRef, { emitEvents: false });
    const { branch } = task;
    const { projectRef, deliveryMode } = project;
    const deliveredAt = new Date().toISOString();
    let result: TaskDeliveryResult;
    let headCommit = candidateCommit;
    if (deliveryMode === "local_merge") {
      const actualHead = await this.projects.getBranchHead(projectRef, branch);
      const actualBase = await this.projects.getBranchHead(projectRef, project.defaultBranch);
      const worktreeClean = await this.#isTaskWorktreeClean(task.worktreePath, candidateCommit);
      if (actualHead !== candidateCommit || actualBase !== baseCommit || !worktreeClean) {
        throw new StaleDecisionError(undefined, actualBase ?? undefined);
      }
      const merged = await this.projects.mergeCandidateLocally({
        projectRef, taskRef: task.taskRef, worktreePath: task.worktreePath, baseCommit, branch, baseBranch: project.defaultBranch,
        candidateCommit,
      });
      headCommit = merged.mergedCommit;
      result = { kind: "local_merge", targetBranch: project.defaultBranch, baseCommit, candidateCommit, mergedCommit: headCommit, deliveredAt };
      this.ledger.appendTaskActivity(task.taskRef, "merged", `Merged ${branch} locally into ${project.defaultBranch}`, {
        mergedCommit: headCommit, filesChanged: merged.diff.files.length,
      });
    } else {
      // Check both grants before pushing, including when PR creation is a later operation.
      if (!project.grants.remotePush) throw new ProjectGrantError("The remotePush grant is required.");
      if (deliveryMode === "pr" && !project.grants.openPr) throw new ProjectGrantError("The openPr grant is required.");
      const actualHead = await this.projects.getBranchHead(projectRef, branch);
      if (actualHead !== candidateCommit) {
        throw new StaleDecisionError(undefined, baseCommit);
      }
      const remoteName = project.forge?.remoteName || "origin";
      const remoteHeads = await this.#readRemoteBranchHeads(project, remoteName, [project.defaultBranch, branch]);
      if (remoteHeads !== null) {
        const remoteBase = remoteHeads.get(project.defaultBranch) ?? null;
        const remoteTarget = remoteHeads.get(branch) ?? null;
        if (remoteBase !== null && remoteBase !== baseCommit) {
          if (approval && this.ledger.getDecision(approval.decision.ref)?.status === "open") {
            this.ledger.cancelOpenDecisionsByKinds(task.taskRef, [approval.decision.kind], "base_moved");
          }
          throw new StaleDecisionError(undefined, remoteBase);
        }
        // An earlier push of this task's branch (an ancestor of the candidate) fast-forwards; anything else is drift.
        if (remoteTarget !== null && remoteTarget !== candidateCommit &&
            !(await this.projects.isCommitAncestor(projectRef, branch, remoteTarget, candidateCommit))) {
          if (approval && this.ledger.getDecision(approval.decision.ref)?.status === "open") {
            this.ledger.cancelOpenDecisionsByKinds(task.taskRef, [approval.decision.kind], "candidate_changed");
          }
          throw new StaleDecisionError(undefined, baseCommit);
        }
      }
      try {
        const pushed = await this.projects.pushTaskBranch({ projectRef, branch, candidateCommit });
        if (deliveryMode === "push") {
          result = { kind: "push", ...pushed, candidateCommit, deliveredAt };
        } else {
          const pr = await this.projects.openTaskPullRequest({
            projectRef, branch, candidateCommit, title: task.title, body: summary, baseBranch: project.defaultBranch,
          });
          if (pr.uncertain) throw new ForgeError("The forge could not confirm pull request creation.", true);
          result = {
            kind: "pr", candidateCommit, deliveredAt, remoteName: pr.remoteName, headBranch: pr.headBranch,
            baseBranch: pr.baseBranch, prNumber: pr.prNumber, prUrl: pr.prUrl,
          };
        }
      } catch (error) {
        if (error instanceof ProjectGrantError || error instanceof StaleDecisionError) throw error;
        const message = this.secrets.redactText(errorText(error));
        const kind = error instanceof ForgeError && error.uncertain ? "uncertain" : "failed";
        this.ledger.updateTask(task.taskRef, {
          status: "waiting_owner", error: message,
          deliveryResult: { kind, mode: deliveryMode, error: message, attemptedAt: deliveredAt, candidateCommit },
        });
        this.#notifyTask(task, `delivery_${kind}`, message, { candidateCommit, deliveryMode }, crypto.randomUUID());
        throw new ForgeError(message, kind === "uncertain");
      }
    }
    if (approval) this.ledger.resolveDecision(approval.decision.ref, approval.resolution, result);
    this.ledger.updateTask(task.taskRef, { deliveryMode });
    if (result.kind === "local_merge") this.#invalidateMovedBase(projectRef, result.mergedCommit);
    return this.#finishDelivery(task, result, summary, headCommit);
  }

  async cancelTask(taskRef: string, options: { forceWorktreeCleanup?: boolean; reason?: string } = {}): Promise<TaskRecord> {
    const { projectRef } = this.#requireTask(taskRef);
    const reason = options.reason ?? "task_cancelled";
    const task = await this.enqueueScope(`delivery:${projectRef}`, async () => {
      const current = this.#requireTask(taskRef);
      if (current.status !== "cancelled" && current.status !== "completed") {
        this.ledger.updateTask(taskRef, { status: "cancelled" });
      }
      return current;
    });
    if (task.status === "completed" || (task.status === "cancelled" && !options.forceWorktreeCleanup)) return task;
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

    await Promise.all([
      this.#stopTaskWorkers(taskRef, reason, { includeJobs: true }),
      this.#abortTaskLead(task),
    ]);
    await this.waitForTaskIdle(taskRef);
    if (task.status !== "cancelled") {
      await this.#recordLeadTerminalOutcome(this.#requireTask(taskRef), false);
    }


    return this.enqueueScope(`candidate:${taskRef}`, async () => {
      for (const ws of this.ledger.listWorkerSessions({ scope: taskRef, role: "impl" })) {
        if (!ws.worktreePath || !ws.branch || !fs.existsSync(ws.worktreePath)) continue;
        const cleanup = await this.projects.removeTaskWorktree({
          projectRef: task.projectRef, worktreePath: ws.worktreePath, branch: ws.branch,
        }, { force: options.forceWorktreeCleanup, deleteBranch: false });
        this.ledger.appendTaskActivity(taskRef, cleanup.removed ? "worktree_cleaned" : "worktree_retained",
          cleanup.removed ? "Removed impl worktree on cancellation." : "Retained dirty impl worktree on cancellation.",
          { workerRef: ws.workerRef });
      }

      const current = this.#requireTask(taskRef);
      let worktreeDirty = current.worktreeDirty;
      if (current.worktreePath && current.branch) {
        const cleanup = await this.projects.removeTaskWorktree({
          projectRef, worktreePath: current.worktreePath, branch: current.branch,
        }, { force: options.forceWorktreeCleanup, deleteBranch: false });
        worktreeDirty = !cleanup.removed;
        this.ledger.appendTaskActivity(taskRef, cleanup.removed ? "worktree_cleaned" : "worktree_retained",
          cleanup.removed ? "Removed task worktree on cancellation." : "Retained dirty worktree on cancellation.");
      }

      const cancelled = this.ledger.updateTask(taskRef, {
        status: "cancelled", worktreeDirty, completedAt: current.completedAt ?? new Date().toISOString(),
      });
      this.#settleOrphanedTaskInstructions(taskRef);
      if (task.status !== "cancelled") {
        this.ledger.appendTaskActivity(taskRef, "cancelled", `Task cancelled (${reason}).`);
        await this.postPassiveTaskReport(cancelled, `Task "${cancelled.title}" was cancelled.`);
      }
      await this.emitEvents();
      return cancelled;
    });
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

  async resolveDecision(decisionRef: string, resolution: ResolveDecisionInput): Promise<
    { decision: DecisionRecord; command: StoredCommandRecord; task: TaskRecord } |
    { decision: DecisionRecord; command: StoredCommandRecord }
  > {
    const preCheck = this.ledger.getDecision(decisionRef);
    if (preCheck && isDeliveryDecision(preCheck.kind)) {
      return this.enqueueScope(`candidate:${preCheck.subjectRef}`, () => this.#resolveDeliveryDecision(decisionRef, resolution));
    }
    if (!preCheck || preCheck.status !== "open") {
      throw new DecisionConflictError(decisionRef, preCheck?.status ?? "missing");
    }
    if (preCheck.kind === BUDGET_CAP_DECISION) {
      return await this.enqueueScope("budget:decisions", () => this.#resolveBudgetCapDecision(decisionRef, resolution));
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
      const task = preCheck.subjectRef.startsWith("task:") ? this.ledger.getTask(preCheck.subjectRef) : null;
      const chat = preCheck.subjectRef.startsWith("chat:") ? this.ledger.getChat(preCheck.subjectRef) : null;
      const details = isRecord(preCheck.details) ? preCheck.details : undefined;
      const targetConvId = typeof details?.conversationId === "number"
        ? details.conversationId : task?.conversationId ?? chat?.conversationId;
      const requiredTier = () => {
        const subjectTier = this.ledger.getTask(preCheck.subjectRef)?.privacyTier ??
          this.ledger.getChat(preCheck.subjectRef)?.privacyTier ?? "public";
        const workerTier = targetConvId != null
          ? this.ledger.getWorkerSessionByConversationId(targetConvId)?.privacyTier : undefined;
        return higherTier(higherTier(preCheck.privacyTier, subjectTier), workerTier);
      };
      const pinnedTier = () => targetConvId != null ? this.#runtime.pinnedTurnTiers.get(targetConvId) : undefined;
      const isActive = () => targetConvId != null && this.#runtime.active.has(targetConvId);
      const conflict = () => new PrivacyTierConflictError(
        `The question answer requires a ${requiredTier()} turn. Pause the task before answering if its lead is still running.`,
      );
      const tier = requiredTier();
      if (pinnedLower(pinnedTier(), tier)) throw conflict();
      if (targetConvId != null && pinnedTier() === undefined && isActive()) {
        const conv = await this.#runtime.harness.conversation(targetConvId as never, context);
        const model = (await conv?.agent(context))?.model;
        if (!model || !(await this.models.validateResolvedModel(model, tier)).ok || requiredTier() !== tier) {
          throw conflict();
        }
      }
      const pausedTask = task && this.ledger.getTask(task.taskRef);
      const resume = pausedTask?.status === "paused" && pinnedTier() === undefined && !isActive();
      if (resume) {
        if (pinnedLower(pausedTask.privacyTier, requiredTier())) throw conflict();
        const model = await this.models.resolveModelForRole(
          "lead", pausedTask.privacyTier, this.#roleSelection("lead", pausedTask, pausedTask.taskRef),
        );
        if (!model.ok) throw new ModelSelectionError(model);
        const current = this.ledger.getTask(pausedTask.taskRef);
        if (current?.status !== "paused" || current.privacyTier !== pausedTask.privacyTier || isActive()) throw conflict();
      }
      const answerTier = requiredTier();
      if (pinnedLower(pinnedTier(), answerTier) || (resume && pinnedLower(pausedTask.privacyTier, answerTier))) throw conflict();
      const refs = answer?.match(/\b[a-z]+:[a-z0-9][a-z0-9-]*/g) ?? [];
      if (refs.some((ref) => isCanonicalRef(ref) && pinnedLower(answerTier, refTier(this.ledger, ref)))) {
        throw new PrivacyTierConflictError("The answer references an item above the question's privacy tier.");
      }
      // A paused task's lead gets the answer on resume. It is stored as a queued instruction in the same transaction
      // that resolves the question, so a resume that fails before reaching the lead keeps it for the next resume.
      const resumeTaskRef = resume ? pausedTask.taskRef : null;
      const resolved = this.ledger.atomically(() => {
        const decision = this.ledger.resolveDecision(
          decisionRef,
          { action: "answer", ...(answer ? { answer } : {}), ...(optionId ? { optionId } : {}) },
          { status: "answered", decisionRef, ...(answer ? { answer } : {}), ...(optionId ? { optionId } : {}) },
        );
        if (resumeTaskRef !== null) {
          const question = typeof details?.question === "string" ? details.question : "Owner input needed";
          this.ledger.createInstruction({
            scopeRef: resumeTaskRef,
            mode: "queue",
            content: `Owner answered "${question}": ${answer || optionId}`,
            status: "queued",
            clientRequestId: `answer:${decisionRef}`,
          });
        }
        return decision;
      });
      if (resolved.subjectRef.startsWith("task:")) {
        const t = this.ledger.getTask(resolved.subjectRef);
        // Another open decision on the task (a second question, a delivery approval) keeps it waiting on the owner.
        if (t && t.status === "waiting_owner" && this.ledger.listDecisions({ status: "open" })
          .every((d) => d.subjectRef !== t.taskRef && d.commandScope !== t.taskRef)) {
          this.ledger.updateTask(t.taskRef, { status: "running" });
        }
        this.ledger.appendTaskActivity(resolved.subjectRef, "question_answered", answer ?? optionId ?? "Answered", {
          decisionRef,
        });
      }
      const piTaskId = details?.piTaskId;
      if (resume) {
        await this.resumeTask(pausedTask.taskRef);
      } else if (typeof piTaskId === "number") {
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
      const taskRef = resolved.subjectRef.startsWith("task:")
        ? resolved.subjectRef
        : resolved.commandScope.startsWith("task:")
          ? resolved.commandScope
          : null;
      if (taskRef) {
        const t = this.ledger.getTask(taskRef);
        if (t && t.status === "waiting_owner" && this.ledger.listDecisions({ status: "open" })
          .every((d) => d.subjectRef !== t.taskRef && d.commandScope !== t.taskRef)) {
          this.ledger.updateTask(t.taskRef, { status: "running" });
        }
      }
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

  async #resolveDeliveryDecision(decisionRef: string, resolution: ResolveDecisionInput) {
    const decision = this.ledger.getDecision(decisionRef)!;
    const task = this.#requireTask(decision.subjectRef);
    const details = decisionDetails(decision.details);
    const approve = DELIVERY_APPROVAL_ACTIONS.has(resolution.action);
    const cancelledForBase = decision.status === "cancelled" && decisionDetails(decision.resolution).reason === "base_moved";
    if (decision.status !== "open" && !(approve && cancelledForBase)) {
      throw new DecisionConflictError(decisionRef, decision.status);
    }
    if (TERMINAL_TASK_STATUSES.has(task.status)) throw new DecisionConflictError(decisionRef, decision.status);
    if (this.#hasActiveTaskWorkers(task)) throw new CheckRequiredError("Wait for the task's active workers before resolving delivery.");
    if (resolution.action === "request_changes") {
      const note = resolution.note?.trim();
      await this.enqueueScope(`delivery:${task.projectRef}`, async () => {
        if (this.#requireTask(task.taskRef).status === "cancelled") throw new DecisionConflictError(decisionRef, "cancelled");
        // Like a paused task's question answer, the note is queued in the transaction that resolves the decision, so a
        // resume that cannot reach the lead (no eligible model) keeps it for the next resume.
        this.ledger.atomically(() => {
          this.ledger.resolveDecision(decisionRef, { action: "request_changes", note: note ?? null });
          this.ledger.incrementTaskChangesRequested(task.taskRef);
          this.ledger.appendTaskActivity(task.taskRef, "changes_requested", note || "Owner requested changes.", { decisionRef });
          this.ledger.createInstruction({
            scopeRef: task.taskRef, mode: "queue", content: note || "Owner requested changes.", status: "queued",
            clientRequestId: `changes:${decisionRef}`,
          });
          this.ledger.updateTask(task.taskRef, { status: "paused", error: null });
        });
        await this.resumeTask(task.taskRef);
      });
    } else if (resolution.action === "complete_without_delivery") {
      await this.enqueueScope(`delivery:${task.projectRef}`, async () => {
        if (this.#requireTask(task.taskRef).status === "cancelled") throw new DecisionConflictError(decisionRef, "cancelled");
        const candidateCommit = await this.#freezeCandidate(task, { emitEvents: false });
        const result: TaskDeliveryResult = {
          kind: "none", candidateCommit: candidateCommit ?? "", deliveredAt: new Date().toISOString(),
          reason: "owner_declined_delivery",
        };
        this.ledger.resolveDecision(decisionRef, resolution, result);
        await this.#finishDelivery(task, result, task.summary ?? "Completed", candidateCommit);
      }).finally(() => this.emitEvents());
    } else if (approve) {
      const stale = await this.enqueueScope(`delivery:${task.projectRef}`, async () => {
        const latest = this.ledger.getDecision(decisionRef)!;
        const baseCancelled = latest.status === "cancelled" && decisionDetails(latest.resolution).reason === "base_moved";
        if (latest.status !== "open" && !baseCancelled) throw new DecisionConflictError(decisionRef, latest.status);
        const current = this.#requireTask(task.taskRef);
        if (TERMINAL_TASK_STATUSES.has(current.status)) throw new DecisionConflictError(decisionRef, latest.status);
        if (this.#hasActiveTaskWorkers(current)) throw new CheckRequiredError("Wait for the task's active workers before approving delivery.");
        const project = this.ledger.getProject(task.projectRef)!;
        const expectedCandidate = typeof details.candidateCommit === "string" ? details.candidateCommit : undefined;
        const worktreeClean = current.worktreePath
          ? await this.#isTaskWorktreeClean(current.worktreePath, expectedCandidate)
          : true;
        const branchHead = current.branch ? await this.projects.getBranchHead(project.projectRef, current.branch) : null;
        const candidateDrifted = !worktreeClean || !expectedCandidate || branchHead !== expectedCandidate;
        const candidate = candidateDrifted ? await this.#freezeCandidate(current, { emitEvents: false }) : branchHead;
        const base = await this.#currentBase(project, current);
        const isSelf = project.isSelfRepo || await this.projects.isSelfRepo(project.projectRef);
        const check = typeof details.checkId === "string" ? this.ledger.getTaskCheck(details.checkId) : undefined;
        const validCheck = check?.status === "passed" && check.taskRef === task.taskRef &&
          check.candidateCommit === candidate && check.baseCommit === base && check.command === project.checkCommand &&
          this.ledger.getLatestValidTaskCheck(task.taskRef, check.candidateCommit, check.baseCommit, check.command)?.status === "passed";
        const needsCheck = isSelf || decision.kind !== "unchecked_merge" || !!project.checkCommand;
        const targetBranch = project.deliveryMode === "push" ? current.branch : project.defaultBranch;
        const destination = await this.#resolveDeliveryDestination(project);
        // Re-read the tier after the last await. An approval only covers a private-to-public crossing it explicitly
        // named, and one given at a tier the task has since left is stale.
        const liveTask = this.#requireTask(task.taskRef);
        const crossesTierToPublicRepo = liveTask.privacyTier === "private" && project.privacyTier === "public";
        const destinationDrifted = !this.#matchesDeliveryDestination(details, destination) ||
          liveTask.privacyTier !== current.privacyTier ||
          (crossesTierToPublicRepo && details.privacyTierCrossing === undefined);
        if (baseCancelled || candidateDrifted || base !== details.baseCommit || candidate !== details.candidateCommit ||
            !base || !candidate || (needsCheck && !validCheck) || (isSelf && decision.kind !== "self_change") ||
            details.deliveryMode !== project.deliveryMode || details.targetBranch !== targetBranch || destinationDrifted) {
          this.#invalidateMovedBase(project.projectRef, base);
          if (this.ledger.getDecision(decisionRef)?.status === "open") {
            this.ledger.cancelOpenDecisionsByKinds(task.taskRef, [decision.kind], "candidate_changed");
          }
          if (check && check.status !== "invalidated" && (check.candidateCommit !== candidate || check.command !== project.checkCommand)) {
            this.ledger.updateTaskCheck(check.checkId, { status: "invalidated", invalidatedReason: "candidate_changed" });
          }
          return { project, candidate, base };
        }
        await this.#completeDelivery(liveTask, project, candidate, base, liveTask.summary ?? "Completed", { decision, resolution });
        return undefined;
      }).finally(() => this.emitEvents());
      if (stale) {
        const fresh = stale.candidate && stale.base
          ? await this.#evaluateDelivery(task, stale.project, stale.candidate, stale.base,
            await this.getTaskDiff(task.taskRef, { includePatch: false }), task.summary ?? "Completed", false)
          : undefined;
        await this.emitEvents();
        throw new StaleDecisionError(fresh, stale.base ?? undefined);
      }
    } else {
      throw new InvalidDecisionActionError("Expected approve, complete_without_delivery, or request_changes.");
    }
    await this.emitEvents();
    return {
      decision: this.ledger.getDecision(decisionRef)!,
      command: this.ledger.getCommand(decision.commandScope, decision.commandId)!,
      task: this.#requireTask(task.taskRef),
    };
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

  resolveAuditModel(requiredTier: PrivacyTier, requested?: ModelRef | null) {
    return this.models.resolveModelForAudit(requiredTier, requested);
  }

  resolveRef(rawRef: string, callerScope: CallerScope) {
    return this.ledger.resolveRef(rawRef, callerScope, this.#runtime.readRefExcerpt);
  }

  // -- role prompts, models and reasoning effort ------------------------------------------------------------

  async #validateRunModel(
    resolution: OkResolution, requiredTier: PrivacyTier, ref: string, role: WorkerRole,
    liveTier?: () => PrivacyTier,
  ): Promise<string | null> {
    const current = await this.models.validateResolvedModel(resolution.modelRef, requiredTier);
    const effectiveTier = liveTier?.() ?? requiredTier;
    const denial = pinnedLower(requiredTier, effectiveTier)
      ? { code: "under_tier_model", message: "The privacy tier rose before the run could start." }
      : current.ok ? null : current;
    if (!denial) return null;
    this.#recordModelDenial(ref, role, effectiveTier, denial);
    return denial.message;
  }

  #recordModelDenial(ref: string, role: WorkerRole, requiredTier: PrivacyTier, denial: { code: string; message: string }): void {
    this.ledger.appendEvent({
      type: "model.denied", ref,
      data: { role, code: denial.code, reason: denial.message, requiredTier, settingsPath: "/settings" },
    });
  }

  /**
   * Configure `conv` for its next run: the role's model and reasoning effort (resolved for `requiredTier`), and its
   * system prompt built fresh from the role Markdown, the skills on disk, its effective grants and the metadata (never
   * the values) of its scoped secrets. Returns the failed resolution without touching `conv` when no model is eligible.
   */
  async #prepareConversationRun(conv: Conversation, input: PrepareRunInput): Promise<RoleModelResolutionResult> {
    const { modelManager, secretStore, statePaths, skillDirectories, toolsForRole, options } = this.#runtime;
    const resolution =
      input.resolution ??
      (await modelManager.resolveModelForRole(input.role, input.requiredTier, {
        ...(input.modelOverride !== undefined ? { model: input.modelOverride } : {}),
        ...(input.effortOverride !== undefined ? { reasoningEffort: input.effortOverride } : {}),
      }));
    if (!resolution.ok) {
      if (input.workerRef) {
        const ws = this.ledger.getWorkerSession(input.workerRef);
        if (ws?.status === "running" && ws.role !== "principal" && ws.role !== "lead") {
          this.ledger.updateWorkerSession(input.workerRef, { status: "failed", summary: describeResolutionFailure(resolution) });
        }
      }
      return resolution;
    }
    const tools = toolsForRole(input.role);
    const secretScopes = new Set([input.scopeRef, input.projectRef].filter((s): s is string => typeof s === "string"));
    const scopedSecrets = secretStore.listSecrets().filter((secret) => secret.scope === "owner" || secretScopes.has(secret.scope));
    const availableSkills = discoverSkills(skillDirectories).map((skill) => ({
      ...skill,
      description: secretStore.redactText(skill.description),
    }));
    const render = (privacyTier: PrivacyTier) =>
      buildRoleSystemPrompt({
        role: input.role,
        ...(options.rolesDir !== undefined ? { rolesDir: options.rolesDir } : {}),
        privacyTier,
        tierFixed: input.tierFixed ?? false,
        modelRef: resolution.modelRef,
        requestedEffort: resolution.requestedEffort,
        effectiveEffort: resolution.effectiveEffort,
        allowedTools: tools.map((tool) => tool.name),
        ...(input.writeRoot !== undefined ? { writeRoot: input.writeRoot } : {}),
        forbidManagedWrites: input.forbidManagedWrites ?? READ_ONLY_ROLES.has(input.role),
        secretsDir: statePaths.secretsDir,
        scopedSecrets,
        availableSkills,
        ...(input.extraContext !== undefined ? { extraContext: input.extraContext } : {}),
      });
    const instructions = render(input.requiredTier);
    // Pi Durable places a changed prompt as a system entry after the turn's input. A raised chat tier alone does not
    // re-render the prompt of a long-lived principal/lead conversation (the kernel gate enforces the current tier either
    // way); any other change (role Markdown, skills, model, effort, grants, secrets) is applied on this turn.
    let applyInstructions = true;
    if (!input.tierFixed && (input.role === "principal" || input.role === "lead")) {
      const current = (await conv.agent(context)).instructions;
      if (current !== undefined && current !== instructions) {
        applyInstructions = !(["public", "private"] as const).some(
          (tier) => tier !== input.requiredTier && render(tier) === current,
        );
      }
    }
    // ReasoningEffort and Pi's ModelThinkingLevel share their values; `off` sends no reasoning option at all.
    await conv.configure(
      {
        model: resolution.modelRef,
        thinkingLevel: resolution.effectiveEffort,
        tools,
        ...(applyInstructions ? { instructions } : {}),
      },
      context,
    );
    if (input.workerRef && this.ledger.getWorkerSession(input.workerRef)) {
      this.ledger.updateWorkerSession(input.workerRef, {
        modelProvider: resolution.modelRef.provider,
        modelId: resolution.modelRef.modelId,
        requestedEffort: resolution.requestedEffort,
        effectiveEffort: resolution.effectiveEffort,
        selectionReason: resolution.selectionReason,
      });
    }
    this.ledger.appendEvent({
      type: "model.selected",
      ref: input.workerRef ?? input.scopeRef,
      data: {
        scope: input.scopeRef,
        role: input.role,
        requiredTier: input.requiredTier,
        provider: resolution.modelRef.provider,
        modelId: resolution.modelRef.modelId,
        selectionMode: resolution.selectionMode,
        selectionReason: resolution.selectionReason,
        fallbackFrom: resolution.fallbackFrom ?? [],
        requestedEffort: resolution.requestedEffort,
        effectiveEffort: resolution.effectiveEffort,
      },
    });
    return resolution;
  }

  /**
   * Token usage by model, including earlier turns before an owner changed the worker's model. Entries are read oldest
   * first and a model is moved to the end each time it answers, so the map iterates in order of last use: its final
   * entry is the model that most recently ran.
   */
  async #conversationUsage(conversationId: number | null, minEntryId?: number, maxEntryId?: number) {
    const totals = new Map<string, { model: ModelRef; usage: ModelUsage }>();
    const conv = conversationId === null
      ? undefined
      : await this.#runtime.harness.conversation(conversationId as never, context);
    const filter = {
      order: "ascending" as const,
      ...(minEntryId === undefined ? {} : { minEntryId: (minEntryId + 1) as EntryId }),
      ...(maxEntryId === undefined ? {} : { maxEntryId: maxEntryId as EntryId }),
    };
    let cursor: Cursor | undefined;
    while (conv) {
      const page = await conv.entries(filter, 128, cursor, context);
      for (const entry of page.items) {
        if (minEntryId !== undefined && Number(entry.id) <= minEntryId) continue;
        if (maxEntryId !== undefined && Number(entry.id) > maxEntryId) continue;
        if (!AssistantEntry.is(entry)) continue;
        for (const message of entry.model ?? []) {
          if (message.role !== "assistant" || !message.usage) continue;
          const model = { provider: message.provider, modelId: message.model };
          const key = JSON.stringify([model.provider, model.modelId]);
          const previous = totals.get(key)?.usage;
          totals.delete(key);
          totals.set(key, {
            model,
            usage: {
              input: (previous?.input ?? 0) + message.usage.input,
              output: (previous?.output ?? 0) + message.usage.output,
              cacheRead: (previous?.cacheRead ?? 0) + message.usage.cacheRead,
              cacheWrite: (previous?.cacheWrite ?? 0) + message.usage.cacheWrite,
            },
          });
        }
      }
      cursor = page.next;
      if (!cursor) break;
    }
    return totals;
  }

  async #recordPrincipalOutcome(input: {
    sampleKey: string;
    scopeRef: string;
    workerRef: string | null;
    conversationId: number;
    minEntryId: number | undefined;
    maxEntryId?: number | undefined;
    modelProvider: string | null;
    modelId: string | null;
    privacyTier: PrivacyTier;
    firstPassAccepted: boolean;
  }): Promise<void> {
    const { sampleKey, scopeRef, workerRef, privacyTier, firstPassAccepted, modelProvider, modelId } = input;
    if (!modelProvider || !modelId) return;
    try {
      const model = { provider: modelProvider, modelId };
      const usage = await this.#conversationUsage(input.conversationId, input.minEntryId, input.maxEntryId);
      this.ledger.recordRoleOutcome({
        sampleKey, scopeRef, workerRef, privacyTier, firstPassAccepted,
        role: "principal",
        taskRef: null,
        ...model,
        ...this.models.estimateCost(model, usage.get(JSON.stringify([modelProvider, modelId]))?.usage ?? { input: 0, output: 0 }),
      });
    } catch (error) {
      warn(`failed to record the outcome ${sampleKey}`, error);
    }
  }

  /**
   * Records one per-role outcome sample (idempotent by `sampleKey`) for the model `ws` ran on, priced from the model
   * catalog: an unpriced model records `costUsd: null` with its tokens as unpriced, never `$0`. A worker that never got
   * a model records nothing. Recording never fails the work it describes.
   */
  async #recordLeadTerminalOutcome(task: TaskRecord, firstPassAccepted: boolean, candidateCommit?: string): Promise<void> {
    const ws = this.#leadWorker(task.taskRef);
    if (!ws || ws.conversationId === null) return;
    const check = this.ledger.listTaskChecks({ taskRef: task.taskRef }).find(
      (entry) => entry.status !== "running" && (candidateCommit === undefined || entry.candidateCommit === candidateCommit),
    );
    await this.#recordOutcome({
      ws,
      firstPassAccepted,
      checkOutcome: check ? (check.status as CheckOutcomeKind) : "unchecked",
      sampleKey: `task-lead:${task.taskRef}`,
      requireUsage: true,
    });
  }

  async #recordOutcome(input: {
    readonly ws: WorkerSessionRecord | undefined;
    readonly sampleKey: string;
    readonly firstPassAccepted?: boolean | null;
    readonly checkOutcome?: CheckOutcomeKind | null;
    /** Per-check samples carry no usage of their own. */
    readonly countUsage?: boolean;
    readonly modelProvider?: string | null;
    readonly modelId?: string | null;
    readonly requireUsage?: boolean;
  }): Promise<void> {
    const { ws } = input;
    const provider = input.modelProvider === undefined ? ws?.modelProvider : input.modelProvider;
    const modelId = input.modelId === undefined ? ws?.modelId : input.modelId;
    if (!ws || !provider || !modelId || !isWorkerRole(ws.role)) return;
    const role = ws.role;
    try {
      let model: ModelRef = { provider, modelId };
      let key = JSON.stringify([model.provider, model.modelId]);
      const sample = {
        role,
        scopeRef: ws.scope,
        taskRef: ws.scope.startsWith("task:") ? ws.scope : null,
        workerRef: ws.workerRef,
        privacyTier: ws.privacyTier,
      };
      const usage = input.countUsage === false ? undefined : await this.#conversationUsage(ws.conversationId);
      if (input.requireUsage && !usage?.size) return;
      // The verdict belongs to the model that last actually ran (usage is ordered by each model's latest use), not the
      // one saved on the worker: a later turn on it may have been denied or failed before any request, even when it
      // ran earlier in the conversation. Every other model's usage is kept in its own sample below.
      const lastRan = usage?.size ? [...usage.values()].at(-1)!.model : undefined;
      if (lastRan) {
        model = lastRan;
        key = JSON.stringify([model.provider, model.modelId]);
      }
      const samples: RoleOutcomeInput[] = [{
        ...sample,
        ...model,
        firstPassAccepted: input.firstPassAccepted ?? null,
        checkOutcome: input.checkOutcome ?? null,
        ...(usage
          ? this.models.estimateCost(model, usage.get(key)?.usage ?? { input: 0, output: 0 })
          : { costUsd: null, unpricedTokens: 0, inputTokens: 0, outputTokens: 0 }),
        sampleKey: input.sampleKey,
      }];
      usage?.delete(key);
      for (const [earlierKey, earlier] of usage ?? []) {
        samples.push({
          ...sample,
          ...earlier.model,
          ...this.models.estimateCost(earlier.model, earlier.usage),
          sampleKey: `${input.sampleKey}:model:${earlierKey}`,
        });
      }
      // The final sample and the earlier models' samples commit together; restart backfill keys on the final sample,
      // so a partial write would lose the earlier models' usage for good.
      this.models.recordRoleOutcomesBatch(samples);
    } catch (error) {
      warn(`failed to record the outcome ${input.sampleKey}`, error);
    }
  }

  /**
   * A finished delegated worker's sample: accepted on the first pass when it answered (an `impl` worker only once its
   * commit integrated). Cancelled workers carry no verdict.
   */
  async #recordWorkerOutcome(workerRef: string | null): Promise<void> {
    const ws = workerRef ? this.ledger.getWorkerSession(workerRef) : undefined;
    if (!ws || ws.status === "running" || (ws.role === "impl" && ws.integrationStatus === "waiting")) return;
    const sampleKey = `worker:${ws.workerRef}`;
    if (this.ledger.hasRoleOutcomeSample(sampleKey)) return;
    const firstPassAccepted = ws.status === "cancelled"
      ? null
      : ws.status === "answered" && (ws.role !== "impl" || ws.integrationStatus === "integrated");
    await this.#recordOutcome({ ws, firstPassAccepted, sampleKey });
  }

  #leadWorker(taskRef: string): WorkerSessionRecord | undefined {
    const ref = this.ledger.getTask(taskRef)?.workerSessionRef;
    return ref ? this.ledger.getWorkerSession(ref) : undefined;
  }

  /**
   * Model and effort overrides for `role`: a delegation unit's own settings first, then the task's pre-start role
   * settings; anything left unset falls through to the owner's role defaults.
   */
  #roleSelection(
    role: WorkerRole,
    task: TaskRecord | undefined,
    scopeRef: string,
    unit?: Pick<DelegateUnitInput, "model" | "reasoningEffort">,
  ) {
    const taskOverride = task?.roleOverrides?.[role];
    const model = unit?.model !== undefined ? unit.model : taskOverride?.model;
    const reasoningEffort = unit?.reasoningEffort ?? taskOverride?.reasoningEffort;
    return {
      ...(model !== undefined
        ? { model, source: unit?.model !== undefined ? `${role} delegation` : `${role} task override` }
        : {}),
      ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
      scopeRef,
    };
  }

  // -- delegation -----------------------------------------------------------------------------------------------

  #callerContext(input: DelegateInput): DelegationCaller {
    const { ledger, resolveCallerScope, cwd } = this.#runtime;
    const scope = resolveCallerScope(input.callerConversationId, false);
    const callerWs = ledger.getWorkerSessionByConversationId(input.callerConversationId);
    const task = input.callerScope.startsWith("task:") ? ledger.getTask(input.callerScope) : undefined;
    const chat = task ? undefined : ledger.getChat(input.callerScope);
    return {
      scopeRef: input.callerScope,
      privacyTier: scope?.privacyTier ?? callerWs?.privacyTier ?? "public",
      parentWorkerRef: callerWs?.workerRef ?? null,
      taskRef: task?.taskRef ?? null,
      projectRef: task?.projectRef ?? null,
      cwd: task?.worktreePath ?? chat?.cwd ?? cwd,
    };
  }

  async #delegate(input: DelegateInput): Promise<DelegateResult> {
    const callerRole = input.callerRole;
    if (callerRole !== "principal" && callerRole !== "lead") {
      throw new Error(`Role "${callerRole}" cannot delegate: delegated workers cannot delegate further.`);
    }
    if (input.units.length === 0) throw new Error("delegate requires at least one unit.");
    for (const unit of input.units) {
      if (callerRole === "principal" && unit.role !== "researcher") {
        throw new Error(`Principal may only delegate the "researcher" role (requested "${String(unit.role)}").`);
      }
      if (callerRole === "lead" && !LEAD_DELEGATE_ROLES.has(unit.role)) {
        throw new Error(`Lead may only delegate researcher, planner, reviewer or impl units (requested "${String(unit.role)}").`);
      }
      if (typeof unit.instruction !== "string" || !unit.instruction.trim()) {
        throw new Error("Each delegated unit needs a non-empty instruction.");
      }
    }
    const caller = this.#callerContext(input);
    if (caller.taskRef) {
      const liveTask = this.ledger.getTask(caller.taskRef);
      if (liveTask && pinnedLower(caller.privacyTier, liveTask.privacyTier)) {
        throw new Error(
          `Task ${liveTask.taskRef} privacy tier rose to ${liveTask.privacyTier} while this turn is pinned at ${caller.privacyTier}; finish this turn so the lead resumes on a ${liveTask.privacyTier} model before delegating.`,
        );
      }
    }
    if (input.background) {
      const [unit] = input.units;
      if (input.units.length !== 1 || unit?.role !== "researcher") {
        throw new Error("background: true supports exactly one researcher unit.");
      }
      return this.#delegateBackgroundResearcher(input, caller, unit);
    }
    const task = this.ledger.getTaskByConversationId(input.callerConversationId);
    if (input.units.some((unit) => unit.role === "impl") &&
        (callerRole !== "lead" || !task || task.taskRef !== caller.scopeRef)) {
      throw new Error("Only a task lead may delegate impl workers for its task.");
    }
    const results = await Promise.all(input.units.map((unit, index) => unit.role === "impl"
      ? this.#delegateImpl(input, caller, unit, index, task!)
      : this.#runSyncWorker(input, caller, unit, index)));
    await this.emitEvents();
    return {
      kind: "completed",
      results: results.map((result) => {
        const worker = this.ledger.getWorkerSession(result.workerRef);
        return worker && this.#workerResultIsWithheld(input.callerConversationId, caller, worker)
          ? this.#withheldWorkerResult(worker)
          : result;
      }),
    };
  }

  /** The worker session of unit `index` of one `delegate` call, if an earlier attempt of that call created it. */
  #findDelegatedWorker(caller: DelegationCaller, role: string, sessionKey: string): WorkerSessionRecord | undefined {
    return this.ledger.listWorkerSessions({ scope: caller.scopeRef, role }).find((ws) => ws.sessionKey === sessionKey);
  }

  async #ensureWorkerConversation(ws: WorkerSessionRecord, role: WorkerRole, cwd: string): Promise<Conversation> {
    const { harness, toolsForRole } = this.#runtime;
    if (ws.conversationId !== null) {
      const existing = await harness.conversation(ws.conversationId as never, context);
      if (!existing) throw new Error(`Conversation ${ws.conversationId} of ${ws.workerRef} is missing.`);
      return existing;
    }
    const conv = await harness.createConversation(
      { ownership: { kind: "ownerless" }, agent: { cwd, tools: toolsForRole(role) } },
      context,
    );
    this.ledger.setWorkerSessionConversation(ws.workerRef, conv.id);
    return conv;
  }

  #assignmentPrompt(unit: DelegateUnitInput): string {
    const files = (unit.files ?? []).filter((file) => typeof file === "string" && file.trim());
    return files.length > 0
      ? `${unit.instruction.trim()}\n\nRelevant files:\n${files.map((file) => `- ${file}`).join("\n")}`
      : unit.instruction.trim();
  }

  #workerContext(ws: WorkerSessionRecord, caller: DelegationCaller): string {
    return [
      `Worker ref: ${ws.workerRef}`,
      `Assigned by: ${caller.parentWorkerRef ?? caller.scopeRef}`,
      ...(caller.taskRef ? [`Task ref: ${caller.taskRef}`] : [`Scope: ${caller.scopeRef}`]),
      ...(caller.projectRef ? [`Project: ${caller.projectRef}`] : []),
      ...(ws.label ? [`Label: ${ws.label}`] : []),
      "Answer the assignment directly; you cannot delegate further.",
    ].join("\n");
  }

  #workerResultIsWithheld(callerConversationId: number, caller: DelegationCaller, worker: WorkerSessionRecord): boolean {
    const callerTier = this.#runtime.pinnedTurnTiers.get(callerConversationId) ?? caller.privacyTier;
    const task = caller.taskRef ? this.ledger.getTask(caller.taskRef) : undefined;
    const workerTier = worker.tierFixed ? worker.privacyTier : higherTier(worker.privacyTier, task?.privacyTier);
    return pinnedLower(callerTier, workerTier);
  }

  #withheldWorkerResult(worker: WorkerSessionRecord) {
    return {
      role: worker.role as DelegateRole,
      workerRef: worker.workerRef,
      status: "failed" as const,
      summary: WITHHELD_WORKER_RESULT,
      privacyTier: worker.privacyTier,
      modelProvider: worker.modelProvider,
      modelId: worker.modelId,
      model: worker.modelProvider && worker.modelId ? { provider: worker.modelProvider, modelId: worker.modelId } : null,
      requestedEffort: worker.requestedEffort,
      effectiveEffort: worker.effectiveEffort,
      artifactRef: null,
      ...(worker.role === "impl" ? { integrationStatus: worker.integrationStatus } : {}),
    };
  }

  #delegatedWorkerResult(callerConversationId: number, caller: DelegationCaller, worker: WorkerSessionRecord): DelegateUnitResult {
    const latest = this.ledger.getWorkerSession(worker.workerRef) ?? worker;
    return this.#workerResultIsWithheld(callerConversationId, caller, latest)
      ? this.#withheldWorkerResult(latest)
      : this.#unitResultFromWorker(latest);
  }

  #unitResultFromWorker(ws: WorkerSessionRecord): DelegateUnitResult {
    return {
      workerRef: ws.workerRef,
      role: ws.role as DelegateRole,
      status: ws.status,
      summary: ws.summary ?? "",
      artifactRef: ws.artifactRef,
      model: ws.modelProvider && ws.modelId ? { provider: ws.modelProvider, modelId: ws.modelId } : null,
      requestedEffort: ws.requestedEffort,
      effectiveEffort: ws.effectiveEffort,
      ...(ws.role === "impl"
        ? { integrationStatus: ws.integrationStatus, conflictingFiles: ws.conflictFiles ?? [], commit: ws.headCommit }
        : {}),
      ...(ws.status === "failed" || ws.status === "cancelled" ? { error: ws.summary ?? ws.status } : {}),
    };
  }

  #isAnyImplRunningForTask(taskRef: string): boolean {
    return this.#manualIntegrations.has(taskRef) || (this.#implSlots.get(taskRef)?.active ?? 0) > 0 ||
      this.ledger.listWorkerSessions({ scope: taskRef, role: "impl" }).some(
        (ws) => ws.status === "running" || ws.integrationStatus === "waiting",
      );
  }

  #drainImplSlots(taskRef: string): void {
    const slots = this.#implSlots.get(taskRef);
    if (!slots) return;
    const limit = this.models.getSettings().maxConcurrentImplPerTask ?? DEFAULT_MAX_CONCURRENT_IMPL;
    while (slots.active < limit && slots.queued.length) {
      const next = slots.queued.shift()!;
      if (this.ledger.getWorkerSession(next.workerRef)?.status !== "running") {
        next.start(false);
        continue;
      }
      slots.active++;
      this.ledger.raiseTaskPeakConcurrentImpl(taskRef, slots.active);
      next.start(true);
    }
    if (!slots.active && !slots.queued.length) this.#implSlots.delete(taskRef);
  }

  async #delegateImpl(
    input: DelegateInput, caller: DelegationCaller, unit: DelegateUnitInput, index: number, task: TaskRecord,
  ): Promise<DelegateUnitResult> {
    const sessionKey = `delegate:${input.callerConversationId}:${input.callerToolCallId}:${index}`;
    const ws = this.#findDelegatedWorker(caller, "impl", sessionKey) ?? this.ledger.getOrCreateWorkerSession({
      scope: task.taskRef,
      role: "impl",
      sessionKey,
      privacyTier: task.privacyTier,
      parentWorkerRef: caller.parentWorkerRef,
      status: "running",
      label: unit.label?.trim() || `impl: ${firstLine(unit.instruction)}`,
    });
    const result = () => this.#delegatedWorkerResult(input.callerConversationId, caller, ws);
    const existingRun = this.#implRuns.get(ws.workerRef);
    if (existingRun) {
      await existingRun;
      return result();
    }
    if (ws.status !== "running") {
      if (ws.integrationStatus === "waiting") await this.#integrateTaskQueue(task.taskRef);
      await this.#recordWorkerOutcome(ws.workerRef);
      return result();
    }
    if (!this.#canRunImpl(task.taskRef)) {
      this.#cancelImpl(ws, "task stopped");
      return result();
    }

    const slots = this.#implSlots.get(task.taskRef) ?? { active: 0, queued: [] };
    this.#implSlots.set(task.taskRef, slots);
    const ready = new Promise<boolean>((start) => slots.queued.push({ workerRef: ws.workerRef, start }));
    const run = ready.then(async (acquired) => {
      try {
        if (acquired && this.ledger.getWorkerSession(ws.workerRef)?.status === "running") {
          await this.#runImplWorker(task, ws, input.callerConversationId, caller, unit);
        }
        if (this.ledger.getWorkerSession(ws.workerRef)?.integrationStatus === "waiting") {
          await this.#integrateTaskQueue(task.taskRef);
        }
        await this.#recordWorkerOutcome(ws.workerRef);
      } finally {
        this.#implRuns.delete(ws.workerRef);
        if (acquired) slots.active--;
        this.#drainImplSlots(task.taskRef);
      }
    });
    this.#implRuns.set(ws.workerRef, run);
    this.#drainImplSlots(task.taskRef);
    await run;
    return result();
  }

  #canRunImpl(taskRef: string): boolean {
    const status = this.ledger.getTask(taskRef)?.status;
    return status === "running" || status === "waiting_owner";
  }

  #cancelImpl(ws: WorkerSessionRecord, reason: string): WorkerSessionRecord {
    return this.ledger.updateWorkerSession(ws.workerRef, {
      status: "cancelled", integrationStatus: "not_integrated", summary: `Stopped: ${reason}`,
    });
  }

  async #stopWorkerShellJobs(taskRef: string, conversationId: number): Promise<void> {
    for (const job of this.ledger.listJobs({ scopeRef: taskRef, kind: "shell", status: "running" })) {
      if (job.originConversationId === conversationId) {
        await this.#runtime.jobManager.cancelJob(job.jobRef, "worker_finished");
      }
    }
  }

  async #runImplWorker(
    task: TaskRecord, ws: WorkerSessionRecord, callerConversationId: number, caller: DelegationCaller, unit: DelegateUnitInput,
  ) {
    const { ledger, active, pinnedTurnTiers, artifacts } = this.#runtime;
    const stillRunning = () => ledger.getWorkerSession(ws.workerRef)?.status === "running" && this.#canRunImpl(task.taskRef);
    const resultIsWithheld = () =>
      this.#workerResultIsWithheld(callerConversationId, caller, ledger.getWorkerSession(ws.workerRef) ?? ws);
    const taskState = ledger.getTask(task.taskRef) ?? task;
    let conv: Conversation | undefined;
    let failure: string | undefined;
    let answer = "";
    let artifactRef: string | null = null;
    let headCommit: string | null = null;
    try {
      const resolution = await this.models.resolveModelForRole(
        "impl", taskState.privacyTier, this.#roleSelection("impl", taskState, ws.scope, unit),
      );
      if (!resolution.ok) {
        ledger.appendEvent({
          type: "model.denied", ref: ws.workerRef,
          data: { scope: ws.scope, role: "impl", code: resolution.code, reason: resolution.message,
            requiredTier: taskState.privacyTier, settingsPath: resolution.settingsPath },
        });
        throw new Error(describeResolutionFailure(resolution));
      }
      ledger.updateWorkerSession(ws.workerRef, {
        modelProvider: resolution.modelRef.provider, modelId: resolution.modelRef.modelId,
        requestedEffort: resolution.requestedEffort, effectiveEffort: resolution.effectiveEffort,
        selectionReason: resolution.selectionReason,
      });
      const allocation = await this.enqueueScope(`impl:${task.taskRef}`, async () => {
        if (!stillRunning()) return;
        if (!task.branch || !task.worktreePath) throw new Error("The task has no worktree for implementation.");
        // Preserve any edits the lead made before delegation, since integration syncs the task worktree to HEAD.
        if (task.conversationId !== null) {
          await this.#runtime.waitForLeadWrites(task.conversationId);
          await this.#stopWorkerShellJobs(task.taskRef, task.conversationId);
        }
        if (!stillRunning()) return;
        await this.#freezeCandidate(task);
        if (!stillRunning()) return;
        const allocated = await this.projects.allocateImplWorktree(task.projectRef, task.taskRef, ws.workerRef, task.branch);
        ledger.updateWorkerSession(ws.workerRef, {
          worktreePath: allocated.worktreePath, branch: allocated.branch, baseCommit: allocated.baseCommit,
        });
        return allocated;
      });
      if (!allocation || !stillRunning()) return;
      conv = await this.#ensureWorkerConversation(ws, "impl", allocation.worktreePath);
      if (!stillRunning()) return;
      ledger.recordCommand({
        id: ws.workerRef, scope: ws.scope, type: "worker.impl", payload: { instruction: unit.instruction, privacyTier: taskState.privacyTier },
        expectedVersion: null, ref: ws.workerRef,
      });
      ledger.markDispatched(ws.scope, ws.workerRef, ws.workerRef, undefined, taskState.privacyTier);
      active.set(conv.id, { scope: ws.scope, id: ws.workerRef, ref: ws.workerRef, privacyTier: taskState.privacyTier });
      pinnedTurnTiers.set(conv.id, taskState.privacyTier);
      await this.#prepareConversationRun(conv, {
        role: "impl", requiredTier: taskState.privacyTier, workerRef: ws.workerRef, scopeRef: ws.scope,
        projectRef: task.projectRef, resolution, writeRoot: allocation.worktreePath, forbidManagedWrites: false,
        extraContext: this.#workerContext(ws, caller),
      });
      if (!stillRunning()) return;
      const denial = await this.#validateRunModel(resolution, taskState.privacyTier, ws.workerRef, "impl",
        () => ledger.getTask(task.taskRef)?.privacyTier ?? taskState.privacyTier);
      if (denial) throw new Error(denial);
      if (!stillRunning()) return;
      const sub = await conv.submit({
        type: "input", content: this.#assignmentPrompt(unit), requestId: JSON.stringify([ws.scope, ws.workerRef]),
      }, context);
      // Cancellation can be admitted while the input submission itself is being placed.
      if (!stillRunning()) await conv.abort(context);
      const settled = await sub.wait(context);
      await conv.waitForIdle(context);
      await this.#stopWorkerShellJobs(task.taskRef, conv.id);
      if (!stillRunning()) return;
      if (settled.status !== "done") throw new Error(settled.reason || settled.status);
      if (!resultIsWithheld()) answer = this.secrets.redactText(await finalAssistantText(conv)).trim();
      if (!stillRunning()) return;
      const commit = await this.projects.commitWorktreeChanges(allocation, `${ws.workerRef}: ${firstLine(unit.instruction)}`);
      headCommit = commit.headCommit;
      ledger.updateWorkerSession(ws.workerRef, { headCommit });
      if (resultIsWithheld()) return;
      const changedFiles = await this.projects.computeImplChangedFiles(allocation);
      if (resultIsWithheld()) return;
      ledger.appendTaskActivity(task.taskRef, "impl_answered", "Recorded implementation changes.", {
        workerRef: ws.workerRef, changedFiles,
      });
      if (answer.length > INLINE_ANSWER_LIMIT) {
        artifactRef = artifacts.write({
          content: answer, scope: ws.scope, privacyTier: taskState.privacyTier,
          label: "impl answer", mediaType: "text/markdown; charset=utf-8",
        }).ref;
      }
    } catch (error) {
      failure = this.secrets.redactText(errorText(error));
    } finally {
      if (conv) {
        active.delete(conv.id);
        pinnedTurnTiers.delete(conv.id);
      }
      if (ledger.getWorkerSession(ws.workerRef)?.status === "running") {
        if (!this.#canRunImpl(task.taskRef)) {
          this.#cancelImpl(ws, "task stopped");
        } else {
          if (failure === undefined) ledger.assignNextWorkerAnswerSeq(ws.scope, ws.workerRef);
          const withheld = resultIsWithheld();
          ledger.updateWorkerSession(ws.workerRef, {
            status: failure === undefined ? "answered" : "failed",
            integrationStatus: failure === undefined ? "waiting" : "not_integrated",
            summary: withheld ? WITHHELD_WORKER_RESULT :
              failure ?? (artifactRef ? `${answer.slice(0, INLINE_ANSWER_LIMIT - 1)}…` : answer || "(no answer)"),
            artifactRef, headCommit,
          });
        }
      }
      const latest = ledger.getWorkerSession(ws.workerRef)!;
      if (ledger.getCommand(ws.scope, ws.workerRef)?.status === "dispatched") {
        const result = { status: latest.status, summary: latest.summary, artifactRef, headCommit };
        if (latest.status === "answered") ledger.completeCommand(ws.scope, ws.workerRef, ws.workerRef, result);
        else ledger.failCommand(ws.scope, ws.workerRef, ws.workerRef, result);
      }
    }
  }

  #integrateTaskQueue(taskRef: string, recovering = false): Promise<void> {
    return this.enqueueScope(`impl:${taskRef}`, async () => {
      const waiting = this.ledger
        .listWorkerSessions({ scope: taskRef, role: "impl", integrationStatus: "waiting" })
        .filter((ws) => ws.status !== "running");
      waiting.sort((a, b) => (a.answerSeq ?? Infinity) - (b.answerSeq ?? Infinity) || a.workerRef.localeCompare(b.workerRef));
      for (const ws of waiting) {
        const task = this.ledger.getTask(taskRef)!;
        if (!this.#canRunImpl(taskRef) && !(recovering && !TERMINAL_TASK_STATUSES.has(task.status))) {
          this.ledger.updateWorkerSession(ws.workerRef, { integrationStatus: "not_integrated" });
          continue;
        }
        try {
          await this.#refreshImplOverlap(task, ws);
          await this.#integrateWorkerCommit(task, ws);
        } catch (error) {
          this.ledger.updateWorkerSession(ws.workerRef, { integrationStatus: "not_integrated" });
          this.ledger.appendTaskActivity(taskRef, "impl_not_integrated", this.secrets.redactText(errorText(error)), {
            workerRef: ws.workerRef,
          });
        }
      }
    });
  }

  async #refreshImplOverlap(task: TaskRecord, ws: WorkerSessionRecord): Promise<void> {
    const ownFiles = new Set(await this.#implChangedFiles(task, ws));
    const overlap = new Set<string>();
    const peerOverlaps: Record<string, string[]> = {};
    for (const other of this.ledger.listWorkerSessions({ scope: task.taskRef, role: "impl", status: ["running", "answered"] })) {
      if (other.workerRef === ws.workerRef) continue;
      const shared: string[] = [];
      for (const file of await this.#implChangedFiles(task, other)) {
        if (ownFiles.has(file)) {
          overlap.add(file);
          shared.push(file);
        }
      }
      if (shared.length) peerOverlaps[other.workerRef] = [...new Set(shared)].sort();
    }
    const overlapFiles = [...overlap].sort();
    this.ledger.updateWorkerSession(ws.workerRef, { conflictFiles: overlapFiles.length ? overlapFiles : null });
    if (overlapFiles.length) {
      const overlapByWorker: Record<string, string[]> = { ...peerOverlaps, [ws.workerRef]: overlapFiles };
      this.ledger.appendTaskActivity(task.taskRef, "impl_overlap", "Implementation workers changed some of the same files.", {
        workerRef: ws.workerRef, overlapFiles, overlapByWorker,
      });
    }
  }

  async #implChangedFiles(task: TaskRecord, ws: WorkerSessionRecord): Promise<readonly string[]> {
    if (ws.worktreePath && ws.baseCommit && fs.existsSync(ws.worktreePath)) {
      return this.projects.computeImplChangedFiles({
        projectRef: task.projectRef, worktreePath: ws.worktreePath, baseCommit: ws.baseCommit,
      }).catch(() => []);
    }
    const recorded = this.ledger.listTaskActivity(task.taskRef).find(
      (entry) => entry.kind === "impl_answered" && entry.data?.workerRef === ws.workerRef,
    )?.data?.changedFiles;
    return Array.isArray(recorded) ? recorded.filter((file): file is string => typeof file === "string") : [];
  }

  async #integrateWorkerCommit(task: TaskRecord, ws: WorkerSessionRecord): Promise<IntegrateImplResult> {
    if (!task.branch || !task.worktreePath) throw new Error("The task worktree is unavailable.");
    const result = ws.headCommit && ws.headCommit !== ws.baseCommit
      ? await this.projects.integrateImplCommit({
        projectRef: task.projectRef, taskRef: task.taskRef, workerRef: ws.workerRef,
        taskWorktreePath: task.worktreePath, taskBranch: task.branch, implCommit: ws.headCommit,
      })
      : { integrated: true, mergedCommit: task.headCommit, conflictingFiles: [], summary: "No changes to integrate" };
    this.ledger.updateWorkerSession(ws.workerRef, {
      integrationStatus: result.integrated ? "integrated" : "not_integrated",
      conflictFiles: result.integrated ? null : result.conflictingFiles,
    });
    if (result.integrated) {
      if (result.mergedCommit) this.ledger.updateTask(task.taskRef, { headCommit: result.mergedCommit });
      if (ws.worktreePath && ws.branch) {
        try {
          await this.projects.removeTaskWorktree({
            projectRef: task.projectRef, worktreePath: ws.worktreePath, branch: ws.branch,
          }, { force: true, deleteBranch: false });
        } catch (error) {
          this.ledger.appendTaskActivity(task.taskRef, "worktree_retained", this.secrets.redactText(errorText(error)), {
            workerRef: ws.workerRef,
          });
        }
      }
    }
    this.ledger.appendTaskActivity(task.taskRef, result.integrated ? "impl_integrated" : "impl_not_integrated",
      result.conflictingFiles.length ? `${result.summary} ${result.conflictingFiles.join(", ")}` : result.summary,
      { workerRef: ws.workerRef, mergedCommit: result.mergedCommit, conflictingFiles: result.conflictingFiles });
    return {
      ok: true, workerRef: ws.workerRef, integrated: result.integrated, mergedCommit: result.mergedCommit,
      conflictingFiles: result.conflictingFiles, summary: result.summary,
    };
  }

  async #integrateImpl(input: IntegrateImplInput): Promise<IntegrateImplResult> {
    const task = this.ledger.getTaskByConversationId(input.callerConversationId);
    if (input.callerRole !== "lead" || !task || task.taskRef !== input.callerScope) {
      throw new Error("Only the lead of this task may integrate its impl worker.");
    }
    const assertIdle = () => {
      if (this.#isAnyImplRunningForTask(task.taskRef)) {
        throw new Error("Wait for all impl workers to finish before calling integrate_impl.");
      }
    };
    const callerTier = this.#runtime.pinnedTurnTiers.get(input.callerConversationId) ?? task.privacyTier;
    const checkPrivacy = (current: TaskRecord, worker: WorkerSessionRecord | undefined) => {
      if (worker?.role !== "impl" || worker.scope !== task.taskRef) throw new Error("Unknown impl worker for this task.");
      const requiredTier = higherTier(current.privacyTier, worker.privacyTier);
      if (pinnedLower(callerTier, requiredTier)) {
        throw new Error(
          `Cannot integrate ${input.workerRef}: task or worker requires ${requiredTier} while this lead turn is pinned at ${callerTier}. Finish this turn so the lead resumes at ${requiredTier}.`,
        );
      }
      return worker;
    };
    checkPrivacy(task, this.ledger.getWorkerSession(input.workerRef));
    assertIdle();
    return this.enqueueScope(`impl:${task.taskRef}`, async () => {
      const current = this.#requireTask(task.taskRef);
      let ws = checkPrivacy(current, this.ledger.getWorkerSession(input.workerRef));
      assertIdle();
      if (ws.integrationStatus === "integrated") {
        return { ok: true, workerRef: ws.workerRef, integrated: true, mergedCommit: current.headCommit,
          conflictingFiles: [], summary: "Already integrated into task branch." };
      }
      if (TERMINAL_TASK_STATUSES.has(current.status) || !ws.branch || !current.worktreePath || !current.branch) {
        throw new Error("The worker or task has no available worktree to integrate.");
      }
      this.#manualIntegrations.add(task.taskRef);
      let integrationStarted = false;
      try {
        await this.#runtime.waitForLeadWrites(input.callerConversationId);
        await this.#stopWorkerShellJobs(task.taskRef, input.callerConversationId);
        if (ws.worktreePath && fs.existsSync(ws.worktreePath)) {
          const commit = await this.projects.commitWorktreeChanges(
            { projectRef: current.projectRef, worktreePath: ws.worktreePath }, `${ws.workerRef}: remaining implementation changes`,
          );
          ws = this.ledger.updateWorkerSession(ws.workerRef, { headCommit: commit.headCommit });
        }
        await this.#freezeCandidate(current);
        const latestTask = this.#requireTask(task.taskRef);
        ws = checkPrivacy(latestTask, this.ledger.getWorkerSession(ws.workerRef));
        // Persist recovery intent before mutating task branch refs so restart reconciliation finishes cleanly.
        ws = this.ledger.updateWorkerSession(ws.workerRef, { integrationStatus: "waiting" });
        integrationStarted = true;
        const result = await this.#integrateWorkerCommit(latestTask, ws);
        await this.emitEvents();
        const afterTask = this.#requireTask(task.taskRef);
        const afterWs = this.ledger.getWorkerSession(ws.workerRef);
        const requiredTier = higherTier(afterTask.privacyTier, afterWs?.privacyTier);
        if (pinnedLower(callerTier, requiredTier)) {
          throw new Error(`Integration result withheld: task or worker requires ${requiredTier} while this lead turn is pinned at ${callerTier}.`);
        }
        return result;
      } catch (error) {
        if (integrationStarted && this.ledger.getWorkerSession(ws.workerRef)?.integrationStatus === "waiting") {
          this.ledger.updateWorkerSession(ws.workerRef, { integrationStatus: "not_integrated" });
        }
        throw error;
      } finally {
        this.#manualIntegrations.delete(task.taskRef);
      }
    });
  }

  /** Run one synchronous worker to its answer; a replayed `delegate` call reattaches to the worker it created. */
  async #runSyncWorker(
    input: DelegateInput,
    caller: DelegationCaller,
    unit: DelegateUnitInput,
    index: number,
  ): Promise<DelegateUnitResult> {
    const { ledger, modelManager, secretStore, artifacts } = this.#runtime;
    const role = unit.role;
    const sessionKey = `delegate:${input.callerConversationId}:${input.callerToolCallId}:${index}`;
    const label = unit.label?.trim() || `${role}: ${firstLine(unit.instruction)}`;
    let ws =
      this.#findDelegatedWorker(caller, role, sessionKey) ??
      ledger.getOrCreateWorkerSession({
        scope: caller.scopeRef,
        role,
        sessionKey,
        privacyTier: caller.privacyTier,
        tierFixed: role === "researcher",
        parentWorkerRef: caller.parentWorkerRef,
        status: "running",
        label,
      });
    const result = (worker = ws) => this.#delegatedWorkerResult(input.callerConversationId, caller, worker);
    if (ws.status !== "running") {
      await this.#recordWorkerOutcome(ws.workerRef);
      return result();
    }

    const requiredTier = ws.tierFixed ? ws.privacyTier : higherTier(ws.privacyTier, caller.privacyTier);
    const callerTask = caller.taskRef ? ledger.getTask(caller.taskRef) : undefined;
    const resolution = await modelManager.resolveModelForRole(
      role, requiredTier, this.#roleSelection(role, callerTask, caller.scopeRef, unit),
    );
    if (!resolution.ok) {
      const error = describeResolutionFailure(resolution);
      ledger.appendEvent({
        type: "model.denied",
        ref: ws.workerRef,
        data: { scope: caller.scopeRef, role, code: resolution.code, reason: resolution.message, requiredTier, settingsPath: resolution.settingsPath },
      });
      ws = ledger.updateWorkerSession(ws.workerRef, { status: "failed", summary: error });
      return result();
    }

    let text = "";
    let failure: string | undefined;
    let conv: Conversation | undefined;
    try {
      conv = await this.#ensureWorkerConversation(ws, role, caller.cwd);
      this.#runtime.pinnedTurnTiers.set(conv.id, requiredTier);
      await this.#prepareConversationRun(conv, {
        role,
        requiredTier,
        tierFixed: ws.tierFixed,
        workerRef: ws.workerRef,
        scopeRef: caller.scopeRef,
        projectRef: caller.projectRef,
        forbidManagedWrites: true,
        resolution,
        extraContext: this.#workerContext(ws, caller),
      });
      const denial = await this.#validateRunModel(resolution, requiredTier, ws.workerRef, role,
        () => ws.tierFixed ? requiredTier : higherTier(requiredTier, refTier(ledger, caller.scopeRef)));
      if (denial) throw new Error(denial);
      const current = ledger.getWorkerSession(ws.workerRef);
      if (current?.status !== "running") return result(current);
      const sub = await conv.submit(
        { type: "input", content: this.#assignmentPrompt(unit), requestId: JSON.stringify([ws.workerRef, "assignment"]) },
        context,
      );
      const settled = await sub.wait(context);
      text = await finalAssistantText(conv);
      if (settled.status !== "done") failure = settled.reason || settled.status;
    } catch (error) {
      failure = errorText(error);
    } finally {
      if (conv) this.#runtime.pinnedTurnTiers.delete(conv.id);
    }

    const latest = ledger.getWorkerSession(ws.workerRef);
    // Cancelled (task paused or cancelled) while it ran: that status stands.
    if (!latest || latest.status !== "running") return result(latest);

    const answer = secretStore.redactText(text).trim();
    let artifactRef: string | null = null;
    if (answer.length > INLINE_ANSWER_LIMIT) {
      artifactRef = artifacts.write({
        content: answer,
        scope: caller.scopeRef,
        privacyTier: latest.privacyTier,
        label: `${role} answer`,
        mediaType: "text/markdown; charset=utf-8",
      }).ref;
    }
    const summary =
      failure === undefined
        ? artifactRef
          ? `${answer.slice(0, INLINE_ANSWER_LIMIT - 1)}…`
          : answer || "(no answer)"
        : `${role} failed: ${secretStore.redactText(failure)}`;
    ws = ledger.updateWorkerSession(ws.workerRef, {
      status: failure === undefined ? "answered" : "failed",
      summary,
      artifactRef,
    });
    await this.#recordWorkerOutcome(ws.workerRef);
    if (caller.taskRef) {
      ledger.appendTaskActivity(caller.taskRef, "worker_finished", `${role} ${ws.status}: ${summarize(summary, 200)}`, {
        workerRef: ws.workerRef,
        role,
        status: ws.status,
        artifactRef,
      });
    }
    return result();
  }

  #backgroundedResult(job: JobRecord): DelegateResult {
    const workerRef = job.workerRef ?? "";
    return {
      kind: "backgrounded",
      jobRef: job.jobRef,
      workerRef,
      role: "researcher",
      privacyTier: job.privacyTier,
      message:
        `Researcher ${workerRef} is running in the background as ${job.jobRef} (fixed ${job.privacyTier} tier). ` +
        "Its summary and full-output artifact ref arrive in this conversation as one job update; do not poll for it.",
    };
  }

  async #delegateBackgroundResearcher(
    input: DelegateInput,
    caller: DelegationCaller,
    unit: DelegateUnitInput,
  ): Promise<DelegateResult> {
    const { ledger, modelManager } = this.#runtime;
    const existingJob = ledger.getJobByOriginToolCall(input.callerConversationId, input.callerToolCallId);
    if (existingJob?.kind === "researcher") {
      if (existingJob.status === "running") void this.#watchResearcherJob(existingJob.jobRef);
      return this.#backgroundedResult(existingJob);
    }

    const sessionKey = `delegate:${input.callerConversationId}:${input.callerToolCallId}:0`;
    let ws = this.#findDelegatedWorker(caller, "researcher", sessionKey);
    // The tier is snapshotted now and never rises, even if the parent conversation is raised later.
    const fixedTier = ws?.privacyTier ?? caller.privacyTier;
    const label = unit.label?.trim() || `researcher: ${firstLine(unit.instruction)}`;
    const callerTask = caller.taskRef ? ledger.getTask(caller.taskRef) : undefined;
    const resolution = await modelManager.resolveModelForRole(
      "researcher", fixedTier, this.#roleSelection("researcher", callerTask, caller.scopeRef, unit),
    );
    if (!resolution.ok) {
      ledger.appendEvent({
        type: "model.denied",
        ref: caller.scopeRef,
        data: {
          scope: caller.scopeRef,
          role: "researcher",
          code: resolution.code,
          reason: resolution.message,
          requiredTier: fixedTier,
          settingsPath: resolution.settingsPath,
        },
      });
      if (ws?.status === "running") ledger.updateWorkerSession(ws.workerRef, { status: "failed", summary: describeResolutionFailure(resolution) });
      await this.emitEvents();
      throw new Error(describeResolutionFailure(resolution));
    }

    ws ??= ledger.getOrCreateWorkerSession({
      scope: caller.scopeRef,
      role: "researcher",
      sessionKey,
      privacyTier: fixedTier,
      tierFixed: true,
      parentWorkerRef: caller.parentWorkerRef,
      status: "running",
      label,
    });
    const conv = await this.#ensureWorkerConversation(ws, "researcher", caller.cwd);
    await this.#prepareConversationRun(conv, {
      role: "researcher",
      requiredTier: fixedTier,
      tierFixed: true,
      workerRef: ws.workerRef,
      scopeRef: caller.scopeRef,
      projectRef: caller.projectRef,
      forbidManagedWrites: true,
      resolution,
      extraContext: this.#workerContext(ws, caller),
    });
    const denial = await this.#validateRunModel(resolution, fixedTier, ws.workerRef, "researcher");
    if (denial) {
      if (ledger.getWorkerSession(ws.workerRef)?.status === "running") {
        ledger.updateWorkerSession(ws.workerRef, { status: "failed", summary: denial });
      }
      await this.emitEvents();
      throw new Error(denial);
    }
    if (ledger.getWorkerSession(ws.workerRef)?.status !== "running") throw new Error("Researcher assignment was cancelled.");
    const prompt = this.#assignmentPrompt(unit);
    const job = ledger.createJob({
      kind: "researcher",
      scopeRef: caller.scopeRef,
      originConversationId: input.callerConversationId,
      originToolCallId: input.callerToolCallId,
      workerRef: ws.workerRef,
      privacyTier: fixedTier,
      label,
      command: prompt,
      cwd: caller.cwd,
      metadata: {
        role: "researcher",
        conversationId: conv.id,
        parentConversationId: input.callerConversationId,
        startedAtMs: Date.now(),
      },
    });
    if (caller.taskRef) {
      ledger.appendTaskActivity(caller.taskRef, "job_started", `Background researcher started: ${label}`, {
        jobRef: job.jobRef,
        workerRef: ws.workerRef,
      });
    }
    // Admit the assignment now (the watcher's resubmission with the same request id finds it); never await the run.
    await conv.submit({ type: "input", content: prompt, requestId: JSON.stringify([ws.workerRef, "assignment"]) }, context);
    void this.#watchResearcherJob(job.jobRef);
    await this.emitEvents();
    return this.#backgroundedResult(job);
  }

  // -- background researcher jobs -------------------------------------------------------------------------------

  #watchResearcherJob(jobRef: string): Promise<void> {
    const existing = this.#jobWatchers.get(jobRef);
    if (existing) return existing;
    const watcher: Promise<void> = this.#runResearcherWatch(jobRef)
      .catch((error: unknown) => {
        if (!this.#closing) warn(`researcher job ${jobRef} watcher failed`, error);
      })
      .finally(() => {
        if (this.#jobWatchers.get(jobRef) === watcher) this.#jobWatchers.delete(jobRef);
      });
    this.#jobWatchers.set(jobRef, watcher);
    return watcher;
  }

  async #runResearcherWatch(jobRef: string): Promise<void> {
    const { ledger, harness } = this.#runtime;
    const job = ledger.getJob(jobRef);
    if (!job) return;
    if (job.status !== "running") {
      if (!job.delivered) await this.#deliverJobUpdateOnce(jobRef);
      return;
    }
    const ws = job.workerRef ? ledger.getWorkerSession(job.workerRef) : undefined;
    const conv = ws?.conversationId != null ? await harness.conversation(ws.conversationId as never, context) : undefined;
    if (!ws || !conv) {
      await this.#finishResearcherJob(jobRef, { ok: false, text: "", errorMessage: "Researcher worker conversation is missing." });
      return;
    }

    let text = "";
    let errorMessage: string | undefined;
    try {
      // The same request id returns the submission admitted earlier (also after a restart) instead of a second one.
      const sub = await conv.submit(
        { type: "input", content: job.command ?? "", requestId: JSON.stringify([ws.workerRef, "assignment"]) },
        context,
      );
      const settled = await sub.wait(context);
      if (this.#closing) return;
      text = await finalAssistantText(conv);
      if (settled.status !== "done") errorMessage = settled.reason || settled.status;
    } catch (error) {
      // Shutting down: leave the job running so the next start resumes it.
      if (this.#closing) return;
      errorMessage = errorText(error);
    }
    if (this.#closing) return;
    await this.#finishResearcherJob(jobRef, { ok: errorMessage === undefined, text, ...(errorMessage !== undefined ? { errorMessage } : {}) });
  }

  /** Record a researcher job's result once (one artifact, one summary), then deliver its update at most once. */
  async #finishResearcherJob(
    jobRef: string,
    outcome: { readonly ok: boolean; readonly text: string; readonly errorMessage?: string },
  ): Promise<void> {
    const { ledger, artifacts, secretStore } = this.#runtime;
    const job = ledger.getJob(jobRef);
    if (!job) return;
    if (job.status === "running") {
      const answer = secretStore.redactText(outcome.text).trim();
      const errorMessage = outcome.errorMessage !== undefined ? secretStore.redactText(outcome.errorMessage) : null;
      const artifactRef =
        outcome.ok || answer
          ? artifacts.write({
              content: answer || "(The researcher finished without an answer.)",
              scope: job.scopeRef,
              privacyTier: job.privacyTier,
              label: `researcher: ${job.label}`,
              mediaType: "text/markdown; charset=utf-8",
            }).ref
          : null;
      const summary = outcome.ok
        ? summarize(answer) || "The researcher finished without an answer."
        : `Researcher failed: ${summarize(errorMessage ?? "unknown error", 300)}`;
      const startedAtMs =
        typeof job.metadata?.["startedAtMs"] === "number" ? (job.metadata["startedAtMs"] as number) : Date.parse(job.startedAt);
      const completedAt = new Date().toISOString();
      ledger.updateJob(jobRef, {
        status: outcome.ok ? "completed" : "failed",
        summary,
        artifactRef,
        boundedOutput: answer ? answer.slice(0, 4000) : null,
        durationMs: Number.isFinite(startedAtMs) ? Math.max(0, Date.now() - startedAtMs) : null,
        completedAt,
        metadata: { ...(job.metadata ?? {}), errorMessage },
      });
      const ws = job.workerRef ? ledger.getWorkerSession(job.workerRef) : undefined;
      if (ws?.status === "running") {
        ledger.updateWorkerSession(ws.workerRef, {
          status: outcome.ok ? "answered" : "failed",
          summary,
          artifactRef,
          completedAt,
        });
      }
      await this.#recordWorkerOutcome(job.workerRef);
    }
    await this.#deliverJobUpdateOnce(jobRef);
    await this.emitEvents();
  }

  /** On restart, before scheduling resumes: finish aborting researcher jobs marked cancelled before a crash. */
  async #abortCancelledResearcherJobs(convsToAbort: Set<Conversation>): Promise<void> {
    const { ledger, harness } = this.#runtime;
    for (const job of ledger.listJobs({ kind: "researcher", status: "cancelled" })) {
      const ws = job.workerRef ? ledger.getWorkerSession(job.workerRef) : undefined;
      if (!ws) continue;
      if (ws.status === "running") {
        const reason = typeof job.metadata?.["reason"] === "string" ? (job.metadata["reason"] as string) : "cancelled";
        ledger.updateWorkerSession(ws.workerRef, {
          status: "cancelled",
          summary: `Cancelled: ${reason}`,
          completedAt: job.completedAt ?? new Date().toISOString(),
        });
      }
      if (ws.conversationId !== null) {
        try {
          const conv = await harness.conversation(ws.conversationId as never, context);
          if (conv) convsToAbort.add(conv);
        } catch (error) {
          warn(`failed to find cancelled researcher conversation ${ws.workerRef}`, error);
        }
      }
    }
  }

  /** On restart, before scheduling resumes: fail running researchers whose configured model is no longer eligible. */
  async #failIneligibleResearcherJobs(convsToAbort: Set<Conversation>): Promise<void> {
    const { ledger, modelManager, harness } = this.#runtime;
    for (const job of ledger.listJobs({ kind: "researcher", status: "running" })) {
      const ws = job.workerRef ? ledger.getWorkerSession(job.workerRef) : undefined;
      if (!ws) continue; // The watcher fails it.
      const configured = ws.modelProvider && ws.modelId ? { provider: ws.modelProvider, modelId: ws.modelId } : undefined;
      const resolution = await modelManager.resolveModelForRole("researcher", ws.privacyTier, {
        ...(configured ? { model: configured } : {}),
        ...(ws.requestedEffort ? { reasoningEffort: ws.requestedEffort } : {}),
      });
      if (resolution.ok) continue;
      if (ws.conversationId !== null) {
        try {
          const conv = await harness.conversation(ws.conversationId as never, context);
          if (conv) convsToAbort.add(conv);
        } catch (error) {
          warn(`failed to find ineligible researcher conversation ${ws.workerRef}`, error);
        }
      }
      ledger.appendEvent({
        type: "model.denied",
        ref: job.jobRef,
        data: {
          scope: job.scopeRef,
          role: "researcher",
          code: resolution.code,
          reason: resolution.message,
          requiredTier: resolution.requiredTier,
          settingsPath: resolution.settingsPath,
        },
      });
      const errorMessage = describeResolutionFailure(resolution);
      const completedAt = new Date().toISOString();
      ledger.updateJob(job.jobRef, {
        status: "failed",
        summary: `Researcher failed: ${errorMessage}`,
        completedAt,
        metadata: { ...(job.metadata ?? {}), errorMessage, failedOnRestart: true },
      });
      if (ws.status === "running") ledger.updateWorkerSession(ws.workerRef, { status: "failed", summary: errorMessage, completedAt });
    }
  }

  /** After a restart: reattach running researchers (without awaiting them) and deliver finished, undelivered ones. */
  async #reconcileResearcherJobs(): Promise<void> {
    for (const job of this.ledger.listJobs({ kind: "researcher" })) {
      if (job.status === "running") void this.#watchResearcherJob(job.jobRef);
      else if (!job.delivered) await this.#deliverJobUpdateOnce(job.jobRef);
    }
    await this.emitEvents();
  }

  /**
   * Wait until owner-facing conversations are idle. A conversation parked on an open question (an `ask_owner` call
   * waiting for the owner, including one the resumed run asks while this waits) is never idle until the owner answers,
   * which needs the host this wait belongs to; it counts as settled so `NeulHost.open()` cannot deadlock.
   */
  async #waitForForegroundIdle(): Promise<void> {
    const { harness, root } = this.#runtime;
    const parkedScopes = new Set<string>();
    const parkedWaiters = new Map<string, Set<() => void>>();
    const listener = (scopes: ReadonlySet<string>) => {
      for (const scope of scopes) {
        parkedScopes.add(scope);
        for (const settle of parkedWaiters.get(scope) ?? []) settle();
      }
    };
    this.#questionListeners.add(listener);
    try {
      for (const dec of this.ledger.listDecisions({ kind: "question", status: "open" })) {
        parkedScopes.add(dec.commandScope);
        parkedScopes.add(dec.subjectRef);
      }
      const scopesById = new Map<number, string>();
      scopesById.set(root.id, this.session.chatRef);
      for (const chat of this.ledger.listChats({ includeArchived: true })) scopesById.set(chat.conversationId, chat.chatRef);
      for (const task of this.ledger.listTasks()) {
        if (task.conversationId !== null) scopesById.set(task.conversationId, task.taskRef);
      }
      await Promise.all(
        [...scopesById].map(async ([id, scope]) => {
          if (parkedScopes.has(scope)) return;
          const conv = id === root.id ? root : await harness.conversation(id as never, context);
          if (!conv || parkedScopes.has(scope)) return;
          let settleParked!: () => void;
          const parked = new Promise<void>((resolve) => {
            settleParked = resolve;
          });
          const waiters = parkedWaiters.get(scope) ?? new Set<() => void>();
          waiters.add(settleParked);
          parkedWaiters.set(scope, waiters);
          try {
            await Promise.race([conv.waitForIdle(context), parked]);
          } finally {
            waiters.delete(settleParked);
          }
        }),
      );
    } finally {
      this.#questionListeners.delete(listener);
    }
  }

  /** Deliver a finished job (shell or researcher) at most once; the ledger's `delivered` flag is the guard. */
  async #deliverJobUpdateOnce(jobRef: string): Promise<boolean> {
    try {
      return await this.#runtime.jobManager.deliverJobUpdateOnce(jobRef);
    } catch (error) {
      // It stays undelivered; the next restart delivers it.
      warn(`failed to deliver job ${jobRef}`, error);
      return false;
    }
  }

  /**
   * Append one `neul.job_update` entry to the job's origin conversation (a passive write: the parent sees it on its
   * next model request without a new run being started) and record one owner notification. The stable request id and
   * the notification's entity key make a redelivery after a crash idempotent.
   */
  async #deliverJobUpdate(job: JobRecord): Promise<void> {
    const { ledger, harness, secretStore, pinnedTurnTiers } = this.#runtime;
    const originId = job.originConversationId;
    const conv = originId === null ? undefined : await harness.conversation(originId as never, context);
    const raw = jobUpdatePayload(job, new Date().toISOString());
    const payload: JobUpdatePayload = {
      ...raw,
      label: secretStore.redactText(raw.label),
      summary: raw.summary === null ? null : secretStore.redactText(raw.summary),
      errorMessage: raw.errorMessage === null ? null : secretStore.redactText(raw.errorMessage),
    };
    // Check on the conversation's commit line, after earlier submissions have finished.
    const withheldTier = conv && await conv.commit(async (tx) => {
      const liveJob = ledger.getJob(job.jobRef) ?? job;
      const worker = liveJob.workerRef === null ? undefined : ledger.getWorkerSession(liveJob.workerRef);
      const requiredTier = higherTier(liveJob.privacyTier, worker?.tierFixed ? undefined :
        ledger.getTask(liveJob.scopeRef)?.privacyTier ?? ledger.getChat(liveJob.scopeRef)?.privacyTier);
      if (pinnedLower(pinnedTurnTiers.get(conv.id), requiredTier)) return requiredTier;
      await conv.admit(tx, {
        type: "write",
        requestId: JSON.stringify([job.jobRef, "update"]),
        entry: {
          kind: JOB_UPDATE_ENTRY_KIND,
          data: { ...payload } as unknown as JsonValue,
          model: [{ role: "user", content: jobUpdateText(payload), timestamp: Date.now() }],
        },
      });
      return undefined;
    }, context);
    if (!ledger.getNotificationByEntity("job_update", job.jobRef)) {
      if (withheldTier) {
        ledger.upsertNotification({
          kind: "job_update", ref: job.jobRef, scopeRef: job.scopeRef,
          title: "Job finished",
          body: `Open the job from a ${withheldTier} context to see its result.`,
        });
        return;
      }
      const what = job.kind === "shell" ? "Shell job" : job.kind === "researcher" ? "Researcher" : "Job";
      ledger.upsertNotification({
        kind: "job_update",
        ref: job.jobRef,
        scopeRef: job.scopeRef,
        title: `${what} ${payload.status}: ${payload.label}`,
        body: payload.summary ?? payload.errorMessage ?? payload.status,
        data: { ...payload },
      });
      if (job.scopeRef.startsWith("task:") && ledger.getTask(job.scopeRef)) {
        ledger.appendTaskActivity(job.scopeRef, "job_update", `${what} ${payload.status}: ${payload.summary ?? payload.label}`, {
          ...payload,
        });
      }
    }
  }

  // -- critic watchdog ------------------------------------------------------------------------------------------

  async #transcriptExcerpt(conv: Conversation, maxChars = 8000): Promise<string> {
    const { normalized } = await readConversationEntries(conv);
    const lines: string[] = [];
    let used = 0;
    for (let i = normalized.length - 1; i >= 0 && used < maxChars; i--) {
      const message = normalized[i]!;
      const calls = message.toolCalls?.map((call) => `${call.name}(${JSON.stringify(call.arguments)})`).join(", ");
      const head =
        message.kind === "tool_result"
          ? `[tool_result ${message.toolName ?? ""}${message.isError ? " ERROR" : ""}]`
          : `[${message.kind}]`;
      let line = `${head} ${message.text}${calls ? ` calls: ${calls}` : ""}`.trim();
      if (line.length > 600) line = `${line.slice(0, 599)}…`;
      lines.push(line);
      used += line.length;
    }
    return this.#runtime.secretStore.redactText(lines.reverse().join("\n"));
  }

  async #runCritic(input: CriticRunInput): Promise<CriticRunResult> {
    const { ledger, modelManager, harness, secretStore, artifacts, cwd } = this.#runtime;
    const task = input.scopeRef.startsWith("task:") ? ledger.getTask(input.scopeRef) : undefined;
    const resolution = await modelManager.resolveModelForRole(
      "critic", input.privacyTier, this.#roleSelection("critic", task, input.scopeRef),
    );
    if (!resolution.ok) throw new Error(describeResolutionFailure(resolution));
    const target = ledger.getWorkerSession(input.targetWorkerRef);
    const chat = task ? undefined : ledger.getChat(input.scopeRef);
    const ws = ledger.getOrCreateWorkerSession({
      scope: input.scopeRef,
      role: "critic",
      sessionKey: `critic:${input.conversationId}:${crypto.randomUUID()}`,
      privacyTier: input.privacyTier,
      tierFixed: true,
      parentWorkerRef: input.targetWorkerRef,
      status: "running",
      label: `critic: ${input.signal.summary}`,
    });
    const onAbort = () => {
      void (async () => {
        const conv = ws.conversationId !== null ? await harness.conversation(ws.conversationId as never, context) : undefined;
        const current = ledger.getWorkerSession(ws.workerRef);
        const id = current?.conversationId;
        const live = conv ?? (id != null ? await harness.conversation(id as never, context) : undefined);
        await live?.abort(context);
      })().catch((error: unknown) => warn(`failed to abort critic ${ws.workerRef}`, error));
    };
    input.abortSignal.addEventListener("abort", onAbort, { once: true });
    let conv: Conversation | undefined;
    try {
      conv = await this.#ensureWorkerConversation(ws, "critic", target?.worktreePath ?? task?.worktreePath ?? chat?.cwd ?? cwd);
      this.#runtime.pinnedTurnTiers.set(conv.id, input.privacyTier);
      await this.#prepareConversationRun(conv, {
        role: "critic",
        requiredTier: input.privacyTier,
        tierFixed: true,
        workerRef: ws.workerRef,
        scopeRef: input.scopeRef,
        projectRef: task?.projectRef ?? null,
        forbidManagedWrites: true,
        resolution,
        extraContext: `Target worker: ${input.targetWorkerRef} (${input.targetRole})\nScope: ${input.scopeRef}`,
      });
      const targetConv = await harness.conversation(input.conversationId as never, context);
      const transcript = targetConv ? await this.#transcriptExcerpt(targetConv) : "(target transcript unavailable)";
      const prompt = [
        `Anomaly signal: ${input.signal.kind} — ${input.signal.summary} (count ${input.signal.count}, threshold ${input.signal.threshold}).`,
        `Details: ${JSON.stringify(input.signal.details)}`,
        `Target worker: ${input.targetWorkerRef} (role ${input.targetRole}) in ${input.scopeRef}.`,
        "",
        "<target_transcript>",
        transcript,
        "</target_transcript>",
        "",
        'Reply with one JSON object: {"action": "steer" | "advise_lead" | "pause", "message": "...", "rationale": "..."}.',
      ].join("\n");
      const denial = await this.#validateRunModel(resolution, input.privacyTier, ws.workerRef, "critic");
      if (denial) throw new Error(denial);
      const sub = await conv.submit(
        { type: "input", content: prompt, requestId: JSON.stringify([ws.workerRef, "assignment"]) },
        context,
      );
      const settled = await sub.wait(context);
      const answer = secretStore.redactText(await finalAssistantText(conv)).trim();
      if (settled.status !== "done" && !answer) throw new Error(`critic run ${settled.status}: ${settled.reason ?? ""}`.trim());
      const verdict = parseCriticVerdict(answer);
      const artifactRef =
        answer.length > INLINE_ANSWER_LIMIT
          ? artifacts.write({
              content: answer,
              scope: input.scopeRef,
              privacyTier: input.privacyTier,
              label: "critic verdict",
              mediaType: "text/markdown; charset=utf-8",
            }).ref
          : null;
      ledger.updateWorkerSession(ws.workerRef, {
        status: "answered",
        summary: summarize(`${verdict.action}: ${verdict.message}`),
        artifactRef,
      });
      await this.#recordWorkerOutcome(ws.workerRef);
      return { verdict, criticWorkerRef: ws.workerRef, artifactRef };
    } catch (error) {
      const current = ledger.getWorkerSession(ws.workerRef);
      if (current?.status === "running") ledger.updateWorkerSession(ws.workerRef, { status: "failed", summary: errorText(error) });
      await this.#recordWorkerOutcome(ws.workerRef);
      throw error;
    } finally {
      if (conv) this.#runtime.pinnedTurnTiers.delete(conv.id);
      input.abortSignal.removeEventListener("abort", onAbort);
      await this.emitEvents();
    }
  }

  #signalData(signal: AnomalySignal) {
    return { kind: signal.kind, key: signal.key, count: signal.count, threshold: signal.threshold, summary: signal.summary };
  }

  async #onCriticTriggered(worker: CriticWatchdogWorkerContext, signal: AnomalySignal): Promise<void> {
    this.ledger.appendEvent({
      type: "critic.triggered",
      ref: worker.scopeRef,
      data: { targetWorkerRef: worker.workerRef, role: worker.role, conversationId: worker.conversationId, signal: this.#signalData(signal) },
    });
    if (worker.scopeRef.startsWith("task:") && this.ledger.getTask(worker.scopeRef)) {
      this.ledger.appendTaskActivity(worker.scopeRef, "critic_triggered", `Critic triggered: ${signal.summary}`, {
        targetWorkerRef: worker.workerRef,
        signal: this.#signalData(signal),
      });
    }
    await this.emitEvents();
  }

  async #recordCriticAdvisory(advisory: CriticAdvisoryInput): Promise<void> {
    const verdict = {
      action: advisory.verdict.action,
      message: advisory.verdict.message,
      ...(advisory.verdict.rationale !== undefined ? { rationale: advisory.verdict.rationale } : {}),
    };
    this.ledger.appendEvent({
      type: "critic.completed",
      ref: advisory.scopeRef,
      data: {
        targetWorkerRef: advisory.targetWorkerRef,
        criticWorkerRef: advisory.criticWorkerRef,
        signal: this.#signalData(advisory.signal),
        verdict,
        artifactRef: advisory.artifactRef,
      },
    });
    if (advisory.scopeRef.startsWith("task:") && this.ledger.getTask(advisory.scopeRef)) {
      this.ledger.appendTaskActivity(
        advisory.scopeRef,
        "critic_advisory",
        `[critic ${verdict.action}] ${verdict.message}`,
        { targetWorkerRef: advisory.targetWorkerRef, criticWorkerRef: advisory.criticWorkerRef, verdict, artifactRef: advisory.artifactRef },
      );
    }
    await this.emitEvents();
  }

  async #submitSteer(conversationId: number, message: string, options?: { readonly requestId?: string }): Promise<unknown> {
    const conv = await this.#runtime.harness.conversation(conversationId as never, context);
    if (!conv) throw new Error(`Unknown conversation ${conversationId}`);
    return conv.submit(
      {
        type: "input",
        content: message,
        whenBusy: "steer",
        whenIdle: "reject",
        ...(options?.requestId !== undefined ? { requestId: options.requestId } : {}),
      },
      context,
    );
  }

  /**
   * A `pause` verdict: the watchdog ends the worker's run itself (no steer is queued), so this only records it. A paused
   * task stays paused for the owner; a delegated worker's lead is stopped after this returns, never from inside the
   * watchdog task (its abort would wait for the very run the watchdog is ending).
   */
  async #onCriticPause(worker: CriticWatchdogWorkerContext, signal: AnomalySignal, verdict: CriticVerdict): Promise<void> {
    const text = `Critic paused ${worker.role} ${worker.workerRef}: ${verdict.message}`;
    const task = worker.scopeRef.startsWith("task:") ? this.ledger.getTask(worker.scopeRef) : undefined;
    if (task && !["paused", "cancelled", "completed", "failed"].includes(task.status)) {
      this.ledger.updateTask(task.taskRef, { status: "paused" });
      this.ledger.appendTaskActivity(task.taskRef, "paused", text, {
        by: "critic",
        targetWorkerRef: worker.workerRef,
        signal: this.#signalData(signal),
        verdict: { action: verdict.action, message: verdict.message, rationale: verdict.rationale ?? null },
      });
      try {
        await this.#runtime.jobManager.cancelShellJobsForScope(task.taskRef, "critic_paused");
      } catch (error) {
        warn(`failed to cancel shell jobs of ${task.taskRef}`, error);
      }
      if (worker.role !== "lead" && task.conversationId !== null) {
        setImmediate(() => {
          void (async () => {
            await Promise.all([
              this.#stopTaskWorkers(task.taskRef, "critic_paused", { includeJobs: false, includeShellJobs: true }),
              this.#abortTaskLead(task),
            ]);
          })().catch((error: unknown) => {
            if (!this.#closing) warn(`failed to stop the lead of ${task.taskRef}`, error);
          });
        });
      }
    }
    this.ledger.upsertNotification({
      kind: "critic_pause",
      ref: `${worker.workerRef}#critic-pause-${crypto.randomUUID()}`,
      scopeRef: worker.scopeRef,
      title: task ? `Critic paused task: ${task.title}` : `Critic paused ${worker.role}`,
      body: verdict.rationale ? `${verdict.message}\n\n${verdict.rationale}` : verdict.message,
      data: {
        targetWorkerRef: worker.workerRef,
        role: worker.role,
        signal: this.#signalData(signal),
        verdict: { action: verdict.action, message: verdict.message, rationale: verdict.rationale ?? null },
      },
    });
    await this.emitEvents();
  }

  // -- task workers and jobs ------------------------------------------------------------------------------------

  /** Stop a task's running delegated workers and, with `includeJobs`/`includeShellJobs`, its background jobs. */
  async #stopTaskWorkers(
    taskRef: string,
    reason: string,
    options: { readonly includeJobs: boolean; readonly includeShellJobs?: boolean },
  ): Promise<void> {
    const { ledger, harness, jobManager } = this.#runtime;
    if (options.includeJobs) {
      for (const job of ledger.listJobs({ scopeRef: taskRef, status: "running" })) {
        if (job.kind === "shell") continue;
        try {
          await this.cancelJob(job.jobRef, reason);
        } catch (error) {
          warn(`failed to cancel job ${job.jobRef}`, error);
        }
      }
    }
    if (options.includeJobs || options.includeShellJobs) {
      try {
        await jobManager.cancelShellJobsForScope(taskRef, reason);
      } catch (error) {
        warn(`failed to cancel shell jobs of ${taskRef}`, error);
      }
    }
    const implWorkers = ledger.listWorkerSessions({ scope: taskRef, role: "impl" });
    const implRuns = implWorkers.flatMap((ws) => {
      const run = this.#implRuns.get(ws.workerRef);
      return run ? [run] : [];
    });
    for (const ws of implWorkers) if (ws.status === "running") this.#cancelImpl(ws, reason);
    await Promise.all(implWorkers.filter((ws) => ws.status === "running").map(async (ws) => {
      if (ws.conversationId === null) return;
      try {
        const conv = await harness.conversation(ws.conversationId as never, context);
        await conv?.abort(context, { background: true });
        await this.#stopWorkerShellJobs(taskRef, ws.conversationId);
      } catch (error) {
        warn(`failed to stop worker ${ws.workerRef}`, error);
      }
    }));
    await Promise.allSettled(implRuns);
    for (const ws of ledger.listWorkerSessions({ scope: taskRef, status: "running" })) {
      if (ws.role === "lead" || ws.role === "principal") continue;
      // A background researcher belongs to its job; pausing leaves it running.
      if (!options.includeJobs && ledger.listJobs({ scopeRef: taskRef, kind: "researcher" }).some((j) => j.workerRef === ws.workerRef)) {
        continue;
      }
      if (ledger.getWorkerSession(ws.workerRef)?.status !== "running") continue;
      ledger.updateWorkerSession(ws.workerRef, { status: "cancelled", summary: `Stopped: ${reason}` });
      if (ws.conversationId !== null) {
        try {
          const conv = await harness.conversation(ws.conversationId as never, context);
          await conv?.abort(context);
        } catch (error) {
          warn(`failed to stop worker ${ws.workerRef}`, error);
        }
      }
    }
    await this.emitEvents();
  }

  listWorkersForTask(taskRef: string): WorkerSessionRecord[] {
    return this.ledger.listWorkerSessions({ scope: taskRef }).filter((ws) => ws.role !== "lead");
  }

  getTaskDetail(taskRef: string): TaskDetail | undefined {
    const task = this.ledger.getTask(taskRef);
    if (!task) return undefined;
    const activity = this.ledger.listTaskActivity(taskRef);
    const workers = this.listWorkersForTask(taskRef);
    const implWorkerRefs = new Set<string>(workers.filter((w) => w.role === "impl").map((w) => w.workerRef));
    const overlapFiles = new Set<string>();
    const overlapByWorkerSets = new Map<string, Set<string>>();
    const addWorkerOverlap = (workerRef: string, file: string) => {
      if (implWorkerRefs.size > 0 && !implWorkerRefs.has(workerRef)) return;
      let set = overlapByWorkerSets.get(workerRef);
      if (!set) {
        set = new Set<string>();
        overlapByWorkerSets.set(workerRef, set);
      }
      set.add(file);
    };
    const fileToWorkers = new Map<string, Set<string>>();
    for (const entry of activity) {
      if (entry.kind === "impl_answered" && typeof entry.data?.workerRef === "string" && Array.isArray(entry.data?.changedFiles)) {
        const wRef = entry.data.workerRef;
        for (const file of entry.data.changedFiles) {
          if (typeof file !== "string") continue;
          let wsSet = fileToWorkers.get(file);
          if (!wsSet) {
            wsSet = new Set<string>();
            fileToWorkers.set(file, wsSet);
          }
          wsSet.add(wRef);
        }
      }
    }
    for (const entry of activity) {
      if (entry.kind !== "impl_overlap") continue;
      const files = entry.data?.overlapFiles;
      if (Array.isArray(files)) {
        for (const file of files) {
          if (typeof file !== "string") continue;
          overlapFiles.add(file);
          if (typeof entry.data?.workerRef === "string") addWorkerOverlap(entry.data.workerRef, file);
          const peers = fileToWorkers.get(file);
          if (peers) {
            for (const peerRef of peers) addWorkerOverlap(peerRef, file);
          }
        }
      }
      const perWorker = entry.data?.overlapByWorker;
      if (perWorker && typeof perWorker === "object" && !Array.isArray(perWorker)) {
        for (const [wRef, wFiles] of Object.entries(perWorker as Record<string, unknown>)) {
          if (!Array.isArray(wFiles)) continue;
          for (const file of wFiles) {
            if (typeof file !== "string") continue;
            overlapFiles.add(file);
            addWorkerOverlap(wRef, file);
          }
        }
      }
    }
    for (const [file, wSet] of fileToWorkers) {
      if (wSet.size > 1) {
        overlapFiles.add(file);
        for (const wRef of wSet) addWorkerOverlap(wRef, file);
      }
    }
    const overlapByWorker: Record<string, string[]> = {};
    for (const [wRef, files] of overlapByWorkerSets) {
      if (files.size > 0) overlapByWorker[wRef] = [...files].sort();
    }
    return {
      task,
      spend: this.getTaskSpend(taskRef),
      candidateRepoPath: this.projects.getTaskRepositoryPath(task.projectRef, taskRef),
      activity,
      instructions: this.ledger.listInstructions(taskRef),
      leadWorker: task.workerSessionRef ? (this.ledger.getWorkerSession(task.workerSessionRef) ?? null) : null,
      workers,
      jobs: this.ledger.listJobs({ scopeRef: taskRef }),
      checks: this.listTaskChecks(taskRef),
      overlapFiles: [...overlapFiles].sort(),
      overlapByWorker,
      deliveryResult: task.deliveryResult,
      peakConcurrentImpl: task.peakConcurrentImpl,
    };
  }

  async listTaskEntries(taskRef: string): Promise<TaskEntries> {
    const task = this.ledger.getTask(taskRef);
    if (!task) throw new Error(`Unknown task ${taskRef}`);

    let messages: NormalizedChatMessage[] = [];
    if (task.conversationId !== null) {
      const conv = await this.#runtime.harness.conversation(task.conversationId as never, context);
      if (!conv) throw new Error(`Conversation ${task.conversationId} missing for task ${taskRef}`);
      messages = (await readConversationEntries(conv)).normalized;
    }

    return {
      task,
      messages,
      instructions: this.ledger.listInstructions(taskRef),
      jobs: this.ledger.listJobs({ scopeRef: taskRef }),
    };
  }

  async getTaskWorkerDetail(taskRef: string, workerRef: string): Promise<WorkerDetail | undefined> {
    const task = this.ledger.getTask(taskRef);
    const ws = this.ledger.getWorkerSession(workerRef);
    if (!task || !ws || ws.scope !== taskRef) return undefined;

    let diff: TaskDiff | null = null;
    if (ws.role === "impl" && ws.worktreePath && ws.branch && ws.baseCommit) {
      const project = this.ledger.getProject(task.projectRef);
      if (project) {
        const allocation: WorktreeAllocation = {
          projectRef: task.projectRef,
          taskRef: task.taskRef,
          worktreePath: ws.worktreePath,
          branch: ws.branch,
          baseCommit: ws.baseCommit,
          baseBranch: task.branch ?? project.defaultBranch,
          objectFormat: project.objectFormat,
        };
        try {
          const workerDiff = await this.projects.computeWorktreeDiff(allocation, { includePatch: true });
          // The diff service can return a base-only comparison after the worker branch is removed.
          if (workerDiff.headCommit !== null) diff = workerDiff;
        } catch {
          // The worker's branch or Git objects may have been removed.
        }
      }
    }

    let messages: NormalizedChatMessage[] = [];
    if (ws.conversationId !== null) {
      const conv = await this.#runtime.harness.conversation(ws.conversationId as never, context);
      if (!conv) throw new Error(`Conversation ${ws.conversationId} missing for worker ${workerRef}`);
      messages = (await readConversationEntries(conv)).normalized;
    }
    const jobs = this.ledger.listJobs({ scopeRef: taskRef }).filter(
      (j) => j.workerRef === ws.workerRef || (ws.conversationId !== null && j.originConversationId === ws.conversationId),
    );
    return { worker: ws, diff, messages, jobs };
  }

  listJobs(filter?: { scopeRef?: string; status?: JobStatus; kind?: JobKind }): JobRecord[] {
    return this.ledger.listJobs({
      ...(filter?.scopeRef !== undefined ? { scopeRef: filter.scopeRef } : {}),
      ...(filter?.status !== undefined ? { status: filter.status } : {}),
      ...(filter?.kind !== undefined ? { kind: filter.kind } : {}),
    });
  }

  getJob(jobRef: string): JobRecord | undefined {
    return this.ledger.getJob(jobRef);
  }

  async #terminateCheckJob(job: JobRecord, recovering = false): Promise<void> {
    if (job.pid === null || (recovering && job.procStartTicks === null)) return;
    await this.#terminateProcessGroup(job.pid, job.pgid ?? job.pid, job.procStartTicks, {
      graceMs: this.#runtime.options.shellCancelGraceMs, strictProcCheck: recovering,
    });
  }

  /** Cancel a running job: a shell job stops its process group; a researcher job aborts its worker. Delivers once. */
  async cancelJob(jobRef: string, reason = "owner_cancelled"): Promise<JobRecord> {
    const { ledger, harness, jobManager } = this.#runtime;
    const job = ledger.getJob(jobRef);
    if (!job) throw new Error(`Unknown job ${jobRef}`);
    if (job.kind === "shell") {
      const cancelled = await jobManager.cancelJob(jobRef, reason);
      await this.emitEvents();
      return cancelled;
    }
    if (job.status !== "running") return job;
    if (job.kind === "check") {
      // The row turns `cancelled` before its process is gone: a durable guard keeps restart and isolation treating the
      // process as a live writer until its PID and process group are confirmed stopped.
      const pgid = job.pid === null ? null : job.pgid ?? job.pid;
      const cancelled = ledger.updateJob(jobRef, {
        status: "cancelled", summary: "Check cancelled.", completedAt: new Date().toISOString(),
        metadata: {
          ...job.metadata, reason,
          ...(pgid !== null ? { terminationPending: true, unverifiedLivePid: job.pid, unverifiedLivePgid: pgid } : {}),
        },
      });
      try {
        await this.#terminateCheckJob(job);
      } catch (error) {
        warn(`failed to stop check ${jobRef}`, error);
      }
      if (pgid !== null) {
        const latest = ledger.getJob(jobRef);
        if (latest?.metadata?.terminationPending === true) {
          ledger.updateJob(jobRef, { metadata: {
            ...latest.metadata, terminationPending: false,
            unverifiedLiveOrphan: !checkProcessStopped(job.pid!, pgid, job.procStartTicks),
          } });
        }
        this.#onTaskWriterSettled(job.scopeRef);
      }
      await this.emitEvents();
      return ledger.getJob(jobRef) ?? cancelled;
    }
    const startedAtMs =
      typeof job.metadata?.["startedAtMs"] === "number" ? (job.metadata["startedAtMs"] as number) : Date.parse(job.startedAt);
    const completedAt = new Date().toISOString();
    // Mark it first, so the watcher sees a final status when the aborted run settles.
    ledger.updateJob(jobRef, {
      status: "cancelled",
      summary: "cancelled",
      durationMs: Number.isFinite(startedAtMs) ? Math.max(0, Date.now() - startedAtMs) : null,
      completedAt,
      metadata: { ...(job.metadata ?? {}), reason },
    });
    const ws = job.workerRef ? ledger.getWorkerSession(job.workerRef) : undefined;
    if (ws) {
      if (ws.status === "running") ledger.updateWorkerSession(ws.workerRef, { status: "cancelled", summary: `Cancelled: ${reason}`, completedAt });
      if (ws.conversationId !== null) {
        try {
          const conv = await harness.conversation(ws.conversationId as never, context);
          await conv?.abort(context);
        } catch (error) {
          warn(`failed to abort researcher ${ws.workerRef}`, error);
        }
      }
    }
    await this.#deliverJobUpdateOnce(jobRef);
    await this.emitEvents();
    return ledger.getJob(jobRef) ?? job;
  }

  // -- role defaults and skills ---------------------------------------------------------------------------------

  async getRoleDefaults(): Promise<RoleDefaultsView> {
    const view = await this.models.getSettingsView();
    return {
      roles: view.roles,
      workerRoles: WORKER_ROLES,
      reasoningEfforts: REASONING_EFFORTS,
      availableModels: view.eligibleModels,
      catalog: view.providers,
    };
  }

  async updateRoleDefaults(
    patch: Partial<Record<WorkerRole, Partial<RoleSettingsRecord>>>,
  ): Promise<Record<WorkerRole, RoleSettingsRecord>> {
    const settings = this.models.updateRoleDefaults(patch);
    await this.emitEvents();
    return settings.roles;
  }

  listSkills(): SkillSummary[] {
    return discoverSkills(this.#runtime.skillDirectories).map((skill) => ({
      ...skill,
      description: this.#runtime.secretStore.redactText(skill.description),
    }));
  }

  /** A skill's instructions (redacted); null when absent. Throws on an invalid name. */
  getSkill(name: string): LoadedSkill | null {
    if (!isValidSkillName(name)) throw new Error(`Invalid skill name: ${JSON.stringify(name)}`);
    const skill = loadSkillFile(name, this.#runtime.skillDirectories);
    return skill
      ? {
          ...skill,
          description: this.#runtime.secretStore.redactText(skill.description),
          content: this.#runtime.secretStore.redactText(skill.content),
        }
      : null;
  }

  // -- shutdown -------------------------------------------------------------------------------------------------

  /**
   * Stop the host. Detached researcher watchers are not awaited (their jobs stay `running` and resume on the next
   * start); background shell processes are stopped unless `preserveShellProcesses` (or the host option) keeps them.
   */
  // -- self-update ---------------------------------------------------------------------------------------------------

  #neulRepoRoot(): string | null {
    return this.#runtime.options.neulRepoRoot === undefined ? DEFAULT_NEUL_REPO_ROOT : this.#runtime.options.neulRepoRoot;
  }

  /**
   * Records the running revision as known good, once the server is ready (the CLI calls this after it listens); a
   * rollback returns to the latest such revision.
   */
  async recordStartedRevision(loadedRevision?: string, loadedClean = true): Promise<void> {
    const checkout = await inspectCheckout(this.#neulRepoRoot()).catch(() => null);
    if (!checkout) return;
    // The code was loaded from a checkout with local changes: whatever HEAD says now, it is no rollback point.
    if (!loadedClean) {
      this.#runningRevision = loadedRevision ?? checkout.revision;
      return;
    }
    // The checkout moved while the server started: the code that runs is not its HEAD, so nothing is recorded.
    if (loadedRevision !== undefined && checkout.revision !== loadedRevision) {
      this.#runningRevision = loadedRevision;
      return;
    }
    this.#runningRevision = checkout.revision;
    // Started with uncommitted changes, the code that ran is not the commit: it is no rollback target.
    if (!checkout.dirty) this.ledger.recordSystemRevision("started", checkout.revision, null, checkout.branch);
  }

  /** The revision this server's code was loaded from; the checkout can move past it until a restart. */
  #runningRevision: string | null = null;

  /** The running revision, accepted changes not applied yet, and where a rollback would return to. */
  async getSelfUpdateStatus(): Promise<SelfUpdateStatus> {
    const checkout = await inspectCheckout(this.#neulRepoRoot());
    const selfProjects = this.ledger.listProjects().filter((entry) => entry.isSelfRepo);
    // Two registrations of Neul's own repository (a local path and its remote, say) would each hold accepted changes;
    // guessing one could hide the other's, so the owner keeps only one.
    const project = selfProjects.length === 1 ? selfProjects[0] : undefined;
    const unavailable = !checkout ? "Neul is not running from a Git checkout."
      : selfProjects.length === 0 ? "Neul's own repository is not registered as a project."
        : selfProjects.length > 1 ? `Neul's own repository is registered ${selfProjects.length} times (${selfProjects.map((entry) => entry.name).join(", ")}); keep one.`
          : null;
    // A failed check for updates is shown, never allowed to hide the rollback.
    let pending: Awaited<ReturnType<typeof planUpdate>> = null;
    let planError: string | null = null;
    if (checkout && project) {
      try {
        pending = await planUpdate(checkout, project, this.#acceptedSelfRevisions(project.projectRef));
      } catch (error) {
        planError = this.secrets.redactText(errorText(error));
      }
    }
    const running = this.#runningRevision;
    const restartNeeded = checkout !== null && running !== null && running !== checkout.revision &&
      needsRestart(await changedPaths(checkout.root, running, checkout.revision).catch(() => ["unknown"]));
    return {
      checkout,
      runningRevision: running,
      restartNeeded,
      selfProjectRef: project?.projectRef ?? null,
      pending,
      planError,
      lastGoodRevision: checkout ? await rollbackTarget(this.ledger, checkout) : null,
      unavailable,
    };
  }

  /**
   * Fast-forwards the running checkout to the accepted changes in Neul's project. A code change restarts the server
   * (when it can restart itself); roles, skills and docs take effect on the next run.
   */
  async applySelfUpdate(
    expectedRevision?: string, previewed?: { readonly fromRevision?: string; readonly branch?: string | null },
  ): Promise<{ readonly revision: string; readonly restarting: boolean; readonly restartRequired: boolean }> {
    return this.enqueueScope("system:update", async () => {
      const status = await this.getSelfUpdateStatus();
      if (status.unavailable || !status.checkout) throw new SelfUpdateError(status.unavailable ?? "Self-update is unavailable.");
      if (!status.pending) throw new SelfUpdateError("There are no accepted changes to apply.");
      // Only the update the owner saw: a change accepted since then waits for its own look.
      if (expectedRevision !== undefined && status.pending.targetRevision !== expectedRevision) {
        throw new SelfUpdateError("More changes were accepted since this update was shown; review it again before applying.");
      }
      // And from the checkout it was shown against: a moved checkout would install other commits than the preview.
      if ((previewed?.fromRevision !== undefined && previewed.fromRevision !== status.checkout.revision) ||
          (previewed?.branch !== undefined && previewed.branch !== status.checkout.branch)) {
        throw new SelfUpdateError("The running checkout changed since this update was shown; review it again before applying.");
      }
      await applyUpdate(this.ledger, status.checkout, status.pending);
      await this.emitEvents();
      const restarting = status.pending.restartRequired && this.#requestRestart();
      return { revision: status.pending.targetRevision, restarting, restartRequired: status.pending.restartRequired };
    });
  }

  /** Returns the running checkout to the last revision Neul started on, then restarts. Task worktrees are kept. */
  async rollbackSelf(
    expectedRevision?: string, previewed?: { readonly fromRevision?: string; readonly branch?: string | null },
  ): Promise<{ readonly revision: string; readonly restarting: boolean }> {
    return this.enqueueScope("system:update", async () => {
      const checkout = await inspectCheckout(this.#neulRepoRoot());
      if (!checkout) throw new SelfUpdateError("Neul is not running from a Git checkout.");
      if ((previewed?.fromRevision !== undefined && previewed.fromRevision !== checkout.revision) ||
          (previewed?.branch !== undefined && previewed.branch !== checkout.branch)) {
        throw new SelfUpdateError("The running checkout changed since the rollback was shown; review it again.");
      }
      // Only to the revision the owner saw: after another rollback it would point elsewhere.
      if (expectedRevision !== undefined && await rollbackTarget(this.ledger, checkout) !== expectedRevision) {
        throw new SelfUpdateError("The rollback target changed since it was shown; review it again.");
      }
      const revision = await rollbackCheckout(this.ledger, checkout);
      await this.emitEvents();
      return { revision, restarting: this.#requestRestart() };
    });
  }

  /**
   * Revisions an owner-approved delivery merged into Neul's project. Only these count as accepted: a sync from the
   * project's remote can move its branch to commits that never went through the self-change flow.
   */
  #acceptedSelfRevisions(projectRef: string): AcceptedDelivery[] {
    // A merge alone proves nothing (an ordinary project can auto-merge): only a candidate the owner approved as a
    // self-change counts.
    const approved = new Set(this.ledger.listDecisions({ status: "resolved" }).flatMap((decision) => {
      const details = isRecord(decision.details) ? decision.details : {};
      const resolution = isRecord(decision.resolution) ? decision.resolution : {};
      return decision.kind === "self_change" && DELIVERY_APPROVAL_ACTIONS.has(String(resolution["action"])) &&
        typeof details["candidateCommit"] === "string"
        ? [`${decision.subjectRef} ${details["candidateCommit"]}`] : [];
    }));
    const accepted: AcceptedDelivery[] = [];
    for (const task of this.ledger.listTasks({ projectRef })) {
      const result = task.deliveryResult;
      if (task.status === "completed" && result?.kind === "local_merge" && result.mergedCommit && result.baseCommit &&
          approved.has(`${task.taskRef} ${result.candidateCommit}`)) {
        accepted.push({ baseCommit: result.baseCommit, mergedCommit: result.mergedCommit });
      }
    }
    return accepted;
  }

  /** Asks the process to restart; returns whether it can. */
  restartServer(): boolean {
    return this.#requestRestart();
  }

  #restartRequested = false;

  #requestRestart(): boolean {
    const restart = this.#runtime.options.onRestartRequested;
    if (!restart) return false;
    // One restart at a time: a second request while it is under way joins it.
    if (this.#restartRequested) return true;
    this.#restartRequested = true;
    // After the reply that triggered it has gone out.
    setTimeout(restart, 200).unref?.();
    return true;
  }

  // -- owner rules and errors ------------------------------------------------------------------------------------

  #startOwnerRules(): void {
    this.#rules = new OwnerRules({
      ledger: this.ledger,
      now: () => this.#now(),
      createRuleTask: async ({ ruleRef, projectRef, title, prompt }) => {
        // Error text may name private work: the task starts private, so only a private model ever reads it.
        const result = await this.createTask({
          projectRef, title, prompt, originKind: "board", autoStart: false, allowDuplicate: true,
          effectiveTier: "private", originRuleRef: ruleRef,
        });
        if (result.kind !== "created") throw new Error(`The rule could not open "${title}".`);
        return result.task;
      },
      syncProject: (projectRef) => this.syncProject(projectRef),
      redact: (text) => this.secrets.redactText(text),
      summarizeTaskForAudit: (task) => this.#summarizeTaskForAudit(task),
      emitEvents: () => this.emitEvents(),
      warn: (message, error) => warn(message, error),
    });
    this.#onProcessWarning = (warning) => {
      // Only Neul's own warnings, and never one the rules raised about themselves (that could loop).
      if (!warning.code?.startsWith("NEUL_") || warning.message.startsWith("an owner rule failed")) return;
      this.recordError({ source: "server", message: warning.message, stack: warning.stack ?? null, code: warning.code });
    };
    process.on("warning", this.#onProcessWarning);
    this.#rules.start();
  }

  /**
   * What an audit reads of a finished task: counts and redacted, normalized error classes from its lead's and workers'
   * tool results, never their transcripts or raw output.
   */
  async #summarizeTaskForAudit(task: TaskRecord): Promise<TaskAuditSummary> {
    const conversationIds = new Set<number>();
    if (task.conversationId !== null) conversationIds.add(task.conversationId);
    for (const ws of this.ledger.listWorkerSessions({ scope: task.taskRef })) {
      if (ws.conversationId !== null) conversationIds.add(ws.conversationId);
    }
    const failures = new Map<string, { count: number; samples: string[] }>();
    let readable = 0;
    for (const id of conversationIds) {
      const conv = await this.#runtime.harness.conversation(id as never, context);
      if (!conv) continue;
      readable += 1;
      const { normalized } = await readConversationEntries(conv);
      for (const message of normalized) {
        if (message.kind !== "tool_result" || !message.isError || !message.toolName) continue;
        const entry = failures.get(message.toolName) ?? { count: 0, samples: [] };
        entry.count += 1;
        // Only file tools' own error messages are sampled, and only their first line: shell and search tools return a
        // command's raw output (stderr) as their error text, which an audit never carries.
        if (AUDIT_SAMPLED_TOOLS.has(message.toolName)) {
          entry.samples.push(errorClass(this.secrets.redactText(message.text).split("\n")[0]!.slice(0, 200)));
        }
        failures.set(message.toolName, entry);
      }
    }
    // The first check as it ran; once a moved base invalidated it, its outcome is unknown rather than a later result.
    // The lead's first launch: `started`, or `resumed` for a queued task launched through Resume.
    const activity = this.ledger.listTaskActivity(task.taskRef);
    const startedAt = activity.find((entry) => entry.kind === "started" || entry.kind === "resumed")?.createdAt;
    // The first check whose command reached a verdict, read from its job (which keeps the verdict after a moved base
    // invalidates the check row); a cancelled attempt or one that never started is skipped, not taken as unknown.
    const firstVerdict = this.ledger.listTaskChecks({ taskRef: task.taskRef })
      .toSorted((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map((check) => check.jobRef ? this.ledger.getJob(check.jobRef) : undefined)
      .find((job) => job?.metadata?.["verdictReached"] === true && (job.status === "failed" || job.status === "completed"));
    return {
      taskRef: task.taskRef,
      title: task.title,
      status: task.status,
      // Only conversations it could read count as a run; missing telemetry stays unknown.
      // Telemetry counts only when every one of its conversations could be read.
      ran: readable > 0 && readable === conversationIds.size,
      // A failed task the owner cancelled afterwards (to clean up its worktree) still failed.
      failed: task.status === "failed" || activity.some((entry) => entry.kind === "failed"),
      errorClass: (task.status === "failed" || activity.some((entry) => entry.kind === "failed")) && task.error
        ? failureCategory(task.error) : null,
      toolFailures: [...failures].map(([tool, { count, samples }]) => {
        const counts = new Map<string, number>();
        for (const sample of samples) counts.set(sample, (counts.get(sample) ?? 0) + 1);
        return { tool, count, sample: [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "" };
      }),
      firstCheckFailed: firstVerdict ? firstVerdict.status === "failed" : null,
      changesRequested: task.changesRequestedCount ?? 0,
      // Corrections are instructions sent once the lead was running: one queued before it started is an initial
      // requirement, and a delivery change request also queues one (it is counted as a change request, not twice).
      ownerInstructions: startedAt === undefined ? 0 : this.ledger.listInstructions(task.taskRef)
        .filter((instruction) => instruction.createdAt >= startedAt && !instruction.clientRequestId?.startsWith("changes:") &&
          // A steer that missed its turn never reached the lead.
          (instruction.status === "dispatched" || instruction.status === "completed")).length,
    };
  }

  /** Records an error from Neul's client or server and lets the errors rule act on it. */
  recordError(input: { source: "client" | "server"; message: string; stack?: string | null; code?: string }): ErrorRecord | undefined {
    if (this.#closing) return undefined;
    try {
      const { record } = this.#runtime.errors.record(input);
      void this.#rules?.onError(record);
      return record;
    } catch {
      // Recording an error must never fail the work that hit it.
      return undefined;
    }
  }

  listOwnerRules(): (OwnerRuleRecord & { title: string; description: string; activity: RuleActivityRecord[] })[] {
    return this.ledger.listOwnerRules().flatMap((rule) => {
      const builtin = BUILTIN_RULES.find((entry) => entry.ruleRef === rule.ruleRef);
      return builtin ? [{ ...rule, title: builtin.title, description: builtin.description, activity: this.ledger.listRuleActivity(rule.ruleRef, 10) }] : [];
    });
  }

  async updateOwnerRule(ruleRef: string, patch: unknown): Promise<OwnerRuleRecord> {
    if (!isRecord(patch)) throw new SettingsError(400, "bad_request", "Expected an object for the rule update");
    if (!this.ledger.getOwnerRule(ruleRef) || !BUILTIN_RULES.some((entry) => entry.ruleRef === ruleRef)) {
      throw new SettingsError(404, "unknown_rule", `Unknown owner rule ${ruleRef}`);
    }
    for (const key of Object.keys(patch)) {
      if (key !== "enabled" && key !== "intervalMinutes") throw new SettingsError(400, "bad_request", `Unknown field ${key}`);
    }
    if (patch["enabled"] !== undefined && typeof patch["enabled"] !== "boolean") {
      throw new SettingsError(400, "bad_request", "enabled must be a boolean");
    }
    const interval = patch["intervalMinutes"];
    if (interval !== undefined && (typeof interval !== "number" || !Number.isFinite(interval) || interval < 5)) {
      throw new SettingsError(400, "bad_request", "intervalMinutes must be a number of at least 5");
    }
    const updated = this.ledger.updateOwnerRule(ruleRef, {
      ...(patch["enabled"] !== undefined ? { enabled: patch["enabled"] as boolean } : {}),
      ...(interval !== undefined ? { settings: { intervalMinutes: interval } } : {}),
    });
    await this.emitEvents();
    return updated;
  }

  /** Runs due scheduled rules now (tests and a manual nudge); the rules also tick every minute. */
  async tickOwnerRules(): Promise<void> {
    await this.#rules?.tick();
  }

  // -- budgets ---------------------------------------------------------------------------------------------------

  #now(): number {
    return this.#runtime.options.now?.() ?? Date.now();
  }

  getBudgetStatus(): BudgetStatus {
    return this.#runtime.budgets.getStatus();
  }

  async updateBudgetSettings(patch: unknown): Promise<BudgetStatus> {
    if (!isRecord(patch)) throw new SettingsError(400, "bad_request", "Expected an object for the budget settings");
    const cap = (key: string): number | null | undefined => {
      const value = patch[key];
      if (value === undefined || value === null) return value;
      if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
        throw new SettingsError(400, "bad_request", `${key} must be a non-negative number or null`);
      }
      return value;
    };
    for (const key of Object.keys(patch)) {
      if (key !== "dailyCapUsd" && key !== "monthlyCapUsd" && key !== "providerLimits") {
        throw new SettingsError(400, "bad_request", `Unknown field ${key}`);
      }
    }
    const providerLimits = patch["providerLimits"];
    if (providerLimits !== undefined && !isRecord(providerLimits)) {
      throw new SettingsError(400, "bad_request", "providerLimits must be an object keyed by provider");
    }
    const dailyCapUsd = cap("dailyCapUsd");
    const monthlyCapUsd = cap("monthlyCapUsd");
    this.#runtime.budgets.updateSettings({
      ...(dailyCapUsd !== undefined ? { dailyCapUsd } : {}),
      ...(monthlyCapUsd !== undefined ? { monthlyCapUsd } : {}),
      ...(providerLimits !== undefined ? { providerLimits: providerLimits as Record<string, ProviderRateLimits> } : {}),
    });
    await this.#releaseBudgetHoldsWithRoom();
    await this.emitEvents();
    return this.getBudgetStatus();
  }

  getTaskSpend(taskRef: string): SpendSummary & { readonly capUsd: number | null } {
    this.#requireTask(taskRef);
    return { ...this.#runtime.budgets.getSpend({ taskRef }), capUsd: this.ledger.effectiveBudgetCap("task", taskRef) };
  }

  getChatSpend(chatRef: string): SpendSummary {
    if (!this.ledger.getChat(chatRef)) throw new Error(`Unknown chat ${chatRef}`);
    return this.#runtime.budgets.getSpend({ chatRef });
  }

  /** Sets (or with `null` removes) a task's own spend cap, which applies alongside the daily and monthly caps. */
  async setTaskBudgetCap(taskRef: string, capUsd: number | null): Promise<TaskRecord> {
    const task = this.#requireTask(taskRef);
    if (capUsd !== null && (typeof capUsd !== "number" || !Number.isFinite(capUsd) || capUsd < 0)) {
      throw new SettingsError(400, "bad_request", "budgetCapUsd must be a non-negative number or null");
    }
    this.ledger.setTaskBudgetCap(taskRef, capUsd);
    await this.#releaseBudgetHoldsWithRoom();
    this.ledger.appendTaskActivity(taskRef, "budget", capUsd === null ? "Task spend cap removed." : `Task spend cap set to $${capUsd.toFixed(2)}.`);
    await this.emitEvents();
    return task;
  }

  /**
   * A model call was refused for a reached cap. Runs synchronously inside the call, before its error returns: the one
   * owner decision for the cap and period gains this scope, a task pauses (keeping its worktree) so its lead stops
   * rather than fails, and a chat holds its queued messages.
   */
  #onBudgetCapReached(trigger: BudgetCapTrigger): void {
    if (this.#closing) return;
    const scopeRef = trigger.taskRef ?? trigger.chatRef ?? trigger.scopeRef;
    const capLabel = trigger.capKind === "task" ? "Task" : trigger.capKind === "daily" ? "Daily" : "Monthly";
    try {
      const { decision } = this.ledger.openBudgetCapDecision({
        capKind: trigger.capKind,
        periodKey: trigger.periodKey,
        scopeRef,
        details: { capUsd: trigger.capUsd, resetAt: trigger.resetAt },
        title: `${capLabel} spend cap reached`,
        body: `The ${trigger.capKind} cap of $${trigger.capUsd.toFixed(2)} is reached. Raise it, wait for the reset or stop.`,
      });
      this.ledger.markBudgetScopePaused({
        scopeRef, capKind: trigger.capKind, periodKey: trigger.periodKey, decisionRef: decision.ref,
      });
      const task = trigger.taskRef ? this.ledger.getTask(trigger.taskRef) : undefined;
      if (task && (task.status === "running" || task.status === "queued" || task.status === "waiting_owner")) {
        const reason = `Paused: the ${trigger.capKind} spend cap is reached. See the Inbox.`;
        const paused = this.ledger.updateTask(task.taskRef, { status: "paused", error: reason });
        this.ledger.appendTaskActivity(task.taskRef, "paused", reason);
        void Promise.all([
          this.#stopTaskWorkers(task.taskRef, "budget_cap", { includeJobs: false, includeShellJobs: false }),
          this.#abortTaskLead(paused),
        ]).catch((error: unknown) => warn(`failed to stop task ${task.taskRef} at its spend cap`, error));
      }
    } catch (error) {
      warn("failed to record a reached spend cap", error);
    }
    void this.emitEvents();
  }

  async #resolveBudgetCapDecision(
    decisionRef: string, resolution: ResolveDecisionInput,
  ): Promise<{ decision: DecisionRecord; command: StoredCommandRecord }> {
    const withCommand = (resolved: DecisionRecord) =>
      ({ decision: resolved, command: this.ledger.getCommand(resolved.commandScope, resolved.commandId)! });
    const decision = this.ledger.getDecision(decisionRef);
    if (!decision || decision.status !== "open") throw new DecisionConflictError(decisionRef, decision?.status ?? "missing");
    const details = isRecord(decision.details) ? decision.details : {};
    const capKind = details["capKind"] as BudgetCapTrigger["capKind"];
    const periodKey = String(details["periodKey"]);
    switch (resolution.action) {
      case "raise_cap": {
        const raiseUsd = resolution.raiseUsd;
        if (typeof raiseUsd !== "number" || !Number.isFinite(raiseUsd) || raiseUsd <= 0) {
          throw new InvalidDecisionActionError("raise_cap needs a positive raiseUsd");
        }
        // One-time, for this period only: the recurring cap is unchanged.
        this.ledger.addBudgetOverride(capKind, periodKey, raiseUsd, decisionRef);
        const resolved = this.ledger.resolveDecision(decisionRef, { action: "raise_cap", raiseUsd });
        await this.#resumeBudgetScopes(this.ledger.clearBudgetPausedScopes({ capKind, periodKey }).map((entry) => entry.scopeRef));
        return withCommand(resolved);
      }
      case "wait": {
        if (capKind === "task") {
          throw new InvalidDecisionActionError("A task cap does not reset on its own; raise it or stop.");
        }
        // The reset of the period that was capped, not of the current one: a decision answered after its period ended
        // resumes right away.
        const resetAt = typeof details["resetAt"] === "string" ? details["resetAt"] : this.#runtime.budgets.resetAt(capKind)!;
        const resolved = this.ledger.resolveDecision(decisionRef, { action: "wait", resetAt });
        this.ledger.setBudgetPausedScopesWait(capKind, periodKey, resetAt);
        await this.checkBudgetResets();
        await this.emitEvents();
        return withCommand(resolved);
      }
      case "stop": {
        const resolved = this.ledger.resolveDecision(decisionRef, { action: "stop" });
        // Nothing held for this cap resumes later: tasks stay paused and waiting chat messages are cancelled.
        for (const { scopeRef } of this.ledger.clearBudgetPausedScopes({ capKind, periodKey })) {
          if (!scopeRef.startsWith("chat:")) continue;
          for (const inst of this.ledger.listQueuedInstructions(scopeRef)) {
            this.ledger.updateInstruction(inst.instructionRef, { status: "cancelled", reason: "Stopped after the spend cap was reached." });
          }
        }
        await this.emitEvents();
        return withCommand(resolved);
      }
      default:
        throw new InvalidDecisionActionError("Expected action 'raise_cap', 'wait' or 'stop' for a budget cap decision");
    }
  }

  /**
   * A cap the owner raised (or removed) in Settings instead of through the Inbox: an open decision whose cap is now
   * higher than when it was reached is resolved as changed in Settings, and what it held resumes.
   */
  async #releaseBudgetHoldsWithRoom(): Promise<void> {
    await this.enqueueScope("budget:decisions", async () => {
      const open = this.ledger.listDecisions({ status: "open" }).filter((decision) => decision.kind === BUDGET_CAP_DECISION);
      for (const decision of open) {
        const details = isRecord(decision.details) ? decision.details : {};
        const capKind = details["capKind"] as BudgetCapTrigger["capKind"];
        const periodKey = String(details["periodKey"]);
        const capUsd = this.ledger.effectiveBudgetCap(capKind, periodKey);
        const reachedCapUsd = typeof details["capUsd"] === "number" ? details["capUsd"] : 0;
        if (capUsd !== null && capUsd <= reachedCapUsd) continue;
        this.ledger.resolveDecision(decision.ref, { action: "settings_changed", capUsd });
        await this.#resumeBudgetScopes(this.ledger.clearBudgetPausedScopes({ capKind, periodKey }).map((entry) => entry.scopeRef));
      }
    });
  }

  /** Resumes held scopes: a paused task restarts its lead, and a chat sends its queued messages. */
  async #resumeBudgetScopes(scopeRefs: readonly string[]): Promise<void> {
    for (const scopeRef of scopeRefs) {
      if (scopeRef.startsWith("task:")) {
        if (this.ledger.getTask(scopeRef)?.status === "paused") {
          await this.resumeTask(scopeRef).catch((error: unknown) => warn(`failed to resume ${scopeRef} after its spend cap`, error));
        }
      } else if (scopeRef.startsWith("chat:")) {
        void this.ensureChatRunner(scopeRef).catch((error: unknown) => warn(`failed to resume ${scopeRef} after its spend cap`, error));
      }
    }
    await this.emitEvents();
  }

  /** Resumes scopes whose Wait has reached its period reset, and schedules the next one. */
  async checkBudgetResets(): Promise<void> {
    if (this.#closing) return;
    const now = this.#now();
    const due = this.ledger.listBudgetPausedScopes()
      .filter((entry) => entry.waitUntil !== null && Date.parse(entry.waitUntil) <= now);
    const resumed = due.flatMap((entry) => this.ledger.clearBudgetPausedScopes({ scopeRef: entry.scopeRef }).map((e) => e.scopeRef));
    if (resumed.length > 0) await this.#resumeBudgetScopes(resumed);
    this.#scheduleBudgetWait();
  }

  #scheduleBudgetWait(): void {
    clearTimeout(this.#budgetWaitTimer);
    this.#budgetWaitTimer = undefined;
    if (this.#closing) return;
    const next = this.ledger.listBudgetPausedScopes()
      .flatMap((entry) => entry.waitUntil === null ? [] : [Date.parse(entry.waitUntil)])
      .sort((a, b) => a - b)[0];
    if (next === undefined) return;
    // Timers cannot run longer than ~24.8 days; a later reset is re-armed when this one fires.
    const delay = Math.min(Math.max(0, next - this.#now()), 2 ** 31 - 1);
    this.#budgetWaitTimer = setTimeout(() => void this.checkBudgetResets(), delay);
    this.#budgetWaitTimer.unref?.();
  }

  async close(options?: { readonly preserveShellProcesses?: boolean }) {
    if (this.#closed) return;
    this.#closing = true;
    clearTimeout(this.#budgetWaitTimer);
    if (this.#onProcessWarning) process.off("warning", this.#onProcessWarning);
    await this.#rules?.close();
    for (const retry of this.#mergeCleanupRetries.values()) clearTimeout(retry);
    this.#mergeCleanupRetries.clear();
    // A lingering check keeps its durable guard and worktree: restart removes the worktree once the group is gone.
    for (const watcher of this.#lingeringCheckWatchers.values()) clearInterval(watcher);
    this.#lingeringCheckWatchers.clear();
    const preserveShellProcesses =
      options?.preserveShellProcesses ?? this.#runtime.options.preserveShellProcessesOnClose ?? false;
    // Like a crash: running foreground shells keep running and keep their writer guards for the next host to stop.
    if (preserveShellProcesses) this.#runtime.jobManager.detachForegroundShells();
    // Work parked on an owner question waits for an answer that cannot come while the server is down: the park is
    // durable and resumes after a restart, so closing does not wait for it (it would never finish).
    const parked = (scope: string) => this.ledger.hasOpenDecisionForScope(scope, "question");
    // A task parked on a question is paused for the restart: the next host has no runner for its turn, and answering
    // a paused task's question resumes it with the answer queued.
    const pauseParkedTasks = async () => {
      let waiting: TaskRecord[] = [];
      try {
        waiting = this.ledger.listTasks().filter((task) => task.status === "waiting_owner" && parked(task.taskRef));
      } catch (error) {
        // Closing never fails on this step; such a task then stays waiting and needs a manual resume.
        warn("failed to list tasks waiting on the owner at shutdown", error);
      }
      for (const task of waiting) {
        try {
          this.#pausedForShutdown.add(task.taskRef);
          const paused = this.ledger.updateTask(task.taskRef, { status: "paused" });
          this.ledger.appendTaskActivity(task.taskRef, "paused", "Paused for a server restart while it waits on the owner; answering resumes it.");
          await this.#abortTaskLead(paused);
        } catch (error) {
          warn(`failed to pause ${task.taskRef} for shutdown`, error);
        }
      }
    };
    const isParked = (scope: string) => {
      try {
        return parked(scope);
      } catch {
        return false;
      }
    };
    const live = <T>(runners: Map<string, T>) => [...runners].filter(([scope]) => !isParked(scope)).map(([, runner]) => runner);
    // A turn still running can park on a question after this starts: the wait re-checks, so it never waits on one.
    for (;;) {
      await pauseParkedTasks();
      const pending = [...live(this.#chatRunners), ...live(this.#taskRunners), ...live(this.#scopeQueues), ...this.#lingeringCheckCleanups];
      if (pending.length === 0) break;
      // The re-check timer stays referenced: if it let the process exit early, a restart would never relaunch.
      let recheck: ReturnType<typeof setTimeout> | undefined;
      const settled = await Promise.race([
        Promise.allSettled(pending).then(() => true),
        new Promise<false>((resolve) => { recheck = setTimeout(() => resolve(false), 200); }),
      ]);
      clearTimeout(recheck);
      if (settled) break;
    }
    // A check that finished while the runners settled may have started watching its lingering group.
    for (const watcher of this.#lingeringCheckWatchers.values()) clearInterval(watcher);
    this.#lingeringCheckWatchers.clear();
    try {
      await this.#runtime.jobManager.close({ preserveShellProcesses });
    } catch (error) {
      warn("failed to close background jobs", error);
    }
    try {
      await this.#runtime.harness.close(context);
    } finally {
      this.#closed = true;
      this.ledger.close();
    }
  }
}

interface PrepareRunInput {
  readonly role: WorkerRole;
  readonly requiredTier: PrivacyTier;
  readonly tierFixed?: boolean;
  readonly workerRef?: string | null;
  readonly scopeRef: string;
  readonly projectRef?: string | null;
  readonly writeRoot?: string;
  readonly forbidManagedWrites?: boolean;
  readonly modelOverride?: ModelRef | null;
  readonly effortOverride?: ReasoningEffort;
  /** A resolution the caller already made (for `role` and `requiredTier`). */
  readonly resolution?: OkResolution;
  readonly extraContext?: string;
}

interface DelegationCaller {
  readonly scopeRef: string;
  readonly privacyTier: PrivacyTier;
  readonly parentWorkerRef: string | null;
  readonly taskRef: string | null;
  readonly projectRef: string | null;
  readonly cwd: string;
}
