import { batch, computed, effect, signal } from '@preact/signals';
import {
  type BudgetStatus,
  type OwnerRuleView,
  type SystemStatus,
  type SpendSummary,
  api,
  ApiError,
  type AuthStatus,
  type ChatModelCompatibility,
  type ChatRecord,
  type DecisionRecord,
  type EventRecord,
  type InstructionRecord,
  type JobRecord,
  type ModelRef,
  type NormalizedChatMessage,
  type PrivacyTier,
  type RaiseChatTierResponse,
  type ProjectReadinessSummary,
  type NotificationRecord,
  type PasskeyRecord,
  type ProjectRecord,
  type RoleDefaultsPatch,
  type RoleDefaultsView,
  type RoleSettingsRecord,
  type SecretMeta,
  type SettingsView,
  type SkillSummary,
  type TaskActivityRecord,
  type TaskCheckRecord,
  type TaskDiff,
  type TaskRecord,
  type TurnRecord,
  type UpdateProjectInput,
  type WorkerDetail,
  type WorkerRole,
  type WorkerSessionRecord,
} from './api.ts';
import { lastEventSeq, startSseStream, type SnapshotReloadOutcome } from './sse.ts';
import { createPasskeyCredential, getPasskeyAssertion } from './webauthn.ts';

export type AppView = 'chats' | 'board' | 'inbox' | 'settings';

const viewKey = 'neul.activeView';

function isAppView(value: string | null): value is AppView {
  return value === 'chats' || value === 'board' || value === 'inbox' || value === 'settings';
}

function viewFromPath(path: string): AppView | undefined {
  const value = path.slice(1);
  return isAppView(value) ? value : undefined;
}

function initialView(): AppView {
  if (typeof window === 'undefined') return 'board';
  const fromPath = viewFromPath(window.location.pathname);
  if (fromPath) return fromPath;
  try {
    const saved = window.localStorage.getItem(viewKey);
    if (isAppView(saved)) return saved;
  } catch {
    // Storage can be unavailable in restricted browsing contexts.
  }
  return 'board';
}

function syncViewPath(view: AppView): void {
  if (typeof window === 'undefined') return;
  const { pathname, search, hash } = window.location;
  const next = '/' + view;
  if (pathname !== next) window.history.replaceState(window.history.state, '', next + search + hash);
}

export const activeView = signal<AppView>(initialView());
export const mobileShowingDetail = signal(false);
export const savedListScroll = signal<Partial<Record<AppView, number>>>({});
export const listFilter = signal<Partial<Record<AppView, string>>>({});

let closingDetailHistory = false;

function syncViewHistory(view: AppView, showingDetail: boolean): void {
  if (closingDetailHistory) return;
  const detailEntry = window.history.state?.neulDetail === true;
  if (detailEntry && !showingDetail) {
    closingDetailHistory = true;
    window.history.back();
    return;
  }

  const path = window.location.pathname;
  if (path === '/' || viewFromPath(path)) syncViewPath(view);
  if (showingDetail && !detailEntry && window.matchMedia('(max-width: 859px)').matches) {
    window.history.pushState({ neulDetail: true }, '');
  }
}

if (typeof window !== 'undefined') {
  effect(() => {
    const view = activeView.value;
    try {
      window.localStorage.setItem(viewKey, view);
    } catch {
      // View changes still work when storage is disabled.
    }
    syncViewHistory(view, mobileShowingDetail.value);
  });
  window.addEventListener('popstate', (event) => {
    if (closingDetailHistory) {
      closingDetailHistory = false;
      syncViewHistory(activeView.peek(), mobileShowingDetail.peek());
      return;
    }
    const view = viewFromPath(window.location.pathname);
    batch(() => {
      if (view) activeView.value = view;
      mobileShowingDetail.value = Boolean(view && event.state?.neulDetail === true);
    });
  });
}

export const loading = signal(false);
export const errorBanner = signal<string | null>(null);
export const noticeBanner = signal<string | null>(null);
export const authStatus = signal<AuthStatus | null>(null);
export const projects = signal<readonly ProjectRecord[]>([]);
export const chats = signal<readonly ChatRecord[]>([]);
export const selectedChatRef = signal<string | null>(null);
export const chatMessages = signal<readonly NormalizedChatMessage[]>([]);
export const chatTurns = signal<readonly TurnRecord[]>([]);
export const chatInstructions = signal<readonly InstructionRecord[]>([]);
export const tasks = signal<readonly TaskRecord[]>([]);
export const selectedTaskRef = signal<string | null>(null);
export const taskActivity = signal<readonly TaskActivityRecord[]>([]);
export const taskInstructions = signal<readonly InstructionRecord[]>([]);
export const taskCandidateRepoPath = signal<string | null>(null);
export const taskDiff = signal<TaskDiff | null>(null);
export const taskWorkers = signal<readonly WorkerSessionRecord[]>([]);
export const taskLeadWorker = signal<WorkerSessionRecord | null>(null);
export const taskJobs = signal<readonly JobRecord[]>([]);
export const taskChecks = signal<readonly TaskCheckRecord[]>([]);
export const taskOverlapFiles = signal<readonly string[]>([]);
/** Overlapping files keyed by worker ref; authoritative when present (see `TaskDetail.overlapByWorker`). */
export const taskOverlapByWorker = signal<Readonly<Record<string, readonly string[]>>>({});
/** Instructions sent to task leads during this session, keyed by task ref. Cleared on sign-out. */
export const taskInstructionLog = signal<Readonly<Record<string, readonly InstructionRecord[]>>>({});
/** Active lead turn ref per running task, tracked from task detail and SSE turn command events. */
export const taskActiveTurns = signal<Readonly<Record<string, string>>>({});
/** Maximum bounded retries for a failed `snapshot_required` reload before stopping the stream. */
export const MAX_SNAPSHOT_RETRIES = 3;
/** True while the last `snapshot_required` reload failed, so the UI must not present the stream as live. */
export const snapshotRequiredFailed = signal(false);
/** Failed `snapshot_required` reloads since the last success (bounded by the SSE retry policy). */
export const snapshotRetryCount = signal(0);
export const taskMessages = signal<readonly NormalizedChatMessage[]>([]);
export const selectedWorkerRef = signal<string | null>(null);
export const selectedWorkerDetail = signal<WorkerDetail | null>(null);
export const selectedWorkerLoading = signal(false);
export const decisions = signal<readonly DecisionRecord[]>([]);
export const notifications = signal<readonly NotificationRecord[]>([]);
export const settings = signal<SettingsView | null>(null);
export const roleDefaults = signal<RoleDefaultsView | null>(null);
export const budgetStatus = signal<BudgetStatus | null>(null);
export const ownerRules = signal<readonly OwnerRuleView[]>([]);
export const systemStatus = signal<SystemStatus | null>(null);
/** The selected task's spend, from its detail. */
export const taskSpend = signal<(SpendSummary & { readonly capUsd: number | null }) | null>(null);
export const setTaskBudget = (taskRef: string, budgetCapUsd: number | null) =>
  perform(() => api.setTaskBudget(taskRef, budgetCapUsd), (result) => {
    if (selectedTaskRef.peek() === taskRef) taskSpend.value = result.spend;
  });
