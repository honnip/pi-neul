import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync, type SQLInputValue, type SQLOutputValue, type StatementSync } from "node:sqlite";
import {
  type CallerScope,
  type CanonicalRef,
  type PrivacyTier,
  type RefExcerpt,
  type RefKind,
  type RefRecord,
  type ResolvedRef,
  RefAccessDeniedError,
  canAccessTier,
  isPrivacyTier,
  isScopeAuthorized,
  mintRef,
  parseRef,
  tierRank,
} from "./refs.ts";
import {
  type ChatModelMode,
  type ChatRecord,
  type CheckOutcomeKind,
  type DeliveryMode,
  type GitObjectFormat,
  type ModelCatalogEntry,
  type PricingSource,
  type ProjectForgeConfig,
  type ProjectGrants,
  type RoleModelRef,
  type RoleOutcomeFilter,
  type RoleOutcomeInput,
  type RoleOutcomeRecord,
  type RoleOutcomeSummary,
  type RoleOverridesMap,
  type TaskCheckRecord,
  type TaskCheckStatus,
  type TaskDeliveryResult,
  type UpdateProjectInput,
  type WorkerRole,
  DEFAULT_PROJECT_GRANTS,
  isReasoningEffort,
  isWorkerRole,
} from "./services.ts";
import type {
  InstructionMode,
  InstructionRecord,
  InstructionStatus,
  IntegrationStatus,
  JobKind,
  JobRecord,
  JobStatus,
  NotificationRecord,
  ProjectReadiness,
  ProjectRecord,
  ProjectSourceType,
  ProjectStatus,
  QuestionOption,
  TaskActivityRecord,
  TaskOriginKind,
  TaskRecord,
  TaskStatus,
  ReasoningEffort,
  TurnRecord,
  TurnStatus,
  WorkerStatus,
} from "./services.ts";

// ---------------------------------------------------------------------------------------------------------------
// Envelopes
// ---------------------------------------------------------------------------------------------------------------

export type CommandStatus = "recorded" | "dispatched" | "completed" | "uncertain" | "failed";

export interface CommandRecord {
  id: string;
  scope: string;
  type: string;
  payloadHash: string;
  expectedVersion: number | null;
  status: CommandStatus;
  result: unknown | null;
  createdAt: string;
  updatedAt: string;
}

export type StoredCommandRecord = CommandRecord & { payload: unknown };

export interface EventRecord {
  seq: number;
  ts: string;
  type: string;
  ref: string;
  commandId: string | null;
  data: unknown;
}

export type DecisionStatus = "open" | "resolved" | "cancelled";

export interface DecisionRecord {
  ref: CanonicalRef;
  kind: string;
  status: DecisionStatus;
  commandScope: string;
  commandId: string;
  /** Ref of the entity the decision is about (the command's event ref). */
  subjectRef: string;
  privacyTier: PrivacyTier;
  details: unknown;
  resolution: unknown | null;
  createdAt: string;
  updatedAt: string;
}

export interface WriteIntentRecord {
  id: number;
  commandScope: string;
  commandId: string;
  ref: string;
  path: string;
  operation: string;
  beforeHash: string | null;
  expectedAfterHash: string | null;
  details: unknown;
  createdAt: string;
}

