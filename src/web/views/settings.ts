import { useSignal } from '@preact/signals';
import { html } from 'htm/preact';
import type { TargetedEvent, TargetedSubmitEvent } from 'preact';
import { useId, useRef } from 'preact/hooks';
import type {
  DeliveryMode,
  ModelRef,
  PrivacyTier,
  ProjectRecord,
  ProjectSourceType,
  ProviderSettingsView,
  SettingsView as SettingsRecord,
} from '../api.ts';
import {
  authStatus,
  configureProvider,
  createEnrollmentLink,
  deleteProviderKey,
  deleteSecret,
  errorBanner,
  logout,
  noticeBanner,
  passkeys,
  projects,
  reauthenticate,
  refreshPasskeys,
  refreshProjects,
  refreshSecrets,
  refreshSettings,
  registerProject,
  revokePasskey,
  secrets,
  setSecret,
  settings,
  syncProject,
  updateDefaults,
} from '../state.ts';

type RunAction = <T>(action: () => Promise<T | undefined>, notice?: string) => Promise<T | undefined>;
type FormSubmit = TargetedSubmitEvent<HTMLFormElement>;
type SelectChange = TargetedEvent<HTMLSelectElement>;

interface ActionProps {
  readonly busy: boolean;
  readonly run: RunAction;
}