export const skills = signal<readonly SkillSummary[]>([]);
export const jobs = signal<readonly JobRecord[]>([]);
export const passkeys = signal<readonly PasskeyRecord[]>([]);
export const secrets = signal<readonly SecretMeta[]>([]);
export const focusDecisionRef = signal<string | null>(null);
export const boardProjectFilter = signal<string | null>(null);
export const boardShowCancelled = signal(false);
export const chatSearch = signal('');

/** Why a raised chat's model no longer qualifies for its tier, as the tier raise reported it. */
export interface ChatModelNotice {
  readonly compatibility: ChatModelCompatibility | null;
  readonly error?: string;
}
/**
 * Model compatibility notices keyed by chat ref, kept from a tier raise until the owner picks a model, starts a new
 * chat from the notice, or dismisses it, so a mismatch shows up before a later turn fails.
 */
export const chatModelNotices = signal<Readonly<Record<string, ChatModelNotice>>>({});

export const openDecisions = computed(() => decisions.value
  .filter(({ status }) => status === 'open')
  .sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
export const pendingBadgeCount = computed(() => openDecisions.value.length);
export const selectedChat = computed(() => chats.value.find(({ chatRef }) => chatRef === selectedChatRef.value) ?? null);
export const selectedTask = computed(() => tasks.value.find(({ taskRef }) => taskRef === selectedTaskRef.value) ?? null);

export function clearError(): void {
  errorBanner.value = null;
}

export function setNotice(message: string | null): void {
  noticeBanner.value = message;
}

export function saveListPosition(scrollTop: number, filter?: string): void {
  const view = activeView.peek();
  savedListScroll.value = { ...savedListScroll.peek(), [view]: scrollTop };
  if (filter !== undefined) listFilter.value = { ...listFilter.peek(), [view]: filter };
}

export function closeMobileDetail(): number {
  mobileShowingDetail.value = false;
  return savedListScroll.peek()[activeView.peek()] ?? 0;
}

export function navigateTo(view: AppView, selection?: string): void {
  batch(() => {
    activeView.value = view;
    mobileShowingDetail.value = false;
    if (selection === undefined) return;
    if (view === 'chats') void selectChat(selection);
    if (view === 'board') void selectTask(selection);
    if (view === 'inbox') {
      focusDecisionRef.value = selection;
      mobileShowingDetail.value = true;
    }
  });
}

let sessionVersion = 0;
let actionsInFlight = 0;
let stopStream: (() => void) | undefined;
let refreshTimer: ReturnType<typeof setTimeout> | undefined;
const refreshQueue = new Map<string, () => Promise<unknown>>();
const latestRead = new Map<string, symbol>();

// Task detail, task messages, and task instructions share `taskJobs`, `taskInstructions`, and
// `taskOverlapByWorker`. Each task selection starts a new epoch and every request/write takes a monotonic
// sequence ticket; `commitTaskData` is the single writer so stale out-of-order responses never overwrite newer state.
let taskEpoch = 0;
let taskDataSeq = 0;
const taskDataApplied = { jobs: 0, instructions: 0, overlap: 0 };

interface TaskDataUpdate {
  readonly jobs?: readonly JobRecord[];
  readonly instructions?: readonly InstructionRecord[];
  readonly overlapFiles?: readonly string[];
  readonly overlapByWorker?: Readonly<Record<string, readonly string[]>>;
}

function commitTaskData(taskRef: string, epoch: number, seq: number, data: TaskDataUpdate): void {
  if (epoch !== taskEpoch || selectedTaskRef.peek() !== taskRef) return;
  batch(() => {
    if (data.jobs !== undefined && seq > taskDataApplied.jobs) {
      taskDataApplied.jobs = seq;
      taskJobs.value = data.jobs;
    }
    if (data.instructions !== undefined && seq > taskDataApplied.instructions) {
      taskDataApplied.instructions = seq;
      taskInstructions.value = data.instructions;
    }
    if ((data.overlapByWorker !== undefined || data.overlapFiles !== undefined) && seq > taskDataApplied.overlap) {
      taskDataApplied.overlap = seq;
      if (data.overlapByWorker !== undefined) taskOverlapByWorker.value = data.overlapByWorker;
      if (data.overlapFiles !== undefined) taskOverlapFiles.value = data.overlapFiles;
    }
  });
}

function resetTaskDetails(): void {
  taskEpoch++;
  latestRead.delete('taskDetail');
  latestRead.delete('taskMessages');
  latestRead.delete('taskDiff');
  taskDataApplied.jobs = 0;
  taskDataApplied.instructions = 0;
  taskDataApplied.overlap = 0;
  taskActivity.value = [];
  taskInstructions.value = [];
  taskDiff.value = null;
  taskCandidateRepoPath.value = null;
  taskSpend.value = null;
  taskWorkers.value = [];
  taskLeadWorker.value = null;
  taskJobs.value = [];
  taskChecks.value = [];
  taskOverlapFiles.value = [];
  taskOverlapByWorker.value = {};
  taskMessages.value = [];
  closeTaskWorker();
}

/** Remembers an instruction sent during this session so it shows before the next persisted refresh. */
export function recordTaskInstruction(taskRef: string, instruction: InstructionRecord): void {
  const log = taskInstructionLog.peek();
  taskInstructionLog.value = {
    ...log,
    [taskRef]: [...(log[taskRef] ?? []).filter((record) => record.instructionRef !== instruction.instructionRef), instruction],
  };
}

function setTaskActiveTurn(taskRef: string, turnRef: string | null): void {
  const current = taskActiveTurns.peek();
  if (turnRef) {
    if (current[taskRef] === turnRef) return;
    taskActiveTurns.value = { ...current, [taskRef]: turnRef };
    return;
  }
  if (!Object.hasOwn(current, taskRef)) return;
  const next = { ...current };
  delete next[taskRef];
  taskActiveTurns.value = next;
}

export function activeTaskTurnRef(taskRef: string): string | null {
  const task = tasks.value.find((record) => record.taskRef === taskRef);
  if (task && task.status !== 'running') return null;
  return task?.activeTurnRef ?? taskActiveTurns.value[taskRef] ?? null;
}

const SNAPSHOT_FAILED_BANNER = 'Live updates could not reload after a gap. Use Reconnect to refresh.';

export function markSnapshotHydrationFailed(attempts = snapshotRetryCount.peek() + 1, exhausted = attempts >= MAX_SNAPSHOT_RETRIES): void {
  batch(() => {
    snapshotRequiredFailed.value = true;
    snapshotRetryCount.value = attempts;
    if (exhausted && !errorBanner.peek()) errorBanner.value = SNAPSHOT_FAILED_BANNER;
  });
}

export function markSnapshotHydrationSucceeded(): void {
  batch(() => {
    snapshotRequiredFailed.value = false;
    snapshotRetryCount.value = 0;
    if (errorBanner.peek() === SNAPSHOT_FAILED_BANNER) errorBanner.value = null;
  });
}

export function resetSnapshotHydrationState(): void {
  batch(() => {
    snapshotRequiredFailed.value = false;
    snapshotRetryCount.value = 0;
  });
}

function resetOwnerState(): void {
  sessionVersion++;
  actionsInFlight = 0;
  stopStream?.();
  stopStream = undefined;
  clearTimeout(refreshTimer);
  refreshTimer = undefined;
  refreshQueue.clear();
  latestRead.clear();

  batch(() => {
    lastEventSeq.value = 0;
    resetSnapshotHydrationState();
    taskInstructionLog.value = {};
    taskActiveTurns.value = {};
    taskOverlapByWorker.value = {};
    loading.value = false;
    clearError();
    setNotice(null);
    projects.value = [];
    chats.value = [];
    selectedChatRef.value = null;
    chatMessages.value = [];
    chatTurns.value = [];
    chatInstructions.value = [];
    tasks.value = [];
    selectedTaskRef.value = null;
    resetTaskDetails();
    decisions.value = [];
    notifications.value = [];
    settings.value = null;
    roleDefaults.value = null;
    skills.value = [];
    jobs.value = [];
    passkeys.value = [];
    secrets.value = [];
    focusDecisionRef.value = null;
    mobileShowingDetail.value = false;
    savedListScroll.value = {};
    listFilter.value = {};
    boardProjectFilter.value = null;
    boardShowCancelled.value = false;
    chatSearch.value = '';
    chatModelNotices.value = {};
  });
}

function updateAuthStatus(status: AuthStatus): void {
  const previous = authStatus.peek();
  batch(() => {
    if (previous?.session?.id !== status.session?.id || Boolean(previous?.authenticated) !== status.authenticated) {
      resetOwnerState();
    }
    authStatus.value = status;
  });
}

function isStreamAuthError(error: unknown): boolean {
  return error instanceof ApiError && (
    error.status === 401 ||
    error.code === 'enrollment_required' ||
    error.code === 'auth_required' ||
    (error.status === 403 && error.code !== 'reauth_required' && error.code !== 'grant_denied')
  );
}

function reportError(error: unknown): void {
  if (error instanceof ApiError && error.code === 'enrollment_required') {
    stopLiveUpdates();
    updateAuthStatus({ enrolled: false, authenticated: false });
    return;
  }
  if (error instanceof ApiError && (error.code === 'auth_required' || error.status === 401)) {
    stopLiveUpdates();
    updateAuthStatus({ enrolled: true, authenticated: false });
    return;
  }
  if (error instanceof ApiError && error.status === 403 && error.code !== 'reauth_required' && error.code !== 'grant_denied') {
    stopLiveUpdates();
  }
  errorBanner.value = error instanceof Error ? error.message : String(error);
}

async function perform<T>(
  request: () => Promise<T>,
  commit?: (result: T) => void,
  handleError?: (error: unknown) => boolean,
): Promise<T | undefined> {
  const session = sessionVersion;
  actionsInFlight++;
  loading.value = true;
  clearError();
  try {
    const result = await request();
    if (session !== sessionVersion) return undefined;
    if (commit) batch(() => commit(result));
    return result;
  } catch (error) {
    if (session === sessionVersion && !handleError?.(error)) reportError(error);
    return undefined;
  } finally {
    if (session === sessionVersion) loading.value = --actionsInFlight > 0;
  }
}

type RefreshResult = 'ok' | 'retryable_error' | 'auth_error';

async function refresh<T>(
  key: string,
  request: () => Promise<T>,
  commit: (result: T) => void,
  onError: (error: unknown) => void = reportError,
): Promise<RefreshResult> {
  const read = Symbol(key);
  latestRead.set(key, read);
  try {
    const result = await request();
    if (latestRead.get(key) === read) batch(() => commit(result));
    return 'ok';
  } catch (error) {
    if (latestRead.get(key) === read) onError(error);
    return isStreamAuthError(error) ? 'auth_error' : 'retryable_error';
  } finally {
    if (latestRead.get(key) === read) latestRead.delete(key);
  }
}

export const refreshProjects = () => refresh('projects', api.listProjects, (result) => {
  projects.value = result.projects;
});
export const refreshChats = () => refresh('chats', () => api.listChats(true), (result) => {
  chats.value = result.chats.toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt));
});
export const refreshTasks = () => refresh('tasks', api.listTasks, (result) => {
  tasks.value = result.tasks;
});
export const refreshDecisions = () => refresh('decisions', api.listDecisions, (result) => {
  decisions.value = result.decisions;
});
export const refreshNotifications = () => refresh('notifications', api.listNotifications, (result) => {
  notifications.value = result.notifications;
});
export const refreshSettings = () => refresh('settings', api.getSettings, (result) => {
  settings.value = result;
});
export const refreshSystem = () => refresh('system', api.getSystem, (result) => {
  systemStatus.value = result.system;
});

