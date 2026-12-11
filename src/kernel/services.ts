import type { ChildProcess } from "node:child_process";
import type { PrivacyTier } from "./refs.ts";
import type {
  BudgetCapHit,
  BudgetCapKind,
  BudgetPausedScopeRecord,
  BudgetSettingsRecord,
  BudgetSpendFilter,
  ErrorRecord,
  ErrorSource,
  ProviderRateLimits,
  SettleBudgetUsageInput,
  SpendSummary,
} from "./ledger.ts";

/** Matches both 40-char SHA-1 and 64-char SHA-256 Git object hashes. */
export const GIT_HASH_PATTERN = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;

/** Returns true when `value` is a valid 40-hex SHA-1 or 64-hex SHA-256 Git commit hash. */
export function isValidGitHash(value: string): boolean {
  return GIT_HASH_PATTERN.test(value.trim());
}

export type GitObjectFormat = "sha1" | "sha256";

export interface GitIdentity {
  readonly name: string;
  readonly email: string;
}

export const DEFAULT_GIT_IDENTITY: GitIdentity = {
  name: "Neul",
  email: "neul@localhost",
};

export const WORKER_ROLES = ["principal", "lead", "planner", "impl", "reviewer", "researcher", "critic"] as const;
export type WorkerRole = (typeof WORKER_ROLES)[number];

export function isWorkerRole(value: unknown): value is WorkerRole {
  return typeof value === "string" && (WORKER_ROLES as readonly string[]).includes(value);
}

/** Roles a `lead` (or, for `researcher` only, a `principal`) may delegate to. */
export type DelegateRole = Exclude<WorkerRole, "principal" | "lead">;
export const DELEGATE_ROLES: readonly DelegateRole[] = ["planner", "impl", "reviewer", "researcher", "critic"];

export const REASONING_EFFORTS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

export function isReasoningEffort(value: unknown): value is ReasoningEffort {
  return typeof value === "string" && (REASONING_EFFORTS as readonly string[]).includes(value);
}

export const DEFAULT_ROLE_REASONING_EFFORT: Readonly<Record<WorkerRole, ReasoningEffort>> = Object.freeze({
  principal: "medium",
  lead: "medium",
  planner: "high",
  impl: "medium",
  reviewer: "high",
  researcher: "medium",
  critic: "high",
});

export interface RoleModelRef {
  readonly provider: string;
  readonly modelId: string;
}

export interface RoleSettingsRecord {
  readonly model: RoleModelRef | null;
  readonly reasoningEffort: ReasoningEffort;
}

/** Per-task, pre-start role settings layered over the owner's role defaults. */
export type RoleOverridesMap = Partial<Record<WorkerRole, Partial<RoleSettingsRecord>>>;

/** Where a model's price comes from; `unknown` prices are `null`, never `0`. */
export type PricingSource = "catalog" | "owner" | "unknown";

export interface ModelPricing {
  readonly inputPerMtok: number | null;
  readonly outputPerMtok: number | null;
  readonly cacheReadPerMtok: number | null;
  readonly cacheWritePerMtok: number | null;
  readonly source: PricingSource;
}

export interface ModelCatalogEntry {
  readonly provider: string;
  readonly modelId: string;
  readonly displayName: string;
  /** Owner's model-level tier; `null` falls back to the provider's classification. */
  readonly tierOverride: PrivacyTier | null;
  readonly reasoningSupported: boolean;
  readonly contextWindow: number;
  readonly maxTokens: number;
  readonly priceInputPerMtok: number | null;
  readonly priceOutputPerMtok: number | null;
  readonly priceCacheReadPerMtok: number | null;
  readonly priceCacheWritePerMtok: number | null;
  readonly pricingSource: PricingSource;
  readonly updatedAt: string;
}

export type CheckOutcomeKind = "passed" | "failed" | "unchecked" | "invalidated";

export interface RoleOutcomeInput {
  readonly role: WorkerRole;
  readonly provider: string;
  readonly modelId: string;
  readonly scopeRef: string;
  readonly taskRef?: string | null;
  readonly workerRef?: string | null;
  readonly privacyTier: PrivacyTier;
  readonly firstPassAccepted?: boolean | null;
  readonly checkOutcome?: CheckOutcomeKind | null;
  /** `null` when the model's price is unknown; its tokens then count in `unpricedTokens`. */
  readonly costUsd: number | null;
  readonly unpricedTokens?: number;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  /** Idempotency key: one row per sample. */
  readonly sampleKey: string;
}

