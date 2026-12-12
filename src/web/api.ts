import { signalUnknownPasskey, type PasskeyCredential } from './webauthn.ts';

export type PrivacyTier = 'public' | 'private';
export type AppPagePath = '/' | '/chats' | '/board' | '/inbox' | '/settings';
export type RefKind = 'project' | 'chat' | 'task' | 'worker' | 'job' | 'artifact' | 'decision';
export type CanonicalRef = `${RefKind}:${string}`;
export type DecisionStatus = 'open' | 'resolved' | 'cancelled';
export type CommandStatus = 'recorded' | 'dispatched' | 'completed' | 'uncertain' | 'failed';
export type GitObjectFormat = 'sha1' | 'sha256';
export type ProjectSourceType = 'empty' | 'git_url' | 'server_path';
export type DeliveryMode = 'local_merge' | 'push' | 'pr';
export type ProjectStatus = 'ready' | 'error';
export type TaskStatus = 'queued' | 'running' | 'waiting_owner' | 'paused' | 'completed' | 'failed' | 'cancelled';
export type TaskOriginKind = 'board' | 'chat';
export type TaskCheckStatus = 'running' | 'passed' | 'failed' | 'invalidated';
export type TurnStatus = 'running' | 'completed' | 'failed' | 'cancelled';
export type InstructionMode = 'queue' | 'steer';
export type InstructionStatus = 'queued' | 'dispatched' | 'cancelled' | 'missed' | 'completed' | 'failed';
export type WorkerRole = 'principal' | 'lead' | 'planner' | 'impl' | 'reviewer' | 'researcher' | 'critic';
export type ReasoningEffort = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export type WorkerStatus = 'running' | 'answered' | 'failed' | 'cancelled';
export type IntegrationStatus = 'waiting' | 'integrated' | 'not_integrated';
export type JobKind = 'shell' | 'researcher' | 'check';
export type JobStatus = 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted';

export interface ModelRef {
  readonly provider: string;
  readonly modelId: string;
}

export type RoleModelRef = ModelRef;

export interface RoleSettingsRecord {
  readonly model: RoleModelRef | null;
  readonly reasoningEffort: ReasoningEffort;
}

export interface CriticThresholds {
  readonly consecutiveToolFailures: number;
  readonly repeatedFileEditsWithoutCheck: number;
  readonly maxTurnsPerAssignment: number;
}

export type RoleDefaultsPatch = Partial<Record<WorkerRole, Partial<RoleSettingsRecord>>>;

export interface PasskeyRecord {
  readonly id: string;
  readonly label: string;
  readonly deviceType: 'singleDevice' | 'multiDevice';
  readonly backedUp: boolean;
  readonly rpId: string;
  readonly createdAt: string;
  readonly lastUsedAt: string | null;
  readonly current: boolean;
  readonly activeSessionCount: number;
}