/**
 * Runs an action on the code Neul runs from. Those need a recent passkey check: when the server asks for one, the owner
 * verifies and the action runs once more.
 */
export async function runSystemAction<T>(action: () => Promise<T>): Promise<T | undefined> {
  let needsReauth = false;
  const first = await perform(action, undefined, (error) => {
    needsReauth = error instanceof ApiError && error.status === 403 && error.code === 'reauth_required';
    return needsReauth;
  });
  if (first !== undefined || !needsReauth) return first;
  if (!(await reauthenticate())) return undefined;
  return perform(action);
}

export const refreshRules = () => refresh('rules', api.listRules, (result) => {
  ownerRules.value = result.rules;
});
export const updateRule = (ruleRef: string, patch: Parameters<typeof api.updateRule>[1]) =>
  performAndRefresh(() => api.updateRule(ruleRef, patch), refreshRules);
export const refreshBudgets = () => refresh('budgets', api.getBudgets, (result) => {
  budgetStatus.value = result.budgets;
});
export const updateBudgets = (patch: Parameters<typeof api.updateBudgets>[0]) =>
  perform(() => api.updateBudgets(patch), (result) => {
    budgetStatus.value = result.budgets;
  });
export const refreshRoleDefaults = () => refresh('roleDefaults', api.getRoleDefaults, (result) => {
  roleDefaults.value = result;
});
export const refreshSkills = () => refresh('skills', api.listSkills, (result) => {
  skills.value = result.skills;
});
export const refreshJobs = () => refresh('jobs', api.listJobs, (result) => {
  jobs.value = result.jobs;
});
export const refreshPasskeys = () => refresh('passkeys', api.listPasskeys, (result) => {
  passkeys.value = result.passkeys;
});
export const refreshSecrets = () => refresh('secrets', api.listSecrets, (result) => {
  secrets.value = result.secrets;
});

