import { signal } from '@preact/signals';
import { html } from 'htm/preact';
import type { RefObject } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { ChatModelNotice } from '../state.ts';
import type {
  ChatRecord,
  InstructionMode,
  InstructionRecord,
  JobKind,
  JobRecord,
  JobStatus,
  JobUpdateEntry,
  NormalizedChatMessage,
  TaskRecord,
} from '../api.ts';
import { MarkdownContent } from '../markdown.ts';
import {
  activeTaskTurnRef,
  cancelChatInstruction,
  cancelJob,
  chatInstructions,
  chatMessages,
  chats,
  chatSearch,
  chatTurns,
  chatModelNotices,
  createChat,
  decisions,
  dismissChatModelNotice,
  jobs,
  mobileShowingDetail,
  navigateTo,
  raiseChatTier,
  selectChat,
  selectedChat,
  selectedChatRef,
  sendChatMessage,
  settings,
  startReplacementChat,
  tasks,
  updateChat,
} from '../state.ts';
import {
  absoluteTime,
  backToList,
  instructionsForTask,
  instructionStatusText,
  isNarrowScreen,
  isTerminalTask,
  leadHandle,
  rememberListScroll,
  relativeTime,
  scrollDetailIntoView,
  sendTaskInstruction,
  shortId,
  TASK_STATUS,
  taskHandle,
  turnHandle,
} from './board.ts';

/** Composer target: the Principal (null) or a linked task's lead. */
const composerTarget = signal<{ readonly chatRef: string; readonly taskRef: string } | null>(null);
/** Bumped to move focus into the composer (e.g. from "Instruct this task"). */
const composerFocusRequest = signal(0);

function inputValue(event: Event): string {
  return (event.currentTarget as HTMLInputElement | HTMLTextAreaElement).value;
}