export interface SecretMeta {
  readonly name: string;
  readonly description: string;
  readonly scope: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ProviderModelSummary {
  readonly id: string;
  readonly name: string;
  readonly api: string;
  readonly reasoning: boolean;
  readonly contextWindow: number;
  readonly maxTokens: number;
}

export interface ProviderSettingsView {
  readonly id: string;
  readonly name: string;
  readonly hasApiKey: boolean;
  readonly secretName: string | null;
  readonly privacyTier: PrivacyTier | null;
  readonly enabled: boolean;
  readonly eligibleFor: readonly PrivacyTier[];
  readonly models: readonly ProviderModelSummary[];
}

export interface EligibleModelOption {
  readonly provider: string;
  readonly modelId: string;
  readonly name: string;
  readonly privacyTier: PrivacyTier;
}

export interface ChatModelCompatibility {
  readonly eligible: boolean;
  readonly model: ModelRef | null;
  readonly code?: string;
  readonly message?: string;
  readonly alternatives: readonly EligibleModelOption[];
  readonly suggestNewChat: boolean;
}

/** A committed chat tier raise; `modelCompatibility` is `null` (with an error) when the model check itself failed. */
export interface RaiseChatTierResponse {
  readonly chat: ChatRecord;
  readonly modelCompatibility: ChatModelCompatibility | null;
  readonly modelCompatibilityError?: string;
}

export interface RoleDefaultsView {
  readonly roles: Record<WorkerRole, RoleSettingsRecord>;
  readonly workerRoles: readonly WorkerRole[];
  readonly reasoningEfforts: readonly ReasoningEffort[];
  readonly availableModels: {
    readonly public: readonly EligibleModelOption[];
    readonly private: readonly EligibleModelOption[];
  };
  readonly catalog: readonly ProviderSettingsView[];
}

export interface GitIdentity {
  readonly name: string;
  readonly email: string;
}

/** The revision Neul runs from, accepted changes not applied yet, and where a rollback returns to. */
export interface SystemStatus {
  readonly checkout: { readonly root: string; readonly revision: string; readonly branch: string | null; readonly dirty: boolean } | null;
  readonly runningRevision: string | null;
  readonly restartNeeded: boolean;
  readonly selfProjectRef: string | null;
  readonly pending: {
    readonly targetRevision: string;
    readonly commits: readonly { readonly revision: string; readonly subject: string }[];
    readonly changedFiles: readonly string[];
    readonly restartRequired: boolean;
    readonly blocked: string | null;
  } | null;
  readonly planError: string | null;
  readonly lastGoodRevision: string | null;
  readonly unavailable: string | null;
}

export interface RuleActivityView {
  readonly id: number;
  readonly action: 'would_open_task' | 'opened_task' | 'commented' | 'would_run' | 'ran' | 'skipped';
  readonly summary: string;
  readonly taskRef: string | null;
  readonly count: number;
  readonly updatedAt: string;
}

/** A built-in owner rule; while disabled it only records what it would have done. */
export interface OwnerRuleView {
  readonly ruleRef: string;
  readonly kind: string;
  readonly title: string;
  readonly description: string;
  readonly enabled: boolean;
  readonly enabledAt: string | null;
  readonly lastRunAt: string | null;
  readonly settings: Readonly<Record<string, unknown>>;
  readonly activity: readonly RuleActivityView[];
}

export interface SettingsView {
  readonly defaultPrivacyTier: PrivacyTier;
  readonly defaultModel: ModelRef | null;
  readonly gitIdentity: GitIdentity;
  readonly roles?: Partial<Record<WorkerRole, RoleSettingsRecord>>;
  readonly maxConcurrentImplPerTask?: number;
  readonly criticThresholds?: CriticThresholds;
  readonly providers: readonly ProviderSettingsView[];
  readonly eligibleModels: {
    readonly public: readonly EligibleModelOption[];
    readonly private: readonly EligibleModelOption[];
  };
  readonly secrets: readonly SecretMeta[];
}

export interface ProviderSettingsRecord {
  readonly providerId: string;
  readonly privacyTier: PrivacyTier | null;
  readonly enabled: boolean;
  readonly secretName: string | null;
  readonly updatedAt: string;
}

export interface OwnerSettings {
  readonly version: 1;
  readonly defaultPrivacyTier: PrivacyTier;
  readonly defaultModel: ModelRef | null;
  readonly gitIdentity: GitIdentity;
  readonly providers: Record<string, ProviderSettingsRecord>;
  readonly roles?: Partial<Record<WorkerRole, RoleSettingsRecord>>;
  readonly maxConcurrentImplPerTask?: number;
  readonly criticThresholds?: CriticThresholds;
}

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

export type ReadinessStatus = 'ok' | 'warning' | 'blocked' | 'unknown';

export interface ReadinessRow {
  readonly status: ReadinessStatus;
  readonly blocksWork: boolean;
  readonly summary: string;
  /** Settings section the owner opens to resolve this row. */
  readonly settingsSection: string;
  readonly code?: string;
}

/** What the owner can do next with a project (or a task draft at its effective tier). */
export interface ProviderRateLimits {
  readonly maxConcurrent: number | null;
  readonly maxRpm: number | null;
  readonly maxTpm: number | null;
}

export interface WorkerSpend {
  readonly workerRef: string | null;
  readonly scopeRef: string;
  readonly role: string;
  readonly provider: string;
  readonly modelId: string;
  readonly costUsd: number | null;
  readonly unpricedTokens: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly calls: number;
}

/** Spend counted once per model call; `costUsd` is `null` when only unpriced calls ran (never shown as $0). */
export interface SpendSummary {
  readonly costUsd: number | null;
  readonly reservedUsd: number;
  readonly hasUnpriced: boolean;
  readonly unpricedTokens: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly calls: number;
  readonly workers: readonly WorkerSpend[];
}

export interface BudgetPeriodStatus {
  readonly periodKey: string;
  readonly capUsd: number | null;
  readonly resetAt: string;
  readonly spend: SpendSummary;
}

export interface BudgetStatus {
  readonly settings: {
    readonly dailyCapUsd: number | null;
    readonly monthlyCapUsd: number | null;
    readonly providerLimits: Readonly<Record<string, ProviderRateLimits>>;
  };
  readonly daily: BudgetPeriodStatus;
  readonly monthly: BudgetPeriodStatus;
  readonly cooldowns: readonly { readonly provider: string; readonly until: string }[];
}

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
    readonly remoteVerified: false;
  };
}

export interface ProjectReadinessQuery {
  readonly chatRef?: string;
  readonly tier?: PrivacyTier;
  readonly contentTier?: PrivacyTier;
  readonly refs?: readonly string[];
}

export interface ProjectGrants {
  readonly remotePush: boolean;
  readonly openPr: boolean;
  readonly remoteName?: string | null;
  readonly allowedBranches?: readonly string[] | null;
}