export interface RoleOutcomeRecord {
  readonly id: number;
  readonly role: WorkerRole;
  readonly provider: string;
  readonly modelId: string;
  readonly scopeRef: string;
  readonly taskRef: string | null;
  readonly workerRef: string | null;
  readonly privacyTier: PrivacyTier;
  readonly firstPassAccepted: boolean | null;
  readonly checkOutcome: CheckOutcomeKind | null;
  readonly costUsd: number | null;
  readonly unpricedTokens: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly sampleKey: string;
  readonly createdAt: string;
}

export interface RoleOutcomeSummary {
  readonly role: WorkerRole;
  readonly provider: string;
  readonly modelId: string;
  readonly sampleCount: number;
  readonly firstPassSamples: number;
  readonly firstPassAcceptedCount: number;
  readonly firstPassAcceptanceRate: number | null;
  readonly pricedSampleCount: number;
  readonly unpricedSampleCount: number;
  readonly totalCostUsd: number | null;
  readonly avgCostUsd: number | null;
  readonly totalUnpricedTokens: number;
  readonly checkPassedCount: number;
  readonly checkFailedCount: number;
  readonly checkUncheckedCount: number;
  readonly lastRecordedAt: string;
}

export interface RoleOutcomeFilter {
  readonly role?: WorkerRole;
  readonly provider?: string;
  readonly modelId?: string;
  readonly scopeRef?: string;
  readonly taskRef?: string;
}

export type ReadinessStatus = "ok" | "warning" | "blocked" | "unknown";

export interface ReadinessRow {
  readonly status: ReadinessStatus;
  readonly blocksWork: boolean;
  readonly summary: string;
  /** Settings section the owner opens to resolve this row. */
  readonly settingsSection: string;
  readonly code?: string;
}

export interface CriticThresholds {
  readonly consecutiveToolFailures: number;
  readonly repeatedFileEditsWithoutCheck: number;
  readonly maxTurnsPerAssignment: number;
}

export const DEFAULT_CRITIC_THRESHOLDS: CriticThresholds = Object.freeze({
  consecutiveToolFailures: 3,
  repeatedFileEditsWithoutCheck: 4,
  maxTurnsPerAssignment: 12,
});

export const DEFAULT_MAX_CONCURRENT_IMPL = 4;

export type WorkerStatus = "running" | "answered" | "failed" | "cancelled";
export type IntegrationStatus = "waiting" | "integrated" | "not_integrated";

export type JobKind = "shell" | "researcher" | "check";
export type JobStatus = "running" | "completed" | "failed" | "cancelled" | "interrupted";

export interface JobRecord {
  readonly jobRef: string;
  readonly kind: JobKind;
  readonly scopeRef: string;
  readonly originConversationId: number | null;
  readonly originToolCallId: string | null;
  readonly workerRef: string | null;
  readonly privacyTier: PrivacyTier;
  readonly status: JobStatus;
  readonly label: string;
  readonly command: string | null;
  readonly cwd: string | null;
  readonly pid: number | null;
  readonly pgid: number | null;
  readonly procStartTicks: string | null;
  readonly outputPath: string | null;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly durationMs: number | null;
  readonly summary: string | null;
  readonly boundedOutput: string | null;
  readonly artifactRef: string | null;
  readonly delivered: boolean;
  readonly metadata: Record<string, unknown> | null;
  readonly startedAt: string;
  readonly completedAt: string | null;
  readonly updatedAt: string;
}

export interface SkillSummary {
  readonly name: string;
  readonly description: string;
  readonly source: "repo" | "xdg";
  readonly path: string;
}

export interface LoadedSkill extends SkillSummary {
  readonly content: string;
}

export interface SkillsServiceV1 {
  listSkills(): readonly SkillSummary[];
  loadSkill(name: string): LoadedSkill | null;
}

export interface DelegateUnitInput {
  readonly role: DelegateRole;
  readonly instruction: string;
  readonly files?: readonly string[];
  readonly label?: string;
  readonly model?: RoleModelRef;
  readonly reasoningEffort?: ReasoningEffort;
}

export interface DelegateInput {
  readonly callerConversationId: number;
  readonly callerToolCallId: string;
  readonly callerScope: string;
  readonly callerRole: WorkerRole;
  readonly background?: boolean;
  readonly units: readonly DelegateUnitInput[];
}

export interface DelegateUnitResult {
  readonly workerRef: string;
  readonly role: DelegateRole;
  readonly status: WorkerStatus;
  readonly summary: string;
  readonly artifactRef: string | null;
  readonly model: RoleModelRef | null;
  readonly requestedEffort: ReasoningEffort | null;
  readonly effectiveEffort: ReasoningEffort | null;
  readonly error?: string;
  readonly integrationStatus?: IntegrationStatus | null;
  readonly conflictingFiles?: readonly string[];
  readonly commit?: string | null;
}

