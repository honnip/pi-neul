import { useSignal } from '@preact/signals';
import { html } from 'htm/preact';
import type { TargetedSubmitEvent } from 'preact';
import { useLayoutEffect, useRef } from 'preact/hooks';
import { ApiError, type DecisionRecord, type NotificationRecord, type ResolveDecisionInput } from '../api.ts';
import { MarkdownContent } from '../markdown.ts';
import {
  closeMobileDetail,
  decisions,
  focusDecisionRef,
  listFilter,
  markNotificationRead,
  mobileShowingDetail,
  navigateTo,
  notifications,
  openNotification,
  refreshDecisions,
  refreshNotifications,
  resolveDecision,
  savedListScroll,
  saveListPosition,
} from '../state.ts';

const statusLabels = { open: 'Open', resolved: 'Resolved', cancelled: 'Cancelled' };
const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const listDateFormat = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
const mobileQuery = '(max-width: 859px)';
const excerptLimit = 1024;

function timeLabel(value: string, format = dateFormat) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : format.format(date);
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function asRecords(value: unknown) {
  return Array.isArray(value) ? value.map(asRecord) : [];
}

function asText(value: unknown) {
  return typeof value === 'string' ? value : undefined;
}

function yesNo(value: unknown) {
  if (typeof value !== 'boolean') return 'Unknown';
  return value ? 'Yes' : 'No';
}

function decisionTitle(decision: DecisionRecord) {
  if (decision.kind === 'question') return 'Question';
  if (decision.kind === 'uncertain_write') return 'Uncertain write';
  return decision.kind.replaceAll('_', ' ');
}

function ScopeLink({ decision }: { decision: DecisionRecord }) {
  if (decision.subjectRef.startsWith('task:')) {
    return html`<button type="button" class="btn btn-sm" onClick=${() => navigateTo('board', decision.subjectRef)}>
      Task ${decision.subjectRef.slice('task:'.length, 'task:'.length + 8)}
    </button>`;
  }
  if (decision.commandScope.startsWith('chat:')) {
    return html`<button type="button" class="btn btn-sm" onClick=${() => navigateTo('chats', decision.commandScope)}>
      Chat
    </button>`;
  }
  return null;
}

interface DecisionFormProps {
  readonly details: Record<string, unknown>;
  readonly resolution: Record<string, unknown>;
  readonly open: boolean;
  readonly pending: boolean;
  readonly onResolve: (input: ResolveDecisionInput) => Promise<void>;
}

function Question({ details, resolution, open, pending, onResolve }: DecisionFormProps) {
  const optionId = useSignal<string | undefined>(undefined);
  const answer = useSignal('');
  const options = asRecords(details.options).flatMap((option) => {
    const id = asText(option.id);
    const label = asText(option.label);
    return id && label ? [{ id, label, description: asText(option.description) }] : [];
  });
  const freeform = details.allowFreeform !== false;
  const selected = options.find(({ id }) => id === optionId.value);
  const recordedOption = asText(resolution.optionId);
  const recordedLabel = options.find(({ id }) => id === recordedOption)?.label ?? recordedOption;
  const recordedAnswer = asText(resolution.answer) ?? asText(resolution.note);
  const reply = freeform ? answer.value.trim() : '';

  function submit(event: TargetedSubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending || (!reply && !selected)) return;
    void onResolve({ action: 'answer', answer: reply || undefined, optionId: selected?.id });
  }

  return html`
    <div class="md-body"><${MarkdownContent} content=${asText(details.question) ?? 'Question unavailable.'} /></div>
    ${open ? html`
      <form class="form" onSubmit=${submit}>
        ${options.length > 0 && html`
          <div class="stack" role="radiogroup" aria-label="Answer options">
            ${options.map((option) => html`
              <label class="check-row" key=${option.id}>
                <input type="radio" name="decision-option" value=${option.id} checked=${selected?.id === option.id}
                  disabled=${pending} onChange=${() => { optionId.value = option.id; }} />
                <span>${option.label}${option.description && html` <span class="meta">${option.description}</span>`}</span>
              </label>
            `)}
            ${freeform && selected && html`
              <div><button type="button" class="btn-link meta" disabled=${pending}
                onClick=${() => { optionId.value = undefined; }}>Clear choice</button></div>
            `}
          </div>
        `}
        ${freeform && html`
          <label class="field">
            <span class="field-label">${options.length > 0 ? 'Free-text answer' : 'Answer'}</span>
            <textarea class="textarea" value=${answer.value} disabled=${pending}
              onInput=${(event: Event) => { answer.value = (event.currentTarget as HTMLTextAreaElement).value; }}></textarea>
          </label>
        `}
        ${!freeform && options.length === 0 && html`<p class="warning-edge">This question has no available answer choices.</p>`}
        <div class="row-wrap">
          <button type="submit" class="btn btn-primary" disabled=${pending || (!reply && !selected)}>
            ${pending ? 'Submitting…' : 'Submit answer'}
          </button>
        </div>
      </form>
    ` : html`
      <div class="stack">
        <h3>Recorded answer</h3>
        ${recordedLabel && html`<p>${recordedLabel}</p>`}
        ${recordedAnswer && html`<div class="md-body"><${MarkdownContent} content=${recordedAnswer} /></div>`}
        ${!recordedLabel && !recordedAnswer && html`<p class="muted">No answer recorded.</p>`}
      </div>
    `}
  `;
}

