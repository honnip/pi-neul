import { signal } from '@preact/signals';
import { html } from 'htm/preact';
import type { RefObject } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import type {
  CreateTaskResponse,
  DecisionRecord,
  DeliveryMode,
  InstructionMode,
  InstructionRecord,
  ProjectReadinessSummary as ProjectReadinessView,
  ProjectRecord,
  TaskCheckRecord,
  TaskDeliveryResult,
  TaskDiff,
  TaskDiffFile,
  TaskRecord,
  TaskStatus,
  WorkerDetail,
  WorkerSessionRecord,
  WorkerStatus,
} from '../api.ts';
import { MarkdownContent } from '../markdown.ts';
import {
  activeTaskTurnRef,
  boardProjectFilter,
  boardShowCancelled,
  cancelTask,
  canonicalRefsIn,
  chats,
  clearError,
  closeMobileDetail,
  closeTaskWorker,
  completeTask,
  createChat,
  createTask,
  decisions,
  errorBanner,
  fetchProjectReadiness,
  instructTask,
  loading,
  mobileShowingDetail,
  navigateTo,
  pauseTask,
  projects,
  recordTaskInstruction,
  resumeTask,
  runTaskCheck,
  saveListPosition,
  selectedChatRef,
  selectedTask,
  selectedTaskRef,
  selectedWorkerDetail,
  selectedWorkerLoading,
  selectedWorkerRef,
  selectTask,
  selectTaskWorker,
  settings,
  syncProject,
  taskActivity,
  taskChecks,
  taskCandidateRepoPath,
  taskDiff,
  taskInstructionLog,
  taskInstructions,
  taskJobs,
  taskLeadWorker,
  taskMessages,
  taskOverlapByWorker,
  taskOverlapFiles,
  tasks,
  taskSpend,
  taskWorkers,
  setTaskBudget,
} from '../state.ts';
import { CancelJobButton, formatDurationMs, JobChip, TranscriptFeed } from './chats.ts';

/* ------------------------------------------------------------------ */
/* Shared helpers (also used by the Chats view)                        */
/* ------------------------------------------------------------------ */

export const TASK_STATUS: Readonly<Record<TaskStatus, { readonly label: string; readonly dot: string }>> = {
  waiting_owner: { label: 'Waiting on owner', dot: 'is-waiting' },
  running: { label: 'Running', dot: 'is-running' },
  queued: { label: 'Queued', dot: 'is-idle' },
  paused: { label: 'Paused', dot: '' },
  completed: { label: 'Completed', dot: 'is-done' },
  failed: { label: 'Failed', dot: 'is-failed' },
  cancelled: { label: 'Cancelled', dot: 'is-idle' },
};

const TERMINAL: ReadonlySet<TaskStatus> = new Set(['completed', 'failed', 'cancelled']);

export function isTerminalTask(task: TaskRecord): boolean {
  return TERMINAL.has(task.status);
}

/** `task:0f3c…` → `0f3c…` (first `length` chars of the id part). */
export function shortId(ref: string, length = 8): string {
  const id = ref.includes(':') ? ref.slice(ref.indexOf(':') + 1) : ref;
  return id.slice(0, length);
}