export type DelegateResult =
  | {
      readonly kind: "backgrounded";
      readonly jobRef: string;
      readonly workerRef: string;
      readonly role: DelegateRole;
      readonly privacyTier: PrivacyTier;
      readonly message: string;
    }
  | { readonly kind: "completed"; readonly results: readonly DelegateUnitResult[] };

export interface IntegrateImplInput {
  readonly callerConversationId: number;
  readonly callerScope: string;
  readonly callerRole: WorkerRole;
  readonly workerRef: string;
}

export interface IntegrateImplResult {
  readonly ok: boolean;
  readonly workerRef: string;
  readonly integrated: boolean;
  readonly mergedCommit: string | null;
  readonly conflictingFiles: readonly string[];
  readonly summary: string;
  readonly error?: string;
}

export interface DelegationServiceV1 {
  delegate(input: DelegateInput): Promise<DelegateResult>;
  /** (Re-)integrates an answered `impl` worker's commit into the caller's task worktree. */
  integrateImpl(input: IntegrateImplInput): Promise<IntegrateImplResult>;
}

export interface AdoptShellProcessInput {
  readonly scopeRef: string;
  readonly privacyTier: PrivacyTier;
  readonly originConversationId: number;
  readonly originToolCallId: string;
  readonly command: string;
  readonly cwd: string;
  readonly child: ChildProcess;
  readonly pid: number;
  readonly pgid: number;
  readonly procStartTicks: string | null;
  readonly startedAtMs: number;
  readonly initialOutput: Buffer;
  readonly timeoutMs?: number;
  /** The writer guard `trackForegroundShell` recorded for this process; the adopted job replaces it. */
  readonly foregroundRef?: string;
}

export interface TrackForegroundShellInput {
  readonly scopeRef: string;
  readonly privacyTier: PrivacyTier;
  readonly originConversationId: number;
  readonly originToolCallId: string;
  readonly cwd: string;
  readonly pid: number;
  readonly pgid: number;
  readonly procStartTicks: string | null;
  readonly startedAtMs: number;
  /** Lets go of the process without stopping it when the host closes as a crash would (`preserveShellProcesses`). */
  readonly detach: () => void;
}

export interface ShellJobManagerAdapter {
  /** Durably records a foreground shell process as a writer of its scope; returns the guard's ref. */
  trackForegroundShell?(input: TrackForegroundShellInput): string;
  /** After the foreground shell exited or was stopped: keep guarding its lingering process group, or clear the guard. */
  settleForegroundShell?(foregroundRef: string): void;
  adoptRunningProcess(input: AdoptShellProcessInput): Promise<{
    readonly jobRef: string;
    readonly boundedPreview: string;
  }>;
  getExistingJobForCall(originConversationId: number, originToolCallId: string): JobRecord | undefined;
}

export type ProjectSourceType = "empty" | "git_url" | "server_path";
export type DeliveryMode = "local_merge" | "push" | "pr";
export type ProjectStatus = "ready" | "error";

export interface ProjectReadiness {
  readonly objectFormat: GitObjectFormat;
  readonly defaultBranch: string;
  readonly headCommit: string | null;
  readonly hasSubmodules: boolean;
  readonly hasLfsPointers: boolean;
  readonly warnings: readonly string[];
  readonly fileCount?: number;
  readonly snapshotExcludedCount?: number;
}

/** Owner-granted remote actions for a project; every remote action is denied by default. */
export interface ProjectGrants {
  readonly remotePush: boolean;
  readonly openPr: boolean;
  /** Remote the grants apply to; `null` means the project's configured/default remote. */
  readonly remoteName?: string | null;
  /** Remote branches Neul may push to; `null` means no branch restriction beyond task branches. */
  readonly allowedBranches?: readonly string[] | null;
}

export const DEFAULT_PROJECT_GRANTS: ProjectGrants = Object.freeze({
  remotePush: false,
  openPr: false,
  remoteName: null,
  allowedBranches: null,
});

export interface ProjectForgeConfig {
  readonly kind: "github" | "mock";
  readonly apiBaseUrl?: string;
  readonly owner?: string;
  readonly repo?: string;
  readonly remoteName?: string;
  readonly tokenSecretName?: string | null;
}

export type TaskCheckStatus = "running" | "passed" | "failed" | "invalidated";