function ConfirmAction({ label, title, description, disabled, onConfirm }: {
  readonly label: string;
  readonly title: string;
  readonly description?: string;
  readonly disabled: boolean;
  readonly onConfirm: () => Promise<unknown>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const descriptionId = useId();

  function onClose(event: TargetedEvent<HTMLDialogElement>) {
    const element = event.currentTarget;
    const confirmed = element.returnValue === 'confirm';
    element.returnValue = '';
    if (confirmed) void onConfirm();
  }

  return html`
    <button type="button" class="btn btn-sm btn-danger" disabled=${disabled}
      onClick=${() => dialog.current?.showModal()}>${label}</button>
    <dialog ref=${dialog} aria-labelledby=${titleId} aria-describedby=${description ? descriptionId : undefined}
      onClose=${onClose}>
      <h3 class="dialog-title" id=${titleId}>${title}</h3>
      ${description && html`<p class="dialog-body" id=${descriptionId}>${description}</p>`}
      <form method="dialog" class="dialog-actions">
        <button type="submit" class="btn" value="cancel" autofocus>Cancel</button>
        <button type="submit" class="btn btn-danger" value="confirm">${label}</button>
      </form>
    </dialog>
  `;
}

const tiers = ['public', 'private'] as const;
const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

function timestamp(value: string | null | undefined) {
  if (!value || value === '1970-01-01T00:00:00.000Z') return 'Never';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return html`<time dateTime=${value}>${dateFormat.format(date)}</time>`;
}

function fieldText(fields: FormData, name: string) {
  return String(fields.get(name) ?? '');
}

function modelKey({ provider, modelId }: ModelRef) {
  return JSON.stringify([provider, modelId]);
}

function ModelDefaults({ current, busy, run }: ActionProps & { current: SettingsRecord }) {
  const tierDraft = useSignal<PrivacyTier | undefined>(undefined);
  const modelDraft = useSignal<string | undefined>(undefined);
  const tier = tierDraft.value ?? current.defaultPrivacyTier;
  const models = current.eligibleModels[tier];
  const savedKey = current.defaultModel ? modelKey(current.defaultModel) : '';
  const requestedKey = modelDraft.value ?? savedKey;
  const model = models.find((candidate) => modelKey(candidate) === requestedKey);
  const selectedKey = model ? requestedKey : '';
  const savedModelUnavailable = current.defaultModel && !current.eligibleModels[current.defaultPrivacyTier]
    .some((candidate) => modelKey(candidate) === savedKey);

  function changeTier(event: SelectChange) {
    const nextTier = event.currentTarget.value as PrivacyTier;
    tierDraft.value = nextTier;
    if (!current.eligibleModels[nextTier].some((candidate) => modelKey(candidate) === requestedKey)) modelDraft.value = '';
  }

  async function submit(event: FormSubmit) {
    event.preventDefault();
    const result = await run(() => updateDefaults({
      defaultPrivacyTier: tier,
      defaultModel: model ? { provider: model.provider, modelId: model.modelId } : null,
    }), 'Model defaults saved.');
    if (result) {
      tierDraft.value = undefined;
      modelDraft.value = undefined;
    }
  }

  return html`
    <form class="card form" onSubmit=${submit}>
      <label class="field">
        <span class="field-label">Default privacy tier</span>
        <select class="select" value=${tier} disabled=${busy} onChange=${changeTier}>
          ${tiers.map((value) => html`<option key=${value} value=${value}>${value}</option>`)}
        </select>
      </label>
      <label class="field">
        <span class="field-label">Default model</span>
        <select class="select" value=${selectedKey} disabled=${busy}
          onChange=${(event: SelectChange) => { modelDraft.value = event.currentTarget.value; }}>
          <option value="">Automatic</option>
          ${models.map((candidate) => html`<option key=${modelKey(candidate)} value=${modelKey(candidate)}>
            ${candidate.name} (${candidate.provider})
          </option>`)}
        </select>
      </label>
      ${tiers.filter((value) => current.eligibleModels[value].length === 0).map((value) => html`
        <p class="warning-edge" key=${value}>No classified eligible models for the ${value} tier. Configure and enable a provider for this tier below.</p>
      `)}
      ${savedModelUnavailable && html`<p class="warning-edge">
        The saved default model is unavailable for the ${current.defaultPrivacyTier} tier. Save an eligible model or Automatic.
      </p>`}
      <div><button type="submit" class="btn btn-primary" disabled=${busy}>Save defaults</button></div>
    </form>
  `;
}

function GitIdentityForm({ current, busy, run }: ActionProps & { current: SettingsRecord }) {
  const nameDraft = useSignal<string | undefined>(undefined);
  const emailDraft = useSignal<string | undefined>(undefined);
  const nameValue = nameDraft.value ?? current.gitIdentity.name;
  const emailValue = emailDraft.value ?? current.gitIdentity.email;

  async function submit(event: FormSubmit) {
    event.preventDefault();
    const name = nameValue.trim();
    const email = emailValue.trim();
    if (!name || !email) {
      noticeBanner.value = null;
      errorBanner.value = !name ? 'Enter a Git author name.' : 'Enter a Git author email.';
      return;
    }
    const result = await run(
      () => updateDefaults({ gitIdentity: { name, email } }),
      'Git identity saved.',
    );
    if (result) {
      nameDraft.value = undefined;
      emailDraft.value = undefined;
    }
  }

  return html`
    <p class="meta">Author and committer for project snapshots, candidate commits and merge commits Neul creates. Default <code>${'Neul <neul@localhost>'}</code>.</p>
    <form class="card form" onSubmit=${submit}>
      <label class="field"><span class="field-label">Author name</span>
        <input class="input" name="gitName" type="text" required autocomplete="name" value=${nameValue} disabled=${busy}
          onInput=${(event: TargetedEvent<HTMLInputElement>) => { nameDraft.value = event.currentTarget.value; }} />
      </label>
      <label class="field"><span class="field-label">Author email</span>
        <input class="input" name="gitEmail" type="email" required autocomplete="email" value=${emailValue} disabled=${busy}
          onInput=${(event: TargetedEvent<HTMLInputElement>) => { emailDraft.value = event.currentTarget.value; }} />
      </label>
      <div><button type="submit" class="btn btn-primary" disabled=${busy}>Save Git identity</button></div>
    </form>
  `;
}

function ProviderCard({ provider, busy, run }: ActionProps & { provider: ProviderSettingsView }) {
  const tierDraft = useSignal<PrivacyTier | null | undefined>(undefined);
  const enabledDraft = useSignal<boolean | undefined>(undefined);
  const isFaux = provider.id === 'faux';
  const tier = tierDraft.value === undefined ? provider.privacyTier : tierDraft.value;
  const enabled = enabledDraft.value ?? provider.enabled;
  const modelCount = provider.eligibleFor.length > 0 ? provider.models.length : 0;

  async function submit(event: FormSubmit) {
    event.preventDefault();
    const form = event.currentTarget;
    const apiKey = fieldText(new FormData(form), 'apiKey').trim();
    const result = await run(() => configureProvider(provider.id, {
      ...(tierDraft.peek() !== undefined ? { privacyTier: tier } : {}),
      ...(enabledDraft.peek() !== undefined ? { enabled } : {}),
      ...(apiKey ? { apiKey } : {}),
    }), `${provider.name} settings saved.`);
    if (result) {
      const keyInput = form.elements.namedItem('apiKey');
      if (keyInput instanceof HTMLInputElement) keyInput.value = '';
      tierDraft.value = undefined;
      enabledDraft.value = undefined;
    }
  }

  return html`
    <form class="card form" aria-label=${provider.name} onSubmit=${submit}>
      <div class="row-wrap">
        <h3>${provider.name}</h3>
        ${provider.name !== provider.id && html`<code class="muted">${provider.id}</code>`}
        <span class="badge">${isFaux ? (provider.hasApiKey ? 'Scripted model available' : 'Scripted model unavailable')
          : (provider.hasApiKey ? 'API key configured' : 'No API key configured')}</span>
      </div>
      ${provider.secretName && html`<p class="meta md-body">Secret <code>${provider.secretName}</code></p>`}
      ${!isFaux && html`
        <label class="field">
          <span class="field-label">${provider.hasApiKey ? 'Replace API key' : 'API key'}</span>
          <input class="input" name="apiKey" type="password" autocomplete="new-password" disabled=${busy} />
        </label>
      `}
      <label class="field">
        <span class="field-label">Privacy tier</span>
        <select class="select" value=${tier ?? ''} disabled=${busy}
          onChange=${(event: SelectChange) => { tierDraft.value = (event.currentTarget.value || null) as PrivacyTier | null; }}>
          <option value="">unclassified</option>
          ${tiers.map((value) => html`<option key=${value} value=${value}>${value}</option>`)}
        </select>
      </label>
      <label class="check-row">
        <input type="checkbox" checked=${enabled} disabled=${busy}
          onChange=${(event: TargetedEvent<HTMLInputElement>) => { enabledDraft.value = event.currentTarget.checked; }} />
        Enabled
      </label>
      <p class="meta">${modelCount > 0
        ? `${modelCount} eligible ${modelCount === 1 ? 'model' : 'models'} for ${provider.eligibleFor.join(' and ')}`
        : 'No eligible models'}</p>
      <div class="row-wrap">
        <button type="submit" class="btn btn-primary" disabled=${busy}>Save provider</button>
        ${!isFaux && html`
          <button type="button" class="btn btn-danger" disabled=${busy || (!provider.hasApiKey && !provider.secretName)}
            onClick=${() => run(() => deleteProviderKey(provider.id), `${provider.name} key removed.`)}>Remove key</button>
        `}
      </div>
    </form>
  `;
}

function RegisterProject({ busy, run }: ActionProps) {
  const sourceType = useSignal<ProjectSourceType>('empty');

  async function submit(event: FormSubmit) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    const source = sourceType.peek();
    const name = fieldText(fields, 'name').trim();
    const sourceUri = fieldText(fields, 'sourceUri').trim();
    if (!name || (source !== 'empty' && !sourceUri)) {
      errorBanner.value = !name ? 'Enter a project name.' : 'Enter a source URL or path.';
      return;
    }
    const result = await run(() => registerProject({
      name,
      slug: fieldText(fields, 'slug').trim() || undefined,
      sourceType: source,
      sourceUri: source === 'empty' ? undefined : sourceUri,
      credentialSecretName: fieldText(fields, 'credentialSecretName').trim() || undefined,
      privacyTier: fieldText(fields, 'privacyTier') as PrivacyTier,
      deliveryMode: fieldText(fields, 'deliveryMode') as DeliveryMode,
      defaultBranch: fieldText(fields, 'defaultBranch').trim() || undefined,
    }), 'Project registered.');
    if (result) {
      form.reset();
      sourceType.value = 'empty';
    }
  }

  return html`
    <form class="card form" onSubmit=${submit}>
      <h3>Register project</h3>
      <label class="field"><span class="field-label">Name</span>
        <input class="input" name="name" required disabled=${busy} />
      </label>
      <label class="field"><span class="field-label">Slug (optional)</span>
        <input class="input" name="slug" disabled=${busy} />
      </label>
      <label class="field">
        <span class="field-label">Source</span>
        <select class="select" name="sourceType" value=${sourceType.value} disabled=${busy}
          onChange=${(event: SelectChange) => { sourceType.value = event.currentTarget.value as ProjectSourceType; }}>
          <option value="empty">Empty repository</option>
          <option value="git_url">Git URL</option>
          <option value="server_path">Server path</option>
        </select>
      </label>
      ${sourceType.value !== 'empty' && html`
        <label class="field" key=${sourceType.value}>
          <span class="field-label">${sourceType.value === 'git_url' ? 'Git URL' : 'Server directory path'}</span>
          <input class="input" name="sourceUri" required disabled=${busy} />
        </label>
      `}
      ${sourceType.value === 'git_url' && html`
        <label class="field"><span class="field-label">Credential secret name (optional)</span>
          <input class="input" name="credentialSecretName" disabled=${busy} />
        </label>
      `}
      ${sourceType.value === 'server_path' && html`<p class="field-hint">
        Choose a directory outside Neul’s managed XDG directories. Use Sync to fetch changes from a Git source or refresh the snapshot of a plain directory.
      </p>`}
      <label class="field">
        <span class="field-label">Privacy tier</span>
        <select class="select" name="privacyTier" disabled=${busy}>
          ${tiers.map((value) => html`<option key=${value} value=${value}>${value}</option>`)}
        </select>
      </label>
      <label class="field">
        <span class="field-label">Delivery mode</span>
        <select class="select" name="deliveryMode" disabled=${busy}>
          <option value="local_merge">Local merge</option>
          <option value="pr">Pull request</option>
        </select>
      </label>
      <label class="field"><span class="field-label">Default branch (optional)</span>
        <input class="input" name="defaultBranch" disabled=${busy} />
      </label>
      <div><button type="submit" class="btn btn-primary" disabled=${busy}>Register project</button></div>
    </form>
  `;
}

