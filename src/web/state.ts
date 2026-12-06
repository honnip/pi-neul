import { batch, computed, effect, signal } from '@preact/signals';
import {
  api,
  ApiError,
  type AuthStatus,
  type ChatRecord,
  type DecisionRecord,
  type EventRecord,
  type InstructionRecord,
  type NormalizedChatMessage,
  type NotificationRecord,
  type PasskeyRecord,
  type ProjectRecord,
  type SecretMeta,
  type SettingsView,
  type TaskActivityRecord,
  type TaskDiff,
  type TaskRecord,
  type TurnRecord,
} from './api.ts';
import { lastEventSeq, startSseStream } from './sse.ts';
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
export const taskDiff = signal<TaskDiff | null>(null);
export const decisions = signal<readonly DecisionRecord[]>([]);
export const notifications = signal<readonly NotificationRecord[]>([]);
export const settings = signal<SettingsView | null>(null);
export const passkeys = signal<readonly PasskeyRecord[]>([]);
export const secrets = signal<readonly SecretMeta[]>([]);
export const focusDecisionRef = signal<string | null>(null);
export const boardProjectFilter = signal<string | null>(null);
export const boardShowCancelled = signal(false);
export const chatSearch = signal('');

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
    taskActivity.value = [];
    taskInstructions.value = [];
    taskDiff.value = null;
    decisions.value = [];
    notifications.value = [];
    settings.value = null;
    passkeys.value = [];
    secrets.value = [];
    focusDecisionRef.value = null;
    mobileShowingDetail.value = false;
    savedListScroll.value = {};
    listFilter.value = {};
    boardProjectFilter.value = null;
    boardShowCancelled.value = false;
    chatSearch.value = '';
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

