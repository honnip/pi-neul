import { useSignal } from '@preact/signals';
import { html } from 'htm/preact';
import type { RefObject, TargetedEvent, TargetedSubmitEvent } from 'preact';
import { useId, useLayoutEffect, useRef } from 'preact/hooks';
import { ApiError, type DecisionRecord, type NotificationRecord, type ResolveDecisionInput } from '../api.ts';
import { MarkdownContent } from '../markdown.ts';
import {
  chats,
  closeMobileDetail,
  decisions,
  focusDecisionRef,
  listFilter,
  markNotificationRead,
  mobileShowingDetail,
  navigateTo,
  notifications,
  openNotification,
  projects,
  reauthenticate,
  refreshDecisions,
  refreshNotifications,
  resolveDecision,
  savedListScroll,
  saveListPosition,
  tasks,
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
  if (decision.kind === 'merge') return 'Delivery approval';
  if (decision.kind === 'unchecked_merge') return 'Unchecked merge';
  if (decision.kind === 'self_change') return 'Self-change';
  if (decision.kind === 'question') return 'Question';
  if (decision.kind === 'uncertain_write') return 'Uncertain write';
  if (decision.kind === 'budget_cap') return 'Spend cap reached';
  return decision.kind.replaceAll('_', ' ');
}

function isDeliveryDecision(kind: string) {
  return kind === 'merge' || kind === 'unchecked_merge' || kind === 'self_change';
}

function DecisionStatusBadge({ status }: { status: DecisionRecord['status'] }) {
  return html`<span class=${status === 'open' ? 'badge badge-warn' : 'badge'}>${statusLabels[status]}</span>`;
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

const usd = (value: unknown) => typeof value === 'number' ? `$${value.toFixed(2)}` : 'Unknown';

/** A reached spend cap: the held chats and tasks, and Raise cap, Wait (until the period resets) or Stop. */
function BudgetCap({ details, resolution, open, pending, onResolve }: DecisionFormProps) {
  const raise = useSignal('');
  const capKind = asText(details.capKind) ?? 'daily';
  const resetAt = asText(details.resetAt);
  const scopes = Array.isArray(details.scopes) ? details.scopes.filter((ref): ref is string => typeof ref === 'string') : [];
  const raiseUsd = Number(raise.value);
  const validRaise = raise.value.trim() !== '' && Number.isFinite(raiseUsd) && raiseUsd > 0;
  const capLabel = capKind === 'task' ? 'This task' : capKind === 'daily' ? 'Today' : 'This month';

  function submitRaise(event: TargetedSubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!pending && validRaise) void onResolve({ action: 'raise_cap', raiseUsd });
  }

  const scopeLabel = (ref: string) => ref.startsWith('task:')
    ? `Task · ${tasks.value.find((task) => task.taskRef === ref)?.title ?? ref.slice(5, 13)}`
    : `Chat · ${chats.value.find((chat) => chat.chatRef === ref)?.title || ref.slice(5, 13)}`;

  return html`
    <p class="warning-edge">
      ${capLabel}'s spend cap of <strong>${usd(details.capUsd)}</strong> is reached. New model calls are held until you
      raise it, ${capKind === 'task' ? 'or stop' : 'wait for the reset, or stop'}.
    </p>
    <div class="stack">
      <h3>Held</h3>
      ${scopes.length === 0 && html`<p class="muted">Nothing is held.</p>`}
      <ul class="queue-list">
        ${scopes.map((ref) => html`
          <li class="queue-item" key=${ref}>
            <span class="queue-text">${scopeLabel(ref)}</span>
            <button type="button" class="btn btn-sm"
              onClick=${() => navigateTo(ref.startsWith('task:') ? 'board' : 'chats', ref)}>Open</button>
          </li>`)}
      </ul>
    </div>
    ${open ? html`
      <form class="form" onSubmit=${submitRaise}>
        <label class="field">
          <span class="field-label">Raise ${capKind === 'task' ? 'this task\'s cap' : `the ${capKind} cap`} once by (USD)</span>
          <input class="input" type="number" min="0" step="0.01" inputmode="decimal" value=${raise.value} disabled=${pending}
            onInput=${(event: Event) => { raise.value = (event.currentTarget as HTMLInputElement).value; }} />
          <span class="meta">The recurring cap in Settings stays as it is.</span>
        </label>
        <div class="row-wrap">
          <button type="submit" class="btn btn-primary" disabled=${pending || !validRaise}>Raise cap</button>
          ${capKind !== 'task' && html`
            <button type="button" class="btn" disabled=${pending} onClick=${() => void onResolve({ action: 'wait' })}>
              Wait${resetAt ? ` until ${timeLabel(resetAt)}` : ''}
            </button>`}
          <button type="button" class="btn btn-danger" disabled=${pending} onClick=${() => void onResolve({ action: 'stop' })}>
            Stop
          </button>
        </div>
        <p class="meta">Stop keeps held tasks paused and cancels waiting chat messages.</p>
      </form>
    ` : html`
      ${resolution.action === 'raise_cap' && html`<p>Raised once by ${usd(resolution.raiseUsd)}</p>`}
      ${resolution.action === 'wait' && html`<p>Waiting for the reset${asText(resolution.resetAt) ? ` at ${timeLabel(asText(resolution.resetAt)!)}` : ''}</p>`}
      ${resolution.action === 'stop' && html`<p>Stopped</p>`}
      ${resolution.action === 'settings_changed' && html`<p>The cap was changed in Settings; held work resumed.</p>`}
    `}
  `;
}