function UncertainWrite({ details, resolution, open, pending, onResolve }: DecisionFormProps) {
  const note = useSignal('');
  const intents = asRecords(details.intents ?? details.write_intents);
  const observedStates = asRecords(details.observedStates);
  const recordedNote = asText(resolution.note);

  function submit(event: TargetedSubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!pending) void onResolve({ action: 'keep_current_state', note: note.value.trim() || undefined });
  }

  return html`
    <p class="warning-edge">Neul could not verify that this command finished.
      ${open && ' Review the observed files before keeping the current state.'}
    </p>
    <p class="md-body">Command <code>${asText(details.commandType) ?? 'Unknown'}</code></p>
    <div class="stack">
      <h3>Write intents</h3>
      ${intents.length === 0 && html`<p class="muted">No file write intents were recorded.</p>`}
      ${intents.map((intent, index) => html`
        <div class="card stack md-body" key=${index}>
          <p><strong>${asText(intent.path) ?? 'Unknown path'}</strong></p>
          <p class="meta">Operation <code>${asText(intent.operation) ?? 'Unknown'}</code></p>
          <p class="meta">Before hash <code>${asText(intent.beforeHash) ?? (intent.beforeHash === null ? 'None' : 'Unknown')}</code></p>
          <p class="meta">Expected after hash <code>${asText(intent.expectedAfterHash) ?? (intent.expectedAfterHash === null ? 'None' : 'Unknown')}</code></p>
        </div>
      `)}
    </div>
    <div class="stack">
      <h3>Observed file states</h3>
      ${observedStates.length === 0 && html`<p class="muted">No file observations were recorded.</p>`}
      ${observedStates.map((state, index) => {
        const error = asText(state.error);
        const exists = state.exists ?? (error === 'ENOENT' || error === 'ENOTDIR' ? false : undefined);
        const excerpt = asText(state.excerpt);
        return html`
          <div class="card stack md-body" key=${index}>
            <p><strong>${asText(state.path) ?? 'Unknown path'}</strong></p>
            <p class="meta">File exists · ${yesNo(exists)}</p>
            ${error && html`<p class="meta">Inspection result <code>${error}</code></p>`}
            <p class="meta">Observed hash <code>${asText(state.observedHash) ?? (exists === false ? 'None' : 'Unknown')}</code></p>
            <p class="meta">Matches before hash · ${yesNo(state.matchesBeforeHash)}</p>
            <p class="meta">Matches expected hash · ${yesNo(state.matchesExpectedHash)}</p>
            ${excerpt !== undefined && html`
              <p class="meta">Excerpt</p>
              <pre class="md-pre"><code>${excerpt.slice(0, excerptLimit)}${excerpt.length > excerptLimit ? '…' : ''}</code></pre>
            `}
          </div>
        `;
      })}
    </div>
    ${open ? html`
      <form class="form" onSubmit=${submit}>
        <label class="field">
          <span class="field-label">Note (optional)</span>
          <textarea class="textarea" value=${note.value} disabled=${pending}
            onInput=${(event: Event) => { note.value = (event.currentTarget as HTMLTextAreaElement).value; }}></textarea>
        </label>
        <div class="row-wrap">
          <button type="submit" class="btn btn-primary" disabled=${pending}>
            ${pending ? 'Saving…' : 'Keep current state'}
          </button>
        </div>
      </form>
    ` : html`
      ${resolution.action === 'keep_current_state' && html`<p>Current state kept</p>`}
      ${recordedNote && html`<div class="md-body"><${MarkdownContent} content=${recordedNote} /></div>`}
    `}
  `;
}