export interface TaskCheckRecord {
  readonly checkId: string;
  readonly taskRef: string;
  readonly projectRef: string;
  readonly jobRef: string | null;
  readonly command: string;
  readonly candidateCommit: string;
  readonly baseCommit: string;
  readonly status: TaskCheckStatus;
  readonly exitCode: number | null;
  readonly durationMs: number | null;
  readonly artifactRef: string | null;
  readonly summary: string | null;
  readonly invalidatedReason: string | null;
  readonly createdAt: string;
  readonly completedAt: string | null;
}

export type TaskDeliveryResult =
  | {
      readonly kind: "local_merge";
      readonly targetBranch: string;
      readonly baseCommit: string;
      readonly candidateCommit: string;
      readonly mergedCommit: string;
      readonly deliveredAt: string;
    }
  | {
      readonly kind: "push";
      readonly remoteName: string;
      readonly remoteBranch: string;
      readonly candidateCommit: string;
      readonly pushedCommit: string;
      readonly deliveredAt: string;
    }
  | {
      readonly kind: "pr";
      readonly remoteName: string;
      readonly headBranch: string;
      readonly baseBranch: string;
      readonly candidateCommit: string;
      readonly prNumber: number;
      readonly prUrl: string;
      readonly deliveredAt: string;
    }
  | {
      readonly kind: "none";
      readonly candidateCommit: string;
      readonly deliveredAt: string;
      readonly reason?: string;
    }
  | {
      readonly kind: "failed";
      readonly mode: DeliveryMode;
      readonly error: string;
      readonly attemptedAt: string;
      readonly candidateCommit?: string;
    }
  | {
      readonly kind: "uncertain";
      readonly mode: DeliveryMode;
      readonly error: string;
      readonly attemptedAt: string;
      readonly candidateCommit?: string;
    };

