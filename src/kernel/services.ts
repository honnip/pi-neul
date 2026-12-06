import type { PrivacyTier } from "./refs.ts";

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

export type WorkerRole = "principal" | "lead";
export type ProjectSourceType = "empty" | "git_url" | "server_path";
export type DeliveryMode = "local_merge" | "pr";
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
    options?: { readonly includePatch?: boolean },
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
  }): Promise<{ readonly mergedCommit: string; readonly diff: TaskDiff }>;
  findProjectForPath(targetPath: string, cwd?: string): Promise<ProjectRecord | null>;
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
}

export interface CreateTaskFromChatInput {
  readonly projectRef: string;
  readonly originChatRef?: string;
  readonly originKind?: TaskOriginKind;
  readonly title: string;
  readonly prompt: string;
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