function refreshInbox() {
  return Promise.all([refreshDecisions(), refreshNotifications()]);
}

function DecisionDetail({ decision }: { decision: DecisionRecord }) {
  const pending = useSignal(false);
  const conflict = useSignal<string | null>(null);
  const open = decision.status === 'open';
  const details = asRecord(decision.details);
  const resolution = asRecord(decision.resolution);
  const content = decision.kind === 'question' ? Question : decision.kind === 'uncertain_write' ? UncertainWrite : null;

  async function submit(input: ResolveDecisionInput) {
    if (pending.peek() || conflict.peek() || !open) return;
    pending.value = true;
    try {
      await resolveDecision(decision.ref, input, (error) => {
        if (!(error instanceof ApiError && error.status === 409)) return false;
        conflict.value = decision.kind === 'question' ? 'Already answered or cancelled' : 'Already resolved or cancelled';
        return true;
      });
      if (conflict.peek()) await refreshInbox();
    } finally {
      pending.value = false;
    }
  }

  return html`
    <header class="detail-header">
      <h2 class="detail-title">${decisionTitle(decision)}</h2>
      <div class="detail-meta">
        <span class=${open ? 'badge badge-warn' : 'badge'}>${statusLabels[decision.status]}</span>
        <time dateTime=${decision.createdAt}>${timeLabel(decision.createdAt)}</time>
        <${ScopeLink} decision=${decision} />
      </div>
    </header>
    <div class="detail-body">
      ${conflict.value && html`<p class="warning-edge" role="status">${conflict.value}</p>`}
      ${content && html`<${content} details=${details} resolution=${resolution} open=${open && !conflict.value}
        pending=${pending.value} onResolve=${submit} />`}
    </div>
  `;
}

type InboxItem =
  | { readonly type: 'decision'; readonly record: DecisionRecord }
  | { readonly type: 'notification'; readonly record: NotificationRecord };