export interface ProjectRecord {
  readonly projectRef: string;
  readonly slug: string;
  readonly name: string;
  readonly sourceType: ProjectSourceType;
  readonly sourceUri: string | null;
  readonly credentialSecretName: string | null;
  readonly privacyTier: PrivacyTier;
  readonly deliveryMode: DeliveryMode;
  readonly defaultBranch: string;
  readonly objectFormat: GitObjectFormat;
  readonly repoPath: string;
  readonly headCommit: string | null;
  readonly status: ProjectStatus;
  readonly readiness: ProjectReadiness;
  readonly lastSyncedAt: string | null;
  readonly lastError: string | null;
  readonly checkCommand: string | null;
  readonly isSelfRepo: boolean;
  readonly autoDelivery: boolean;
  readonly grants: ProjectGrants;
  readonly forge: ProjectForgeConfig | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** What the owner can do next with a project (or a task draft at its effective tier); see docs/owner/projects.md. */
export interface ProjectReadinessSummary {
  readonly projectRef: string;
  readonly effectiveTier: PrivacyTier;
  /** What raised the tier above the project's minimum (`chat`, `content` or `ref`), when anything did. */
  readonly tierRaisedBy?: string | null;
  readonly canStartWork: boolean;
  readonly headline: string;
  readonly source: ReadinessRow;
  readonly model: ReadinessRow & {
    readonly eligibleCount: number;
    readonly modelRef?: RoleModelRef | null;
    readonly alternatives?: readonly (RoleModelRef & { readonly name: string; readonly privacyTier: PrivacyTier })[];
  };
  readonly checks: ReadinessRow & { readonly checkCommand: string | null };
  readonly delivery: ReadinessRow & {
    readonly mode: DeliveryMode;
    readonly destination: string;
    readonly hasGrant: boolean;
    /** Opening the summary never contacts a remote, so remote access is always unverified here. */
    readonly remoteVerified: false;
  };
}

export interface RegisterProjectInput {
  readonly slug?: string;
  readonly name: string;
  readonly sourceType: ProjectSourceType;
  readonly sourceUri?: string | null;
  readonly credentialSecretName?: string | null;
  readonly privacyTier?: PrivacyTier;
  readonly deliveryMode?: DeliveryMode;
  readonly defaultBranch?: string;
  readonly checkCommand?: string | null;
  readonly isSelfRepo?: boolean;
  readonly autoDelivery?: boolean;
  readonly grants?: Partial<ProjectGrants>;
  readonly forge?: ProjectForgeConfig | null;
}

/** Owner-editable project settings: `undefined` leaves a field untouched, `null` clears a nullable one. */
export interface UpdateProjectInput {
  readonly projectRef: string;
  readonly name?: string;
  readonly deliveryMode?: DeliveryMode;
  readonly defaultBranch?: string;
  readonly credentialSecretName?: string | null;
  readonly checkCommand?: string | null;
  readonly isSelfRepo?: boolean;
  readonly autoDelivery?: boolean;
  /** Merged over the stored grants. */
  readonly grants?: Partial<ProjectGrants>;
  readonly forge?: ProjectForgeConfig | null;
}

export interface WorktreeAllocation {
  readonly projectRef: string;
  readonly taskRef: string;
  readonly branch: string;
  readonly baseBranch: string;
  readonly baseCommit: string;
  readonly worktreePath: string;
  readonly objectFormat: GitObjectFormat;
}

export interface ImplWorktreeAllocation {
  readonly projectRef: string;
  readonly taskRef: string;
  readonly workerRef: string;
  readonly branch: string;
  readonly baseCommit: string;
  readonly worktreePath: string;
  readonly objectFormat: GitObjectFormat;
}

export interface ImplIntegrationResult {
  readonly workerRef: string;
  readonly integrated: boolean;
  readonly alreadyIntegrated?: boolean;
  readonly implCommit: string | null;
  readonly mergedCommit: string | null;
  readonly conflictingFiles: readonly string[];
  readonly summary: string;
}

export interface TaskDiffFile {
  readonly path: string;
  readonly status: "added" | "modified" | "deleted" | "renamed" | "untracked";
  readonly oldPath?: string;
  readonly additions: number;
  readonly deletions: number;
  readonly binary: boolean;
  readonly patch?: string;
}

export interface TaskDiff {
  readonly fetchRepoPath?: string;
  readonly taskRef: string;
  readonly projectRef: string;
  readonly baseCommit: string;
  readonly headCommit: string | null;
  readonly objectFormat: GitObjectFormat;
  readonly hasUncommittedChanges: boolean;
  readonly files: readonly TaskDiffFile[];
  readonly patch: string;
  readonly truncated: boolean;
}

export interface ProjectsServiceV1 {
  registerProject(input: RegisterProjectInput): Promise<ProjectRecord>;
  listProjects(): Promise<readonly ProjectRecord[]>;
  getProject(projectRef: string): Promise<ProjectRecord | null>;
  syncProject(projectRef: string): Promise<ProjectRecord>;
  fetchBeforeTask(projectRef: string): Promise<ProjectRecord>;
  allocateTaskWorktree(projectRef: string, taskRef: string): Promise<WorktreeAllocation>;
  computeWorktreeDiff(
    allocation: {
      readonly projectRef: string;
      readonly taskRef: string;
      readonly worktreePath: string;
      readonly baseCommit: string;
      readonly branch: string;
      readonly objectFormat?: GitObjectFormat;
    },
    /** `maxPatchBytes` defaults to 256 KiB; pass `Infinity` for the full patch (`.patch` download). */
    options?: { readonly includePatch?: boolean; readonly maxPatchBytes?: number },
  ): Promise<TaskDiff>;
  removeTaskWorktree(
    allocation: {
      readonly projectRef: string;
      readonly worktreePath: string;
      readonly branch: string;
    },
    options?: { readonly force?: boolean; readonly deleteBranch?: boolean },
  ): Promise<{ readonly removed: boolean; readonly reason?: string }>;
  mergeCandidateLocally(allocation: {
    readonly projectRef: string;
    readonly taskRef: string;
    readonly worktreePath: string;
    readonly baseCommit: string;
    readonly branch: string;
    readonly baseBranch: string;
    /** The exact candidate the owner approved; the merge refuses to publish anything else. */
    readonly candidateCommit: string;
  }): Promise<{ readonly mergedCommit: string; readonly diff: TaskDiff }>;
  findProjectForPath(targetPath: string, cwd?: string): Promise<ProjectRecord | null>;
  updateProject(input: UpdateProjectInput): Promise<ProjectRecord>;
  allocateImplWorktree(projectRef: string, taskRef: string, workerRef: string, fromBranch: string): Promise<ImplWorktreeAllocation>;
  commitWorktreeChanges(
    allocation: { readonly projectRef: string; readonly worktreePath: string },
    message: string,
  ): Promise<{ readonly committed: boolean; readonly headCommit: string | null }>;
  integrateImplCommit(input: {
    readonly projectRef: string;
    readonly taskRef: string;
    readonly workerRef: string;
    readonly taskWorktreePath: string;
    readonly taskBranch: string;
    readonly implCommit: string;
  }): Promise<ImplIntegrationResult>;
  syncTaskWorktree(input: {
    readonly projectRef: string;
    readonly taskWorktreePath: string;
    readonly taskBranch: string;
  }): Promise<{ readonly headCommit: string | null }>;
  computeImplChangedFiles(input: {
    readonly projectRef: string;
    readonly worktreePath: string;
    readonly baseCommit: string;
  }): Promise<readonly string[]>;
  prepareCheckWorktree(input: {
    readonly projectRef: string;
    readonly taskRef: string;
    readonly checkId: string;
    readonly candidateCommit: string;
    readonly baseCommit: string;
  }): Promise<
    | { readonly ok: true; readonly checkedCommit: string; readonly worktreePath: string }
    | { readonly ok: false; readonly conflictingFiles: readonly string[]; readonly summary: string }
  >;
  removeCheckWorktree(input: { readonly projectRef: string; readonly worktreePath: string }): Promise<void>;
  pushTaskBranch(input: {
    readonly projectRef: string;
    readonly branch: string;
    readonly candidateCommit: string;
    readonly targetBranch?: string;
  }): Promise<{ readonly remoteName: string; readonly remoteBranch: string; readonly pushedCommit: string }>;
  openTaskPullRequest(input: {
    readonly projectRef: string;
    readonly branch: string;
    readonly candidateCommit: string;
    readonly title: string;
    readonly body: string;
    readonly baseBranch?: string;
  }): Promise<{
    readonly remoteName: string;
    readonly headBranch: string;
    readonly baseBranch: string;
    readonly prNumber: number;
    readonly prUrl: string;
    readonly uncertain?: boolean;
  }>;
  /** Reads a branch head; a private task's branch on a public project is read from its private repository. */
  getBranchHead(projectRef: string, branch: string): Promise<string | null>;
  /** Checks ancestry in the repository that owns the branch or task. */
  isCommitAncestor(projectRef: string, branchOrTaskRef: string, ancestor: string, descendant: string): Promise<boolean>;
  isSelfRepo(projectRef: string): Promise<boolean>;
  /**
   * For a private task on a public project, moves the task's branches, worktrees (keeping every uncommitted change) and
   * objects out of the project repository into the project's separate private repository (`private.git`), then prunes
   * the project repository so sibling public worktrees cannot reach them. Idempotent; a no-op for any other task.
   */
  isolatePrivateTask(projectRef: string, taskRef: string): Promise<void>;
  /**
   * Startup sweep: deletes every temporary `refs/neul/merge/` ref a crashed private merge left in the project
   * repository and prunes the objects only they reached. Returns how many refs were deleted. Only safe while no merge
   * runs, which the project lock guarantees for this process.
   */
  cleanupOrphanPrivateMergeRefs(projectRef: string): Promise<number>;
  hasPendingMergeCleanup(repoPath: string): boolean;
  getTaskRepositoryPath(projectRef: string, taskRef: string): string | null;
}

export type TaskStatus =
  | "queued"
  | "running"
  | "waiting_owner"
  | "paused"
  | "completed"
  | "failed"
  | "cancelled";

export type TaskOriginKind = "board" | "chat";

export interface TaskRecord {
  readonly taskRef: string;
  readonly projectRef: string;
  readonly originKind: TaskOriginKind;
  readonly originChatRef: string | null;
  /** The owner rule that opened the task (e.g. `rule:errors`), if a rule did. */
  readonly originRuleRef?: string | null;
  readonly title: string;
  readonly prompt: string;
  readonly status: TaskStatus;
  readonly privacyTier: PrivacyTier;
  readonly deliveryMode: DeliveryMode;
  readonly branch: string | null;
  readonly baseCommit: string | null;
  readonly headCommit: string | null;
  readonly worktreePath: string | null;
  readonly worktreeDirty: boolean;
  readonly workerSessionRef: string | null;
  readonly conversationId: number | null;
  readonly summary: string | null;
  readonly error: string | null;
  readonly deliveryResult: TaskDeliveryResult | null;
  /** Highest number of `impl` workers observed running concurrently for this task. */
  readonly peakConcurrentImpl: number;
  /** Owner's pre-start role settings for this task (default `{}`); editable only while `queued`. */
  readonly roleOverrides?: RoleOverridesMap;
  /** How many times the owner answered a delivery decision with "request changes" (default `0`). */
  readonly changesRequestedCount?: number;
  /**
   * The task rose to `private` on a public project and its Git state may still sit in the shared project repository
   * (default `false`). Lower-tier access to that project is blocked until isolation completes and clears it.
   */
  readonly gitIsolationPending?: boolean;
  /** The task's Git state was allocated privately or has completed isolation from the shared repository. */
  readonly gitIsolated?: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly completedAt: string | null;
}

export interface TaskActivityRecord {
  readonly activityId: number;
  readonly taskRef: string;
  readonly kind: string;
  readonly message: string;
  readonly data: Record<string, unknown> | null;
  readonly createdAt: string;
}

export type ChatModelMode = "default" | "automatic" | "explicit";

export interface ChatRecord {
  readonly chatRef: string;
  readonly title: string;
  readonly privacyTier: PrivacyTier;
  readonly cwd: string;
  readonly conversationId: number;
  readonly workerSessionRef: string;
  readonly activeTurnRef: string | null;
  readonly archivedAt: string | null;
  /** The chat's explicit model, if set. */
  readonly model?: RoleModelRef | null;
  readonly modelMode?: ChatModelMode;
  /** Why the chat's last turn ran on its model. */
  readonly selectionReason?: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type TurnStatus = "running" | "completed" | "failed" | "cancelled";

export interface TurnRecord {
  readonly turnRef: string;
  readonly chatRef: string;
  readonly scopeRef: string;
  readonly conversationId: number;
  readonly prompt: string;
  readonly status: TurnStatus;
  readonly submissionId: number | null;
  readonly error: string | null;
  readonly startedAt: string;
  readonly completedAt: string | null;
}

export type InstructionMode = "queue" | "steer";
export type InstructionStatus =
  | "queued"
  | "dispatched"
  | "cancelled"
  | "missed"
  | "completed"
  | "failed";

export interface InstructionRecord {
  readonly instructionRef: string;
  readonly scopeRef: string;
  readonly targetTurnRef: string | null;
  readonly mode: InstructionMode;
  readonly content: string;
  readonly status: InstructionStatus;
  readonly clientRequestId: string | null;
  readonly submissionId: number | null;
  readonly reason: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface NotificationRecord {
  readonly notificationRef: string;
  readonly kind: string;
  readonly ref: string;
  readonly scopeRef: string;
  readonly title: string;
  readonly body: string;
  readonly status: "unread" | "read" | "resolved";
  readonly data: Record<string, unknown> | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly resolvedAt: string | null;
}

export interface QuestionOption {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
}

export interface AskOwnerInput {
  readonly scopeRef: string;
  readonly taskRef?: string;
  readonly question: string;
  readonly options?: readonly QuestionOption[];
  readonly allowFreeform?: boolean;
  readonly toolCallId?: string;
  readonly piTaskId?: number;
  readonly conversationId?: number;
}

export interface CreateTaskFromChatInput {
  readonly projectRef: string;
  readonly originChatRef?: string;
  readonly originKind?: TaskOriginKind;
  readonly title: string;
  readonly prompt: string;
  readonly effectiveTier?: PrivacyTier;
  readonly contentTier?: PrivacyTier;
  readonly referencedRefs?: readonly string[];
  readonly confirmTierEscalation?: boolean;
  readonly allowDuplicate?: boolean;
}

export type CreateTaskResult =
  | {
      readonly kind: "created";
      readonly task: TaskRecord;
      readonly duplicateMatches: readonly TaskRecord[];
    }
  | {
      readonly kind: "confirmation_required";
      readonly reason: "tier_escalation";
      readonly chatRef: string;
      readonly currentTier: PrivacyTier;
      readonly targetTier: PrivacyTier;
      readonly projectRef: string;
      readonly draft: {
        readonly projectRef: string;
        readonly title: string;
        readonly prompt: string;
      };
      readonly duplicateMatches: readonly TaskRecord[];
    };

export interface BoardServiceV1 {
  createTaskFromChat(input: CreateTaskFromChatInput): Promise<CreateTaskResult>;
  instructTask(input: {
    readonly taskRef: string;
    readonly mode: InstructionMode;
    readonly message: string;
    readonly targetTurnRef?: string;
    readonly originChatRef?: string;
  }): Promise<{
    readonly ok: boolean;
    readonly task: TaskRecord | null;
    readonly instruction: InstructionRecord | null;
    readonly error?: string;
  }>;
  openQuestion(input: AskOwnerInput): Promise<{
    readonly decisionRef: string;
    readonly notificationRef: string;
    readonly status: "open";
  }>;
  getQuestionResolution(decisionRef: string): Promise<{
    readonly status: string;
    readonly resolution: Record<string, unknown> | null;
  } | null>;
  listTasks(filter?: {
    readonly projectRef?: string;
    readonly status?: TaskStatus;
    readonly originChatRef?: string;
  }): Promise<readonly TaskRecord[]>;
  getTask(taskRef: string): Promise<TaskRecord | null>;
}

// -- budgets@1 -------------------------------------------------------------------------------------------------

/** Who a model call is charged to: each call is one row, so a child worker's cost reaches its task once. */
export interface BudgetCallContext {
  readonly scopeRef: string;
  readonly taskRef: string | null;
  readonly chatRef: string | null;
  readonly workerRef: string | null;
  readonly role: string;
}

/** A provider limit standing in the way of a call right now. */
export interface ProviderAvailability {
  readonly allowed: boolean;
  readonly code?: "rate_limited";
  readonly reason?: string;
  readonly retryAfterMs?: number;
}

/** A reached cap, with when it resets on its own (`null` for a task cap, which never resets). */
export type BudgetCapTrigger = BudgetCapHit & BudgetCallContext & {
  readonly provider: string;
  readonly modelId: string;
  readonly resetAt: string | null;
};

export interface BudgetPeriodStatus {
  readonly periodKey: string;
  /** Configured cap plus one-time raises; `null` when no cap is set. */
  readonly capUsd: number | null;
  readonly resetAt: string;
  readonly spend: SpendSummary;
}

export interface ProviderCooldown {
  readonly provider: string;
  readonly until: string;
}

export interface BudgetStatus {
  readonly settings: BudgetSettingsRecord;
  readonly daily: BudgetPeriodStatus;
  readonly monthly: BudgetPeriodStatus;
  readonly cooldowns: readonly ProviderCooldown[];
  readonly pausedScopes: readonly BudgetPausedScopeRecord[];
}

/**
 * Releases a provider slot taken for one call: `totalTokens` replaces the estimate counted against the provider's
 * per-minute limits, and `null` means the call was never sent (it then counts against neither limit).
 */
export type ProviderSlotRelease = (totalTokens: number | null) => void;

export interface BudgetsServiceV1 {
  getStatus(): BudgetStatus;
  updateSettings(patch: {
    readonly dailyCapUsd?: number | null;
    readonly monthlyCapUsd?: number | null;
    readonly providerLimits?: Readonly<Record<string, ProviderRateLimits>>;
  }): BudgetSettingsRecord;
  getSpend(filter: BudgetSpendFilter): SpendSummary;
  /** UTC period keys for now. */
  periodKeys(): { readonly dayKey: string; readonly monthKey: string };
  /** When a daily or monthly period started now resets; `null` for a task cap. */
  resetAt(capKind: BudgetCapKind): string | null;