export interface ProjectForgeConfig {
  readonly kind: 'github' | 'mock';
  readonly apiBaseUrl?: string;
  readonly owner?: string;
  readonly repo?: string;
  readonly remoteName?: string;
  readonly tokenSecretName?: string | null;
}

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

export interface UpdateProjectInput {
  readonly name?: string;
  readonly deliveryMode?: DeliveryMode;
  readonly defaultBranch?: string;
  readonly credentialSecretName?: string | null;
  readonly checkCommand?: string | null;
  readonly isSelfRepo?: boolean;
  readonly autoDelivery?: boolean;
  readonly grants?: Partial<ProjectGrants>;
  readonly forge?: ProjectForgeConfig | null;
}

export interface ChatRecord {
  readonly chatRef: string;
  readonly title: string;
  readonly privacyTier: PrivacyTier;
  readonly cwd: string;
  readonly conversationId: number;
  readonly workerSessionRef: string;
  readonly activeTurnRef: string | null;
  readonly archivedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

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
      readonly kind: 'local_merge';
      readonly targetBranch: string;
      readonly baseCommit: string;
      readonly candidateCommit: string;
      readonly mergedCommit: string;
      readonly deliveredAt: string;
    }
  | {
      readonly kind: 'push';
      readonly remoteName: string;
      readonly remoteBranch: string;
      readonly candidateCommit: string;
      readonly pushedCommit: string;
      readonly deliveredAt: string;
    }
  | {
      readonly kind: 'pr';
      readonly remoteName: string;
      readonly headBranch: string;
      readonly baseBranch: string;
      readonly candidateCommit: string;
      readonly prNumber: number;
      readonly prUrl: string;
      readonly deliveredAt: string;
    }
  | {
      readonly kind: 'none';
      readonly candidateCommit: string;
      readonly deliveredAt: string;
      readonly reason?: string;
    }
  | {
      readonly kind: 'failed';
      readonly mode: DeliveryMode;
      readonly error: string;
      readonly attemptedAt: string;
      readonly candidateCommit?: string;
    }
  | {
      readonly kind: 'uncertain';
      readonly mode: DeliveryMode;
      readonly error: string;
      readonly attemptedAt: string;
      readonly candidateCommit?: string;
    };

export interface TaskRecord {
  readonly taskRef: string;
  readonly projectRef: string;
  readonly originKind: TaskOriginKind;
  readonly originChatRef: string | null;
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
  readonly activeTurnRef?: string | null;
  readonly summary: string | null;
  readonly error: string | null;
  readonly deliveryResult: TaskDeliveryResult | null;
  readonly peakConcurrentImpl: number;
  /** The task rose to `private` on a public project and its Git state has not finished moving to `private.git`. */
  readonly gitIsolationPending?: boolean;
  /** The task's Git state lives in (or has finished moving to) the project's private repository. */
  readonly gitIsolated?: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly completedAt: string | null;
}

export interface WorkerSessionRecord {
  readonly workerRef: CanonicalRef;
  readonly scope: string;
  readonly role: string;
  readonly sessionKey: string;
  readonly privacyTier: PrivacyTier;
  readonly conversationId: number | null;
  readonly primary: boolean;
  readonly tierFixed: boolean;
  readonly parentWorkerRef: string | null;
  readonly modelProvider: string | null;
  readonly modelId: string | null;
  readonly requestedEffort: ReasoningEffort | null;
  readonly effectiveEffort: ReasoningEffort | null;
  readonly status: WorkerStatus;
  readonly label: string | null;
  readonly worktreePath: string | null;
  readonly branch: string | null;
  readonly baseCommit: string | null;
  readonly headCommit: string | null;
  readonly integrationStatus: IntegrationStatus | null;
  readonly answerSeq: number | null;
  readonly conflictFiles: readonly string[] | null;
  readonly summary: string | null;
  readonly artifactRef: string | null;
  readonly completedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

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
  readonly source: 'repo' | 'xdg';
  readonly path: string;
}

export interface LoadedSkill extends SkillSummary {
  readonly content: string;
}

export interface TaskActivityRecord {
  readonly activityId: number;
  readonly taskRef: string;
  readonly kind: string;
  readonly message: string;
  readonly data: Record<string, unknown> | null;
  readonly createdAt: string;
}

