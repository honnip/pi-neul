import { signalUnknownPasskey, type PasskeyCredential } from './webauthn.ts';

export type PrivacyTier = 'public' | 'private';
export type AppPagePath = '/' | '/chats' | '/board' | '/inbox' | '/settings';
export type RefKind = 'project' | 'chat' | 'task' | 'worker' | 'job' | 'artifact' | 'decision';
export type CanonicalRef = `${RefKind}:${string}`;
export type DecisionStatus = 'open' | 'resolved' | 'cancelled';
export type CommandStatus = 'recorded' | 'dispatched' | 'completed' | 'uncertain' | 'failed';
export type GitObjectFormat = 'sha1' | 'sha256';
export type ProjectSourceType = 'empty' | 'git_url' | 'server_path';
export type DeliveryMode = 'local_merge' | 'pr';
export type ProjectStatus = 'ready' | 'error';
export type TaskStatus = 'queued' | 'running' | 'waiting_owner' | 'paused' | 'completed' | 'failed' | 'cancelled';
export type TaskOriginKind = 'board' | 'chat';
export type TurnStatus = 'running' | 'completed' | 'failed' | 'cancelled';
export type InstructionMode = 'queue' | 'steer';
export type InstructionStatus = 'queued' | 'dispatched' | 'cancelled' | 'missed' | 'completed' | 'failed';

export interface ModelRef {
  readonly provider: string;
  readonly modelId: string;
}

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

export interface GitIdentity {
  readonly name: string;
  readonly email: string;
}

export interface SettingsView {
  readonly defaultPrivacyTier: PrivacyTier;
  readonly defaultModel: ModelRef | null;
  readonly gitIdentity: GitIdentity;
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

export interface NormalizedChatMessage {
  readonly entryId: number;
  readonly kind: 'user' | 'assistant' | 'tool_result' | 'decision' | 'task_report';
  readonly text: string;
  readonly data?: unknown;
  readonly toolName?: string;
  readonly isError?: boolean;
  readonly toolCalls?: readonly { readonly id: string; readonly name: string; readonly arguments: unknown }[];
}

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

export interface TaskDetail {
  readonly task: TaskRecord;
  readonly activity: readonly TaskActivityRecord[];
  readonly instructions?: readonly InstructionRecord[];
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
  configureProvider: (id: string, body: { apiKey?: string | null; privacyTier?: PrivacyTier | null; enabled?: boolean }) =>
    request<{ provider: ProviderSettingsView }>(`/api/settings/providers/${encode(id)}`, { method: 'PUT', body }),
  deleteProviderKey: (id: string) =>
    request<{ provider: ProviderSettingsView }>(`/api/settings/providers/${encode(id)}/key`, { method: 'DELETE' }),
  updateDefaults: (body: { defaultPrivacyTier?: PrivacyTier; defaultModel?: ModelRef | null; gitIdentity?: GitIdentity }) =>
    request<{ settings: OwnerSettings }>('/api/settings/defaults', { method: 'PUT', body }),
  listSecrets: () => request<{ secrets: readonly SecretMeta[] }>('/api/settings/secrets'),
  setSecret: (name: string, body: { value: string; description?: string; scope?: string }) =>
    request<{ secret: SecretMeta }>(`/api/settings/secrets/${encode(name)}`, { method: 'PUT', body }),
  deleteSecret: (name: string) =>
    request<{ deleted: true; name: string }>(`/api/settings/secrets/${encode(name)}`, { method: 'DELETE' }),

  listProjects: () => request<{ projects: readonly ProjectRecord[] }>('/api/projects'),
  registerProject: (body: RegisterProjectInput) =>
    request<{ project: ProjectRecord }>('/api/projects', { method: 'POST', body }),
  getProject: (ref: string) => request<{ project: ProjectRecord }>(`/api/projects/${encode(ref)}`),
  syncProject: (ref: string) =>
    request<{ project: ProjectRecord }>(`/api/projects/${encode(ref)}/sync`, { method: 'POST' }),

  listChats: (includeArchived = false) => request<{ chats: readonly ChatRecord[] }>(
    withQuery('/api/chats', { archived: includeArchived ? '1' : undefined }),
  ),
  createChat: (body?: { title?: string; privacyTier?: PrivacyTier }) =>
    request<{ chat: ChatRecord }>('/api/chats', { method: 'POST', body }),
  getChat: (ref: string) => request<{ chat: ChatRecord }>(`/api/chats/${encode(ref)}`),
  updateChat: (ref: string, body: { title?: string; archived?: boolean }) =>
    request<{ chat: ChatRecord }>(`/api/chats/${encode(ref)}`, { method: 'PATCH', body }),
  raiseChatTier: (ref: string, privacyTier: PrivacyTier) =>
    request<{ chat: ChatRecord }>(`/api/chats/${encode(ref)}/tier`, { method: 'POST', body: { privacyTier } }),
  listChatMessages: (ref: string) => request<ChatEntries>(`/api/chats/${encode(ref)}/messages`),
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
  listLegacyDecisions: (status?: DecisionStatus) =>
    request<{ decisions: readonly DecisionRecord[] }>(withQuery('/decisions', { status })),
  resolveLegacyDecision: (ref: string, body: ResolveDecisionInput) =>
    request<{ decision: DecisionRecord; command: CommandRecord }>(`/decisions/${encode(ref)}/resolve`, {
      method: 'POST', body,
    }),
  resolveRef: (ref: string, caller?: { scope: string; privacyTier: PrivacyTier }) =>
    request<ResolvedRef>(`/refs/${encode(ref)}`, caller && {
      headers: { 'x-caller-scope': caller.scope, 'x-caller-tier': caller.privacyTier },
    }),
};
