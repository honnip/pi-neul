import { signal } from '@preact/signals';
import { html } from 'htm/preact';
import type { RefObject } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import type {
  CreateTaskResponse,
  DecisionRecord,
  InstructionMode,
  InstructionRecord,
  ProjectRecord,
  TaskDiff,
  TaskDiffFile,
  TaskRecord,
  TaskStatus,
} from '../api.ts';
import { MarkdownContent } from '../markdown.ts';
import {
  boardProjectFilter,
  boardShowCancelled,
  cancelTask,
  chats,
  clearError,
  closeMobileDetail,
  completeTask,
  createChat,
  createTask,
  decisions,
  errorBanner,
  instructTask,
  loading,
  mobileShowingDetail,
  navigateTo,
  pauseTask,
  projects,
  resumeTask,
  saveListPosition,
  selectedChatRef,
  selectedTask,
  selectedTaskRef,
  selectTask,
  syncProject,
  taskActivity,
  taskDiff,
  taskInstructions,
  tasks,
} from '../state.ts';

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

/** Instructions sent to task leads during this session, keyed by task ref. */
export const taskInstructionLog = signal<Readonly<Record<string, readonly InstructionRecord[]>>>({});

export async function sendTaskInstruction(taskRef: string, message: string, mode: InstructionMode) {
  const result = await instructTask(taskRef, { message, mode });
  if (result?.instruction) {
    const log = taskInstructionLog.peek();
    taskInstructionLog.value = { ...log, [taskRef]: [...(log[taskRef] ?? []), result.instruction] };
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

export function openNewTaskDialog(): void {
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
        </p>`}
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

function TaskCard({ task, onOpen }: { readonly task: TaskRecord; readonly onOpen: (task: TaskRecord) => void }) {
  const status = TASK_STATUS[task.status];
  const selected = selectedTaskRef.value === task.taskRef;
  const update = task.error ?? task.summary;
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

type ConfirmationRequired = Extract<CreateTaskResponse, { readonly kind: 'confirmation_required' }>;
type CreatedTask = Extract<CreateTaskResponse, { readonly kind: 'created' }>;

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
        <span>${project.deliveryMode === 'pr' ? 'Delivers as PR' : 'Merges locally'}</span>
        ${readiness.fileCount !== undefined && html`<span>${readiness.fileCount} files</span>`}
      </div>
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

function NewTaskDialog() {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [projectRef, setProjectRef] = useState('');
  const [origin, setOrigin] = useState<'board' | 'chat'>('board');
  const [chatRef, setChatRef] = useState('');
  const [title, setTitle] = useState('');
  const [prompt, setPrompt] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmation, setConfirmation] = useState<ConfirmationRequired | null>(null);
  const [created, setCreated] = useState<CreatedTask | null>(null);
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
    dialog.showModal();
  }, [request]);

  const project = projects.value.find((record) => record.projectRef === projectRef) ??
    (projectRef ? undefined : projects.value[0]);
  const originChat = chats.value.find((chat) => chat.chatRef === chatRef);
  const willEscalate = origin === 'chat' && originChat?.privacyTier === 'public' && project?.privacyTier === 'private';
  const canSubmit = Boolean(project && title.trim() && prompt.trim() && (origin === 'board' || originChat));

  function close() {
    dialogRef.current?.close();
  }

  function openTask(task: TaskRecord) {
    close();
    void selectTask(task.taskRef);
  }

  async function submit(confirmTierEscalation: boolean) {
    if (!canSubmit || pending || !project) return;
    setPending(true);
    setError(null);
    let result: CreateTaskResponse | undefined;
    try {
      result = await createTask({
        projectRef: project.projectRef,
        title: title.trim(),
        prompt: prompt.trim(),
        originKind: origin,
        ...(origin === 'chat' ? { originChatRef: chatRef } : {}),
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
      setConfirmation(result);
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
    void submit(false);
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
            onChange=${(event: Event) => { setProjectRef(inputValue(event)); setConfirmation(null); }}>
            ${projects.value.map((record) => html`
              <option key=${record.projectRef} value=${record.projectRef}>${record.name} (${record.slug})</option>`)}
          </select>
        </div>
        ${project && html`<${ProjectReadinessSummary} project=${project} />`}

        <div class="field" role="radiogroup" aria-labelledby="new-task-origin-label">
          <span class="field-label" id="new-task-origin-label">Origin</span>
          <label class="check-row">
            <input type="radio" name="new-task-origin" value="board" checked=${origin === 'board'}
              onChange=${() => { setOrigin('board'); setConfirmation(null); }} />
            Board — no conversation
          </label>
          <label class="check-row">
            <input type="radio" name="new-task-origin" value="chat" checked=${origin === 'chat'}
              disabled=${chats.value.length === 0}
              onChange=${() => { setOrigin('chat'); setConfirmation(null); }} />
            Linked chat — progress reports post to the conversation
          </label>
        </div>
        ${origin === 'chat' && html`
          <div class="field">
            <label for="new-task-chat">Chat</label>
            <select id="new-task-chat" class="select" value=${chatRef}
              onChange=${(event: Event) => { setChatRef(inputValue(event)); setConfirmation(null); }}>
              ${chats.value.map((chat) => html`
                <option key=${chat.chatRef} value=${chat.chatRef}>
                  ${chat.title || 'Untitled chat'} · ${chat.privacyTier}${chat.archivedAt ? ' · archived' : ''}
                </option>`)}
            </select>
            ${willEscalate && html`
              <span class="field-hint">This project is private, so creating the task will ask to raise the chat to private.</span>`}
          </div>`}

        <div class="field">
          <label for="new-task-title">Title</label>
          <input id="new-task-title" class="input" type="text" required maxlength="200" value=${title}
            onInput=${(event: Event) => setTitle(inputValue(event))} />
        </div>
        <div class="field">
          <label for="new-task-prompt">Prompt</label>
          <textarea id="new-task-prompt" class="textarea" rows="6" required value=${prompt}
            placeholder="Describe the change, constraints and how to check it."
            onInput=${(event: Event) => setPrompt(inputValue(event))}></textarea>
        </div>

        ${confirmation && html`
          <div class="warning-edge stack" role="alert">
            <strong>
              Raise chat “${originChat?.title || 'Untitled chat'}” from ${confirmation.currentTier} to
              ${' '}${confirmation.targetTier} and create task?
            </strong>
            <span>
              The project is ${confirmation.targetTier}. Raising the chat means only models classified
              ${' '}${confirmation.targetTier} can answer in it from now on.
            </span>
            ${confirmation.duplicateMatches.length > 0 && html`
              <span>Similar existing tasks:</span>
              <${DuplicateList} matches=${confirmation.duplicateMatches} onOpen=${openTask} />`}
          </div>`}
        ${error && html`<div class="error-banner" role="alert">${error}</div>`}

        <div class="dialog-actions">
          <button type="button" class="btn" onClick=${close}>Cancel</button>
          ${confirmation
            ? html`
              <button type="button" class="btn" onClick=${() => setConfirmation(null)}>Back to draft</button>
              <button type="button" class="btn btn-primary" disabled=${pending || !canSubmit} onClick=${() => void submit(true)}>
                ${pending ? 'Creating…' : `Raise to ${confirmation.targetTier} & create`}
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
    <dialog ref=${dialogRef} aria-labelledby="new-task-dialog-title"
      onClose=${() => { setConfirmation(null); setCreated(null); setError(null); }}>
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
  const diff = taskDiff.value?.taskRef === task.taskRef ? taskDiff.value : null;
  const hasChanges = Boolean(
    (diff && (diff.files.length > 0 || diff.hasUncommittedChanges)) ||
    (task.headCommit && task.baseCommit && task.headCommit !== task.baseCommit),
  );
  const canPause = task.status === 'running' || task.status === 'queued';
  const canResume = task.status === 'paused';
  const canComplete = (task.status === 'running' || task.status === 'paused' || task.status === 'waiting_owner') && hasChanges;
  const canCancel = !isTerminalTask(task);
  const originChat = task.originChatRef ? chats.value.find((chat) => chat.chatRef === task.originChatRef) : undefined;
  const deliveryLabel = task.deliveryMode === 'pr'
    ? 'Complete & open PR'
    : `Complete & merge into ${project?.defaultBranch ?? 'default branch'}`;

  async function run(action: () => Promise<unknown>) {
    setBusy(true);
    await action();
    setBusy(false);
  }

  function openDialog(dialog: HTMLDialogElement | null) {
    setDialogError(null);
    dialog?.showModal();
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
          ${task.worktreeDirty && html`<span class="badge badge-warn">uncommitted changes</span>`}
        </div>
        <h2 class="detail-title" id="task-detail-title">${task.title}</h2>
        <div class="detail-meta">
          <span class="ref">${taskHandle(task)}</span>
          ${project && html`<span>${project.name}</span>`}
          ${task.originKind === 'chat' && task.originChatRef
            ? html`<button type="button" class="btn-link" onClick=${() => navigateTo('chats', task.originChatRef ?? undefined)}>
                From chat: ${originChat?.title || shortId(task.originChatRef)}
              </button>`
            : html`<span>From board</span>`}
          <time datetime=${task.updatedAt} title=${absoluteTime(task.updatedAt)}>Updated ${relativeTime(task.updatedAt)}</time>
        </div>
        <div class="detail-meta">
          ${task.branch && html`<span>branch <span class="ref">${task.branch}</span></span>`}
          ${task.baseCommit && html`
            <span>
              <span class="ref" title=${task.baseCommit}>${task.baseCommit.slice(0, 8)}</span>
              ${' → '}<span class="ref" title=${task.headCommit ?? undefined}>${task.headCommit?.slice(0, 8) ?? 'new'}</span>
            </span>`}
          ${task.worktreePath && html`<span class="hide-narrow">worktree <span class="ref">${task.worktreePath}</span></span>`}
          ${task.workerSessionRef && html`<span class="hide-narrow ref">${leadHandle(task)}</span>`}
        </div>
        ${task.error && html`<div class="error-banner">${task.error}</div>`}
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
            <button type="button" class="btn btn-danger btn-sm" disabled=${busy} onClick=${() => openDialog(cancelDialog.current)}>
              Cancel task
            </button>`}
        </div>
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
        ${tab === 'activity' && html`<${ActivityTab} />`}
        ${tab === 'diff' && html`<${DiffTab} task=${task} project=${project} diff=${diff} />`}
        ${tab === 'transcript' && html`<${TranscriptTab} task=${task} />`}
      </div>
      ${tab === 'transcript' && html`<${TaskComposer} task=${task} />`}

      <dialog ref=${cancelDialog} aria-labelledby="cancel-task-title" onClose=${() => setDialogError(null)}>
        <h2 class="dialog-title" id="cancel-task-title">Cancel “${task.title}”?</h2>
        <div class="dialog-body">
          <p>The task stops now and cannot be resumed. Pause it instead if you may want to continue.</p>
          ${task.worktreePath
            ? html`
              <div class="risk-notice">
                <p class="risk-notice-title">The task worktree will be removed</p>
                <p class="mono">${task.worktreePath}</p>
                <p>
                  Uncommitted and untracked files in it could be deleted.
                  ${task.worktreeDirty ? ' It currently has uncommitted changes.' : ''}
                  ${task.branch ? html` The branch <span class="ref">${task.branch}</span> is kept.` : ''}
                </p>
              </div>
              <label class="check-row">
                <input type="checkbox" checked=${forceCleanup} onChange=${(event: Event) => setForceCleanup(inputChecked(event))} />
                Delete the worktree even if it has uncommitted or untracked files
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
          <button type="button" class="btn" autofocus onClick=${() => cancelDialog.current?.close()}>Keep task</button>
          <button type="button" class="btn btn-danger" disabled=${busy} onClick=${confirmCancel}>
            ${busy ? 'Cancelling…' : 'Cancel task'}
          </button>
        </div>
      </dialog>

      <dialog ref=${completeDialog} aria-labelledby="complete-task-title" onClose=${() => setDialogError(null)}>
        <h2 class="dialog-title" id="complete-task-title">${deliveryLabel}?</h2>
        <div class="dialog-body">
          <p>
            ${task.deliveryMode === 'pr'
              ? 'Neul marks the task completed and opens a pull request from '
              : 'Neul marks the task completed and merges '}
            <span class="ref">${task.branch ?? 'the task branch'}</span>
            ${task.deliveryMode === 'pr' ? '.' : html` into <span class="ref">${project?.defaultBranch ?? 'the default branch'}</span>.`}
          </p>
          ${diff?.hasUncommittedChanges && html`
            <div class="warning-edge">The worktree has uncommitted changes. Ask the lead to commit them first if they should be delivered.</div>`}
          <label class="check-row">
            <input type="checkbox" checked=${deliver} onChange=${(event: Event) => setDeliver(inputChecked(event))} />
            Deliver changes (uncheck to complete without merging)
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
    </section>
  `;
}

/* ------------------------------------------------------------------ */
/* Tabs                                                                */
/* ------------------------------------------------------------------ */

function ActivityTab() {
  const entries = taskActivity.value.toSorted((a, b) => a.createdAt.localeCompare(b.createdAt) || a.activityId - b.activityId);
  if (entries.length === 0) return html`<p class="muted">No activity yet.</p>`;
  return html`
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

function DiffTab({ task, project, diff }: {
  readonly task: TaskRecord;
  readonly project: ProjectRecord | undefined;
  readonly diff: TaskDiff | null;
}) {
  const [copied, setCopied] = useState(false);
  const commandRef = useRef<HTMLElement>(null);
  if (!diff) {
    return html`<p class="muted">${task.worktreePath || task.baseCommit ? 'Loading diff…' : 'No changes yet — the task has not started work.'}</p>`;
  }

  const patches = splitPatchByFile(diff.patch);
  const additions = diff.files.reduce((sum, file) => sum + file.additions, 0);
  const deletions = diff.files.reduce((sum, file) => sum + file.deletions, 0);
  const fetchCommand = project && task.branch ? `git fetch ${project.repoPath} ${task.branch}` : null;

  async function copyFetch() {
    if (!fetchCommand) return;
    try {
      await navigator.clipboard.writeText(fetchCommand);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      if (commandRef.current) window.getSelection()?.selectAllChildren(commandRef.current);
    }
  }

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
    ${fetchCommand && html`
      <div class="cmd-box">
        <code ref=${commandRef}>${fetchCommand}</code>
        <button type="button" class="btn btn-sm btn-ghost" onClick=${copyFetch} aria-live="polite">
          ${copied ? 'Copied' : 'Copy'}
        </button>
      </div>`}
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
    <article class="msg-card msg-user">
      <div class="msg-meta"><span class="msg-author">Prompt</span>
        <time datetime=${task.createdAt}>${relativeTime(task.createdAt)}</time></div>
      <div class="md-body"><${MarkdownContent} content=${task.prompt} /></div>
    </article>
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
  const effectiveMode: InstructionMode = running ? mode : 'queue';
  const closed = isTerminalTask(task);

  async function send(event: Event) {
    event.preventDefault();
    const text = message.trim();
    if (!text || sending || closed) return;
    setSending(true);
    setStatus(null);
    const result = await sendTaskInstruction(task.taskRef, text, effectiveMode);
    setSending(false);
    if (result) {
      setMessage('');
      setStatus(result.instruction ? instructionStatusText(result.instruction) : 'Sent');
    }
  }

  function onKeyDown(event: KeyboardEvent) {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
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
          <span class="meta">${mode === 'steer' ? 'Applies to the running turn only.' : 'Runs after the current turn.'}</span>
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