function ProjectCard({ project, busy, run }: ActionProps & { project: ProjectRecord }) {
  const { readiness } = project;
  const warnings = [...readiness.warnings];
  if (readiness.hasSubmodules && !warnings.some((warning) => /submodule/i.test(warning))) warnings.push('Git submodules detected.');
  if (readiness.hasLfsPointers && !warnings.some((warning) => /\blfs\b/i.test(warning))) warnings.push('Git LFS pointer files detected.');

  async function sync() {
    await run(async () => {
      const result = await syncProject(project.projectRef);
      if (!result && authStatus.peek()?.authenticated) await refreshProjects();
      return result?.project.status === 'ready' ? result : undefined;
    }, `${project.name} synced.`);
  }

  return html`
    <article class="card stack md-body">
      <div class="row-wrap">
        <h3>${project.name}</h3>
        <code>${project.slug}</code>
        <span class=${project.status === 'ready' ? 'badge badge-ok' : 'badge badge-error'}>
          ${project.status === 'ready' ? 'Ready' : 'Error'}
        </span>
        <span class="spacer"></span>
        <button type="button" class="btn btn-sm" disabled=${busy} onClick=${sync}>Sync</button>
      </div>
      <p class="meta row-wrap">
        <span>Object format <code>${readiness.objectFormat}</code></span>
        <span>Default branch <code>${readiness.defaultBranch}</code></span>
        <span>HEAD ${readiness.headCommit ? html`<code>${readiness.headCommit}</code>` : 'No commits yet'}</span>
      </p>
      <p class="meta">${project.privacyTier} · ${project.deliveryMode === 'pr' ? 'Pull request' : 'Local merge'}</p>
      ${project.lastError && html`<p class="error-banner">${project.lastError}</p>`}
      ${warnings.map((warning) => html`<p class="warning-edge" key=${warning}>${warning}</p>`)}
    </article>
  `;
}

