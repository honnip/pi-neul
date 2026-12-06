import { signal } from '@preact/signals';
import { html } from 'htm/preact';
import { useState } from 'preact/hooks';
import { authStatus, clearError, enrollPasskey, errorBanner, login } from '../state.ts';

/**
 * Current location pathname as a signal, so the root gate re-renders when the
 * enrollment route is left (enrollPasskey() rewrites the URL after success).
 */
export const currentPath = signal(typeof window === 'undefined' ? '/' : window.location.pathname);

export function syncCurrentPath(): void {
  if (typeof window !== 'undefined') currentPath.value = window.location.pathname;
}

if (typeof window !== 'undefined') window.addEventListener('popstate', syncCurrentPath);

function readToken(): string {
  if (typeof window === 'undefined') return '';
  return new URLSearchParams(window.location.search).get('token')?.trim() ?? '';
}

/** Turns WebAuthn / API failures into a short owner-facing explanation. */
function friendlyError(raw: string | null, action: 'enroll' | 'login'): string {
  const message = raw ?? (action === 'enroll' ? 'Passkey enrollment failed.' : 'Sign-in failed.');
  if (/not allowed|timed out|abort|cancel/i.test(message)) {
    return action === 'enroll'
      ? 'The passkey prompt was cancelled or timed out. Nothing was saved — try again when ready.'
      : 'The passkey prompt was cancelled or timed out. Try again when ready.';
  }
  if (/unavailable in this browser|on this origin/i.test(message)) {
    return 'Passkeys are unavailable here. Use a current browser over HTTPS or on localhost.';
  }
  if (/token/i.test(message) && action === 'enroll') {
    return `${message} Enrollment links expire and work only once — request a fresh link.`;
  }
  return message;
}

/** Copies the store-level error into the view and clears the global banner. */
function takeError(action: 'enroll' | 'login'): string {
  const message = friendlyError(errorBanner.peek(), action);
  clearError();
  return message;
}

function goTo(path: string): void {
  window.history.pushState(window.history.state, '', path);
  syncCurrentPath();
}

function EnrollCard() {
  const status = authStatus.value;
  const initialToken = readToken();
  const [token, setToken] = useState(initialToken);
  const [label, setLabel] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const secondary = Boolean(status?.enrolled);
  const trimmedToken = token.trim();

  async function submit(event: Event) {
    event.preventDefault();
    if (!trimmedToken || pending) return;
    setPending(true);
    setError(null);
    const result = await enrollPasskey(trimmedToken, label.trim() || undefined);
    setPending(false);
    if (result) {
      syncCurrentPath();
      return;
    }
    // reportError() may have flipped auth status instead of setting a banner.
    setError(takeError('enroll'));
  }

  return html`
    <form class="card auth-card" aria-labelledby="auth-heading" onSubmit=${submit} aria-busy=${pending ? 'true' : 'false'}>
      <h1 id="auth-heading">${secondary ? 'Add a passkey for this device' : 'Set up Neul'}</h1>
      <p>
        ${secondary
          ? 'This enrollment link adds another passkey to the existing owner account.'
          : 'Create the owner passkey for this Neul server. Only enrolled passkeys can open the app.'}
      </p>

      ${initialToken
        ? html`<p class="meta">Enrollment link detected. Confirm with your device to continue.</p>`
        : html`
          <div class="field">
            <label for="enroll-token">Enrollment token</label>
            <input id="enroll-token" class="input mono" type="text" autocomplete="one-time-code"
              spellcheck=${false} required value=${token}
              aria-describedby="enroll-token-hint"
              onInput=${(e: Event) => setToken((e.currentTarget as HTMLInputElement).value)} />
            <span id="enroll-token-hint" class="field-hint">
              ${secondary
                ? 'Create a link in Settings → Passkeys on a signed-in device and open it here.'
                : html`The server prints <code>ENROLLMENT_LINK …</code> on start. Run
                  <code>npm start -- --mint-enrollment-link</code> to mint a new one.`}
            </span>
          </div>`}

      <div class="field">
        <label for="enroll-label">Device label <span class="muted">(optional)</span></label>
        <input id="enroll-label" class="input" type="text" maxlength="80" autocomplete="off"
          placeholder="e.g. Work laptop" value=${label}
          onInput=${(e: Event) => setLabel((e.currentTarget as HTMLInputElement).value)} />
      </div>

      ${error && html`<div class="error-banner" role="alert">${error}</div>`}

      <div class="auth-actions">
        <button type="submit" class="btn btn-primary btn-block" disabled=${pending || !trimmedToken}>
          ${pending ? 'Waiting for passkey…' : 'Create passkey'}
        </button>
        ${secondary && html`
          <button type="button" class="btn btn-ghost btn-block" onClick=${() => goTo('/')}>
            Already enrolled on this device? Sign in instead
          </button>`}
      </div>
    </form>
  `;
}

function LoginCard() {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function signIn() {
    if (pending) return;
    setPending(true);
    setError(null);
    const result = await login();
    setPending(false);
    if (!result) setError(takeError('login'));
  }

  return html`
    <section class="card auth-card" aria-labelledby="auth-heading" aria-busy=${pending ? 'true' : 'false'}>
      <h1 id="auth-heading">Sign in to Neul</h1>
      <p>Use the passkey enrolled for this server.</p>

      ${error && html`<div class="error-banner" role="alert">${error}</div>`}

      <div class="auth-actions">
        <button type="button" class="btn btn-primary btn-block" disabled=${pending} onClick=${signIn}>
          ${pending ? 'Waiting for passkey…' : 'Sign in with Passkey'}
        </button>
        <button type="button" class="btn btn-ghost btn-block" onClick=${() => window.location.reload()}>
          Reload
        </button>
      </div>

      <p class="meta">
        New device without a passkey? Open an enrollment link created in Settings → Passkeys on a signed-in
        device, or <button type="button" class="btn-link" onClick=${() => goTo('/enroll')}>enter a token</button>.
      </p>
    </section>
  `;
}

export function AuthView() {
  const status = authStatus.value;
  const enrolling = currentPath.value === '/enroll' || !status?.enrolled;
  return html`
    <main class="auth-center">
      ${enrolling ? html`<${EnrollCard} />` : html`<${LoginCard} />`}
    </main>
  `;
}