function reportError(error: unknown): void {
  if (error instanceof ApiError && error.code === 'enrollment_required') {
    updateAuthStatus({ enrolled: false, authenticated: false });
    return;
  }
  if (error instanceof ApiError && error.code === 'auth_required') {
    updateAuthStatus({ enrolled: true, authenticated: false });
    return;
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

async function refresh<T>(key: string, request: () => Promise<T>, commit: (result: T) => void): Promise<void> {
  const read = Symbol(key);
  latestRead.set(key, read);
  try {
    const result = await request();
    if (latestRead.get(key) === read) batch(() => commit(result));
  } catch (error) {
    if (latestRead.get(key) === read) reportError(error);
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
}

export async function refreshChatDetail(ref = selectedChatRef.peek()): Promise<void> {
  if (!ref) return;
  await refresh('chatDetail', () => api.listChatMessages(ref), ({ chat, messages, turns, instructions }) => {
    if (selectedChatRef.peek() !== ref) return;
    upsertChat(chat);
    chatMessages.value = messages;
    chatTurns.value = turns;
    chatInstructions.value = instructions;
  });
}

export async function refreshTaskDiff(ref = selectedTaskRef.peek()): Promise<void> {
  if (!ref) return;
  await refresh('taskDiff', () => api.getTaskDiff(ref), ({ diff }) => {
    if (selectedTaskRef.peek() === ref) taskDiff.value = diff;
  });
}

export async function refreshTaskDetail(ref = selectedTaskRef.peek()): Promise<void> {
  if (!ref) {
    if (!selectedTaskRef.peek()) taskInstructions.value = [];
    return;
  }
  await refresh('taskDetail', () => api.getTask(ref), ({ task, activity, instructions }) => {
    if (selectedTaskRef.peek() !== ref) return;
    upsertTask(task);
    taskActivity.value = activity;
    if (instructions) taskInstructions.value = instructions;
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
    if (selectedTaskRef.peek() !== ref) {
      taskActivity.value = [];
      taskInstructions.value = [];
      taskDiff.value = null;
    }
    selectedTaskRef.value = ref;
    mobileShowingDetail.value = true;
  });
  await Promise.all([refreshTaskDetail(ref), refreshTaskDiff(ref)]);
}

export async function refreshAll(): Promise<void> {
  await Promise.all([
    refreshProjects(), refreshChats(), refreshTasks(), refreshDecisions(), refreshNotifications(),
    refreshSettings(), refreshPasskeys(), refreshSecrets(), refreshChatDetail(), refreshTaskDetail(), refreshTaskDiff(),
  ]);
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
  const decisionEvent = type.startsWith('decision.');
  const data = event.data && typeof event.data === 'object' ? event.data as Record<string, unknown> : {};
  const subject = decisionEvent ? data.subjectRef ?? data.scope : ref;
  if (type.startsWith('project.')) scheduleRefresh('projects', refreshProjects);
  if (type.startsWith('chat.') || (ref.startsWith('chat:') && type.startsWith('turn.'))) {
    scheduleRefresh('chats', refreshChats);
  }
  if (type.startsWith('task.') && type !== 'task.activity') scheduleRefresh('tasks', refreshTasks);
  if (decisionEvent) {
    scheduleRefresh('decisions', refreshDecisions);
    scheduleRefresh('notifications', refreshNotifications);
    if (typeof subject === 'string' && subject.startsWith('task:')) scheduleRefresh('tasks', refreshTasks);
  }
  if (type.startsWith('notification.')) scheduleRefresh('notifications', refreshNotifications);
  if (type.startsWith('settings.')) {
    scheduleRefresh('settings', refreshSettings);
    scheduleRefresh('secrets', refreshSecrets);
  }
  if (type.startsWith('auth.passkey.') || type.startsWith('auth.session.')) {
    scheduleRefresh('passkeys', refreshPasskeys);
  }

  const workerEvent = type.startsWith('turn.') || type.startsWith('instruction.') || type.startsWith('command.');
  if (subject === selectedChatRef.peek() && (type.startsWith('chat.') || workerEvent || decisionEvent)) {
    scheduleRefresh('chatDetail', refreshChatDetail);
  }
  if (subject === selectedTaskRef.peek() && (type.startsWith('task.') || workerEvent || decisionEvent)) {
    scheduleRefresh('taskDetail', refreshTaskDetail);
    scheduleRefresh('taskDiff', refreshTaskDiff);
  }
}

export function stopLiveUpdates(): void {
  stopStream?.();
  stopStream = undefined;
}

export function startLiveUpdates(): () => void {
  stopLiveUpdates();
  const stop = startSseStream({
    onEvent: applySseEvent,
    onSnapshotRequired: () => void refreshAll(),
    async onConnectionIssue(signal) {
      try {
        const status = await api.getAuthStatus(signal);
        if (signal.aborted || status.authenticated) return true;
        updateAuthStatus({ enrolled: true, authenticated: false });
      } catch (error) {
        if (signal.aborted || !(error instanceof ApiError) || error.code !== 'enrollment_required') return true;
        updateAuthStatus({ enrolled: false, authenticated: false });
      }
      return false;
    },
  });
  stopStream = stop;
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

export const updateChat = (ref: string, body: Parameters<typeof api.updateChat>[1]) =>
  perform(() => api.updateChat(ref, body), ({ chat }) => upsertChat(chat));

export const raiseChatTier = (ref: string, tier: ChatRecord['privacyTier']) =>
  perform(() => api.raiseChatTier(ref, tier), ({ chat }) => upsertChat(chat));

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
    if (response.kind === 'created') upsertTask(response.task);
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

export async function instructTask(ref: string, body: Parameters<typeof api.instructTask>[1]) {
  const result = await perform(() => api.instructTask(ref, body), ({ instruction }) => {
    if (!instruction || selectedTaskRef.peek() !== ref) return;
    taskInstructions.value = [
      ...taskInstructions.peek().filter((record) => record.instructionRef !== instruction.instructionRef),
      instruction,
    ];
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

async function performAndRefresh<T>(action: () => Promise<T>, refreshResource: () => Promise<void>) {
  const result = await perform(action);
  if (result !== undefined) await refreshResource();
  return result;
}

async function refreshSettingsAndSecrets(): Promise<void> {
  await Promise.all([refreshSettings(), refreshSecrets()]);
}

export const registerProject = (body: Parameters<typeof api.registerProject>[0]) =>
  performAndRefresh(() => api.registerProject(body), refreshProjects);
export const syncProject = (ref: string) => performAndRefresh(() => api.syncProject(ref), refreshProjects);

export const configureProvider = (id: string, body: Parameters<typeof api.configureProvider>[1]) =>
  performAndRefresh(() => api.configureProvider(id, body), refreshSettingsAndSecrets);
export const deleteProviderKey = (id: string) =>
  performAndRefresh(() => api.deleteProviderKey(id), refreshSettingsAndSecrets);
export const updateDefaults = (body: Parameters<typeof api.updateDefaults>[0]) =>
  performAndRefresh(() => api.updateDefaults(body), refreshSettings);
export const setSecret = (name: string, body: Parameters<typeof api.setSecret>[1]) =>
  performAndRefresh(() => api.setSecret(name, body), refreshSettingsAndSecrets);
export const deleteSecret = (name: string) =>
  performAndRefresh(() => api.deleteSecret(name), refreshSettingsAndSecrets);
