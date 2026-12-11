import { html } from 'htm/preact';
import { render } from 'preact';
import { useEffect } from 'preact/hooks';
import { api } from './api.ts';
import { sseStatus } from './sse.ts';
import {
  activeView,
  authStatus,
  clearError,
  errorBanner,
  initialize,
  navigateTo,
  noticeBanner,
  pendingBadgeCount,
  setNotice,
  startLiveUpdates,
  stopLiveUpdates,
} from './state.ts';
import type { AppView } from './state.ts';
import { AuthView, currentPath, syncCurrentPath } from './views/auth.ts';
import { BoardView } from './views/board.ts';
import { ChatsView } from './views/chats.ts';
import { InboxView } from './views/inbox.ts';
import { SettingsView } from './views/settings.ts';

interface NavItem {
  readonly view: AppView;
  readonly label: string;
  /** SVG path data for a 24×24, stroke-only icon. */
  readonly icon: string;
}

const NAV_ITEMS: readonly NavItem[] = [
  { view: 'chats', label: 'Chats', icon: 'M4 5h16v11H9l-5 4z' },
  { view: 'board', label: 'Board', icon: 'M4 4h16v16H4zM4 9h16M4 14h16' },
  { view: 'inbox', label: 'Inbox', icon: 'M4 13l2-8h12l2 8v6H4zM4 13h5l1 2h4l1-2h5' },
  { view: 'settings', label: 'Settings', icon: 'M12 8a4 4 0 1 0 0 8a4 4 0 1 0 0-8M12 2v3M12 19v3M2 12h3M19 12h3M5 5l2 2M17 17l2 2M5 19l2-2M17 7l2-2' },
];

const VIEW_TITLES: Readonly<Record<AppView, string>> = {
  chats: 'Chats',
  board: 'Board',
  inbox: 'Inbox',
  settings: 'Settings',
};

const SSE_LABELS = {
  connecting: { label: 'Connecting…', dot: 'is-waiting' },
  connected: { label: 'Live', dot: 'is-connected' },
  reconnecting: { label: 'Reconnecting…', dot: 'is-waiting' },
  disconnected: { label: 'Offline', dot: 'is-error' },
} as const;

function NavIcon({ path }: { readonly path: string }) {
  return html`
    <svg class="nav-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"
      stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">
      <path d=${path} />
    </svg>
  `;
}

/** Brand mark: same geometry as icon.svg, scaled down for the rail. */
function NavMark() {
  return html`
    <svg class="nav-mark" viewBox="0 0 192 192" aria-hidden="true" focusable="false">
      <rect width="192" height="192" rx="56" fill="#1A202A" />
      <path fill="#FFFFFF" d="M48 140V52h17l53 56V52h18v88h-17L66 84v56z" />
      <path fill="#EAECF0" d="M148 122h18v18h-18z" />
    </svg>
  `;
}

function NavRail() {
  const current = activeView.value;
  const pending = pendingBadgeCount.value;
  const status = sseStatus.value;
  const sse = SSE_LABELS[status];
  return html`
    <nav class="nav-rail" aria-label="Main">
      <div class="nav-brand"><${NavMark} /><span>Neul</span></div>
      ${NAV_ITEMS.map(({ view, label, icon }) => html`
        <a key=${view} href=${'/' + view} class=${current === view ? 'nav-btn is-active' : 'nav-btn'}
          aria-current=${current === view ? 'page' : undefined}
          onClick=${(event: MouseEvent) => {
            if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
            event.preventDefault();
            navigateTo(view);
          }}>
          <${NavIcon} path=${icon} />
          <span class="nav-label">${label}</span>
          ${view === 'inbox' && pending > 0 && html`
            <span class="nav-badge" aria-label=${`${pending} pending ${pending === 1 ? 'decision' : 'decisions'}`}>
              ${pending > 99 ? '99+' : pending}
            </span>`}
        </a>`)}
      <div class="nav-footer" data-sse=${status}>
        <span class="status-dot ${sse.dot}" role="status" title="Live updates">
          <span class="sr-only">Live updates: </span>${sse.label}
        </span>
        ${status === 'disconnected' && html`
          <button type="button" class="btn-link" onClick=${() => startLiveUpdates()}>Reconnect</button>`}
      </div>
    </nav>
  `;
}