export function relativeTime(iso: string | null | undefined): string {
  if (!iso) return '';
  const time = Date.parse(iso);
  if (Number.isNaN(time)) return '';
  const seconds = Math.round((Date.now() - time) / 1000);
  if (seconds < 45) return 'just now';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  if (days < 7) return `${days}d ago`;
  return new Date(time).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

export function absoluteTime(iso: string | null | undefined): string {
  if (!iso) return '';
  const time = Date.parse(iso);
  return Number.isNaN(time) ? iso : new Date(time).toLocaleString();
}

export function isNarrowScreen(): boolean {
  return typeof window !== 'undefined' && window.matchMedia('(max-width: 859px)').matches;
}

/** Saves the list scroll position before a narrow screen swaps to the detail pane. */
export function rememberListScroll(list: HTMLElement | null, filter?: string): void {
  saveListPosition(isNarrowScreen() ? window.scrollY : list?.scrollTop ?? 0, filter);
}

export function scrollDetailIntoView(): void {
  if (isNarrowScreen()) requestAnimationFrame(() => window.scrollTo(0, 0));
}

/** Leaves the narrow-screen detail pane and restores the list's scroll position. */
export function backToList(list: HTMLElement | null): void {
  const top = closeMobileDetail();
  requestAnimationFrame(() => {
    if (isNarrowScreen()) window.scrollTo(0, top);
    else if (list) list.scrollTop = top;
  });
}

/** Moves the store's error into a local message so modal surfaces can show it. */
export function takeStoreError(fallback: string): string {
  const message = errorBanner.peek() ?? fallback;
  clearError();
  return message;
}

export function projectFor(projectRef: string): ProjectRecord | undefined {
  return projects.value.find((project) => project.projectRef === projectRef);
}

export function taskHandle(task: TaskRecord): string {
  return `#${projectFor(task.projectRef)?.slug ?? shortId(task.projectRef)}/${shortId(task.taskRef)}`;
}

/** Lead reference shown when addressing a task (`@lead/4d9f49a3`). */
export function leadHandle(task: TaskRecord): string {
  return task.workerSessionRef ? `@lead/${shortId(task.workerSessionRef)}` : 'its lead';
}

export { taskInstructionLog } from '../state.ts';

export async function sendTaskInstruction(
  taskRef: string,
  message: string,
  mode: InstructionMode,
  targetTurnRef?: string,
) {
  const steerTurnRef = mode === 'steer' ? (targetTurnRef ?? activeTaskTurnRef(taskRef) ?? undefined) : undefined;
  const result = await instructTask(taskRef, {
    message,
    mode,
    ...(steerTurnRef ? { targetTurnRef: steerTurnRef } : {}),
  });
  if (result?.instruction) {
    recordTaskInstruction(taskRef, result.instruction);
  }
  return result;
}

/** `turn:0f3c…` → `turn/0f3c1a2b` — compact handle for the turn an instruction targeted. */
export function turnHandle(turnRef: string): string {
  return `turn/${shortId(turnRef)}`;
}

/**
 * Every known instruction for a task lead: the persisted ones loaded with the
 * selected task (`GET /api/tasks/:ref`) merged with any sent during this
 * session. Persisted records win because they carry the latest status.
 */
export function instructionsForTask(taskRef: string): InstructionRecord[] {
  const merged = new Map<string, InstructionRecord>();
  for (const instruction of taskInstructionLog.value[taskRef] ?? []) merged.set(instruction.instructionRef, instruction);
  for (const instruction of taskInstructions.value) {
    if (instruction.scopeRef === taskRef) merged.set(instruction.instructionRef, instruction);
  }
  return [...merged.values()].toSorted((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export function instructionStatusText(instruction: InstructionRecord): string {
  switch (instruction.status) {
    case 'missed': return 'Missed turn — not applied to later turns';
    case 'queued': return 'Queued';
    case 'dispatched': return 'Delivered';
    case 'completed': return 'Done';
    case 'cancelled': return 'Cancelled';
    case 'failed': return instruction.reason ? `Failed: ${instruction.reason}` : 'Failed';
  }
}

export const DELIVERY_MODE_LABEL: Readonly<Record<DeliveryMode, string>> = {
  local_merge: 'Local merge',
  push: 'Remote push',
  pr: 'Pull request',
};

const WORKER_STATUS_DOT: Readonly<Record<WorkerStatus, string>> = {
  running: 'is-running',
  answered: 'is-done',
  failed: 'is-failed',
  cancelled: 'is-idle',
};

const DELIVERY_DECISION_KINDS: ReadonlySet<string> = new Set(['merge', 'unchecked_merge', 'self_change']);

/** `@impl/42d6a978` */
export function workerHandle(worker: Pick<WorkerSessionRecord, 'role' | 'workerRef'>): string {
  return `@${worker.role}/${shortId(worker.workerRef)}`;
}

function workerModel(worker: WorkerSessionRecord): string {
  if (worker.modelProvider && worker.modelId) return `${worker.modelProvider}/${worker.modelId}`;
  return worker.modelId ?? 'default model';
}

function workerEffort(worker: WorkerSessionRecord): string | null {
  return worker.effectiveEffort ?? worker.requestedEffort;
}

function Commit({ value }: { readonly value: string | null | undefined }) {
  return value ? html`<span class="ref" title=${value}>${value.slice(0, 8)}</span>` : html`<span class="muted">none</span>`;
}

function CopyCommand({ command, label = 'Copy' }: { readonly command: string; readonly label?: string }) {
  const [copied, setCopied] = useState(false);
  const commandRef = useRef<HTMLElement>(null);
  async function copy() {
    try {
      await navigator.clipboard.writeText(command);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      if (commandRef.current) window.getSelection()?.selectAllChildren(commandRef.current);
    }
  }
  return html`
    <div class="cmd-box">
      <code ref=${commandRef}>${command}</code>
      <button type="button" class="btn btn-sm btn-ghost" onClick=${copy} aria-live="polite">${copied ? 'Copied' : label}</button>
    </div>
  `;
}

function safeExternalHttpUrl(raw: string): string | null {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') return parsed.href;
  } catch {
    // Reject malformed or non-HTTP(S) URLs.
  }
  return null;
}

function shellQuote(value: string): string {
  if (value.length > 0 && /^[A-Za-z0-9_./:@%+=,-]+$/.test(value)) return value;
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function listJoin(items: readonly string[]): string {
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')} or ${items.at(-1)}`;
}

function inputValue(event: Event): string {
  return (event.currentTarget as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement).value;
}

function inputChecked(event: Event): boolean {
  return (event.currentTarget as HTMLInputElement).checked;
}

/* ------------------------------------------------------------------ */
/* View state                                                          */
/* ------------------------------------------------------------------ */

type TaskTab = 'activity' | 'diff' | 'transcript';
const TABS: readonly { readonly id: TaskTab; readonly label: string }[] = [
  { id: 'activity', label: 'Activity' },
  { id: 'diff', label: 'Diff' },
  { id: 'transcript', label: 'Transcript' },
];

const activeTab = signal<TaskTab>('activity');
const newTaskRequest = signal(0);
let handledNewTaskRequest = 0;

function openNewTaskDialog(): void {
  newTaskRequest.value++;
}

const GROUP_ORDER: readonly TaskStatus[] = ['waiting_owner', 'running', 'queued', 'paused', 'completed', 'failed'];

/* ------------------------------------------------------------------ */
/* Root                                                                */
/* ------------------------------------------------------------------ */

export function BoardView() {
  const listRef = useRef<HTMLElement>(null);
  const showDetail = mobileShowingDetail.value && selectedTaskRef.value !== null;
  return html`
    <div class="split-pane" data-mobile-pane=${showDetail ? 'detail' : 'list'}>
      <${BoardList} listRef=${listRef} />
      <${TaskDetailPane} listRef=${listRef} />
      <${NewTaskDialog} />
    </div>
  `;
}

/* ------------------------------------------------------------------ */
/* List pane                                                           */
/* ------------------------------------------------------------------ */

function EmptyBoard() {
  return html`
    <div class="board">
      <div class="card auth-card">
        <h2>Nothing on the board yet</h2>
        <p>
          Start with a conversation — no project is needed. Register a repository when you want Neul to work
          on code in its own task worktrees.
        </p>
        <div class="auth-actions">
          <button type="button" class="btn btn-primary btn-block" onClick=${() => void createChat()}>
            Start a new chat
          </button>
          <button type="button" class="btn btn-block" onClick=${() => navigateTo('settings')}>Register project</button>
        </div>
      </div>
    </div>
  `;
}

function BoardHeader({ project }: { readonly project: ProjectRecord | undefined }) {
  const [syncing, setSyncing] = useState(false);
  const cancelledCount = tasks.value.filter((task) => task.status === 'cancelled' &&
    (!project || task.projectRef === project.projectRef)).length;

  async function sync() {
    if (!project) return;
    setSyncing(true);
    await syncProject(project.projectRef);
    setSyncing(false);
  }

  return html`
    <header class="pane-header">
      <div class="pane-title-row">
        <h1 class="pane-title truncate">${project ? project.name : 'Board'}</h1>
        <button type="button" class="btn btn-primary btn-sm" onClick=${openNewTaskDialog}>New task</button>
      </div>
      ${project && html`
        <p class="pane-description">
          <span class="ref">${project.slug}</span>
          ${project.sourceUri ? html` · <span class="ref">${project.sourceUri}</span>` : html` · ${project.sourceType.replace('_', ' ')}`}
          ${' · '}${project.lastSyncedAt ? `synced ${relativeTime(project.lastSyncedAt)}` : 'never synced'}
        </p>
        <${ProjectDeliveryMeta} project=${project} />`}
      ${project?.status === 'error' && html`
        <div class="error-banner" role="status">Sync failed: ${project.lastError ?? 'unknown error'}</div>`}
      <div class="toolbar">
        <label class="sr-only" for="board-project-filter">Project</label>
        <select id="board-project-filter" class="select" value=${project?.projectRef ?? ''}
          onChange=${(event: Event) => { boardProjectFilter.value = inputValue(event) || null; }}>
          <option value="">All projects</option>
          ${projects.value.map((record) => html`
            <option key=${record.projectRef} value=${record.projectRef}>${record.name}</option>`)}
        </select>
        ${project && html`
          <button type="button" class="btn btn-sm" disabled=${syncing} onClick=${sync}>
            ${syncing ? 'Syncing…' : 'Sync'}
          </button>`}
        <button type="button" class="filter-chip" aria-pressed=${boardShowCancelled.value ? 'true' : 'false'}
          onClick=${() => { boardShowCancelled.value = !boardShowCancelled.peek(); }}>
          Show cancelled${cancelledCount > 0 ? ` (${cancelledCount})` : ''}
        </button>
      </div>
    </header>
  `;
}

/** Plain-text preview of a Markdown update: drops inline code ticks, emphasis markers and leading heading hashes while preserving code span contents. */
function plainPreview(markdown: string): string {
  const codeSpans: string[] = [];
  const masked = markdown
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/`+([^`\n]*)`+/g, (_match, inner: string) => {
      const token = `\u0000CODE${codeSpans.length}\u0000`;
      codeSpans.push(inner);
      return token;
    })
    .replace(/\*\*(?=\S)([^\n]*?\S)\*\*/g, '$1')
    .replace(/(^|[^\w_])__(?=\S)([^\n]*?\S)__(?![\w_])/g, '$1$2')
    .replace(/(^|[^\w*])\*(?=\S)([^*\n]*?\S)\*(?!\*)/g, '$1$2')
    .replace(/(^|[^\w_])_(?=\S)([^_\n]*?\S)_(?![\w_])/g, '$1$2');
  return masked
    .replace(/\u0000CODE(\d+)\u0000/g, (_match, idx: string) => codeSpans[Number(idx)] ?? '')
    .replace(/\s+/g, ' ')
    .trim();
}

function TaskCard({ task, onOpen }: { readonly task: TaskRecord; readonly onOpen: (task: TaskRecord) => void }) {
  const status = TASK_STATUS[task.status];
  const selected = selectedTaskRef.value === task.taskRef;
  const update = task.error ?? (task.summary ? plainPreview(task.summary) : null);
  return html`
    <li>
      <button type="button" class="task-card" aria-current=${selected ? 'true' : undefined} onClick=${() => onOpen(task)}>
        <span class="task-row-top">
          <span class="status-dot ${status.dot}" title=${status.label}><span class="sr-only">${status.label}</span></span>
          <span class="task-title">${task.title}</span>
          <time class="task-time" datetime=${task.updatedAt} title=${absoluteTime(task.updatedAt)}>
            ${relativeTime(task.updatedAt)}
          </time>
        </span>
        <span class="task-row-meta">
          <span>
            <span class="ref">${taskHandle(task)}</span>${` · ${task.privacyTier} · `}<span class="ref">${task.headCommit?.slice(0, 8) ?? 'new'}</span>
          </span>
          ${update && html`<span class="task-update">${task.error ? `Error: ${update}` : update}</span>`}
        </span>
      </button>
    </li>
  `;
}

function BoardList({ listRef }: { readonly listRef: RefObject<HTMLElement | null> }) {
  const filter = boardProjectFilter.value;
  const project = filter ? projectFor(filter) : undefined;
  const allTasks = tasks.value;
  const isEmpty = projects.value.length === 0 && allTasks.length === 0;

  function open(task: TaskRecord) {
    rememberListScroll(listRef.current);
    void selectTask(task.taskRef);
    scrollDetailIntoView();
  }

  if (isEmpty) {
    return html`
      <section class="list-pane" ref=${listRef} aria-label="Board">
        <header class="pane-header"><h1 class="pane-title">Board</h1></header>
        ${loading.value ? html`<p class="empty-state">Loading board…</p>` : html`<${EmptyBoard} />`}
      </section>
    `;
  }

  const visible = allTasks
    .filter((task) => !filter || task.projectRef === filter)
    .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const order = boardShowCancelled.value ? [...GROUP_ORDER, 'cancelled' as const] : GROUP_ORDER;

  const sections: unknown[] = [];
  let empty: string[] = [];
  const flush = () => {
    if (empty.length === 0) return;
    sections.push(html`<p class="status-collapsed-empty" key=${'empty:' + empty.join()}>Nothing in ${listJoin(empty)}</p>`);
    empty = [];
  };
  for (const status of order) {
    const group = visible.filter((task) => task.status === status);
    const { label } = TASK_STATUS[status];
    if (group.length === 0) {
      empty.push(label);
      continue;
    }
    flush();
    const headingId = `status-group-${status}`;
    sections.push(html`
      <section class="status-group" key=${status} aria-labelledby=${headingId}>
        <h2 class="status-heading" id=${headingId}>${label} <span class="status-count">${group.length}</span></h2>
        <ul class="card-stack">
          ${group.map((task) => html`<${TaskCard} key=${task.taskRef} task=${task} onOpen=${open} />`)}
        </ul>
      </section>
    `);
  }
  flush();

  return html`
    <section class="list-pane" ref=${listRef} aria-label="Board">
      <${BoardHeader} project=${project} />
      <div class="board">
        ${visible.length === 0 && html`
          <p class="empty-state">
            ${filter ? 'No tasks in this project yet.' : 'No tasks yet.'}
            <button type="button" class="btn btn-sm" onClick=${openNewTaskDialog}>New task</button>
          </p>`}
        ${sections}
      </div>
    </section>
  `;
}

/* ------------------------------------------------------------------ */
/* New task dialog                                                     */
/* ------------------------------------------------------------------ */

/** Self-repo marker, delivery mode and check command shared by the board header and readiness summary. */
function ProjectDeliveryMeta({ project }: { readonly project: ProjectRecord }) {
  return html`
    <div class="row-wrap meta">
      ${project.isSelfRepo && html`
        <span class="self-repo-badge" title="Changes to Neul's own repository are checked and need the owner's approval.">
          Self repo — check required
        </span>`}
      <span>Delivery: ${DELIVERY_MODE_LABEL[project.deliveryMode]}</span>
      ${project.checkCommand
        ? html`<span>Check <code title=${project.checkCommand}>${project.checkCommand}</code></span>`
        : html`<span>No checkCommand</span>`}
    </div>
  `;
}

type ConfirmationRequired = Extract<CreateTaskResponse, { readonly kind: 'confirmation_required' }>;
type CreatedTask = Extract<CreateTaskResponse, { readonly kind: 'created' }>;

/** The exact selection sent to `createTask`; a tier-escalation confirmation is bound to the draft that triggered it. */
interface TaskDraft {
  readonly projectRef: string;
  readonly originKind: 'board' | 'chat';
  readonly originChatRef: string | null;
  readonly title: string;
  readonly prompt: string;
}

interface PendingConfirmation {
  readonly response: ConfirmationRequired;
  readonly draft: TaskDraft;
}

function sameDraft(a: TaskDraft, b: TaskDraft): boolean {
  return (
    a.projectRef === b.projectRef &&
    a.originKind === b.originKind &&
    a.originChatRef === b.originChatRef &&
    a.title === b.title &&
    a.prompt === b.prompt
  );
}

function ProjectReadinessSummary({ project }: { readonly project: ProjectRecord }) {
  const { readiness } = project;
  const head = readiness.headCommit ?? project.headCommit;
  const [syncing, setSyncing] = useState(false);

  async function sync() {
    setSyncing(true);
    await syncProject(project.projectRef);
    setSyncing(false);
  }

  return html`
    <div class="card stack" aria-live="polite">
      <div class="row-wrap meta">
        <span>${readiness.objectFormat === 'sha256' ? 'SHA-256' : 'SHA-1'} objects</span>
        <span>Branch <span class="ref">${readiness.defaultBranch}</span></span>
        <span>HEAD <span class="ref" title=${head ?? undefined}>${head ? `${head.slice(0, 12)}…` : 'no commits yet'}</span></span>
        <span class="badge">${project.privacyTier}</span>
        ${readiness.fileCount !== undefined && html`<span>${readiness.fileCount} files</span>`}
      </div>
      <${ProjectDeliveryMeta} project=${project} />
      ${project.status === 'error' && html`
        <div class="error-banner">
          Last sync failed${project.lastError ? `: ${project.lastError}` : ''}.
          ${' '}<button type="button" class="btn-link" disabled=${syncing} onClick=${sync}>
            ${syncing ? 'Syncing…' : 'Sync now'}
          </button>
        </div>`}
      ${readiness.hasSubmodules && html`
        <div class="warning-edge">This repository uses submodules; task worktrees may not include their contents.</div>`}
      ${readiness.hasLfsPointers && html`
        <div class="warning-edge">Git LFS pointer files found; large files may appear as pointers in task worktrees.</div>`}
      ${readiness.warnings.map((warning) => html`<div class="warning-edge" key=${warning}>${warning}</div>`)}
    </div>
  `;
}

function DuplicateList({ matches, onOpen }: {
  readonly matches: readonly TaskRecord[];
  readonly onOpen: (task: TaskRecord) => void;
}) {
  return html`
    <ul class="queue-list">
      ${matches.map((task) => html`
        <li class="queue-item" key=${task.taskRef}>
          <span class="status-dot ${TASK_STATUS[task.status].dot}">${TASK_STATUS[task.status].label}</span>
          <span class="queue-text">${task.title}</span>
          <button type="button" class="btn btn-sm" onClick=${() => onOpen(task)}>Open</button>
        </li>`)}
    </ul>
  `;
}

/** The latest settled readiness of a task draft (`key` names the inputs it was computed for). */
interface DraftReadinessState {
  readonly key: string;
  readonly readiness: ProjectReadinessView | null;
  readonly error: string | null;
  /** A fetch for the current inputs is in flight. */
  readonly loading?: boolean;
}

const TIER_RAISED_BY_LABEL: Readonly<Record<string, string>> = {
  chat: 'the origin chat',
  content: 'the draft content',
  ref: 'a referenced ref',
};

/** Advice shown with a non-blocking readiness row: work can start, the gap only matters later. */
function readinessWarningNote(row: 'checks' | 'delivery', code: string | undefined): string {
  if (row === 'checks') return 'Work can still start; no check will run automatically.';
  return code === 'missing_grant'
    ? 'Work can still start; delivery will wait for your permission.'
    : 'Work can still start.';
}

/**
 * Readiness of the task draft at its effective tier, as `GET /api/projects/:ref/readiness` computed it: whether the
 * tier rose above the project's minimum, what blocks work (a missing source or no eligible model) and what only warns.
 */
function DraftReadiness({ project, state, currentKey }: {
  readonly project: ProjectRecord;
  readonly state: DraftReadinessState;
  readonly currentKey: string;
}) {
  const readiness = state.readiness?.projectRef === project.projectRef ? state.readiness : null;
  const stale = state.loading === true || state.key !== currentKey;
  if (!readiness) {
    return html`
      <div class="card stack draft-readiness" aria-live="polite" data-readiness-state=${state.error && !stale ? 'error' : 'loading'}>
        ${state.error && !stale
          ? html`<div class="warning-edge">Could not check readiness: ${state.error}</div>`
          : html`<span class="meta">Checking readiness at ${project.privacyTier} tier…</span>`}
      </div>`;
  }
  const raised = readiness.effectiveTier !== project.privacyTier;
  const rows = [
    { name: 'source', label: 'Source', row: readiness.source },
    { name: 'model', label: 'Model', row: readiness.model },
    { name: 'checks', label: 'Checks', row: readiness.checks },
    { name: 'delivery', label: 'Delivery', row: readiness.delivery },
  ] as const;
  const blocking = rows.filter(({ row }) => row.blocksWork);
  const warnings = rows.filter(({ row }) => !row.blocksWork && row.status === 'warning');
  // Unverified rows (a granted remote delivery whose access was never probed) neither block nor warn, but the owner
  // still sees the destination and that access is unknown.
  const unknowns = rows.filter(({ row }) => !row.blocksWork && row.status === 'unknown');
  return html`
    <div class="card stack draft-readiness" aria-live="polite" data-readiness-state=${stale ? 'recalculating' : 'ready'}
      data-effective-tier=${readiness.effectiveTier}>
      <div class="row-wrap meta">
        <span>Effective tier <span class="badge">${readiness.effectiveTier}</span></span>
        ${raised && html`
          <span class="tier-raised-note">
            Raised from ${project.privacyTier}${readiness.tierRaisedBy
              ? ` by ${TIER_RAISED_BY_LABEL[readiness.tierRaisedBy] ?? readiness.tierRaisedBy}` : ''}
          </span>`}
        ${stale && html`<span>Recalculating…</span>`}
      </div>
      <strong class="readiness-headline">${readiness.headline}</strong>
      ${blocking.map(({ name, label, row }) => html`
        <div class="error-banner" key=${name} data-readiness-row=${name} data-blocks-work="true" data-code=${row.code ?? ''}>
          <strong>Blocks work — ${label}:</strong> ${name === 'model' && row.code === 'no_eligible_model'
            ? `No eligible model for ${readiness.effectiveTier} work. ${row.summary}`
            : row.summary}
        </div>`)}
      ${warnings.map(({ name, label, row }) => html`
        <div class="warning-edge" key=${name} data-readiness-row=${name} data-blocks-work="false" data-code=${row.code ?? ''}>
          <strong>${label}:</strong> ${row.summary}
          ${' '}<span class="meta">${readinessWarningNote(name === 'checks' ? 'checks' : 'delivery', row.code)}</span>
        </div>`)}
      ${unknowns.map(({ name, label, row }) => html`
        <div class="meta" key=${name} data-readiness-row=${name} data-blocks-work="false" data-status="unknown">
          <strong>${label}:</strong> ${row.summary}
        </div>`)}
    </div>
  `;
}

function NewTaskDialog() {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [projectRef, setProjectRef] = useState('');
  const [origin, setOrigin] = useState<'board' | 'chat'>('board');
  const [chatRef, setChatRef] = useState('');
  const [title, setTitle] = useState('');
  const [prompt, setPrompt] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pendingConfirmation, setConfirmation] = useState<PendingConfirmation | null>(null);
  const [created, setCreated] = useState<CreatedTask | null>(null);
  const [open, setOpen] = useState(false);
  const request = newTaskRequest.value;

  useEffect(() => {
    if (request === handledNewTaskRequest) return;
    handledNewTaskRequest = request;
    const dialog = dialogRef.current;
    if (!dialog || dialog.open) return;
    const available = projects.peek();
    setProjectRef((previous) => available.some((p) => p.projectRef === previous)
      ? previous
      : boardProjectFilter.peek() ?? available[0]?.projectRef ?? '');
    setChatRef((previous) => previous || selectedChatRef.peek() || chats.peek().find((c) => !c.archivedAt)?.chatRef || '');
    setError(null);
    setConfirmation(null);
    setCreated(null);
    dialog.returnValue = '';
    dialog.showModal();
    setOpen(true);
  }, [request]);

  const project = projects.value.find((record) => record.projectRef === projectRef) ??
    (projectRef ? undefined : projects.value[0]);
  const originChat = chats.value.find((chat) => chat.chatRef === chatRef);
  const willEscalate = origin === 'chat' && originChat?.privacyTier === 'public' && project?.privacyTier === 'private';
  const canSubmit = Boolean(project && title.trim() && prompt.trim() && (origin === 'board' || originChat));
  const draft: TaskDraft = {
    projectRef: project?.projectRef ?? '',
    originKind: origin,
    originChatRef: origin === 'chat' ? chatRef : null,
    title: title.trim(),
    prompt: prompt.trim(),
  };
  // A confirmation only applies to the exact draft that produced it: changing any field drops it.
  const confirmation = pendingConfirmation && sameDraft(pendingConfirmation.draft, draft) ? pendingConfirmation : null;
  useEffect(() => {
    setConfirmation(null);
  }, [draft.projectRef, draft.originKind, draft.originChatRef, draft.title, draft.prompt]);
  const confirmedChat = confirmation?.draft.originChatRef
    ? chats.value.find((chat) => chat.chatRef === confirmation.draft.originChatRef)
    : undefined;

  // Readiness at the draft's effective tier: the project minimum raised by the origin chat and any refs the draft
  // mentions. Refetched whenever those inputs (or the project, the chat's tier or the model settings) change while the
  // dialog is open; a response for an older selection is discarded.
  const readinessChatRef = origin === 'chat' && originChat ? originChat.chatRef : '';
  const readinessRefs = canonicalRefsIn(title, prompt).join(',');
  const readinessKey = project ? `${project.projectRef}|${readinessChatRef}|${readinessRefs}` : '';
  const [readinessState, setReadinessState] = useState<DraftReadinessState>({ key: '', readiness: null, error: null });
  const readinessSeq = useRef(0);
  const settingsView = settings.value;
  useEffect(() => {
    const seq = ++readinessSeq.current;
    if (!open || !project) return;
    setReadinessState((previous) => ({ ...previous, loading: true }));
    fetchProjectReadiness(project.projectRef, {
      ...(readinessChatRef ? { chatRef: readinessChatRef } : {}),
      ...(readinessRefs ? { refs: readinessRefs.split(',') } : {}),
    }).then(
      (readiness) => {
        if (seq === readinessSeq.current) setReadinessState({ key: readinessKey, readiness, error: null });
      },
      (failure: unknown) => {
        if (seq !== readinessSeq.current) return;
        // An older result would describe other inputs; the project summary above stays as the fallback.
        setReadinessState({
          key: readinessKey,
          readiness: null,
          error: failure instanceof Error ? failure.message : String(failure),
        });
      },
    );
  }, [open, readinessKey, project?.updatedAt, project?.status, originChat?.privacyTier, settingsView]);

  function close() {
    dialogRef.current?.close();
  }

  function openTask(task: TaskRecord) {
    close();
    void selectTask(task.taskRef);
  }

  async function submit(submitted: TaskDraft, confirmTierEscalation: boolean) {
    if (!canSubmit || pending) return;
    setPending(true);
    setError(null);
    const submittedRefs = canonicalRefsIn(submitted.title, submitted.prompt);
    let result: CreateTaskResponse | undefined;
    try {
      result = await createTask({
        projectRef: submitted.projectRef,
        title: submitted.title,
        prompt: submitted.prompt,
        originKind: submitted.originKind,
        ...(submitted.originChatRef ? { originChatRef: submitted.originChatRef } : {}),
        // The same refs the readiness check counted, so the task lands at the tier the dialog showed.
        ...(submittedRefs.length > 0 ? { referencedRefs: submittedRefs } : {}),
        ...(confirmTierEscalation ? { confirmTierEscalation: true } : {}),
      });
    } finally {
      setPending(false);
    }
    if (!result) {
      setError(takeStoreError('The task could not be created.'));
      return;
    }
    if (result.kind === 'confirmation_required') {
      setConfirmation({ response: result, draft: submitted });
      return;
    }
    setConfirmation(null);
    setTitle('');
    setPrompt('');
    if (result.duplicateMatches.length > 0) {
      setCreated(result);
      return;
    }
    openTask(result.task);
  }

  function onSubmit(event: Event) {
    event.preventDefault();
    void submit(draft, false);
  }

  let body;
  if (created) {
    body = html`
      <div class="dialog-body">
        <div class="warning-edge" role="status">
          Created “${created.task.title}”. It looks similar to ${created.duplicateMatches.length === 1
            ? 'an existing task' : `${created.duplicateMatches.length} existing tasks`} — check you didn't mean one of these:
        </div>
        <${DuplicateList} matches=${created.duplicateMatches} onOpen=${openTask} />
      </div>
      <div class="dialog-actions">
        <button type="button" class="btn" onClick=${close}>Close</button>
        <button type="button" class="btn btn-primary" onClick=${() => openTask(created.task)}>Open new task</button>
      </div>
    `;
  } else if (projects.value.length === 0) {
    body = html`
      <div class="dialog-body">
        <p>Tasks run against a registered project. Register a repository first, or start a chat instead.</p>
      </div>
      <div class="dialog-actions">
        <button type="button" class="btn" onClick=${close}>Close</button>
        <button type="button" class="btn btn-primary" onClick=${() => { close(); navigateTo('settings'); }}>
          Register project
        </button>
      </div>
    `;
  } else {
    body = html`
      <form class="form" onSubmit=${onSubmit}>
        <div class="field">
          <label for="new-task-project">Project</label>
          <select id="new-task-project" class="select" value=${project?.projectRef ?? ""}
            onChange=${(event: Event) => setProjectRef(inputValue(event))}>
            ${projects.value.map((record) => html`
              <option key=${record.projectRef} value=${record.projectRef}>${record.name} (${record.slug})</option>`)}
          </select>
        </div>
        ${project && html`<${ProjectReadinessSummary} project=${project} />`}

        <div class="field" role="radiogroup" aria-labelledby="new-task-origin-label">
          <span class="field-label" id="new-task-origin-label">Origin</span>
          <label class="check-row">
            <input type="radio" name="new-task-origin" value="board" checked=${origin === 'board'}
              onChange=${() => setOrigin('board')} />
            Board — no conversation
          </label>
          <label class="check-row">
            <input type="radio" name="new-task-origin" value="chat" checked=${origin === 'chat'}
              disabled=${chats.value.length === 0}
              onChange=${() => setOrigin('chat')} />
            Linked chat — progress reports post to the conversation
          </label>
        </div>
        ${origin === 'chat' && html`
          <div class="field">
            <label for="new-task-chat">Chat</label>
            <select id="new-task-chat" class="select" value=${chatRef}
              onChange=${(event: Event) => setChatRef(inputValue(event))}>
              ${chats.value.map((chat) => html`
                <option key=${chat.chatRef} value=${chat.chatRef}>
                  ${chat.title || 'Untitled chat'} · ${chat.privacyTier}${chat.archivedAt ? ' · archived' : ''}
                </option>`)}
            </select>
            ${willEscalate && html`
              <span class="field-hint">This project is private, so creating the task will ask to raise the chat to private.</span>`}
          </div>`}
        ${project && html`<${DraftReadiness} project=${project} state=${readinessState} currentKey=${readinessKey} />`}

        <div class="field">
          <label for="new-task-title">Title</label>
          <input id="new-task-title" class="input" type="text" required maxlength="200" value=${title}
            readOnly=${confirmation !== null} onInput=${(event: Event) => setTitle(inputValue(event))} />
        </div>
        <div class="field">
          <label for="new-task-prompt">Prompt</label>
          <textarea id="new-task-prompt" class="textarea" rows="6" required value=${prompt} readOnly=${confirmation !== null}
            placeholder="Describe the change, constraints and how to check it."
            onInput=${(event: Event) => setPrompt(inputValue(event))}></textarea>
        </div>

        ${confirmation && html`
          <div class="warning-edge stack" role="alert">
            <strong>
              Raise chat “${confirmedChat?.title || 'Untitled chat'}” from ${confirmation.response.currentTier} to
              ${' '}${confirmation.response.targetTier} and create “${confirmation.draft.title}” in
              ${' '}${projectFor(confirmation.draft.projectRef)?.name ?? 'this project'}?
            </strong>
            <span>
              ${projectFor(confirmation.draft.projectRef)?.privacyTier === confirmation.response.targetTier
                ? `The project is ${confirmation.response.targetTier}.`
                : `The draft's content or references require ${confirmation.response.targetTier}.`}
              ${' '}Raising the chat means only models classified
              ${' '}${confirmation.response.targetTier} can answer in it from now on.
            </span>
            ${confirmation.response.duplicateMatches.length > 0 && html`
              <span>Similar existing tasks:</span>
              <${DuplicateList} matches=${confirmation.response.duplicateMatches} onOpen=${openTask} />`}
          </div>`}
        ${error && html`<div class="error-banner" role="alert">${error}</div>`}

        <div class="dialog-actions">
          <button type="button" class="btn" onClick=${close}>Cancel</button>
          ${confirmation
            ? html`
              <button type="button" class="btn" onClick=${() => setConfirmation(null)}>Back to draft</button>
              <button type="button" class="btn btn-primary" disabled=${pending || !canSubmit}
                onClick=${() => void submit(confirmation.draft, true)}>
                ${pending ? 'Creating…' : `Raise to ${confirmation.response.targetTier} & create`}
              </button>`
            : html`
              <button type="submit" class="btn btn-primary" disabled=${pending || !canSubmit}>
                ${pending ? 'Creating…' : 'Create task'}
              </button>`}
        </div>
      </form>
    `;
  }

  return html`
    <dialog ref=${dialogRef} closedby="any" aria-labelledby="new-task-dialog-title"
      onClose=${(event: Event) => {
        (event.currentTarget as HTMLDialogElement).returnValue = '';
        setConfirmation(null);
        setCreated(null);
        setError(null);
        setOpen(false);
      }}>
      <h2 class="dialog-title" id="new-task-dialog-title">New task</h2>
      ${body}
    </dialog>
  `;
}

/* ------------------------------------------------------------------ */
/* Detail pane                                                         */
/* ------------------------------------------------------------------ */

function MobileBackBar({ listRef }: { readonly listRef: RefObject<HTMLElement | null> }) {
  return html`
    <div class="mobile-back-bar">
      <button type="button" class="back-btn" onClick=${() => backToList(listRef.current)}>Board</button>
    </div>
  `;
}

function TaskDetailPane({ listRef }: { readonly listRef: RefObject<HTMLElement | null> }) {
  const ref = selectedTaskRef.value;
  const task = selectedTask.value;
  if (!ref) {
    return html`
      <section class="detail-pane" aria-label="Task detail">
        <div class="empty-state">
          <p>Select a task to see its activity, diff and transcript.</p>
        </div>
      </section>
    `;
  }
  if (!task) {
    return html`
      <section class="detail-pane" aria-label="Task detail">
        <${MobileBackBar} listRef=${listRef} />
        <div class="empty-state"><p>Loading task…</p></div>
      </section>
    `;
  }
  return html`<${TaskDetail} key=${task.taskRef} task=${task} listRef=${listRef} />`;
}

const CHECK_LABEL: Readonly<Record<TaskCheckRecord['status'], string>> = {
  running: 'Check running',
  passed: 'Check passed',
  failed: 'Check failed',
  invalidated: 'Check invalidated',
};

const INTEGRATION_LABEL: Readonly<Record<NonNullable<WorkerSessionRecord['integrationStatus']>, string>> = {
  waiting: 'Waiting',
  integrated: 'Integrated',
  not_integrated: 'Not integrated',
};

const DELIVERY_DECISION_LABEL: Readonly<Record<string, string>> = {
  merge: 'Delivery approval',
  unchecked_merge: 'Unchecked merge',
  self_change: 'Self-change',
};

/** The running check if any, otherwise the newest one. */
function relevantCheck(task: TaskRecord, checks: readonly TaskCheckRecord[]): TaskCheckRecord | null {
  const own = checks
    .filter((check) => check.taskRef === task.taskRef)
    .toSorted((a, b) => b.createdAt.localeCompare(a.createdAt));
  return own.find((check) => check.status === 'running') ?? own[0] ?? null;
}

function pendingDeliveryDecision(task: TaskRecord): DecisionRecord | undefined {
  return decisions.value.find((decision) => decision.status === 'open' &&
    DELIVERY_DECISION_KINDS.has(decision.kind) &&
    (decision.subjectRef === task.taskRef || decision.commandScope === task.taskRef));
}

function deliveryTarget(task: TaskRecord, project: ProjectRecord | undefined): string {
  switch (task.deliveryMode) {
    case 'pr': return 'open PR';
    case 'push': return `push ${task.branch ?? 'the task branch'}`;
    default: return `merge into ${project?.defaultBranch ?? 'default branch'}`;
  }
}

/** Delivery happens without an Inbox approval only for checked, non-self, auto-delivered local merges. */
function deliveryNeedsApproval(project: ProjectRecord | undefined): boolean {
  return !project || project.isSelfRepo || !project.autoDelivery || project.deliveryMode !== 'local_merge' || !project.checkCommand;
}

function checkStaleReason(task: TaskRecord, project: ProjectRecord, check: TaskCheckRecord): string | null {
  if (check.status !== 'passed') return null;
  if (check.command !== project.checkCommand) return 'check command changed';
  if (task.worktreeDirty) return 'worktree has uncommitted changes';
  if (!task.headCommit || check.candidateCommit !== task.headCommit) return 'candidate commit changed';
  if (project.readiness.defaultBranch !== project.defaultBranch) return 'base branch changed';
  const expectedBase = project.headCommit ?? project.readiness.headCommit ?? task.baseCommit;
  if (!expectedBase || check.baseCommit !== expectedBase) return 'base commit changed';
  return null;
}

function TaskCheckState({ task, project }: { readonly task: TaskRecord; readonly project: ProjectRecord | undefined }) {
  const [starting, setStarting] = useState(false);
  if (!project?.checkCommand) return null;
  const check = relevantCheck(task, taskChecks.value);
  const running = check?.status === 'running';
  const staleReason = check ? checkStaleReason(task, project, check) : null;
  const effectiveStatus: TaskCheckRecord['status'] | undefined = check
    ? staleReason ? 'invalidated' : check.status
    : undefined;
  const invalidationNote = check?.invalidatedReason ?? staleReason;

  async function run() {
    setStarting(true);
    try {
      await runTaskCheck(task.taskRef);
    } finally {
      setStarting(false);
    }
  }

  return html`
    <div class="row-wrap">
      <span class="check-badge" data-status=${effectiveStatus}>${effectiveStatus ? CHECK_LABEL[effectiveStatus] : 'Not checked'}</span>
      ${running && html`<span class="job-dot" aria-hidden="true"></span>`}
      <button type="button" class="btn btn-sm" disabled=${starting || running} onClick=${run}>
        ${starting ? 'Starting check…' : running ? 'Checking…' : 'Run check'}
      </button>
    </div>
    ${check
      ? html`
        <div class="check-summary" aria-label="Latest check">
          <code title=${check.command}>${check.command}</code>
          ${check.exitCode !== null && html`<span>exit code ${check.exitCode}</span>`}
          ${check.durationMs !== null && html`<span>${formatDurationMs(check.durationMs)}</span>`}
          <span>candidate <${Commit} value=${check.candidateCommit} /></span>
          ${check.jobRef && html`<${JobChip} jobRef=${check.jobRef} />`}
          ${check.artifactRef && html`<span>artifact <code title=${check.artifactRef}>${check.artifactRef}</code></span>`}
          ${check.summary && html`<span>${check.summary}</span>`}
          ${invalidationNote && html`<span>Invalidated: ${invalidationNote.replaceAll('_', ' ')}</span>`}
        </div>`
      : html`<div class="check-summary">Check command <code title=${project.checkCommand}>${project.checkCommand}</code> has not run yet.</div>`}
  `;
}

function PendingDeliveryBanner({ decision }: { readonly decision: DecisionRecord }) {
  const details = decision.details && typeof decision.details === 'object' ? decision.details as Record<string, unknown> : {};
  const mode = typeof details.deliveryMode === 'string' && details.deliveryMode in DELIVERY_MODE_LABEL
    ? DELIVERY_MODE_LABEL[details.deliveryMode as DeliveryMode]
    : null;
  const target = typeof details.targetBranch === 'string' ? details.targetBranch : null;
  return html`
    <div class="delivery-banner" role="status">
      <strong>Waiting for owner approval</strong>
      <span>
        ${DELIVERY_DECISION_LABEL[decision.kind] ?? decision.kind.replaceAll('_', ' ')}${mode ? ` · ${mode}` : ''}
        ${target && html` → <span class="ref">${target}</span>`}
      </span>
      <span class="spacer"></span>
      <button type="button" class="btn btn-primary btn-sm" onClick=${() => navigateTo('inbox', decision.ref)}>Open Inbox</button>
    </div>
  `;
}

const NO_DELIVERY_REASON: Readonly<Record<string, string>> = {
  owner_declined_delivery: 'Completed without delivery, as requested.',
  no_changes: 'Completed with no changes to deliver.',
};

function DeliveryResultCard({ task, project, result, candidateRepoPath }: {
  readonly candidateRepoPath: string | null;
  readonly task: TaskRecord;
  readonly project: ProjectRecord | undefined;
  readonly result: TaskDeliveryResult;
}) {
  if (result.kind === 'failed' || result.kind === 'uncertain') {
    return html`
      <div class="delivery-banner" data-status=${result.kind} role="status">
        <strong>${result.kind === 'failed' ? 'Delivery failed' : 'Delivery outcome uncertain'}</strong>
        <span>Attempted ${DELIVERY_MODE_LABEL[result.mode]}</span>
        ${result.candidateCommit && html`<span>candidate <${Commit} value=${result.candidateCommit} /></span>`}
        <time datetime=${result.attemptedAt} title=${absoluteTime(result.attemptedAt)}>${relativeTime(result.attemptedAt)}</time>
        <span>${result.error}</span>
        ${result.kind === 'uncertain' && html`<span>Check the destination before retrying.</span>`}
      </div>
    `;
  }

  let summary;
  switch (result.kind) {
    case 'local_merge':
      summary = html`
        <strong>Merged into <span class="ref">${result.targetBranch}</span></strong>
        <span><${Commit} value=${result.candidateCommit} />${' → '}<${Commit} value=${result.mergedCommit} /></span>`;
      break;
    case 'none':
      summary = html`
        <strong>${result.reason ? NO_DELIVERY_REASON[result.reason] ?? `Not delivered: ${result.reason.replaceAll('_', ' ')}` : 'Completed without delivery'}</strong>
        ${result.candidateCommit && html`<span>candidate <${Commit} value=${result.candidateCommit} /></span>`}`;
      break;
    case 'push':
      summary = html`
        <strong>Pushed to <span class="ref">${result.remoteName}/${result.remoteBranch}</span></strong>
        <span><${Commit} value=${result.candidateCommit} />${' → '}<${Commit} value=${result.pushedCommit} /></span>`;
      break;
    case 'pr': {
      const safeHref = safeExternalHttpUrl(result.prUrl);
      summary = html`
        <strong>
          Pull request ${safeHref
            ? html`<a href=${safeHref} target="_blank" rel="noopener noreferrer">#${result.prNumber}</a>`
            : html`<code title=${result.prUrl}>#${result.prNumber}</code>`}
        </strong>
        <span><span class="ref">${result.baseBranch}</span> ← <span class="ref">${result.headBranch}</span></span>
        <span>candidate <${Commit} value=${result.candidateCommit} /></span>`;
      break;
    }
  }

  const local = result.kind === 'local_merge' || result.kind === 'none';
  const fetchRef = result.kind === 'local_merge' ? result.targetBranch : task.branch ?? (result.candidateCommit || null);
  const fetchRepo = result.kind === 'local_merge' ? project?.repoPath : candidateRepoPath ?? project?.repoPath;
  // The candidate path names `private.git` as soon as the task is private, before isolation has moved the branch there.
  const isolationPending = result.kind !== 'local_merge' && task.gitIsolationPending === true;
  const fetchCommand = local && !isolationPending && fetchRepo && fetchRef
    ? `git fetch ${shellQuote(fetchRepo)} ${shellQuote(fetchRef)}`
    : null;
  return html`
    <section class="card delivery-result" aria-label="Delivery result">
      <div class="row-wrap meta">
        ${summary}
        <time datetime=${result.deliveredAt} title=${absoluteTime(result.deliveredAt)}>${relativeTime(result.deliveredAt)}</time>
      </div>
      ${local && html`
        <div class="row-wrap">
          <a class="btn btn-sm" href=${`/api/tasks/${encodeURIComponent(task.taskRef)}/patch`}
            download=${`${shortId(task.taskRef)}.patch`}>Download .patch</a>
        </div>`}
      ${fetchCommand && html`<${CopyCommand} command=${fetchCommand} />`}
      ${local && isolationPending && fetchRef && html`<${IsolationPendingFetchNote} />`}
    </section>
  `;
}

/** Stands in for the candidate `git fetch` command until privacy isolation has moved the branch to `private.git`. */
function IsolationPendingFetchNote() {
  return html`
    <div class="warning-edge isolation-pending-note" role="status">
      The candidate branch is awaiting privacy isolation. A private <code>git fetch</code> command will appear here once
      it has moved to the task's private repository; download the .patch meanwhile.
    </div>
  `;
}

/** The task's model spend (each child worker once) and its optional own cap. */
function TaskSpendLine({ task }: { readonly task: TaskRecord }) {
  const spend = taskSpend.value;
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  if (!spend) return null;
  const value = draft ?? (spend.capUsd === null ? '' : String(spend.capUsd));
  const amount = Number(value);
  const valid = value.trim() === '' || (Number.isFinite(amount) && amount >= 0);
  async function save() {
    if (!valid || saving) return;
    setSaving(true);
    try {
      if (await setTaskBudget(task.taskRef, value.trim() === '' ? null : amount)) setDraft(null);
    } finally {
      setSaving(false);
    }
  }
  const cost = spend.costUsd === null ? (spend.calls > 0 ? 'unpriced' : '$0.00') : `$${spend.costUsd.toFixed(2)}`;
  return html`
    <details class="detail-secondary task-spend">
      <summary>
        <span>Spend ${cost}${spend.capUsd !== null ? ` of $${spend.capUsd.toFixed(2)}` : ''}</span>
        <span class="detail-secondary-hint">
          ${spend.calls} ${spend.calls === 1 ? 'call' : 'calls'}${spend.hasUnpriced ? ` · ${spend.unpricedTokens.toLocaleString()} unpriced tokens` : ''}
        </span>
      </summary>
      <div class="stack">
        ${spend.workers.length > 0 && html`
          <ul class="queue-list">
            ${spend.workers.map((worker) => html`
              <li class="queue-item" key=${`${worker.workerRef}:${worker.provider}/${worker.modelId}`}>
                <span class="queue-text">${worker.role} · ${worker.provider}/${worker.modelId}</span>
                <span class="meta">${worker.costUsd === null ? 'unpriced' : `$${worker.costUsd.toFixed(4)}`} · ${worker.calls}</span>
              </li>`)}
          </ul>`}
        <div class="row-wrap">
          <label class="field">
            <span class="field-label">Task spend cap (USD)</span>
            <input class="input" type="number" min="0" step="0.01" inputmode="decimal" placeholder="No cap" value=${value}
              onInput=${(event: Event) => setDraft((event.currentTarget as HTMLInputElement).value)} />
          </label>
          <button type="button" class="btn btn-sm" disabled=${saving || !valid || draft === null} onClick=${save}>
            ${saving ? 'Saving…' : 'Save cap'}
          </button>
        </div>
        <p class="meta">Applies alongside the daily and monthly caps. Reaching it pauses the task and asks in the Inbox.</p>
      </div>
    </details>
  `;
}

function TaskJobStrip() {
  const all = taskJobs.value;
  const recent = all.filter((job) => job.status !== 'running')
    .toSorted((a, b) => (b.completedAt ?? b.updatedAt).localeCompare(a.completedAt ?? a.updatedAt))
    .slice(0, 3);
  const visible = [...all.filter((job) => job.status === 'running'), ...recent];
  if (visible.length === 0) return null;
  return html`
    <div class="job-strip" aria-label="Background jobs">
      ${visible.map((job) => html`
        <span class="row" key=${job.jobRef}>
          <${JobChip} jobRef=${job.jobRef} />
          ${job.status === 'running' && html`<span class="job-dot" aria-hidden="true"></span>`}
          <span>${job.status}${job.status !== 'running' && job.durationMs !== null ? ` after ${formatDurationMs(job.durationMs)}` : ''}</span>
          ${job.status === 'running' && html`<${CancelJobButton} jobRef=${job.jobRef} />`}
        </span>`)}
    </div>
  `;
}

function TaskDetail({ task, listRef }: {
  readonly task: TaskRecord;
  readonly listRef: RefObject<HTMLElement | null>;
}) {
  const cancelDialog = useRef<HTMLDialogElement>(null);
  const completeDialog = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false);
  const [forceCleanup, setForceCleanup] = useState(false);
  const [cancelReason, setCancelReason] = useState('');
  const [completeSummary, setCompleteSummary] = useState('');
  const [deliver, setDeliver] = useState(true);
  const [dialogError, setDialogError] = useState<string | null>(null);

  const project = projectFor(task.projectRef);
  const status = TASK_STATUS[task.status];
  const lead = taskLeadWorker.value;
  const leadEffort = lead ? workerEffort(lead) : null;
  const diff = taskDiff.value?.taskRef === task.taskRef ? taskDiff.value : null;
  const candidateRepoPath = taskCandidateRepoPath.value;
  const hasChanges = Boolean(
    (diff && (diff.files.length > 0 || diff.hasUncommittedChanges)) ||
    (task.headCommit && task.baseCommit && task.headCommit !== task.baseCommit),
  );
  const pendingDelivery = pendingDeliveryDecision(task);
  const needsApproval = deliveryNeedsApproval(project);
  const canPause = task.status === 'running' || task.status === 'queued';
  const canResume = task.status === 'paused';
  // An open delivery approval replaces the direct completion action.
  const canComplete = !pendingDelivery &&
    (task.status === 'running' || task.status === 'paused' || task.status === 'waiting_owner') && hasChanges;
  const canCancel = !isTerminalTask(task);
  const originChat = task.originChatRef ? chats.value.find((chat) => chat.chatRef === task.originChatRef) : undefined;
  const target = deliveryTarget(task, project);
  const deliveryLabel = needsApproval ? `Complete & request ${target}` : `Complete & ${target}`;
  const retainedWorktreeWorkers = new Set<string>();
  for (const entry of taskActivity.value) {
    if (entry.kind === 'worktree_retained' && typeof entry.data?.workerRef === 'string') {
      retainedWorktreeWorkers.add(entry.data.workerRef);
    }
  }
  const implWorktrees = taskWorkers.value.filter((worker) =>
    worker.role === 'impl' && worker.worktreePath &&
    (worker.integrationStatus !== 'integrated' || retainedWorktreeWorkers.has(worker.workerRef)));
  const worktreeCount = (task.worktreePath ? 1 : 0) + implWorktrees.length;

  async function run(action: () => Promise<unknown>) {
    setBusy(true);
    await action();
    setBusy(false);
  }

  function openDialog(dialog: HTMLDialogElement | null) {
    setDialogError(null);
    if (!dialog || dialog.open) return;
    dialog.returnValue = '';
    dialog.showModal();
  }

  function openCancelDialog() {
    setForceCleanup(false);
    openDialog(cancelDialog.current);
  }

  function onDialogClose(event: Event) {
    const dialog = event.currentTarget as HTMLDialogElement;
    dialog.returnValue = '';
    setDialogError(null);
    if (dialog === cancelDialog.current) setForceCleanup(false);
  }

  async function confirmCancel() {
    setBusy(true);
    const result = await cancelTask(task.taskRef, {
      ...(forceCleanup ? { forceWorktreeCleanup: true } : {}),
      ...(cancelReason.trim() ? { reason: cancelReason.trim() } : {}),
    });
    setBusy(false);
    if (result) cancelDialog.current?.close();
    else setDialogError(takeStoreError('The task could not be cancelled.'));
  }

  async function confirmComplete() {
    setBusy(true);
    const result = await completeTask(task.taskRef, {
      deliver,
      ...(completeSummary.trim() ? { summary: completeSummary.trim() } : {}),
    });
    setBusy(false);
    if (result) completeDialog.current?.close();
    else setDialogError(takeStoreError('The task could not be completed.'));
  }

  function onTabKey(event: KeyboardEvent) {
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
    const index = TABS.findIndex(({ id }) => id === activeTab.peek());
    const next = TABS[(index + (event.key === 'ArrowRight' ? 1 : TABS.length - 1)) % TABS.length];
    activeTab.value = next.id;
    document.getElementById(`task-tab-${next.id}`)?.focus();
    event.preventDefault();
  }

  const tab = activeTab.value;

  return html`
    <section class="detail-pane" aria-labelledby="task-detail-title">
      <${MobileBackBar} listRef=${listRef} />
      <header class="detail-header">
        <div class="row-wrap">
          <span class="status-dot ${status.dot}">${status.label}</span>
          <span class="badge">${task.privacyTier}</span>
          ${project?.isSelfRepo && html`<span class="self-repo-badge">Self repo — check required</span>`}
          ${task.worktreeDirty && html`<span class="badge badge-warn">uncommitted changes</span>`}
        </div>
        <h2 class="detail-title" id="task-detail-title">${task.title}</h2>
        ${lead && html`
          <div class="detail-roles" title=${lead.workerRef}>
            lead · ${workerModel(lead)}${leadEffort ? ` · ${leadEffort}` : ''}
          </div>`}
        <div class="detail-meta">
          <span class="ref">${taskHandle(task)}</span>
          ${project && html`<span>${project.name}</span>`}
          <span>${DELIVERY_MODE_LABEL[task.deliveryMode]}</span>
          ${task.originKind === 'chat' && task.originChatRef
            ? html`<button type="button" class="btn-link" onClick=${() => navigateTo('chats', task.originChatRef ?? undefined)}>
                From chat: ${originChat?.title || shortId(task.originChatRef)}
              </button>`
            : task.originRuleRef
              ? html`<span>From rule: ${task.originRuleRef === 'rule:errors' ? 'grouped errors' : task.originRuleRef === 'rule:audit' ? 'audit' : task.originRuleRef}</span>`
              : html`<span>From board</span>`}
          <time datetime=${task.updatedAt} title=${absoluteTime(task.updatedAt)}>Updated ${relativeTime(task.updatedAt)}</time>
        </div>
        ${(task.branch || task.baseCommit || task.worktreePath || task.workerSessionRef) && html`
          <details class="detail-secondary" open=${!isNarrowScreen()}>
            <summary>
              ${task.baseCommit
                ? html`
                  <span>
                    <span class="ref" title=${task.baseCommit}>${task.baseCommit.slice(0, 8)}</span>
                    ${' → '}<span class="ref" title=${task.headCommit ?? undefined}>${task.headCommit?.slice(0, 8) ?? 'new'}</span>
                  </span>
                  <span class="detail-secondary-hint">Details</span>`
                : html`<span>Details</span>`}
            </summary>
            <div class="detail-meta">
              ${task.branch && html`<span>branch <span class="ref">${task.branch}</span></span>`}
              ${task.worktreePath && html`<span>worktree <span class="ref">${task.worktreePath}</span></span>`}
              ${task.workerSessionRef && html`<span class="ref">${leadHandle(task)}</span>`}
            </div>
          </details>`}
        <${TaskCheckState} task=${task} project=${project} />
        <${TaskSpendLine} task=${task} />
        ${task.error && html`<div class="error-banner">${task.error}</div>`}
        ${pendingDelivery && html`<${PendingDeliveryBanner} decision=${pendingDelivery} />`}
        ${task.deliveryResult && html`<${DeliveryResultCard} task=${task} project=${project} result=${task.deliveryResult} candidateRepoPath=${candidateRepoPath ?? diff?.fetchRepoPath ?? null} />`}
        <div class="detail-actions">
          ${canPause && html`
            <button type="button" class="btn btn-sm" disabled=${busy} onClick=${() => run(() => pauseTask(task.taskRef))}>Pause</button>`}
          ${canResume && html`
            <button type="button" class="btn btn-sm" disabled=${busy} onClick=${() => run(() => resumeTask(task.taskRef))}>Resume</button>`}
          ${canComplete && html`
            <button type="button" class="btn btn-primary btn-sm" disabled=${busy} onClick=${() => openDialog(completeDialog.current)}>
              ${deliveryLabel}
            </button>`}
          ${canCancel && html`
            <button type="button" class="btn btn-danger btn-sm" disabled=${busy} onClick=${openCancelDialog}>
              Cancel task
            </button>`}
        </div>
        <${TaskJobStrip} />
      </header>

      <div class="tabs" role="tablist" aria-label="Task detail sections" onKeyDown=${onTabKey}>
        ${TABS.map(({ id, label }) => html`
          <button type="button" role="tab" key=${id} id=${`task-tab-${id}`} class="tab-btn"
            aria-selected=${tab === id ? 'true' : 'false'} aria-controls=${`task-panel-${id}`}
            tabindex=${tab === id ? 0 : -1} onClick=${() => { activeTab.value = id; }}>
            ${label}
          </button>`)}
      </div>
      <div class="tab-panel" role="tabpanel" id=${`task-panel-${tab}`} aria-labelledby=${`task-tab-${tab}`}>
        ${tab === 'activity' && html`<${ActivityTab} task=${task} />`}
        ${tab === 'diff' && html`<${DiffTab} task=${task} project=${project} diff=${diff} candidateRepoPath=${candidateRepoPath} />`}
        ${tab === 'transcript' && html`<${TranscriptTab} task=${task} />`}
      </div>
      ${tab === 'transcript' && html`<${TaskComposer} task=${task} />`}

      <dialog ref=${cancelDialog} aria-labelledby="cancel-task-title" closedby="any" onClose=${onDialogClose}>
        <h2 class="dialog-title" id="cancel-task-title">Cancel “${task.title}”?</h2>
        <div class="dialog-body">
          <p>The task stops now and cannot be resumed. Pause it instead if you may want to continue.</p>
          ${worktreeCount > 0
            ? html`
              <div class="risk-notice">
                <p class="risk-notice-title">
                  ${worktreeCount === 1 ? 'This worktree will be removed' : `These ${worktreeCount} worktrees will be removed`}
                </p>
                <ul>
                  ${task.worktreePath && html`
                    <li><span class="mono">${task.worktreePath}</span> — task worktree${task.worktreeDirty ? ', has uncommitted changes' : ''}</li>`}
                  ${implWorktrees.map((worker) => html`
                    <li key=${worker.workerRef}><span class="mono">${worker.worktreePath}</span> — ${workerHandle(worker)} worktree</li>`)}
                </ul>
                <p>
                  Removing a worktree deletes its uncommitted and untracked files.
                  ${task.branch ? html` The branch <span class="ref">${task.branch}</span> is kept.` : ''}
                </p>
              </div>
              <label class="check-row">
                <input type="checkbox" checked=${forceCleanup} onChange=${(event: Event) => setForceCleanup(inputChecked(event))} />
                Delete worktrees even if they have uncommitted or untracked files
              </label>
              <p class="field-hint">Unchecked, a worktree with uncommitted changes is kept so you can recover them.</p>`
            : html`<p class="meta">This task has no worktree yet, so no files are affected.</p>`}
          <div class="field">
            <label for="cancel-task-reason">Reason <span class="muted">(optional)</span></label>
            <input id="cancel-task-reason" class="input" type="text" value=${cancelReason}
              onInput=${(event: Event) => setCancelReason(inputValue(event))} />
          </div>
          ${dialogError && html`<div class="error-banner" role="alert">${dialogError}</div>`}
        </div>
        <div class="dialog-actions">
          <button type="button" class="btn" autofocus onClick=${() => cancelDialog.current?.close()}>Keep working</button>
          <button type="button" class="btn btn-danger" disabled=${busy} onClick=${confirmCancel}>
            ${busy ? 'Cancelling…' : 'Cancel task'}
          </button>
        </div>
      </dialog>

      <dialog ref=${completeDialog} aria-labelledby="complete-task-title" closedby="any" onClose=${onDialogClose}>
        <h2 class="dialog-title" id="complete-task-title">${deliveryLabel}?</h2>
        <div class="dialog-body">
          <p>
            Neul marks the task completed and delivers <span class="ref">${task.branch ?? 'the task branch'}</span>
            ${' '}by ${DELIVERY_MODE_LABEL[task.deliveryMode].toLowerCase()}
            ${task.deliveryMode === 'local_merge' && html` into <span class="ref">${project?.defaultBranch ?? 'the default branch'}</span>`}.
          </p>
          ${needsApproval && html`
            <p class="meta">
              Nothing is delivered until you approve it in Inbox${project?.checkCommand ? ', after a passing check' : ''}.
            </p>`}
          ${diff?.hasUncommittedChanges && html`
            <div class="warning-edge">The worktree has uncommitted changes. Ask the lead to commit them first if they should be delivered.</div>`}
          <label class="check-row">
            <input type="checkbox" checked=${deliver} onChange=${(event: Event) => setDeliver(inputChecked(event))} />
            Deliver changes (uncheck to complete without delivering)
          </label>
          <div class="field">
            <label for="complete-task-summary">Summary <span class="muted">(optional)</span></label>
            <textarea id="complete-task-summary" class="textarea" rows="3" value=${completeSummary}
              onInput=${(event: Event) => setCompleteSummary(inputValue(event))}></textarea>
          </div>
          ${dialogError && html`<div class="error-banner" role="alert">${dialogError}</div>`}
        </div>
        <div class="dialog-actions">
          <button type="button" class="btn" autofocus onClick=${() => completeDialog.current?.close()}>Not yet</button>
          <button type="button" class="btn btn-primary" disabled=${busy} onClick=${confirmComplete}>
            ${busy ? 'Working…' : deliver ? deliveryLabel : 'Complete without delivery'}
          </button>
        </div>
      </dialog>

      <${WorkerDetailDialog} task=${task} />
    </section>
  `;
}

/* ------------------------------------------------------------------ */
/* Roster & impl worker detail                                         */
/* ------------------------------------------------------------------ */

function RosterRow({ task, worker, overlapFiles }: {
  readonly task: TaskRecord;
  readonly worker: WorkerSessionRecord;
  readonly overlapFiles: readonly string[];
}) {
  const isImpl = worker.role === 'impl';
  const handle = workerHandle(worker);
  const effort = workerEffort(worker);
  const conflicts = worker.conflictFiles ?? [];
  const overlapByWorker = taskOverlapByWorker.value;
  const hasPerWorkerOverlap = Object.keys(overlapByWorker).length > 0;
  const workerOverlaps = hasPerWorkerOverlap ? (overlapByWorker[worker.workerRef] ?? []) : overlapFiles;
  const overlapping = isImpl && (conflicts.length > 0 || (workerOverlaps.length > 0 && worker.status === 'running'));
  const overlapTitle = [...new Set([...conflicts, ...workerOverlaps])].join('\n');
  const note = worker.label ?? worker.summary;
  return html`
    <li class="roster-row">
      ${isImpl
        ? html`
          <button type="button" class="roster-worker-btn" title=${worker.workerRef} aria-haspopup="dialog"
            onClick=${() => void selectTaskWorker(task.taskRef, worker.workerRef)}>${handle}</button>`
        : html`<span class="ref" title=${worker.workerRef}>${handle}</span>`}
      <span class="status-dot ${WORKER_STATUS_DOT[worker.status] ?? ''}">${worker.status}</span>
      <span><span class="ref">${workerModel(worker)}</span>${effort ? ` · ${effort}` : ''}</span>
      ${isImpl && html`
        <span class="integration-badge" data-status=${worker.integrationStatus ?? 'waiting'}>
          ${INTEGRATION_LABEL[worker.integrationStatus ?? 'waiting']}
        </span>`}
      ${isImpl && conflicts.length > 0 && html`
        <span>${conflicts.length} ${conflicts.length === 1 ? 'conflict' : 'conflicts'}</span>`}
      ${overlapping && html`<span class="overlap-badge" title=${overlapTitle}>Overlap</span>`}
      ${isImpl && worker.worktreePath && html`
        <span class="hide-narrow">worktree <span class="ref">${worker.worktreePath}</span></span>`}
      ${note && html`<span class="roster-summary">${note}</span>`}
    </li>
  `;
}

function TaskRoster({ task }: { readonly task: TaskRecord }) {
  const lead = taskLeadWorker.value;
  const workers = taskWorkers.value.filter((worker) => worker.workerRef !== lead?.workerRef);
  const overlapFiles = taskOverlapFiles.value;
  const leadRef = lead?.workerRef ?? task.workerSessionRef;
  if (!lead && workers.length === 0) return null;
  const running = workers.filter((worker) => worker.status === 'running').length;
  const counts = workers.length === 0
    ? 'No subagents'
    : `${workers.length} ${workers.length === 1 ? 'subagent' : 'subagents'}${running > 0 ? `, ${running} running` : ', all finished'}`;
  return html`
    <section class="roster" aria-label="Task roster">
      <header class="roster-header">
        <strong class="mono">${leadRef ? `@lead/${shortId(leadRef)}` : 'Roster'}</strong>
        <span class="roster-summary">${counts} · Peak parallel impl: ${task.peakConcurrentImpl ?? 0}</span>
      </header>
      <ul class="roster-list">
        ${lead && html`<${RosterRow} key=${lead.workerRef} task=${task} worker=${lead} overlapFiles=${overlapFiles} />`}
        ${workers.map((worker) => html`
          <${RosterRow} key=${worker.workerRef} task=${task} worker=${worker} overlapFiles=${overlapFiles} />`)}
      </ul>
    </section>
  `;
}

function WorkerDetailBody({ detail }: { readonly detail: WorkerDetail }) {
  const { worker, diff } = detail;
  const effort = workerEffort(worker);
  const conflicts = worker.conflictFiles ?? [];
  const patches = diff ? splitPatchByFile(diff.patch) : new Map<string, string>();
  const handle = workerHandle(worker);
  return html`
    <div class="detail-meta">
      <span class="status-dot ${WORKER_STATUS_DOT[worker.status] ?? ''}">${worker.status}</span>
      <span class="integration-badge" data-status=${worker.integrationStatus ?? 'waiting'}>
        ${INTEGRATION_LABEL[worker.integrationStatus ?? 'waiting']}
      </span>
      <span><span class="ref">${workerModel(worker)}</span>${effort ? ` · ${effort}` : ''}</span>
    </div>
    <div class="detail-meta">
      ${worker.branch && html`<span>branch <span class="ref">${worker.branch}</span></span>`}
      <span><${Commit} value=${worker.baseCommit} />${' → '}<${Commit} value=${worker.headCommit} /></span>
      ${worker.worktreePath && html`<span>worktree <span class="ref">${worker.worktreePath}</span></span>`}
      ${worker.artifactRef && html`<span>artifact <code title=${worker.artifactRef}>${worker.artifactRef}</code></span>`}
    </div>
    ${worker.summary && html`<div class="md-body"><${MarkdownContent} content=${worker.summary} /></div>`}
    ${conflicts.length > 0 && html`
      <section class="section" aria-labelledby="worker-conflicts-title">
        <h3 class="section-title" id="worker-conflicts-title">Conflicting files</h3>
        <ul class="conflict-files">
          ${conflicts.map((file) => html`<li key=${file}>${file}</li>`)}
        </ul>
      </section>`}
    <section class="section" aria-labelledby="worker-diff-title">
      <h3 class="section-title" id="worker-diff-title">Diff</h3>
      ${diff === null
        ? html`<p class="muted">No diff is available for this worker — its worktree may not exist yet or was already removed.</p>`
        : diff.files.length === 0
          ? html`<p class="muted">No file changes${diff.hasUncommittedChanges ? ' committed yet' : ''}.</p>`
          : html`
            ${diff.truncated && html`<div class="warning-edge">The diff is truncated.</div>`}
            <div>${diff.files.map((file) => html`
              <${DiffFileCard} key=${file.path} file=${file} patch=${file.patch ?? patches.get(file.path)} />`)}</div>`}
    </section>
    <section class="section" aria-labelledby="worker-transcript-title">
      <h3 class="section-title" id="worker-transcript-title">Transcript</h3>
      <${TranscriptFeed}
        messages=${detail.messages}
        jobs=${detail.jobs}
        conversationId=${worker.conversationId}
        authorLabel=${handle}
        userLabel="Assignment"
        turnRunning=${worker.status === 'running'}
        className="stack"
        ariaLabel=${`${handle} transcript`}
        emptyText="This worker has no transcript yet." />
    </section>
  `;
}

/** Native modal for one `impl` worker, driven by `selectedWorkerRef`. */
function WorkerDetailDialog({ task }: { readonly task: TaskRecord }) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const workerRef = selectedWorkerRef.value;
  const detail = selectedWorkerDetail.value;
  const loadingDetail = selectedWorkerLoading.value;

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (workerRef !== null && !dialog.open) {
      dialog.returnValue = '';
      dialog.showModal();
    } else if (workerRef === null && dialog.open) {
      dialog.close();
    }
  }, [workerRef]);

  function onClose(event: Event) {
    (event.currentTarget as HTMLDialogElement).returnValue = '';
    if (selectedWorkerRef.peek() !== null) closeTaskWorker();
  }

  const title = detail ? workerHandle(detail.worker) : workerRef ? `@impl/${shortId(workerRef)}` : 'Worker';
  let body;
  if (workerRef === null) body = null;
  else if (loadingDetail && !detail) body = html`<p class="muted" role="status">Loading worker…</p>`;
  else if (!detail) body = html`<p class="muted">This worker's details could not be loaded.</p>`;
  else body = html`<${WorkerDetailBody} detail=${detail} />`;

  return html`
    <dialog ref=${dialogRef} class="worker-detail-dialog" closedby="any" aria-labelledby="worker-detail-title"
      onClose=${onClose} onCancel=${(event: Event) => { (event.currentTarget as HTMLDialogElement).returnValue = ''; }}>
      <h2 class="dialog-title" id="worker-detail-title">
        ${title} <span class="muted">on ${task.title}</span>
      </h2>
      <div class="dialog-body">${body}</div>
      <div class="dialog-actions">
        <button type="button" class="btn" autofocus onClick=${closeTaskWorker}>Close</button>
      </div>
    </dialog>
  `;
}


/* ------------------------------------------------------------------ */
/* Tabs                                                                */
/* ------------------------------------------------------------------ */

function ActivityTab({ task }: { readonly task: TaskRecord }) {
  const entries = taskActivity.value.toSorted((a, b) => a.createdAt.localeCompare(b.createdAt) || a.activityId - b.activityId);
  return html`
    <${TaskRoster} task=${task} />
    ${entries.length === 0 && html`<p class="muted">No activity yet.</p>`}
    ${entries.map((entry) => html`
      <article class="activity-entry" key=${entry.activityId}>
        <div class="activity-meta">
          <span class="activity-author">${entry.kind.replaceAll('_', ' ')}</span>
          <time datetime=${entry.createdAt} title=${absoluteTime(entry.createdAt)}>${relativeTime(entry.createdAt)}</time>
        </div>
        <p>${entry.message}</p>
      </article>`)}
  `;
}

const MAX_DIFF_LINES = 1500;

function splitPatchByFile(patch: string): Map<string, string> {
  const files = new Map<string, string>();
  for (const part of patch.split(/^(?=diff --git )/m)) {
    const header = /^diff --git a\/(.+?) b\/(.+)$/m.exec(part);
    if (header) files.set(header[2], part);
  }
  return files;
}

function diffLineClass(line: string): string {
  if (line.startsWith('@@') || line.startsWith('\\')) return 'diff-line diff-line-hunk';
  if (line.startsWith('+')) return 'diff-line diff-line-add';
  if (line.startsWith('-')) return 'diff-line diff-line-del';
  return 'diff-line';
}

function DiffFileCard({ file, patch }: { readonly file: TaskDiffFile; readonly patch: string | undefined }) {
  let lines: string[] = [];
  if (patch) {
    const all = patch.split('\n');
    const firstHunk = all.findIndex((line) => line.startsWith('@@'));
    lines = firstHunk === -1 ? [] : all.slice(firstHunk);
    if (lines.at(-1) === '') lines.pop();
  }
  const hidden = Math.max(0, lines.length - MAX_DIFF_LINES);
  return html`
    <article class="diff-file">
      <header class="diff-file-header">
        <span class="diff-file-path" title=${file.path}>
          ${file.oldPath && file.oldPath !== file.path ? `${file.oldPath} → ${file.path}` : file.path}
        </span>
        ${file.status !== 'modified' && html`<span class="badge">${file.status}</span>`}
        <span class="diff-stat">
          <span class="sr-only">${file.additions} additions, ${file.deletions} deletions</span>
          <span aria-hidden="true">+${file.additions} / -${file.deletions}</span>
        </span>
      </header>
      ${file.binary
        ? html`<div class="diff-pre"><span class="diff-line diff-line-hunk">Binary file not shown.</span></div>`
        : lines.length === 0
          ? html`<div class="diff-pre"><span class="diff-line diff-line-hunk">No textual changes to show.</span></div>`
          : html`
            <pre class="diff-pre">${lines.slice(0, MAX_DIFF_LINES).map((line, index) => html`
              <span class=${diffLineClass(line)} key=${index}>${line || ' '}</span>`)}${hidden > 0 && html`
              <span class="diff-line diff-line-hunk">… ${hidden} more lines — download the .patch to see everything</span>`}</pre>`}
    </article>
  `;
}

function DiffTab({ task, project, diff, candidateRepoPath }: {
  readonly candidateRepoPath: string | null;
  readonly task: TaskRecord;
  readonly project: ProjectRecord | undefined;
  readonly diff: TaskDiff | null;
}) {
  if (!diff) {
    return html`<p class="muted">${task.worktreePath || task.baseCommit ? 'Loading diff…' : 'No changes yet — the task has not started work.'}</p>`;
  }

  const patches = splitPatchByFile(diff.patch);
  const additions = diff.files.reduce((sum, file) => sum + file.additions, 0);
  const deletions = diff.files.reduce((sum, file) => sum + file.deletions, 0);
  const fetchRepo = candidateRepoPath ?? diff.fetchRepoPath ?? project?.repoPath;
  // While isolation is pending the candidate path already names `private.git`, which does not hold the branch yet.
  const isolationPending = task.gitIsolationPending === true;
  const fetchCommand = !isolationPending && fetchRepo && task.branch
    ? `git fetch ${shellQuote(fetchRepo)} ${shellQuote(task.branch)}`
    : null;

  return html`
    <div class="row-wrap meta">
      <span>${diff.files.length} ${diff.files.length === 1 ? 'file' : 'files'}</span>
      <span>+${additions} / -${deletions}</span>
      <span>
        <span class="ref" title=${diff.baseCommit}>${diff.baseCommit.slice(0, 8)}</span>
        ${' → '}<span class="ref" title=${diff.headCommit ?? undefined}>${diff.headCommit?.slice(0, 8) ?? 'working tree'}</span>
      </span>
      <span>${diff.objectFormat === 'sha256' ? 'SHA-256' : 'SHA-1'}</span>
      <span class="spacer"></span>
      <a class="btn btn-sm" href=${`/api/tasks/${encodeURIComponent(task.taskRef)}/patch`}
        download=${`${shortId(task.taskRef)}.patch`}>Download .patch</a>
    </div>
    ${diff.hasUncommittedChanges && html`
      <div class="warning-edge">Includes uncommitted changes in the worktree; <code>git fetch</code> gets committed work only.</div>`}
    ${diff.truncated && html`<div class="warning-edge">The diff is truncated. Download the .patch for the full change.</div>`}
    ${fetchCommand && html`<${CopyCommand} command=${fetchCommand} />`}
    ${isolationPending && task.branch && html`<${IsolationPendingFetchNote} />`}
    ${diff.files.length === 0
      ? html`<p class="muted">No file changes yet.</p>`
      : html`<div>${diff.files.map((file) => html`
          <${DiffFileCard} key=${file.path} file=${file} patch=${file.patch ?? patches.get(file.path)} />`)}</div>`}
  `;
}

function decisionPrompt(decision: DecisionRecord): string {
  const details = decision.details && typeof decision.details === 'object' ? decision.details as Record<string, unknown> : {};
  for (const key of ['question', 'prompt', 'message', 'summary', 'title']) {
    if (typeof details[key] === 'string' && details[key]) return details[key];
  }
  return decision.kind.replaceAll('_', ' ');
}

function TranscriptTab({ task }: { readonly task: TaskRecord }) {
  const open = decisions.value.filter((decision) => decision.subjectRef === task.taskRef && decision.status === 'open');
  const sent = instructionsForTask(task.taskRef);
  const messages = taskMessages.value;
  const lead = task.workerSessionRef ? `@lead/${shortId(task.workerSessionRef)}` : 'Lead';
  return html`
    ${open.map((decision) => html`
      <article class="msg-card msg-decision" key=${decision.ref}>
        <div class="msg-meta">
          <span class="msg-author">${/question/i.test(decision.kind) ? 'Question' : 'Decision needed'}</span>
          <time datetime=${decision.createdAt}>${relativeTime(decision.createdAt)}</time>
        </div>
        <p>${decisionPrompt(decision)}</p>
        <div class="msg-footer">
          <button type="button" class="btn btn-sm" onClick=${() => navigateTo('inbox', decision.ref)}>Answer in Inbox</button>
        </div>
      </article>`)}
    ${messages.length === 0
      ? html`
        <article class="msg-card msg-user">
          <div class="msg-meta"><span class="msg-author">Prompt</span>
            <time datetime=${task.createdAt}>${relativeTime(task.createdAt)}</time></div>
          <div class="md-body"><${MarkdownContent} content=${task.prompt} /></div>
        </article>`
      : html`
        <details class="collapsed-run">
          <summary class="tool-summary">Task prompt · ${relativeTime(task.createdAt)}</summary>
          <div class="md-body"><${MarkdownContent} content=${task.prompt} /></div>
        </details>`}
    <${TranscriptFeed}
      messages=${messages}
      jobs=${taskJobs.value}
      conversationId=${task.conversationId}
      turnRunning=${task.status === 'running'}
      authorLabel=${lead}
      userLabel="To the lead"
      runningText=${`${lead} is working…`}
      emptyText=${task.status === 'queued' ? 'The lead has not started yet.' : 'No lead transcript yet.'}
      ariaLabel="Lead transcript"
      className="stack" />
    ${task.summary && html`
      <article class="msg-card msg-report">
        <div class="msg-meta"><span class="msg-author">Summary</span></div>
        <div class="md-body"><${MarkdownContent} content=${task.summary} /></div>
      </article>`}
    ${sent.length > 0 && html`
      <section class="section" aria-labelledby="task-sent-heading">
        <h3 class="section-title" id="task-sent-heading">Instructions to the lead</h3>
        <ul class="queue-list">
          ${sent.map((instruction) => html`
            <li class="queue-item" key=${instruction.instructionRef}>
              <span class="badge">${instruction.mode}</span>
              <span class="queue-text" title=${instruction.content}>${instruction.content}</span>
              ${instruction.targetTurnRef && html`
                <span class="queue-turn ref" title=${instruction.targetTurnRef}>${turnHandle(instruction.targetTurnRef)}</span>`}
              <span class=${instruction.status === 'missed' ? 'queue-status badge badge-warn' : 'queue-status'}>
                ${instructionStatusText(instruction)}
              </span>
            </li>`)}
        </ul>
      </section>`}
  `;
}

function TaskComposer({ task }: { readonly task: TaskRecord }) {
  const [message, setMessage] = useState('');
  const [mode, setMode] = useState<InstructionMode>('queue');
  const [sending, setSending] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const running = task.status === 'running';
  const activeTurnRef = running ? activeTaskTurnRef(task.taskRef) : null;
  const effectiveMode: InstructionMode = running ? mode : 'queue';
  const closed = isTerminalTask(task);

  async function send(event: Event) {
    event.preventDefault();
    const text = message.trim();
    if (!text || sending || closed) return;
    setSending(true);
    setStatus(null);
    const steerTurnRef = effectiveMode === 'steer' ? activeTurnRef ?? undefined : undefined;
    const result = await sendTaskInstruction(task.taskRef, text, effectiveMode, steerTurnRef);
    setSending(false);
    if (!result) return;
    if (result.ok !== true) {
      setStatus(result.error ?? 'Instruction could not be delivered.');
      return;
    }
    setMessage('');
    setStatus(result.instruction ? instructionStatusText(result.instruction) : 'Sent');
  }

  function onKeyDown(event: KeyboardEvent) {
    // IME-safe: Enter that commits a composition must not submit.
    if (event.key === 'Enter' && !event.isComposing && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      (event.currentTarget as HTMLTextAreaElement).form?.requestSubmit();
    }
  }

  return html`
    <form class="composer" onSubmit=${send} aria-label="Instruct task lead">
      <div class="composer-target-banner">
        <span class="truncate">To <strong>${leadHandle(task)}</strong> on <strong>${task.title}</strong></span>
        <span class="spacer"></span>
        ${running && html`<span class="status-dot is-running">turn running</span>`}
      </div>
      ${running && html`
        <div class="composer-actions" role="group" aria-label="Delivery mode">
          <button type="button" class="filter-chip" aria-pressed=${mode === 'queue' ? 'true' : 'false'} onClick=${() => setMode('queue')}>Queue</button>
          <button type="button" class="filter-chip" aria-pressed=${mode === 'steer' ? 'true' : 'false'} onClick=${() => setMode('steer')}>Steer</button>
          <span class="meta">
            ${mode === 'steer'
              ? activeTurnRef
                ? html`Applies to <span class="ref">${turnHandle(activeTurnRef)}</span> only.`
                : 'Applies to the running turn only.'
              : 'Runs after the current turn.'}
          </span>
        </div>`}
      <div class="composer-row">
        <label class="sr-only" for="task-composer-input">Instruction for ${task.title}</label>
        <textarea id="task-composer-input" class="textarea" rows="2" value=${message} disabled=${closed}
          placeholder=${closed ? `Task is ${TASK_STATUS[task.status].label.toLowerCase()}.` : 'Instruct the lead… (Ctrl+Enter to send)'}
          onInput=${(event: Event) => setMessage(inputValue(event))} onKeyDown=${onKeyDown}></textarea>
        <button type="submit" class="btn btn-primary" disabled=${sending || closed || !message.trim()}>
          ${sending ? 'Sending…' : effectiveMode === 'steer' ? 'Steer' : running ? 'Queue' : 'Send'}
        </button>
      </div>
      ${status && html`<p class="meta" role="status">${status}</p>`}
    </form>
  `;
}