export function InboxView() {
  const listPane = useRef<HTMLElement>(null);
  const notificationRef = useSignal<string | null>(null);
  const refreshing = useSignal(false);
  const markingRead = useSignal(false);
  const openOnly = listFilter.value.inbox === 'open';
  const focus = focusDecisionRef.value;
  const showingDetail = mobileShowingDetail.value;
  const decisionList = decisions.value;
  const notificationList = notifications.value;
  const selectedDecision = decisionList.find(({ ref }) => ref === focus);
  const selectedNotification = !selectedDecision ? notificationList.find(({ notificationRef: ref, ref: target }) =>
    ref === notificationRef.value && (focus === target || (focus === null && !target.startsWith('decision:')))) : undefined;
  const visibleDecisions = decisionList.filter(({ status }) => !openOnly || status === 'open');
  const visibleDecisionRefs = new Set<string>(visibleDecisions.map(({ ref }) => ref));
  const items: InboxItem[] = [
    ...visibleDecisions.map((record) => ({ type: 'decision' as const, record })),
    ...notificationList.filter(({ ref, status }) => !visibleDecisionRefs.has(ref) &&
      (!openOnly || (!ref.startsWith('decision:') && status === 'unread')))
      .map((record) => ({ type: 'notification' as const, record })),
  ];
  items.sort((a, b) => b.record.createdAt.localeCompare(a.record.createdAt));

  useLayoutEffect(() => {
    if (window.matchMedia(mobileQuery).matches) {
      window.scrollTo(0, showingDetail ? 0 : savedListScroll.peek().inbox ?? 0);
    }
  }, [showingDetail, focus, selectedNotification?.notificationRef]);

  function listScrollTop() {
    return window.matchMedia(mobileQuery).matches ? window.scrollY : listPane.current?.scrollTop ?? 0;
  }

  function selectDecision(decision: DecisionRecord) {
    saveListPosition(listScrollTop());
    notificationRef.value = null;
    navigateTo('inbox', decision.ref);
  }

  function selectNotification(notification: NotificationRecord) {
    saveListPosition(listScrollTop());
    notificationRef.value = notification.notificationRef;
    openNotification(notification);
    if (!/^(decision|task|chat):/.test(notification.ref)) {
      focusDecisionRef.value = null;
      mobileShowingDetail.value = true;
    }
  }

  async function refresh() {
    if (refreshing.peek()) return;
    refreshing.value = true;
    try {
      await refreshInbox();
    } finally {
      refreshing.value = false;
    }
  }

  async function markRead(notification: NotificationRecord) {
    if (markingRead.peek()) return;
    markingRead.value = true;
    try {
      await markNotificationRead(notification.notificationRef);
    } finally {
      markingRead.value = false;
    }
  }

  return html`
    <div class="split-pane" data-mobile-pane=${showingDetail ? 'detail' : 'list'}>
      <section class="list-pane" aria-label="Inbox list" ref=${listPane}>
        <header class="pane-header">
          <div class="pane-title-row">
            <h1 class="pane-title">Inbox</h1>
            <button type="button" class="btn btn-sm" disabled=${refreshing.value} onClick=${refresh}>Refresh</button>
          </div>
          <div class="filter-bar" role="group" aria-label="Inbox filter">
            <button type="button" class="filter-chip" aria-pressed=${!openOnly}
              onClick=${() => saveListPosition(listScrollTop(), 'all')}>All</button>
            <button type="button" class="filter-chip" aria-pressed=${openOnly}
              onClick=${() => saveListPosition(listScrollTop(), 'open')}>Open only</button>
          </div>
        </header>
        <div class="pane-body">
          ${items.length === 0 ? html`<p class="empty-state">${openOnly ? 'Nothing open.' : 'Your inbox is empty.'}</p>` : html`
            <ul class="card-stack">
              ${items.map((item) => {
                const record = item.record;
                const isDecision = item.type === 'decision';
                const selected = isDecision
                  ? item.record.ref === focus
                  : item.record.notificationRef === selectedNotification?.notificationRef;
                const title = isDecision ? decisionTitle(item.record) : item.record.title;
                const description = isDecision
                  ? asText(asRecord(item.record.details).question) ?? asText(asRecord(item.record.details).commandType)
                  : item.record.body;
                const status = isDecision ? statusLabels[item.record.status] : item.record.status;
                const onClick = isDecision ? () => selectDecision(item.record) : () => selectNotification(item.record);
                return html`
                  <li key=${isDecision ? item.record.ref : item.record.notificationRef}>
                    <button type="button" class=${selected ? 'list-card is-selected' : 'list-card'}
                      aria-current=${selected ? 'true' : undefined} onClick=${onClick}>
                      <span class="task-row-top">
                        <span class=${isDecision && item.record.status === 'open' ? 'status-dot is-waiting' : 'status-dot'}
                          aria-hidden="true"></span>
                        <span class="task-title">${title}</span>
                        <time class="task-time" dateTime=${record.createdAt} title=${timeLabel(record.createdAt)}>
                          ${timeLabel(record.createdAt, listDateFormat)}
                        </time>
                      </span>
                      <span class="task-row-meta"><span>${status}</span><span class="task-update">${description}</span></span>
                    </button>
                  </li>
                `;
              })}
            </ul>
          `}
        </div>
      </section>
      <section class="detail-pane" aria-label="Inbox detail">
        <div class="mobile-back-bar">
          <button type="button" class="back-btn" onClick=${() => closeMobileDetail()}>Inbox</button>
        </div>
        ${selectedDecision ? html`<${DecisionDetail} key=${selectedDecision.ref} decision=${selectedDecision} />`
          : selectedNotification ? html`
            <header class="detail-header">
              <h2 class="detail-title">${selectedNotification.title}</h2>
              <time class="meta" dateTime=${selectedNotification.createdAt}>${timeLabel(selectedNotification.createdAt)}</time>
            </header>
            <div class="detail-body">
              <div class="md-body"><${MarkdownContent} content=${selectedNotification.body} /></div>
              ${focus && html`<p class="muted">The linked decision is unavailable.</p>`}
              ${selectedNotification.status === 'unread' && html`
                <div><button type="button" class="btn" disabled=${markingRead.value}
                  onClick=${() => markRead(selectedNotification)}>Mark as read</button></div>
              `}
            </div>
          ` : html`<p class="empty-state">${focus ? 'The selected decision is unavailable.' : 'Select a decision or notification.'}</p>`}
      </section>
    </div>
  `;
}