export interface WorkerSessionRecord {
  workerRef: CanonicalRef;
  scope: string;
  role: string;
  sessionKey: string;
  privacyTier: PrivacyTier;
  /** Pi Durable `ConversationId` (a number); `null` until the host attaches a conversation. */
  conversationId: number | null;
  primary: boolean;
  /** A fixed-tier session (e.g. a public `researcher`) is never raised by `raiseWorkerSessionPrivacyTier`. */
  tierFixed: boolean;
  parentWorkerRef: string | null;
  modelProvider: string | null;
  modelId: string | null;
  requestedEffort: ReasoningEffort | null;
  effectiveEffort: ReasoningEffort | null;
  /** Why the worker runs on its model (explicit setting, or automatic selection and any fallback). */
  selectionReason?: string | null;
  status: WorkerStatus;
  label: string | null;
  worktreePath: string | null;
  branch: string | null;
  baseCommit: string | null;
  headCommit: string | null;
  integrationStatus: IntegrationStatus | null;
  answerSeq: number | null;
  conflictFiles: string[] | null;
  summary: string | null;
  artifactRef: string | null;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface LedgerPragmas {
  journalMode: string;
  synchronous: number;
  foreignKeys: boolean;
  busyTimeout: number;
}

export interface RecordCommandInput {
  id: string;
  scope: string;
  type: string;
  payload: unknown;
  expectedVersion: number | null;
  /** Canonical ref of the affected entity, used for the `command.recorded` event. */
  ref: string;
}

export type RecordCommandResult =
  | { outcome: "recorded"; command: CommandRecord; version: number }
  | { outcome: "deduplicated"; command: CommandRecord };

export interface MarkUncertainInput {
  scope: string;
  id: string;
  ref: string;
  decisionKind: string;
  details: unknown;
  privacyTier: PrivacyTier;
}

export interface MarkUncertainResult {
  outcome: "opened" | "existing";
  decision: DecisionRecord;
  command: CommandRecord;
}

export interface AppendEventInput {
  type: string;
  ref: string;
  commandId?: string | null;
  data?: unknown;
}

export interface ListEventsQuery {
  afterSeq?: number;
  ref?: string;
  type?: string;
  limit?: number;
}

export interface ListDecisionsQuery {
  status?: DecisionStatus;
  commandScope?: string;
  kind?: string;
}

export interface RecordWriteIntentInput {
  commandScope: string;
  commandId: string;
  ref: string;
  path: string;
  operation: string;
  beforeHash?: string | null;
  expectedAfterHash?: string | null;
  details?: unknown;
}

export interface ListWriteIntentsQuery {
  commandScope?: string;
  commandId?: string;
}

export interface RegisterRefInput {
  ref: CanonicalRef;
  scope: string;
  privacyTier: PrivacyTier;
  metadata?: unknown;
}

export interface GetOrCreateWorkerSessionInput {
  scope: string;
  role: string;
  privacyTier: PrivacyTier;
  /** Distinguishes several workers of one role in one scope (e.g. `impl` workers); default `""`. */
  sessionKey?: string;
  primary?: boolean;
  conversationId?: number | null;
  /** The following apply only when the session is created; an existing session keeps its stored values. */
  tierFixed?: boolean;
  parentWorkerRef?: string | null;
  modelProvider?: string | null;
  modelId?: string | null;
  requestedEffort?: ReasoningEffort | null;
  effectiveEffort?: ReasoningEffort | null;
  selectionReason?: string | null;
  status?: WorkerStatus;
  label?: string | null;
  worktreePath?: string | null;
  branch?: string | null;
  baseCommit?: string | null;
  headCommit?: string | null;
  integrationStatus?: IntegrationStatus | null;
  summary?: string | null;
  artifactRef?: string | null;
}

/** Patch for `updateWorkerSession`: `undefined` leaves a column untouched, `null` clears it. */
export interface UpdateWorkerSessionInput {
  tierFixed?: boolean;
  parentWorkerRef?: string | null;
  modelProvider?: string | null;
  modelId?: string | null;
  requestedEffort?: ReasoningEffort | null;
  effectiveEffort?: ReasoningEffort | null;
  selectionReason?: string | null;
  status?: WorkerStatus;
  label?: string | null;
  worktreePath?: string | null;
  branch?: string | null;
  baseCommit?: string | null;
  headCommit?: string | null;
  integrationStatus?: IntegrationStatus | null;
  answerSeq?: number | null;
  conflictFiles?: readonly string[] | null;
  summary?: string | null;
  artifactRef?: string | null;
  completedAt?: string | null;
}

export interface ListWorkerSessionsFilter {
  scope?: string;
  role?: string | readonly string[];
  status?: WorkerStatus | readonly WorkerStatus[];
  parentWorkerRef?: string;
  integrationStatus?: IntegrationStatus | readonly IntegrationStatus[];
}

export interface CreateJobInput {
  /** Minted as `job:<uuid>` when omitted. */
  jobRef?: string;
  kind: JobKind;
  scopeRef: string;
  originConversationId?: number | null;
  originToolCallId?: string | null;
  workerRef?: string | null;
  privacyTier: PrivacyTier;
  label: string;
  command?: string | null;
  cwd?: string | null;
  pid?: number | null;
  pgid?: number | null;
  procStartTicks?: string | null;
  outputPath?: string | null;
  metadata?: Record<string, unknown> | null;
  startedAt?: string;
}

/** Patch for `updateJob`: `undefined` leaves a column untouched, `null` clears it. */
export interface UpdateJobInput {
  status?: JobStatus;
  label?: string;
  workerRef?: string | null;
  command?: string | null;
  cwd?: string | null;
  pid?: number | null;
  pgid?: number | null;
  procStartTicks?: string | null;
  outputPath?: string | null;
  exitCode?: number | null;
  signal?: string | null;
  durationMs?: number | null;
  summary?: string | null;
  boundedOutput?: string | null;
  artifactRef?: string | null;
  delivered?: boolean;
  metadata?: Record<string, unknown> | null;
  completedAt?: string | null;
}

export interface ForegroundShellInput {
  scopeRef: string;
  workerRef?: string | null;
  privacyTier?: PrivacyTier;
  cwd?: string | null;
  pid?: number | null;
  pgid: number;
  procStartTicks?: string | null;
  startedAt?: string;
  metadata?: Record<string, unknown>;
}

export interface ListJobsFilter {
  includeForegroundLingering?: boolean;
  scopeRef?: string;
  status?: JobStatus | readonly JobStatus[];
  kind?: JobKind;
  undeliveredOnly?: boolean;
}

export interface AuthSessionRecord {
  id: string;
  tokenHash: string;
  credentialId: string;
  createdAt: string;
  lastSeenAt: string;
  expiresAt: string;
  absoluteExpiresAt: string;
  reauthenticatedAt: string;
  revokedAt: string | null;
}

export type EnrollmentPurpose = "initial" | "device" | "recovery";

export interface EnrollmentTokenRecord {
  tokenHash: string;
  purpose: EnrollmentPurpose;
  label: string | null;
  createdByCredentialId: string | null;
  expiresAt: string;
  usedAt: string | null;
  createdAt: string;
}

export type AuthChallengeKind = "register" | "authenticate" | "reauth";

export interface AuthChallengeRecord {
  id: string;
  kind: AuthChallengeKind;
  challenge: string;
  tokenHash: string | null;
  sessionId: string | null;
  expiresAt: string;
  usedAt: string | null;
  createdAt: string;
}

export interface CreateEnrollmentTokenInput {
  tokenHash: string;
  purpose: EnrollmentPurpose;
  label?: string | null;
  createdByCredentialId?: string | null;
  expiresAt: string;
  createdAt?: string;
}

export interface CreateAuthChallengeInput {
  id: string;
  kind: AuthChallengeKind;
  challenge: string;
  tokenHash?: string | null;
  sessionId?: string | null;
  expiresAt: string;
  createdAt?: string;
}

export interface CreateAuthSessionInput {
  id: string;
  tokenHash: string;
  credentialId: string;
  createdAt: string;
  expiresAt: string;
  absoluteExpiresAt: string;
  reauthenticatedAt: string;
}

export interface OpenQuestionDecisionInput {
  scopeRef: string;
  subjectRef: string;
  privacyTier: PrivacyTier;
  question: string;
  title?: string;
  options?: readonly QuestionOption[];
  allowFreeform?: boolean;
  toolCallId?: string;
  piTaskId?: number;
  conversationId?: number;
  commandId?: string;
}

export interface UpsertProjectInput {
  projectRef: string;
  slug: string;
  name: string;
  sourceType: ProjectSourceType;
  sourceUri?: string | null;
  credentialSecretName?: string | null;
  privacyTier: PrivacyTier;
  deliveryMode: DeliveryMode;
  defaultBranch: string;
  objectFormat: GitObjectFormat;
  repoPath: string;
  headCommit?: string | null;
  status: ProjectStatus;
  readiness: ProjectReadiness;
  lastSyncedAt?: string | null;
  lastError?: string | null;
  /** The following keep their stored value on update when `undefined` (defaults apply on insert). */
  checkCommand?: string | null;
  isSelfRepo?: boolean;
  autoDelivery?: boolean;
  /** Merged over the stored grants (over `DEFAULT_PROJECT_GRANTS` on insert). */
  grants?: Partial<ProjectGrants>;
  forge?: ProjectForgeConfig | null;
}

export interface CreateChatInput {
  readonly modelMode?: ChatModelMode;
  /** The chat's explicit model (with `modelMode: "explicit"`). */
  readonly model?: RoleModelRef | null;
  chatRef: string;
  title: string;
  privacyTier: PrivacyTier;
  cwd: string;
  conversationId: number;
  workerSessionRef: string;
  activeTurnRef?: string | null;
}

export interface UpdateChatInput {
  title?: string;
  cwd?: string;
  activeTurnRef?: string | null;
  archivedAt?: string | null;
  /** `null` switches the chat to Automatic model selection. */
  model?: RoleModelRef | null;
  readonly modelMode?: ChatModelMode;
  selectionReason?: string | null;
}

export interface CreateTaskInput {
  taskRef: string;
  projectRef: string;
  originKind: TaskOriginKind;
  originChatRef?: string | null;
  title: string;
  prompt: string;
  status?: TaskStatus;
  privacyTier: PrivacyTier;
  deliveryMode: DeliveryMode;
  branch?: string | null;
  baseCommit?: string | null;
  headCommit?: string | null;
  worktreePath?: string | null;
  worktreeDirty?: boolean;
  workerSessionRef?: string | null;
  conversationId?: number | null;
  summary?: string | null;
  error?: string | null;
  deliveryResult?: TaskDeliveryResult | null;
  peakConcurrentImpl?: number;
  roleOverrides?: RoleOverridesMap;
  changesRequestedCount?: number;
  gitIsolated?: boolean;
  /** The owner rule opening the task. */
  originRuleRef?: string | null;
}

export interface UpdateTaskInput {
  status?: TaskStatus;
  deliveryMode?: DeliveryMode;
  branch?: string | null;
  baseCommit?: string | null;
  headCommit?: string | null;
  worktreePath?: string | null;
  worktreeDirty?: boolean;
  workerSessionRef?: string | null;
  conversationId?: number | null;
  summary?: string | null;
  error?: string | null;
  completedAt?: string | null;
  deliveryResult?: TaskDeliveryResult | null;
  peakConcurrentImpl?: number;
  roleOverrides?: RoleOverridesMap;
  changesRequestedCount?: number;
}

/** Live catalog metadata for one model; prices are per million tokens and `null` when the catalog has none. */
export interface CatalogModelSyncInput {
  provider: string;
  modelId: string;
  displayName: string;
  reasoningSupported: boolean;
  contextWindow: number;
  maxTokens: number;
  priceInputPerMtok: number | null;
  priceOutputPerMtok: number | null;
  priceCacheReadPerMtok: number | null;
  priceCacheWritePerMtok: number | null;
}

/** Owner edits of a catalog model: `undefined` leaves a field, `null` clears it (pricing `null` returns it to the catalog). */
export interface CatalogModelOwnerPatch {
  tierOverride?: PrivacyTier | null;
  pricing?: {
    inputPerMtok?: number | null;
    outputPerMtok?: number | null;
    cacheReadPerMtok?: number | null;
    cacheWritePerMtok?: number | null;
  } | null;
}

/** Sample keys of per-check-run samples; summaries count each task once through its final lead sample instead. */
export const CHECK_SAMPLE_PREFIX = "task-check:";

/** A built-in owner rule: until it is enabled it only records what it would have done. */
export interface OwnerRuleRecord {
  readonly ruleRef: string;
  readonly kind: string;
  readonly enabled: boolean;
  readonly settings: Readonly<Record<string, unknown>>;
  /** When it was last enabled; only observations after it are acted on. */
  readonly enabledAt: string | null;
  /** When a scheduled rule last came due. */
  readonly lastRunAt: string | null;
  readonly updatedAt: string;
}

export type RuleActivityAction = "would_open_task" | "opened_task" | "commented" | "would_run" | "ran" | "skipped";

/** What a rule did, or would have done while disabled. */
export interface RuleActivityRecord {
  readonly id: number;
  readonly ruleRef: string;
  readonly action: RuleActivityAction;
  /** Same key, same record: repeated observations update one row instead of piling up. */
  readonly dedupeKey: string | null;
  readonly summary: string;
  readonly taskRef: string | null;
  readonly data: Readonly<Record<string, unknown>>;
  readonly count: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type SystemRevisionEvent = "started" | "applied" | "rolled_back";

/** A change to the revision Neul runs from: a successful start, an applied update or a rollback. */
export interface SystemRevisionRecord {
  readonly id: number;
  readonly event: SystemRevisionEvent;
  readonly revision: string;
  /** For `applied` and `rolled_back`: the revision it moved from. */
  readonly fromRevision: string | null;
  readonly createdAt: string;
}

/** One observation an audit made about one finished task, unique by its event key. */
export interface AuditEvidenceRecord {
  readonly eventKey: string;
  /** What was observed, e.g. `tool_failures:edit` or `first_check_failed`. */
  readonly signal: string;
  readonly taskRef: string;
  readonly detail: Readonly<Record<string, unknown>>;
  /** The proposal task this evidence was reported to, once it was. */
  readonly proposalTaskRef: string | null;
  readonly createdAt: string;
}

export type ErrorSource = "client" | "server";

/** One kind of error Neul's client or server logged, redacted; identical messages close together share a row. */
export interface ErrorRecord {
  readonly errorId: string;
  readonly source: ErrorSource;
  /** Group, such as `client: views/board` or `server: host/runtime`. */
  readonly kind: string;
  readonly message: string;
  readonly stack: string | null;
  readonly occurrences: number;
  readonly createdAt: string;
  readonly lastSeenAt: string;
}

/** Decision kind opened once per reached spend cap and period. */
export const BUDGET_CAP_DECISION = "budget_cap";

export type BudgetCapKind = "daily" | "monthly" | "task";

/** Owner limits for one provider; `null` means unlimited. */
export interface ProviderRateLimits {
  readonly maxConcurrent: number | null;
  readonly maxRpm: number | null;
  readonly maxTpm: number | null;
}

export interface BudgetSettingsRecord {
  /** Recurring caps in USD; `null` means no cap. */
  readonly dailyCapUsd: number | null;
  readonly monthlyCapUsd: number | null;
  readonly providerLimits: Readonly<Record<string, ProviderRateLimits>>;
  readonly updatedAt: string | null;
}

export type BudgetUsageStatus = "reserved" | "settled" | "released";

/** One model call: reserved before it is sent, then settled to its actual cost or released if it failed. */
export interface BudgetUsageRecord {
  readonly callKey: string;
  readonly scopeRef: string;
  readonly taskRef: string | null;
  readonly chatRef: string | null;
  readonly workerRef: string | null;
  readonly role: string;
  readonly provider: string;
  readonly modelId: string;
  readonly dayKey: string;
  readonly monthKey: string;
  readonly status: BudgetUsageStatus;
  /** Upper-bound estimate, held against caps only while the call runs; `null` for an unpriced model. */
  readonly reservedUsd: number | null;
  /** Actual charge once settled; `null` when the model's price is unknown (never `0`). */
  readonly actualCostUsd: number | null;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly unpricedTokens: number;
  readonly createdAt: string;
  readonly settledAt: string | null;
}

export interface ReserveBudgetUsageInput {
  readonly callKey: string;
  readonly scopeRef: string;
  readonly taskRef: string | null;
  readonly chatRef: string | null;
  readonly workerRef: string | null;
  readonly role: string;
  readonly provider: string;
  readonly modelId: string;
  readonly dayKey: string;
  readonly monthKey: string;
  readonly reservedUsd: number | null;
}

/** A cap a reservation would exceed. `periodKey` is the UTC day, the UTC month or the task ref. */
export interface BudgetCapHit {
  readonly capKind: BudgetCapKind;
  readonly periodKey: string;
  /** Configured cap plus one-time raises for this period. */
  readonly capUsd: number;
  /** Settled plus reserved spend already counted against the cap. */
  readonly spentUsd: number;
  readonly reserveUsd: number;
}

export interface SettleBudgetUsageInput {
  readonly actualCostUsd: number | null;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
}

export interface BudgetSpendFilter {
  readonly dayKey?: string;
  readonly monthKey?: string;
  readonly taskRef?: string;
  readonly chatRef?: string;
}

/** Spend of one worker (or principal) on one model, each call counted once. */
export interface WorkerSpend {
  readonly workerRef: string | null;
  readonly scopeRef: string;
  readonly role: string;
  readonly provider: string;
  readonly modelId: string;
  /** Sum of priced calls; `null` when every call was unpriced. */
  readonly costUsd: number | null;
  readonly unpricedTokens: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly calls: number;
}

export interface SpendSummary {
  /** Settled priced spend; `null` when nothing priced ran but unpriced calls did. */
  readonly costUsd: number | null;
  /** Held by calls still running. */
  readonly reservedUsd: number;
  readonly hasUnpriced: boolean;
  readonly unpricedTokens: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly calls: number;
  readonly workers: readonly WorkerSpend[];
}

/** A chat or task held back by a reached cap until the owner raises it, the period resets or the owner stops. */
export interface BudgetPausedScopeRecord {
  readonly scopeRef: string;
  readonly capKind: BudgetCapKind;
  readonly periodKey: string;
  readonly decisionRef: string | null;
  /** Set once the owner chose Wait: when the period resets. */
  readonly waitUntil: string | null;
  readonly pausedAt: string;
}

export interface CreateTaskCheckInput {
  /** Minted as a UUID when omitted. */
  checkId?: string;
  taskRef: string;
  projectRef: string;
  jobRef?: string | null;
  command: string;
  candidateCommit: string;
  baseCommit: string;
  status?: TaskCheckStatus;
  exitCode?: number | null;
  durationMs?: number | null;
  artifactRef?: string | null;
  summary?: string | null;
  createdAt?: string;
}

/** Patch for `updateTaskCheck`: `undefined` leaves a column untouched, `null` clears it. */
export interface UpdateTaskCheckInput {
  status?: TaskCheckStatus;
  jobRef?: string | null;
  exitCode?: number | null;
  durationMs?: number | null;
  artifactRef?: string | null;
  summary?: string | null;
  invalidatedReason?: string | null;
  completedAt?: string | null;
}

export interface ListTaskChecksFilter {
  taskRef?: string;
  projectRef?: string;
  status?: TaskCheckStatus;
}

export interface CreateTurnInput {
  turnRef: string;
  chatRef: string;
  scopeRef: string;
  conversationId: number;
  prompt: string;
  submissionId?: number | null;
}

export interface UpdateTurnInput {
  status?: TurnStatus;
  submissionId?: number | null;
  error?: string | null;
  completedAt?: string | null;
}

export interface CreateInstructionInput {
  instructionRef?: string;
  scopeRef: string;
  targetTurnRef?: string | null;
  mode: InstructionMode;
  content: string;
  clientRequestId?: string | null;
  status?: InstructionStatus;
  submissionId?: number | null;
  reason?: string | null;
}

export interface UpdateInstructionInput {
  status?: InstructionStatus;
  submissionId?: number | null;
  reason?: string | null;
}

export interface UpsertNotificationInput {
  notificationRef?: string;
  kind: string;
  ref: string;
  scopeRef: string;
  title: string;
  body: string;
  status?: "unread" | "read" | "resolved";
  data?: Record<string, unknown> | null;
}

export type ExcerptReader = (ref: CanonicalRef) => RefExcerpt | undefined;

// ---------------------------------------------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------------------------------------------

export class CommandConflictError extends Error {
  readonly scope: string;
  readonly id: string;
  readonly existingPayloadHash: string;
  readonly payloadHash: string;
  constructor(scope: string, id: string, existingPayloadHash: string, payloadHash: string, message?: string) {
    super(message ?? `command ${scope}/${id} already recorded with a different type or payload`);
    this.name = "CommandConflictError";
    this.scope = scope;
    this.id = id;
    this.existingPayloadHash = existingPayloadHash;
    this.payloadHash = payloadHash;
  }
}

export class VersionConflictError extends Error {
  readonly scope: string;
  readonly expectedVersion: number;
  readonly actualVersion: number;
  constructor(scope: string, expectedVersion: number, actualVersion: number) {
    super(`scope ${scope} is at version ${actualVersion}, expected ${expectedVersion}`);
    this.name = "VersionConflictError";
    this.scope = scope;
    this.expectedVersion = expectedVersion;
    this.actualVersion = actualVersion;
  }
}

export class DecisionConflictError extends Error {
  readonly decisionRef: string;
  readonly status: DecisionStatus | "missing";
  constructor(decisionRef: string, status: DecisionStatus | "missing") {
    super(`decision ${decisionRef} is ${status}, not open`);
    this.name = "DecisionConflictError";
    this.decisionRef = decisionRef;
    this.status = status;
  }
}

/** A ref is already registered with a different owning scope or privacy tier. */
export class RefConflictError extends Error {
  readonly ref: string;
  constructor(ref: string, field: "scope" | "privacyTier", existing: string, requested: string) {
    super(`ref ${ref} is already registered with ${field} ${existing}, not ${requested}`);
    this.name = "RefConflictError";
    this.ref = ref;
  }
}

/** A worker session exists for `(scope, role, sessionKey)` but with a different tier or conversation binding. */
export class WorkerSessionConflictError extends Error {
  readonly workerRef: string;
  constructor(workerRef: string, message: string) {
    super(`worker session ${workerRef}: ${message}`);
    this.name = "WorkerSessionConflictError";
    this.workerRef = workerRef;
  }
}

/**
 * Allowed task status transitions. Same-status updates are always allowed (idempotent), so they are not listed.
 * `completed` and `cancelled` are terminal; `failed` can only be cancelled (to clean up its worktree).
 */
export const TASK_STATUS_TRANSITIONS: Readonly<Record<TaskStatus, ReadonlySet<TaskStatus>>> = {
  queued: new Set(["running", "paused", "waiting_owner", "completed", "cancelled", "failed"]),
  running: new Set(["paused", "waiting_owner", "completed", "failed", "cancelled"]),
  paused: new Set(["running", "waiting_owner", "completed", "failed", "cancelled"]),
  waiting_owner: new Set(["running", "paused", "completed", "failed", "cancelled"]),
  failed: new Set(["cancelled"]),
  completed: new Set(),
  cancelled: new Set(),
};

export function canTransitionTask(from: TaskStatus, to: TaskStatus): boolean {
  return from === to || TASK_STATUS_TRANSITIONS[from].has(to);
}

export class TaskTransitionError extends Error {
  readonly taskRef: string;
  readonly from: TaskStatus;
  readonly to: TaskStatus;
  constructor(taskRef: string, from: TaskStatus, to: TaskStatus) {
    super(`task ${taskRef} cannot move from ${from} to ${to}`);
    this.name = "TaskTransitionError";
    this.taskRef = taskRef;
    this.from = from;
    this.to = to;
  }
}

/** A private task's Git isolation must wait: a task or shared-repository writer is still active. */
export class GitIsolationDeferredError extends Error {
  readonly status = 409;
  readonly code = "git_isolation_deferred";
  constructor(taskRef: string) {
    super(`Git isolation of ${taskRef} deferred: task or shared-repository writers are still active.`);
    this.name = "GitIsolationDeferredError";
  }
}

/** A command transition was requested from a state that does not allow it (or the command does not exist). */
export class CommandStateError extends Error {
  readonly scope: string;
  readonly id: string;
  readonly status: CommandStatus | "missing";
  constructor(scope: string, id: string, status: CommandStatus | "missing", action: string) {
    super(`cannot ${action} command ${scope}/${id} in status ${status}`);
    this.name = "CommandStateError";
    this.scope = scope;
    this.id = id;
    this.status = status;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Canonical JSON
// ---------------------------------------------------------------------------------------------------------------

function canonicalize(value: unknown, inArray: boolean): string | undefined {
  if (value !== null && typeof value === "object" && typeof (value as { toJSON?: unknown }).toJSON === "function") {
    value = (value as { toJSON: () => unknown }).toJSON();
  }
  if (value === null) return "null";
  switch (typeof value) {
    case "string":
    case "boolean":
      return JSON.stringify(value);
    case "number":
      return Number.isFinite(value) ? JSON.stringify(value) : "null";
    case "bigint":
      throw new TypeError("canonicalJson cannot encode bigint");
    case "undefined":
    case "function":
    case "symbol":
      return inArray ? "null" : undefined;
    case "object":
      break;
  }
  if (Array.isArray(value)) {
    // Index loop (not map/forEach) so sparse holes encode as null instead of producing invalid "[,]".
    const items: string[] = [];
    for (let i = 0; i < value.length; i++) items.push(canonicalize(value[i], true) ?? "null");
    return `[${items.join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const parts: string[] = [];
  for (const key of Object.keys(obj).sort()) {
    const encoded = canonicalize(obj[key], false);
    if (encoded !== undefined) parts.push(`${JSON.stringify(key)}:${encoded}`);
  }
  return `{${parts.join(",")}}`;
}

/** JSON with recursively sorted object keys; `undefined` properties are omitted (as `JSON.stringify` does). */
export function canonicalJson(value: unknown): string {
  return canonicalize(value, false) ?? "null";
}

/** SHA-256 hex digest of the canonical JSON of `payload`. */
export function hashPayload(payload: unknown): string {
  return sha256Hex(canonicalJson(payload));
}

function sha256Hex(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

// ---------------------------------------------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------------------------------------------

const DELIVERY_MODE_CHECK = "CHECK (delivery_mode IN ('local_merge','push','pr'))";

/** `projects` DDL, shared by the base schema and the Stage 3B rebuild migration. */
function projectsTableSql(table: string): string {
  return `CREATE TABLE IF NOT EXISTS ${table} (
  ref TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  source_type TEXT NOT NULL CHECK (source_type IN ('empty','git_url','server_path')),
  source_uri TEXT,
  credential_secret_name TEXT,
  privacy_tier TEXT NOT NULL CHECK (privacy_tier IN ('public','private')),
  delivery_mode TEXT NOT NULL ${DELIVERY_MODE_CHECK},
  default_branch TEXT NOT NULL,
  object_format TEXT NOT NULL CHECK (object_format IN ('sha1','sha256')),
  repo_path TEXT NOT NULL,
  head_commit TEXT,
  status TEXT NOT NULL CHECK (status IN ('ready','error')),
  readiness TEXT NOT NULL,
  last_synced_at TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  check_command TEXT,
  is_self_repo INTEGER NOT NULL DEFAULT 0,
  auto_delivery INTEGER NOT NULL DEFAULT 0,
  grants TEXT NOT NULL DEFAULT '{}',
  forge_config TEXT
)`;
}

/** `tasks` DDL, shared by the base schema and the Stage 3B rebuild migration. */
function tasksTableSql(table: string): string {
  return `CREATE TABLE IF NOT EXISTS ${table} (
  ref TEXT PRIMARY KEY,
  project_ref TEXT NOT NULL,
  origin_kind TEXT NOT NULL CHECK (origin_kind IN ('board','chat')),
  origin_chat_ref TEXT,
  title TEXT NOT NULL,
  prompt TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued','running','waiting_owner','paused','completed','failed','cancelled')),
  privacy_tier TEXT NOT NULL CHECK (privacy_tier IN ('public','private')),
  delivery_mode TEXT NOT NULL ${DELIVERY_MODE_CHECK},
  branch TEXT,
  base_commit TEXT,
  head_commit TEXT,
  worktree_path TEXT,
  worktree_dirty INTEGER NOT NULL DEFAULT 0,
  worker_session_ref TEXT,
  conversation_id INTEGER,
  summary TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT,
  delivery_result TEXT,
  peak_concurrent_impl INTEGER NOT NULL DEFAULT 0,
  role_overrides TEXT NOT NULL DEFAULT '{}',
  changes_requested_count INTEGER NOT NULL DEFAULT 0,
  git_isolation_pending INTEGER NOT NULL DEFAULT 0,
  git_isolated INTEGER NOT NULL DEFAULT 0,
  origin_rule_ref TEXT,
  FOREIGN KEY (project_ref) REFERENCES projects(ref)
)`;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS commands (
  scope TEXT NOT NULL,
  id TEXT NOT NULL,
  type TEXT NOT NULL,
  payload TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  admission_tier TEXT,
  expected_version INTEGER,
  status TEXT NOT NULL CHECK (status IN ('recorded','dispatched','completed','uncertain','failed')),
  result TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (scope, id)
);
CREATE INDEX IF NOT EXISTS commands_status ON commands(status);

CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  type TEXT NOT NULL,
  ref TEXT NOT NULL,
  command_id TEXT,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS events_ref ON events(ref, seq);

CREATE TABLE IF NOT EXISTS scope_versions (
  scope TEXT PRIMARY KEY,
  version INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS refs (
  ref TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  scope TEXT NOT NULL,
  privacy_tier TEXT NOT NULL CHECK (privacy_tier IN ('public','private')),
  metadata TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS decisions (
  ref TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('open','resolved','cancelled')),
  command_scope TEXT NOT NULL,
  command_id TEXT NOT NULL,
  subject_ref TEXT NOT NULL,
  privacy_tier TEXT NOT NULL CHECK (privacy_tier IN ('public','private')),
  details TEXT NOT NULL,
  resolution TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (command_scope, command_id, kind),
  FOREIGN KEY (command_scope, command_id) REFERENCES commands(scope, id)
);
CREATE INDEX IF NOT EXISTS decisions_open ON decisions(command_scope, kind, status);

CREATE TABLE IF NOT EXISTS write_intents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  command_scope TEXT NOT NULL,
  command_id TEXT NOT NULL,
  ref TEXT NOT NULL,
  path TEXT NOT NULL,
  operation TEXT NOT NULL,
  before_hash TEXT,
  expected_after_hash TEXT,
  details TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (command_scope, command_id) REFERENCES commands(scope, id)
);
CREATE INDEX IF NOT EXISTS write_intents_command ON write_intents(command_scope, command_id);

CREATE TABLE IF NOT EXISTS worker_sessions (
  worker_ref TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  role TEXT NOT NULL,
  session_key TEXT NOT NULL,
  privacy_tier TEXT NOT NULL CHECK (privacy_tier IN ('public','private')),
  conversation_id INTEGER UNIQUE,
  is_primary INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  tier_fixed INTEGER NOT NULL DEFAULT 0,
  parent_worker_ref TEXT,
  model_provider TEXT,
  model_id TEXT,
  requested_effort TEXT,
  effective_effort TEXT,
  status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running','answered','failed','cancelled')),
  label TEXT,
  worktree_path TEXT,
  branch TEXT,
  base_commit TEXT,
  head_commit TEXT,
  integration_status TEXT CHECK (integration_status IS NULL OR integration_status IN ('waiting','integrated','not_integrated')),
  answer_seq INTEGER,
  conflict_files TEXT,
  summary TEXT,
  artifact_ref TEXT,
  completed_at TEXT,
  selection_reason TEXT,
  UNIQUE (scope, role, session_key)
);
CREATE UNIQUE INDEX IF NOT EXISTS worker_sessions_primary ON worker_sessions(scope) WHERE is_primary = 1;

CREATE TABLE IF NOT EXISTS jobs (
  ref TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('shell','researcher','check')),
  scope_ref TEXT NOT NULL,
  origin_conversation_id INTEGER,
  origin_tool_call_id TEXT,
  worker_ref TEXT,
  privacy_tier TEXT NOT NULL CHECK (privacy_tier IN ('public','private')),
  status TEXT NOT NULL CHECK (status IN ('running','completed','failed','cancelled','interrupted')),
  label TEXT NOT NULL,
  command TEXT,
  cwd TEXT,
  pid INTEGER,
  pgid INTEGER,
  proc_start_ticks TEXT,
  output_path TEXT,
  exit_code INTEGER,
  signal TEXT,
  duration_ms INTEGER,
  summary TEXT,
  bounded_output TEXT,
  artifact_ref TEXT,
  delivered INTEGER NOT NULL DEFAULT 0,
  metadata TEXT,
  started_at TEXT NOT NULL,
  completed_at TEXT,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS jobs_scope_status ON jobs(scope_ref, status, started_at);
CREATE UNIQUE INDEX IF NOT EXISTS jobs_origin_call ON jobs(origin_conversation_id, origin_tool_call_id) WHERE origin_conversation_id IS NOT NULL AND origin_tool_call_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS auth_enrollment_tokens (
  token_hash TEXT PRIMARY KEY,
  purpose TEXT NOT NULL CHECK (purpose IN ('initial','device','recovery')),
  label TEXT,
  created_by_credential_id TEXT,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS auth_challenges (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('register','authenticate','reauth')),
  challenge TEXT NOT NULL,
  token_hash TEXT,
  session_id TEXT,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS auth_sessions (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  credential_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  absolute_expires_at TEXT NOT NULL,
  reauthenticated_at TEXT NOT NULL,
  revoked_at TEXT
);
CREATE INDEX IF NOT EXISTS auth_sessions_credential ON auth_sessions(credential_id);

${projectsTableSql("projects")};

CREATE TABLE IF NOT EXISTS chats (
  ref TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  privacy_tier TEXT NOT NULL CHECK (privacy_tier IN ('public','private')),
  cwd TEXT NOT NULL,
  conversation_id INTEGER NOT NULL UNIQUE,
  worker_session_ref TEXT NOT NULL UNIQUE,
  active_turn_ref TEXT,
  archived_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  model_provider TEXT,
  model_id TEXT,
  model_mode TEXT NOT NULL DEFAULT 'default',
  selection_reason TEXT
);

${tasksTableSql("tasks")};

CREATE TABLE IF NOT EXISTS task_activity (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_ref TEXT NOT NULL,
  kind TEXT NOT NULL,
  message TEXT NOT NULL,
  data TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY (task_ref) REFERENCES tasks(ref)
);
CREATE INDEX IF NOT EXISTS task_activity_task ON task_activity(task_ref, id);

CREATE TABLE IF NOT EXISTS task_checks (
  check_id TEXT PRIMARY KEY,
  task_ref TEXT NOT NULL,
  project_ref TEXT NOT NULL,
  job_ref TEXT,
  command TEXT NOT NULL,
  candidate_commit TEXT NOT NULL,
  base_commit TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running','passed','failed','invalidated')),
  exit_code INTEGER,
  duration_ms INTEGER,
  artifact_ref TEXT,
  summary TEXT,
  invalidated_reason TEXT,
  created_at TEXT NOT NULL,
  completed_at TEXT,
  FOREIGN KEY (task_ref) REFERENCES tasks(ref),
  FOREIGN KEY (project_ref) REFERENCES projects(ref)
);
CREATE INDEX IF NOT EXISTS task_checks_task ON task_checks(task_ref, created_at);
CREATE INDEX IF NOT EXISTS task_checks_project_base ON task_checks(project_ref, base_commit, status);

CREATE TABLE IF NOT EXISTS turns (
  ref TEXT PRIMARY KEY,
  chat_ref TEXT NOT NULL,
  scope_ref TEXT NOT NULL,
  conversation_id INTEGER NOT NULL,
  prompt TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running','completed','failed','cancelled')),
  submission_id INTEGER,
  error TEXT,
  started_at TEXT NOT NULL,
  completed_at TEXT
);
CREATE INDEX IF NOT EXISTS turns_scope ON turns(scope_ref, started_at);

CREATE TABLE IF NOT EXISTS instructions (
  ref TEXT PRIMARY KEY,
  scope_ref TEXT NOT NULL,
  target_turn_ref TEXT,
  mode TEXT NOT NULL CHECK (mode IN ('queue','steer')),
  content TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued','dispatched','cancelled','missed','completed','failed')),
  client_request_id TEXT,
  submission_id INTEGER,
  reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS instructions_scope_status ON instructions(scope_ref, status, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS instructions_client_req ON instructions(scope_ref, client_request_id) WHERE client_request_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS notifications (
  ref TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  entity_ref TEXT NOT NULL,
  scope_ref TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('unread','read','resolved')),
  data TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  resolved_at TEXT,
  UNIQUE (kind, entity_ref)
);
CREATE INDEX IF NOT EXISTS notifications_status ON notifications(status, created_at);

CREATE TABLE IF NOT EXISTS model_catalog (
  provider TEXT NOT NULL,
  model_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  tier_override TEXT CHECK (tier_override IS NULL OR tier_override IN ('public','private')),
  reasoning_supported INTEGER NOT NULL DEFAULT 0,
  context_window INTEGER NOT NULL DEFAULT 0,
  max_tokens INTEGER NOT NULL DEFAULT 0,
  price_input_per_mtok REAL,
  price_output_per_mtok REAL,
  price_cache_read_per_mtok REAL,
  price_cache_write_per_mtok REAL,
  pricing_source TEXT NOT NULL DEFAULT 'unknown' CHECK (pricing_source IN ('catalog','owner','unknown')),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (provider, model_id)
);

CREATE TABLE IF NOT EXISTS role_outcomes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  role TEXT NOT NULL,
  provider TEXT NOT NULL,
  model_id TEXT NOT NULL,
  scope_ref TEXT NOT NULL,
  task_ref TEXT,
  worker_ref TEXT,
  privacy_tier TEXT NOT NULL CHECK (privacy_tier IN ('public','private')),
  first_pass_accepted INTEGER,
  check_outcome TEXT CHECK (check_outcome IS NULL OR check_outcome IN ('passed','failed','unchecked','invalidated')),
  cost_usd REAL,
  unpriced_tokens INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  sample_key TEXT UNIQUE,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS role_outcomes_lookup ON role_outcomes(role, provider, model_id, created_at);

CREATE TABLE IF NOT EXISTS budget_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  daily_cap_usd REAL,
  monthly_cap_usd REAL,
  provider_limits TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS budget_task_caps (
  task_ref TEXT PRIMARY KEY,
  cap_usd REAL NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS budget_overrides (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  cap_kind TEXT NOT NULL CHECK (cap_kind IN ('daily','monthly','task')),
  period_key TEXT NOT NULL,
  delta_usd REAL NOT NULL,
  decision_ref TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS budget_overrides_period ON budget_overrides(cap_kind, period_key);

CREATE TABLE IF NOT EXISTS budget_usage (
  call_key TEXT PRIMARY KEY,
  scope_ref TEXT NOT NULL,
  task_ref TEXT,
  chat_ref TEXT,
  worker_ref TEXT,
  role TEXT NOT NULL,
  provider TEXT NOT NULL,
  model_id TEXT NOT NULL,
  day_key TEXT NOT NULL,
  month_key TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('reserved','settled','released')),
  reserved_usd REAL,
  actual_cost_usd REAL,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  unpriced_tokens INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  settled_at TEXT
);
CREATE INDEX IF NOT EXISTS budget_usage_day ON budget_usage(day_key, status);
CREATE INDEX IF NOT EXISTS budget_usage_month ON budget_usage(month_key, status);
CREATE INDEX IF NOT EXISTS budget_usage_task ON budget_usage(task_ref, status);
CREATE INDEX IF NOT EXISTS budget_usage_chat ON budget_usage(chat_ref, status);

CREATE TABLE IF NOT EXISTS owner_rules (
  ref TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0,
  settings TEXT NOT NULL DEFAULT '{}',
  enabled_at TEXT,
  last_run_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS rule_activity (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  rule_ref TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('would_open_task','opened_task','commented','would_run','ran','skipped')),
  dedupe_key TEXT,
  summary TEXT NOT NULL,
  task_ref TEXT,
  data TEXT NOT NULL DEFAULT '{}',
  count INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS rule_activity_rule ON rule_activity(rule_ref, updated_at);
CREATE UNIQUE INDEX IF NOT EXISTS rule_activity_dedupe ON rule_activity(rule_ref, dedupe_key) WHERE dedupe_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS system_revisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event TEXT NOT NULL CHECK (event IN ('started','applied','rolled_back')),
  revision TEXT NOT NULL,
  from_revision TEXT,
  -- The checkout's branch at the time, so a rollback stays on the branch it runs on.
  branch TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audited_tasks (
  task_ref TEXT PRIMARY KEY,
  audited_at TEXT NOT NULL,
  -- 0 for the auditor's own proposals, which never count towards a rate.
  eligible INTEGER NOT NULL DEFAULT 1,
  -- Whether the task ran a candidate check, so a check rate counts only tasks that had one.
  has_check INTEGER NOT NULL DEFAULT 0,
  -- Whether any of its conversations ran, so a tool-failure rate counts only tasks that could call a tool.
  ran INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS audit_evidence (
  event_key TEXT PRIMARY KEY,
  signal TEXT NOT NULL,
  task_ref TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '{}',
  proposal_task_ref TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS audit_evidence_signal ON audit_evidence(signal, proposal_task_ref);

CREATE TABLE IF NOT EXISTS error_records (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL CHECK (source IN ('client','server')),
  kind TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  message TEXT NOT NULL,
  stack TEXT,
  occurrences INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS error_records_kind ON error_records(kind, last_seen_at);
CREATE INDEX IF NOT EXISTS error_records_fingerprint ON error_records(fingerprint, last_seen_at);

CREATE TABLE IF NOT EXISTS budget_paused_scopes (
  scope_ref TEXT PRIMARY KEY,
  cap_kind TEXT NOT NULL CHECK (cap_kind IN ('daily','monthly','task')),
  period_key TEXT NOT NULL,
  decision_ref TEXT,
  wait_until TEXT,
  paused_at TEXT NOT NULL
);
`;

/** Stage 3 `worker_sessions` columns, added in place to ledgers created before they existed. */
const WORKER_SESSION_STAGE3_COLUMNS: readonly (readonly [name: string, definition: string])[] = [
  ["tier_fixed", "INTEGER NOT NULL DEFAULT 0"],
  ["parent_worker_ref", "TEXT"],
  ["model_provider", "TEXT"],
  ["model_id", "TEXT"],
  ["requested_effort", "TEXT"],
  ["effective_effort", "TEXT"],
  ["status", "TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running','answered','failed','cancelled'))"],
  ["label", "TEXT"],
  ["worktree_path", "TEXT"],
  ["branch", "TEXT"],
  ["base_commit", "TEXT"],
  ["head_commit", "TEXT"],
  [
    "integration_status",
    "TEXT CHECK (integration_status IS NULL OR integration_status IN ('waiting','integrated','not_integrated'))",
  ],
  ["answer_seq", "INTEGER"],
  ["conflict_files", "TEXT"],
  ["summary", "TEXT"],
  ["artifact_ref", "TEXT"],
  ["completed_at", "TEXT"],
  ["selection_reason", "TEXT"],
];

/** Stage 4A `chats` columns, added in place to ledgers created before they existed. */
const CHAT_STAGE4A_COLUMNS: readonly (readonly [name: string, definition: string])[] = [
  ["model_provider", "TEXT"],
  ["model_id", "TEXT"],
  ["model_mode", "TEXT NOT NULL DEFAULT 'default'"],
  ["selection_reason", "TEXT"],
];

/** Stage 3B `projects` columns, added in place to ledgers created before they existed. */
const PROJECT_STAGE3B_COLUMNS: readonly (readonly [name: string, definition: string])[] = [
  ["check_command", "TEXT"],
  ["is_self_repo", "INTEGER NOT NULL DEFAULT 0"],
  ["auto_delivery", "INTEGER NOT NULL DEFAULT 0"],
  ["grants", "TEXT NOT NULL DEFAULT '{}'"],
  ["forge_config", "TEXT"],
];

/** Stage 3B and 4A `tasks` columns, added in place to ledgers created before they existed. */
const TASK_STAGE3B_COLUMNS: readonly (readonly [name: string, definition: string])[] = [
  ["delivery_result", "TEXT"],
  ["peak_concurrent_impl", "INTEGER NOT NULL DEFAULT 0"],
  ["role_overrides", "TEXT NOT NULL DEFAULT '{}'"],
  ["changes_requested_count", "INTEGER NOT NULL DEFAULT 0"],
  ["git_isolation_pending", "INTEGER NOT NULL DEFAULT 0"],
  ["git_isolated", "INTEGER NOT NULL DEFAULT 0"],
  ["origin_rule_ref", "TEXT"],
];

/**
 * Tables whose `delivery_mode` CHECK predates the `push` mode. SQLite cannot alter a CHECK in place, so such a table
 * is rebuilt from the current DDL (see `Ledger.#rebuildStaleDeliveryTables`).
 */
const DELIVERY_MODE_TABLES: readonly (readonly [table: "projects" | "tasks", ddl: (table: string) => string])[] = [
  ["projects", projectsTableSql],
  ["tasks", tasksTableSql],
];

/**
 * Indexes over migrated columns (and indexes of rebuilt tables); created after the column migration so older ledgers
 * can open.
 */
const POST_MIGRATION_SCHEMA = `
CREATE INDEX IF NOT EXISTS worker_sessions_parent ON worker_sessions(parent_worker_ref, status);
CREATE INDEX IF NOT EXISTS tasks_project_status ON tasks(project_ref, status);
CREATE INDEX IF NOT EXISTS tasks_origin_chat ON tasks(origin_chat_ref);
`;

const TERMINAL_JOB_STATUSES: readonly JobStatus[] = ["completed", "failed", "cancelled", "interrupted"];
const TERMINAL_WORKER_STATUSES: readonly WorkerStatus[] = ["answered", "failed", "cancelled"];

// ---------------------------------------------------------------------------------------------------------------
// Row helpers
// ---------------------------------------------------------------------------------------------------------------

type Row = Record<string, SQLOutputValue>;

function text(row: Row, key: string): string {
  const value = row[key];
  if (typeof value !== "string") throw new TypeError(`ledger column ${key} is not text`);
  return value;
}

function textOrNull(row: Row, key: string): string | null {
  const value = row[key];
  return value === null || value === undefined ? null : String(value);
}

function int(row: Row, key: string): number {
  const value = row[key];
  if (typeof value === "number") return value;
  if (typeof value === "bigint") return Number(value);
  throw new TypeError(`ledger column ${key} is not an integer`);
}

function intOrNull(row: Row, key: string): number | null {
  const value = row[key];
  return value === null || value === undefined ? null : int(row, key);
}

function json(row: Row, key: string): unknown {
  const value = textOrNull(row, key);
  return value === null ? null : (JSON.parse(value) as unknown);
}

function encode(value: unknown): string {
  return canonicalJson(value === undefined ? null : value);
}

function tier(row: Row, key: string): PrivacyTier {
  const value = text(row, key);
  if (!isPrivacyTier(value)) throw new TypeError(`ledger column ${key} holds an unknown tier: ${value}`);
  return value;
}

function nowIso(): string {
  return new Date().toISOString();
}

function toCommand(row: Row): CommandRecord {
  return {
    id: text(row, "id"),
    scope: text(row, "scope"),
    type: text(row, "type"),
    payloadHash: text(row, "payload_hash"),
    expectedVersion: intOrNull(row, "expected_version"),
    status: text(row, "status") as CommandStatus,
    result: json(row, "result"),
    createdAt: text(row, "created_at"),
    updatedAt: text(row, "updated_at"),
  };
}

function toEvent(row: Row): EventRecord {
  return {
    seq: int(row, "seq"),
    ts: text(row, "ts"),
    type: text(row, "type"),
    ref: text(row, "ref"),
    commandId: textOrNull(row, "command_id"),
    data: json(row, "data"),
  };
}

function toDecision(row: Row): DecisionRecord {
  return {
    ref: text(row, "ref") as CanonicalRef,
    kind: text(row, "kind"),
    status: text(row, "status") as DecisionStatus,
    commandScope: text(row, "command_scope"),
    commandId: text(row, "command_id"),
    subjectRef: text(row, "subject_ref"),
    privacyTier: tier(row, "privacy_tier"),
    details: json(row, "details"),
    resolution: json(row, "resolution"),
    createdAt: text(row, "created_at"),
    updatedAt: text(row, "updated_at"),
  };
}

function toRefRecord(row: Row): RefRecord {
  return {
    ref: text(row, "ref") as CanonicalRef,
    kind: text(row, "kind") as RefKind,
    scope: text(row, "scope"),
    privacyTier: tier(row, "privacy_tier"),
    metadata: json(row, "metadata"),
    createdAt: text(row, "created_at"),
  };
}

function toWriteIntent(row: Row): WriteIntentRecord {
  return {
    id: int(row, "id"),
    commandScope: text(row, "command_scope"),
    commandId: text(row, "command_id"),
    ref: text(row, "ref"),
    path: text(row, "path"),
    operation: text(row, "operation"),
    beforeHash: textOrNull(row, "before_hash"),
    expectedAfterHash: textOrNull(row, "expected_after_hash"),
    details: json(row, "details"),
    createdAt: text(row, "created_at"),
  };
}

function toWorkerSession(row: Row): WorkerSessionRecord {
  return {
    workerRef: text(row, "worker_ref") as CanonicalRef,
    scope: text(row, "scope"),
    role: text(row, "role"),
    sessionKey: text(row, "session_key"),
    privacyTier: tier(row, "privacy_tier"),
    conversationId: intOrNull(row, "conversation_id"),
    primary: int(row, "is_primary") === 1,
    tierFixed: int(row, "tier_fixed") === 1,
    parentWorkerRef: textOrNull(row, "parent_worker_ref"),
    modelProvider: textOrNull(row, "model_provider"),
    modelId: textOrNull(row, "model_id"),
    requestedEffort: textOrNull(row, "requested_effort") as ReasoningEffort | null,
    effectiveEffort: textOrNull(row, "effective_effort") as ReasoningEffort | null,
    selectionReason: textOrNull(row, "selection_reason"),
    status: text(row, "status") as WorkerStatus,
    label: textOrNull(row, "label"),
    worktreePath: textOrNull(row, "worktree_path"),
    branch: textOrNull(row, "branch"),
    baseCommit: textOrNull(row, "base_commit"),
    headCommit: textOrNull(row, "head_commit"),
    integrationStatus: textOrNull(row, "integration_status") as IntegrationStatus | null,
    answerSeq: intOrNull(row, "answer_seq"),
    conflictFiles: stringArrayOrNull(json(row, "conflict_files")),
    summary: textOrNull(row, "summary"),
    artifactRef: textOrNull(row, "artifact_ref"),
    completedAt: textOrNull(row, "completed_at"),
    createdAt: text(row, "created_at"),
    updatedAt: text(row, "updated_at"),
  };
}

function stringArrayOrNull(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  return value.filter((item): item is string => typeof item === "string");
}

function toJob(row: Row): JobRecord {
  return {
    jobRef: text(row, "ref"),
    kind: text(row, "kind") as JobKind,
    scopeRef: text(row, "scope_ref"),
    originConversationId: intOrNull(row, "origin_conversation_id"),
    originToolCallId: textOrNull(row, "origin_tool_call_id"),
    workerRef: textOrNull(row, "worker_ref"),
    privacyTier: tier(row, "privacy_tier"),
    status: text(row, "status") as JobStatus,
    label: text(row, "label"),
    command: textOrNull(row, "command"),
    cwd: textOrNull(row, "cwd"),
    pid: intOrNull(row, "pid"),
    pgid: intOrNull(row, "pgid"),
    procStartTicks: textOrNull(row, "proc_start_ticks"),
    outputPath: textOrNull(row, "output_path"),
    exitCode: intOrNull(row, "exit_code"),
    signal: textOrNull(row, "signal"),
    durationMs: intOrNull(row, "duration_ms"),
    summary: textOrNull(row, "summary"),
    boundedOutput: textOrNull(row, "bounded_output"),
    artifactRef: textOrNull(row, "artifact_ref"),
    delivered: int(row, "delivered") === 1,
    metadata: asNullableObject(json(row, "metadata")),
    startedAt: text(row, "started_at"),
    completedAt: textOrNull(row, "completed_at"),
    updatedAt: text(row, "updated_at"),
  };
}

function toEnrollmentToken(row: Row): EnrollmentTokenRecord {
  return {
    tokenHash: text(row, "token_hash"),
    purpose: text(row, "purpose") as EnrollmentPurpose,
    label: textOrNull(row, "label"),
    createdByCredentialId: textOrNull(row, "created_by_credential_id"),
    expiresAt: text(row, "expires_at"),
    usedAt: textOrNull(row, "used_at"),
    createdAt: text(row, "created_at"),
  };
}

function toAuthChallenge(row: Row): AuthChallengeRecord {
  return {
    id: text(row, "id"),
    kind: text(row, "kind") as AuthChallengeKind,
    challenge: text(row, "challenge"),
    tokenHash: textOrNull(row, "token_hash"),
    sessionId: textOrNull(row, "session_id"),
    expiresAt: text(row, "expires_at"),
    usedAt: textOrNull(row, "used_at"),
    createdAt: text(row, "created_at"),
  };
}

function toAuthSession(row: Row): AuthSessionRecord {
  return {
    id: text(row, "id"),
    tokenHash: text(row, "token_hash"),
    credentialId: text(row, "credential_id"),
    createdAt: text(row, "created_at"),
    lastSeenAt: text(row, "last_seen_at"),
    expiresAt: text(row, "expires_at"),
    absoluteExpiresAt: text(row, "absolute_expires_at"),
    reauthenticatedAt: text(row, "reauthenticated_at"),
    revokedAt: textOrNull(row, "revoked_at"),
  };
}

function asNullableObject(value: unknown): Record<string, unknown> | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  return { value };
}

function toProject(row: Row): ProjectRecord {
  return {
    projectRef: text(row, "ref"),
    slug: text(row, "slug"),
    name: text(row, "name"),
    sourceType: text(row, "source_type") as ProjectSourceType,
    sourceUri: textOrNull(row, "source_uri"),
    credentialSecretName: textOrNull(row, "credential_secret_name"),
    privacyTier: tier(row, "privacy_tier"),
    deliveryMode: text(row, "delivery_mode") as DeliveryMode,
    defaultBranch: text(row, "default_branch"),
    objectFormat: text(row, "object_format") as GitObjectFormat,
    repoPath: text(row, "repo_path"),
    headCommit: textOrNull(row, "head_commit"),
    status: text(row, "status") as ProjectStatus,
    readiness: json(row, "readiness") as ProjectReadiness,
    lastSyncedAt: textOrNull(row, "last_synced_at"),
    lastError: textOrNull(row, "last_error"),
    checkCommand: textOrNull(row, "check_command"),
    isSelfRepo: int(row, "is_self_repo") === 1,
    autoDelivery: int(row, "auto_delivery") === 1,
    grants: normalizeGrants(json(row, "grants") as Partial<ProjectGrants> | null),
    forge: normalizeForge(json(row, "forge_config")),
    createdAt: text(row, "created_at"),
    updatedAt: text(row, "updated_at"),
  };
}

/** Merges `patch` over `base`, coercing every field to its `ProjectGrants` shape (unknown values fall back to `base`). */
function normalizeGrants(
  patch: Partial<ProjectGrants> | null | undefined,
  base: ProjectGrants = DEFAULT_PROJECT_GRANTS,
): ProjectGrants {
  const src: Partial<ProjectGrants> = patch !== null && typeof patch === "object" && !Array.isArray(patch) ? patch : {};
  const remoteName = src.remoteName !== undefined ? src.remoteName : base.remoteName;
  const allowedBranches = src.allowedBranches !== undefined ? src.allowedBranches : base.allowedBranches;
  return {
    remotePush: typeof src.remotePush === "boolean" ? src.remotePush : base.remotePush,
    openPr: typeof src.openPr === "boolean" ? src.openPr : base.openPr,
    remoteName: typeof remoteName === "string" && remoteName.trim() !== "" ? remoteName.trim() : null,
    allowedBranches: Array.isArray(allowedBranches)
      ? allowedBranches.filter((branch): branch is string => typeof branch === "string" && branch.trim() !== "")
      : null,
  };
}

function normalizeForge(value: unknown): ProjectForgeConfig | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const src = value as Record<string, unknown>;
  if (src["kind"] !== "github" && src["kind"] !== "mock") return null;
  const optionalString = (key: string): string | undefined => (typeof src[key] === "string" ? (src[key] as string) : undefined);
  const apiBaseUrl = optionalString("apiBaseUrl");
  const owner = optionalString("owner");
  const repo = optionalString("repo");
  const remoteName = optionalString("remoteName");
  const tokenSecretName = src["tokenSecretName"];
  return {
    kind: src["kind"],
    ...(apiBaseUrl !== undefined ? { apiBaseUrl } : {}),
    ...(owner !== undefined ? { owner } : {}),
    ...(repo !== undefined ? { repo } : {}),
    ...(remoteName !== undefined ? { remoteName } : {}),
    ...(typeof tokenSecretName === "string" || tokenSecretName === null ? { tokenSecretName } : {}),
  };
}

function encodeForge(forge: ProjectForgeConfig | null): string | null {
  if (forge === null) return null;
  const normalized = normalizeForge(forge);
  if (!normalized) throw new TypeError(`invalid forge config kind: ${String((forge as { kind?: unknown }).kind)}`);
  return encode(normalized);
}

function deliveryResultOrNull(value: unknown): TaskDeliveryResult | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  return typeof (value as { kind?: unknown }).kind === "string" ? (value as TaskDeliveryResult) : null;
}

const DELIVERY_MODES: readonly DeliveryMode[] = ["local_merge", "push", "pr"];

function assertDeliveryMode(value: unknown): asserts value is DeliveryMode {
  if (!(DELIVERY_MODES as readonly unknown[]).includes(value)) throw new TypeError(`invalid delivery mode: ${String(value)}`);
}

const TASK_CHECK_STATUSES: readonly TaskCheckStatus[] = ["running", "passed", "failed", "invalidated"];

function toTaskCheck(row: Row): TaskCheckRecord {
  return {
    checkId: text(row, "check_id"),
    taskRef: text(row, "task_ref"),
    projectRef: text(row, "project_ref"),
    jobRef: textOrNull(row, "job_ref"),
    command: text(row, "command"),
    candidateCommit: text(row, "candidate_commit"),
    baseCommit: text(row, "base_commit"),
    status: text(row, "status") as TaskCheckStatus,
    exitCode: intOrNull(row, "exit_code"),
    durationMs: intOrNull(row, "duration_ms"),
    artifactRef: textOrNull(row, "artifact_ref"),
    summary: textOrNull(row, "summary"),
    invalidatedReason: textOrNull(row, "invalidated_reason"),
    createdAt: text(row, "created_at"),
    completedAt: textOrNull(row, "completed_at"),
  };
}

function toChat(row: Row): ChatRecord {
  const model = modelRefOrNull(textOrNull(row, "model_provider"), textOrNull(row, "model_id"));
  const storedMode = text(row, "model_mode");
  return {
    chatRef: text(row, "ref"),
    title: text(row, "title"),
    privacyTier: tier(row, "privacy_tier"),
    cwd: text(row, "cwd"),
    conversationId: int(row, "conversation_id"),
    workerSessionRef: text(row, "worker_session_ref"),
    activeTurnRef: textOrNull(row, "active_turn_ref"),
    archivedAt: textOrNull(row, "archived_at"),
    model,
    modelMode: storedMode === "automatic" || storedMode === "explicit" ? storedMode : model ? "explicit" : "default",
    selectionReason: textOrNull(row, "selection_reason"),
    createdAt: text(row, "created_at"),
    updatedAt: text(row, "updated_at"),
  };
}

function modelRefOrNull(provider: string | null, modelId: string | null): RoleModelRef | null {
  return provider !== null && modelId !== null ? { provider, modelId } : null;
}

function realOrNull(row: Row, key: string): number | null {
  const value = row[key];
  return value === null || value === undefined ? null : Number(value);
}

/** Keeps only valid roles, efforts and `{ provider, modelId }` models (or `null`) of a stored role override map. */
function normalizeRoleOverrides(value: unknown): RoleOverridesMap {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return {};
  const out: Partial<Record<WorkerRole, { model?: RoleModelRef | null; reasoningEffort?: ReasoningEffort }>> = {};
  for (const [role, entry] of Object.entries(value as Record<string, unknown>)) {
    if (!isWorkerRole(role) || entry === null || typeof entry !== "object" || Array.isArray(entry)) continue;
    const { model, reasoningEffort } = entry as Record<string, unknown>;
    const settings: { model?: RoleModelRef | null; reasoningEffort?: ReasoningEffort } = {};
    if (model === null) settings.model = null;
    else if (model && typeof model === "object") {
      const ref = model as Record<string, unknown>;
      if (typeof ref["provider"] === "string" && typeof ref["modelId"] === "string") {
        settings.model = { provider: ref["provider"], modelId: ref["modelId"] };
      }
    }
    if (isReasoningEffort(reasoningEffort)) settings.reasoningEffort = reasoningEffort;
    if (Object.keys(settings).length > 0) out[role] = settings;
  }
  return out;
}

function toCatalogModel(row: Row): ModelCatalogEntry {
  const tierOverride = textOrNull(row, "tier_override");
  return {
    provider: text(row, "provider"),
    modelId: text(row, "model_id"),
    displayName: text(row, "display_name"),
    tierOverride: isPrivacyTier(tierOverride) ? tierOverride : null,
    reasoningSupported: int(row, "reasoning_supported") === 1,
    contextWindow: int(row, "context_window"),
    maxTokens: int(row, "max_tokens"),
    priceInputPerMtok: realOrNull(row, "price_input_per_mtok"),
    priceOutputPerMtok: realOrNull(row, "price_output_per_mtok"),
    priceCacheReadPerMtok: realOrNull(row, "price_cache_read_per_mtok"),
    priceCacheWritePerMtok: realOrNull(row, "price_cache_write_per_mtok"),
    pricingSource: text(row, "pricing_source") as PricingSource,
    updatedAt: text(row, "updated_at"),
  };
}

function budgetSpendWhere(filter: BudgetSpendFilter): { clause: string; params: SQLInputValue[] } {
  const where: string[] = [];
  const params: SQLInputValue[] = [];
  for (const [column, value] of [
    ["day_key", filter.dayKey], ["month_key", filter.monthKey], ["task_ref", filter.taskRef], ["chat_ref", filter.chatRef],
  ] as const) {
    if (value === undefined) continue;
    where.push(`${column} = ?`);
    params.push(value);
  }
  return { clause: where.length > 0 ? `WHERE ${where.join(" AND ")}` : "", params };
}

function toOwnerRule(row: Row): OwnerRuleRecord {
  const settings = json(row, "settings");
  return {
    ruleRef: text(row, "ref"),
    kind: text(row, "kind"),
    enabled: int(row, "enabled") === 1,
    settings: settings && typeof settings === "object" && !Array.isArray(settings) ? settings as Record<string, unknown> : {},
    enabledAt: textOrNull(row, "enabled_at"),
    lastRunAt: textOrNull(row, "last_run_at"),
    updatedAt: text(row, "updated_at"),
  };
}

function toRuleActivity(row: Row): RuleActivityRecord {
  const data = json(row, "data");
  return {
    id: int(row, "id"),
    ruleRef: text(row, "rule_ref"),
    action: text(row, "action") as RuleActivityAction,
    dedupeKey: textOrNull(row, "dedupe_key"),
    summary: text(row, "summary"),
    taskRef: textOrNull(row, "task_ref"),
    data: data && typeof data === "object" && !Array.isArray(data) ? data as Record<string, unknown> : {},
    count: int(row, "count"),
    createdAt: text(row, "created_at"),
    updatedAt: text(row, "updated_at"),
  };
}

function toAuditEvidence(row: Row): AuditEvidenceRecord {
  const detail = json(row, "detail");
  return {
    eventKey: text(row, "event_key"),
    signal: text(row, "signal"),
    taskRef: text(row, "task_ref"),
    detail: detail && typeof detail === "object" && !Array.isArray(detail) ? detail as Record<string, unknown> : {},
    proposalTaskRef: textOrNull(row, "proposal_task_ref"),
    createdAt: text(row, "created_at"),
  };
}

function toErrorRecord(row: Row): ErrorRecord {
  return {
    errorId: text(row, "id"),
    source: text(row, "source") as ErrorSource,
    kind: text(row, "kind"),
    message: text(row, "message"),
    stack: textOrNull(row, "stack"),
    occurrences: int(row, "occurrences"),
    createdAt: text(row, "created_at"),
    lastSeenAt: text(row, "last_seen_at"),
  };
}

function toBudgetUsage(row: Row): BudgetUsageRecord {
  return {
    callKey: text(row, "call_key"),
    scopeRef: text(row, "scope_ref"),
    taskRef: textOrNull(row, "task_ref"),
    chatRef: textOrNull(row, "chat_ref"),
    workerRef: textOrNull(row, "worker_ref"),
    role: text(row, "role"),
    provider: text(row, "provider"),
    modelId: text(row, "model_id"),
    dayKey: text(row, "day_key"),
    monthKey: text(row, "month_key"),
    status: text(row, "status") as BudgetUsageStatus,
    reservedUsd: realOrNull(row, "reserved_usd"),
    actualCostUsd: realOrNull(row, "actual_cost_usd"),
    inputTokens: int(row, "input_tokens"),
    outputTokens: int(row, "output_tokens"),
    cacheReadTokens: int(row, "cache_read_tokens"),
    cacheWriteTokens: int(row, "cache_write_tokens"),
    unpricedTokens: int(row, "unpriced_tokens"),
    createdAt: text(row, "created_at"),
    settledAt: textOrNull(row, "settled_at"),
  };
}

function toBudgetPausedScope(row: Row): BudgetPausedScopeRecord {
  return {
    scopeRef: text(row, "scope_ref"),
    capKind: text(row, "cap_kind") as BudgetCapKind,
    periodKey: text(row, "period_key"),
    decisionRef: textOrNull(row, "decision_ref"),
    waitUntil: textOrNull(row, "wait_until"),
    pausedAt: text(row, "paused_at"),
  };
}

/** Keeps only positive finite limits; anything else is `null` (unlimited). */
function normalizeProviderLimits(value: unknown): Record<string, ProviderRateLimits> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return {};
  const limit = (raw: unknown) => typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? raw : null;
  const out: Record<string, ProviderRateLimits> = {};
  for (const [provider, entry] of Object.entries(value as Record<string, unknown>)) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    const limits = {
      maxConcurrent: limit(record["maxConcurrent"]) === null ? null : Math.floor(limit(record["maxConcurrent"])!),
      maxRpm: limit(record["maxRpm"]),
      maxTpm: limit(record["maxTpm"]),
    };
    if (limits.maxConcurrent !== null || limits.maxRpm !== null || limits.maxTpm !== null) out[provider] = limits;
  }
  return out;
}

function toRoleOutcome(row: Row): RoleOutcomeRecord {
  const firstPass = intOrNull(row, "first_pass_accepted");
  return {
    id: int(row, "id"),
    role: text(row, "role") as WorkerRole,
    provider: text(row, "provider"),
    modelId: text(row, "model_id"),
    scopeRef: text(row, "scope_ref"),
    taskRef: textOrNull(row, "task_ref"),
    workerRef: textOrNull(row, "worker_ref"),
    privacyTier: tier(row, "privacy_tier"),
    firstPassAccepted: firstPass === null ? null : firstPass === 1,
    checkOutcome: textOrNull(row, "check_outcome") as CheckOutcomeKind | null,
    costUsd: realOrNull(row, "cost_usd"),
    unpricedTokens: int(row, "unpriced_tokens"),
    inputTokens: int(row, "input_tokens"),
    outputTokens: int(row, "output_tokens"),
    sampleKey: text(row, "sample_key"),
    createdAt: text(row, "created_at"),
  };
}

type CatalogPrices = Pick<
  ModelCatalogEntry,
  "priceInputPerMtok" | "priceOutputPerMtok" | "priceCacheReadPerMtok" | "priceCacheWritePerMtok" | "pricingSource"
>;

/**
 * The unpriced invariant: a price is known only when an input or output rate is. Unknown pricing stores `null` rates
 * (never `0`); only the owner may record an explicit `0` rate.
 */
function normalizeCatalogPrices(prices: CatalogPrices): CatalogPrices {
  const rates = [prices.priceInputPerMtok, prices.priceOutputPerMtok, prices.priceCacheReadPerMtok, prices.priceCacheWritePerMtok];
  for (const rate of rates) {
    if (rate !== null && !(Number.isFinite(rate) && rate >= 0)) throw new TypeError(`invalid model price: ${String(rate)}`);
  }
  const positive = (rate: number | null) => rate !== null && rate > 0;
  const known = prices.pricingSource === "owner"
    ? prices.priceInputPerMtok !== null || prices.priceOutputPerMtok !== null
    : prices.pricingSource === "catalog" && (positive(prices.priceInputPerMtok) || positive(prices.priceOutputPerMtok));
  return known
    ? prices
    : { priceInputPerMtok: null, priceOutputPerMtok: null, priceCacheReadPerMtok: null, priceCacheWritePerMtok: null, pricingSource: "unknown" };
}

function toTask(row: Row): TaskRecord {
  return {
    taskRef: text(row, "ref"),
    projectRef: text(row, "project_ref"),
    originKind: text(row, "origin_kind") as TaskOriginKind,
    originChatRef: textOrNull(row, "origin_chat_ref"),
    title: text(row, "title"),
    prompt: text(row, "prompt"),
    status: text(row, "status") as TaskStatus,
    privacyTier: tier(row, "privacy_tier"),
    deliveryMode: text(row, "delivery_mode") as DeliveryMode,
    branch: textOrNull(row, "branch"),
    baseCommit: textOrNull(row, "base_commit"),
    headCommit: textOrNull(row, "head_commit"),
    worktreePath: textOrNull(row, "worktree_path"),
    worktreeDirty: int(row, "worktree_dirty") === 1,
    workerSessionRef: textOrNull(row, "worker_session_ref"),
    conversationId: intOrNull(row, "conversation_id"),
    summary: textOrNull(row, "summary"),
    error: textOrNull(row, "error"),
    deliveryResult: deliveryResultOrNull(json(row, "delivery_result")),
    peakConcurrentImpl: int(row, "peak_concurrent_impl"),
    roleOverrides: normalizeRoleOverrides(json(row, "role_overrides")),
    changesRequestedCount: int(row, "changes_requested_count"),
    gitIsolationPending: int(row, "git_isolation_pending") === 1,
    gitIsolated: int(row, "git_isolated") === 1,
    originRuleRef: textOrNull(row, "origin_rule_ref"),
    createdAt: text(row, "created_at"),
    updatedAt: text(row, "updated_at"),
    completedAt: textOrNull(row, "completed_at"),
  };
}

function toTaskActivity(row: Row): TaskActivityRecord {
  return {
    activityId: int(row, "id"),
    taskRef: text(row, "task_ref"),
    kind: text(row, "kind"),
    message: text(row, "message"),
    data: asNullableObject(json(row, "data")),
    createdAt: text(row, "created_at"),
  };
}

function toTurn(row: Row): TurnRecord {
  return {
    turnRef: text(row, "ref"),
    chatRef: text(row, "chat_ref"),
    scopeRef: text(row, "scope_ref"),
    conversationId: int(row, "conversation_id"),
    prompt: text(row, "prompt"),
    status: text(row, "status") as TurnStatus,
    submissionId: intOrNull(row, "submission_id"),
    error: textOrNull(row, "error"),
    startedAt: text(row, "started_at"),
    completedAt: textOrNull(row, "completed_at"),
  };
}

function toInstruction(row: Row): InstructionRecord {
  return {
    instructionRef: text(row, "ref"),
    scopeRef: text(row, "scope_ref"),
    targetTurnRef: textOrNull(row, "target_turn_ref"),
    mode: text(row, "mode") as InstructionMode,
    content: text(row, "content"),
    status: text(row, "status") as InstructionStatus,
    clientRequestId: textOrNull(row, "client_request_id"),
    submissionId: intOrNull(row, "submission_id"),
    reason: textOrNull(row, "reason"),
    createdAt: text(row, "created_at"),
    updatedAt: text(row, "updated_at"),
  };
}

function toNotification(row: Row): NotificationRecord {
  return {
    notificationRef: text(row, "ref"),
    kind: text(row, "kind"),
    ref: text(row, "entity_ref"),
    scopeRef: text(row, "scope_ref"),
    title: text(row, "title"),
    body: text(row, "body"),
    status: text(row, "status") as "unread" | "read" | "resolved",
    data: asNullableObject(json(row, "data")),
    createdAt: text(row, "created_at"),
    updatedAt: text(row, "updated_at"),
    resolvedAt: textOrNull(row, "resolved_at"),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Ledger
// ---------------------------------------------------------------------------------------------------------------

/** Neul's SQLite ledger (`ledger/neul.db`): commands, events, decisions, refs, write intents and worker sessions. */
export class Ledger {
  readonly path: string;
  readonly #db: DatabaseSync;
  readonly #statements = new Map<string, StatementSync>();
  readonly #eventListeners = new Set<(event: EventRecord) => void>();
  #txEvents: EventRecord[] = [];
  #topologyVersion = 0;

  get topologyVersion(): number {
    return this.#topologyVersion;
  }

  constructor(dbPath: string) {
    this.path = dbPath;
    if (dbPath !== ":memory:") fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.#db = new DatabaseSync(dbPath);
    this.#db.exec("PRAGMA busy_timeout = 5000");
    this.#db.exec("PRAGMA journal_mode = WAL");
    this.#db.exec("PRAGMA synchronous = FULL");
    this.#migrate();
  }

  #columnNames(table: string): Set<string> {
    return new Set(
      this.#db
        .prepare(`PRAGMA table_info("${table}")`)
        .all()
        .map((row) => String(row["name"])),
    );
  }

  /**
   * Inspects and updates the schema under one write lock so concurrent opens can safely migrate the same ledger.
   * SQLite requires foreign keys to be disabled outside the transaction while referenced tables are rebuilt.
   */
  #migrate(): void {
    this.#db.exec("PRAGMA foreign_keys = OFF");
    try {
      this.#transaction(() => {
        this.#db.exec(SCHEMA);
        const needsGitIsolationBackfill = !this.#columnNames("tasks").has("git_isolated");
        this.#rebuildStaleDeliveryTables();
        for (const [table, columns] of [
          ["worker_sessions", WORKER_SESSION_STAGE3_COLUMNS],
          ["projects", PROJECT_STAGE3B_COLUMNS],
          ["tasks", TASK_STAGE3B_COLUMNS],
          ["chats", CHAT_STAGE4A_COLUMNS],
        ] as const) {
          const existing = this.#columnNames(table);
          for (const [name, definition] of columns) {
            if (!existing.has(name)) this.#db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
          }
        }
        if (needsGitIsolationBackfill) {
          this.#db.exec(`UPDATE tasks SET git_isolation_pending = 1
            WHERE privacy_tier = 'private'
              AND project_ref IN (SELECT ref FROM projects WHERE privacy_tier = 'public')`);
        }
        if (!this.#columnNames("commands").has("admission_tier")) {
          this.#db.exec("ALTER TABLE commands ADD COLUMN admission_tier TEXT");
          // Older dispatches wrapped caller input. Verify the original hash before unwrapping.
          for (const row of this.#all("SELECT scope, id, payload, payload_hash FROM commands WHERE json_type(payload) = 'object'")) {
            const payload = asObject(json(row, "payload"));
            if (Object.hasOwn(payload, "input") && isPrivacyTier(payload.privacyTier)) {
              const original = canonicalJson(payload.input);
              if (sha256Hex(original) === text(row, "payload_hash")) {
                this.#run("UPDATE commands SET payload = ?, admission_tier = ? WHERE scope = ? AND id = ?",
                  original, payload.privacyTier, text(row, "scope"), text(row, "id"));
              }
            }
          }
          // These internal turn records stored their execution tier directly in their input.
          this.#run(`UPDATE commands SET admission_tier = json_extract(payload, '$.privacyTier')
            WHERE admission_tier IS NULL AND status = 'dispatched' AND type IN ('chat.turn', 'task.turn', 'worker.impl')
              AND json_extract(payload, '$.privacyTier') IN ('public', 'private')`);
        }
        this.#db.exec(POST_MIGRATION_SCHEMA);
      });
    } finally {
      this.#db.exec("PRAGMA foreign_keys = ON");
    }
  }

  /**
   * Widens the old delivery mode CHECK by copying each affected table into the current schema.
   * Runs in the migration transaction and checks for new foreign key violations before it can commit.
   */
  #rebuildStaleDeliveryTables(): void {
    const stale = DELIVERY_MODE_TABLES.filter(([table]) => {
      const row = this.#db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
      const sql = row ? row["sql"] : null;
      return typeof sql === "string" && !sql.includes("'push'");
    });
    if (stale.length === 0) return;
    const violationsBefore = this.#db.prepare("PRAGMA foreign_key_check").all().length;
    for (const [table, ddl] of stale) {
      const temp = `${table}__stage3b_rebuild`;
      this.#db.exec(ddl(temp));
      const target = this.#columnNames(temp);
      const shared = [...this.#columnNames(table)].filter((name) => target.has(name));
      const columns = shared.map((name) => `"${name}"`).join(", ");
      this.#db.exec(`INSERT INTO ${temp} (${columns}) SELECT ${columns} FROM ${table}`);
      this.#db.exec(`DROP TABLE ${table}`);
      this.#db.exec(`ALTER TABLE ${temp} RENAME TO ${table}`);
    }
    const newViolations = this.#db.prepare("PRAGMA foreign_key_check").all().length - violationsBefore;
    if (newViolations > 0) {
      throw new Error(`ledger migration would add ${newViolations} foreign key violation(s); rolled back`);
    }
  }

  static open(dbPath: string): Ledger {
    return new Ledger(dbPath);
  }

  // -- infrastructure -------------------------------------------------------------------------------------------

  #stmt(sql: string): StatementSync {
    let statement = this.#statements.get(sql);
    if (!statement) {
      statement = this.#db.prepare(sql);
      this.#statements.set(sql, statement);
    }
    return statement;
  }

  #get(sql: string, ...params: SQLInputValue[]): Row | undefined {
    return this.#stmt(sql).get(...params);
  }

  #all(sql: string, ...params: SQLInputValue[]): Row[] {
    return this.#stmt(sql).all(...params);
  }

  #run(sql: string, ...params: SQLInputValue[]): { changes: number; lastInsertRowid: number } {
    const result = this.#stmt(sql).run(...params);
    return { changes: Number(result.changes), lastInsertRowid: Number(result.lastInsertRowid) };
  }

  #notifyEvents(events: readonly EventRecord[]): void {
    if (this.#eventListeners.size === 0) return;
    for (const event of events) {
      for (const listener of [...this.#eventListeners]) {
        try {
          listener(event);
        } catch {
          // Isolate listener failures from ledger commits.
        }
      }
    }
  }

  /** Runs several synchronous ledger writes as one SQLite transaction: all of them commit, or none does. */
  atomically<T>(fn: () => T): T {
    return this.#transaction(fn);
  }

  /** Runs `fn` inside `BEGIN IMMEDIATE ... COMMIT`, rolling back on any throw. Nested calls join the outer TX. */
  #transaction<T>(fn: () => T): T {
    if (this.#db.isTransaction) return fn();
    this.#db.exec("BEGIN IMMEDIATE");
    let result: T;
    let committedEvents: EventRecord[] = [];
    try {
      result = fn();
      this.#db.exec("COMMIT");
      committedEvents = this.#txEvents;
      this.#txEvents = [];
    } catch (error) {
      this.#txEvents = [];
      if (this.#db.isTransaction) this.#db.exec("ROLLBACK");
      throw error;
    }
    if (committedEvents.length > 0) this.#notifyEvents(committedEvents);
    return result;
  }

  #insertEvent(input: AppendEventInput, ts: string = nowIso()): EventRecord {
    const commandId = input.commandId ?? null;
    const data = input.data === undefined ? null : input.data;
    const { lastInsertRowid } = this.#run(
      "INSERT INTO events (ts, type, ref, command_id, data) VALUES (?, ?, ?, ?, ?)",
      ts,
      input.type,
      input.ref,
      commandId,
      encode(data),
    );
    const event: EventRecord = {
      seq: lastInsertRowid,
      ts,
      type: input.type,
      ref: input.ref,
      commandId,
      data: JSON.parse(encode(data)),
    };
    if (this.#db.isTransaction) {
      this.#txEvents.push(event);
    } else {
      this.#notifyEvents([event]);
    }
    return event;
  }

  #requireCommand(scope: string, id: string, action: string): StoredCommandRecord {
    const command = this.getCommand(scope, id);
    if (!command) throw new CommandStateError(scope, id, "missing", action);
    return command;
  }

  #scopeVersion(scope: string): number {
    const row = this.#get("SELECT version FROM scope_versions WHERE scope = ?", scope);
    return row ? int(row, "version") : 0;
  }

  #insertRef(input: RegisterRefInput, ts: string): RefRecord {
    const parsed = parseRef(input.ref);
    if (!parsed) throw new RefAccessDeniedError("invalid_ref", input.ref);
    if (!isPrivacyTier(input.privacyTier)) throw new TypeError(`invalid privacy tier: ${String(input.privacyTier)}`);
    this.#run(
      "INSERT INTO refs (ref, kind, scope, privacy_tier, metadata, created_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(ref) DO NOTHING",
      parsed.ref,
      parsed.kind,
      input.scope,
      input.privacyTier,
      encode(input.metadata ?? null),
      ts,
    );
    const record = this.getRefRecord(parsed.ref);
    if (!record) throw new Error(`failed to register ref ${parsed.ref}`);
    if (record.scope !== input.scope) throw new RefConflictError(parsed.ref, "scope", record.scope, input.scope);
    if (record.privacyTier !== input.privacyTier) {
      throw new RefConflictError(parsed.ref, "privacyTier", record.privacyTier, input.privacyTier);
    }
    return record;
  }

  // -- commands -------------------------------------------------------------------------------------------------

  recordCommand(input: RecordCommandInput): RecordCommandResult {
    // Serialize once: the stored payload text is exactly what was hashed.
    const payloadJson = canonicalJson(input.payload);
    const payloadHash = sha256Hex(payloadJson);
    return this.#transaction(() => {
      const existingRow = this.#get("SELECT * FROM commands WHERE scope = ? AND id = ?", input.scope, input.id);
      if (existingRow) {
        const existing = toCommand(existingRow);
        if (existing.payloadHash !== payloadHash || existing.type !== input.type) {
          throw new CommandConflictError(input.scope, input.id, existing.payloadHash, payloadHash);
        }
        return { outcome: "deduplicated", command: existing };
      }
      const current = this.#scopeVersion(input.scope);
      if (input.expectedVersion !== null && input.expectedVersion !== current) {
        throw new VersionConflictError(input.scope, input.expectedVersion, current);
      }
      const ts = nowIso();
      this.#run(
        `INSERT INTO commands (scope, id, type, payload, payload_hash, expected_version, status, result, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'recorded', NULL, ?, ?)`,
        input.scope,
        input.id,
        input.type,
        payloadJson,
        payloadHash,
        input.expectedVersion,
        ts,
        ts,
      );
      const version = current + 1;
      this.#run(
        "INSERT INTO scope_versions (scope, version) VALUES (?, ?) ON CONFLICT(scope) DO UPDATE SET version = excluded.version",
        input.scope,
        version,
      );
      this.#insertEvent(
        {
          type: "command.recorded",
          ref: input.ref,
          commandId: input.id,
          data: { scope: input.scope, type: input.type, payloadHash, expectedVersion: input.expectedVersion, version },
        },
        ts,
      );
      return { outcome: "recorded", command: this.#requireCommand(input.scope, input.id, "record"), version };
    });
  }

  getCommandAdmissionTier(scope: string, id: string): PrivacyTier | null {
    const tier = this.#get("SELECT admission_tier FROM commands WHERE scope = ? AND id = ?", scope, id)?.admission_tier;
    return isPrivacyTier(tier) ? tier : null;
  }

  /** `recorded -> dispatched` plus a `command.dispatched` event. Idempotent when already dispatched. */
  markDispatched(scope: string, id: string, ref: string, data?: unknown, admittedTier?: PrivacyTier): CommandRecord {
    return this.#transaction(() => {
      const command = this.#requireCommand(scope, id, "dispatch");
      if (command.status !== "recorded" && command.status !== "dispatched") {
        throw new CommandStateError(scope, id, command.status, "dispatch");
      }
      const ts = nowIso();
      if (admittedTier !== undefined) {
        this.#run("UPDATE commands SET admission_tier = ?, updated_at = ? WHERE scope = ? AND id = ?", admittedTier, ts, scope, id);
      }
      if (command.status === "dispatched") return this.#requireCommand(scope, id, "dispatch");
      this.#run("UPDATE commands SET status = 'dispatched', updated_at = ? WHERE scope = ? AND id = ?", ts, scope, id);
      this.#insertEvent({ type: "command.dispatched", ref, commandId: id, data: { ...asObject(data), scope } }, ts);
      return this.#requireCommand(scope, id, "dispatch");
    });
  }

  /** Stores the result and a `command.completed` event. Idempotent (returns the stored record) once completed. */
  completeCommand(scope: string, id: string, ref: string, result: unknown): CommandRecord {
    return this.#transaction(() => {
      const command = this.#requireCommand(scope, id, "complete");
      if (command.status === "completed") return command;
      if (command.status !== "recorded" && command.status !== "dispatched") {
        throw new CommandStateError(scope, id, command.status, "complete");
      }
      const ts = nowIso();
      this.#run(
        "UPDATE commands SET status = 'completed', result = ?, updated_at = ? WHERE scope = ? AND id = ?",
        encode(result),
        ts,
        scope,
        id,
      );
      this.#insertEvent({ type: "command.completed", ref, commandId: id, data: { scope, result: result ?? null } }, ts);
      return this.#requireCommand(scope, id, "complete");
    });
  }

  /** Stores the error as the result and a `command.failed` event. Idempotent once failed. */
  failCommand(scope: string, id: string, ref: string, errorInfo: unknown): CommandRecord {
    return this.#transaction(() => {
      const command = this.#requireCommand(scope, id, "fail");
      if (command.status === "failed") return command;
      if (command.status !== "recorded" && command.status !== "dispatched") {
        throw new CommandStateError(scope, id, command.status, "fail");
      }
      const ts = nowIso();
      this.#run(
        "UPDATE commands SET status = 'failed', result = ?, updated_at = ? WHERE scope = ? AND id = ?",
        encode(errorInfo),
        ts,
        scope,
        id,
      );
      this.#insertEvent({ type: "command.failed", ref, commandId: id, data: { scope, error: errorInfo ?? null } }, ts);
      return this.#requireCommand(scope, id, "fail");
    });
  }

  /**
   * Marks the command `uncertain` and opens exactly one decision of `decisionKind` for it. A repeat call returns the
   * decision already recorded for `(scope, id, decisionKind)`, open or resolved, without new events.
   */
  markUncertainAndOpenDecision(input: MarkUncertainInput): MarkUncertainResult {
    return this.#transaction(() => {
      const command = this.#requireCommand(input.scope, input.id, "mark uncertain");
      const existingRow = this.#get(
        "SELECT * FROM decisions WHERE command_scope = ? AND command_id = ? AND kind = ?",
        input.scope,
        input.id,
        input.decisionKind,
      );
      if (existingRow) return { outcome: "existing", decision: toDecision(existingRow), command };
      if (command.status !== "recorded" && command.status !== "dispatched" && command.status !== "uncertain") {
        throw new CommandStateError(input.scope, input.id, command.status, "mark uncertain");
      }
      const ts = nowIso();
      this.#run(
        "UPDATE commands SET status = 'uncertain', updated_at = ? WHERE scope = ? AND id = ?",
        ts,
        input.scope,
        input.id,
      );
      const decisionRef = mintRef("decision");
      this.#run(
        `INSERT INTO decisions (ref, kind, status, command_scope, command_id, subject_ref, privacy_tier, details, resolution, created_at, updated_at)
         VALUES (?, ?, 'open', ?, ?, ?, ?, ?, NULL, ?, ?)`,
        decisionRef,
        input.decisionKind,
        input.scope,
        input.id,
        input.ref,
        input.privacyTier,
        encode(input.details),
        ts,
        ts,
      );
      this.#insertRef(
        {
          ref: decisionRef,
          scope: input.scope,
          privacyTier: input.privacyTier,
          metadata: { kind: input.decisionKind, commandScope: input.scope, commandId: input.id, subjectRef: input.ref },
        },
        ts,
      );
      this.#run(
        `INSERT INTO notifications (ref, kind, entity_ref, scope_ref, title, body, status, data, created_at, updated_at, resolved_at)
         VALUES (?, ?, ?, ?, ?, ?, 'unread', ?, ?, ?, NULL)
         ON CONFLICT(kind, entity_ref) DO NOTHING`,
        `notif:${crypto.randomUUID()}`,
        input.decisionKind,
        decisionRef,
        input.scope,
        input.decisionKind === "uncertain_write" ? "Uncertain write needs confirmation" : `Decision: ${input.decisionKind}`,
        `Confirm decision ${decisionRef} in ${input.scope}`,
        encode({ decisionRef, kind: input.decisionKind, scope: input.scope, subjectRef: input.ref, details: input.details ?? null }),
        ts,
        ts,
      );
      this.#insertEvent(
        { type: "command.uncertain", ref: input.ref, commandId: input.id, data: { scope: input.scope, decisionRef } },
        ts,
      );
      this.#insertEvent(
        {
          type: "decision.opened",
          ref: decisionRef,
          commandId: input.id,
          data: { kind: input.decisionKind, scope: input.scope, subjectRef: input.ref, details: input.details ?? null },
        },
        ts,
      );
      const decision = this.getDecision(decisionRef);
      if (!decision) throw new Error(`failed to open decision ${decisionRef}`);
      return { outcome: "opened", decision, command: this.#requireCommand(input.scope, input.id, "mark uncertain") };
    });
  }

  openQuestionDecision(input: OpenQuestionDecisionInput): {
    decision: DecisionRecord;
    notification: NotificationRecord;
  } {
    return this.#transaction(() => {
      const commandId = input.commandId ?? `question:${crypto.randomUUID()}`;
      const existingRow = this.#get(
        "SELECT * FROM decisions WHERE command_scope = ? AND command_id = ? AND kind = 'question'",
        input.scopeRef,
        commandId,
      );
      if (existingRow) {
        const existingDecision = toDecision(existingRow);
        const existingNotif = this.getNotificationByEntity("question", existingDecision.ref);
        if (!existingNotif) throw new Error(`missing notification for question ${existingDecision.ref}`);
        return { decision: existingDecision, notification: existingNotif };
      }
      const ts = nowIso();
      const existingCommand = this.getCommand(input.scopeRef, commandId);
      if (!existingCommand) {
        const version = this.#scopeVersion(input.scopeRef) + 1;
        const payloadJson = encode({
          scopeRef: input.scopeRef,
          subjectRef: input.subjectRef,
          question: input.question,
          options: input.options ?? [],
          allowFreeform: input.allowFreeform ?? true,
        });
        this.#run(
          `INSERT INTO commands (scope, id, type, payload, payload_hash, expected_version, status, result, created_at, updated_at)
           VALUES (?, ?, 'board.ask_owner', ?, ?, NULL, 'uncertain', NULL, ?, ?)`,
          input.scopeRef,
          commandId,
          payloadJson,
          sha256Hex(payloadJson),
          ts,
          ts,
        );
        this.#run(
          "INSERT INTO scope_versions (scope, version) VALUES (?, ?) ON CONFLICT(scope) DO UPDATE SET version = excluded.version",
          input.scopeRef,
          version,
        );
      } else {
        this.#run(
          "UPDATE commands SET status = 'uncertain', updated_at = ? WHERE scope = ? AND id = ?",
          ts,
          input.scopeRef,
          commandId,
        );
      }
      const decisionRef = mintRef("decision");
      const details = {
        question: input.question,
        options: input.options ?? [],
        allowFreeform: input.allowFreeform ?? true,
        toolCallId: input.toolCallId ?? null,
        piTaskId: input.piTaskId ?? null,
        conversationId: input.conversationId ?? null,
        subjectRef: input.subjectRef,
      };
      this.#run(
        `INSERT INTO decisions (ref, kind, status, command_scope, command_id, subject_ref, privacy_tier, details, resolution, created_at, updated_at)
         VALUES (?, 'question', 'open', ?, ?, ?, ?, ?, NULL, ?, ?)`,
        decisionRef,
        input.scopeRef,
        commandId,
        input.subjectRef,
        input.privacyTier,
        encode(details),
        ts,
        ts,
      );
      this.#insertRef(
        {
          ref: decisionRef,
          scope: input.scopeRef,
          privacyTier: input.privacyTier,
          metadata: { kind: "question", commandScope: input.scopeRef, commandId, subjectRef: input.subjectRef },
        },
        ts,
      );
      const notificationRef = `notif:${crypto.randomUUID()}`;
      this.#run(
        `INSERT INTO notifications (ref, kind, entity_ref, scope_ref, title, body, status, data, created_at, updated_at, resolved_at)
         VALUES (?, 'question', ?, ?, ?, ?, 'unread', ?, ?, ?, NULL)
         ON CONFLICT(kind, entity_ref) DO NOTHING`,
        notificationRef,
        decisionRef,
        input.scopeRef,
        input.title ?? "Owner input needed",
        input.question,
        encode({
          decisionRef,
          scopeRef: input.scopeRef,
          subjectRef: input.subjectRef,
          options: input.options ?? [],
          allowFreeform: input.allowFreeform ?? true,
        }),
        ts,
        ts,
      );
      if (input.subjectRef.startsWith("task:")) {
        const { changes } = this.#run(
          "UPDATE tasks SET status = 'waiting_owner', updated_at = ? WHERE ref = ? AND status IN ('queued','running')",
          ts,
          input.subjectRef,
        );
        if (changes) this.#topologyVersion += 1;
      }
      this.#insertEvent(
        {
          type: "decision.opened",
          ref: decisionRef,
          commandId,
          data: {
            kind: "question",
            scope: input.scopeRef,
            subjectRef: input.subjectRef,
            notificationRef,
            details,
          },
        },
        ts,
      );
      const decision = this.getDecision(decisionRef);
      const notification = this.getNotificationByEntity("question", decisionRef);
      if (!decision || !notification) throw new Error(`failed to open question decision ${decisionRef}`);
      return { decision, notification };
    });
  }

  cancelOpenDecisionsForScope(scope: string, reason = "scope_cancelled"): DecisionRecord[] {
    return this.#transaction(() =>
      this.#cancelOpenDecisionRows(
        this.#all("SELECT * FROM decisions WHERE command_scope = ? AND status = 'open' ORDER BY created_at, ref", scope),
        reason,
      ),
    );
  }

  /**
   * Like `cancelOpenDecisionsForScope`, limited to decisions whose `kind` is in `kinds`: atomically marks them
   * `cancelled` (failing their still-uncertain commands and resolving their notifications) and emits
   * `decision.cancelled` events. An empty `kinds` cancels nothing.
   */
  cancelOpenDecisionsByKinds(scope: string, kinds: readonly string[], reason: string): DecisionRecord[] {
    const unique = [...new Set(kinds)];
    if (unique.length === 0) return [];
    return this.#transaction(() =>
      this.#cancelOpenDecisionRows(
        this.#all(
          `SELECT * FROM decisions WHERE command_scope = ? AND status = 'open' AND kind IN (${unique.map(() => "?").join(", ")})
           ORDER BY created_at, ref`,
          scope,
          ...unique,
        ),
        reason,
      ),
    );
  }

  /** Cancels the given open decision rows; must run inside a transaction. */
  #cancelOpenDecisionRows(openRows: readonly Row[], reason: string): DecisionRecord[] {
    if (openRows.length === 0) return [];
    const ts = nowIso();
    const cancelled: DecisionRecord[] = [];
    const resolutionJson = encode({ cancelled: true, reason });
    for (const row of openRows) {
      const dec = toDecision(row);
      const res = this.#run(
        "UPDATE decisions SET status = 'cancelled', resolution = ?, updated_at = ? WHERE ref = ? AND status = 'open'",
        resolutionJson,
        ts,
        dec.ref,
      );
      if (res.changes !== 1) continue;
      this.#run(
        "UPDATE commands SET status = 'failed', result = ?, updated_at = ? WHERE scope = ? AND id = ? AND status = 'uncertain'",
        resolutionJson,
        ts,
        dec.commandScope,
        dec.commandId,
      );
      this.#run(
        "UPDATE notifications SET status = 'resolved', resolved_at = ?, updated_at = ? WHERE entity_ref = ? AND status != 'resolved'",
        ts,
        ts,
        dec.ref,
      );
      this.#insertEvent(
        {
          type: "decision.cancelled",
          ref: dec.ref,
          commandId: dec.commandId,
          data: { kind: dec.kind, scope: dec.commandScope, subjectRef: dec.subjectRef, reason },
        },
        ts,
      );
      const updated = this.getDecision(dec.ref);
      if (updated) cancelled.push(updated);
    }
    return cancelled;
  }

  /**
   * Resolves an open decision and, when it was the command's last open decision and the command is still `uncertain`,
   * completes the command with `commandResult` (plus a `command.completed` event), in one transaction. A late or
   * repeated answer throws `DecisionConflictError` and never replaces the recorded one.
   */
  resolveDecision(decisionRef: string, resolution: unknown, commandResult: unknown = null): DecisionRecord {
    return this.#transaction(() => {
      const decision = this.getDecision(decisionRef);
      if (!decision) throw new DecisionConflictError(decisionRef, "missing");
      if (decision.status !== "open") throw new DecisionConflictError(decisionRef, decision.status);
      const ts = nowIso();
      const updated = this.#run(
        "UPDATE decisions SET status = 'resolved', resolution = ?, updated_at = ? WHERE ref = ? AND status = 'open'",
        encode(resolution),
        ts,
        decisionRef,
      );
      if (updated.changes !== 1) throw new DecisionConflictError(decisionRef, "resolved");
      this.#run(
        "UPDATE notifications SET status = 'resolved', resolved_at = ?, updated_at = ? WHERE entity_ref = ? AND status != 'resolved'",
        ts,
        ts,
        decisionRef,
      );
      const otherOpen = this.#get(
        "SELECT 1 AS found FROM decisions WHERE command_scope = ? AND command_id = ? AND status = 'open' AND ref != ? LIMIT 1",
        decision.commandScope,
        decision.commandId,
        decisionRef,
      );
      const command = this.getCommand(decision.commandScope, decision.commandId);
      const completeCommand = otherOpen === undefined && command?.status === "uncertain";
      if (completeCommand) {
        this.#run(
          "UPDATE commands SET status = 'completed', result = ?, updated_at = ? WHERE scope = ? AND id = ? AND status = 'uncertain'",
          encode(commandResult),
          ts,
          decision.commandScope,
          decision.commandId,
        );
      }
      this.#insertEvent(
        {
          type: "decision.resolved",
          ref: decisionRef,
          commandId: decision.commandId,
          data: { kind: decision.kind, scope: decision.commandScope, resolution: resolution ?? null },
        },
        ts,
      );
      if (completeCommand) {
        this.#insertEvent(
          {
            type: "command.completed",
            ref: decision.subjectRef,
            commandId: decision.commandId,
            data: { scope: decision.commandScope, result: commandResult ?? null, decisionRef },
          },
          ts,
        );
      }
      const resolved = this.getDecision(decisionRef);
      if (!resolved) throw new Error(`decision ${decisionRef} vanished`);
      return resolved;
    });
  }

  getCommand(scope: string, id: string): StoredCommandRecord | undefined {
    const row = this.#get("SELECT * FROM commands WHERE scope = ? AND id = ?", scope, id);
    return row ? { ...toCommand(row), payload: json(row, "payload") } : undefined;
  }

  listCommandsByStatus(status: CommandStatus | readonly CommandStatus[]): StoredCommandRecord[] {
    const statuses = typeof status === "string" ? [status] : [...status];
    if (statuses.length === 0) return [];
    const placeholders = statuses.map(() => "?").join(", ");
    return this.#all(
      // rowid order is durable recording order, even for commands recorded within the same millisecond.
      `SELECT * FROM commands WHERE status IN (${placeholders}) ORDER BY rowid ASC`,
      ...statuses,
    ).map((row) => ({ ...toCommand(row), payload: json(row, "payload") }));
  }

  getScopeVersion(scope: string): number {
    return this.#scopeVersion(scope);
  }

  // -- decisions ------------------------------------------------------------------------------------------------

  getDecision(decisionRef: string): DecisionRecord | undefined {
    const row = this.#get("SELECT * FROM decisions WHERE ref = ?", decisionRef);
    return row ? toDecision(row) : undefined;
  }

  listDecisions(query: ListDecisionsQuery = {}): DecisionRecord[] {
    const where: string[] = [];
    const params: SQLInputValue[] = [];
    if (query.status !== undefined) {
      where.push("status = ?");
      params.push(query.status);
    }
    if (query.commandScope !== undefined) {
      where.push("command_scope = ?");
      params.push(query.commandScope);
    }
    if (query.kind !== undefined) {
      where.push("kind = ?");
      params.push(query.kind);
    }
    const clause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    return this.#all(`SELECT * FROM decisions ${clause} ORDER BY created_at, ref`, ...params).map(toDecision);
  }

  hasOpenDecisionForScope(scope: string, kind?: string): boolean {
    const row =
      kind === undefined
        ? this.#get("SELECT 1 AS found FROM decisions WHERE command_scope = ? AND status = 'open' LIMIT 1", scope)
        : this.#get(
            "SELECT 1 AS found FROM decisions WHERE command_scope = ? AND kind = ? AND status = 'open' LIMIT 1",
            scope,
            kind,
          );
    return row !== undefined;
  }

  // -- events ---------------------------------------------------------------------------------------------------

  appendEvent(input: AppendEventInput): EventRecord {
    return this.#transaction(() => this.#insertEvent(input));
  }

  onEvent(listener: (event: EventRecord) => void): () => void {
    this.#eventListeners.add(listener);
    return () => {
      this.#eventListeners.delete(listener);
    };
  }

  getEventSequenceBounds(): { earliestSeq: number | null; latestSeq: number } {
    const row = this.#get("SELECT MIN(seq) AS min_seq, MAX(seq) AS max_seq FROM events");
    const earliestSeq = row ? intOrNull(row, "min_seq") : null;
    const latestSeq = row ? (intOrNull(row, "max_seq") ?? 0) : 0;
    return { earliestSeq, latestSeq };
  }

  listEvents(query: ListEventsQuery = {}): EventRecord[] {
    const where: string[] = ["seq > ?"];
    const params: SQLInputValue[] = [query.afterSeq ?? 0];
    if (query.ref !== undefined) {
      where.push("ref = ?");
      params.push(query.ref);
    }
    if (query.type !== undefined) {
      where.push("type = ?");
      params.push(query.type);
    }
    const limit = Math.max(1, Math.min(query.limit ?? 1000, 10_000));
    params.push(limit);
    return this.#all(`SELECT * FROM events WHERE ${where.join(" AND ")} ORDER BY seq LIMIT ?`, ...params).map(toEvent);
  }

  // -- write intents --------------------------------------------------------------------------------------------

  recordWriteIntent(input: RecordWriteIntentInput): WriteIntentRecord {
    return this.#transaction(() => {
      const ts = nowIso();
      const { lastInsertRowid } = this.#run(
        `INSERT INTO write_intents (command_scope, command_id, ref, path, operation, before_hash, expected_after_hash, details, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        input.commandScope,
        input.commandId,
        input.ref,
        input.path,
        input.operation,
        input.beforeHash ?? null,
        input.expectedAfterHash ?? null,
        encode(input.details ?? null),
        ts,
      );
      const row = this.#get("SELECT * FROM write_intents WHERE id = ?", lastInsertRowid);
      if (!row) throw new Error("failed to record write intent");
      return toWriteIntent(row);
    });
  }

  listWriteIntents(query: ListWriteIntentsQuery = {}): WriteIntentRecord[] {
    const where: string[] = [];
    const params: SQLInputValue[] = [];
    if (query.commandScope !== undefined) {
      where.push("command_scope = ?");
      params.push(query.commandScope);
    }
    if (query.commandId !== undefined) {
      where.push("command_id = ?");
      params.push(query.commandId);
    }
    const clause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    return this.#all(`SELECT * FROM write_intents ${clause} ORDER BY id`, ...params).map(toWriteIntent);
  }

  // -- refs -----------------------------------------------------------------------------------------------------

  /**
   * Registers a ref's owning scope and tier. Idempotent for the same scope and tier (the original record, metadata
   * included, is kept); a different scope or tier throws `RefConflictError`.
   */
  registerRef(input: RegisterRefInput): RefRecord {
    return this.#transaction(() => this.#insertRef(input, nowIso()));
  }

  getRefRecord(ref: string): RefRecord | undefined {
    const row = this.#get("SELECT * FROM refs WHERE ref = ?", ref);
    return row ? toRefRecord(row) : undefined;
  }

  /**
   * Resolves `rawRef` for `caller`: the ref must be canonical, registered, owned by a scope the caller is authorized
   * for, and at a tier the caller may receive. Only then is metadata (and an optional bounded excerpt) returned.
   */
  resolveRef(rawRef: string, caller: CallerScope, excerptReader?: ExcerptReader): ResolvedRef {
    const parsed = parseRef(rawRef);
    if (!parsed) throw new RefAccessDeniedError("invalid_ref", rawRef);
    const record = this.getRefRecord(parsed.ref);
    if (!record) throw new RefAccessDeniedError("not_found", rawRef);
    if (!isScopeAuthorized(caller, record.scope)) throw new RefAccessDeniedError("scope_unauthorized", rawRef);
    if (!canAccessTier(caller.privacyTier, record.privacyTier)) throw new RefAccessDeniedError("privacy_tier", rawRef);
    // A job row lagging behind its attached artifact's tier must never disclose that artifact.
    const attachedRef = parsed.ref.startsWith("job:") ? this.getJob(parsed.ref)?.artifactRef : undefined;
    if (attachedRef) {
      const attached = this.getRefRecord(attachedRef);
      if (!attached || !canAccessTier(caller.privacyTier, attached.privacyTier)) {
        throw new RefAccessDeniedError("privacy_tier", rawRef);
      }
    }
    const excerpt = excerptReader?.(parsed.ref);
    return excerpt ? { ...record, id: parsed.id, excerpt } : { ...record, id: parsed.id };
  }

  // -- worker sessions ------------------------------------------------------------------------------------------

  /**
   * Returns the worker session for `(scope, role, sessionKey)`, creating it (with a new `worker:<uuid>` ref) if absent. A
   * `conversationId` given for an existing session without one is attached. An existing session with a different
   * privacy tier or a different bound conversation throws `WorkerSessionConflictError`.
   */
  getOrCreateWorkerSession(input: GetOrCreateWorkerSessionInput): WorkerSessionRecord {
    const sessionKey = input.sessionKey ?? "";
    return this.#transaction(() => {
      const existing = this.#get(
        "SELECT * FROM worker_sessions WHERE scope = ? AND role = ? AND session_key = ?",
        input.scope,
        input.role,
        sessionKey,
      );
      if (existing) {
        const record = toWorkerSession(existing);
        if (record.privacyTier !== input.privacyTier) {
          throw new WorkerSessionConflictError(
            record.workerRef,
            `privacy tier is ${record.privacyTier}, not ${input.privacyTier}`,
          );
        }
        if (input.conversationId != null && record.conversationId !== null && record.conversationId !== input.conversationId) {
          throw new WorkerSessionConflictError(
            record.workerRef,
            `already bound to conversation ${record.conversationId}, not ${input.conversationId}`,
          );
        }
        if (record.conversationId === null && input.conversationId != null) {
          return this.setWorkerSessionConversation(record.workerRef, input.conversationId);
        }
        return record;
      }
      const ts = nowIso();
      const workerRef = mintRef("worker");
      const status = input.status ?? "running";
      this.#run(
        `INSERT INTO worker_sessions (worker_ref, scope, role, session_key, privacy_tier, conversation_id, is_primary, created_at,
           updated_at, tier_fixed, parent_worker_ref, model_provider, model_id, requested_effort, effective_effort, status,
           label, worktree_path, branch, base_commit, head_commit, integration_status, summary, artifact_ref, completed_at,
           selection_reason)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        workerRef,
        input.scope,
        input.role,
        sessionKey,
        input.privacyTier,
        input.conversationId ?? null,
        input.primary ? 1 : 0,
        ts,
        ts,
        input.tierFixed ? 1 : 0,
        input.parentWorkerRef ?? null,
        input.modelProvider ?? null,
        input.modelId ?? null,
        input.requestedEffort ?? null,
        input.effectiveEffort ?? null,
        status,
        input.label ?? null,
        input.worktreePath ?? null,
        input.branch ?? null,
        input.baseCommit ?? null,
        input.headCommit ?? null,
        input.integrationStatus ?? null,
        input.summary ?? null,
        input.artifactRef ?? null,
        TERMINAL_WORKER_STATUSES.includes(status) ? ts : null,
        input.selectionReason ?? null,
      );
      this.#insertRef(
        { ref: workerRef, scope: input.scope, privacyTier: input.privacyTier, metadata: { role: input.role, sessionKey } },
        ts,
      );
      const row = this.#get("SELECT * FROM worker_sessions WHERE worker_ref = ?", workerRef);
      if (!row) throw new Error(`failed to create worker session ${workerRef}`);
      this.#topologyVersion += 1;
      return toWorkerSession(row);
    });
  }

  /** Attaches a Pi Durable conversation to a worker session; a different existing conversation is a conflict. */
  setWorkerSessionConversation(workerRef: string, conversationId: number): WorkerSessionRecord {
    return this.#transaction(() => {
      const row = this.#get("SELECT * FROM worker_sessions WHERE worker_ref = ?", workerRef);
      if (!row) throw new Error(`unknown worker session ${workerRef}`);
      const record = toWorkerSession(row);
      if (record.conversationId === conversationId) return record;
      if (record.conversationId !== null) {
        throw new Error(`worker session ${workerRef} is already bound to conversation ${record.conversationId}`);
      }
      this.#run(
        "UPDATE worker_sessions SET conversation_id = ?, updated_at = ? WHERE worker_ref = ?",
        conversationId,
        nowIso(),
        workerRef,
      );
      const updated = this.#get("SELECT * FROM worker_sessions WHERE worker_ref = ?", workerRef);
      if (!updated) throw new Error(`worker session ${workerRef} vanished`);
      this.#topologyVersion += 1;
      return toWorkerSession(updated);
    });
  }

  getWorkerSession(workerRef: string): WorkerSessionRecord | undefined {
    const row = this.#get("SELECT * FROM worker_sessions WHERE worker_ref = ?", workerRef);
    return row ? toWorkerSession(row) : undefined;
  }

  /**
   * Applies `patch` to a worker session. A status transition is recorded as a `worker.status_changed` event; moving
   * to a terminal status (`answered | failed | cancelled`) stamps `completed_at` unless the patch sets it.
   */
  updateWorkerSession(workerRef: string, patch: UpdateWorkerSessionInput): WorkerSessionRecord {
    return this.#transaction(() => {
      const current = this.getWorkerSession(workerRef);
      if (!current) throw new Error(`unknown worker session ${workerRef}`);
      // An answer artifact written before a concurrent tier raise is attached at no less than the session's live tier.
      if (patch.artifactRef != null) this.#raiseAttachedArtifactPrivacyTier(patch.artifactRef, current.privacyTier);
      const ts = nowIso();
      const sets: string[] = [];
      const params: SQLInputValue[] = [];
      const set = (column: string, value: SQLInputValue | undefined) => {
        if (value === undefined) return;
        sets.push(`${column} = ?`);
        params.push(value);
      };
      set("tier_fixed", patch.tierFixed === undefined ? undefined : patch.tierFixed ? 1 : 0);
      set("parent_worker_ref", patch.parentWorkerRef);
      set("model_provider", patch.modelProvider);
      set("model_id", patch.modelId);
      set("requested_effort", patch.requestedEffort);
      set("effective_effort", patch.effectiveEffort);
      set("selection_reason", patch.selectionReason);
      set("status", patch.status);
      set("label", patch.label);
      set("worktree_path", patch.worktreePath);
      set("branch", patch.branch);
      set("base_commit", patch.baseCommit);
      set("head_commit", patch.headCommit);
      set("integration_status", patch.integrationStatus);
      set("answer_seq", patch.answerSeq);
      set("conflict_files", patch.conflictFiles === undefined ? undefined : patch.conflictFiles === null ? null : encode([...patch.conflictFiles]));
      set("summary", patch.summary);
      set("artifact_ref", patch.artifactRef);
      const statusChanged = patch.status !== undefined && patch.status !== current.status;
      let completedAt = patch.completedAt;
      if (completedAt === undefined && statusChanged && TERMINAL_WORKER_STATUSES.includes(patch.status!) && current.completedAt === null) {
        completedAt = ts;
      }
      set("completed_at", completedAt);
      if (sets.length === 0) return current;
      sets.push("updated_at = ?");
      params.push(ts);
      this.#run(`UPDATE worker_sessions SET ${sets.join(", ")} WHERE worker_ref = ?`, ...params, workerRef);
      if (statusChanged) {
        this.#insertEvent(
          {
            type: "worker.status_changed",
            ref: workerRef,
            data: { scope: current.scope, role: current.role, from: current.status, status: patch.status },
          },
          ts,
        );
      }
      const updated = this.getWorkerSession(workerRef);
      if (!updated) throw new Error(`worker session ${workerRef} vanished`);
      this.#topologyVersion += 1;
      return updated;
    });
  }

  /**
   * Gives the worker the next answer sequence number in `scope` (`MAX(answer_seq) + 1`, starting at 1) in one
   * transaction. Idempotent: a worker that already has an `answerSeq` is returned unchanged.
   */
  assignNextWorkerAnswerSeq(scope: string, workerRef: string): WorkerSessionRecord {
    return this.#transaction(() => {
      const current = this.getWorkerSession(workerRef);
      if (!current) throw new Error(`unknown worker session ${workerRef}`);
      if (current.scope !== scope) {
        throw new WorkerSessionConflictError(workerRef, `worker session ${workerRef} belongs to scope ${current.scope}, not ${scope}`);
      }
      if (current.answerSeq !== null) return current;
      const row = this.#get("SELECT COALESCE(MAX(answer_seq), 0) + 1 AS next_seq FROM worker_sessions WHERE scope = ?", scope);
      const nextSeq = row ? int(row, "next_seq") : 1;
      this.#run(
        "UPDATE worker_sessions SET answer_seq = ?, updated_at = ? WHERE worker_ref = ? AND answer_seq IS NULL",
        nextSeq,
        nowIso(),
        workerRef,
      );
      const updated = this.getWorkerSession(workerRef);
      if (!updated) throw new Error(`worker session ${workerRef} vanished`);
      this.#topologyVersion += 1;
      return updated;
    });
  }

  listWorkerSessions(filter: ListWorkerSessionsFilter = {}): WorkerSessionRecord[] {
    const where: string[] = [];
    const params: SQLInputValue[] = [];
    const addIn = (column: string, value: string | readonly string[] | undefined) => {
      if (value === undefined) return;
      const values = typeof value === "string" ? [value] : [...value];
      if (values.length === 0) {
        where.push("0");
        return;
      }
      where.push(`${column} IN (${values.map(() => "?").join(", ")})`);
      params.push(...values);
    };
    if (filter.scope !== undefined) {
      where.push("scope = ?");
      params.push(filter.scope);
    }
    addIn("role", filter.role);
    addIn("status", filter.status);
    if (filter.parentWorkerRef !== undefined) {
      where.push("parent_worker_ref = ?");
      params.push(filter.parentWorkerRef);
    }
    addIn("integration_status", filter.integrationStatus);
    const clause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    return this.#all(`SELECT * FROM worker_sessions ${clause} ORDER BY created_at, rowid`, ...params).map(toWorkerSession);
  }

  getWorkerSessionByConversationId(conversationId: number): WorkerSessionRecord | undefined {
    const row = this.#get("SELECT * FROM worker_sessions WHERE conversation_id = ?", conversationId);
    return row ? toWorkerSession(row) : undefined;
  }

  /** The primary worker session of `scope`, or the earliest primary session of any scope when `scope` is omitted. */
  getPrimaryWorkerSession(scope?: string): WorkerSessionRecord | undefined {
    const row =
      scope === undefined
        ? this.#get("SELECT * FROM worker_sessions WHERE is_primary = 1 ORDER BY created_at, worker_ref LIMIT 1")
        : this.#get("SELECT * FROM worker_sessions WHERE is_primary = 1 AND scope = ? LIMIT 1", scope);
    return row ? toWorkerSession(row) : undefined;
  }

  // -- auth -----------------------------------------------------------------------------------------------------

  createEnrollmentToken(input: CreateEnrollmentTokenInput): EnrollmentTokenRecord {
    return this.#transaction(() => {
      const createdAt = input.createdAt ?? nowIso();
      this.#run(
        `INSERT INTO auth_enrollment_tokens (token_hash, purpose, label, created_by_credential_id, expires_at, used_at, created_at)
         VALUES (?, ?, ?, ?, ?, NULL, ?)`,
        input.tokenHash,
        input.purpose,
        input.label ?? null,
        input.createdByCredentialId ?? null,
        input.expiresAt,
        createdAt,
      );
      const row = this.#get("SELECT * FROM auth_enrollment_tokens WHERE token_hash = ?", input.tokenHash);
      if (!row) throw new Error("failed to create enrollment token");
      return toEnrollmentToken(row);
    });
  }

  getEnrollmentToken(tokenHash: string): EnrollmentTokenRecord | undefined {
    const row = this.#get("SELECT * FROM auth_enrollment_tokens WHERE token_hash = ?", tokenHash);
    return row ? toEnrollmentToken(row) : undefined;
  }

  consumeEnrollmentToken(tokenHash: string, usedAt: string): boolean {
    return this.#transaction(() => {
      const res = this.#run(
        "UPDATE auth_enrollment_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?",
        usedAt,
        tokenHash,
        usedAt,
      );
      return res.changes === 1;
    });
  }

  revokeEnrollmentTokensByCredential(credentialId: string, revokedAt: string): number {
    return this.#transaction(() => {
      const res = this.#run(
        "UPDATE auth_enrollment_tokens SET used_at = ? WHERE created_by_credential_id = ? AND used_at IS NULL",
        revokedAt,
        credentialId,
      );
      return res.changes;
    });
  }

  createAuthChallenge(input: CreateAuthChallengeInput): AuthChallengeRecord {
    return this.#transaction(() => {
      const createdAt = input.createdAt ?? nowIso();
      this.#run(
        `INSERT INTO auth_challenges (id, kind, challenge, token_hash, session_id, expires_at, used_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL, ?)`,
        input.id,
        input.kind,
        input.challenge,
        input.tokenHash ?? null,
        input.sessionId ?? null,
        input.expiresAt,
        createdAt,
      );
      const row = this.#get("SELECT * FROM auth_challenges WHERE id = ?", input.id);
      if (!row) throw new Error("failed to create auth challenge");
      return toAuthChallenge(row);
    });
  }

  consumeAuthChallenge(id: string, kind: AuthChallengeKind, usedAt: string): AuthChallengeRecord | undefined {
    return this.#transaction(() => {
      const res = this.#run(
        "UPDATE auth_challenges SET used_at = ? WHERE id = ? AND kind = ? AND used_at IS NULL AND expires_at > ?",
        usedAt,
        id,
        kind,
        usedAt,
      );
      if (res.changes !== 1) return undefined;
      const row = this.#get("SELECT * FROM auth_challenges WHERE id = ?", id);
      return row ? toAuthChallenge(row) : undefined;
    });
  }

  createAuthSession(input: CreateAuthSessionInput): AuthSessionRecord {
    return this.#transaction(() => {
      this.#run(
        `INSERT INTO auth_sessions (id, token_hash, credential_id, created_at, last_seen_at, expires_at, absolute_expires_at, reauthenticated_at, revoked_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
        input.id,
        input.tokenHash,
        input.credentialId,
        input.createdAt,
        input.createdAt,
        input.expiresAt,
        input.absoluteExpiresAt,
        input.reauthenticatedAt,
      );
      const row = this.#get("SELECT * FROM auth_sessions WHERE id = ?", input.id);
      if (!row) throw new Error("failed to create auth session");
      return toAuthSession(row);
    });
  }

  getAuthSessionByTokenHash(tokenHash: string): AuthSessionRecord | undefined {
    const row = this.#get("SELECT * FROM auth_sessions WHERE token_hash = ?", tokenHash);
    return row ? toAuthSession(row) : undefined;
  }

  touchAuthSession(id: string, lastSeenAt: string, expiresAt: string): void {
    this.#transaction(() => {
      this.#run(
        "UPDATE auth_sessions SET last_seen_at = ?, expires_at = ? WHERE id = ? AND revoked_at IS NULL",
        lastSeenAt,
        expiresAt,
        id,
      );
    });
  }

  updateAuthSessionReauth(id: string, reauthenticatedAt: string): void {
    this.#transaction(() => {
      this.#run(
        "UPDATE auth_sessions SET reauthenticated_at = ? WHERE id = ? AND revoked_at IS NULL",
        reauthenticatedAt,
        id,
      );
    });
  }

  revokeAuthSession(id: string, revokedAt: string): boolean {
    return this.#transaction(() => {
      const res = this.#run(
        "UPDATE auth_sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL",
        revokedAt,
        id,
      );
      return res.changes === 1;
    });
  }

  revokeAuthSessionsByCredential(credentialId: string, revokedAt: string): string[] {
    return this.#transaction(() => {
      const rows = this.#all(
        "SELECT id FROM auth_sessions WHERE credential_id = ? AND revoked_at IS NULL",
        credentialId,
      );
      const ids = rows.map((row) => text(row, "id"));
      if (ids.length > 0) {
        this.#run(
          "UPDATE auth_sessions SET revoked_at = ? WHERE credential_id = ? AND revoked_at IS NULL",
          revokedAt,
          credentialId,
        );
      }
      return ids;
    });
  }

  countActiveSessionsByCredential(credentialId: string, currentIso: string): number {
    const row = this.#get(
      "SELECT COUNT(*) AS cnt FROM auth_sessions WHERE credential_id = ? AND revoked_at IS NULL AND expires_at > ? AND absolute_expires_at > ?",
      credentialId,
      currentIso,
      currentIso,
    );
    return row ? int(row, "cnt") : 0;
  }

  // -- privacy tier upgrades -----------------------------------------------------------------------------------

  raiseRefPrivacyTier(ref: string, targetTier: PrivacyTier): RefRecord | undefined {
    return this.#transaction(() => {
      const record = this.getRefRecord(ref);
      if (!record) return undefined;
      if (tierRank(targetTier) < tierRank(record.privacyTier)) {
        throw new Error(`privacy tier for ${ref} cannot be lowered from ${record.privacyTier} to ${targetTier}`);
      }
      if (record.privacyTier === targetTier) return record;
      this.#run("UPDATE refs SET privacy_tier = ? WHERE ref = ?", targetTier, ref);
      return this.getRefRecord(ref);
    });
  }

  /**
   * Raises an artifact attached to a job or worker session to at least `targetTier` (ArtifactStore persists artifact
   * classification in `refs`). Never lowers it.
   */
  #raiseAttachedArtifactPrivacyTier(ref: string, targetTier: PrivacyTier): void {
    const artifact = this.getRefRecord(ref);
    if (artifact && tierRank(artifact.privacyTier) < tierRank(targetTier)) {
      this.raiseRefPrivacyTier(ref, targetTier);
    }
  }

  raiseJobsPrivacyTier(scopeRef: string, targetTier: PrivacyTier): void {
    this.#transaction(() => {
      const rows = this.#all(
        `SELECT j.* FROM jobs j LEFT JOIN worker_sessions w ON w.worker_ref = j.worker_ref
         WHERE j.scope_ref = ? AND (j.worker_ref IS NULL OR w.tier_fixed = 0)`,
        scopeRef,
      );
      for (const row of rows) {
        const job = toJob(row);
        if (tierRank(job.privacyTier) >= tierRank(targetTier)) continue;
        this.#run("UPDATE jobs SET privacy_tier = ?, updated_at = ? WHERE ref = ?", targetTier, nowIso(), job.jobRef);
        this.raiseRefPrivacyTier(job.jobRef, targetTier);
        if (job.artifactRef !== null) this.#raiseAttachedArtifactPrivacyTier(job.artifactRef, targetTier);
      }
    });
  }

  raiseWorkerSessionPrivacyTier(scope: string, targetTier: PrivacyTier): WorkerSessionRecord[] {
    return this.#transaction(() => {
      const rows = this.#all("SELECT * FROM worker_sessions WHERE scope = ? AND tier_fixed = 0", scope);
      const ts = nowIso();
      const updated: WorkerSessionRecord[] = [];
      for (const row of rows) {
        const ws = toWorkerSession(row);
        if (tierRank(targetTier) < tierRank(ws.privacyTier)) {
          throw new Error(`worker session ${ws.workerRef} tier cannot be lowered from ${ws.privacyTier} to ${targetTier}`);
        }
        if (ws.privacyTier !== targetTier) {
          this.#topologyVersion += 1;
          this.#run("UPDATE worker_sessions SET privacy_tier = ?, updated_at = ? WHERE worker_ref = ?", targetTier, ts, ws.workerRef);
          this.#run("UPDATE refs SET privacy_tier = ? WHERE ref = ?", targetTier, ws.workerRef);
          this.#insertEvent({ type: "worker.tier_raised", ref: ws.workerRef, data: { scope, privacyTier: targetTier } }, ts);
        }
        // The answer artifact shares its session's tier. Fixed-tier sessions are not selected, so theirs stays put.
        if (ws.artifactRef !== null) this.#raiseAttachedArtifactPrivacyTier(ws.artifactRef, targetTier);
        const refreshed = this.#get("SELECT * FROM worker_sessions WHERE worker_ref = ?", ws.workerRef);
        if (refreshed) updated.push(toWorkerSession(refreshed));
      }
      return updated;
    });
  }

  // -- projects -------------------------------------------------------------------------------------------------

  upsertProject(input: UpsertProjectInput): ProjectRecord {
    assertDeliveryMode(input.deliveryMode);
    return this.#transaction(() => {
      const ts = nowIso();
      const existing = this.getProject(input.projectRef);
      if (existing) {
        if (tierRank(input.privacyTier) < tierRank(existing.privacyTier)) {
          throw new Error(`project ${input.projectRef} privacy tier cannot be lowered from ${existing.privacyTier} to ${input.privacyTier}`);
        }
        this.#run(
          `UPDATE projects SET slug = ?, name = ?, source_type = ?, source_uri = ?, credential_secret_name = ?,
             privacy_tier = ?, delivery_mode = ?, default_branch = ?, object_format = ?, repo_path = ?,
             head_commit = ?, status = ?, readiness = ?, last_synced_at = ?, last_error = ?,
             check_command = ?, is_self_repo = ?, auto_delivery = ?, grants = ?, forge_config = ?, updated_at = ?
           WHERE ref = ?`,
          input.slug,
          input.name,
          input.sourceType,
          input.sourceUri ?? null,
          input.credentialSecretName ?? null,
          input.privacyTier,
          input.deliveryMode,
          input.defaultBranch,
          input.objectFormat,
          input.repoPath,
          input.headCommit ?? null,
          input.status,
          encode(input.readiness),
          input.lastSyncedAt ?? null,
          input.lastError ?? null,
          input.checkCommand !== undefined ? input.checkCommand : existing.checkCommand,
          (input.isSelfRepo ?? existing.isSelfRepo) ? 1 : 0,
          (input.autoDelivery ?? existing.autoDelivery) ? 1 : 0,
          encode(normalizeGrants(input.grants, existing.grants)),
          input.forge !== undefined ? encodeForge(input.forge) : encodeForge(existing.forge),
          ts,
          input.projectRef,
        );
        if (input.privacyTier !== existing.privacyTier) {
          this.raiseRefPrivacyTier(input.projectRef, input.privacyTier);
        }
        this.#insertEvent(
          { type: "project.updated", ref: input.projectRef, data: { status: input.status, headCommit: input.headCommit ?? null } },
          ts,
        );
      } else {
        this.#run(
          `INSERT INTO projects (ref, slug, name, source_type, source_uri, credential_secret_name, privacy_tier,
             delivery_mode, default_branch, object_format, repo_path, head_commit, status, readiness, last_synced_at,
             last_error, check_command, is_self_repo, auto_delivery, grants, forge_config, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          input.projectRef,
          input.slug,
          input.name,
          input.sourceType,
          input.sourceUri ?? null,
          input.credentialSecretName ?? null,
          input.privacyTier,
          input.deliveryMode,
          input.defaultBranch,
          input.objectFormat,
          input.repoPath,
          input.headCommit ?? null,
          input.status,
          encode(input.readiness),
          input.lastSyncedAt ?? null,
          input.lastError ?? null,
          input.checkCommand ?? null,
          input.isSelfRepo ? 1 : 0,
          input.autoDelivery ? 1 : 0,
          encode(normalizeGrants(input.grants)),
          encodeForge(input.forge ?? null),
          ts,
          ts,
        );
        this.#insertRef(
          {
            ref: input.projectRef as CanonicalRef,
            scope: input.projectRef,
            privacyTier: input.privacyTier,
            metadata: { slug: input.slug, name: input.name, sourceType: input.sourceType },
          },
          ts,
        );
        this.#insertEvent(
          {
            type: "project.created",
            ref: input.projectRef,
            data: { slug: input.slug, name: input.name, sourceType: input.sourceType, privacyTier: input.privacyTier },
          },
          ts,
        );
      }
      const record = this.getProject(input.projectRef);
      if (!record) throw new Error(`failed to upsert project ${input.projectRef}`);
      this.#topologyVersion += 1;
      return record;
    });
  }

  /**
   * Applies owner-editable settings to a project: `undefined` leaves a field untouched, `null` clears a nullable one,
   * and `grants` is merged over the stored grants. Records a `project.updated` event naming the changed fields.
   */
  updateProject(input: UpdateProjectInput): ProjectRecord {
    if (input.deliveryMode !== undefined) assertDeliveryMode(input.deliveryMode);
    if (input.name !== undefined && input.name.trim() === "") throw new TypeError("project name must not be empty");
    if (input.defaultBranch !== undefined && input.defaultBranch.trim() === "") {
      throw new TypeError("project default branch must not be empty");
    }
    return this.#transaction(() => {
      const existing = this.getProject(input.projectRef);
      if (!existing) throw new Error(`unknown project ${input.projectRef}`);
      const ts = nowIso();
      const next = {
        name: input.name ?? existing.name,
        deliveryMode: input.deliveryMode ?? existing.deliveryMode,
        defaultBranch: input.defaultBranch ?? existing.defaultBranch,
        credentialSecretName:
          input.credentialSecretName !== undefined ? input.credentialSecretName : existing.credentialSecretName,
        checkCommand: input.checkCommand !== undefined ? input.checkCommand : existing.checkCommand,
        isSelfRepo: input.isSelfRepo ?? existing.isSelfRepo,
        autoDelivery: input.autoDelivery ?? existing.autoDelivery,
        grants: normalizeGrants(input.grants, existing.grants),
        // An invalid forge config passes through here so `encodeForge` below rejects it.
        forge: input.forge === undefined ? existing.forge : input.forge === null ? null : (normalizeForge(input.forge) ?? input.forge),
      };
      const changed = (Object.keys(next) as (keyof typeof next)[]).filter(
        (key) => canonicalJson(next[key]) !== canonicalJson(existing[key]),
      );
      if (changed.length === 0) return existing;
      this.#run(
        `UPDATE projects SET name = ?, delivery_mode = ?, default_branch = ?, credential_secret_name = ?,
           check_command = ?, is_self_repo = ?, auto_delivery = ?, grants = ?, forge_config = ?, updated_at = ?
         WHERE ref = ?`,
        next.name,
        next.deliveryMode,
        next.defaultBranch,
        next.credentialSecretName,
        next.checkCommand,
        next.isSelfRepo ? 1 : 0,
        next.autoDelivery ? 1 : 0,
        encode(next.grants),
        encodeForge(next.forge),
        ts,
        input.projectRef,
      );
      this.#insertEvent(
        {
          type: "project.updated",
          ref: input.projectRef,
          data: { status: existing.status, headCommit: existing.headCommit, changed },
        },
        ts,
      );
      const record = this.getProject(input.projectRef);
      if (!record) throw new Error(`project ${input.projectRef} vanished`);
      this.#topologyVersion += 1;
      return record;
    });
  }

  getProject(projectRef: string): ProjectRecord | undefined {
    const row = this.#get("SELECT * FROM projects WHERE ref = ?", projectRef);
    return row ? toProject(row) : undefined;
  }

  getProjectBySlug(slug: string): ProjectRecord | undefined {
    const row = this.#get("SELECT * FROM projects WHERE slug = ?", slug);
    return row ? toProject(row) : undefined;
  }

  listProjects(): ProjectRecord[] {
    return this.#all("SELECT * FROM projects ORDER BY created_at ASC, ref ASC").map(toProject);
  }

  // -- chats ----------------------------------------------------------------------------------------------------

  upsertChat(input: CreateChatInput): ChatRecord {
    return this.#transaction(() => {
      const existing = this.getChat(input.chatRef);
      if (existing) return existing;
      const ts = nowIso();
      this.#run(
        `INSERT INTO chats (ref, title, privacy_tier, cwd, conversation_id, worker_session_ref, active_turn_ref, archived_at,
           created_at, updated_at, model_mode, model_provider, model_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)`,
        input.chatRef,
        input.title,
        input.privacyTier,
        input.cwd,
        input.conversationId,
        input.workerSessionRef,
        input.activeTurnRef ?? null,
        ts,
        ts,
        input.modelMode ?? (input.model ? "explicit" : "default"),
        input.model?.provider ?? null,
        input.model?.modelId ?? null,
      );
      this.#insertRef(
        {
          ref: input.chatRef as CanonicalRef,
          scope: input.chatRef,
          privacyTier: input.privacyTier,
          metadata: { title: input.title, cwd: input.cwd },
        },
        ts,
      );
      this.#insertEvent(
        { type: "chat.created", ref: input.chatRef, data: { title: input.title, privacyTier: input.privacyTier } },
        ts,
      );
      const record = this.getChat(input.chatRef);
      if (!record) throw new Error(`failed to create chat ${input.chatRef}`);
      return record;
    });
  }

  getChat(chatRef: string): ChatRecord | undefined {
    const row = this.#get("SELECT * FROM chats WHERE ref = ?", chatRef);
    return row ? toChat(row) : undefined;
  }

  getChatByConversationId(conversationId: number): ChatRecord | undefined {
    const row = this.#get("SELECT * FROM chats WHERE conversation_id = ?", conversationId);
    return row ? toChat(row) : undefined;
  }

  listChats(options: { includeArchived?: boolean } = {}): ChatRecord[] {
    const sql = options.includeArchived
      ? "SELECT * FROM chats ORDER BY created_at ASC, ref ASC"
      : "SELECT * FROM chats WHERE archived_at IS NULL ORDER BY created_at ASC, ref ASC";
    return this.#all(sql).map(toChat);
  }

  updateChat(chatRef: string, patch: UpdateChatInput): ChatRecord {
    return this.#transaction(() => {
      const current = this.getChat(chatRef);
      if (!current) throw new Error(`unknown chat ${chatRef}`);
      const ts = nowIso();
      const model = patch.model !== undefined ? patch.model : (current.model ?? null);
      const modelMode = patch.model === undefined ? null : patch.modelMode ?? (patch.model === null ? "automatic" : "explicit");
      this.#run(
        `UPDATE chats SET title = ?, cwd = ?, active_turn_ref = ?, archived_at = ?, model_provider = ?, model_id = ?,
           model_mode = COALESCE(?, model_mode), selection_reason = ?, updated_at = ? WHERE ref = ?`,
        patch.title ?? current.title,
        patch.cwd ?? current.cwd,
        patch.activeTurnRef !== undefined ? patch.activeTurnRef : current.activeTurnRef,
        patch.archivedAt !== undefined ? patch.archivedAt : current.archivedAt,
        model?.provider ?? null,
        model?.modelId ?? null,
        modelMode,
        patch.selectionReason !== undefined ? patch.selectionReason : (current.selectionReason ?? null),
        ts,
        chatRef,
      );
      const updated = this.getChat(chatRef);
      if (!updated) throw new Error(`chat ${chatRef} vanished`);
      this.#insertEvent(
        {
          type: "chat.updated",
          ref: chatRef,
          data: {
            title: updated.title,
            activeTurnRef: updated.activeTurnRef,
            archivedAt: updated.archivedAt,
            model: updated.model,
            selectionReason: updated.selectionReason,
          },
        },
        ts,
      );
      return updated;
    });
  }

  raiseChatPrivacyTier(chatRef: string, targetTier: PrivacyTier): ChatRecord {
    return this.#transaction(() => {
      const current = this.getChat(chatRef);
      if (!current) throw new Error(`unknown chat ${chatRef}`);
      if (tierRank(targetTier) < tierRank(current.privacyTier)) {
        throw new Error(`chat ${chatRef} privacy tier cannot be lowered from ${current.privacyTier} to ${targetTier}`);
      }
      if (current.privacyTier === targetTier) return current;
      const ts = nowIso();
      this.#run("UPDATE chats SET privacy_tier = ?, updated_at = ? WHERE ref = ?", targetTier, ts, chatRef);
      this.raiseRefPrivacyTier(chatRef, targetTier);
      this.raiseWorkerSessionPrivacyTier(chatRef, targetTier);
      this.raiseJobsPrivacyTier(chatRef, targetTier);
      this.#insertEvent({ type: "chat.tier_raised", ref: chatRef, data: { privacyTier: targetTier } }, ts);
      const updated = this.getChat(chatRef);
      if (!updated) throw new Error(`chat ${chatRef} vanished`);
      return updated;
    });
  }

  // -- tasks ----------------------------------------------------------------------------------------------------

  createTask(input: CreateTaskInput): TaskRecord {
    assertDeliveryMode(input.deliveryMode);
    return this.#transaction(() => {
      const ts = nowIso();
      this.#run(
        `INSERT INTO tasks (ref, project_ref, origin_kind, origin_chat_ref, title, prompt, status, privacy_tier,
           delivery_mode, branch, base_commit, head_commit, worktree_path, worktree_dirty, worker_session_ref,
           conversation_id, summary, error, delivery_result, peak_concurrent_impl, role_overrides, changes_requested_count,
           git_isolated, created_at, updated_at, completed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
        input.taskRef,
        input.projectRef,
        input.originKind,
        input.originChatRef ?? null,
        input.title,
        input.prompt,
        input.status ?? "queued",
        input.privacyTier,
        input.deliveryMode,
        input.branch ?? null,
        input.baseCommit ?? null,
        input.headCommit ?? null,
        input.worktreePath ?? null,
        input.worktreeDirty ? 1 : 0,
        input.workerSessionRef ?? null,
        input.conversationId ?? null,
        input.summary ?? null,
        input.error ?? null,
        input.deliveryResult ? encode(input.deliveryResult) : null,
        Math.max(0, Math.trunc(input.peakConcurrentImpl ?? 0)),
        encode(normalizeRoleOverrides(input.roleOverrides ?? {})),
        Math.max(0, Math.trunc(input.changesRequestedCount ?? 0)),
        input.gitIsolated ? 1 : 0,
        ts,
        ts,
      );
      if (input.originRuleRef) {
        this.#run("UPDATE tasks SET origin_rule_ref = ? WHERE ref = ?", input.originRuleRef, input.taskRef);
      }
      this.#insertRef(
        {
          ref: input.taskRef as CanonicalRef,
          scope: input.taskRef,
          privacyTier: input.privacyTier,
          metadata: {
            projectRef: input.projectRef,
            title: input.title,
            originKind: input.originKind,
            originChatRef: input.originChatRef ?? null,
          },
        },
        ts,
      );
      this.#insertEvent(
        {
          type: "task.created",
          ref: input.taskRef,
          data: {
            projectRef: input.projectRef,
            originKind: input.originKind,
            originChatRef: input.originChatRef ?? null,
            title: input.title,
            status: input.status ?? "queued",
            privacyTier: input.privacyTier,
          },
        },
        ts,
      );
      const task = this.getTask(input.taskRef);
      if (!task) throw new Error(`failed to create task ${input.taskRef}`);
      this.#topologyVersion += 1;
      return task;
    });
  }

  getTask(taskRef: string): TaskRecord | undefined {
    const row = this.#get("SELECT * FROM tasks WHERE ref = ?", taskRef);
    return row ? toTask(row) : undefined;
  }

  getTaskByConversationId(conversationId: number): TaskRecord | undefined {
    const row = this.#get("SELECT * FROM tasks WHERE conversation_id = ?", conversationId);
    return row ? toTask(row) : undefined;
  }

  listTasks(filter: { projectRef?: string; status?: TaskStatus; originChatRef?: string } = {}): TaskRecord[] {
    const where: string[] = [];
    const params: SQLInputValue[] = [];
    if (filter.projectRef !== undefined) {
      where.push("project_ref = ?");
      params.push(filter.projectRef);
    }
    if (filter.status !== undefined) {
      where.push("status = ?");
      params.push(filter.status);
    }
    if (filter.originChatRef !== undefined) {
      where.push("origin_chat_ref = ?");
      params.push(filter.originChatRef);
    }
    const clause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    return this.#all(`SELECT * FROM tasks ${clause} ORDER BY created_at DESC, rowid DESC`, ...params).map(toTask);
  }

  findSimilarTasks(projectRef: string, title: string, prompt: string): TaskRecord[] {
    const candidates = this.#all(
      "SELECT * FROM tasks WHERE project_ref = ? AND status NOT IN ('cancelled') ORDER BY created_at DESC, rowid DESC LIMIT 50",
      projectRef,
    ).map(toTask);
    const normTitle = title.trim().toLowerCase();
    const tokenize = (s: string): Set<string> =>
      new Set(
        s
          .toLowerCase()
          .split(/[^a-z0-9가-힣_-]+/u)
          .filter((w) => w.length >= 3),
      );
    const queryTokens = tokenize(`${title} ${prompt}`);
    const matches: TaskRecord[] = [];
    for (const candidate of candidates) {
      const cTitle = candidate.title.trim().toLowerCase();
      if (normTitle.length > 0 && (cTitle === normTitle || cTitle.includes(normTitle) || normTitle.includes(cTitle))) {
        matches.push(candidate);
        continue;
      }
      if (queryTokens.size === 0) continue;
      const candTokens = tokenize(`${candidate.title} ${candidate.prompt}`);
      let overlap = 0;
      for (const tok of queryTokens) {
        if (candTokens.has(tok)) overlap += 1;
      }
      if (overlap >= 2) matches.push(candidate);
    }
    return matches;
  }

  updateTask(taskRef: string, patch: UpdateTaskInput): TaskRecord {
    if (patch.deliveryMode !== undefined) assertDeliveryMode(patch.deliveryMode);
    return this.#transaction(() => {
      const current = this.getTask(taskRef);
      if (!current) throw new Error(`unknown task ${taskRef}`);
      if (patch.status !== undefined && !canTransitionTask(current.status, patch.status)) {
        throw new TaskTransitionError(taskRef, current.status, patch.status);
      }
      const ts = nowIso();
      const deliveryResult = patch.deliveryResult !== undefined ? patch.deliveryResult : current.deliveryResult;
      this.#run(
        `UPDATE tasks SET status = ?, branch = ?, base_commit = ?, head_commit = ?, worktree_path = ?,
           worktree_dirty = ?, worker_session_ref = ?, conversation_id = ?, summary = ?, error = ?,
           delivery_mode = ?, delivery_result = ?, peak_concurrent_impl = ?, role_overrides = ?, changes_requested_count = ?,
           updated_at = ?, completed_at = ?
         WHERE ref = ?`,
        patch.status ?? current.status,
        patch.branch !== undefined ? patch.branch : current.branch,
        patch.baseCommit !== undefined ? patch.baseCommit : current.baseCommit,
        patch.headCommit !== undefined ? patch.headCommit : current.headCommit,
        patch.worktreePath !== undefined ? patch.worktreePath : current.worktreePath,
        patch.worktreeDirty !== undefined ? (patch.worktreeDirty ? 1 : 0) : current.worktreeDirty ? 1 : 0,
        patch.workerSessionRef !== undefined ? patch.workerSessionRef : current.workerSessionRef,
        patch.conversationId !== undefined ? patch.conversationId : current.conversationId,
        patch.summary !== undefined ? patch.summary : current.summary,
        patch.error !== undefined ? patch.error : current.error,
        patch.deliveryMode ?? current.deliveryMode,
        deliveryResult === null ? null : encode(deliveryResult),
        patch.peakConcurrentImpl !== undefined ? Math.max(0, Math.trunc(patch.peakConcurrentImpl)) : current.peakConcurrentImpl,
        encode(normalizeRoleOverrides(patch.roleOverrides ?? current.roleOverrides)),
        Math.max(0, Math.trunc(patch.changesRequestedCount ?? current.changesRequestedCount ?? 0)),
        ts,
        patch.completedAt !== undefined ? patch.completedAt : current.completedAt,
        taskRef,
      );
      const updated = this.getTask(taskRef);
      if (!updated) throw new Error(`task ${taskRef} vanished`);
      this.#insertEvent(
        {
          type: "task.updated",
          ref: taskRef,
          data: {
            projectRef: updated.projectRef,
            status: updated.status,
            headCommit: updated.headCommit,
            worktreeDirty: updated.worktreeDirty,
            summary: updated.summary,
            error: updated.error,
            deliveryMode: updated.deliveryMode,
            deliveryResult: updated.deliveryResult,
            peakConcurrentImpl: updated.peakConcurrentImpl,
            changesRequestedCount: updated.changesRequestedCount,
          },
        },
        ts,
      );
      this.#topologyVersion += 1;
      return updated;
    });
  }

  /**
   * Raises a task's tier (never lowers it, nor below its project's minimum), together with its ref and every non-fixed
   * worker session of the task. A fixed-tier session (a `researcher`) keeps the tier it started with.
   */
  raiseTaskPrivacyTier(taskRef: string, targetTier: PrivacyTier): TaskRecord {
    if (!isPrivacyTier(targetTier)) throw new TypeError(`invalid privacy tier: ${String(targetTier)}`);
    return this.#transaction(() => {
      const current = this.getTask(taskRef);
      if (!current) throw new Error(`unknown task ${taskRef}`);
      const project = this.getProject(current.projectRef);
      const projectTier = project?.privacyTier ?? current.privacyTier;
      if (tierRank(targetTier) < tierRank(current.privacyTier) || tierRank(targetTier) < tierRank(projectTier)) {
        throw new Error(`task ${taskRef} privacy tier cannot be lowered from ${current.privacyTier} to ${targetTier}`);
      }
      if (current.privacyTier === targetTier) return current;
      const ts = nowIso();
      // A public project's task rising to private still has Git state in the shared repository until isolation clears this.
      // A task that never started (no worktree, branch, worker worktree or check) has no Git state, so nothing is pending.
      const needsIsolation = targetTier === "private" && projectTier === "public" && this.taskHasGitState(current);
      this.#run(
        "UPDATE tasks SET privacy_tier = ?, git_isolation_pending = ?, git_isolated = ?, updated_at = ? WHERE ref = ?",
        targetTier, needsIsolation || current.gitIsolationPending ? 1 : 0,
        !needsIsolation && current.gitIsolated ? 1 : 0, ts, taskRef,
      );
      this.raiseRefPrivacyTier(taskRef, targetTier);
      this.raiseWorkerSessionPrivacyTier(taskRef, targetTier);
      this.raiseJobsPrivacyTier(taskRef, targetTier);
      this.#insertEvent(
        { type: "task.tier_raised", ref: taskRef, data: { from: current.privacyTier, privacyTier: targetTier } },
        ts,
      );
      const updated = this.getTask(taskRef);
      if (!updated) throw new Error(`task ${taskRef} vanished`);
      this.#topologyVersion += 1;
      return updated;
    });
  }

  /** Whether a task has any Git state: a worktree or branch of its own or of a worker, or a candidate check. */
  taskHasGitState(task: TaskRecord): boolean {
    return task.worktreePath !== null || task.branch !== null ||
      this.listJobs({ scopeRef: task.taskRef, kind: "check" }).length > 0 ||
      this.listWorkerSessions({ scope: task.taskRef }).some((ws) => ws.worktreePath !== null || ws.branch !== null);
  }

  /**
   * Marks a private task as having Git state that may sit in the shared project repository (e.g. a candidate fetched
   * there for an approved merge), which blocks lower-tier access to that repository until isolation clears it.
   */
  markTaskGitIsolationPending(taskRef: string): void {
    this.#setTaskGitIsolationPending(
      taskRef, true, "git_isolation_pending = 1, git_isolated = 0", "git_isolation_pending = 0",
    );
  }

  /** Marks a private task's Git isolation out of the shared project repository as complete. */
  clearTaskGitIsolationPending(taskRef: string): void {
    this.#setTaskGitIsolationPending(
      taskRef, false, "git_isolation_pending = 0, git_isolated = 1", "(git_isolation_pending = 1 OR git_isolated = 0)",
    );
  }

  /**
   * Applies an isolation flag change and, when it changed anything, records a task event: an open Board detail shows
   * the pending note and withholds the private fetch command off this flag, and nothing else may follow to refresh it.
   */
  #setTaskGitIsolationPending(taskRef: string, pending: boolean, assignments: string, condition: string): void {
    this.#transaction(() => {
      const ts = nowIso();
      const result = this.#run(`UPDATE tasks SET ${assignments}, updated_at = ? WHERE ref = ? AND ${condition}`, ts, taskRef);
      if (result.changes === 0) return;
      this.#insertEvent(
        {
          type: "task.git_isolation_changed",
          ref: taskRef,
          data: { projectRef: this.getTask(taskRef)?.projectRef ?? null, gitIsolationPending: pending },
        },
        ts,
      );
      this.#topologyVersion += 1;
    });
  }

  incrementTaskChangesRequested(taskRef: string): TaskRecord {
    return this.#transaction(() => {
      const current = this.getTask(taskRef);
      if (!current) throw new Error(`unknown task ${taskRef}`);
      return this.updateTask(taskRef, { changesRequestedCount: (current.changesRequestedCount ?? 0) + 1 });
    });
  }

  // -- model catalog --------------------------------------------------------------------------------------------

  getCatalogModel(provider: string, modelId: string): ModelCatalogEntry | undefined {
    const row = this.#get("SELECT * FROM model_catalog WHERE provider = ? AND model_id = ?", provider, modelId);
    return row ? toCatalogModel(row) : undefined;
  }

  listCatalogModels(provider?: string): ModelCatalogEntry[] {
    const rows = provider === undefined
      ? this.#all("SELECT * FROM model_catalog ORDER BY provider, model_id")
      : this.#all("SELECT * FROM model_catalog WHERE provider = ? ORDER BY model_id", provider);
    return rows.map(toCatalogModel);
  }

  /** Writes one catalog row as given (enforcing the unpriced invariant). */
  upsertCatalogModel(entry: Omit<ModelCatalogEntry, "updatedAt">): ModelCatalogEntry {
    const prices = normalizeCatalogPrices(entry);
    if (entry.tierOverride !== null && !isPrivacyTier(entry.tierOverride)) {
      throw new TypeError(`invalid privacy tier: ${String(entry.tierOverride)}`);
    }
    return this.#transaction(() => {
      this.#run(
        `INSERT INTO model_catalog (provider, model_id, display_name, tier_override, reasoning_supported, context_window,
           max_tokens, price_input_per_mtok, price_output_per_mtok, price_cache_read_per_mtok, price_cache_write_per_mtok,
           pricing_source, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(provider, model_id) DO UPDATE SET display_name = excluded.display_name,
           tier_override = excluded.tier_override, reasoning_supported = excluded.reasoning_supported,
           context_window = excluded.context_window, max_tokens = excluded.max_tokens,
           price_input_per_mtok = excluded.price_input_per_mtok, price_output_per_mtok = excluded.price_output_per_mtok,
           price_cache_read_per_mtok = excluded.price_cache_read_per_mtok,
           price_cache_write_per_mtok = excluded.price_cache_write_per_mtok, pricing_source = excluded.pricing_source,
           updated_at = excluded.updated_at`,
        entry.provider,
        entry.modelId,
        entry.displayName,
        entry.tierOverride,
        entry.reasoningSupported ? 1 : 0,
        Math.max(0, Math.trunc(entry.contextWindow)),
        Math.max(0, Math.trunc(entry.maxTokens)),
        prices.priceInputPerMtok,
        prices.priceOutputPerMtok,
        prices.priceCacheReadPerMtok,
        prices.priceCacheWritePerMtok,
        prices.pricingSource,
        nowIso(),
      );
      return this.getCatalogModel(entry.provider, entry.modelId)!;
    });
  }

  /**
   * Merges live catalog metadata into `model_catalog` in one transaction. The owner's tier override and owner prices
   * survive; catalog prices are refreshed only for models the owner has not priced. Unchanged rows are not rewritten.
   */
  syncCatalogModels(entries: readonly CatalogModelSyncInput[]): number {
    return this.#transaction(() => {
      let changed = 0;
      for (const entry of entries) {
        const existing = this.getCatalogModel(entry.provider, entry.modelId);
        const prices = existing?.pricingSource === "owner"
          ? existing
          : normalizeCatalogPrices({ ...entry, pricingSource: "catalog" });
        const next: Omit<ModelCatalogEntry, "updatedAt"> = {
          ...entry,
          tierOverride: existing?.tierOverride ?? null,
          priceInputPerMtok: prices.priceInputPerMtok,
          priceOutputPerMtok: prices.priceOutputPerMtok,
          priceCacheReadPerMtok: prices.priceCacheReadPerMtok,
          priceCacheWritePerMtok: prices.priceCacheWritePerMtok,
          pricingSource: prices.pricingSource,
        };
        if (existing && canonicalJson({ ...existing, updatedAt: null }) === canonicalJson({ ...next, updatedAt: null })) continue;
        this.upsertCatalogModel(next);
        changed++;
      }
      return changed;
    });
  }

  /** Applies the owner's tier override and/or prices to a catalog model; see `CatalogModelOwnerPatch`. */
  updateCatalogModelOwner(provider: string, modelId: string, patch: CatalogModelOwnerPatch): ModelCatalogEntry {
    return this.#transaction(() => {
      const existing = this.getCatalogModel(provider, modelId);
      if (!existing) throw new Error(`unknown catalog model ${provider}/${modelId}`);
      let prices: CatalogPrices = existing;
      if (patch.pricing === null) {
        // Back to unknown; the next catalog sync restores catalog prices, if any.
        prices = normalizeCatalogPrices({ ...existing, pricingSource: "unknown" });
      } else if (patch.pricing !== undefined) {
        const pick = (value: number | null | undefined, fallback: number | null) => (value === undefined ? fallback : value);
        const base = existing.pricingSource === "unknown" ? null : existing;
        prices = normalizeCatalogPrices({
          priceInputPerMtok: pick(patch.pricing.inputPerMtok, base?.priceInputPerMtok ?? null),
          priceOutputPerMtok: pick(patch.pricing.outputPerMtok, base?.priceOutputPerMtok ?? null),
          priceCacheReadPerMtok: pick(patch.pricing.cacheReadPerMtok, base?.priceCacheReadPerMtok ?? null),
          priceCacheWritePerMtok: pick(patch.pricing.cacheWritePerMtok, base?.priceCacheWritePerMtok ?? null),
          pricingSource: "owner",
        });
      }
      return this.upsertCatalogModel({
        ...existing,
        ...prices,
        tierOverride: patch.tierOverride !== undefined ? patch.tierOverride : existing.tierOverride,
      });
    });
  }

  // -- per-role outcomes ----------------------------------------------------------------------------------------

  /**
   * Records one outcome sample, idempotently by `sampleKey`: a new key inserts a row (and a `role.outcome.recorded`
   * event); a known key only fills in non-null first-pass, check and cost values (and token counts that are given).
   * An unknown cost stays `null`, never `0`.
   */
  recordRoleOutcome(input: RoleOutcomeInput): RoleOutcomeRecord {
    if (!isWorkerRole(input.role)) throw new TypeError(`invalid worker role: ${String(input.role)}`);
    if (!isPrivacyTier(input.privacyTier)) throw new TypeError(`invalid privacy tier: ${String(input.privacyTier)}`);
    if (input.costUsd !== null && !(Number.isFinite(input.costUsd) && input.costUsd >= 0)) {
      throw new TypeError(`invalid outcome cost: ${String(input.costUsd)}`);
    }
    const count = (value: number | undefined) => (value === undefined ? undefined : Math.max(0, Math.trunc(value)));
    const tokens = {
      unpriced: count(input.unpricedTokens),
      input: count(input.inputTokens),
      output: count(input.outputTokens),
    };
    const firstPass = input.firstPassAccepted === undefined || input.firstPassAccepted === null
      ? null
      : input.firstPassAccepted ? 1 : 0;
    return this.#transaction(() => {
      const existing = this.#get("SELECT * FROM role_outcomes WHERE sample_key = ?", input.sampleKey);
      if (existing) {
        const record = toRoleOutcome(existing);
        this.#run(
          `UPDATE role_outcomes SET first_pass_accepted = ?, check_outcome = ?, cost_usd = ?, unpriced_tokens = ?,
             input_tokens = ?, output_tokens = ? WHERE id = ?`,
          firstPass ?? existing["first_pass_accepted"] ?? null,
          input.checkOutcome ?? record.checkOutcome,
          input.costUsd ?? record.costUsd,
          tokens.unpriced ?? record.unpricedTokens,
          tokens.input ?? record.inputTokens,
          tokens.output ?? record.outputTokens,
          record.id,
        );
        return toRoleOutcome(this.#get("SELECT * FROM role_outcomes WHERE id = ?", record.id)!);
      }
      const ts = nowIso();
      const { lastInsertRowid } = this.#run(
        `INSERT INTO role_outcomes (role, provider, model_id, scope_ref, task_ref, worker_ref, privacy_tier,
           first_pass_accepted, check_outcome, cost_usd, unpriced_tokens, input_tokens, output_tokens, sample_key, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        input.role,
        input.provider,
        input.modelId,
        input.scopeRef,
        input.taskRef ?? null,
        input.workerRef ?? null,
        input.privacyTier,
        firstPass,
        input.checkOutcome ?? null,
        input.costUsd,
        tokens.unpriced ?? 0,
        tokens.input ?? 0,
        tokens.output ?? 0,
        input.sampleKey,
        ts,
      );
      const record = toRoleOutcome(this.#get("SELECT * FROM role_outcomes WHERE id = ?", lastInsertRowid)!);
      this.#insertEvent(
        {
          type: "role.outcome.recorded",
          ref: record.taskRef ?? record.workerRef ?? record.scopeRef,
          data: {
            scopeRef: record.scopeRef,
            taskRef: record.taskRef,
            workerRef: record.workerRef,
            role: record.role,
            provider: record.provider,
            modelId: record.modelId,
            privacyTier: record.privacyTier,
            sampleKey: record.sampleKey,
          },
        },
        ts,
      );
      return record;
    });
  }

  /**
   * Records several samples (each as `recordRoleOutcome` would) in one transaction: an invalid sample or failed write
   * rolls back every sample of the batch, and no `role.outcome.recorded` event is published for it.
   */
  recordRoleOutcomesBatch(inputs: readonly RoleOutcomeInput[]): RoleOutcomeRecord[] {
    return this.#transaction(() => inputs.map((input) => this.recordRoleOutcome(input)));
  }

  #outcomeWhere(filter: RoleOutcomeFilter): { clause: string; params: SQLInputValue[] } {
    const where: string[] = [];
    const params: SQLInputValue[] = [];
    for (const [column, value] of [
      ["role", filter.role],
      ["provider", filter.provider],
      ["model_id", filter.modelId],
      ["scope_ref", filter.scopeRef],
      ["task_ref", filter.taskRef],
    ] as const) {
      if (value === undefined) continue;
      where.push(`${column} = ?`);
      params.push(value);
    }
    return { clause: where.length > 0 ? `WHERE ${where.join(" AND ")}` : "", params };
  }

  /** Whether an outcome sample with this key has been recorded. */
  hasRoleOutcomeSample(sampleKey: string): boolean {
    return this.#get("SELECT 1 AS found FROM role_outcomes WHERE sample_key = ?", sampleKey) !== undefined;
  }

  listRoleOutcomes(filter: RoleOutcomeFilter = {}): RoleOutcomeRecord[] {
    const { clause, params } = this.#outcomeWhere(filter);
    return this.#all(`SELECT * FROM role_outcomes ${clause} ORDER BY id`, ...params).map(toRoleOutcome);
  }

  /**
   * Aggregates outcomes per (role, provider, model). Passed and failed checks count each check run (its `task-check:*`
   * sample); every other sample (a task's final lead sample, a worker's sample) is one sample with its first-pass result
   * and cost, and a task finished without any check counts once as unchecked. Unknown costs are never summed as zero:
   * `totalCostUsd` is `null` when no sample is priced.
   */
  summarizeRoleOutcomes(filter: RoleOutcomeFilter = {}): RoleOutcomeSummary[] {
    const { clause, params } = this.#outcomeWhere(filter);
    const sample = `sample_key NOT LIKE '${CHECK_SAMPLE_PREFIX}%'`;
    const rows = this.#all(
      `SELECT role, provider, model_id,
         SUM(${sample}) AS sample_count,
         SUM(${sample} AND first_pass_accepted IS NOT NULL) AS first_pass_samples,
         COUNT(CASE WHEN ${sample} AND first_pass_accepted = 1 THEN 1 END) AS first_pass_accepted_count,
         SUM(${sample} AND cost_usd IS NOT NULL) AS priced_count,
         SUM(${sample} AND cost_usd IS NULL) AS unpriced_count,
         SUM(CASE WHEN ${sample} THEN cost_usd END) AS total_cost,
         SUM(CASE WHEN ${sample} THEN unpriced_tokens ELSE 0 END) AS unpriced_tokens,
         COUNT(CASE WHEN NOT ${sample} AND check_outcome = 'passed' THEN 1 END) AS check_passed,
         COUNT(CASE WHEN NOT ${sample} AND check_outcome = 'failed' THEN 1 END) AS check_failed,
         COUNT(CASE WHEN ${sample} AND check_outcome = 'unchecked' THEN 1 END) AS check_unchecked,
         MAX(created_at) AS last_recorded_at
       FROM role_outcomes ${clause}
       GROUP BY role, provider, model_id
       ORDER BY role, provider, model_id`,
      ...params,
    );
    return rows.map((row) => {
      const firstPassSamples = int(row, "first_pass_samples");
      const firstPassAcceptedCount = int(row, "first_pass_accepted_count");
      const pricedSampleCount = int(row, "priced_count");
      const totalCostUsd = pricedSampleCount > 0 ? realOrNull(row, "total_cost") : null;
      return {
        role: text(row, "role") as WorkerRole,
        provider: text(row, "provider"),
        modelId: text(row, "model_id"),
        sampleCount: int(row, "sample_count"),
        firstPassSamples,
        firstPassAcceptedCount,
        firstPassAcceptanceRate: firstPassSamples > 0 ? firstPassAcceptedCount / firstPassSamples : null,
        pricedSampleCount,
        unpricedSampleCount: int(row, "unpriced_count"),
        totalCostUsd,
        avgCostUsd: totalCostUsd !== null ? totalCostUsd / pricedSampleCount : null,
        totalUnpricedTokens: int(row, "unpriced_tokens"),
        checkPassedCount: int(row, "check_passed"),
        checkFailedCount: int(row, "check_failed"),
        checkUncheckedCount: int(row, "check_unchecked"),
        lastRecordedAt: text(row, "last_recorded_at"),
      };
    });
  }

  // -- owner rules and errors ------------------------------------------------------------------------------------

  /** Creates a built-in rule, disabled, if it does not exist yet. */
  ensureOwnerRule(ruleRef: string, kind: string, settings: Readonly<Record<string, unknown>>): OwnerRuleRecord {
    this.#run(
      `INSERT INTO owner_rules (ref, kind, enabled, settings, enabled_at, last_run_at, updated_at)
       VALUES (?, ?, 0, ?, NULL, NULL, ?) ON CONFLICT(ref) DO NOTHING`,
      ruleRef, kind, encode(settings), nowIso(),
    );
    return this.getOwnerRule(ruleRef)!;
  }

  getOwnerRule(ruleRef: string): OwnerRuleRecord | undefined {
    const row = this.#get("SELECT * FROM owner_rules WHERE ref = ?", ruleRef);
    return row ? toOwnerRule(row) : undefined;
  }

  listOwnerRules(): OwnerRuleRecord[] {
    return this.#all("SELECT * FROM owner_rules ORDER BY ref").map(toOwnerRule);
  }

  /**
   * Enabling stamps `enabledAt`, so nothing observed before it is acted on. Editing a rule's settings without enabling
   * it in the same change returns it to recording only, until the owner enables it again.
   */
  updateOwnerRule(ruleRef: string, patch: { readonly enabled?: boolean; readonly settings?: Readonly<Record<string, unknown>> }): OwnerRuleRecord {
    return this.#transaction(() => {
      const current = this.getOwnerRule(ruleRef);
      if (!current) throw new Error(`Unknown owner rule ${ruleRef}`);
      const ts = nowIso();
      const enabling = patch.enabled === true && !current.enabled;
      const edited = patch.settings !== undefined && Object.entries(patch.settings).some(([key, value]) => current.settings[key] !== value);
      const enabled = patch.enabled ?? (edited ? false : current.enabled);
      this.#run(
        "UPDATE owner_rules SET enabled = ?, settings = ?, enabled_at = ?, updated_at = ? WHERE ref = ?",
        enabled ? 1 : 0,
        encode({ ...current.settings, ...patch.settings }),
        enabling ? ts : current.enabledAt,
        ts,
        ruleRef,
      );
      this.#insertEvent({ type: "rule.updated", ref: "owner", data: { ruleRef, enabled } }, ts);
      return this.getOwnerRule(ruleRef)!;
    });
  }

  markOwnerRuleRun(ruleRef: string, at: string): void {
    this.#run("UPDATE owner_rules SET last_run_at = ? WHERE ref = ?", at, ruleRef);
  }

  /**
   * Records what a rule did or would have done. With a `dedupeKey`, a repeat updates the one row (its summary, data
   * and count) instead of adding another.
   */
  recordRuleActivity(input: {
    readonly ruleRef: string;
    readonly action: RuleActivityAction;
    readonly summary: string;
    readonly dedupeKey?: string | null;
    readonly taskRef?: string | null;
    readonly data?: Readonly<Record<string, unknown>>;
  }): RuleActivityRecord {
    return this.#transaction(() => {
      const ts = nowIso();
      const existing = input.dedupeKey
        ? this.#get("SELECT * FROM rule_activity WHERE rule_ref = ? AND dedupe_key = ?", input.ruleRef, input.dedupeKey)
        : undefined;
      let id: number;
      if (existing) {
        id = int(existing, "id");
        this.#run(
          "UPDATE rule_activity SET action = ?, summary = ?, task_ref = ?, data = ?, count = count + 1, updated_at = ? WHERE id = ?",
          input.action, input.summary, input.taskRef ?? textOrNull(existing, "task_ref"), encode(input.data ?? {}), ts, id,
        );
      } else {
        id = this.#run(
          `INSERT INTO rule_activity (rule_ref, action, dedupe_key, summary, task_ref, data, count, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`,
          input.ruleRef, input.action, input.dedupeKey ?? null, input.summary, input.taskRef ?? null, encode(input.data ?? {}), ts, ts,
        ).lastInsertRowid;
      }
      this.#insertEvent({ type: "rule.activity", ref: "owner", data: { ruleRef: input.ruleRef, action: input.action } }, ts);
      return toRuleActivity(this.#get("SELECT * FROM rule_activity WHERE id = ?", id)!);
    });
  }

  getRuleActivity(ruleRef: string, dedupeKey: string): RuleActivityRecord | undefined {
    const row = this.#get("SELECT * FROM rule_activity WHERE rule_ref = ? AND dedupe_key = ?", ruleRef, dedupeKey);
    return row ? toRuleActivity(row) : undefined;
  }

  listRuleActivity(ruleRef: string, limit = 20): RuleActivityRecord[] {
    return this.#all(
      "SELECT * FROM rule_activity WHERE rule_ref = ? ORDER BY updated_at DESC, id DESC LIMIT ?", ruleRef, limit,
    ).map(toRuleActivity);
  }

  /**
   * Records a (redacted) error. The same message of the same kind within `mergeWithinMs` adds an occurrence to the
   * existing row instead of a new one, so a loop of identical errors stays one record.
   */
  recordError(input: {
    readonly source: ErrorSource;
    readonly kind: string;
    readonly message: string;
    readonly stack?: string | null;
    readonly fingerprint: string;
    readonly mergeWithinMs: number;
  }): { record: ErrorRecord; created: boolean } {
    return this.#transaction(() => {
      const ts = nowIso();
      const since = new Date(Date.parse(ts) - input.mergeWithinMs).toISOString();
      const recent = this.#get(
        "SELECT * FROM error_records WHERE fingerprint = ? AND last_seen_at >= ? ORDER BY last_seen_at DESC LIMIT 1",
        input.fingerprint, since,
      );
      if (recent) {
        this.#run("UPDATE error_records SET occurrences = occurrences + 1, last_seen_at = ? WHERE id = ?", ts, text(recent, "id"));
        return { record: toErrorRecord(this.#get("SELECT * FROM error_records WHERE id = ?", text(recent, "id"))!), created: false };
      }
      const errorId = `err_${crypto.randomUUID()}`;
      this.#run(
        `INSERT INTO error_records (id, source, kind, fingerprint, message, stack, occurrences, created_at, last_seen_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        errorId, input.source, input.kind, input.fingerprint, input.message, input.stack ?? null, ts, ts,
      );
      this.#insertEvent({ type: "error.recorded", ref: "owner", data: { errorId, kind: input.kind, source: input.source } }, ts);
      return { record: toErrorRecord(this.#get("SELECT * FROM error_records WHERE id = ?", errorId)!), created: true };
    });
  }

  recordSystemRevision(
    event: SystemRevisionEvent, revision: string, fromRevision: string | null = null, branch: string | null = null,
  ): SystemRevisionRecord {
    const ts = nowIso();
    const id = this.#run(
      "INSERT INTO system_revisions (event, revision, from_revision, branch, created_at) VALUES (?, ?, ?, ?, ?)",
      event, revision, fromRevision, branch, ts,
    ).lastInsertRowid;
    this.#insertEvent({ type: `system.${event}`, ref: "owner", data: { revision, fromRevision } }, ts);
    const row = this.#get("SELECT * FROM system_revisions WHERE id = ?", id)!;
    return {
      id: int(row, "id"), event: text(row, "event") as SystemRevisionEvent, revision: text(row, "revision"),
      fromRevision: textOrNull(row, "from_revision"), createdAt: text(row, "created_at"),
    };
  }

  listSystemRevisions(limit = 50): SystemRevisionRecord[] {
    return this.#all("SELECT * FROM system_revisions ORDER BY id DESC LIMIT ?", limit).map((row) => ({
      id: int(row, "id"), event: text(row, "event") as SystemRevisionEvent, revision: text(row, "revision"),
      fromRevision: textOrNull(row, "from_revision"), createdAt: text(row, "created_at"),
    }));
  }

  /**
   * Revisions Neul started on successfully on `branch`, newest first, other than `exclude`: rollback candidates (the
   * caller keeps only ancestors of the checkout). A revision the owner rolled back away from (after it last started)
   * never counts, so a second rollback goes further back.
   */
  lastGoodRevisions(exclude: string, branch: string | null): string[] {
    return this.#all(
      `SELECT s.revision FROM system_revisions s WHERE s.event = 'started' AND s.revision != ? AND s.branch IS ?
         AND NOT EXISTS (SELECT 1 FROM system_revisions r WHERE r.event = 'rolled_back' AND r.from_revision = s.revision AND r.branch IS s.branch AND r.id > s.id)
       ORDER BY s.id DESC`, exclude, branch,
    ).map((row) => text(row, "revision"));
  }

  /** Finished tasks (completed, failed or cancelled) since `since` that no audit has looked at yet, oldest first. */
  listUnauditedFinishedTasks(since: string): TaskRecord[] {
    return this.#all(
      `SELECT * FROM tasks WHERE status IN ('completed','failed','cancelled') AND COALESCE(completed_at, updated_at) >= ?
         AND ref NOT IN (SELECT task_ref FROM audited_tasks) ORDER BY COALESCE(completed_at, updated_at), ref`,
      since,
    ).map(toTask);
  }

  markTaskAudited(taskRef: string, input: { readonly eligible: boolean; readonly hasCheck: boolean; readonly ran: boolean }): void {
    this.#run(
      `INSERT INTO audited_tasks (task_ref, audited_at, eligible, has_check, ran) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(task_ref) DO NOTHING`,
      taskRef, nowIso(), input.eligible ? 1 : 0, input.hasCheck ? 1 : 0, input.ran ? 1 : 0,
    );
  }

  /** Distinct tasks audited since `since` with evidence of `signal`, whichever proposal it was reported to. */
  countAuditEvidenceTasks(signal: string, since: string): number {
    return Number(this.#get(
      `SELECT COUNT(DISTINCT e.task_ref) AS n FROM audit_evidence e JOIN audited_tasks a ON a.task_ref = e.task_ref
       WHERE e.signal = ? AND a.audited_at >= ? AND a.eligible = 1`,
      signal, since,
    )?.["n"] ?? 0);
  }

  /**
   * Eligible audited tasks since `since`: the cohort an evidence rate is counted against. With `requireCheck`, only
   * tasks that ran a check, so a task without one is unknown rather than a pass.
   */
  countAuditedTasks(since: string, options: { readonly requireCheck?: boolean; readonly requireRun?: boolean } = {}): number {
    return Number(this.#get(
      `SELECT COUNT(*) AS n FROM audited_tasks WHERE audited_at >= ? AND eligible = 1${options.requireCheck ? " AND has_check = 1" : ""}${options.requireRun ? " AND ran = 1" : ""}`,
      since,
    )?.["n"] ?? 0);
  }

  /** Stores evidence once per event key; returns whether it was new. */
  addAuditEvidence(input: { readonly eventKey: string; readonly signal: string; readonly taskRef: string; readonly detail: Readonly<Record<string, unknown>> }): boolean {
    return this.#run(
      `INSERT INTO audit_evidence (event_key, signal, task_ref, detail, proposal_task_ref, created_at)
       VALUES (?, ?, ?, ?, NULL, ?) ON CONFLICT(event_key) DO NOTHING`,
      input.eventKey, input.signal, input.taskRef, encode(input.detail), nowIso(),
    ).changes > 0;
  }

  /** Evidence recorded since `since` and not yet reported to a proposal. */
  listPendingAuditEvidence(since: string): AuditEvidenceRecord[] {
    return this.#all(
      "SELECT * FROM audit_evidence WHERE proposal_task_ref IS NULL AND created_at >= ? ORDER BY created_at, event_key", since,
    ).map(toAuditEvidence);
  }

  listAuditEvidence(filter: { readonly proposalTaskRef?: string } = {}): AuditEvidenceRecord[] {
    return filter.proposalTaskRef === undefined
      ? this.#all("SELECT * FROM audit_evidence ORDER BY created_at, event_key").map(toAuditEvidence)
      : this.#all("SELECT * FROM audit_evidence WHERE proposal_task_ref = ? ORDER BY created_at, event_key", filter.proposalTaskRef)
        .map(toAuditEvidence);
  }

  assignAuditEvidence(eventKeys: readonly string[], proposalTaskRef: string): void {
    this.#transaction(() => {
      for (const key of eventKeys) {
        this.#run("UPDATE audit_evidence SET proposal_task_ref = ? WHERE event_key = ? AND proposal_task_ref IS NULL", proposalTaskRef, key);
      }
    });
  }

  listErrors(filter: { readonly kind?: string; readonly since?: string; readonly limit?: number } = {}): ErrorRecord[] {
    const where: string[] = [];
    const params: SQLInputValue[] = [];
    if (filter.kind !== undefined) {
      where.push("kind = ?");
      params.push(filter.kind);
    }
    if (filter.since !== undefined) {
      where.push("last_seen_at >= ?");
      params.push(filter.since);
    }
    return this.#all(
      `SELECT * FROM error_records ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY last_seen_at DESC LIMIT ?`,
      ...params, filter.limit ?? 50,
    ).map(toErrorRecord);
  }

  // -- budgets ---------------------------------------------------------------------------------------------------

  getBudgetSettings(): BudgetSettingsRecord {
    const row = this.#get("SELECT * FROM budget_settings WHERE id = 1");
    if (!row) return { dailyCapUsd: null, monthlyCapUsd: null, providerLimits: {}, updatedAt: null };
    return {
      dailyCapUsd: realOrNull(row, "daily_cap_usd"),
      monthlyCapUsd: realOrNull(row, "monthly_cap_usd"),
      providerLimits: normalizeProviderLimits(json(row, "provider_limits")),
      updatedAt: text(row, "updated_at"),
    };
  }

  /** Saves the given fields; omitted fields keep their value. A cap of `null` removes it. */
  updateBudgetSettings(patch: {
    readonly dailyCapUsd?: number | null;
    readonly monthlyCapUsd?: number | null;
    readonly providerLimits?: Readonly<Record<string, ProviderRateLimits>>;
  }): BudgetSettingsRecord {
    return this.#transaction(() => {
      const current = this.getBudgetSettings();
      const ts = nowIso();
      this.#run(
        `INSERT INTO budget_settings (id, daily_cap_usd, monthly_cap_usd, provider_limits, updated_at) VALUES (1, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET daily_cap_usd = excluded.daily_cap_usd, monthly_cap_usd = excluded.monthly_cap_usd,
           provider_limits = excluded.provider_limits, updated_at = excluded.updated_at`,
        patch.dailyCapUsd !== undefined ? patch.dailyCapUsd : current.dailyCapUsd,
        patch.monthlyCapUsd !== undefined ? patch.monthlyCapUsd : current.monthlyCapUsd,
        encode(normalizeProviderLimits(patch.providerLimits ?? current.providerLimits)),
        ts,
      );
      this.#insertEvent({ type: "settings.budgets_updated", ref: "owner", data: null }, ts);
      return this.getBudgetSettings();
    });
  }

  getTaskBudgetCap(taskRef: string): number | null {
    const row = this.#get("SELECT cap_usd FROM budget_task_caps WHERE task_ref = ?", taskRef);
    return row ? realOrNull(row, "cap_usd") : null;
  }

  setTaskBudgetCap(taskRef: string, capUsd: number | null): void {
    if (capUsd === null) {
      this.#run("DELETE FROM budget_task_caps WHERE task_ref = ?", taskRef);
      return;
    }
    this.#run(
      `INSERT INTO budget_task_caps (task_ref, cap_usd, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(task_ref) DO UPDATE SET cap_usd = excluded.cap_usd, updated_at = excluded.updated_at`,
      taskRef, capUsd, nowIso(),
    );
  }

  /** A one-time raise of one cap for one period; the recurring setting is unchanged. */
  addBudgetOverride(capKind: BudgetCapKind, periodKey: string, deltaUsd: number, decisionRef: string | null): void {
    this.#run(
      "INSERT INTO budget_overrides (cap_kind, period_key, delta_usd, decision_ref, created_at) VALUES (?, ?, ?, ?, ?)",
      capKind, periodKey, deltaUsd, decisionRef, nowIso(),
    );
  }

  #budgetOverrideUsd(capKind: BudgetCapKind, periodKey: string): number {
    const row = this.#get(
      "SELECT COALESCE(SUM(delta_usd), 0) AS total FROM budget_overrides WHERE cap_kind = ? AND period_key = ?",
      capKind, periodKey,
    );
    return Number(row?.["total"] ?? 0);
  }

  /** The cap in force for a period (configured plus one-time raises), or `null` when that cap is not set. */
  effectiveBudgetCap(capKind: BudgetCapKind, periodKey: string): number | null {
    const settings = this.getBudgetSettings();
    const configured = capKind === "daily" ? settings.dailyCapUsd
      : capKind === "monthly" ? settings.monthlyCapUsd
        : this.getTaskBudgetCap(periodKey);
    return configured === null ? null : configured + this.#budgetOverrideUsd(capKind, periodKey);
  }

  /** Settled charges plus live reservations counted against a cap. */
  #budgetCommittedUsd(column: "day_key" | "month_key" | "task_ref", key: string): number {
    const row = this.#get(
      `SELECT COALESCE(SUM(CASE WHEN status = 'settled' THEN COALESCE(actual_cost_usd, 0)
                                WHEN status = 'reserved' THEN COALESCE(reserved_usd, 0) ELSE 0 END), 0) AS total
       FROM budget_usage WHERE ${column} = ?`,
      key,
    );
    return Number(row?.["total"] ?? 0);
  }

  /**
   * Reserves a call's upper-bound cost atomically against every cap that applies, so concurrent calls cannot
   * oversubscribe one. An unpriced call (`reservedUsd: null`) is recorded but never counted against a cap. Returns the
   * first cap the reservation would exceed instead of reserving.
   */
  reserveBudgetUsage(input: ReserveBudgetUsageInput): { ok: true; record: BudgetUsageRecord } | { ok: false; hit: BudgetCapHit } {
    return this.#transaction(() => {
      const existing = this.#get("SELECT * FROM budget_usage WHERE call_key = ?", input.callKey);
      if (existing && text(existing, "status") !== "released") return { ok: true, record: toBudgetUsage(existing) };
      if (input.reservedUsd !== null) {
        const caps: [BudgetCapKind, string, "day_key" | "month_key" | "task_ref"][] = [
          ["daily", input.dayKey, "day_key"],
          ["monthly", input.monthKey, "month_key"],
          ...(input.taskRef ? [["task", input.taskRef, "task_ref"] as [BudgetCapKind, string, "task_ref"]] : []),
        ];
        for (const [capKind, periodKey, column] of caps) {
          const capUsd = this.effectiveBudgetCap(capKind, periodKey);
          if (capUsd === null) continue;
          const spentUsd = this.#budgetCommittedUsd(column, periodKey);
          if (spentUsd + input.reservedUsd > capUsd + 1e-12) {
            return { ok: false, hit: { capKind, periodKey, capUsd, spentUsd, reserveUsd: input.reservedUsd } };
          }
        }
      }
      this.#run(
        `INSERT OR REPLACE INTO budget_usage (call_key, scope_ref, task_ref, chat_ref, worker_ref, role, provider, model_id,
           day_key, month_key, status, reserved_usd, actual_cost_usd, created_at, settled_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'reserved', ?, NULL, ?, NULL)`,
        input.callKey, input.scopeRef, input.taskRef, input.chatRef, input.workerRef, input.role, input.provider,
        input.modelId, input.dayKey, input.monthKey, input.reservedUsd, nowIso(),
      );
      return { ok: true, record: toBudgetUsage(this.#get("SELECT * FROM budget_usage WHERE call_key = ?", input.callKey)!) };
    });
  }

  /** Replaces a reservation with the call's actual usage. Settling an already settled call changes nothing. */
  settleBudgetUsage(callKey: string, input: SettleBudgetUsageInput): BudgetUsageRecord | undefined {
    const tokens = (value: number) => Math.max(0, Math.trunc(Number.isFinite(value) ? value : 0));
    const unpriced = input.actualCostUsd === null
      ? tokens(input.inputTokens) + tokens(input.outputTokens) + tokens(input.cacheReadTokens) + tokens(input.cacheWriteTokens)
      : 0;
    this.#run(
      `UPDATE budget_usage SET status = 'settled', actual_cost_usd = ?, input_tokens = ?,
         output_tokens = ?, cache_read_tokens = ?, cache_write_tokens = ?, unpriced_tokens = ?, settled_at = ?
       WHERE call_key = ? AND status = 'reserved'`,
      input.actualCostUsd, tokens(input.inputTokens), tokens(input.outputTokens), tokens(input.cacheReadTokens),
      tokens(input.cacheWriteTokens), unpriced, nowIso(), callKey,
    );
    const row = this.#get("SELECT * FROM budget_usage WHERE call_key = ?", callKey);
    return row ? toBudgetUsage(row) : undefined;
  }

  /** Returns a failed or cancelled call's whole reservation. A settled call is never released. */
  releaseBudgetUsage(callKey: string): void {
    this.#run(
      "UPDATE budget_usage SET status = 'released', settled_at = ? WHERE call_key = ? AND status = 'reserved'",
      nowIso(), callKey,
    );
  }

  /** Releases reservations a previous process left behind; their calls can no longer settle. */
  releaseOrphanedBudgetReservations(): number {
    return this.#run(
      "UPDATE budget_usage SET status = 'released', settled_at = ? WHERE status = 'reserved'", nowIso(),
    ).changes;
  }

  listBudgetUsage(filter: BudgetSpendFilter = {}): BudgetUsageRecord[] {
    const { clause, params } = budgetSpendWhere(filter);
    return this.#all(`SELECT * FROM budget_usage ${clause} ORDER BY created_at, call_key`, ...params).map(toBudgetUsage);
  }

  /** Spend over the matching calls, each counted once, with a per-worker breakdown. */
  summarizeBudgetSpend(filter: BudgetSpendFilter = {}): SpendSummary {
    const { clause, params } = budgetSpendWhere(filter);
    const settled = `status = 'settled'`;
    const totals = this.#get(
      `SELECT
         SUM(CASE WHEN ${settled} AND actual_cost_usd IS NOT NULL THEN actual_cost_usd ELSE 0 END) AS cost,
         COUNT(CASE WHEN ${settled} AND actual_cost_usd IS NOT NULL THEN 1 END) AS priced,
         SUM(CASE WHEN status = 'reserved' THEN COALESCE(reserved_usd, 0) ELSE 0 END) AS reserved,
         SUM(CASE WHEN ${settled} THEN unpriced_tokens ELSE 0 END) AS unpriced,
         COUNT(CASE WHEN ${settled} AND actual_cost_usd IS NULL THEN 1 END) AS unpriced_calls,
         SUM(CASE WHEN ${settled} THEN input_tokens ELSE 0 END) AS input,
         SUM(CASE WHEN ${settled} THEN output_tokens ELSE 0 END) AS output,
         SUM(CASE WHEN ${settled} THEN cache_read_tokens ELSE 0 END) AS cache_read,
         SUM(CASE WHEN ${settled} THEN cache_write_tokens ELSE 0 END) AS cache_write,
         COUNT(CASE WHEN ${settled} THEN 1 END) AS calls
       FROM budget_usage ${clause}`,
      ...params,
    )!;
    const n = (key: string) => Number(totals[key] ?? 0);
    const workers = this.#all(
      `SELECT worker_ref, scope_ref, role, provider, model_id,
         SUM(CASE WHEN actual_cost_usd IS NOT NULL THEN actual_cost_usd ELSE 0 END) AS cost,
         COUNT(CASE WHEN actual_cost_usd IS NOT NULL THEN 1 END) AS priced,
         SUM(unpriced_tokens) AS unpriced, SUM(input_tokens) AS input, SUM(output_tokens) AS output, COUNT(*) AS calls
       FROM budget_usage ${clause ? `${clause} AND` : "WHERE"} ${settled}
       GROUP BY worker_ref, scope_ref, role, provider, model_id
       ORDER BY MIN(created_at)`,
      ...params,
    ).map((row): WorkerSpend => ({
      workerRef: textOrNull(row, "worker_ref"),
      scopeRef: text(row, "scope_ref"),
      role: text(row, "role"),
      provider: text(row, "provider"),
      modelId: text(row, "model_id"),
      costUsd: Number(row["priced"] ?? 0) > 0 ? Number(row["cost"] ?? 0) : null,
      unpricedTokens: Number(row["unpriced"] ?? 0),
      inputTokens: Number(row["input"] ?? 0),
      outputTokens: Number(row["output"] ?? 0),
      calls: Number(row["calls"] ?? 0),
    }));
    const hasUnpriced = n("unpriced_calls") > 0;
    return {
      costUsd: n("priced") > 0 ? n("cost") : hasUnpriced ? null : 0,
      reservedUsd: n("reserved"),
      hasUnpriced,
      unpricedTokens: n("unpriced"),
      inputTokens: n("input"),
      outputTokens: n("output"),
      cacheReadTokens: n("cache_read"),
      cacheWriteTokens: n("cache_write"),
      calls: n("calls"),
      workers,
    };
  }

  /** Holds a scope back for a cap; a scope already held keeps its first record. */
  markBudgetScopePaused(input: {
    readonly scopeRef: string; readonly capKind: BudgetCapKind; readonly periodKey: string; readonly decisionRef: string | null;
  }): void {
    this.#run(
      `INSERT INTO budget_paused_scopes (scope_ref, cap_kind, period_key, decision_ref, wait_until, paused_at)
       VALUES (?, ?, ?, ?, NULL, ?) ON CONFLICT(scope_ref) DO NOTHING`,
      input.scopeRef, input.capKind, input.periodKey, input.decisionRef, nowIso(),
    );
  }

  getBudgetPausedScope(scopeRef: string): BudgetPausedScopeRecord | undefined {
    const row = this.#get("SELECT * FROM budget_paused_scopes WHERE scope_ref = ?", scopeRef);
    return row ? toBudgetPausedScope(row) : undefined;
  }

  listBudgetPausedScopes(): BudgetPausedScopeRecord[] {
    return this.#all("SELECT * FROM budget_paused_scopes ORDER BY paused_at, scope_ref").map(toBudgetPausedScope);
  }

  setBudgetPausedScopesWait(capKind: BudgetCapKind, periodKey: string, waitUntil: string): void {
    this.#run(
      "UPDATE budget_paused_scopes SET wait_until = ? WHERE cap_kind = ? AND period_key = ?", waitUntil, capKind, periodKey,
    );
  }

  /** Releases the scopes held for one cap and period (or one scope); returns them. */
  clearBudgetPausedScopes(filter: { readonly capKind: BudgetCapKind; readonly periodKey: string } | { readonly scopeRef: string }): BudgetPausedScopeRecord[] {
    return this.#transaction(() => {
      const rows = "scopeRef" in filter
        ? this.#all("SELECT * FROM budget_paused_scopes WHERE scope_ref = ?", filter.scopeRef)
        : this.#all("SELECT * FROM budget_paused_scopes WHERE cap_kind = ? AND period_key = ?", filter.capKind, filter.periodKey);
      for (const row of rows) this.#run("DELETE FROM budget_paused_scopes WHERE scope_ref = ?", text(row, "scope_ref"));
      return rows.map(toBudgetPausedScope);
    });
  }

  /**
   * Opens the one owner decision for a reached cap and period, or adds the newly held scopes to the one already open.
   * Returns the decision and whether it was opened now.
   */
  openBudgetCapDecision(input: {
    readonly capKind: BudgetCapKind;
    readonly periodKey: string;
    readonly scopeRef: string;
    readonly details: Readonly<Record<string, unknown>>;
    readonly title: string;
    readonly body: string;
  }): { decision: DecisionRecord; opened: boolean } {
    return this.#transaction(() => {
      const prefix = `${BUDGET_CAP_DECISION}:${input.capKind}:${input.periodKey}:`;
      const openRow = this.#get(
        "SELECT * FROM decisions WHERE kind = ? AND status = 'open' AND command_scope = 'owner' AND substr(command_id, 1, ?) = ?",
        BUDGET_CAP_DECISION, prefix.length, prefix,
      );
      const ts = nowIso();
      if (openRow) {
        const current = toDecision(openRow);
        const details = (current.details ?? {}) as Record<string, unknown>;
        const scopes = Array.isArray(details["scopes"]) ? details["scopes"].filter((ref) => typeof ref === "string") : [];
        if (!scopes.includes(input.scopeRef)) {
          this.#run(
            "UPDATE decisions SET details = ?, updated_at = ? WHERE ref = ? AND status = 'open'",
            encode({ ...details, scopes: [...scopes, input.scopeRef] }), ts, current.ref,
          );
          this.#insertEvent({ type: "decision.updated", ref: current.ref, data: { kind: BUDGET_CAP_DECISION } }, ts);
        }
        return { decision: this.getDecision(current.ref)!, opened: false };
      }
      const commandId = `${prefix}${crypto.randomUUID()}`;
      const payloadJson = encode({ capKind: input.capKind, periodKey: input.periodKey });
      this.#run(
        `INSERT INTO commands (scope, id, type, payload, payload_hash, expected_version, status, result, created_at, updated_at)
         VALUES ('owner', ?, 'budget.cap', ?, ?, NULL, 'uncertain', NULL, ?, ?)`,
        commandId, payloadJson, sha256Hex(payloadJson), ts, ts,
      );
      const decisionRef = mintRef("decision");
      const details = { ...input.details, capKind: input.capKind, periodKey: input.periodKey, scopes: [input.scopeRef] };
      // The listed chats and tasks may be private.
      this.#run(
        `INSERT INTO decisions (ref, kind, status, command_scope, command_id, subject_ref, privacy_tier, details, resolution, created_at, updated_at)
         VALUES (?, ?, 'open', 'owner', ?, 'owner', 'private', ?, NULL, ?, ?)`,
        decisionRef, BUDGET_CAP_DECISION, commandId, encode(details), ts, ts,
      );
      this.#insertRef(
        {
          ref: decisionRef, scope: "owner", privacyTier: "private",
          metadata: { kind: BUDGET_CAP_DECISION, commandScope: "owner", commandId, subjectRef: "owner" },
        },
        ts,
      );
      this.#run(
        `INSERT INTO notifications (ref, kind, entity_ref, scope_ref, title, body, status, data, created_at, updated_at, resolved_at)
         VALUES (?, ?, ?, 'owner', ?, ?, 'unread', ?, ?, ?, NULL)
         ON CONFLICT(kind, entity_ref) DO NOTHING`,
        `notif:${crypto.randomUUID()}`, BUDGET_CAP_DECISION, decisionRef, input.title, input.body,
        encode({ decisionRef, capKind: input.capKind, periodKey: input.periodKey }), ts, ts,
      );
      this.#insertEvent(
        {
          type: "decision.opened",
          ref: decisionRef,
          commandId,
          data: { kind: BUDGET_CAP_DECISION, scope: "owner", subjectRef: "owner", details },
        },
        ts,
      );
      return { decision: this.getDecision(decisionRef)!, opened: true };
    });
  }

  /** Atomically raises the task's `peakConcurrentImpl` to `count` when higher; returns the (possibly unchanged) task. */
  raiseTaskPeakConcurrentImpl(taskRef: string, count: number): TaskRecord {
    return this.#transaction(() => {
      const current = this.getTask(taskRef);
      if (!current) throw new Error(`unknown task ${taskRef}`);
      const next = Math.max(0, Math.trunc(count));
      if (next <= current.peakConcurrentImpl) return current;
      return this.updateTask(taskRef, { peakConcurrentImpl: next });
    });
  }

  // -- task checks ----------------------------------------------------------------------------------------------

  createTaskCheck(input: CreateTaskCheckInput): TaskCheckRecord {
    const status = input.status ?? "running";
    if (!TASK_CHECK_STATUSES.includes(status)) throw new TypeError(`invalid task check status: ${String(status)}`);
    return this.#transaction(() => {
      const checkId = input.checkId ?? crypto.randomUUID();
      const ts = input.createdAt ?? nowIso();
      this.#run(
        `INSERT INTO task_checks (check_id, task_ref, project_ref, job_ref, command, candidate_commit, base_commit,
           status, exit_code, duration_ms, artifact_ref, summary, invalidated_reason, created_at, completed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
        checkId,
        input.taskRef,
        input.projectRef,
        input.jobRef ?? null,
        input.command,
        input.candidateCommit,
        input.baseCommit,
        status,
        input.exitCode ?? null,
        input.durationMs ?? null,
        input.artifactRef ?? null,
        input.summary ?? null,
        ts,
        status === "running" ? null : ts,
      );
      this.#insertEvent(
        {
          type: "task.check_created",
          ref: input.taskRef,
          data: {
            checkId,
            projectRef: input.projectRef,
            jobRef: input.jobRef ?? null,
            candidateCommit: input.candidateCommit,
            baseCommit: input.baseCommit,
            status,
          },
        },
        ts,
      );
      const record = this.getTaskCheck(checkId);
      if (!record) throw new Error(`failed to create task check ${checkId}`);
      return record;
    });
  }

  /**
   * Applies `patch` to a task check. Moving to a terminal status stamps `completed_at` unless the patch sets it.
   * `invalidated` is sticky: a late `passed` / `failed` for an invalidated check records its exit code, duration and
   * summary but keeps the status `invalidated`.
   */
  updateTaskCheck(checkId: string, patch: UpdateTaskCheckInput): TaskCheckRecord {
    if (patch.status !== undefined && !TASK_CHECK_STATUSES.includes(patch.status)) {
      throw new TypeError(`invalid task check status: ${String(patch.status)}`);
    }
    return this.#transaction(() => {
      const current = this.getTaskCheck(checkId);
      if (!current) throw new Error(`unknown task check ${checkId}`);
      const ts = nowIso();
      const status = current.status === "invalidated" ? "invalidated" : (patch.status ?? current.status);
      const statusChanged = status !== current.status;
      const sets: string[] = [];
      const params: SQLInputValue[] = [];
      const set = (column: string, value: SQLInputValue | undefined) => {
        if (value === undefined) return;
        sets.push(`${column} = ?`);
        params.push(value);
      };
      if (statusChanged) set("status", status);
      set("job_ref", patch.jobRef);
      set("exit_code", patch.exitCode);
      set("duration_ms", patch.durationMs);
      set("artifact_ref", patch.artifactRef);
      set("summary", patch.summary);
      set("invalidated_reason", patch.invalidatedReason);
      let completedAt = patch.completedAt;
      if (completedAt === undefined && statusChanged && status !== "running" && current.completedAt === null) {
        completedAt = ts;
      }
      set("completed_at", completedAt);
      if (sets.length === 0) return current;
      this.#run(`UPDATE task_checks SET ${sets.join(", ")} WHERE check_id = ?`, ...params, checkId);
      const updated = this.getTaskCheck(checkId);
      if (!updated) throw new Error(`task check ${checkId} vanished`);
      this.#insertEvent(
        {
          type: "task.check_updated",
          ref: updated.taskRef,
          data: {
            checkId,
            projectRef: updated.projectRef,
            status: updated.status,
            from: current.status,
            exitCode: updated.exitCode,
            candidateCommit: updated.candidateCommit,
            baseCommit: updated.baseCommit,
          },
        },
        ts,
      );
      return updated;
    });
  }

  getTaskCheck(checkId: string): TaskCheckRecord | undefined {
    const row = this.#get("SELECT * FROM task_checks WHERE check_id = ?", checkId);
    return row ? toTaskCheck(row) : undefined;
  }

  /** Task checks matching `filter`, newest first. */
  listTaskChecks(filter: ListTaskChecksFilter = {}): TaskCheckRecord[] {
    const where: string[] = [];
    const params: SQLInputValue[] = [];
    if (filter.taskRef !== undefined) {
      where.push("task_ref = ?");
      params.push(filter.taskRef);
    }
    if (filter.projectRef !== undefined) {
      where.push("project_ref = ?");
      params.push(filter.projectRef);
    }
    if (filter.status !== undefined) {
      where.push("status = ?");
      params.push(filter.status);
    }
    const clause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    return this.#all(`SELECT * FROM task_checks ${clause} ORDER BY created_at DESC, rowid DESC`, ...params).map(toTaskCheck);
  }

  /**
   * The newest not-invalidated check (`running`, `passed` or `failed`) of exactly this candidate/base/command for the
   * task, so a caller can reuse a finished result or join an in-flight run instead of starting another.
   */
  getLatestValidTaskCheck(taskRef: string, candidateCommit: string, baseCommit: string, command: string): TaskCheckRecord | undefined {
    const row = this.#get(
      `SELECT * FROM task_checks
       WHERE task_ref = ? AND candidate_commit = ? AND base_commit = ? AND command = ? AND status != 'invalidated'
       ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      taskRef,
      candidateCommit,
      baseCommit,
      command,
    );
    return row ? toTaskCheck(row) : undefined;
  }

  /**
   * Marks every not-yet-invalidated check of the project whose base differs from `currentBaseCommit` (every check
   * when it is `null`) as `invalidated` with `reason`, in one transaction. Returns the checks it invalidated.
   */
  invalidateTaskChecksForProject(projectRef: string, currentBaseCommit: string | null, reason: string): TaskCheckRecord[] {
    return this.#transaction(() => {
      const rows =
        currentBaseCommit === null
          ? this.#all(
              "SELECT * FROM task_checks WHERE project_ref = ? AND status != 'invalidated' ORDER BY created_at, rowid",
              projectRef,
            )
          : this.#all(
              "SELECT * FROM task_checks WHERE project_ref = ? AND status != 'invalidated' AND base_commit != ? ORDER BY created_at, rowid",
              projectRef,
              currentBaseCommit,
            );
      if (rows.length === 0) return [];
      const ts = nowIso();
      const invalidated: TaskCheckRecord[] = [];
      for (const row of rows) {
        const check = toTaskCheck(row);
        const res = this.#run(
          `UPDATE task_checks SET status = 'invalidated', invalidated_reason = ?, completed_at = COALESCE(completed_at, ?)
           WHERE check_id = ? AND status != 'invalidated'`,
          reason,
          ts,
          check.checkId,
        );
        if (res.changes !== 1) continue;
        this.#insertEvent(
          {
            type: "task.check_invalidated",
            ref: check.taskRef,
            data: {
              checkId: check.checkId,
              projectRef,
              from: check.status,
              baseCommit: check.baseCommit,
              currentBaseCommit,
              reason,
            },
          },
          ts,
        );
        const updated = this.getTaskCheck(check.checkId);
        if (updated) invalidated.push(updated);
      }
      return invalidated;
    });
  }

  appendTaskActivity(taskRef: string, kind: string, message: string, data?: Record<string, unknown> | null): TaskActivityRecord {
    return this.#transaction(() => {
      const ts = nowIso();
      const { lastInsertRowid } = this.#run(
        "INSERT INTO task_activity (task_ref, kind, message, data, created_at) VALUES (?, ?, ?, ?, ?)",
        taskRef,
        kind,
        message,
        data ? encode(data) : null,
        ts,
      );
      const row = this.#get("SELECT * FROM task_activity WHERE id = ?", lastInsertRowid);
      if (!row) throw new Error(`failed to record activity for ${taskRef}`);
      this.#insertEvent({ type: "task.activity", ref: taskRef, data: { kind, message, data: data ?? null } }, ts);
      return toTaskActivity(row);
    });
  }

  listTaskActivity(taskRef: string): TaskActivityRecord[] {
    return this.#all("SELECT * FROM task_activity WHERE task_ref = ? ORDER BY id ASC", taskRef).map(toTaskActivity);
  }

  // -- turns ----------------------------------------------------------------------------------------------------

  createTurn(input: CreateTurnInput): TurnRecord {
    return this.#transaction(() => {
      const ts = nowIso();
      this.#run(
        `INSERT INTO turns (ref, chat_ref, scope_ref, conversation_id, prompt, status, submission_id, error, started_at, completed_at)
         VALUES (?, ?, ?, ?, ?, 'running', ?, NULL, ?, NULL)`,
        input.turnRef,
        input.chatRef,
        input.scopeRef,
        input.conversationId,
        input.prompt,
        input.submissionId ?? null,
        ts,
      );
      const row = this.#get("SELECT * FROM turns WHERE ref = ?", input.turnRef);
      if (!row) throw new Error(`failed to create turn ${input.turnRef}`);
      this.#insertEvent(
        { type: "turn.started", ref: input.scopeRef, data: { turnRef: input.turnRef, chatRef: input.chatRef, prompt: input.prompt } },
        ts,
      );
      return toTurn(row);
    });
  }

  getTurn(turnRef: string): TurnRecord | undefined {
    const row = this.#get("SELECT * FROM turns WHERE ref = ?", turnRef);
    return row ? toTurn(row) : undefined;
  }

  listTurns(scopeRef: string): TurnRecord[] {
    return this.#all("SELECT * FROM turns WHERE scope_ref = ? ORDER BY started_at ASC, rowid ASC", scopeRef).map(toTurn);
  }

  updateTurn(turnRef: string, patch: UpdateTurnInput): TurnRecord {
    return this.#transaction(() => {
      const current = this.getTurn(turnRef);
      if (!current) throw new Error(`unknown turn ${turnRef}`);
      const ts = nowIso();
      this.#run(
        "UPDATE turns SET status = ?, submission_id = ?, error = ?, completed_at = ? WHERE ref = ?",
        patch.status ?? current.status,
        patch.submissionId !== undefined ? patch.submissionId : current.submissionId,
        patch.error !== undefined ? patch.error : current.error,
        patch.completedAt !== undefined ? patch.completedAt : current.completedAt,
        turnRef,
      );
      const updated = this.getTurn(turnRef);
      if (!updated) throw new Error(`turn ${turnRef} vanished`);
      if (patch.status && patch.status !== current.status) {
        this.#insertEvent(
          {
            type: `turn.${patch.status}`,
            ref: updated.scopeRef,
            data: { turnRef: updated.turnRef, chatRef: updated.chatRef, status: updated.status, error: updated.error },
          },
          ts,
        );
      }
      return updated;
    });
  }

  // -- instructions ---------------------------------------------------------------------------------------------

  createInstruction(input: CreateInstructionInput): InstructionRecord {
    const clientRequestId = input.clientRequestId ?? null;
    const targetTurnRef = input.targetTurnRef ?? null;
    return this.#transaction(() => {
      if (clientRequestId !== null) {
        const existingRow = this.#get(
          "SELECT * FROM instructions WHERE scope_ref = ? AND client_request_id = ?",
          input.scopeRef,
          clientRequestId,
        );
        if (existingRow) {
          const existing = toInstruction(existingRow);
          if (input.mode !== existing.mode || input.content !== existing.content || targetTurnRef !== existing.targetTurnRef) {
            throw new CommandConflictError(
              input.scopeRef,
              clientRequestId,
              hashPayload({ mode: existing.mode, content: existing.content, targetTurnRef: existing.targetTurnRef }),
              hashPayload({ mode: input.mode, content: input.content, targetTurnRef }),
              "Instruction idempotency key reused with a different payload",
            );
          }
          return existing;
        }
      }
      const ts = nowIso();
      const ref = input.instructionRef ?? `inst:${crypto.randomUUID()}`;
      const status = input.status ?? "queued";
      this.#run(
        `INSERT INTO instructions (ref, scope_ref, target_turn_ref, mode, content, status, client_request_id, submission_id, reason, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ref,
        input.scopeRef,
        targetTurnRef,
        input.mode,
        input.content,
        status,
        clientRequestId,
        input.submissionId ?? null,
        input.reason ?? null,
        ts,
        ts,
      );
      const row = this.#get("SELECT * FROM instructions WHERE ref = ?", ref);
      if (!row) throw new Error(`failed to create instruction ${ref}`);
      this.#insertEvent(
        {
          type: "instruction.created",
          ref: input.scopeRef,
          data: {
            instructionRef: ref,
            mode: input.mode,
            status,
            targetTurnRef,
            clientRequestId,
          },
        },
        ts,
      );
      return toInstruction(row);
    });
  }

  getInstruction(instructionRef: string): InstructionRecord | undefined {
    const row = this.#get("SELECT * FROM instructions WHERE ref = ?", instructionRef);
    return row ? toInstruction(row) : undefined;
  }

  listInstructions(scopeRef: string): InstructionRecord[] {
    return this.#all("SELECT * FROM instructions WHERE scope_ref = ? ORDER BY created_at ASC, rowid ASC", scopeRef).map(toInstruction);
  }

  listQueuedInstructions(scopeRef: string): InstructionRecord[] {
    return this.#all(
      "SELECT * FROM instructions WHERE scope_ref = ? AND status = 'queued' ORDER BY created_at ASC, rowid ASC",
      scopeRef,
    ).map(toInstruction);
  }

  updateInstruction(instructionRef: string, patch: UpdateInstructionInput): InstructionRecord {
    return this.#transaction(() => {
      const current = this.getInstruction(instructionRef);
      if (!current) throw new Error(`unknown instruction ${instructionRef}`);
      const ts = nowIso();
      const nextStatus = patch.status ?? current.status;
      this.#run(
        "UPDATE instructions SET status = ?, submission_id = ?, reason = ?, updated_at = ? WHERE ref = ?",
        nextStatus,
        patch.submissionId !== undefined ? patch.submissionId : current.submissionId,
        patch.reason !== undefined ? patch.reason : current.reason,
        ts,
        instructionRef,
      );
      const updated = this.getInstruction(instructionRef);
      if (!updated) throw new Error(`instruction ${instructionRef} vanished`);
      this.#insertEvent(
        {
          type: `instruction.${nextStatus}`,
          ref: updated.scopeRef,
          data: {
            instructionRef: updated.instructionRef,
            mode: updated.mode,
            status: updated.status,
            reason: updated.reason,
            targetTurnRef: updated.targetTurnRef,
          },
        },
        ts,
      );
      return updated;
    });
  }

  cancelQueuedInstruction(instructionRef: string, reason = "owner_cancelled"): InstructionRecord | undefined {
    return this.#transaction(() => {
      const current = this.getInstruction(instructionRef);
      if (!current || current.status !== "queued") return undefined;
      return this.updateInstruction(instructionRef, { status: "cancelled", reason });
    });
  }

  // -- notifications --------------------------------------------------------------------------------------------

  upsertNotification(input: UpsertNotificationInput): NotificationRecord {
    return this.#transaction(() => {
      const existing = this.getNotificationByEntity(input.kind, input.ref);
      const ts = nowIso();
      if (existing) {
        return existing;
      }
      const notificationRef = input.notificationRef ?? `notif:${crypto.randomUUID()}`;
      const status = input.status ?? "unread";
      this.#run(
        `INSERT INTO notifications (ref, kind, entity_ref, scope_ref, title, body, status, data, created_at, updated_at, resolved_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        notificationRef,
        input.kind,
        input.ref,
        input.scopeRef,
        input.title,
        input.body,
        status,
        input.data ? encode(input.data) : null,
        ts,
        ts,
        status === "resolved" ? ts : null,
      );
      const created = this.getNotification(notificationRef);
      if (!created) throw new Error(`failed to create notification ${notificationRef}`);
      this.#insertEvent(
        { type: "notification.created", ref: input.scopeRef, data: { notificationRef, kind: input.kind, entityRef: input.ref } },
        ts,
      );
      return created;
    });
  }

  getNotification(notificationRef: string): NotificationRecord | undefined {
    const row = this.#get("SELECT * FROM notifications WHERE ref = ?", notificationRef);
    return row ? toNotification(row) : undefined;
  }

  getNotificationByEntity(kind: string, entityRef: string): NotificationRecord | undefined {
    const row = this.#get("SELECT * FROM notifications WHERE kind = ? AND entity_ref = ?", kind, entityRef);
    return row ? toNotification(row) : undefined;
  }

  listNotifications(filter: { status?: "unread" | "read" | "resolved"; kind?: string; scopeRef?: string } = {}): NotificationRecord[] {
    const where: string[] = [];
    const params: SQLInputValue[] = [];
    if (filter.status !== undefined) {
      where.push("status = ?");
      params.push(filter.status);
    }
    if (filter.kind !== undefined) {
      where.push("kind = ?");
      params.push(filter.kind);
    }
    if (filter.scopeRef !== undefined) {
      where.push("scope_ref = ?");
      params.push(filter.scopeRef);
    }
    const clause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    return this.#all(`SELECT * FROM notifications ${clause} ORDER BY created_at DESC, rowid DESC`, ...params).map(toNotification);
  }

  markNotificationRead(notificationRef: string): NotificationRecord | undefined {
    return this.#transaction(() => {
      const current = this.getNotification(notificationRef);
      if (!current) return undefined;
      if (current.status !== "unread") return current;
      const ts = nowIso();
      this.#run("UPDATE notifications SET status = 'read', updated_at = ? WHERE ref = ? AND status = 'unread'", ts, notificationRef);
      const updated = this.getNotification(notificationRef);
      if (updated) {
        this.#insertEvent({ type: "notification.read", ref: updated.scopeRef, data: { notificationRef } }, ts);
      }
      return updated;
    });
  }

  // -- jobs -----------------------------------------------------------------------------------------------------

  /**
   * Records a foreground shell's process as a writer guard, without registering a job ref or emitting job events: it is
   * hidden from `listJobs` unless `includeForegroundLingering` is set and is never delivered. A restarted host uses it
   * to stop the process (or wait for it) before relinking or pruning the worktrees it may write to.
   */
  recordForegroundShell(input: ForegroundShellInput): string {
    const jobRef = mintRef("job");
    const ts = nowIso();
    const worker = input.workerRef == null ? undefined : this.getWorkerSession(input.workerRef);
    const scopeTier = worker?.tierFixed ? undefined :
      this.getTask(input.scopeRef)?.privacyTier ?? this.getChat(input.scopeRef)?.privacyTier;
    const ownTier = input.privacyTier ?? "public";
    const tier = scopeTier !== undefined && tierRank(scopeTier) > tierRank(ownTier) ? scopeTier : ownTier;
    this.#run(
      `INSERT INTO jobs (ref, kind, scope_ref, worker_ref, privacy_tier, status, label, cwd, pid, pgid, proc_start_ticks,
                         delivered, metadata, started_at, completed_at, updated_at)
       VALUES (?, 'shell', ?, ?, ?, 'completed', 'Foreground shell', ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
      jobRef, input.scopeRef, input.workerRef ?? null, tier, input.cwd ?? null, input.pid ?? null, input.pgid,
      input.procStartTicks ?? null,
      encode({ ...input.metadata, foregroundLingering: true, foregroundRunning: true }),
      input.startedAt ?? ts, ts, ts,
    );
    return jobRef;
  }

  /** Removes a foreground shell's writer guard once its process group is gone; other jobs are never deleted. */
  deleteForegroundShell(jobRef: string): void {
    this.#run(
      "DELETE FROM jobs WHERE ref = ? AND COALESCE(json_extract(metadata, '$.foregroundLingering'), 0) = 1",
      jobRef,
    );
  }

  /** Inserts a job (minting `job:<uuid>` when `jobRef` is omitted), registers its ref and emits `job.started`. */
  createJob(input: CreateJobInput): JobRecord {
    return this.#transaction(() => {
      const ts = nowIso();
      const jobRef = input.jobRef ?? mintRef("job");
      const parsed = parseRef(jobRef);
      if (!parsed || parsed.kind !== "job") throw new TypeError(`invalid job ref: ${jobRef}`);
      if (!isPrivacyTier(input.privacyTier)) throw new TypeError(`invalid privacy tier: ${String(input.privacyTier)}`);
      const worker = input.workerRef == null ? undefined : this.getWorkerSession(input.workerRef);
      const scopeTier = worker?.tierFixed ? undefined :
        this.getTask(input.scopeRef)?.privacyTier ?? this.getChat(input.scopeRef)?.privacyTier;
      const privacyTier = scopeTier !== undefined && tierRank(scopeTier) > tierRank(input.privacyTier)
        ? scopeTier
        : input.privacyTier;
      const startedAt = input.startedAt ?? ts;
      this.#run(
        `INSERT INTO jobs (ref, kind, scope_ref, origin_conversation_id, origin_tool_call_id, worker_ref, privacy_tier, status,
           label, command, cwd, pid, pgid, proc_start_ticks, output_path, exit_code, signal, duration_ms, summary,
           bounded_output, artifact_ref, delivered, metadata, started_at, completed_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, NULL, 0, ?, ?, NULL, ?)`,
        parsed.ref,
        input.kind,
        input.scopeRef,
        input.originConversationId ?? null,
        input.originToolCallId ?? null,
        input.workerRef ?? null,
        privacyTier,
        input.label,
        input.command ?? null,
        input.cwd ?? null,
        input.pid ?? null,
        input.pgid ?? null,
        input.procStartTicks ?? null,
        input.outputPath ?? null,
        input.metadata == null ? null : encode(input.metadata),
        startedAt,
        ts,
      );
      this.#insertRef(
        {
          ref: parsed.ref,
          scope: input.scopeRef,
          privacyTier,
          metadata: {
            kind: input.kind,
            label: input.label,
            status: "running",
            workerRef: input.workerRef ?? null,
            command: input.command ?? null,
          },
        },
        ts,
      );
      this.#insertEvent(
        {
          type: "job.started",
          ref: parsed.ref,
          data: {
            kind: input.kind,
            label: input.label,
            scopeRef: input.scopeRef,
            workerRef: input.workerRef ?? null,
            originConversationId: input.originConversationId ?? null,
            originToolCallId: input.originToolCallId ?? null,
          },
        },
        ts,
      );
      const created = this.getJob(parsed.ref);
      if (!created) throw new Error(`failed to create job ${parsed.ref}`);
      return created;
    });
  }

  getJob(jobRef: string): JobRecord | undefined {
    const row = this.#get("SELECT * FROM jobs WHERE ref = ?", jobRef);
    return row ? toJob(row) : undefined;
  }

  getJobByOriginToolCall(originConversationId: number, originToolCallId: string): JobRecord | undefined {
    const row = this.#get(
      "SELECT * FROM jobs WHERE origin_conversation_id = ? AND origin_tool_call_id = ?",
      originConversationId,
      originToolCallId,
    );
    return row ? toJob(row) : undefined;
  }

  listJobs(filter: ListJobsFilter = {}): JobRecord[] {
    const where: string[] = [];
    const params: SQLInputValue[] = [];
    if (filter.scopeRef !== undefined) {
      where.push("scope_ref = ?");
      params.push(filter.scopeRef);
    }
    if (filter.status !== undefined) {
      const statuses: readonly JobStatus[] = typeof filter.status === "string" ? [filter.status] : filter.status;
      if (statuses.length === 0) {
        where.push("0");
      } else {
        where.push(`status IN (${statuses.map(() => "?").join(", ")})`);
        params.push(...statuses);
      }
    }
    if (filter.kind !== undefined) {
      where.push("kind = ?");
      params.push(filter.kind);
    }
    if (filter.undeliveredOnly) where.push("delivered = 0");
    if (!filter.includeForegroundLingering) {
      where.push("COALESCE(json_extract(metadata, '$.foregroundLingering'), 0) = 0");
    }
    const clause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    return this.#all(`SELECT * FROM jobs ${clause} ORDER BY started_at, rowid`, ...params).map(toJob);
  }

  /**
   * Applies `patch` to a job and mirrors it into the job ref's metadata. A transition into a terminal status
   * (`completed | failed | cancelled | interrupted`) emits `job.<status>` and stamps `completed_at` unless the patch sets it.
   */
  updateJob(jobRef: string, patch: UpdateJobInput): JobRecord {
    return this.#transaction(() => {
      const current = this.getJob(jobRef);
      if (!current) throw new Error(`unknown job ${jobRef}`);
      if (patch.artifactRef != null) this.#raiseAttachedArtifactPrivacyTier(patch.artifactRef, current.privacyTier);
      const ts = nowIso();
      const sets: string[] = [];
      const params: SQLInputValue[] = [];
      const set = (column: string, value: SQLInputValue | undefined) => {
        if (value === undefined) return;
        sets.push(`${column} = ?`);
        params.push(value);
      };
      set("status", patch.status);
      set("label", patch.label);
      set("worker_ref", patch.workerRef);
      set("command", patch.command);
      set("cwd", patch.cwd);
      set("pid", patch.pid);
      set("pgid", patch.pgid);
      set("proc_start_ticks", patch.procStartTicks);
      set("output_path", patch.outputPath);
      set("exit_code", patch.exitCode);
      set("signal", patch.signal);
      set("duration_ms", patch.durationMs);
      set("summary", patch.summary);
      set("bounded_output", patch.boundedOutput);
      set("artifact_ref", patch.artifactRef);
      set("delivered", patch.delivered === undefined ? undefined : patch.delivered ? 1 : 0);
      set("metadata", patch.metadata === undefined ? undefined : patch.metadata === null ? null : encode(patch.metadata));
      const becameTerminal =
        patch.status !== undefined && patch.status !== current.status && TERMINAL_JOB_STATUSES.includes(patch.status);
      let completedAt = patch.completedAt;
      if (completedAt === undefined && becameTerminal && current.completedAt === null) completedAt = ts;
      set("completed_at", completedAt);
      if (sets.length === 0) return current;
      sets.push("updated_at = ?");
      params.push(ts);
      this.#run(`UPDATE jobs SET ${sets.join(", ")} WHERE ref = ?`, ...params, jobRef);
      const updated = this.getJob(jobRef);
      if (!updated) throw new Error(`job ${jobRef} vanished`);
      this.#run(
        "UPDATE refs SET metadata = ? WHERE ref = ?",
        encode({
          kind: updated.kind,
          label: updated.label,
          status: updated.status,
          workerRef: updated.workerRef,
          command: updated.command,
          exitCode: updated.exitCode,
          signal: updated.signal,
          durationMs: updated.durationMs,
          summary: updated.summary,
          boundedOutput: updated.boundedOutput,
          artifactRef: updated.artifactRef,
          completedAt: updated.completedAt,
        }),
        jobRef,
      );
      if (becameTerminal) {
        this.#insertEvent(
          {
            type: `job.${updated.status}`,
            ref: jobRef,
            data: {
              kind: updated.kind,
              label: updated.label,
              scopeRef: updated.scopeRef,
              workerRef: updated.workerRef,
              exitCode: updated.exitCode,
              signal: updated.signal,
              durationMs: updated.durationMs,
              summary: updated.summary,
              artifactRef: updated.artifactRef,
            },
          },
          ts,
        );
      }
      return updated;
    });
  }

  /** Marks a job's result as delivered to its origin; true only for the call that flipped it. */
  markJobDelivered(jobRef: string): boolean {
    return this.#transaction(() => {
      const res = this.#run("UPDATE jobs SET delivered = 1, updated_at = ? WHERE ref = ? AND delivered = 0", nowIso(), jobRef);
      return res.changes === 1;
    });
  }

  // -- misc -----------------------------------------------------------------------------------------------------

  getPragmas(): LedgerPragmas {
    const journal = this.#db.prepare("PRAGMA journal_mode").get();
    const synchronous = this.#db.prepare("PRAGMA synchronous").get();
    const foreignKeys = this.#db.prepare("PRAGMA foreign_keys").get();
    const busyTimeout = this.#db.prepare("PRAGMA busy_timeout").get();
    return {
      journalMode: String(journal?.["journal_mode"] ?? ""),
      synchronous: Number(synchronous?.["synchronous"] ?? -1),
      foreignKeys: Number(foreignKeys?.["foreign_keys"] ?? 0) === 1,
      busyTimeout: Number(busyTimeout?.["timeout"] ?? busyTimeout?.["busy_timeout"] ?? -1),
    };
  }

  close(): void {
    this.#statements.clear();
    if (this.#db.isOpen) this.#db.close();
  }
}

function asObject(data: unknown): Record<string, unknown> {
  if (data === undefined || data === null) return {};
  if (typeof data === "object" && !Array.isArray(data)) return data as Record<string, unknown>;
  return { data };
}