function Devices({ busy, run }: ActionProps) {
  const link = useSignal<{ url: string; expiresAt: string } | null>(null);
  const records = passkeys.value;
  const session = authStatus.value?.session;
  const authDisabled = Boolean(authStatus.value?.authDisabled);
  const onlyPasskey = records.length === 1;
  const enrollment = link.value;

  async function createLink(event: FormSubmit) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const label = fieldText(fields, 'label').trim() || undefined;
    const result = await run(() => createEnrollmentLink({ label }));
    if (result) link.value = { url: result.url, expiresAt: result.expiresAt };
  }

  async function copyLink(url: string) {
    try {
      await navigator.clipboard.writeText(url);
      errorBanner.value = null;
      noticeBanner.value = 'Enrollment link copied.';
    } catch {
      noticeBanner.value = null;
      errorBanner.value = 'Clipboard unavailable. Select and copy the enrollment link manually.';
    }
  }

  return html`
    ${authDisabled && html`
      <p class="warning-edge" role="status">
        Passkey authentication is disabled (<code>--insecure-no-auth</code>, local loopback only).
        Sign-in, sign-out, re-authentication, and device enrollment are inactive.
      </p>`}
    ${!authDisabled && html`
    <div class="card stack">
      <div class="row-wrap">
        <button type="button" class="btn" disabled=${busy} onClick=${() => run(async () => {
          const result = await reauthenticate();
          if (result) await refreshPasskeys();
          return result;
        }, 'Passkey re-authenticated.')}>Re-authenticate now</button>
        <button type="button" class="btn" disabled=${busy} onClick=${() => run(logout)}>Sign out</button>
      </div>
      ${session && html`<p class="meta">Current session last re-authenticated ${timestamp(session.reauthenticatedAt)}</p>`}
      <p class="field-hint">Creating a device link or revoking a passkey requires recent passkey re-authentication.</p>
    </div>`}
    ${records.map((passkey) => html`
      <article class="card stack md-body" key=${passkey.id}>
        <div class="row-wrap">
          <h3>${passkey.label}</h3>
          ${passkey.current && html`<span class="badge">Current device</span>`}
          <span class="spacer"></span>
          <${ConfirmAction} label="Revoke" title=${`Revoke ${passkey.label}?`} disabled=${busy || onlyPasskey || authDisabled}
            description=${passkey.current ? 'Revoking this passkey will sign out this session.' : undefined}
            onConfirm=${() => run(() => revokePasskey(passkey.id), passkey.current ? undefined : 'Passkey revoked.')} />
        </div>
        <p class="meta row-wrap">
          <span>Enrolled ${timestamp(passkey.createdAt)}</span>
          <span>Last used ${timestamp(passkey.lastUsedAt)}</span>
          <span>${passkey.activeSessionCount} active ${passkey.activeSessionCount === 1 ? 'session' : 'sessions'}</span>
        </p>
      </article>
    `)}
    ${records.length === 0 && html`<p class="muted">No passkeys listed.</p>`}
    ${onlyPasskey && !authDisabled && html`<p class="warning-edge">Add another passkey before revoking your only enrolled passkey.</p>`}
    ${!authDisabled && html`
    <form class="card form" onSubmit=${createLink}>
      <h3>Add another device</h3>
      <label class="field"><span class="field-label">Device label (optional)</span>
        <input class="input" name="label" disabled=${busy} />
      </label>
      <div><button type="submit" class="btn btn-primary" disabled=${busy}>Create enrollment link</button></div>
      ${enrollment && html`
        <div class="stack" role="status">
          <p class="meta">Single-use link. Expires ${timestamp(enrollment.expiresAt)}.</p>
          <div class="cmd-box">
            <code>${enrollment.url}</code>
            <button type="button" class="btn btn-sm" onClick=${() => copyLink(enrollment.url)}>Copy link</button>
          </div>
        </div>
      `}
    </form>`}
  `;
}