function upsertChat(chat: ChatRecord): void {
  const existing = chats.peek().find((record) => record.chatRef === chat.chatRef);
  if (existing && existing.updatedAt > chat.updatedAt) return;
  chats.value = [chat, ...chats.peek().filter((record) => record.chatRef !== chat.chatRef)]
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

function upsertTask(task: TaskRecord): void {
  const existing = tasks.peek().find((record) => record.taskRef === task.taskRef);
  if (existing && existing.updatedAt > task.updatedAt) return;
  tasks.value = [task, ...tasks.peek().filter((record) => record.taskRef !== task.taskRef)];
  if (task.status !== 'running') setTaskActiveTurn(task.taskRef, null);
  else if (task.activeTurnRef) setTaskActiveTurn(task.taskRef, task.activeTurnRef);
}

export async function refreshChatDetail(ref = selectedChatRef.peek()): Promise<RefreshResult> {
  if (!ref) return 'ok';
  return refresh('chatDetail', () => api.listChatMessages(ref), ({ chat, messages, turns, instructions }) => {
    if (selectedChatRef.peek() !== ref) return;
    upsertChat(chat);
    chatMessages.value = messages;
    chatTurns.value = turns;
    chatInstructions.value = instructions;
  });
}

export async function refreshTaskDiff(ref = selectedTaskRef.peek()): Promise<RefreshResult> {
  if (!ref) return 'ok';
  return refresh('taskDiff', () => api.getTaskDiff(ref), ({ diff }) => {
    if (selectedTaskRef.peek() === ref) taskDiff.value = diff;
  });
}

export async function refreshTaskDetail(ref = selectedTaskRef.peek()): Promise<RefreshResult> {
  if (!ref) {
    batch(resetTaskDetails);
    return 'ok';
  }
  const epoch = taskEpoch;
  const seq = ++taskDataSeq;
  let workerRefresh: Promise<unknown> | undefined;
  const outcome = await refresh('taskDetail', () => api.getTask(ref), (detail) => {
    if (epoch !== taskEpoch || selectedTaskRef.peek() !== ref) return;
    upsertTask(detail.task);
    if (detail.activeTurnRef !== undefined) setTaskActiveTurn(ref, detail.activeTurnRef);
    else if (detail.task.activeTurnRef !== undefined) setTaskActiveTurn(ref, detail.task.activeTurnRef);
    taskActivity.value = detail.activity;
    taskCandidateRepoPath.value = detail.candidateRepoPath ?? null;
    taskSpend.value = detail.spend ?? null;
    taskLeadWorker.value = detail.leadWorker ?? null;
    taskWorkers.value = detail.workers;
    taskChecks.value = detail.checks ?? [];
    commitTaskData(ref, epoch, seq, {
      jobs: detail.jobs,
      ...(detail.instructions ? { instructions: detail.instructions } : {}),
      overlapFiles: detail.overlapFiles ?? [],
      overlapByWorker: detail.overlapByWorker ?? {},
    });

    const workerRef = selectedWorkerRef.peek();
    if (workerRef && (detail.leadWorker?.workerRef === workerRef || detail.workers.some((worker) => worker.workerRef === workerRef))) {
      workerRefresh = refreshTaskWorkerDetail(ref, workerRef);
    }
  });
  await workerRefresh;
  return outcome;
}

export async function refreshTaskMessages(ref = selectedTaskRef.peek()): Promise<RefreshResult> {
  if (!ref) return 'ok';
  const epoch = taskEpoch;
  const seq = ++taskDataSeq;
  return refresh('taskMessages', () => api.listTaskMessages(ref), ({ task, messages, instructions, jobs }) => {
    if (epoch !== taskEpoch || selectedTaskRef.peek() !== ref) return;
    upsertTask(task);
    taskMessages.value = messages;
    commitTaskData(ref, epoch, seq, { instructions, jobs });
  });
}

function refreshTaskWorkerDetail(taskRef: string, workerRef: string): Promise<RefreshResult> {
  const isSelected = () => selectedTaskRef.peek() === taskRef && selectedWorkerRef.peek() === workerRef;
  return refresh('taskWorkerDetail', () => api.getTaskWorkerDetail(taskRef, workerRef), (detail) => {
    if (!isSelected()) return;
    selectedWorkerDetail.value = detail;
    selectedWorkerLoading.value = false;
  }, (error) => {
    if (!isSelected() || !selectedWorkerLoading.peek()) return;
    selectedWorkerLoading.value = false;
    reportError(error);
  });
}

export async function selectTaskWorker(taskRef: string, workerRef: string): Promise<void> {
  if (selectedTaskRef.peek() !== taskRef) return;
  batch(() => {
    if (selectedWorkerRef.peek() !== workerRef) selectedWorkerDetail.value = null;
    selectedWorkerRef.value = workerRef;
    selectedWorkerLoading.value = true;
  });
  await refreshTaskWorkerDetail(taskRef, workerRef);
}

export function closeTaskWorker(): void {
  latestRead.delete('taskWorkerDetail');
  batch(() => {
    selectedWorkerRef.value = null;
    selectedWorkerDetail.value = null;
    selectedWorkerLoading.value = false;
  });
}

export async function selectChat(ref: string): Promise<void> {
  batch(() => {
    if (selectedChatRef.peek() !== ref) {
      chatMessages.value = [];
      chatTurns.value = [];
      chatInstructions.value = [];
    }
    selectedChatRef.value = ref;
    mobileShowingDetail.value = true;
  });
  await refreshChatDetail(ref);
}

export async function selectTask(ref: string): Promise<void> {
  batch(() => {
    if (selectedTaskRef.peek() !== ref) resetTaskDetails();
    selectedTaskRef.value = ref;
    mobileShowingDetail.value = true;
  });
  await Promise.all([refreshTaskDetail(ref), refreshTaskMessages(ref), refreshTaskDiff(ref)]);
}

export async function refreshAll(): Promise<SnapshotReloadOutcome> {
  const results = await Promise.all([
    refreshProjects(), refreshChats(), refreshTasks(), refreshDecisions(), refreshNotifications(),
    refreshSettings(), refreshRoleDefaults(), refreshSkills(), refreshJobs(), refreshPasskeys(), refreshSecrets(),
    refreshBudgets(), refreshRules(), ...(activeView.peek() === 'settings' ? [refreshSystem()] : []), refreshChatDetail(), refreshTaskDetail(), refreshTaskMessages(), refreshTaskDiff(),
  ]);
  if (results.includes('auth_error')) return 'auth_error';
  if (results.includes('retryable_error')) return 'retryable_error';
  return 'ok';
}

function scheduleRefresh(key: string, run: () => Promise<unknown>): void {
  refreshQueue.set(key, run);
  if (refreshTimer !== undefined) return;
  refreshTimer = setTimeout(() => {
    const scheduled = [...refreshQueue.values()];
    refreshQueue.clear();
    refreshTimer = undefined;
    for (const refreshResource of scheduled) void refreshResource();
  }, 30);
}

export function applySseEvent(event: EventRecord): void {
  const { ref, type } = event;
  const taskEvent = type.startsWith('task.');
  const decisionEvent = type.startsWith('decision.');
  const jobEvent = type.startsWith('job.');
  const taskStateEvent = type.startsWith('task.check_') || type.startsWith('impl.') || type.startsWith('critic.');
  const workerEvent = taskStateEvent || type.startsWith('worker.');
  const sessionEvent = type.startsWith('turn.') || type.startsWith('instruction.') || type.startsWith('command.');
  const data = event.data && typeof event.data === 'object' ? event.data as Record<string, unknown> : {};
  const subject = decisionEvent ? data.subjectRef ?? data.scope : ref;
  if (ref.startsWith('task:') && event.commandId?.startsWith('turn:')) {
    if ((type === 'command.recorded' && data.type === 'task.turn') || type === 'command.dispatched') {
      setTaskActiveTurn(ref, event.commandId);
    } else if ((type === 'command.completed' || type === 'command.failed') && taskActiveTurns.peek()[ref] === event.commandId) {
      setTaskActiveTurn(ref, null);
    }
  }
  if (type.startsWith('project.')) {
    scheduleRefresh('projects', refreshProjects);
    // Registering (or removing) Neul's own repository changes what the update panel can show.
    if (activeView.peek() === 'settings') scheduleRefresh('system', refreshSystem);
  }
  if (type.startsWith('chat.') || (ref.startsWith('chat:') && type.startsWith('turn.'))) {
    scheduleRefresh('chats', refreshChats);
  }
  if (taskStateEvent || (taskEvent && type !== 'task.activity')) scheduleRefresh('tasks', refreshTasks);
  if (jobEvent) scheduleRefresh('jobs', refreshJobs);
  if (decisionEvent) {
    scheduleRefresh('decisions', refreshDecisions);
    // A reached, raised or waited-out cap changes the spend snapshot without a settings event.
    if (data.kind === 'budget_cap' || type === 'decision.resolved') scheduleRefresh('budgets', refreshBudgets);
    scheduleRefresh('notifications', refreshNotifications);
    if (typeof subject === 'string' && subject.startsWith('task:')) scheduleRefresh('tasks', refreshTasks);
  }
  if (type.startsWith('notification.')) scheduleRefresh('notifications', refreshNotifications);
  if (type.startsWith('rule.')) scheduleRefresh('rules', refreshRules);
  // A delivered self-change is a new pending update; the check reads Git, so only while Settings is open.
  // Only a change to a task of Neul's own project can bring a new update (a delivered self-change).
  const selfProjectRef = systemStatus.peek()?.selfProjectRef;
  const selfTaskEvent = type === 'task.updated' && selfProjectRef !== null && selfProjectRef !== undefined &&
    data.projectRef === selfProjectRef;
  if (type.startsWith('system.') || (selfTaskEvent && activeView.peek() === 'settings')) scheduleRefresh('system', refreshSystem);
  if (type.startsWith('settings.')) {
    scheduleRefresh('settings', refreshSettings);
    scheduleRefresh('budgets', refreshBudgets);
    scheduleRefresh('roleDefaults', refreshRoleDefaults);
    scheduleRefresh('secrets', refreshSecrets);
  }
  if (type.startsWith('auth.passkey.') || type.startsWith('auth.session.')) {
    scheduleRefresh('passkeys', refreshPasskeys);
  }

  const matchesScope = (selection: string) =>
    subject === selection || data.taskRef === selection || data.scope === selection || data.scopeRef === selection;
  const matchesJob = (selection: string) => jobEvent && (ref === selection || data.scopeRef === selection);
  const chatRef = selectedChatRef.peek();
  const taskRef = selectedTaskRef.peek();
  if (chatRef && ((subject === chatRef && (type.startsWith('chat.') || sessionEvent || decisionEvent))
    || (workerEvent && matchesScope(chatRef)) || matchesJob(chatRef))) {
    scheduleRefresh('chatDetail', refreshChatDetail);
  }
  const taskChanged = taskRef && ((subject === taskRef && (taskEvent || sessionEvent || decisionEvent))
    || (workerEvent && matchesScope(taskRef)));
  if (taskRef && (taskChanged || matchesJob(taskRef))) {
    scheduleRefresh('taskDetail', refreshTaskDetail);
    scheduleRefresh('taskMessages', refreshTaskMessages);
    if (taskChanged) scheduleRefresh('taskDiff', refreshTaskDiff);
  }
}

export function stopLiveUpdates(): void {
  stopStream?.();
  stopStream = undefined;
}

export function startLiveUpdates(): () => void {
  stopLiveUpdates();
  const needsRecovery = snapshotRequiredFailed.peek();
  const session = sessionVersion;
  const stop = startSseStream({
    onEvent: applySseEvent,
    maxSnapshotRetries: MAX_SNAPSHOT_RETRIES,
    async onSnapshotRequired(signal) {
      if (signal.aborted || session !== sessionVersion) return 'auth_error';
      const outcome = await refreshAll();
      if (signal.aborted || session !== sessionVersion) return 'auth_error';
      return outcome;
    },
    onSnapshotFailed(attempts, exhausted) {
      markSnapshotHydrationFailed(attempts, exhausted);
    },
    onSnapshotRecovered() {
      markSnapshotHydrationSucceeded();
    },
    async onConnectionIssue(signal) {
      try {
        const status = await api.getAuthStatus(signal);
        if (signal.aborted) return true;
        if (!status.authenticated) {
          updateAuthStatus({ enrolled: status.enrolled, authenticated: false });
          return false;
        }
        return true;
      } catch (error) {
        if (signal.aborted) return true;
        if (error instanceof ApiError) {
          if (error.code === 'enrollment_required') {
            updateAuthStatus({ enrolled: false, authenticated: false });
            return false;
          }
          if (error.status === 401 || error.code === 'auth_required') {
            updateAuthStatus({ enrolled: true, authenticated: false });
            return false;
          }
          if (error.status === 403) {
            errorBanner.value = error.message;
            return false;
          }
        }
        return true;
      }
    },
  });
  stopStream = stop;
  if (needsRecovery) {
    void refreshAll().then((outcome) => {
      if (session !== sessionVersion || stopStream !== stop) return;
      if (outcome === 'ok') markSnapshotHydrationSucceeded();
      else if (outcome === 'auth_error') stopLiveUpdates();
      else {
        markSnapshotHydrationFailed(MAX_SNAPSHOT_RETRIES, true);
        stopLiveUpdates();
      }
    });
  }
  return () => {
    stop();
    if (stopStream === stop) stopStream = undefined;
  };
}

async function loadAuthenticatedApp(): Promise<void> {
  if (!stopStream) startLiveUpdates();
  await perform(refreshAll);
}

export async function initialize() {
  const status = await perform(api.getAuthStatus, updateAuthStatus);
  if (status?.authenticated) await loadAuthenticatedApp();
  return authStatus.peek();
}

export async function enrollPasskey(token: string, label?: string) {
  const result = await perform(async () => {
    const { challengeId, options } = await api.enrollOptions(token);
    const credential = await createPasskeyCredential(options);
    return api.enrollVerify(token, challengeId, credential, label);
  }, ({ session }) => updateAuthStatus({ enrolled: true, authenticated: true, session }));
  if (result) {
    if (typeof window !== 'undefined') {
      window.history.replaceState(window.history.state, '', '/' + activeView.peek());
    }
    await loadAuthenticatedApp();
  }
  return result;
}

export async function login() {
  const result = await perform(async () => {
    const { challengeId, options } = await api.loginOptions();
    const credential = await getPasskeyAssertion(options);
    return api.loginVerify(challengeId, credential);
  }, ({ session }) => updateAuthStatus({ enrolled: true, authenticated: true, session }));
  if (result) await loadAuthenticatedApp();
  return result;
}

export const logout = () => perform(api.logout, () => updateAuthStatus({ enrolled: true, authenticated: false }));

export const reauthenticate = () => perform(async () => {
  const { challengeId, options } = await api.reauthOptions();
  const credential = await getPasskeyAssertion(options);
  return api.reauthVerify(challengeId, credential);
}, ({ session }) => updateAuthStatus({ enrolled: true, authenticated: true, session }));

export const createEnrollmentLink = (body?: Parameters<typeof api.createEnrollmentLink>[0]) =>
  perform(() => api.createEnrollmentLink(body));

export async function revokePasskey(id: string) {
  const result = await perform(() => api.revokePasskey(id), ({ selfRevoked }) => {
    if (selfRevoked) updateAuthStatus({ enrolled: true, authenticated: false });
  });
  if (result && !result.selfRevoked) await refreshPasskeys();
  return result;
}

export async function createChat(body?: Parameters<typeof api.createChat>[0]) {
  const result = await perform(() => api.createChat(body), ({ chat }) => upsertChat(chat));
  if (result) navigateTo('chats', result.chat.chatRef);
  return result;
}

export function dismissChatModelNotice(ref: string): void {
  const notices = chatModelNotices.peek();
  if (!(ref in notices)) return;
  const rest = { ...notices };
  delete rest[ref];
  chatModelNotices.value = rest;
}

/** Canonical refs (`<kind>:<id>` under the kernel's ID rules) written into draft text. */
const DRAFT_REF_PATTERN = new RegExp(
  '(?<![\\w:/-])(?:(?:chat|task|worker|job|artifact|decision):' +
    '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|project:[a-z0-9][a-z0-9-]{0,62})(?![\\w:-])',
  'g',
);

/** The distinct canonical refs mentioned in `texts`, sorted, so a draft's tier inputs only change when its refs do. */
export function canonicalRefsIn(...texts: readonly string[]): string[] {
  const found = new Set<string>();
  for (const text of texts) for (const match of text.matchAll(DRAFT_REF_PATTERN)) found.add(match[0]);
  return [...found].sort();
}

/**
 * The readiness of a task draft at its effective tier. Unlike the store actions it leaves the error banner alone: the
 * caller shows a failure inline and keeps its own stale-response guard.
 */
export async function fetchProjectReadiness(
  projectRef: string,
  query: Parameters<typeof api.getProjectReadiness>[1] = {},
): Promise<ProjectReadinessSummary> {
  return (await api.getProjectReadiness(projectRef, query)).readiness;
}

/**
 * The model a replacement chat for `notice` starts on, so it never inherits the default that just failed: the first
 * eligible alternative the tier check offered, else the first model the settings list as eligible for `tier` (read
 * fresh, since the check itself may have failed), else Automatic (`null`), which picks any eligible model there is.
 */
export async function replacementChatModel(notice: ChatModelNotice, tier: PrivacyTier): Promise<ModelRef | null> {
  const toRef = (option: { readonly provider: string; readonly modelId: string }): ModelRef =>
    ({ provider: option.provider, modelId: option.modelId });
  const alternative = notice.compatibility?.alternatives[0];
  if (alternative) return toRef(alternative);
  let view = settings.peek();
  try {
    view = await api.getSettings();
    settings.value = view;
  } catch {
    // Fall back to the settings already loaded.
  }
  const eligible = view?.eligibleModels[tier][0];
  return eligible ? toRef(eligible) : null;
}

/** Starts a chat replacing `ref` on an eligible model; the notice stays until the new chat exists. */
export async function startReplacementChat(ref: string, tier: PrivacyTier, notice: ChatModelNotice) {
  const model = await replacementChatModel(notice, tier);
  const created = await createChat({ privacyTier: tier, model });
  if (created) dismissChatModelNotice(ref);
  return created;
}

export const updateChat = (ref: string, body: Parameters<typeof api.updateChat>[1]) =>
  perform(() => api.updateChat(ref, body), ({ chat }) => {
    upsertChat(chat);
    // The host refuses a model that does not qualify for the chat's tier, so a saved model choice resolves the notice.
    if (body.model !== undefined) dismissChatModelNotice(ref);
  });

/** Applies a committed chat tier raise: shows the model mismatch notice when the chat's model no longer qualifies. */
function applyChatTierRaise({ chat, modelCompatibility, modelCompatibilityError }: RaiseChatTierResponse): void {
  upsertChat(chat);
  if (modelCompatibilityError !== undefined || (modelCompatibility !== null && !modelCompatibility.eligible)) {
    chatModelNotices.value = {
      ...chatModelNotices.peek(),
      [chat.chatRef]: {
        compatibility: modelCompatibility,
        ...(modelCompatibilityError !== undefined ? { error: modelCompatibilityError } : {}),
      },
    };
  } else {
    dismissChatModelNotice(chat.chatRef);
  }
}

export const raiseChatTier = (ref: string, tier: ChatRecord['privacyTier']) =>
  perform(() => api.raiseChatTier(ref, tier), applyChatTierRaise);

export async function sendChatMessage(ref: string, input: Parameters<typeof api.sendChatMessage>[1]) {
  const result = await perform(() => api.sendChatMessage(ref, input), ({ chat, ok, error }) => {
    upsertChat(chat);
    if (!ok) errorBanner.value = error ?? 'Message could not be delivered.';
  });
  if (result && selectedChatRef.peek() === ref) await refreshChatDetail(ref);
  return result;
}

export async function cancelChatInstruction(ref: string, instructionRef: string) {
  const result = await perform(() => api.cancelChatInstruction(ref, instructionRef));
  if (result && selectedChatRef.peek() === ref) await refreshChatDetail(ref);
  return result;
}

export async function createTask(input: Parameters<typeof api.createTask>[0]) {
  const result = await perform(() => api.createTask(input), (response) => {
    if (response.kind !== 'created') return;
    upsertTask(response.task);
    if (response.chatTierRaise) applyChatTierRaise(response.chatTierRaise);
  });
  return result;
}

async function changeTask(action: () => Promise<{ task: TaskRecord }>) {
  const result = await perform(action, ({ task }) => upsertTask(task));
  if (result && selectedTaskRef.peek() === result.task.taskRef) {
    await Promise.all([refreshTaskDetail(), refreshTaskDiff()]);
  }
  return result;
}

export const pauseTask = (ref: string) => changeTask(() => api.pauseTask(ref));
export const resumeTask = (ref: string, body?: Parameters<typeof api.resumeTask>[1]) =>
  changeTask(() => api.resumeTask(ref, body));
export const completeTask = (ref: string, body?: Parameters<typeof api.completeTask>[1]) =>
  changeTask(() => api.completeTask(ref, body));
export const cancelTask = (ref: string, body?: Parameters<typeof api.cancelTask>[1]) =>
  changeTask(() => api.cancelTask(ref, body));

export async function runTaskCheck(taskRef: string) {
  const result = await perform(() => api.runTaskCheck(taskRef), ({ task }) => upsertTask(task));
  if (result) await Promise.all([refreshTasks(), refreshTaskDetail(), refreshDecisions()]);
  return result;
}

export async function cancelJob(jobRef: string, reason?: string) {
  const result = await perform(() => api.cancelJob(jobRef, reason));
  if (!result) return result;

  const { scopeRef } = result.job;
  const pending: Promise<unknown>[] = [refreshJobs()];
  if (selectedChatRef.peek() === scopeRef) pending.push(refreshChatDetail(scopeRef));
  if (selectedTaskRef.peek() === scopeRef) pending.push(refreshTaskDetail(scopeRef), refreshTaskMessages(scopeRef));
  await Promise.all(pending);
  return result;
}

export async function instructTask(ref: string, body: Parameters<typeof api.instructTask>[1]) {
  const result = await perform(() => api.instructTask(ref, body), ({ instruction }) => {
    if (!instruction || selectedTaskRef.peek() !== ref) return;
    commitTaskData(ref, taskEpoch, ++taskDataSeq, {
      instructions: [
        ...taskInstructions.peek().filter((record) => record.instructionRef !== instruction.instructionRef),
        instruction,
      ],
    });
  });
  if (result && selectedTaskRef.peek() === ref) await refreshTaskDetail(ref);
  return result;
}

export async function resolveDecision(
  ref: string,
  body: Parameters<typeof api.resolveDecision>[1],
  handleError?: (error: unknown) => boolean,
) {
  const result = await perform(() => api.resolveDecision(ref, body), ({ decision }) => {
    decisions.value = decisions.peek().map((record) => record.ref === ref ? decision : record);
  }, handleError);
  if (result) await Promise.all([refreshDecisions(), refreshNotifications()]);
  return result;
}

export const markNotificationRead = (ref: string) => perform(() => api.markNotificationRead(ref), ({ notification }) => {
  notifications.value = notifications.peek().map((record) => record.notificationRef === ref ? notification : record);
});

export function openNotification(notification: NotificationRecord): void {
  if (notification.ref.startsWith('decision:')) navigateTo('inbox', notification.ref);
  if (notification.ref.startsWith('task:')) navigateTo('board', notification.ref);
  if (notification.ref.startsWith('chat:')) navigateTo('chats', notification.ref);
  if (notification.status === 'unread') void markNotificationRead(notification.notificationRef);
}

async function performAndRefresh<T>(action: () => Promise<T>, refreshResource: () => Promise<unknown>) {
  const result = await perform(action);
  if (result !== undefined) await refreshResource();
  return result;
}

async function refreshSettingsAndSecrets(): Promise<void> {
  await Promise.all([refreshSettings(), refreshSecrets()]);
}

async function refreshSettingsAndRoleDefaults(): Promise<void> {
  await Promise.all([refreshSettings(), refreshRoleDefaults()]);
}

export const registerProject = (body: Parameters<typeof api.registerProject>[0]) =>
  performAndRefresh(() => api.registerProject(body), refreshProjects);
export const syncProject = (ref: string) => performAndRefresh(() => api.syncProject(ref), refreshProjects);

export async function updateProject(projectRef: string, input: UpdateProjectInput) {
  const previousProjects = projects.peek();
  const result = await perform(() => api.updateProject(projectRef, input));
  if (!result) return result;

  const { project } = result;
  const previous = previousProjects.find((record) => record.projectRef === project.projectRef);
  const affectsTasks = previous
    ? previous.deliveryMode !== project.deliveryMode || previous.isSelfRepo !== project.isSelfRepo
    : input.deliveryMode !== undefined || input.isSelfRepo !== undefined;
  await Promise.all([refreshProjects(), affectsTasks ? refreshTasks() : undefined]);
  return result;
}

export const configureProvider = (id: string, body: Parameters<typeof api.configureProvider>[1]) =>
  performAndRefresh(() => api.configureProvider(id, body), refreshSettingsAndSecrets);
export const deleteProviderKey = (id: string) =>
  performAndRefresh(() => api.deleteProviderKey(id), refreshSettingsAndSecrets);
export const updateDefaults = (body: Parameters<typeof api.updateDefaults>[0]) =>
  performAndRefresh(() => api.updateDefaults(body), refreshSettings);
export const updateRoleDefaults = (patch: RoleDefaultsPatch) =>
  performAndRefresh(() => api.updateRoleDefaults(patch), refreshSettingsAndRoleDefaults);
export const updateRoleDefault = (role: WorkerRole, patch: Partial<RoleSettingsRecord>) =>
  performAndRefresh(() => api.updateRoleDefault(role, patch), refreshSettingsAndRoleDefaults);
export const setSecret = (name: string, body: Parameters<typeof api.setSecret>[1]) =>
  performAndRefresh(() => api.setSecret(name, body), refreshSettingsAndSecrets);
export const deleteSecret = (name: string) =>
  performAndRefresh(() => api.deleteSecret(name), refreshSettingsAndSecrets);