export interface TaskDiffFile {
  readonly path: string;
  readonly status: 'added' | 'modified' | 'deleted' | 'renamed' | 'untracked';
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

export interface NotificationRecord {
  readonly notificationRef: string;
  readonly kind: string;
  readonly ref: string;
  readonly scopeRef: string;
  readonly title: string;
  readonly body: string;
  readonly status: 'unread' | 'read' | 'resolved';
  readonly data: Record<string, unknown> | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly resolvedAt: string | null;
}

export type CreateTaskResponse =
  | {
      readonly kind: 'created';
      readonly task: TaskRecord;
      readonly duplicateMatches: readonly TaskRecord[];
      /** Present when confirming the task raised its origin chat's tier. */
      readonly chatTierRaise?: RaiseChatTierResponse;
    }
  | {
      readonly kind: 'confirmation_required';
      readonly reason: 'tier_escalation';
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

interface ChatMessageFields {
  readonly entryId: number;
  readonly text: string;
  readonly data?: unknown;
  readonly toolName?: string;
  readonly toolCallId?: string;
  readonly details?: unknown;
  readonly isError?: boolean;
  readonly toolCalls?: readonly { readonly id: string; readonly name: string; readonly arguments: unknown }[];
}

export interface JobUpdateEntry extends ChatMessageFields {
  readonly kind: 'job_update';
  readonly id?: string;
  readonly createdAt: string | null;
  readonly jobRef: string;
  readonly jobKind: JobKind;
  readonly status: JobStatus;
  readonly originToolCallId: string | null;
  readonly workerRef: string | null;
  readonly exitCode: number | null;
  readonly durationMs: number | null;
  readonly summary: string | null;
  readonly artifactRef: string | null;
  readonly errorMessage: string | null;
}

export type NormalizedChatMessage =
  | (ChatMessageFields & { readonly kind: 'user' | 'assistant' | 'tool_result' | 'decision' | 'task_report' })
  | JobUpdateEntry;

export interface SendChatResponse {
  readonly ok: boolean;
  readonly chat: ChatRecord;
  readonly turnRef: string | null;
  readonly missed: boolean;
  readonly instruction: InstructionRecord;
  readonly answerText?: string;
  readonly error?: string;
}

export interface SendChatMessageInput {
  readonly content: string;
  readonly mode?: InstructionMode;
  readonly targetTurnRef?: string;
  readonly clientRequestId?: string;
  readonly wait?: boolean;
}

export interface CreateTaskInput {
  readonly projectRef: string;
  readonly title: string;
  readonly prompt: string;
  readonly originKind?: 'board' | 'chat';
  readonly originChatRef?: string;
  /** Canonical refs the draft mentions; their tiers can raise the task's tier. */
  readonly referencedRefs?: readonly string[];
  readonly confirmTierEscalation?: boolean;
  readonly allowDuplicate?: boolean;
  readonly autoStart?: boolean;
  readonly wait?: boolean;
}

export type ResolveDecisionInput = {
  action: string;
  note?: string;
  answer?: string;
  optionId?: string;
  /** `raise_cap` on a spend cap decision: the one-time raise in USD. */
  raiseUsd?: number;
};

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

export interface RefRecord {
  readonly ref: CanonicalRef;
  readonly kind: RefKind;
  readonly scope: string;
  readonly privacyTier: PrivacyTier;
  readonly metadata: unknown;
  readonly createdAt: string;
}

export interface RefExcerpt {
  readonly content: string;
  readonly truncated: boolean;
  readonly totalBytes: number;
}

export interface ResolvedRef extends RefRecord {
  readonly id: string;
  readonly excerpt?: RefExcerpt;
}

export interface AuthSession {
  readonly id: string;
  readonly credentialId: string;
  readonly createdAt: string;
  readonly lastSeenAt: string;
  readonly expiresAt: string;
  readonly absoluteExpiresAt: string;
  readonly reauthenticatedAt: string;
}

export interface AuthStatus {
  readonly enrolled: boolean;
  readonly authenticated: boolean;
  readonly authDisabled?: boolean;
  readonly session?: AuthSession;
}

interface EnrollmentStatus {
  readonly ok: true;
  readonly mode: 'enroll';
  readonly enrolled: boolean;
  readonly validToken: boolean;
}

interface PasskeyOptions {
  readonly challengeId: string;
  readonly options: Record<string, unknown>;
}

interface PasskeyVerification {
  readonly ok: true;
  readonly passkey: PasskeyRecord;
  readonly session: AuthSession;
}

interface ReauthVerification {
  readonly ok: true;
  readonly reauthenticatedAt: string;
  readonly session: AuthSession;
}

interface EnrollmentLink {
  readonly url: string;
  readonly token: string;
  readonly expiresAt: string;
}

interface RevokePasskeyResponse {
  readonly revokedPasskeyId: string;
  readonly revokedSessions: number;
  readonly selfRevoked: boolean;
}

export interface ChatEntries {
  readonly chat: ChatRecord;
  readonly messages: readonly NormalizedChatMessage[];
  readonly turns: readonly TurnRecord[];
  readonly instructions: readonly InstructionRecord[];
}

type RawJobUpdateEntry = Omit<JobUpdateEntry, 'entryId' | 'id' | 'text'> & {
  readonly id: number;
  readonly text?: string;
};

type EntriesResponse<T> = Omit<T, 'messages'> & {
  readonly messages: readonly (NormalizedChatMessage | RawJobUpdateEntry)[];
};

export interface TaskDetail {
  readonly candidateRepoPath?: string | null;
  readonly task: TaskRecord;
  readonly activeTurnRef?: string | null;
  readonly activity: readonly TaskActivityRecord[];
  readonly instructions?: readonly InstructionRecord[];
  readonly leadWorker?: WorkerSessionRecord | null;
  readonly workers: readonly WorkerSessionRecord[];
  readonly jobs: readonly JobRecord[];
  readonly checks?: readonly TaskCheckRecord[];
  readonly overlapFiles?: readonly string[];
  readonly overlapByWorker?: Readonly<Record<string, readonly string[]>>;
  readonly deliveryResult?: TaskDeliveryResult | null;
  readonly spend?: SpendSummary & { readonly capUsd: number | null };
  readonly peakConcurrentImpl?: number;
}

export interface TaskEntries {
  readonly task: TaskRecord;
  readonly messages: readonly NormalizedChatMessage[];
  readonly instructions: readonly InstructionRecord[];
  readonly jobs: readonly JobRecord[];
}

export interface WorkerDetail {
  readonly worker: WorkerSessionRecord;
  readonly diff: TaskDiff | null;
  readonly messages: readonly NormalizedChatMessage[];
  readonly jobs: readonly JobRecord[];
}

export interface EventRecord {
  readonly seq: number;
  readonly ts: string;
  readonly type: string;
  readonly ref: string;
  readonly commandId: string | null;
  readonly data: unknown;
}

interface SessionInfo {
  readonly scope: string;
  readonly privacyTier: PrivacyTier;
  readonly allowedScopes?: readonly string[];
  readonly workerRef: string;
  readonly chatRef: string;
  readonly conversationId: number;
  readonly conversationCount: number;
  readonly entryCount: number;
  readonly inProcessModelCalls: number;
  readonly counterCounts: Record<'edit' | 'write' | 'bash' | 'model' | 'file_write', number>;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly body?: unknown;

  constructor(status: number, message: string, code?: string, body?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

function errorFromResponse(response: Response, body: unknown): ApiError {
  const payload = body !== null && typeof body === 'object' ? body as Record<string, unknown> : {};
  const message = typeof payload.error === 'string' ? payload.error : `Request failed (HTTP ${response.status})`;
  const code = typeof payload.code === 'string' ? payload.code : undefined;
  return new ApiError(response.status, message, code, body);
}

interface RequestOptions {
  readonly method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  readonly body?: object;
  readonly headers?: Record<string, string>;
  readonly accept?: string;
  readonly signal?: AbortSignal;
}

async function openResponse(path: string, options: RequestOptions = {}): Promise<Response> {
  const response = await fetch(path, {
    method: options.method ?? 'GET',
    credentials: 'same-origin',
    cache: 'no-store',
    signal: options.signal,
    headers: {
      accept: options.accept ?? 'application/json',
      ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
      ...options.headers,
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  if (!response.ok) {
    const body: unknown = await response.json().catch(() => undefined);
    throw errorFromResponse(response, body);
  }
  return response;
}

async function request<T>(path: string, options?: RequestOptions): Promise<T> {
  const response = await openResponse(path, options);
  return response.json() as Promise<T>;
}

async function requestText(path: string, accept: string): Promise<string> {
  const response = await openResponse(path, { accept });
  return response.text();
}

function withQuery(path: string, params: Record<string, string | number | undefined>): string {
  const query = new URLSearchParams();
  for (const [name, value] of Object.entries(params)) {
    if (value !== undefined) query.set(name, String(value));
  }
  return query.size ? `${path}?${query}` : path;
}

function normalizeMessages(messages: readonly (NormalizedChatMessage | RawJobUpdateEntry)[]): NormalizedChatMessage[] {
  return messages.map((message) => {
    if ('entryId' in message) return message;
    return {
      ...message,
      entryId: message.id,
      id: String(message.id),
      text: message.text ?? message.summary ?? message.errorMessage ?? `Job ${message.jobRef} ${message.status}`,
    };
  });
}

async function verifyPasskey<T extends { readonly ok: boolean }>(
  path: string,
  challengeId: string,
  { rpId, response }: PasskeyCredential,
  enrollment?: { token: string; label?: string },
): Promise<T> {
  try {
    const result = await request<T>(path, {
      method: 'POST',
      body: { ...enrollment, challengeId, response },
    });
    if (!result.ok) throw new ApiError(200, 'Passkey verification failed', undefined, result);
    return result;
  } catch (error) {
    if (error instanceof ApiError && typeof response.id === 'string') {
      const shouldSignal = enrollment
        ? error.status !== 409
        : error.code === 'unknown_credential' || error.status === 404;
      if (shouldSignal) void signalUnknownPasskey(rpId, response.id);
    }
    throw error;
  }
}

const encode = encodeURIComponent;

type StaticAssetPath = '/manifest.webmanifest' | '/sw.js' | '/icon.svg' | `/vendor/${string}` | `/app/${string}`;

export const api = {
  getAppHtml: (path: AppPagePath) => requestText(path, 'text/html'),
  getEnrollmentHtml: (token?: string) => requestText(withQuery('/enroll', { token }), 'text/html'),
  getWebAsset: (path: StaticAssetPath) => requestText(path, '*/*'),

  getEnrollmentStatus: (token?: string) => request<EnrollmentStatus>(withQuery('/enroll', { token })),
  getAuthStatus: (signal?: AbortSignal) => request<AuthStatus>('/api/auth/status', { signal }),
  enrollOptions: (token: string) => request<PasskeyOptions>('/api/auth/enroll/options', {
    method: 'POST', body: { token },
  }),
  enrollVerify: (token: string, challengeId: string, credential: PasskeyCredential, label?: string) =>
    verifyPasskey<PasskeyVerification>('/api/auth/enroll/verify', challengeId, credential, { token, label }),
  loginOptions: () => request<PasskeyOptions>('/api/auth/login/options', { method: 'POST' }),
  loginVerify: (challengeId: string, credential: PasskeyCredential) =>
    verifyPasskey<PasskeyVerification>('/api/auth/login/verify', challengeId, credential),
  logout: () => request<{ ok: true }>('/api/auth/logout', { method: 'POST' }),
  reauthOptions: () => request<PasskeyOptions>('/api/auth/reauth/options', { method: 'POST' }),
  reauthVerify: (challengeId: string, credential: PasskeyCredential) =>
    verifyPasskey<ReauthVerification>('/api/auth/reauth/verify', challengeId, credential),
  createEnrollmentLink: (body?: { label?: string; ttlMs?: number }) =>
    request<EnrollmentLink>('/api/auth/enrollment-links', { method: 'POST', body }),
  listPasskeys: () => request<{ passkeys: readonly PasskeyRecord[] }>('/api/auth/passkeys'),
  revokePasskey: (id: string) => request<RevokePasskeyResponse>(`/api/auth/passkeys/${encode(id)}/revoke`, {
    method: 'POST',
  }),
  deletePasskey: (id: string) => request<RevokePasskeyResponse>(`/api/auth/passkeys/${encode(id)}`, { method: 'DELETE' }),

  getSettings: () => request<SettingsView>('/api/settings'),
  getRoleDefaults: () => request<RoleDefaultsView>('/api/settings/roles'),
  getBudgets: () => request<{ budgets: BudgetStatus }>('/api/settings/budgets'),
  getSystem: () => request<{ system: SystemStatus }>('/api/system'),
  applySystemUpdate: (body: { readonly targetRevision: string; readonly fromRevision: string; readonly branch: string | null }) =>
    request<{ revision: string; restarting: boolean; restartRequired: boolean }>('/api/system/apply', { method: 'POST', body }),
  restartServer: () => request<{ restarting: boolean }>('/api/system/restart', { method: 'POST' }),
  rollbackSystem: (body: { readonly targetRevision: string; readonly fromRevision: string; readonly branch: string | null }) =>
    request<{ revision: string; restarting: boolean }>('/api/system/rollback', { method: 'POST', body }),
  listRules: () => request<{ rules: OwnerRuleView[] }>('/api/rules'),
  updateRule: (ruleRef: string, patch: { readonly enabled?: boolean; readonly intervalMinutes?: number }) =>
    request<{ rule: unknown }>(`/api/rules/${encode(ruleRef)}`, { method: 'PATCH', body: patch }),
  reportError: (body: { readonly message: string; readonly stack?: string }) =>
    request<{ recorded: boolean }>('/api/errors', { method: 'POST', body }),
  updateBudgets: (patch: {
    readonly dailyCapUsd?: number | null;
    readonly monthlyCapUsd?: number | null;
    readonly providerLimits?: Readonly<Record<string, ProviderRateLimits>>;
  }) => request<{ budgets: BudgetStatus }>('/api/settings/budgets', { method: 'PATCH', body: patch }),
  getTaskSpend: (ref: string) => request<{ spend: SpendSummary & { readonly capUsd: number | null } }>(`/api/tasks/${encode(ref)}/spend`),
  setTaskBudget: (ref: string, budgetCapUsd: number | null) =>
    request<{ spend: SpendSummary & { readonly capUsd: number | null } }>(`/api/tasks/${encode(ref)}/budget`, {
      method: 'PATCH', body: { budgetCapUsd },
    }),
  updateRoleDefaults: (patch: RoleDefaultsPatch) =>
    request<{ ok: true; roles: Record<WorkerRole, RoleSettingsRecord> }>('/api/settings/roles', { method: 'PUT', body: patch }),
  updateRoleDefault: (role: WorkerRole, patch: Partial<RoleSettingsRecord>) =>
    request<{ ok: true; role: WorkerRole; settings: RoleSettingsRecord; roles: Record<WorkerRole, RoleSettingsRecord> }>(
      `/api/settings/roles/${encode(role)}`, { method: 'PUT', body: patch },
    ),
  configureProvider: (id: string, body: { apiKey?: string | null; privacyTier?: PrivacyTier | null; enabled?: boolean }) =>
    request<{ provider: ProviderSettingsView }>(`/api/settings/providers/${encode(id)}`, { method: 'PUT', body }),
  deleteProviderKey: (id: string) =>
    request<{ provider: ProviderSettingsView }>(`/api/settings/providers/${encode(id)}/key`, { method: 'DELETE' }),
  updateDefaults: (body: {
    readonly defaultPrivacyTier?: PrivacyTier;
    readonly defaultModel?: ModelRef | null;
    readonly gitIdentity?: GitIdentity;
    readonly roles?: RoleDefaultsPatch;
    readonly maxConcurrentImplPerTask?: number;
    readonly criticThresholds?: CriticThresholds;
  }) => request<{ settings: OwnerSettings }>('/api/settings/defaults', { method: 'PUT', body }),
  listSecrets: () => request<{ secrets: readonly SecretMeta[] }>('/api/settings/secrets'),
  setSecret: (name: string, body: { value: string; description?: string; scope?: string }) =>
    request<{ secret: SecretMeta }>(`/api/settings/secrets/${encode(name)}`, { method: 'PUT', body }),
  deleteSecret: (name: string) =>
    request<{ deleted: true; name: string }>(`/api/settings/secrets/${encode(name)}`, { method: 'DELETE' }),

  listSkills: () => request<{ skills: readonly SkillSummary[] }>('/api/skills'),
  getSkill: (name: string) => request<{ skill: LoadedSkill }>(`/api/skills/${encode(name)}`),

  listProjects: () => request<{ projects: readonly ProjectRecord[] }>('/api/projects'),
  registerProject: (body: RegisterProjectInput) =>
    request<{ project: ProjectRecord }>('/api/projects', { method: 'POST', body }),
  getProject: (ref: string) => request<{ project: ProjectRecord }>(`/api/projects/${encode(ref)}`),
  updateProject: (ref: string, body: UpdateProjectInput) =>
    request<{ project: ProjectRecord }>(`/api/projects/${encode(ref)}`, { method: 'PATCH', body }),
  syncProject: (ref: string) =>
    request<{ project: ProjectRecord }>(`/api/projects/${encode(ref)}/sync`, { method: 'POST' }),
  getProjectReadiness: (projectRef: string, query: ProjectReadinessQuery = {}) =>
    request<{ readiness: ProjectReadinessSummary }>(withQuery(`/api/projects/${encode(projectRef)}/readiness`, {
      chatRef: query.chatRef || undefined,
      tier: query.tier,
      contentTier: query.contentTier,
      refs: query.refs && query.refs.length > 0 ? query.refs.join(',') : undefined,
    })),

  listChats: (includeArchived = false) => request<{ chats: readonly ChatRecord[] }>(
    withQuery('/api/chats', { archived: includeArchived ? '1' : undefined }),
  ),
  /** `model` omitted inherits the principal default; `null` selects Automatic; an explicit model must suit the tier. */
  createChat: (body?: { title?: string; privacyTier?: PrivacyTier; model?: ModelRef | null }) =>
    request<{ chat: ChatRecord }>('/api/chats', { method: 'POST', body }),
  getChat: (ref: string) => request<{ chat: ChatRecord }>(`/api/chats/${encode(ref)}`),
  updateChat: (ref: string, body: { title?: string; archived?: boolean; model?: ModelRef | null }) =>
    request<{ chat: ChatRecord }>(`/api/chats/${encode(ref)}`, { method: 'PATCH', body }),
  raiseChatTier: (ref: string, privacyTier: PrivacyTier) =>
    request<RaiseChatTierResponse>(`/api/chats/${encode(ref)}/tier`, { method: 'POST', body: { privacyTier } }),
  listChatMessages: async (ref: string): Promise<ChatEntries> => {
    const raw = await request<EntriesResponse<ChatEntries>>(`/api/chats/${encode(ref)}/messages`);
    return { ...raw, messages: normalizeMessages(raw.messages) };
  },
  sendChatMessage: (ref: string, body: SendChatMessageInput) =>
    request<SendChatResponse>(`/api/chats/${encode(ref)}/messages`, { method: 'POST', body }),
  cancelChatInstruction: (ref: string, instructionRef: string) =>
    request<{ instruction: InstructionRecord }>(`/api/chats/${encode(ref)}/instructions/${encode(instructionRef)}`, {
      method: 'DELETE',
    }),

  listTasks: (filters: { projectRef?: string; status?: TaskStatus; originChatRef?: string } = {}) =>
    request<{ tasks: readonly TaskRecord[] }>(withQuery('/api/tasks', filters)),
  createTask: (body: CreateTaskInput) => request<CreateTaskResponse>('/api/tasks', { method: 'POST', body }),
  getTask: (ref: string) => request<TaskDetail>(`/api/tasks/${encode(ref)}`),
  listTaskMessages: async (ref: string): Promise<TaskEntries> => {
    const raw = await request<EntriesResponse<TaskEntries>>(`/api/tasks/${encode(ref)}/messages`);
    return { ...raw, messages: normalizeMessages(raw.messages) };
  },
  getTaskWorkerDetail: async (taskRef: string, workerRef: string): Promise<WorkerDetail> => {
    const raw = await request<EntriesResponse<WorkerDetail>>(`/api/tasks/${encode(taskRef)}/workers/${encode(workerRef)}`);
    return { ...raw, messages: normalizeMessages(raw.messages) };
  },
  listTaskChecks: (ref: string) => request<{ checks: readonly TaskCheckRecord[] }>(`/api/tasks/${encode(ref)}/checks`),
  runTaskCheck: (ref: string) =>
    request<{ check: TaskCheckRecord; task: TaskRecord }>(`/api/tasks/${encode(ref)}/check`, { method: 'POST' }),
  getTaskDiff: (ref: string) => request<{ diff: TaskDiff }>(`/api/tasks/${encode(ref)}/diff`),
  getTaskPatch: (ref: string) => requestText(`/api/tasks/${encode(ref)}/patch`, 'text/plain'),
  instructTask: (ref: string, body: { message: string; mode?: InstructionMode; targetTurnRef?: string }) =>
    request<{ ok: boolean; instruction: InstructionRecord | null; error?: string }>(
      `/api/tasks/${encode(ref)}/instruct`, { method: 'POST', body },
    ),
  pauseTask: (ref: string) =>
    request<{ task: TaskRecord }>(`/api/tasks/${encode(ref)}/pause`, { method: 'POST' }),
  resumeTask: (ref: string, body?: { message?: string; wait?: boolean }) =>
    request<{ task: TaskRecord }>(`/api/tasks/${encode(ref)}/resume`, { method: 'POST', body }),
  completeTask: (ref: string, body?: { summary?: string; deliver?: boolean }) =>
    request<{ task: TaskRecord }>(`/api/tasks/${encode(ref)}/complete`, { method: 'POST', body }),
  cancelTask: (ref: string, body?: { forceWorktreeCleanup?: boolean; reason?: string }) =>
    request<{ task: TaskRecord }>(`/api/tasks/${encode(ref)}/cancel`, { method: 'POST', body }),

  listJobs: ({ scopeRef, kind, status }: { readonly scopeRef?: string; readonly kind?: JobKind; readonly status?: JobStatus } = {}) =>
    request<{ jobs: readonly JobRecord[] }>(withQuery('/api/jobs', { scopeRef, kind, status })),
  getJob: (jobRef: string) => request<{ job: JobRecord }>(`/api/jobs/${encode(jobRef)}`),
  cancelJob: (jobRef: string, reason?: string) =>
    request<{ job: JobRecord }>(`/api/jobs/${encode(jobRef)}/cancel`, {
      method: 'POST', body: { ...(reason !== undefined ? { reason } : {}) },
    }),

  listNotifications: (filters: { status?: NotificationRecord['status']; kind?: string; scopeRef?: string } = {}) =>
    request<{ notifications: readonly NotificationRecord[] }>(withQuery('/api/notifications', filters)),
  markNotificationRead: (ref: string) =>
    request<{ notification: NotificationRecord }>(`/api/notifications/${encode(ref)}/read`, { method: 'POST' }),
  listDecisions: (status?: DecisionStatus) =>
    request<{ decisions: readonly DecisionRecord[] }>(withQuery('/api/decisions', { status })),
  resolveDecision: (ref: string, body: ResolveDecisionInput) =>
    request<{ decision: DecisionRecord; command: CommandRecord }>(`/api/decisions/${encode(ref)}/resolve`, {
      method: 'POST', body,
    }),

  health: () => request<{ ok: true }>('/health'),
  getSession: () => request<SessionInfo>('/session'),
  listEvents: (afterSeq?: number) =>
    request<{ events: readonly EventRecord[] }>(withQuery('/events', { afterSeq })),
  openEventStream: (options: { afterSeq?: number; ref?: string; signal?: AbortSignal } = {}) =>
    openResponse(withQuery('/events/stream', { afterSeq: options.afterSeq, ref: options.ref }), {
      accept: 'text/event-stream', signal: options.signal,
    }),
  getCommand: (scope: string, id: string) => request<CommandRecord>(`/commands/${encode(scope)}/${encode(id)}`),
  submitCommand: (body: SubmitCommandInput) => request<SubmitCommandResult>('/commands', { method: 'POST', body }),
  resolveRef: (ref: string, caller?: { scope: string; privacyTier: PrivacyTier }) =>
    request<ResolvedRef>(`/refs/${encode(ref)}`, caller && {
      headers: { 'x-caller-scope': caller.scope, 'x-caller-tier': caller.privacyTier },
    }),
};