function Banners() {
  const error = errorBanner.value;
  const notice = noticeBanner.value;
  if (!error && !notice) return null;
  return html`
    ${error && html`
      <div class="error-banner row" role="alert">
        <span class="spacer">${error}</span>
        <button type="button" class="btn btn-ghost btn-sm" onClick=${clearError} aria-label="Dismiss error">Dismiss</button>
      </div>`}
    ${notice && html`
      <div class="card row meta" role="status">
        <span class="spacer">${notice}</span>
        <button type="button" class="btn btn-ghost btn-sm" onClick=${() => setNotice(null)} aria-label="Dismiss notice">Dismiss</button>
      </div>`}
  `;
}

function CurrentView({ view }: { readonly view: AppView }) {
  switch (view) {
    case 'chats': return html`<${ChatsView} />`;
    case 'board': return html`<${BoardView} />`;
    case 'inbox': return html`<${InboxView} />`;
    case 'settings': return html`<${SettingsView} />`;
  }
}

function AppShell() {
  const view = activeView.value;

  // state.ts usually starts the stream after sign-in; make sure it is running
  // whenever the shell is mounted, and stop it when the shell goes away.
  useEffect(() => {
    if (sseStatus.peek() === 'disconnected') startLiveUpdates();
    return () => stopLiveUpdates();
  }, []);

  useEffect(() => {
    document.title = `${VIEW_TITLES[view]} · Neul`;
  }, [view]);

  return html`
    <div class="app-shell">
      <${NavRail} />
      <main class="app-main" id="main">
        ${authStatus.value?.authDisabled && html`
          <div class="warning-edge" role="status">
            Local test mode: passkey authentication is disabled (<code>--insecure-no-auth</code>).
          </div>`}
        <${Banners} />
        <${CurrentView} view=${view} />
      </main>
    </div>
  `;
}

function App() {
  const status = authStatus.value;
  if (status === null) {
    return html`
      <main class="boot-shell" aria-busy="true">
        ${errorBanner.value
          ? html`
            <div class="card auth-card" role="alert">
              <h1>Neul is unreachable</h1>
              <p>${errorBanner.value}</p>
              <button type="button" class="btn btn-primary" onClick=${() => window.location.reload()}>Retry</button>
            </div>`
          : html`<p class="muted">Loading Neul…</p>`}
      </main>
    `;
  }
  if (!status.authDisabled && (currentPath.value === '/enroll' || !status.enrolled || !status.authenticated)) {
    return html`<${AuthView} />`;
  }
  return html`<${AppShell} />`;
}

if ('serviceWorker' in navigator) void navigator.serviceWorker.register('/sw.js').catch(() => {});

/**
 * Uncaught client errors go to the server, where the errors plugin redacts and groups them. A few per minute at most,
 * and a failed report is dropped (reporting must never cause errors of its own).
 */
let reportedThisMinute = 0;
setInterval(() => { reportedThisMinute = 0; }, 60_000);
function reportClientError(error: unknown, fallback: string) {
  if (reportedThisMinute >= 5) return;
  reportedThisMinute += 1;
  const message = error instanceof Error ? error.message : String(error ?? fallback);
  void api.reportError({ message: message || fallback, ...(error instanceof Error && error.stack ? { stack: error.stack } : {}) })
    .catch(() => {});
}
window.addEventListener('error', (event) => reportClientError(event.error ?? event.message, 'Uncaught error'));
window.addEventListener('unhandledrejection', (event) => reportClientError(event.reason, 'Unhandled rejection'));

const container = document.getElementById('app');
if (container) {
  container.replaceChildren();
  render(html`<${App} />`, container);
  void initialize().then(syncCurrentPath);
}
