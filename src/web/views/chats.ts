import { signal } from '@preact/signals';
import { html } from 'htm/preact';
import type { RefObject } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import type {
  ChatRecord,
  InstructionMode,
  InstructionRecord,
  NormalizedChatMessage,
  TaskRecord,
} from '../api.ts';
import { MarkdownContent } from '../markdown.ts';
import {
  cancelChatInstruction,
  chatInstructions,
  chatMessages,
  chats,
  chatSearch,
  chatTurns,
  createChat,
  decisions,
  mobileShowingDetail,
  navigateTo,
  raiseChatTier,
  selectChat,
  selectedChat,
  selectedChatRef,
  sendChatMessage,
  settings,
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

  return html`
    <header class="detail-header">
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
    </header>
  `;
}

/* ------------------------------------------------------------------ */
/* Transcript                                                          */
/* ------------------------------------------------------------------ */

type ToolCall = NonNullable<NormalizedChatMessage['toolCalls']>[number];
interface ToolPair {
  readonly call?: ToolCall;
  readonly result?: NormalizedChatMessage;
}
type TranscriptRow =
  | { readonly kind: 'message'; readonly key: string; readonly message: NormalizedChatMessage }
  | { readonly kind: 'assistant'; readonly key: string; readonly message: NormalizedChatMessage; readonly tools: readonly ToolPair[] }
  | { readonly kind: 'orphan_tool'; readonly key: string; readonly result: NormalizedChatMessage };

/** Groups each assistant message with the tool results that follow it. */
function buildRows(messages: readonly NormalizedChatMessage[]): TranscriptRow[] {
  const rows: TranscriptRow[] = [];
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index];
    const key = `${message.entryId}:${index}`;
    if (message.kind === 'tool_result') {
      rows.push({ kind: 'orphan_tool', key, result: message });
      continue;
    }
    if (message.kind !== 'assistant') {
      rows.push({ kind: 'message', key, message });
      continue;
    }
    const calls = message.toolCalls ?? [];
    const results: NormalizedChatMessage[] = [];
    while (calls.length > 0 && messages[index + 1]?.kind === 'tool_result') results.push(messages[++index]);
    const used = new Set<number>();
    const tools: ToolPair[] = calls.map((call) => {
      let match = results.findIndex((result, i) => !used.has(i) && result.toolName === call.name);
      if (match === -1) match = results.findIndex((_result, i) => !used.has(i));
      if (match === -1) return { call };
      used.add(match);
      return { call, result: results[match] };
    });
    results.forEach((result, i) => {
      if (!used.has(i)) tools.push({ result });
    });
    rows.push({ kind: 'assistant', key, message, tools });
  }
  return rows;
}

function argumentPreview(args: unknown): string {
  if (args && typeof args === 'object') {
    const record = args as Record<string, unknown>;
    for (const key of ['command', 'path', 'file_path', 'query', 'pattern', 'url']) {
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

function ToolRow({ pair, turnRunning }: { readonly pair: ToolPair; readonly turnRunning: boolean }) {
  const name = pair.call?.name ?? pair.result?.toolName ?? 'tool';
  const status = pair.result
    ? pair.result.isError ? 'error' : 'done'
    : turnRunning ? 'running…' : 'no result';
  return html`
    <details class="tool-details">
      <summary class="tool-summary">
        <span class="tool-name">${name}</span>
        <span class="tool-cmd">${pair.call ? argumentPreview(pair.call.arguments) : ''}</span>
        <span class=${pair.result?.isError ? 'tool-status badge badge-error' : 'tool-status'}>${status}</span>
      </summary>
      <div class="tool-body">
        ${pair.call && html`<pre class="tool-output" aria-label="Arguments">${formatArguments(pair.call.arguments)}</pre>`}
        ${pair.result
          ? html`<pre class="tool-output" aria-label="Output">${pair.result.text || '(no output)'}</pre>`
          : html`<span class="meta">${turnRunning ? 'Waiting for output…' : 'No output recorded.'}</span>`}
      </div>
    </details>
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
  return html`
    <details class="collapsed-run">
      <summary class="tool-summary">${tools.length} tool calls: ${summary}</summary>
      <div class="stack">${rows}</div>
    </details>
  `;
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
      <p>${message.text}</p>
      ${summary && summary !== message.text && html`<div class="md-body"><${MarkdownContent} content=${summary} /></div>`}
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

function Transcript({ chat }: { readonly chat: ChatRecord }) {
  const messages = chatMessages.value;
  const turnRunning = chat.activeTurnRef !== null;
  if (messages.length === 0) {
    return html`
      <div class="transcript">
        <p class="empty-state">
          ${chat.activeTurnRef ? 'The Principal is working…' : 'No messages yet. Ask the Principal anything, or describe project work to start a task.'}
        </p>
      </div>
    `;
  }
  const rows = buildRows(messages);
  return html`
    <div class="transcript" role="log" aria-label="Conversation transcript" aria-live="polite" aria-relevant="additions">
      ${rows.map((row, index) => {
        const lastRow = index === rows.length - 1;
        if (row.kind === 'orphan_tool') {
          return html`<${ToolRow} key=${row.key} pair=${{ result: row.result }} turnRunning=${false} />`;
        }
        if (row.kind === 'assistant') {
          return html`
            <article class="msg-card msg-assistant" key=${row.key}>
              <div class="msg-meta"><span class="msg-author">Principal</span></div>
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
                <div class="msg-meta"><span class="msg-author">You</span></div>
                <${PlainText} text=${message.text} />
              </article>
            `;
          case 'decision':
            return html`<${DecisionCard} key=${row.key} message=${message} />`;
          case 'task_report':
            return html`<${TaskReportCard} key=${row.key} chat=${chat} message=${message} />`;
          default:
            return html`<article class="msg-card" key=${row.key}><${PlainText} text=${message.text} /></article>`;
        }
      })}
      ${turnRunning && html`<p class="status-dot is-running" role="status">Principal is working…</p>`}
    </div>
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
      const result = await sendTaskInstruction(targetTask.taskRef, content, effectiveMode);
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
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      (event.currentTarget as HTMLTextAreaElement).form?.requestSubmit();
    }
  }

  const turnLabel = targetTask ? null : chat.activeTurnRef?.slice(0, 12);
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