function Secrets({ busy, run }: ActionProps) {
  const records = secrets.value;

  async function submit(event: FormSubmit) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    const name = fieldText(fields, 'name').trim();
    const result = await run(() => setSecret(name, {
      value: fieldText(fields, 'value'),
      scope: fieldText(fields, 'scope').trim() || undefined,
      description: fieldText(fields, 'description').trim() || undefined,
    }), 'Secret saved.');
    if (result) form.reset();
  }

  return html`
    ${records.map((secret) => html`
      <article class="card stack md-body" key=${secret.name}>
        <div class="row-wrap">
          <h3><code>${secret.name}</code></h3>
          <span class="meta">Scope <code>${secret.scope}</code></span>
          <span class="spacer"></span>
          <${ConfirmAction} label="Delete" title=${`Delete secret ${secret.name}?`} disabled=${busy}
            onConfirm=${() => run(() => deleteSecret(secret.name), 'Secret deleted.')} />
        </div>
        ${secret.description && html`<p class="meta">${secret.description}</p>`}
      </article>
    `)}
    ${records.length === 0 && html`<p class="muted">No secrets stored.</p>`}
    <form class="card form" onSubmit=${submit}>
      <h3>Store or update a secret</h3>
      <label class="field"><span class="field-label">Name</span>
        <input class="input" name="name" required maxlength="64" disabled=${busy}
          pattern=${'[a-z0-9][a-z0-9.\\-_]{0,63}'} aria-describedby="secret-name-hint" />
        <span class="field-hint" id="secret-name-hint">Use lowercase letters, numbers, periods, dashes or underscores. Start with a letter or number.</span>
      </label>
      <label class="field"><span class="field-label">Value</span>
        <input class="input" name="value" type="password" autocomplete="new-password" required disabled=${busy} />
      </label>
      <label class="field"><span class="field-label">Scope (optional)</span>
        <input class="input" name="scope" disabled=${busy} />
      </label>
      <label class="field"><span class="field-label">Description (optional)</span>
        <input class="input" name="description" disabled=${busy} />
      </label>
      <div><button type="submit" class="btn btn-primary" disabled=${busy}>Save secret</button></div>
    </form>
  `;
}