function linkedTasks(chatRef: string): TaskRecord[] {
  return tasks.value
    .filter((task) => task.originChatRef === chatRef)
    .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

function chatTitle(chat: ChatRecord): string {
  return chat.title.trim() || 'Untitled chat';
}

function PrivacyBadge({ tier }: { readonly tier: ChatRecord['privacyTier'] }) {
  return html`<span class=${tier === 'private' ? 'badge badge-warn' : 'badge'}>${tier}</span>`;
}

/* ------------------------------------------------------------------ */
/* Root                                                                */
/* ------------------------------------------------------------------ */

export function ChatsView() {
  const listRef = useRef<HTMLElement>(null);
  const showDetail = mobileShowingDetail.value && selectedChatRef.value !== null;
  return html`
    <div class="split-pane" data-mobile-pane=${showDetail ? 'detail' : 'list'}>
      <${ChatList} listRef=${listRef} />
      <${ChatDetailPane} listRef=${listRef} />
    </div>
  `;
}

/* ------------------------------------------------------------------ */
/* List pane                                                           */
/* ------------------------------------------------------------------ */

function ChatList({ listRef }: { readonly listRef: RefObject<HTMLElement | null> }) {
  const [creating, setCreating] = useState(false);
  const term = chatSearch.value.trim().toLowerCase();
  const runningByTask = new Set(
    tasks.value.filter((task) => task.status === 'running' && task.originChatRef).map((task) => task.originChatRef),
  );
  const runningJobsByChat = new Map<string, number>();
  for (const job of jobs.value) {
    if (job.status === 'running') {
      runningJobsByChat.set(job.scopeRef, (runningJobsByChat.get(job.scopeRef) ?? 0) + 1);
    }
  }
  const all = chats.value;
  const visible = all
    .filter((chat) => term
      ? chat.title.toLowerCase().includes(term) || chat.chatRef.toLowerCase().includes(term)
      : chat.archivedAt === null)
    .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const archivedHidden = term ? 0 : all.filter((chat) => chat.archivedAt !== null).length;

  async function newChat() {
    setCreating(true);
    await createChat();
    setCreating(false);
    scrollDetailIntoView();
  }

  function open(chat: ChatRecord) {
    rememberListScroll(listRef.current, chatSearch.peek());
    composerTarget.value = null;
    void selectChat(chat.chatRef);
    scrollDetailIntoView();
  }

  return html`
    <section class="list-pane" ref=${listRef} aria-label="Chats">
      <header class="pane-header">
        <div class="pane-title-row">
          <h1 class="pane-title">Chats</h1>
          <button type="button" class="btn btn-primary btn-sm" disabled=${creating} onClick=${newChat}>
            ${creating ? 'Creating…' : 'New chat'}
          </button>
        </div>
        <label class="sr-only" for="chat-search">Search chats</label>
        <input id="chat-search" class="input" type="search" placeholder="Search by title or ref"
          value=${chatSearch.value} onInput=${(event: Event) => { chatSearch.value = inputValue(event); }} />
      </header>
      <div class="board">
        ${visible.length === 0
          ? html`
            <div class="empty-state">
              ${term ? html`<p>No chats match “${chatSearch.value.trim()}”.</p>` : html`
                <p>No conversations yet.</p>
                <button type="button" class="btn btn-primary" onClick=${newChat}>Start a new chat</button>`}
            </div>`
          : html`
            <ul class="card-stack">
              ${visible.map((chat) => {
                const running = chat.activeTurnRef !== null || runningByTask.has(chat.chatRef);
                const runningJobs = runningJobsByChat.get(chat.chatRef) ?? 0;
                return html`
                  <li key=${chat.chatRef}>
                    <button type="button" class="list-card"
                      aria-current=${selectedChatRef.value === chat.chatRef ? 'true' : undefined}
                      onClick=${() => open(chat)}>
                      <span class="task-row-top">
                        ${running && html`<span class="running-marker" title="Running"></span>`}
                        <span class="task-title">${chatTitle(chat)}</span>
                        <time class="task-time" datetime=${chat.updatedAt} title=${absoluteTime(chat.updatedAt)}>
                          ${relativeTime(chat.updatedAt)}
                        </time>
                      </span>
                      <span class="task-row-meta">
                        <${PrivacyBadge} tier=${chat.privacyTier} />
                        <span class="ref">#${shortId(chat.chatRef)}</span>
                        ${running && html`<span class="status-dot is-running">Running</span>`}
                        ${runningJobs > 0 && html`
                          <span><span class="job-dot" aria-hidden="true"></span>
                            ${runningJobs} running ${runningJobs === 1 ? 'job' : 'jobs'}</span>`}
                        ${chat.archivedAt && html`<span>archived</span>`}
                      </span>
                    </button>
                  </li>
                `;
              })}
            </ul>`}
        ${archivedHidden > 0 && html`
          <p class="status-collapsed-empty">${archivedHidden} archived ${archivedHidden === 1 ? 'chat' : 'chats'} hidden — search to find them.</p>`}
      </div>
    </section>
  `;
}

/* ------------------------------------------------------------------ */
/* Detail pane                                                         */
/* ------------------------------------------------------------------ */

function MobileBackBar({ listRef }: { readonly listRef: RefObject<HTMLElement | null> }) {
  return html`
    <div class="mobile-back-bar">
      <button type="button" class="back-btn" onClick=${() => backToList(listRef.current)}>Chats</button>
    </div>
  `;
}

function ChatDetailPane({ listRef }: { readonly listRef: RefObject<HTMLElement | null> }) {
  const ref = selectedChatRef.value;
  const chat = selectedChat.value;
  if (!ref) {
    return html`
      <section class="detail-pane" aria-label="Conversation">
        <div class="empty-state">
          <p>Select a conversation, or start a new one.</p>
          <button type="button" class="btn btn-primary" onClick=${() => void createChat()}>New chat</button>
        </div>
      </section>
    `;
  }
  if (!chat) {
    return html`
      <section class="detail-pane" aria-label="Conversation">
        <${MobileBackBar} listRef=${listRef} />
        <div class="empty-state"><p>Loading conversation…</p></div>
      </section>
    `;
  }
  return html`<${ChatDetail} key=${chat.chatRef} chat=${chat} listRef=${listRef} />`;
}

function ChatDetail({ chat, listRef }: {
  readonly chat: ChatRecord;
  readonly listRef: RefObject<HTMLElement | null>;
}) {
  const paneRef = useRef<HTMLElement>(null);
  const nearBottom = useRef(true);
  const messageCount = chatMessages.value.length;

  useEffect(() => {
    const pane = paneRef.current;
    if (!pane) return;
    const measure = () => {
      nearBottom.current = isNarrowScreen()
        ? window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 160
        : pane.scrollTop + pane.clientHeight >= pane.scrollHeight - 160;
    };
    pane.addEventListener('scroll', measure, { passive: true });
    window.addEventListener('scroll', measure, { passive: true });
    return () => {
      pane.removeEventListener('scroll', measure);
      window.removeEventListener('scroll', measure);
    };
  }, []);

  useEffect(() => {
    if (!nearBottom.current) return;
    const pane = paneRef.current;
    requestAnimationFrame(() => {
      if (isNarrowScreen()) {
        if (mobileShowingDetail.peek()) window.scrollTo(0, document.documentElement.scrollHeight);
      } else if (pane) {
        pane.scrollTop = pane.scrollHeight;
      }
    });
  }, [messageCount]);

  return html`
    <section class="detail-pane" ref=${paneRef} aria-labelledby="chat-detail-title">
      <${MobileBackBar} listRef=${listRef} />
      <${ChatHeader} chat=${chat} />
      <${Transcript} chat=${chat} />
      <${Composer} chat=${chat} onSent=${() => { nearBottom.current = true; }} />
    </section>
  `;
}

/* ------------------------------------------------------------------ */
/* Header                                                              */
/* ------------------------------------------------------------------ */

function ChatHeader({ chat }: { readonly chat: ChatRecord }) {
  const [renaming, setRenaming] = useState(false);
  const [draftTitle, setDraftTitle] = useState(chat.title);
  const [confirmRaise, setConfirmRaise] = useState(false);
  const [busy, setBusy] = useState(false);
  const renameInputRef = useRef<HTMLInputElement>(null);
  const linked = linkedTasks(chat.chatRef);
  const chatJobs = jobs.value.filter((job) => job.scopeRef === chat.chatRef);
  const recentJobs = chatJobs.filter((job) => job.status !== 'running')
    .toSorted((a, b) => (b.completedAt ?? b.updatedAt).localeCompare(a.completedAt ?? a.updatedAt))
    .slice(0, 3);
  const visibleJobs = [...chatJobs.filter((job) => job.status === 'running'), ...recentJobs];

  useEffect(() => {
    if (renaming) renameInputRef.current?.focus();
  }, [renaming]);
  const view = settings.value;
  const eligible = view ? view.eligibleModels[chat.privacyTier] : null;

  async function saveTitle(event: Event) {
    event.preventDefault();
    const title = draftTitle.trim();
    if (!title || title === chat.title) {
      setRenaming(false);
      return;
    }
    setBusy(true);
    const result = await updateChat(chat.chatRef, { title });
    setBusy(false);
    if (result) setRenaming(false);
  }

  async function raise() {
    setBusy(true);
    const result = await raiseChatTier(chat.chatRef, 'private');
    setBusy(false);
    if (result) setConfirmRaise(false);
  }

  async function toggleArchived() {
    setBusy(true);
    await updateChat(chat.chatRef, { archived: chat.archivedAt === null });
    setBusy(false);
  }

  const modelNotice = chatModelNotices.value[chat.chatRef];
  const hasExtras = visibleJobs.length > 0 || linked.length > 0 || (eligible !== null && eligible.length === 0) ||
    modelNotice !== undefined;

  return html`
    <header class="detail-header chat-detail-header">
      ${renaming
        ? html`
          <form class="composer-row" onSubmit=${saveTitle}>
            <label class="sr-only" for="chat-rename-input">Chat title</label>
            <input id="chat-rename-input" ref=${renameInputRef} class="input" type="text" maxlength="200" value=${draftTitle}
              onInput=${(event: Event) => setDraftTitle(inputValue(event))}
              onKeyDown=${(event: KeyboardEvent) => { if (event.key === 'Escape') setRenaming(false); }} />
            <button type="submit" class="btn btn-primary btn-sm" disabled=${busy || !draftTitle.trim()}>Save</button>
            <button type="button" class="btn btn-sm" onClick=${() => setRenaming(false)}>Cancel</button>
          </form>`
        : html`
          <div class="pane-title-row">
            <h2 class="detail-title pane-title" id="chat-detail-title">${chatTitle(chat)}</h2>
            <button type="button" class="btn btn-ghost btn-sm"
              onClick=${() => { setDraftTitle(chat.title); setRenaming(true); }}>Rename</button>
          </div>`}
      <div class="detail-meta">
        <${PrivacyBadge} tier=${chat.privacyTier} />
        ${chat.activeTurnRef && html`<span class="status-dot is-running">Principal working</span>`}
        <span class="ref" title=${chat.chatRef}>#${shortId(chat.chatRef)}</span>
        <time datetime=${chat.createdAt} title=${absoluteTime(chat.createdAt)}>Started ${relativeTime(chat.createdAt)}</time>
        ${chat.archivedAt && html`<span>archived</span>`}
        <span class="spacer"></span>
        ${chat.privacyTier === 'public' && !confirmRaise && html`
          <button type="button" class="btn btn-sm" onClick=${() => setConfirmRaise(true)}>Raise to Private</button>`}
        <button type="button" class="btn btn-ghost btn-sm" disabled=${busy} onClick=${toggleArchived}>
          ${chat.archivedAt ? 'Unarchive' : 'Archive'}
        </button>
      </div>
      ${confirmRaise && html`
        <div class="warning-edge stack" role="alert">
          <strong>Raise this chat from public to private?</strong>
          <span>From now on only models classified private can answer here, and it can see private task details.</span>
          <div class="row">
            <button type="button" class="btn btn-primary btn-sm" disabled=${busy} onClick=${raise}>
              ${busy ? 'Raising…' : 'Raise to Private'}
            </button>
            <button type="button" class="btn btn-sm" onClick=${() => setConfirmRaise(false)}>Keep public</button>
          </div>
        </div>`}
    </header>

    ${hasExtras && html`
      <div class="chat-detail-extras">
        ${modelNotice !== undefined && html`<${ChatModelNoticeBanner} chat=${chat} notice=${modelNotice} />`}

        ${visibleJobs.length > 0 && html`
          <div class="job-strip" aria-label="Background jobs">
            ${visibleJobs.map((job) => html`
              <span class="row" key=${job.jobRef}>
                <${JobChip} jobRef=${job.jobRef} />
                ${job.status === 'running' && html`<span class="job-dot" aria-hidden="true"></span>`}
                <span>${job.status}</span>
                ${job.status === 'running' && html`<${CancelJobButton} jobRef=${job.jobRef} />`}
              </span>`)}
          </div>`}

        ${linked.length > 0 && html`
          <div class="row-wrap meta" aria-label="Linked tasks">
            <span>Tasks:</span>
            ${linked.map((task) => html`
              <button type="button" class="btn btn-sm" key=${task.taskRef} title=${TASK_STATUS[task.status].label}
                onClick=${() => navigateTo('board', task.taskRef)}>
                <span class="status-dot ${TASK_STATUS[task.status].dot}"><span class="sr-only">${TASK_STATUS[task.status].label}</span></span>
                <span class="truncate">${task.title}</span>
              </button>`)}
          </div>`}

        ${eligible !== null && eligible.length === 0 && html`
          <div class="warning-edge stack" role="status">
            <span>
              No model is eligible for <strong>${chat.privacyTier}</strong> chats, so the Principal cannot answer here.
              Classify a configured provider as ${chat.privacyTier === 'private' ? 'private' : 'public or private'} in
              Settings, or add an API key for one.
            </span>
            <div><button type="button" class="btn btn-sm" onClick=${() => navigateTo('settings')}>Open Settings</button></div>
          </div>`}
      </div>`}
  `;
}

/**
 * Shown right after a tier raise left the chat on a model that does not qualify for its new tier (or the check failed),
 * so the owner can switch models or start over before a later turn fails.
 */
function ChatModelNoticeBanner({ chat, notice }: { readonly chat: ChatRecord; readonly notice: ChatModelNotice }) {
  const [busy, setBusy] = useState(false);
  const compatibility = notice.compatibility;
  const alternatives = compatibility?.alternatives ?? [];
  const current = compatibility?.model ? `${compatibility.model.provider}/${compatibility.model.modelId}` : null;
  const reason = compatibility?.message ?? notice.error ??
    `${current ?? 'The current model'} is not eligible for ${chat.privacyTier} chats.`;

  async function act(action: () => Promise<unknown>) {
    setBusy(true);
    try {
      await action();
    } finally {
      setBusy(false);
    }
  }

  // The replacement starts on an eligible model rather than inheriting the default that just failed; the notice is
  // only dismissed once the new chat exists.
  const startNewChat = () => startReplacementChat(chat.chatRef, chat.privacyTier, notice);

  return html`
    <div class="warning-edge stack chat-model-notice" role="alert">
      <strong>${compatibility ? 'This chat’s model does not qualify' : 'Could not check this chat’s model'} for a ${chat.privacyTier} chat</strong>
      <span>${reason}</span>
      ${alternatives.length > 0 && html`
        <div class="row-wrap" aria-label="Eligible models">
          ${alternatives.map((option) => html`
            <button type="button" class="btn btn-sm" key=${`${option.provider}/${option.modelId}`} disabled=${busy}
              title=${`${option.provider}/${option.modelId}`}
              onClick=${() => act(() => updateChat(chat.chatRef, { model: { provider: option.provider, modelId: option.modelId } }))}>
              Use ${option.name}
            </button>`)}
          <button type="button" class="btn btn-sm" disabled=${busy}
            onClick=${() => act(() => updateChat(chat.chatRef, { model: null }))}>Use Automatic</button>
        </div>`}
      <div class="row-wrap">
        <button type="button" class="btn btn-sm ${compatibility?.suggestNewChat || alternatives.length === 0 ? 'btn-primary' : ''}"
          disabled=${busy} onClick=${() => act(startNewChat)}>Start new ${chat.privacyTier} chat</button>
        <button type="button" class="btn btn-ghost btn-sm" onClick=${() => dismissChatModelNotice(chat.chatRef)}>Dismiss</button>
      </div>
    </div>`;
}

/* ------------------------------------------------------------------ */
/* Transcript                                                          */
/* ------------------------------------------------------------------ */

type ToolCall = NonNullable<NormalizedChatMessage['toolCalls']>[number];
export interface ToolPair {
  readonly call?: ToolCall;
  result?: NormalizedChatMessage;
  readonly jobUpdates: JobUpdateEntry[];
  readonly liveJobs: JobRecord[];
}
export type TranscriptRow =
  | { readonly kind: 'message'; readonly key: string; readonly message: NormalizedChatMessage }
  | { readonly kind: 'assistant'; readonly key: string; readonly message: NormalizedChatMessage; readonly tools: readonly ToolPair[] }
  | { readonly kind: 'orphan_tool'; readonly key: string; readonly pair: ToolPair }
  | { readonly kind: 'orphan_job'; readonly key: string; readonly update: JobUpdateEntry; readonly liveJob?: JobRecord };

/** `job:17e1e190…` → `job/17e1e190` */
export function shortJobLabel(jobRef: string): string {
  return `job/${jobRef.replace(/^job:/, '').slice(0, 8)}`;
}

/** `850` → `850ms`, `8200` → `8.2s`, `95000` → `1m 35s`. */
export function formatDurationMs(durationMs: number | null | undefined): string {
  if (durationMs == null || !Number.isFinite(durationMs) || durationMs < 0) return '';
  if (durationMs < 1000) return `${Math.round(durationMs)}ms`;
  const seconds = durationMs / 1000;
  if (seconds < 60) return `${Math.round(seconds * 10) / 10}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${Math.floor(seconds % 60)}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** Background job reference rendered as a compact tag. */
export function JobChip({ jobRef }: { readonly jobRef: string }) {
  return html`<span class="job-chip" title=${jobRef}>${shortJobLabel(jobRef)}</span>`;
}

/** Cancels a running background job; never place this inside a `<summary>`. */
export function CancelJobButton({ jobRef }: { readonly jobRef: string }) {
  const [cancelling, setCancelling] = useState(false);
  async function cancel() {
    if (cancelling) return;
    setCancelling(true);
    try {
      await cancelJob(jobRef);
    } finally {
      setCancelling(false);
    }
  }
  return html`
    <button type="button" class="btn btn-sm" disabled=${cancelling} aria-label=${`Cancel ${shortJobLabel(jobRef)}`}
      onClick=${cancel}>${cancelling ? 'Cancelling…' : 'Cancel'}</button>
  `;
}

function matchesJobOrigin(job: JobRecord, conversationId: number | null | undefined): boolean {
  if (job.originConversationId === null || !job.originToolCallId) return false;
  return conversationId === undefined ? true : job.originConversationId === conversationId;
}

export function buildTranscriptRows(
  messages: readonly NormalizedChatMessage[],
  scopeJobs: readonly JobRecord[] = [],
  conversationId?: number | null,
): TranscriptRow[] {
  const assistants = new Map<number, ToolPair[]>();
  const toolsById = new Map<string, ToolPair>();
  const pairedResults = new Set<number>();
  const runs: { tools: ToolPair[]; resultsWithoutId: number[] }[] = [];
  let run: (typeof runs)[number] | undefined;

  // Reserve results with explicit IDs before using legacy positional results.
  for (const [index, message] of messages.entries()) {
    if (message.kind === 'assistant') {
      const tools = (message.toolCalls ?? []).map<ToolPair>((call) => ({ call, jobUpdates: [], liveJobs: [] }));
      assistants.set(index, tools);
      for (const tool of tools) {
        if (tool.call?.id) toolsById.set(tool.call.id, tool);
      }
      run = { tools, resultsWithoutId: [] };
      runs.push(run);
    } else if (message.kind === 'user') {
      run = undefined;
    } else if (message.kind === 'tool_result') {
      if (message.toolCallId == null) {
        run?.resultsWithoutId.push(index);
        continue;
      }
      const tool = toolsById.get(message.toolCallId);
      if (tool && !tool.result) {
        tool.result = message;
        pairedResults.add(index);
      }
    }
  }
  for (const { tools, resultsWithoutId } of runs) {
    const unpaired = tools.filter((tool) => !tool.result);
    for (const [index, resultIndex] of resultsWithoutId.slice(0, unpaired.length).entries()) {
      unpaired[index].result = messages[resultIndex];
      pairedResults.add(resultIndex);
    }
  }

  const rows: TranscriptRow[] = [];
  const toolsByJobRef = new Map<string, ToolPair>();
  const updates: { key: string; index: number; update: JobUpdateEntry }[] = [];
  function indexJobRef(tool: ToolPair) {
    const jobRef = stringField(asRecord(tool.result?.details), 'jobRef');
    if (jobRef) toolsByJobRef.set(jobRef, tool);
  }

  for (const [index, message] of messages.entries()) {
    const key = `${message.entryId}:${index}`;
    if (message.kind === 'assistant') {
      const tools = assistants.get(index) ?? [];
      tools.forEach(indexJobRef);
      rows.push({ kind: 'assistant', key, message, tools });
    } else if (message.kind === 'tool_result') {
      if (pairedResults.has(index)) continue;
      const pair: ToolPair = { result: message, jobUpdates: [], liveJobs: [] };
      indexJobRef(pair);
      rows.push({ kind: 'orphan_tool', key, pair });
    } else if (message.kind === 'job_update') {
      updates.push({ key, index: rows.length, update: message });
    } else {
      rows.push({ kind: 'message', key, message });
    }
  }

  const liveByRef = new Map(scopeJobs.map((job) => [job.jobRef, job]));
  // Live records can identify the parent even before its tool result is available,
  // but fallback matching by originToolCallId requires originConversationId to match too.
  for (const job of liveByRef.values()) {
    const byRef = toolsByJobRef.get(job.jobRef);
    const byCall = !byRef && matchesJobOrigin(job, conversationId) ? toolsById.get(job.originToolCallId!) : undefined;
    const tool = byRef ?? byCall;
    if (tool) toolsByJobRef.set(job.jobRef, tool);
  }
  const orphans = new Map<number, TranscriptRow[]>();
  // Only the latest update of a job without a parent row is shown.
  const lastOrphanUpdate = new Map<string, JobUpdateEntry>();
  for (const { update } of updates) {
    lastOrphanUpdate.set(update.jobRef, update);
    const tool = toolsById.get(update.originToolCallId ?? '');
    if (tool && update.jobRef && !toolsByJobRef.has(update.jobRef)) toolsByJobRef.set(update.jobRef, tool);
  }
  for (const { key, index, update } of updates) {
    const tool = toolsById.get(update.originToolCallId ?? '') ?? toolsByJobRef.get(update.jobRef);
    if (tool) {
      tool.jobUpdates.push(update);
    } else if (lastOrphanUpdate.get(update.jobRef) === update) {
      const atIndex = orphans.get(index) ?? [];
      atIndex.push({ kind: 'orphan_job', key, update, liveJob: liveByRef.get(update.jobRef) });
      orphans.set(index, atIndex);
    }
  }
  for (const job of liveByRef.values()) {
    toolsByJobRef.get(job.jobRef)?.liveJobs.push(job);
  }

  if (orphans.size) {
    return rows.flatMap((row, index) => [...(orphans.get(index) ?? []), row]).concat(orphans.get(rows.length) ?? []);
  }
  return rows;
}

function argumentPreview(args: unknown): string {
  if (args && typeof args === 'object') {
    const record = args as Record<string, unknown>;
    for (const key of ['command', 'prompt', 'instruction', 'path', 'file_path', 'query', 'pattern', 'url']) {
      if (typeof record[key] === 'string') return record[key];
    }
  }
  if (typeof args === 'string') return args;
  const json = JSON.stringify(args) ?? '';
  return json.length > 140 ? `${json.slice(0, 140)}…` : json;
}

function formatArguments(args: unknown): string {
  if (typeof args === 'string') return args;
  try {
    return JSON.stringify(args, null, 2) ?? '';
  } catch {
    return String(args);
  }
}

const FINISHED_JOB: ReadonlySet<JobStatus> = new Set(['completed', 'failed', 'cancelled', 'interrupted']);

/** The freshest known state of one background job, merged from its live record and transcript updates. */
interface JobView {
  readonly jobRef: string;
  readonly kind: JobKind | null;
  readonly status: JobStatus | null;
  readonly exitCode: number | null;
  readonly durationMs: number | null;
  readonly summary: string | null;
  readonly errorMessage: string | null;
  readonly artifactRef: string | null;
  readonly startedAt: string | null;
  readonly command: string | null;
}

function jobView(
  jobRef: string,
  live: JobRecord | undefined,
  updates: readonly JobUpdateEntry[],
  fallbackCommand: string | null,
): JobView {
  const latestUpdate = updates.findLast((update) => update.jobRef === jobRef);
  // A live record is current unless it still says running after a final update arrived.
  const useUpdate = latestUpdate && (!live || (live.status === 'running' && FINISHED_JOB.has(latestUpdate.status)));
  const metadata = asRecord(live?.metadata);
  const command = live?.command ?? stringField(metadata, 'prompt') ?? stringField(metadata, 'command') ?? fallbackCommand;
  const kind = live?.kind ?? latestUpdate?.jobKind ?? null;
  if (useUpdate) {
    return {
      jobRef,
      kind,
      status: latestUpdate.status,
      exitCode: latestUpdate.exitCode,
      durationMs: latestUpdate.durationMs,
      summary: latestUpdate.summary,
      errorMessage: latestUpdate.errorMessage,
      artifactRef: latestUpdate.artifactRef,
      startedAt: live?.startedAt ?? null,
      command,
    };
  }
  return {
    jobRef,
    kind,
    status: live?.status ?? null,
    exitCode: live?.exitCode ?? null,
    durationMs: live?.durationMs ?? null,
    summary: live?.summary ?? null,
    errorMessage: latestUpdate && latestUpdate.status === live?.status ? latestUpdate.errorMessage : null,
    artifactRef: live?.artifactRef ?? null,
    startedAt: live?.startedAt ?? null,
    command,
  };
}

function jobOutcome(job: JobView): string {
  const status = job.status ?? 'finished';
  const duration = formatDurationMs(job.durationMs);
  const after = duration ? ` after ${duration}` : '';
  if (job.exitCode !== null) {
    const exited = `exited with code ${job.exitCode}${after}`;
    return status === 'completed' || status === 'failed' ? exited : `${status}, ${exited}`;
  }
  return `${status}${after}`;
}

/** Background job refs attached to a tool row, in first-seen order. */
function pairJobRefs(pair: ToolPair): string[] {
  const refs = new Set<string>();
  const details = asRecord(pair.result?.details);
  const backgrounded = stringField(details, 'jobRef');
  if (backgrounded) refs.add(backgrounded);
  for (const job of pair.liveJobs) refs.add(job.jobRef);
  for (const update of pair.jobUpdates) if (update.jobRef) refs.add(update.jobRef);
  return [...refs];
}

function hasRunningJob(pair: ToolPair): boolean {
  return pairJobRefs(pair).some((jobRef) =>
    jobView(jobRef, pair.liveJobs.find((job) => job.jobRef === jobRef), pair.jobUpdates, null).status === 'running');
}

const LONG_PREVIEW = 160;

function CommandPreview({ text, label }: { readonly text: string; readonly label: string }) {
  const lines = text.split('\n');
  if (text.length <= LONG_PREVIEW && lines.length <= 2) {
    return html`<pre class="job-command-preview" aria-label=${label}>${text}</pre>`;
  }
  const first = lines[0].length > 80 ? `${lines[0].slice(0, 80)}…` : lines[0];
  return html`
    <details class="collapsed-run">
      <summary class="tool-summary">${label}: <span class="tool-cmd">${first}</span></summary>
      <pre class="job-command-preview">${text}</pre>
    </details>
  `;
}

/**
 * Job details grouped under their parent row by the muted vertical rule of
 * `.job-group`. Interactive controls live here, never inside a `<summary>`.
 */
function JobGroup({ job, label }: { readonly job: JobView; readonly label: string }) {
  const running = job.status === 'running';
  const finished = job.status !== null && FINISHED_JOB.has(job.status);
  const started = running && job.startedAt ? relativeTime(job.startedAt) : '';
  return html`
    <div class="job-group">
      <div class="row-wrap">
        <span>${label}</span>
        <${JobChip} jobRef=${job.jobRef} />
        ${running && html`
          <span class="job-dot" aria-hidden="true"></span>
          <span>running${started ? ` · started ${started}` : ''}</span>
          <${CancelJobButton} jobRef=${job.jobRef} />`}
      </div>
      ${finished && html`<span class="job-outcome">${jobOutcome(job)}</span>`}
      ${job.summary && html`<span>${job.summary}</span>`}
      ${job.errorMessage && job.errorMessage !== job.summary && html`<span>${job.errorMessage}</span>`}
      ${job.artifactRef && html`<span>artifact <code title=${job.artifactRef}>${job.artifactRef}</code></span>`}
      ${job.command && html`<${CommandPreview} text=${job.command} label=${job.kind === 'researcher' ? 'Prompt' : 'Command'} />`}
    </div>
  `;
}

function ToolRow({ pair, turnRunning }: { readonly pair: ToolPair; readonly turnRunning: boolean }) {
  const name = pair.call?.name ?? pair.result?.toolName ?? 'tool';
  const status = pair.result
    ? pair.result.isError ? 'error' : 'done'
    : turnRunning ? 'running…' : 'no result';
  const preview = pair.call ? argumentPreview(pair.call.arguments) : '';
  const jobRefs = pairJobRefs(pair);
  return html`
    <details class="tool-details">
      <summary class="tool-summary">
        <span class="tool-name">${name}</span>
        <span class="tool-cmd">${preview}</span>
        <span class=${pair.result?.isError ? 'tool-status badge badge-error' : 'tool-status'}>${status}</span>
      </summary>
      <div class="tool-body">
        ${pair.call && html`<pre class="tool-output" aria-label="Arguments">${formatArguments(pair.call.arguments)}</pre>`}
        ${pair.result
          ? html`<pre class="tool-output" aria-label="Output">${pair.result.text || '(no output)'}</pre>`
          : html`<span class="meta">${turnRunning ? 'Waiting for output…' : 'No output recorded.'}</span>`}
      </div>
    </details>
    ${jobRefs.map((jobRef) => html`
      <${JobGroup} key=${jobRef} label="backgrounded"
        job=${jobView(jobRef, pair.liveJobs.find((job) => job.jobRef === jobRef), pair.jobUpdates, preview || null)} />`)}
  `;
}

function ToolGroup({ tools, turnRunning }: { readonly tools: readonly ToolPair[]; readonly turnRunning: boolean }) {
  const rows = tools.map((pair, i) => html`<${ToolRow} key=${pair.call?.id ?? `r${i}`} pair=${pair} turnRunning=${turnRunning} />`);
  if (tools.length <= 3) return html`<div class="stack">${rows}</div>`;
  const counts = new Map<string, number>();
  for (const pair of tools) {
    const name = pair.call?.name ?? pair.result?.toolName ?? 'tool';
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const summary = [...counts].map(([name, count]) => count > 1 ? `${name} ×${count}` : name).join(', ');
  // Keep a running job's Cancel control reachable instead of hiding it in a collapsed run.
  const open = tools.some(hasRunningJob);
  return html`
    <details class="collapsed-run" open=${open}>
      <summary class="tool-summary">${tools.length} tool calls: ${summary}</summary>
      <div class="stack">${rows}</div>
    </details>
  `;
}

function OrphanJobRow({ update, liveJob }: { readonly update: JobUpdateEntry; readonly liveJob?: JobRecord }) {
  const label = update.jobKind === 'researcher' ? 'researcher job' : update.jobKind === 'check' ? 'check job' : 'background job';
  return html`<${JobGroup} job=${jobView(update.jobRef, liveJob, [update], null)} label=${label} />`;
}

function PlainText({ text }: { readonly text: string }) {
  const lines = text.split('\n');
  return html`<p>${lines.map((line, i) => i === 0 ? line : html`<br />${line}`)}</p>`;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

function stringField(record: Record<string, unknown>, key: string): string | null {
  return typeof record[key] === 'string' && record[key] ? record[key] : null;
}

function DecisionCard({ message }: { readonly message: NormalizedChatMessage }) {
  const data = asRecord(message.data);
  const ref = stringField(data, 'decisionRef');
  const decision = ref ? decisions.value.find((record) => record.ref === ref) : undefined;
  const open = decision?.status === 'open';
  return html`
    <article class="msg-card msg-decision">
      <div class="msg-meta">
        <span class="msg-author">${open ? 'Decision needed' : decision?.status === 'cancelled' ? 'Decision cancelled' : 'Decision'}</span>
        ${ref && html`<span class="ref">${shortId(ref)}</span>`}
      </div>
      <p>${decision ? decision.kind.replaceAll('_', ' ') : message.text}</p>
      ${ref && html`
        <div class="msg-footer">
          <button type="button" class=${open ? 'btn btn-primary btn-sm' : 'btn btn-sm'} onClick=${() => navigateTo('inbox', ref)}>
            ${open ? 'Answer in Inbox' : 'View in Inbox'}
          </button>
        </div>`}
    </article>
  `;
}

/**
 * Report text minus a detail that is rendered separately, e.g. `Task "Foo" completed: <summary>` with
 * `<summary>` → `Task "Foo" completed`. Returns '' when nothing non-redundant is left.
 */
function reportLead(text: string, detail: string | null | undefined): string {
  const trimmed = text.trim();
  const part = detail?.trim();
  if (!part) return trimmed;
  if (trimmed === part) return '';
  let lead = trimmed;
  if (trimmed.endsWith(part)) lead = trimmed.slice(0, -part.length);
  else {
    const index = trimmed.indexOf(`: ${part}`);
    if (index >= 0) lead = trimmed.slice(0, index) + trimmed.slice(index + 2 + part.length);
  }
  return lead.replace(/[\s:—–-]+$/u, '').trim();
}

function TaskReportCard({ chat, message }: { readonly chat: ChatRecord; readonly message: NormalizedChatMessage }) {
  const data = asRecord(message.data);
  const taskRef = stringField(data, 'taskRef');
  const live = taskRef ? tasks.value.find((task) => task.taskRef === taskRef) : undefined;
  const reportedStatus = stringField(data, 'status');
  const status = reportedStatus && reportedStatus in TASK_STATUS
    ? TASK_STATUS[reportedStatus as TaskRecord['status']]
    : null;
  const title = stringField(data, 'title') ?? live?.title ?? 'Task';
  const summary = stringField(data, 'summary');
  const error = stringField(data, 'error');
  const targeted = composerTarget.value?.taskRef === taskRef && composerTarget.value?.chatRef === chat.chatRef;
  // Summary and error render on their own; the text keeps only its non-redundant status line.
  const lead = reportLead(reportLead(message.text, summary), error);

  function instruct() {
    if (!taskRef) return;
    composerTarget.value = { chatRef: chat.chatRef, taskRef };
    composerFocusRequest.value++;
  }

  return html`
    <article class="msg-card msg-report">
      <div class="msg-meta">
        <span class="msg-author">${title}</span>
        ${status && html`<span class="status-dot ${status.dot}">${status.label}</span>`}
        ${live && html`<span class="ref">${taskHandle(live)}</span>`}
      </div>
      ${summary
        ? html`
          ${lead && html`<p class="msg-report-lead">${lead}</p>`}
          <div class="md-body"><${MarkdownContent} content=${summary} /></div>`
        : lead && html`<p>${lead}</p>`}
      ${error && html`<div class="error-banner">${error}</div>`}
      ${taskRef && html`
        <div class="msg-footer">
          <button type="button" class="btn btn-sm" onClick=${() => navigateTo('board', taskRef)}>Open in Board</button>
          ${live && !isTerminalTask(live) && html`
            <button type="button" class="btn btn-sm" aria-pressed=${targeted ? 'true' : 'false'} onClick=${instruct}>
              ${targeted ? 'Instructing this task' : 'Instruct this task'}
            </button>`}
        </div>`}
    </article>
  `;
}

function GenericReportCard({ message }: { readonly message: NormalizedChatMessage }) {
  const data = asRecord(message.data);
  const summary = stringField(data, 'summary');
  const lead = reportLead(message.text, summary);
  return html`
    <article class="msg-card msg-report">
      <div class="msg-meta"><span class="msg-author">${stringField(data, 'title') ?? 'Report'}</span></div>
      ${lead && html`<${PlainText} text=${lead} />`}
      ${summary && html`<div class="md-body"><${MarkdownContent} content=${summary} /></div>`}
    </article>
  `;
}

type MessageSlot = (message: NormalizedChatMessage, key: string) => unknown;

export interface TranscriptFeedProps {
  readonly messages: readonly NormalizedChatMessage[];
  /** Live job records for the transcript's scope; attached to the tool rows that started them. */
  readonly jobs?: readonly JobRecord[];
  /** Origin conversation ID for this transcript; live jobs must match it alongside `originToolCallId`. */
  readonly conversationId?: number | null;
  /** The conversation's turn is running: the last tool row waits for output. */
  readonly turnRunning?: boolean;
  readonly emptyText?: string;
  readonly runningText?: string;
  /** Author of assistant messages, e.g. `Principal` or `@impl/42d6a978`. */
  readonly authorLabel?: string;
  /** Author of user messages, e.g. `You` or `Instruction`. */
  readonly userLabel?: string;
  readonly ariaLabel?: string;
  /** Overrides the `.transcript` wrapper class, e.g. inside an already padded panel. */
  readonly className?: string;
  readonly renderDecision?: MessageSlot;
  readonly renderTaskReport?: MessageSlot;
}

/** Shared transcript renderer for chats, task leads and `impl` workers. */
export function TranscriptFeed({
  messages,
  jobs: scopeJobs = [],
  conversationId,
  turnRunning = false,
  emptyText = 'No messages yet.',
  authorLabel = 'Assistant',
  userLabel = 'You',
  runningText = `${authorLabel} is working…`,
  ariaLabel = 'Transcript',
  className = 'transcript',
  renderDecision,
  renderTaskReport,
}: TranscriptFeedProps) {
  if (messages.length === 0) {
    return html`
      <div class=${className}>
        <p class="empty-state">${turnRunning ? runningText : emptyText}</p>
      </div>
    `;
  }
  const rows = buildTranscriptRows(messages, scopeJobs, conversationId);
  return html`
    <div class=${className} role="log" aria-label=${ariaLabel} aria-live="polite" aria-relevant="additions">
      ${rows.map((row, index) => {
        const lastRow = index === rows.length - 1;
        switch (row.kind) {
          case 'orphan_tool':
            return html`<div class="stack" key=${row.key}><${ToolRow} pair=${row.pair} turnRunning=${false} /></div>`;
          case 'orphan_job':
            return html`<${OrphanJobRow} key=${row.key} update=${row.update} liveJob=${row.liveJob} />`;
          case 'assistant':
            return html`
              <article class="msg-card msg-assistant" key=${row.key}>
                <div class="msg-meta"><span class="msg-author">${authorLabel}</span></div>
                ${row.message.text.trim() && html`<div class="md-body"><${MarkdownContent} content=${row.message.text} /></div>`}
                ${row.tools.length > 0 && html`<${ToolGroup} tools=${row.tools} turnRunning=${turnRunning && lastRow} />`}
              </article>
            `;
        }
        const { message } = row;
        switch (message.kind) {
          case 'user':
            return html`
              <article class="msg-card msg-user" key=${row.key}>
                <div class="msg-meta"><span class="msg-author">${userLabel}</span></div>
                <${PlainText} text=${message.text} />
              </article>
            `;
          case 'decision':
            return renderDecision
              ? renderDecision(message, row.key)
              : html`<${DecisionCard} key=${row.key} message=${message} />`;
          case 'task_report':
            return renderTaskReport
              ? renderTaskReport(message, row.key)
              : html`<${GenericReportCard} key=${row.key} message=${message} />`;
          default:
            return html`<article class="msg-card" key=${row.key}><${PlainText} text=${message.text} /></article>`;
        }
      })}
      ${turnRunning && html`<p class="status-dot is-running" role="status">${runningText}</p>`}
    </div>
  `;
}

function Transcript({ chat }: { readonly chat: ChatRecord }) {
  const chatJobs = jobs.value.filter((job) => job.scopeRef === chat.chatRef);
  return html`
    <${TranscriptFeed}
      messages=${chatMessages.value}
      jobs=${chatJobs}
      conversationId=${chat.conversationId}
      turnRunning=${chat.activeTurnRef !== null}
      authorLabel="Principal"
      runningText=${chatMessages.value.length === 0 ? 'The Principal is working…' : 'Principal is working…'}
      emptyText="No messages yet. Ask the Principal anything, or describe project work to start a task."
      ariaLabel="Conversation transcript"
      renderDecision=${(message: NormalizedChatMessage, key: string) => html`<${DecisionCard} key=${key} message=${message} />`}
      renderTaskReport=${(message: NormalizedChatMessage, key: string) =>
        html`<${TaskReportCard} key=${key} chat=${chat} message=${message} />`} />
  `;
}

/* ------------------------------------------------------------------ */
/* Composer                                                            */
/* ------------------------------------------------------------------ */

function InstructionItem({ chatRef, instruction, cancellable }: {
  readonly chatRef: string;
  readonly instruction: InstructionRecord;
  readonly cancellable: boolean;
}) {
  const [cancelling, setCancelling] = useState(false);
  async function cancel() {
    setCancelling(true);
    await cancelChatInstruction(chatRef, instruction.instructionRef);
    setCancelling(false);
  }
  return html`
    <li class="queue-item">
      <span class="badge">${instruction.mode}</span>
      <span class="queue-text" title=${instruction.content}>${instruction.content}</span>
      ${instruction.targetTurnRef && html`
        <span class="queue-turn ref" title=${instruction.targetTurnRef}>${turnHandle(instruction.targetTurnRef)}</span>`}
      <span class=${instruction.status === 'missed' ? 'queue-status badge badge-warn' : 'queue-status'}>
        ${instructionStatusText(instruction)}
      </span>
      ${cancellable && instruction.status === 'queued' && html`
        <button type="button" class="btn btn-sm" disabled=${cancelling} onClick=${cancel}>
          ${cancelling ? 'Cancelling…' : 'Cancel'}
        </button>`}
    </li>
  `;
}

function Composer({ chat, onSent }: { readonly chat: ChatRecord; readonly onSent: () => void }) {
  const [message, setMessage] = useState('');
  const [mode, setMode] = useState<InstructionMode>('queue');
  const [sending, setSending] = useState(false);
  const [delivery, setDelivery] = useState<string | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const focusRequest = composerFocusRequest.value;

  const target = composerTarget.value?.chatRef === chat.chatRef ? composerTarget.value : null;
  const targetTask = target ? tasks.value.find((task) => task.taskRef === target.taskRef) ?? null : null;

  useEffect(() => {
    if (focusRequest === 0) return;
    const input = inputRef.current;
    if (!input) return;
    input.focus({ preventScroll: true });
    input.scrollIntoView({ block: 'nearest' });
  }, [focusRequest]);

  // Principal: steer targets the chat's active turn; task: the lead's running turn.
  const activeTurn = chat.activeTurnRef
    ? chatTurns.value.find((turn) => turn.turnRef === chat.activeTurnRef) ?? null
    : null;
  const principalRunning = chat.activeTurnRef !== null && (activeTurn === null || activeTurn.status === 'running');
  const running = targetTask ? targetTask.status === 'running' : principalRunning;
  const effectiveMode: InstructionMode = running ? mode : 'queue';
  const taskClosed = targetTask ? isTerminalTask(targetTask) : false;

  const instructions = targetTask
    ? instructionsForTask(targetTask.taskRef).filter((item) => item.status === 'queued' || item.status === 'missed')
    : chatInstructions.value.filter((item) => item.status === 'queued' || item.status === 'missed').slice(-6);

  function backToPrincipal() {
    composerTarget.value = null;
    setDelivery(null);
  }

  async function send(event: Event) {
    event.preventDefault();
    const content = message.trim();
    if (!content || sending || taskClosed) return;
    setSending(true);
    setDelivery(null);
    if (targetTask) {
      const steerTurn = effectiveMode === 'steer' ? activeTaskTurnRef(targetTask.taskRef) ?? undefined : undefined;
      const result = await sendTaskInstruction(targetTask.taskRef, content, effectiveMode, steerTurn);
      setSending(false);
      if (!result) return;
      if (result.ok !== true) {
        setDelivery(result.error ?? `Not delivered to ${leadHandle(targetTask)}`);
        return;
      }
      setMessage('');
      setDelivery(result.instruction
        ? `${instructionStatusText(result.instruction)} — ${leadHandle(targetTask)} on “${targetTask.title}”`
        : `Sent to ${leadHandle(targetTask)}`);
      return;
    }
    const steerTurn = effectiveMode === 'steer' ? chat.activeTurnRef ?? undefined : undefined;
    let result: Awaited<ReturnType<typeof sendChatMessage>>;
    try {
      result = await sendChatMessage(chat.chatRef, {
        content,
        mode: effectiveMode,
        ...(steerTurn ? { targetTurnRef: steerTurn } : {}),
        clientRequestId: crypto.randomUUID(),
      });
    } catch {
      result = undefined;
    } finally {
      setSending(false);
    }
    if (!result) return;
    const turn = result.instruction.targetTurnRef ? ` ${turnHandle(result.instruction.targetTurnRef)}` : '';
    // A missed steer is reported with ok: false; the draft stays so it can be re-sent as a queued message.
    if (result.missed) setDelivery(`Missed turn${turn} — not applied to later turns`);
    // Keep the draft unless the server confirmed delivery, so nothing typed is lost.
    if (result.ok !== true) return;
    setMessage('');
    onSent();
    if (result.missed) return;
    if (result.instruction.status === 'queued') setDelivery(`Queued — runs after${turn || ' the current turn'}`);
    else if (effectiveMode === 'steer') setDelivery(`Steered into${turn || ' the running turn'}`);
  }

  function onKeyDown(event: KeyboardEvent) {
    // IME-safe: Enter that commits a composition must not submit.
    if (event.key === 'Enter' && !event.isComposing && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      (event.currentTarget as HTMLTextAreaElement).form?.requestSubmit();
    }
  }

  const activeTaskTurn = targetTask ? activeTaskTurnRef(targetTask.taskRef) : null;
  const turnLabel = targetTask ? activeTaskTurn?.slice(0, 12) ?? null : chat.activeTurnRef?.slice(0, 12);
  const submitLabel = sending ? 'Sending…' : effectiveMode === 'steer' ? 'Steer' : running ? 'Queue' : 'Send';
  const placeholder = taskClosed
    ? 'This task has finished — go back to the Principal.'
    : targetTask
      ? `Instruct ${leadHandle(targetTask)}… (Ctrl+Enter to send)`
      : 'Message the Principal… (Ctrl+Enter to send)';

  return html`
    <form class="composer" onSubmit=${send} aria-label="Message composer">
      <div class="composer-target-banner" aria-live="polite">
        ${targetTask
          ? html`
            <span class="truncate">To <strong>${leadHandle(targetTask)}</strong>, lead of
              ${' '}<strong>${targetTask.title}</strong> <span class="ref">${taskHandle(targetTask)}</span></span>
            <span class="spacer"></span>
            <button type="button" class="btn btn-sm btn-ghost" onClick=${backToPrincipal}>Back to Principal</button>`
          : target
            ? html`
              <span class="truncate">Linked task is unavailable.</span>
              <span class="spacer"></span>
              <button type="button" class="btn btn-sm btn-ghost" onClick=${backToPrincipal}>Back to Principal</button>`
            : html`<span class="truncate">To the <strong>Principal</strong> in this conversation</span>`}
      </div>

      ${running && html`
        <div class="composer-actions" role="group" aria-label="Delivery mode">
          <button type="button" class="filter-chip" aria-pressed=${mode === 'queue' ? 'true' : 'false'} onClick=${() => setMode('queue')}>Queue</button>
          <button type="button" class="filter-chip" aria-pressed=${mode === 'steer' ? 'true' : 'false'} onClick=${() => setMode('steer')}>Steer</button>
          <span class="meta">
            ${mode === 'steer'
              ? html`Steers ${turnLabel ? html`turn <span class="ref">${turnLabel}</span>` : 'the running turn'} only; dropped if it ends first.`
              : html`Runs after ${turnLabel ? html`turn <span class="ref">${turnLabel}</span>` : 'the current turn'}.`}
          </span>
        </div>`}

      ${instructions.length > 0 && html`
        <ul class="queue-list" aria-label="Pending instructions">
          ${instructions.map((instruction) => html`
            <${InstructionItem} key=${instruction.instructionRef} chatRef=${chat.chatRef} instruction=${instruction}
              cancellable=${targetTask === null} />`)}
        </ul>`}

      <div class="composer-row">
        <label class="sr-only" for="chat-composer-input">
          ${targetTask ? `Instruction for ${targetTask.title}` : 'Message to the Principal'}
        </label>
        <textarea id="chat-composer-input" ref=${inputRef} class="textarea" rows="2" value=${message}
          disabled=${taskClosed} placeholder=${placeholder}
          onInput=${(event: Event) => setMessage(inputValue(event))} onKeyDown=${onKeyDown}></textarea>
        <button type="submit" class="btn btn-primary" disabled=${sending || taskClosed || !message.trim()}>${submitLabel}</button>
      </div>
      ${delivery && html`<p class="meta" role="status">${delivery}</p>`}
    </form>
  `;
}