function refreshInbox() {
  return Promise.all([refreshDecisions(), refreshNotifications()]);
}

const deliveryModes = {
  local_merge: { label: 'Local merge', approve: 'Approve merge into' },
  push: { label: 'Remote push', approve: 'Approve push to' },
  pr: { label: 'Pull request', approve: 'Approve PR into' },
};

const checkStatuses = {
  running: 'Check running',
  passed: 'Check passed',
  failed: 'Check failed',
  invalidated: 'Check invalidated',
};

const riskCategories = ['Kernel or tooling changes', 'Safety test changes', 'Project policy changes', 'Policy-change risk'];

function deliveryMode(value: unknown) {
  return value === 'local_merge' || value === 'push' || value === 'pr' ? value : undefined;
}

function checkStatus(value: unknown) {
  return value === 'running' || value === 'passed' || value === 'failed' || value === 'invalidated' ? value : undefined;
}

function CompareCommit({ value }: { value: string | undefined }) {
  return value ? html`<code title=${value}>${value.slice(0, 8)}</code>` : 'Unknown';
}

function DeliveryDecision({ decision, details, resolution, open, pending, onResolve }: DecisionFormProps & {
  decision: DecisionRecord;
}) {
  const note = useSignal('');
  const noteId = useId();
  const task = tasks.value.find(({ taskRef }) => taskRef === decision.subjectRef);
  const project = projects.value.find(({ projectRef }) => projectRef === task?.projectRef);
  const mode = deliveryMode(details.deliveryMode) ?? task?.deliveryMode ?? project?.deliveryMode;
  const modeDisplay = mode && deliveryModes[mode];
  const delivered = decision.status === 'resolved' && ['approve', 'merge', 'deliver'].includes(asText(resolution.action) ?? '');
  const result = delivered && task?.deliveryResult?.kind === mode ? task?.deliveryResult : null;
  const recordedTarget = result?.kind === 'push' ? result.remoteBranch
    : result?.kind === 'pr' ? result.baseBranch : result?.targetBranch;
  const pinnedRemoteName = asText(details.remoteName)?.trim() || undefined;
  const pinnedForgeKind = asText(details.forgeKind)?.trim() || undefined;
  const pinnedForgeOwner = asText(details.forgeOwner)?.trim() || undefined;
  const pinnedForgeRepo = asText(details.forgeRepo)?.trim() || undefined;
  const pinnedForgeApiBaseUrl = asText(details.forgeApiBaseUrl)?.trim() || undefined;
  const pinnedBaseBranch = asText(details.baseBranch)?.trim() || undefined;
  const pinnedHeadBranch = asText(details.headBranch)?.trim() || asText(details.branch)?.trim() || undefined;
  const baseBranch = pinnedBaseBranch
    || (mode !== 'push' ? asText(details.targetBranch)?.trim() || undefined : undefined)
    || (result?.kind === 'pr' ? result.baseBranch : result?.kind === 'local_merge' ? result.targetBranch : undefined)
    || project?.defaultBranch;
  const headBranch = pinnedHeadBranch
    || (mode === 'push' ? asText(details.targetBranch)?.trim() || undefined : undefined)
    || (result?.kind === 'pr' ? result.headBranch : result?.kind === 'push' ? result.remoteBranch : undefined)
    || task?.branch || undefined;
  // A push delivers the task branch; merges and PRs use the project's default branch.
  const target = asText(details.targetBranch)?.trim() || recordedTarget ||
    (mode === 'push' ? headBranch : baseBranch);
  const remote = pinnedRemoteName
    || (result?.kind === 'push' || result?.kind === 'pr' ? result.remoteName : undefined)
    || (project ? (project.forge?.remoteName?.trim() || project.grants?.remoteName?.trim() || 'origin') : undefined);
  const forgeKind = pinnedForgeKind ?? (mode === 'pr' ? project?.forge?.kind : undefined);
  const owner = pinnedForgeOwner ?? project?.forge?.owner;
  const repo = pinnedForgeRepo ?? project?.forge?.repo;
  const forgeRepoSlug = owner && repo ? `${owner}/${repo}` : owner || repo || undefined;
  const remoteTarget = mode === 'pr' && !result && forgeRepoSlug ? forgeRepoSlug : remote;
  const destination = target && mode !== 'local_merge' && remoteTarget ? `${remoteTarget}/${target}` : target;
  const selfChange = decision.kind === 'self_change';
  const unchecked = decision.kind === 'unchecked_merge' || details.unchecked === true;
  const approveLabel = destination && modeDisplay ? `${modeDisplay.approve} ${destination}` : 'Approve delivery';
  const checkId = asText(details.checkId);
  // Current delivery decisions record a check ID only after the check passes.
  const status = details.checkStatus == null && checkId ? 'passed' : checkStatus(details.checkStatus);
  const checkCommand = asText(details.checkCommand);
  const artifactRef = asText(details.artifactRef);
  const diffSummary = asText(details.diffSummary);
  const recordedNote = asText(resolution.note);
  const notices = new Map<string, string[]>();
  for (const notice of Array.isArray(details.riskNotices) ? details.riskNotices : []) {
    if (typeof notice !== 'string' || !notice.trim()) continue;
    const category = riskCategories.find((name) => notice.startsWith(`${name}: `));
    const title = category ?? notice;
    const body = category ? notice.slice(category.length + 2) : '';
    notices.set(title, [...(notices.get(title) ?? []), body]);
  }
  const noticeTitles = [...riskCategories, ...[...notices.keys()].filter((title) => !riskCategories.includes(title))];

  return html`
    ${noticeTitles.filter((title) => notices.has(title)).map((title) => html`
      <div class="risk-notice" key=${title}>
        <h3 class="risk-notice-title">${title}</h3>
        ${notices.get(title)?.filter(Boolean).map((body, index) => html`<p key=${index}>${body}</p>`)}
      </div>
    `)}
    ${selfChange && html`
      <div class="risk-notice-quiet">
        ${details.requiresRestart === true ? html`<strong>Server restart required to apply this change.</strong>`
          : details.requiresRestart === undefined && html`<p>Code changes take effect after a server restart.</p>`}
        <p>Role and skill Markdown changes take effect on the next run.</p>
      </div>
    `}
    <div class="delivery-banner md-body">
      ${task && html`<strong>${task.title}</strong>`}
      ${project && html`<span>${project.name}</span>`}
      <span class="badge">${modeDisplay?.label ?? 'Delivery mode unavailable'}</span>
      <span>${mode === 'pr' ? 'PR target' : 'Destination'} ${destination ? html`<code>${destination}</code>` : 'Unknown'}</span>
    </div>
    <div class="row-wrap meta md-body" aria-label="Pinned delivery destination">
      ${(mode !== 'local_merge' || pinnedRemoteName) && remote && html`<span>Remote <code>${remote}</code></span>`}
      ${forgeKind && html`<span>Forge <code>${forgeKind}</code></span>`}
      ${forgeRepoSlug && html`<span>Repository <code>${forgeRepoSlug}</code></span>`}
      ${pinnedForgeApiBaseUrl && html`<span>Forge API <code>${pinnedForgeApiBaseUrl}</code></span>`}
      ${headBranch && html`<span>Head branch <code>${headBranch}</code></span>`}
      ${baseBranch && html`<span>Base branch <code>${baseBranch}</code></span>`}
    </div>
    <div class="row-wrap meta md-body">
      <span>Candidate <${CompareCommit} value=${asText(details.candidateCommit)} /></span>
      <span>Base <${CompareCommit} value=${asText(details.baseCommit)} /></span>
      ${diffSummary && html`<span>${diffSummary}</span>`}
    </div>
    ${unchecked ? html`
      <p class="warning-edge"><strong>Unchecked merge</strong> · No project check command is configured.</p>
    ` : html`
      <div class="check-summary md-body">
        <span class="check-badge" data-status=${status}>${status ? checkStatuses[status] : 'Check status unavailable'}</span>
        ${checkId && html`<span>Check ID <code>${checkId}</code></span>`}
        ${checkCommand && html`<code>${checkCommand}</code>`}
        ${artifactRef && html`<span>Check artifact <code>${artifactRef}</code></span>`}
      </div>
    `}
    ${open && html`
      <div class="form">
        <div class="field">
          <label for=${noteId}>Request changes note (optional)</label>
          <textarea class="textarea" id=${noteId} value=${note.value} disabled=${pending}
            onInput=${(event: TargetedEvent<HTMLTextAreaElement>) => { note.value = event.currentTarget.value; }}></textarea>
        </div>
        <div class="row-wrap">
          <button type="button" class="btn btn-primary truncate" disabled=${pending}
            onClick=${() => onResolve({ action: 'approve' })}><span class="truncate">${approveLabel}</span></button>
          <button type="button" class="btn" disabled=${pending}
            onClick=${() => onResolve({ action: 'complete_without_delivery' })}>Complete without delivery</button>
          <button type="button" class="btn" disabled=${pending}
            onClick=${() => onResolve({ action: 'request_changes', note: note.peek().trim() || undefined })}>Request changes</button>
        </div>
      </div>
    `}
    ${decision.status === 'resolved' && html`
      <p>${delivered ? 'Delivery approved' : resolution.action === 'request_changes' ? 'Changes requested'
        : resolution.action === 'complete_without_delivery' ? 'Completed without delivery' : 'Decision resolved'}</p>
      ${recordedNote && html`<div class="md-body"><${MarkdownContent} content=${recordedNote} /></div>`}
    `}
  `;
}