export function SettingsView() {
  const busy = useSignal(false);
  const current = settings.value;
  const registered = projects.value;

  const run: RunAction = async (action, notice) => {
    if (busy.peek()) return undefined;
    busy.value = true;
    errorBanner.value = null;
    noticeBanner.value = null;
    try {
      const result = await action();
      if (result !== undefined && notice && !errorBanner.peek()) noticeBanner.value = notice;
      return result;
    } finally {
      busy.value = false;
    }
  };

  return html`
    <div class="detail-pane">
      <header class="pane-header">
        <div class="pane-title-row">
          <h1 class="pane-title">Settings</h1>
          <button type="button" class="btn btn-sm" disabled=${busy.value} onClick=${() => run(() => Promise.all([
            refreshSettings(), refreshProjects(), refreshPasskeys(), refreshSecrets(),
          ]))}>Refresh</button>
        </div>
      </header>
      <div class="pane-body">
        <section class="section" aria-labelledby="model-defaults-title">
          <h2 class="section-title" id="model-defaults-title">Model Defaults & Eligibility</h2>
          ${current ? html`<${ModelDefaults} current=${current} busy=${busy.value} run=${run} />`
            : html`<p class="muted">Model settings are unavailable.</p>`}
        </section>
        <section class="section" aria-labelledby="git-identity-title">
          <h2 class="section-title" id="git-identity-title">Git Identity</h2>
          ${current ? html`<${GitIdentityForm} current=${current} busy=${busy.value} run=${run} />`
            : html`<p class="muted">Git identity settings are unavailable.</p>`}
        </section>
        <section class="section" aria-labelledby="model-providers-title">
          <h2 class="section-title" id="model-providers-title">Model Providers</h2>
          <p class="meta"><code>@earendil-works/pi-ai</code> and <code>faux</code></p>
          ${current?.providers.map((provider) => html`<${ProviderCard} key=${provider.id}
            provider=${provider} busy=${busy.value} run=${run} />`)}
          ${current?.providers.length === 0 && html`<p class="muted">No model providers available.</p>`}
        </section>
        <section class="section" aria-labelledby="projects-title">
          <h2 class="section-title" id="projects-title">Projects</h2>
          ${registered.map((project) => html`<${ProjectCard} key=${project.projectRef}
            project=${project} busy=${busy.value} run=${run} />`)}
          ${registered.length === 0 && html`<p class="muted">No projects registered.</p>`}
          <${RegisterProject} busy=${busy.value} run=${run} />
        </section>
        <section class="section" aria-labelledby="devices-title">
          <h2 class="section-title" id="devices-title">Passkeys & Devices</h2>
          <${Devices} busy=${busy.value} run=${run} />
        </section>
        <section class="section" aria-labelledby="secrets-title">
          <h2 class="section-title" id="secrets-title">Secrets <code>secrets/</code></h2>
          <${Secrets} busy=${busy.value} run=${run} />
        </section>
      </div>
    </div>
  `;
}