  /** Non-blocking: whether a provider is cooling down after a 429 or at a per-minute limit (Automatic routing skips it). */
  checkProvider(provider: string): ProviderAvailability;
  /**
   * Waits out a cooldown, a per-minute limit and a concurrency limit, then holds one slot for a call, counting its
   * estimated tokens against the tokens-per-minute limit until it finishes.
   */
  acquireProvider(provider: string, estimatedTokens: number, signal?: AbortSignal): Promise<ProviderSlotRelease>;
  /** Records a provider rate-limit reply (429); returns the cooldown in milliseconds, or `undefined` if not one. */
  recordRateLimit(provider: string, errorMessage: string): number | undefined;

  /** Reserves a call's upper-bound cost (`null` when unpriced) against every cap, or reports the cap it would exceed. */
  reserveCall(input: BudgetCallContext & {
    readonly callKey: string;
    readonly provider: string;
    readonly modelId: string;
    readonly reservedUsd: number | null;
  }): { readonly ok: true } | { readonly ok: false; readonly trigger: BudgetCapTrigger };
  settleCall(callKey: string, usage: SettleBudgetUsageInput): void;
  releaseCall(callKey: string): void;
  releaseOrphanedReservations(): number;
}

// -- errors@1 --------------------------------------------------------------------------------------------------

export interface RecordErrorInput {
  readonly source: ErrorSource;
  readonly message: string;
  readonly stack?: string | null;
  /** An explicit group; otherwise it is derived from the stack (or the warning code). */
  readonly kind?: string;
  /** A Node warning code such as `NEUL_HOST`, for server warnings. */
  readonly code?: string;
}

export interface ErrorsServiceV1 {
  /** Redacts, groups and stores an error; identical ones close together become one record with more occurrences. */
  record(input: RecordErrorInput): { readonly record: ErrorRecord; readonly created: boolean };
  list(filter?: { readonly kind?: string; readonly since?: string; readonly limit?: number }): readonly ErrorRecord[];
}