type DecisionFeedback =
  | { kind: 'conflict'; message: string }
  | { kind: 'grant'; message: string }
  | { kind: 'reauth'; message: string }
  | { kind: 'reauth_verified'; message: string }
  | { kind: 'stale'; freshDecisionRef?: string; newBaseCommit?: string };

function isRecoverableFeedback(feedback: DecisionFeedback | null): boolean {
  return !feedback || feedback.kind === 'grant' || feedback.kind === 'reauth' || feedback.kind === 'reauth_verified';
}

function DecisionDetail({ decision, heading }: { decision: DecisionRecord; heading: RefObject<HTMLHeadingElement> }) {
  const pending = useSignal(false);
  const reauthenticating = useSignal(false);
  const feedback = useSignal<DecisionFeedback | null>(null);
  const errorFeedback = feedback.value;
  const delivery = isDeliveryDecision(decision.kind);
  const open = decision.status === 'open';
  const details = asRecord(decision.details);
  const resolution = asRecord(decision.resolution);
  const content = decision.kind === 'question' ? Question
    : decision.kind === 'uncertain_write' ? UncertainWrite
      : decision.kind === 'budget_cap' ? BudgetCap : null;

  async function verifyPasskey() {
    if (reauthenticating.peek() || pending.peek() || !open) return;
    reauthenticating.value = true;
    try {
      const result = await reauthenticate();
      if (result) {
        feedback.value = {
          kind: 'reauth_verified',
          message: 'Passkey verified. Review the destination and click Approve to continue.',
        };
      }
    } finally {
      reauthenticating.value = false;
    }
  }

  async function submit(input: ResolveDecisionInput) {
    const previous = feedback.peek();
    if (pending.peek() || reauthenticating.peek() || !isRecoverableFeedback(previous) || !open) return;
    feedback.value = null;
    pending.value = true;
    try {
      await resolveDecision(decision.ref, input, (error) => {
        if (!(error instanceof ApiError)) return false;
        if (delivery && error.status === 409 && error.code === 'stale_decision') {
          const body = asRecord(error.body);
          feedback.value = { kind: 'stale', freshDecisionRef: asText(body.freshDecisionRef), newBaseCommit: asText(body.newBaseCommit) };
        } else if (error.status === 403 && error.code === 'reauth_required') {
          feedback.value = {
            kind: 'reauth',
            message: error.message || 'Recent passkey verification is required before approving this decision.',
          };
        } else if (delivery && error.status === 403 && error.code === 'grant_denied') {
          feedback.value = { kind: 'grant', message: error.message.replace(/^\[grant_denied\]\s*/, '') };
        } else if (error.status === 409) {
          feedback.value = { kind: 'conflict',
            message: decision.kind === 'question' ? 'Already answered or cancelled' : 'Already resolved or cancelled' };
        } else {
          return false;
        }
        return true;
      });
      const next = feedback.peek();
      if (next && next.kind !== 'grant' && next.kind !== 'reauth') await refreshInbox();
    } finally {
      pending.value = false;
    }
  }

  const busy = pending.value || reauthenticating.value;
  const allowActions = open && isRecoverableFeedback(errorFeedback);

  return html`
    <header class="detail-header">
      <h2 class="detail-title" ref=${heading} tabIndex=${-1}>${decisionTitle(decision)}</h2>
      <div class="detail-meta">
        <${DecisionStatusBadge} status=${decision.status} />
        <time dateTime=${decision.createdAt}>${timeLabel(decision.createdAt)}</time>
        <${ScopeLink} decision=${decision} />
      </div>
    </header>
    <div class="detail-body">
      ${errorFeedback?.kind === 'stale' && html`
        <div class="warning-edge stack">
          <p role="alert">This delivery decision is stale.
            ${errorFeedback.newBaseCommit && html` Current base <${CompareCommit} value=${errorFeedback.newBaseCommit} />.`}
            Review the latest candidate before approving delivery.
          </p>
          ${errorFeedback.freshDecisionRef && html`<div><button type="button" class="btn btn-sm"
            disabled=${busy} onClick=${() => navigateTo('inbox', errorFeedback.freshDecisionRef)}>
            View fresh decision
          </button></div>`}
        </div>
      `}
      ${errorFeedback?.kind === 'reauth' && html`
        <div class="warning-edge stack" role="alert">
          <p><strong>Passkey verification required.</strong> ${errorFeedback.message}</p>
          <div>
            <button type="button" class="btn btn-primary btn-sm" disabled=${busy} onClick=${verifyPasskey}>
              ${reauthenticating.value ? 'Verifying…' : 'Verify with passkey'}
            </button>
          </div>
        </div>
      `}
      ${errorFeedback?.kind === 'reauth_verified' && html`
        <p class="card meta" role="status">${errorFeedback.message}</p>
      `}
      ${errorFeedback?.kind === 'grant' && html`
        <div class="error-banner stack">
          <p role="alert">Delivery grant denied. ${errorFeedback.message}</p>
          <div><button type="button" class="btn btn-sm" onClick=${() => navigateTo('settings')}>Open project settings</button></div>
        </div>
      `}
      ${errorFeedback?.kind === 'conflict' && html`<p class="warning-edge" role="status">${errorFeedback.message}</p>`}
      ${delivery && html`<${DeliveryDecision} decision=${decision} details=${details} resolution=${resolution}
        open=${allowActions} pending=${busy} onResolve=${submit} />`}
      ${content && html`<${content} details=${details} resolution=${resolution} open=${allowActions}
        pending=${busy} onResolve=${submit} />`}
    </div>
  `;
}

type InboxItem =
  | { readonly type: 'decision'; readonly record: DecisionRecord }
  | { readonly type: 'notification'; readonly record: NotificationRecord };

export function InboxView() {
  const listPane = useRef<HTMLElement>(null);
  const decisionHeading = useRef<HTMLHeadingElement>(null);
  const notificationRef = useSignal<string | null>(null);
  const refreshing = useSignal(false);
  const markingRead = useSignal(false);
  const openOnly = listFilter.value.inbox === 'open';
  const focus = focusDecisionRef.value;
  const showingDetail = mobileShowingDetail.value;
  const decisionList = decisions.value;
  const taskTitles = new Map(tasks.value.map(({ taskRef, title }) => [taskRef, title]));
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

  useLayoutEffect(() => {
    if (showingDetail) decisionHeading.current?.focus();
  }, [showingDetail, selectedDecision?.ref]);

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
                const details = isDecision ? asRecord(item.record.details) : {};
                const rawQuestion = asText(details.question);
                const plainQuestion = rawQuestion
                  ? rawQuestion
                      .replace(/`+([^`\n]*)`+/g, '$1')
                      .replace(/\*\*(?=\S)([^\n]*?\S)\*\*/g, '$1')
                      .replace(/\s+/g, ' ')
                      .trim()
                  : null;
                const description = isDecision
                  ? isDeliveryDecision(item.record.kind)
                    ? taskTitles.get(item.record.subjectRef) ?? asText(details.diffSummary)
                    : plainQuestion ?? asText(details.commandType)
                  : item.record.body;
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
                      <span class="task-row-meta">
                        ${isDecision ? html`<${DecisionStatusBadge} status=${item.record.status} />` : html`<span>${item.record.status}</span>`}
                        ${description && html`<span class="task-update">${description}</span>`}
                      </span>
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
        ${selectedDecision ? html`<${DecisionDetail} key=${selectedDecision.ref} decision=${selectedDecision} heading=${decisionHeading} />`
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
