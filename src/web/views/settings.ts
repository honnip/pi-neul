import { useSignal } from '@preact/signals';
import { html } from 'htm/preact';
import type { ComponentChildren, TargetedEvent, TargetedSubmitEvent } from 'preact';
import { useEffect, useId, useRef } from 'preact/hooks';
import { api } from '../api.ts';
import type {
  CriticThresholds,
  DeliveryMode,
  ModelRef,
  PrivacyTier,
  ProjectForgeConfig,
  ProjectGrants,
  ProjectRecord,
  ProjectSourceType,
  ProviderSettingsView,
  ReasoningEffort,
  RoleDefaultsPatch,
  RoleSettingsRecord,
  SettingsView as SettingsRecord,
  UpdateProjectInput,
  WorkerRole,
} from '../api.ts';
import {
  authStatus,
  budgetStatus,
  refreshSystem,
  runSystemAction,
  systemStatus,
  navigateTo,
  ownerRules,
  refreshRules,
  updateRule,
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
  refreshBudgets,
  refreshPasskeys,
  refreshProjects,
  refreshRoleDefaults,
  refreshSecrets,
  refreshSettings,
  refreshSkills,
  registerProject,
  revokePasskey,
  roleDefaults,
  secrets,
  setSecret,
  settings,
  skills,
  syncProject,
  updateBudgets,
  updateDefaults,
  updateProject,
  updateRoleDefault,
  updateRoleDefaults,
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

  function openConfirm() {
    const element = dialog.current;
    if (!element || element.open) return;
    element.returnValue = '';
    element.showModal();
  }

  return html`
    <button type="button" class="btn btn-sm btn-danger" disabled=${disabled}
      onClick=${openConfirm}>${label}</button>
    <dialog ref=${dialog} closedby="any" aria-labelledby=${titleId} aria-describedby=${description ? descriptionId : undefined}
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

function Field({ id, label, children, hidden }: {
  id: string;
  label: string;
  children: ComponentChildren;
  hidden?: boolean;
}) {
  return html`<div class="field" hidden=${hidden}><label for=${id}>${label}</label>${children}</div>`;
}

function ModelDefaults({ current, busy, run }: ActionProps & { current: SettingsRecord }) {
  const id = useId();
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
    <form class="form" onSubmit=${submit}>
      <fieldset class="card form">
        <legend>Model selection</legend>
        <${Field} id=${id + '-tier'} label="Default privacy tier">
          <select class="select" id=${id + '-tier'} value=${tier} disabled=${busy} onChange=${changeTier}>
            ${tiers.map((value) => html`<option key=${value} value=${value}>${value}</option>`)}
          </select>
        </${Field}>
        <${Field} id=${id + '-model'} label="Default model">
          <select class="select" id=${id + '-model'} value=${selectedKey} disabled=${busy}
            onChange=${(event: SelectChange) => { modelDraft.value = event.currentTarget.value; }}>
            <option value="">Automatic</option>
            ${models.map((candidate) => html`<option key=${modelKey(candidate)} value=${modelKey(candidate)}>
              ${candidate.name} (${candidate.provider})
            </option>`)}
          </select>
        </${Field}>
      </fieldset>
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

const defaultRoleEfforts: Readonly<Record<WorkerRole, ReasoningEffort>> = {
  principal: 'medium',
  lead: 'medium',
  planner: 'high',
  impl: 'medium',
  reviewer: 'high',
  researcher: 'medium',
  critic: 'high',
};
const workerRoles = Object.keys(defaultRoleEfforts) as WorkerRole[];
const reasoningEfforts: readonly ReasoningEffort[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

function RoleDefaultsForm({ current, busy, run }: ActionProps & { current: SettingsRecord | null }) {
  const id = useId();
  const drafts = useSignal<RoleDefaultsPatch>({});
  const defaults = roleDefaults.value;
  const roles = defaults?.workerRoles?.length ? defaults.workerRoles : workerRoles;
  const efforts = defaults?.reasoningEfforts?.length ? defaults.reasoningEfforts : reasoningEfforts;
  const available = defaults?.availableModels ?? current?.eligibleModels;
  const catalog = defaults?.catalog ?? current?.providers;
  const models = new Map([...(available?.public ?? []), ...(available?.private ?? [])]
    .map((model) => [modelKey(model), model]));
  const modelOptions = [...models].map(([key, model]) => {
    const reasoning = catalog?.find(({ id }) => id === model.provider)?.models
      .find(({ id }) => id === model.modelId)?.reasoning;
    const hint = reasoning === undefined ? '' : reasoning ? ' · reasoning supported' : ' · no reasoning';
    return { key, label: `${model.name} (${model.provider}) · ${model.privacyTier}${hint}` };
  });

  function roleSettings(role: WorkerRole): RoleSettingsRecord {
    const saved = defaults?.roles?.[role] ?? current?.roles?.[role];
    return {
      model: saved?.model ?? null,
      reasoningEffort: saved?.reasoningEffort ?? defaultRoleEfforts[role],
      ...drafts.value[role],
    };
  }

  function edit(role: WorkerRole, patch: Partial<RoleSettingsRecord>) {
    const currentDrafts = drafts.peek();
    drafts.value = { ...currentDrafts, [role]: { ...currentDrafts[role], ...patch } };
  }

  function settingsPatch(role: WorkerRole): Partial<RoleSettingsRecord> {
    const { model, reasoningEffort } = roleSettings(role);
    // A previously selected model can become unavailable when providers change.
    return !model || models.has(modelKey(model)) ? { model, reasoningEffort } : { reasoningEffort };
  }

  async function saveRole(role: WorkerRole) {
    const result = await run(() => updateRoleDefault(role, settingsPatch(role)), `Saved defaults for ${role}.`);
    if (result) {
      const remaining = { ...drafts.peek() };
      delete remaining[role];
      drafts.value = remaining;
    }
  }

  async function saveAll(event: FormSubmit) {
    event.preventDefault();
    const patch: RoleDefaultsPatch = {};
    for (const role of roles) patch[role] = settingsPatch(role);
    const result = await run(() => updateRoleDefaults(patch), 'Role defaults saved.');
    if (result) drafts.value = {};
  }

  return html`
    <form class="form" onSubmit=${saveAll}>
      <fieldset class="card">
        <legend>Worker role defaults</legend>
        <ul class="role-defaults-list">
          ${roles.map((role) => {
            const { model, reasoningEffort } = roleSettings(role);
            const roleId = `${id}-${role}`;
            const modelId = roleId + '-model';
            const effortId = roleId + '-effort';
            const key = model ? modelKey(model) : '';
            return html`
              <li class="role-row" key=${role}>
                <strong class="role-name" id=${roleId}>${role}</strong>
                <div class="role-controls" role="group" aria-labelledby=${roleId}>
                  <${Field} id=${modelId} label="Model">
                    <select class="select" id=${modelId} name="model" value=${key} disabled=${busy}
                      onChange=${(event: SelectChange) => {
                        const selected = models.get(event.currentTarget.value);
                        if (selected) edit(role, { model: { provider: selected.provider, modelId: selected.modelId } });
                        else if (!event.currentTarget.value) edit(role, { model: null });
                      }}>
                      <option value="">Inherit default</option>
                      ${model && !models.has(key) && html`<option value=${key} disabled>${model.provider}/${model.modelId} · unavailable</option>`}
                      ${modelOptions.map((option) => html`<option key=${option.key} value=${option.key}>${option.label}</option>`)}
                    </select>
                  </${Field}>
                  <${Field} id=${effortId} label="Reasoning effort">
                    <select class="select" id=${effortId} name="reasoningEffort" value=${reasoningEffort} disabled=${busy}
                      onChange=${(event: SelectChange) => edit(role, { reasoningEffort: event.currentTarget.value as ReasoningEffort })}>
                      ${efforts.map((effort) => html`<option key=${effort} value=${effort}>${effort}</option>`)}
                    </select>
                  </${Field}>
                  <button type="button" class="btn" disabled=${busy} aria-label=${`Save ${role} defaults`}
                    onClick=${() => saveRole(role)}>Save</button>
                </div>
              </li>
            `;
          })}
        </ul>
      </fieldset>
      <div><button type="submit" class="btn btn-primary" disabled=${busy}>Save all roles</button></div>
    </form>
  `;
}

const criticLimits: readonly { name: keyof CriticThresholds; label: string; fallback: number }[] = [
  { name: 'consecutiveToolFailures', label: 'Consecutive tool failures', fallback: 3 },
  { name: 'repeatedFileEditsWithoutCheck', label: 'Repeated file edits without a check', fallback: 4 },
  { name: 'maxTurnsPerAssignment', label: 'Maximum turns per assignment', fallback: 12 },
];

function OrchestrationForm({ current, busy, run }: ActionProps & { current: SettingsRecord | null }) {
  const id = useId();
  const drafts = useSignal<Record<string, string>>({});
  const concurrency = 'maxConcurrentImplPerTask';

  function numberField(name: string, label: string, saved: number, max?: number) {
    const fieldId = `${id}-${name}`;
    return html`
      <${Field} id=${fieldId} label=${label}>
        <input type="number" class="input" id=${fieldId} name=${name} min="1" max=${max} step="1" required
          value=${drafts.value[name] ?? saved} onInput=${(event: TargetedEvent<HTMLInputElement>) => {
            drafts.value = { ...drafts.peek(), [name]: event.currentTarget.value };
          }} />
      </${Field}>
    `;
  }

  async function submit(event: FormSubmit) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const maxConcurrentImplPerTask = Number(fieldText(fields, concurrency));
    const criticThresholds = {
      consecutiveToolFailures: Number(fieldText(fields, 'consecutiveToolFailures')),
      repeatedFileEditsWithoutCheck: Number(fieldText(fields, 'repeatedFileEditsWithoutCheck')),
      maxTurnsPerAssignment: Number(fieldText(fields, 'maxTurnsPerAssignment')),
    };
    const result = await run(() => updateDefaults({ maxConcurrentImplPerTask, criticThresholds }), 'Orchestration settings saved.');
    if (result) drafts.value = {};
  }

  return html`
    <form class="form" onSubmit=${submit}>
      <fieldset class="card form" disabled=${busy}>
        <legend>Implementation concurrency</legend>
        ${numberField(concurrency, 'Maximum concurrent implementation workers per task', current?.maxConcurrentImplPerTask ?? 3, 16)}
      </fieldset>
      <fieldset class="card form" disabled=${busy}>
        <legend>Critic thresholds</legend>
        ${criticLimits.map(({ name, label, fallback }) => numberField(name, label, current?.criticThresholds?.[name] ?? fallback))}
      </fieldset>
      <div><button type="submit" class="btn btn-primary" disabled=${busy}>Save orchestration settings</button></div>
    </form>
  `;
}

function SkillsOverview() {
  const records = skills.value;
  if (!records.length) return html`<p class="muted">No skills found.</p>`;
  return html`
    <ul class="skills-list">
      ${records.map((skill) => html`
        <li class="skill-row" key=${skill.name}>
          <strong>${skill.name}</strong>
          <span class="badge">${skill.source}</span>
          <span>${skill.description}</span>
          <code class="muted">${skill.path}</code>
        </li>
      `)}
    </ul>
  `;
}

function GitIdentityForm({ current, busy, run }: ActionProps & { current: SettingsRecord }) {
  const id = useId();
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
    <form class="form" onSubmit=${submit}>
      <fieldset class="card form" disabled=${busy}>
        <legend>Commit author</legend>
        <${Field} id=${id + '-name'} label="Author name">
          <input class="input" id=${id + '-name'} name="gitName" type="text" required autocomplete="name" value=${nameValue}
            onInput=${(event: TargetedEvent<HTMLInputElement>) => { nameDraft.value = event.currentTarget.value; }} />
        </${Field}>
        <${Field} id=${id + '-email'} label="Author email">
          <input class="input" id=${id + '-email'} name="gitEmail" type="email" required autocomplete="email" value=${emailValue}
            onInput=${(event: TargetedEvent<HTMLInputElement>) => { emailDraft.value = event.currentTarget.value; }} />
        </${Field}>
      </fieldset>
      <div><button type="submit" class="btn btn-primary" disabled=${busy}>Save Git identity</button></div>
    </form>
  `;
}

function ProviderCard({ provider, busy, run }: ActionProps & { provider: ProviderSettingsView }) {
  const id = useId();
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
      <fieldset class="card form" disabled=${busy}>
        <legend>Provider configuration</legend>
        ${!isFaux && html`
          <${Field} id=${id + '-key'} label=${provider.hasApiKey ? 'Replace API key' : 'API key'}>
            <input class="input" id=${id + '-key'} name="apiKey" type="password" autocomplete="new-password" />
          </${Field}>
        `}
        <${Field} id=${id + '-tier'} label="Privacy tier">
          <select class="select" id=${id + '-tier'} value=${tier ?? ''}
            onChange=${(event: SelectChange) => { tierDraft.value = (event.currentTarget.value || null) as PrivacyTier | null; }}>
            <option value="">unclassified</option>
            ${tiers.map((value) => html`<option key=${value} value=${value}>${value}</option>`)}
          </select>
        </${Field}>
        <div class="check-row">
          <input type="checkbox" id=${id + '-enabled'} checked=${enabled}
            onChange=${(event: TargetedEvent<HTMLInputElement>) => { enabledDraft.value = event.currentTarget.checked; }} />
          <label for=${id + '-enabled'}>Enabled</label>
        </div>
      </fieldset>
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

const deliveryModes: Readonly<Record<DeliveryMode, string>> = {
  local_merge: 'Local merge',
  push: 'Remote push',
  pr: 'Pull request',
};

function hasEmbeddedGitCredentials(uri: string): boolean {
  const trimmed = uri.trim();
  if (!trimmed) return false;
  if (/^(?:ssh:\/\/|[^/\s]+@[^/\s:]+:)/i.test(trimmed)) return true;
  try {
    const parsed = new URL(trimmed);
    return Boolean(parsed.username || parsed.password);
  } catch {
    return false;
  }
}

function isSensitiveSource(sourceType: ProjectSourceType, sourceUri: string, credentialSecretName: string): boolean {
  if (sourceType === 'server_path') return true;
  if (sourceType !== 'git_url') return false;
  return credentialSecretName.trim().length > 0 || hasEmbeddedGitCredentials(sourceUri);
}

function parseAllowedBranches(raw: string): string[] | null {
  const items = raw
    .split(/[\n,]/)
    .map((entry) => entry.trim())
    .filter(Boolean);
  const unique = [...new Set(items)];
  return unique.length > 0 ? unique : null;
}

function formatAllowedBranches(branches: readonly string[] | null | undefined): string {
  return branches?.length ? branches.join('\n') : '';
}

function sameStringList(a: readonly string[] | null, b: readonly string[] | null): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every((value, index) => value === b[index]);
}

function normalizeForgeForCompare(forge: ProjectForgeConfig | null | undefined): ProjectForgeConfig | null {
  if (!forge) return null;
  const trim = (value: string | undefined) => (typeof value === 'string' ? value.trim() || undefined : undefined);
  return {
    kind: forge.kind,
    apiBaseUrl: trim(forge.apiBaseUrl),
    owner: trim(forge.owner),
    repo: trim(forge.repo),
    remoteName: trim(forge.remoteName),
    tokenSecretName: forge.tokenSecretName === null ? null : trim(forge.tokenSecretName) ?? null,
  };
}

function sameForgeConfig(a: ProjectForgeConfig | null | undefined, b: ProjectForgeConfig | null | undefined): boolean {
  const left = normalizeForgeForCompare(a);
  const right = normalizeForgeForCompare(b);
  if (left === right) return true;
  if (!left || !right) return false;
  return left.kind === right.kind
    && left.owner === right.owner
    && left.repo === right.repo
    && left.apiBaseUrl === right.apiBaseUrl
    && left.remoteName === right.remoteName
    && left.tokenSecretName === right.tokenSecretName;
}

function RegisterProject(props: ActionProps & { secretNamesId: string }) {
  return html`<${ProjectForm} ...${props} />`;
}

function ProjectForm({ project, busy, run, secretNamesId }: ActionProps & {
  project?: ProjectRecord;
  secretNamesId: string;
}) {
  const id = useId();
  const textDrafts = useSignal<Record<string, string>>({});
  const checkDrafts = useSignal<Record<string, boolean>>({});
  const sourceType = (textDrafts.value.sourceType ?? project?.sourceType ?? 'empty') as ProjectSourceType;
  const effectiveSourceUri = textDrafts.value.sourceUri ?? project?.sourceUri ?? '';
  const effectiveCredentialSecretName = textDrafts.value.credentialSecretName ?? project?.credentialSecretName ?? '';
  const sensitiveSource = isSensitiveSource(sourceType, effectiveSourceUri, effectiveCredentialSecretName);
  const defaultPrivacyTier: PrivacyTier = sensitiveSource ? 'private' : 'public';
  const privacyTier = (textDrafts.value.privacyTier as PrivacyTier | undefined) ?? project?.privacyTier ?? defaultPrivacyTier;
  const forgeKind = (textDrafts.value.forgeKind ?? project?.forge?.kind ?? '') as ProjectForgeConfig['kind'] | '';
  const isSelfRepo = checkDrafts.value.isSelfRepo ?? project?.isSelfRepo ?? false;
  const autoDeliveryDisabled = Boolean(project?.isSelfRepo || isSelfRepo);
  const allowedBranchesValue = textDrafts.value.allowedBranches ?? formatAllowedBranches(project?.grants?.allowedBranches);

  function changeText(event: TargetedEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) {
    const { name, value } = event.currentTarget;
    textDrafts.value = { ...textDrafts.peek(), [name]: value };
  }

  function changeSource(event: SelectChange) {
    const next: Record<string, string> = {
      ...textDrafts.peek(),
      sourceType: event.currentTarget.value,
      sourceUri: '',
      credentialSecretName: '',
    };
    delete next.privacyTier;
    textDrafts.value = next;
  }

  function textField(name: string, label: string, saved?: string | null, options?: {
    required?: boolean;
    secretName?: boolean;
    forgeField?: boolean;
  }) {
    const fieldId = `${id}-${name}`;
    const hidden = options?.forgeField && !forgeKind;
    return html`
      <${Field} id=${fieldId} label=${label} hidden=${hidden}>
        <input class="input" id=${fieldId} name=${name} required=${options?.required} disabled=${hidden}
          value=${textDrafts.value[name] ?? saved ?? ''} onInput=${changeText}
          list=${options?.secretName ? secretNamesId : undefined} autocomplete=${options?.secretName ? 'off' : undefined} />
      </${Field}>
    `;
  }

  function checkbox(name: string, label: string, saved?: boolean, disabled = false, hintId?: string) {
    const fieldId = `${id}-${name}`;
    return html`
      <div class="check-row">
        <input type="checkbox" id=${fieldId} name=${name} disabled=${disabled}
          checked=${!disabled && (checkDrafts.value[name] ?? saved ?? false)} aria-describedby=${hintId}
          onChange=${(event: TargetedEvent<HTMLInputElement>) => {
            checkDrafts.value = { ...checkDrafts.peek(), [name]: event.currentTarget.checked };
          }} />
        <label for=${fieldId}>${label}</label>
      </div>
    `;
  }

  async function submit(event: FormSubmit) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const name = fieldText(fields, 'name').trim();
    const sourceUri = fieldText(fields, 'sourceUri').trim();
    const defaultBranch = fieldText(fields, 'defaultBranch').trim();
    if (!name || (project && !defaultBranch) || (!project && sourceType !== 'empty' && !sourceUri)) {
      noticeBanner.value = null;
      errorBanner.value = !name ? 'Enter a project name.' : project ? 'Enter a default branch.' : 'Enter a source URL or path.';
      return;
    }

    const forge: ProjectForgeConfig | null = forgeKind ? {
      kind: forgeKind,
      owner: fieldText(fields, 'owner').trim() || undefined,
      repo: fieldText(fields, 'repo').trim() || undefined,
      apiBaseUrl: fieldText(fields, 'apiBaseUrl').trim() || undefined,
      remoteName: project?.forge?.remoteName,
      tokenSecretName: fieldText(fields, 'tokenSecretName').trim() || null,
    } : null;

    let result: unknown;
    if (project) {
      const draftsText = textDrafts.peek();
      const draftsCheck = checkDrafts.peek();
      const patch: {
        name?: string;
        deliveryMode?: DeliveryMode;
        defaultBranch?: string;
        checkCommand?: string | null;
        isSelfRepo?: boolean;
        autoDelivery?: boolean;
        grants?: Partial<ProjectGrants>;
        forge?: ProjectForgeConfig | null;
      } = {};

      if (Object.hasOwn(draftsText, 'name') && name !== project.name) patch.name = name;
      const nextDeliveryMode = fieldText(fields, 'deliveryMode') as DeliveryMode;
      if (Object.hasOwn(draftsText, 'deliveryMode') && nextDeliveryMode !== project.deliveryMode) {
        patch.deliveryMode = nextDeliveryMode;
      }
      if (Object.hasOwn(draftsText, 'defaultBranch') && defaultBranch !== project.defaultBranch) {
        patch.defaultBranch = defaultBranch;
      }
      const nextCheckCommand = fieldText(fields, 'checkCommand').trim() || null;
      if (Object.hasOwn(draftsText, 'checkCommand') && nextCheckCommand !== (project.checkCommand ?? null)) {
        patch.checkCommand = nextCheckCommand;
      }
      const nextIsSelfRepo = draftsCheck.isSelfRepo ?? project.isSelfRepo;
      if (Object.hasOwn(draftsCheck, 'isSelfRepo') && nextIsSelfRepo !== project.isSelfRepo) {
        patch.isSelfRepo = nextIsSelfRepo;
      }
      const nextAutoDelivery = !autoDeliveryDisabled && (draftsCheck.autoDelivery ?? project.autoDelivery);
      if ((Object.hasOwn(draftsCheck, 'autoDelivery') || (autoDeliveryDisabled && project.autoDelivery))
        && nextAutoDelivery !== project.autoDelivery) {
        patch.autoDelivery = nextAutoDelivery;
      }

      const grantsPatch: {
        remotePush?: boolean;
        openPr?: boolean;
        remoteName?: string | null;
        allowedBranches?: readonly string[] | null;
      } = {};
      if (Object.hasOwn(draftsCheck, 'remotePush') && draftsCheck.remotePush !== Boolean(project.grants?.remotePush)) {
        grantsPatch.remotePush = draftsCheck.remotePush;
      }
      if (Object.hasOwn(draftsCheck, 'openPr') && draftsCheck.openPr !== Boolean(project.grants?.openPr)) {
        grantsPatch.openPr = draftsCheck.openPr;
      }
      if (Object.hasOwn(draftsText, 'remoteName')) {
        const nextRemoteName = fieldText(fields, 'remoteName').trim() || null;
        if (nextRemoteName !== (project.grants?.remoteName ?? null)) grantsPatch.remoteName = nextRemoteName;
      }
      if (Object.hasOwn(draftsText, 'allowedBranches')) {
        const savedBranches = project.grants?.allowedBranches?.length ? [...project.grants.allowedBranches] : null;
        const nextBranches = parseAllowedBranches(draftsText.allowedBranches);
        if (!sameStringList(nextBranches, savedBranches)) grantsPatch.allowedBranches = nextBranches;
      }
      if (Object.keys(grantsPatch).length > 0) patch.grants = grantsPatch;

      const forgeEdited = ['forgeKind', 'owner', 'repo', 'apiBaseUrl', 'tokenSecretName']
        .some((key) => Object.hasOwn(draftsText, key));
      if (forgeEdited && !sameForgeConfig(forge, project.forge)) {
        patch.forge = forge;
      }

      if (Object.keys(patch).length === 0) {
        textDrafts.value = {};
        checkDrafts.value = {};
        errorBanner.value = null;
        noticeBanner.value = 'No project setting changes to save.';
        return;
      }
      result = await run(() => updateProject(project.projectRef, patch as UpdateProjectInput), 'Project settings saved.');
    } else {
      const allowedBranches = parseAllowedBranches(fieldText(fields, 'allowedBranches'));
      result = await run(() => registerProject({
        name,
        slug: fieldText(fields, 'slug').trim() || undefined,
        sourceType,
        sourceUri: sourceType === 'empty' ? undefined : sourceUri,
        credentialSecretName: fieldText(fields, 'credentialSecretName').trim() || undefined,
        privacyTier: (fieldText(fields, 'privacyTier') || defaultPrivacyTier) as PrivacyTier,
        deliveryMode: fieldText(fields, 'deliveryMode') as DeliveryMode,
        defaultBranch: defaultBranch || undefined,
        checkCommand: fieldText(fields, 'checkCommand').trim() || null,
        isSelfRepo: fields.has('isSelfRepo'),
        autoDelivery: !autoDeliveryDisabled && fields.has('autoDelivery'),
        grants: {
          remotePush: fields.has('remotePush'),
          openPr: fields.has('openPr'),
          remoteName: fieldText(fields, 'remoteName').trim() || null,
          ...(allowedBranches !== null ? { allowedBranches } : {}),
        },
        forge,
      }), 'Project registered.');
    }
    if (result) {
      textDrafts.value = {};
      checkDrafts.value = {};
    }
  }

  return html`
    <form class=${project ? 'project-settings-form' : 'card project-settings-form'} onSubmit=${submit}>
      ${!project && html`<h3>Register project</h3>`}
      <fieldset disabled=${busy}>
        <legend>Project details</legend>
        ${textField('name', 'Name', project?.name, { required: true })}
        ${!project && html`
          ${textField('slug', 'Slug (optional)')}
          <${Field} id=${id + '-source'} label="Source">
            <select class="select" id=${id + '-source'} name="sourceType" value=${sourceType} onChange=${changeSource}>
              <option value="empty">Empty repository</option>
              <option value="git_url">Git URL</option>
              <option value="server_path">Server path</option>
            </select>
          </${Field}>
          ${sourceType !== 'empty' && textField('sourceUri', sourceType === 'git_url' ? 'Git URL' : 'Server directory path',
            undefined, { required: true })}
          ${sourceType === 'git_url' && textField('credentialSecretName', 'Credential secret name (optional)',
            undefined, { secretName: true })}
          ${sourceType === 'server_path' && html`<p class="field-hint">
            Choose a directory outside Neul’s managed XDG directories. Use Sync to fetch changes from a Git source or refresh the snapshot of a plain directory.
          </p>`}
          <${Field} id=${id + '-tier'} label="Privacy tier">
            <select class="select" id=${id + '-tier'} name="privacyTier" value=${privacyTier}
              aria-describedby=${sensitiveSource ? id + '-tier-hint' : undefined} onChange=${changeText}>
              ${tiers.map((value) => html`<option key=${value} value=${value}>${value}</option>`)}
            </select>
            ${sensitiveSource && html`<p class="field-hint" id=${id + '-tier-hint'}>
              Defaults to private for server paths and credentialed Git URLs.
            </p>`}
          </${Field}>
        `}
        ${checkbox('isSelfRepo', 'Neul’s own repository', project?.isSelfRepo)}
      </fieldset>
      <fieldset disabled=${busy}>
        <legend>Delivery and checks</legend>
        <${Field} id=${id + '-mode'} label="Delivery mode">
          <select class="select" id=${id + '-mode'} name="deliveryMode"
            value=${textDrafts.value.deliveryMode ?? project?.deliveryMode ?? 'local_merge'} onChange=${changeText}>
            ${Object.entries(deliveryModes).map(([mode, label]) => html`<option key=${mode} value=${mode}>${label}</option>`)}
          </select>
        </${Field}>
        ${textField('defaultBranch', project ? 'Default branch' : 'Default branch (optional)', project?.defaultBranch, { required: Boolean(project) })}
        ${textField('checkCommand', 'Check command', project?.checkCommand)}
        <div class="stack">
          ${checkbox('autoDelivery', 'Auto-delivery', project?.autoDelivery, autoDeliveryDisabled, id + '-auto-delivery-hint')}
          <p class="field-hint" id=${id + '-auto-delivery-hint'}>${autoDeliveryDisabled
            ? 'Neul’s own repository always requires a passing check and owner approval.'
            : 'Merge locally after a passing check without waiting for approval.'}</p>
        </div>
      </fieldset>
      <fieldset disabled=${busy}>
        <legend>Remote grants</legend>
        ${checkbox('remotePush', 'Allow remote push', project?.grants?.remotePush)}
        ${checkbox('openPr', 'Allow opening pull requests', project?.grants?.openPr)}
        ${textField('remoteName', 'Restrict grant to remote (optional)', project?.grants?.remoteName)}
        <fieldset disabled=${busy}>
          <legend>Allowed push branches</legend>
          <div class="field">
            <label for=${id + '-allowedBranches'}>Allowed branches (optional, one per line or comma-separated)</label>
            <textarea class="textarea" id=${id + '-allowedBranches'} name="allowedBranches" rows="3"
              aria-describedby=${id + '-allowedBranches-hint'}
              placeholder="Leave empty to allow any task branch"
              value=${allowedBranchesValue} onInput=${changeText}></textarea>
            <p class="field-hint" id=${id + '-allowedBranches-hint'}>
              Restricts remote pushes to the listed branch names. Leave empty for no branch restriction.
            </p>
          </div>
        </fieldset>
      </fieldset>
      <fieldset disabled=${busy}>
        <legend>Forge</legend>
        <${Field} id=${id + '-forge'} label="Forge kind">
          <select class="select" id=${id + '-forge'} name="forgeKind" value=${forgeKind} onChange=${changeText}>
            <option value="">No forge configured</option>
            <option value="github">GitHub</option>
            <option value="mock">Mock</option>
          </select>
        </${Field}>
        ${forgeKind === 'mock' && html`
          <div class="risk-notice" role="alert">
            <p class="risk-notice-title">Danger: Mock forge is selected (testing only)</p>
            <p>Pull requests will be simulated locally instead of opening real pull requests on an external forge.</p>
          </div>
        `}
        ${textField('owner', 'Owner (optional)', project?.forge?.owner, { forgeField: true })}
        ${textField('repo', 'Repository (optional)', project?.forge?.repo, { forgeField: true })}
        ${textField('apiBaseUrl', 'API base URL (optional)', project?.forge?.apiBaseUrl, { forgeField: true })}
        ${textField('tokenSecretName', 'Token secret name (optional)', project?.forge?.tokenSecretName, {
          forgeField: true, secretName: true,
        })}
      </fieldset>
      <div><button type="submit" class="btn btn-primary" disabled=${busy}>
        ${project ? 'Save project settings' : 'Register project'}
      </button></div>
    </form>
  `;
}

function ProjectCard({ project, busy, run, secretNamesId }: ActionProps & { project: ProjectRecord; secretNamesId: string }) {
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
        <span>Default branch <code>${project.defaultBranch}</code></span>
        <span>HEAD ${readiness.headCommit ? html`<code>${readiness.headCommit}</code>` : 'No commits yet'}</span>
      </p>
      <p class="meta row-wrap">
        <span>${project.privacyTier}</span>
        ${project.isSelfRepo && html`<span class="self-repo-badge">Neul’s own repository</span>`}
        <span class="badge">${deliveryModes[project.deliveryMode]}</span>
        <span class=${project.checkCommand ? 'badge' : 'badge badge-warn'} title=${project.checkCommand ?? undefined}>
          ${project.checkCommand ? 'Check configured' : 'No check command'}
        </span>
        <span class="badge">${project.grants?.remotePush ? 'Remote push allowed' : 'Remote push blocked'}</span>
        <span class="badge">${project.grants?.openPr ? 'Pull requests allowed' : 'Pull requests blocked'}</span>
        ${project.grants?.allowedBranches?.length && html`
          <span class="badge" title=${project.grants.allowedBranches.join(', ')}>
            Branches: ${project.grants.allowedBranches.join(', ')}
          </span>
        `}
      </p>
      ${project.forge?.kind === 'mock' && html`
        <div class="risk-notice" role="status">
          <p class="risk-notice-title">Danger: Mock forge configured (testing only)</p>
          <p>Pull requests for this project are simulated locally and will not open real pull requests on an external forge.</p>
        </div>
      `}
      ${project.lastError && html`<p class="error-banner">${project.lastError}</p>`}
      ${warnings.map((warning) => html`<p class="warning-edge" key=${warning}>${warning}</p>`)}
      <details class="tool-details">
        <summary class="tool-summary">Project settings</summary>
        <div class="tool-body">
          <${ProjectForm} project=${project} busy=${busy} run=${run} secretNamesId=${secretNamesId} />
        </div>
      </details>
    </article>
  `;
}

function Devices({ busy, run }: ActionProps) {
  const labelId = useId();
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
    <form class="form" onSubmit=${createLink}>
      <fieldset class="card form" disabled=${busy}>
        <legend>Add another device</legend>
        <${Field} id=${labelId} label="Device label (optional)">
          <input class="input" id=${labelId} name="label" />
        </${Field}>
      </fieldset>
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
  const id = useId();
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
    <form class="form" onSubmit=${submit}>
      <fieldset class="card form" disabled=${busy}>
        <legend>Store or update a secret</legend>
        <${Field} id=${id + '-name'} label="Name">
          <input class="input" id=${id + '-name'} name="name" required maxlength="64"
            pattern=${'[a-z0-9][a-z0-9.\\-_]{0,63}'} aria-describedby=${id + '-hint'} />
          <span class="field-hint" id=${id + '-hint'}>Use lowercase letters, numbers, periods, dashes or underscores. Start with a letter or number.</span>
        </${Field}>
        <${Field} id=${id + '-value'} label="Value">
          <input class="input" id=${id + '-value'} name="value" type="password" autocomplete="new-password" required />
        </${Field}>
        <${Field} id=${id + '-scope'} label="Scope (optional)">
          <input class="input" id=${id + '-scope'} name="scope" />
        </${Field}>
        <${Field} id=${id + '-description'} label="Description (optional)">
          <input class="input" id=${id + '-description'} name="description" />
        </${Field}>
      </fieldset>
      <div><button type="submit" class="btn btn-primary" disabled=${busy}>Save secret</button></div>
    </form>
  `;
}

const money = (value: number | null) => value === null ? 'Unknown' : `$${value.toFixed(2)}`;

/** Optional positive number from a form field: blank means no limit. */
function optionalAmount(fields: FormData, name: string, integer = false): number | null | 'invalid' {
  const raw = fieldText(fields, name);
  if (raw === '') return null;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0 || (integer && !Number.isInteger(value))) return 'invalid';
  return value;
}

function SpendLine({ label, period }: { label: string; period: NonNullable<typeof budgetStatus.value>['daily'] }) {
  const { spend } = period;
  return html`
    <p class="meta">
      ${label}: <strong>${spend.costUsd === null ? 'Unpriced only' : money(spend.costUsd)}</strong>
      ${period.capUsd !== null && html` of ${money(period.capUsd)}`}
      ${spend.reservedUsd > 0 && html` · ${money(spend.reservedUsd)} held by running calls`}
      ${spend.hasUnpriced && html` · ${spend.unpricedTokens.toLocaleString()} unpriced tokens`}
      · resets ${timestamp(period.resetAt)}
    </p>
  `;
}

const providerLimitFields = [
  { key: 'maxConcurrent', label: 'Calls at once', integer: true },
  { key: 'maxRpm', label: 'Requests per minute', integer: true },
  { key: 'maxTpm', label: 'Tokens per minute', integer: true },
] as const;

/** Spend caps (daily, monthly) and per-provider rate limits; the caps stop new model calls once reached. */
function BudgetsForm({ busy, run }: ActionProps) {
  const id = useId();
  // Spend moves with every model call; show the current snapshot whenever Settings opens.
  useEffect(() => {
    void refreshBudgets();
  }, []);
  const status = budgetStatus.value;
  const providers = settings.value?.providers ?? [];
  if (!status) return html`<p class="muted">Budget settings are unavailable.</p>`;
  const { settings: saved } = status;

  async function submit(event: FormSubmit) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const dailyCapUsd = optionalAmount(fields, 'dailyCapUsd');
    const monthlyCapUsd = optionalAmount(fields, 'monthlyCapUsd');
    const providerLimits: Record<string, { maxConcurrent: number | null; maxRpm: number | null; maxTpm: number | null }> = {};
    let invalid = dailyCapUsd === 'invalid' || monthlyCapUsd === 'invalid';
    for (const provider of providers) {
      const limits = { maxConcurrent: null, maxRpm: null, maxTpm: null } as Record<string, number | null>;
      for (const { key, integer } of providerLimitFields) {
        const value = optionalAmount(fields, `${provider.id}:${key}`, integer);
        if (value === 'invalid') invalid = true;
        else limits[key] = value === 0 ? null : value;
      }
      if (Object.values(limits).some((value) => value !== null)) {
        providerLimits[provider.id] = limits as { maxConcurrent: number | null; maxRpm: number | null; maxTpm: number | null };
      }
    }
    if (invalid || dailyCapUsd === 'invalid' || monthlyCapUsd === 'invalid') {
      errorBanner.value = 'Caps and limits must be non-negative numbers (whole numbers for limits), or blank for none.';
      return;
    }
    await run(() => updateBudgets({ dailyCapUsd, monthlyCapUsd, providerLimits }), 'Budget settings saved.');
  }

  return html`
    <form class="form" onSubmit=${submit}>
      <fieldset class="card form" disabled=${busy}>
        <legend>Spend caps (USD)</legend>
        <${SpendLine} label="Today (UTC)" period=${status.daily} />
        <${SpendLine} label="This month (UTC)" period=${status.monthly} />
        <${Field} id=${`${id}-daily`} label="Daily cap">
          <input type="number" class="input" id=${`${id}-daily`} name="dailyCapUsd" min="0" step="0.01" inputmode="decimal"
            placeholder="No cap" value=${saved.dailyCapUsd ?? ''} />
        </${Field}>
        <${Field} id=${`${id}-monthly`} label="Monthly cap">
          <input type="number" class="input" id=${`${id}-monthly`} name="monthlyCapUsd" min="0" step="0.01" inputmode="decimal"
            placeholder="No cap" value=${saved.monthlyCapUsd ?? ''} />
        </${Field}>
        <p class="meta">Reaching a cap holds new model calls and opens one Inbox decision. Unpriced models are not capped.</p>
      </fieldset>
      <fieldset class="card form" disabled=${busy}>
        <legend>Provider limits</legend>
        <p class="meta">Blank means no limit. Calls over a limit wait their turn; Automatic routing prefers a free provider.</p>
        ${status.cooldowns.map((entry) => html`
          <p class="warning-edge" key=${entry.provider}>${entry.provider} is cooling down after a rate limit until ${timestamp(entry.until)}.</p>`)}
        ${providers.map((provider) => html`
          <div class="stack" key=${provider.id}>
            <strong>${provider.name ?? provider.id}</strong>
            <div class="row-wrap">
              ${providerLimitFields.map(({ key, label }) => {
                const fieldId = `${id}-${provider.id}-${key}`;
                return html`
                  <${Field} id=${fieldId} label=${label} key=${key}>
                    <input type="number" class="input" id=${fieldId} name=${`${provider.id}:${key}`} min="0" step="1"
                      placeholder="No limit" value=${saved.providerLimits[provider.id]?.[key] ?? ''} />
                  </${Field}>`;
              })}
            </div>
          </div>`)}
        ${providers.length === 0 && html`<p class="muted">No model providers available.</p>`}
      </fieldset>
      <div><button type="submit" class="btn btn-primary" disabled=${busy}>Save budget settings</button></div>
    </form>
  `;
}

const ruleActionLabels: Readonly<Record<string, string>> = {
  would_open_task: 'Would open', opened_task: 'Opened', commented: 'Commented', would_run: 'Would run', ran: 'Ran', skipped: 'Skipped',
};

/** Built-in owner rules: off until enabled, recording meanwhile what each would have done. */
function OwnerRules({ busy, run }: ActionProps) {
  const rules = ownerRules.value;
  if (rules.length === 0) return html`<p class="muted">No owner rules.</p>`;

  async function saveInterval(event: FormSubmit, ruleRef: string) {
    event.preventDefault();
    const minutes = Number(fieldText(new FormData(event.currentTarget), 'intervalMinutes'));
    if (!Number.isFinite(minutes) || minutes < 5) {
      errorBanner.value = 'The interval must be at least 5 minutes.';
      return;
    }
    await run(() => updateRule(ruleRef, { intervalMinutes: minutes }), 'Interval saved. The rule records only until you enable it again.');
  }

  return html`
    <div class="stack">
      ${rules.map((rule) => html`
        <div class="card stack" key=${rule.ruleRef} data-rule=${rule.ruleRef}>
          <div class="row-wrap">
            <strong>${rule.title}</strong>
            <span class=${rule.enabled ? 'badge' : 'badge badge-warn'}>${rule.enabled ? 'Enabled' : 'Off · records only'}</span>
            <span class="spacer"></span>
            <button type="button" class=${rule.enabled ? 'btn btn-sm' : 'btn btn-primary btn-sm'} disabled=${busy}
              onClick=${() => run(() => updateRule(rule.ruleRef, { enabled: !rule.enabled }),
                rule.enabled ? 'Rule disabled.' : 'Rule enabled. It acts only on what happens from now on.')}>
              ${rule.enabled ? 'Disable' : 'Enable'}
            </button>
          </div>
          <p class="meta">${rule.description}</p>
          ${typeof rule.settings['intervalMinutes'] === 'number' && html`
            <form class="row-wrap" onSubmit=${(event: FormSubmit) => saveInterval(event, rule.ruleRef)}>
              <label class="field">
                <span class="field-label">Every (minutes)</span>
                <input type="number" class="input" name="intervalMinutes" min="5" step="1" value=${rule.settings['intervalMinutes']} />
              </label>
              <button type="submit" class="btn btn-sm" disabled=${busy}>Save</button>
              ${rule.lastRunAt && html`<span class="meta">Last due ${timestamp(rule.lastRunAt)}</span>`}
            </form>`}
          ${rule.activity.length === 0
            ? html`<p class="muted">Nothing recorded yet.</p>`
            : html`
              <ul class="queue-list" aria-label="Recent rule activity">
                ${rule.activity.map((entry) => html`
                  <li class="queue-item" key=${entry.id}>
                    <span class="badge">${ruleActionLabels[entry.action] ?? entry.action}</span>
                    <span class="queue-text">${entry.summary}${entry.count > 1 ? ` (×${entry.count})` : ''}</span>
                    <span class="meta">${timestamp(entry.updatedAt)}</span>
                    ${entry.taskRef && html`<button type="button" class="btn btn-sm"
                      onClick=${() => navigateTo('board', entry.taskRef ?? undefined)}>Open task</button>`}
                  </li>`)}
              </ul>`}
        </div>`)}
    </div>
  `;
}

const shortRev = (revision: string | null | undefined) => revision ? revision.slice(0, 8) : '—';

/** The revision Neul runs from, accepted changes to apply, and rollback to the last revision it started on. */
function NeulUpdates({ busy, run }: ActionProps) {
  useEffect(() => {
    void refreshSystem();
  }, []);
  const status = systemStatus.value;
  if (!status) return html`<p class="muted">Update status is unavailable.</p>`;
  const { checkout, pending } = status;
  if (!checkout) return html`<p class="muted">${status.unavailable ?? 'Neul is not running from a Git checkout.'}</p>`;
  // Roles, skills and docs already apply on the next run; only code needs the restart.
  const restartPending = status.restartNeeded;

  async function apply() {
    const target = pending?.targetRevision;
    if (!target) return;
    const shown = status?.checkout;
    if (!shown) return;
    const preview = { targetRevision: target, fromRevision: shown.revision, branch: shown.branch };
    const result = await run(() => runSystemAction(() => api.applySystemUpdate(preview)),
      pending?.restartRequired ? 'Update applied. Neul is restarting…' : 'Update applied. Roles and skills take effect on the next run.');
    if (result && pending?.restartRequired && !result.restarting) {
      noticeBanner.value = 'Update applied. Restart the server to run the new code.';
    }
    await refreshSystem();
  }

  return html`
    <div class="card stack">
      <p class="meta">
        Running <code>${shortRev(status.runningRevision ?? checkout.revision)}</code>
        ${checkout.branch ? html` on <span class="ref">${checkout.branch}</span>` : ' (detached)'}
        ${checkout.dirty && html` · <strong>uncommitted changes</strong>`}
      </p>
      ${restartPending && html`
        <p class="warning-edge">The checkout is at <code>${shortRev(checkout.revision)}</code>; restart to run it.</p>`}
      ${status.unavailable && html`<p class="muted">${status.unavailable}</p>`}
      ${status.planError && html`<p class="warning-edge">Could not check for updates: ${status.planError}</p>`}
      ${status.unavailable ? null : pending
        ? html`
          <div class="stack" data-pending-update>
            <strong>${pending.commits.length} accepted change(s) to apply</strong>
            <ul class="queue-list">
              ${pending.commits.map((commit) => html`
                <li class="queue-item" key=${commit.revision}><code>${shortRev(commit.revision)}</code> <span class="queue-text">${commit.subject}</span></li>`)}
            </ul>
            <p class="meta">
              ${pending.changedFiles.length} file(s) changed ·
              ${pending.restartRequired ? ' code changed: applies after a restart' : ' roles, skills or docs only: applies on the next run'}
            </p>
            ${pending.blocked && html`<p class="warning-edge">${pending.blocked}</p>`}
            <div class="row-wrap">
              <button type="button" class="btn btn-primary" disabled=${busy || pending.blocked !== null} onClick=${apply}>
                ${pending.restartRequired ? 'Apply & Restart' : 'Apply'}
              </button>
            </div>
          </div>`
        : html`<p class="muted">No accepted changes waiting to be applied.</p>`}
      <div class="row-wrap">
        <button type="button" class="btn btn-sm" disabled=${busy}
          onClick=${() => run(() => runSystemAction(api.restartServer), 'Neul is restarting…')}>Restart</button>
        <button type="button" class="btn btn-danger btn-sm" disabled=${busy || !status.lastGoodRevision || checkout.dirty}
          onClick=${async () => {
            const target = status.lastGoodRevision;
            if (!target) return;
            const preview = { targetRevision: target, fromRevision: checkout.revision, branch: checkout.branch };
            const result = await run(() => runSystemAction(() => api.rollbackSystem(preview)), `Rolled back to ${shortRev(target)}. Neul is restarting…`);
            if (result && !result.restarting) noticeBanner.value = `Rolled back to ${shortRev(target)}. Restart the server to run it.`;
            await refreshSystem();
          }}>
          Roll back${status.lastGoodRevision ? ` to ${shortRev(status.lastGoodRevision)}` : ''}
        </button>
      </div>
      <p class="meta">Rollback returns to the last revision Neul started on. Task worktrees are kept.</p>
    </div>
  `;
}

export function SettingsView() {
  const busy = useSignal(false);
  const secretNamesId = useId();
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
    <div class="detail-pane settings-pane">
      <header class="pane-header">
        <div class="pane-title-row">
          <h1 class="pane-title">Settings</h1>
          <button type="button" class="btn btn-sm" disabled=${busy.value} onClick=${() => run(() => Promise.all([
            refreshSettings(), refreshProjects(), refreshPasskeys(), refreshSecrets(), refreshRoleDefaults(), refreshSkills(),
            refreshBudgets(), refreshRules(), refreshSystem(),
          ]))}>Refresh</button>
        </div>
      </header>
      <div class="pane-body">
        <section class="section" aria-labelledby="model-defaults-title">
          <h2 class="section-title" id="model-defaults-title">Model Defaults & Eligibility</h2>
          ${current ? html`<${ModelDefaults} current=${current} busy=${busy.value} run=${run} />`
            : html`<p class="muted">Model settings are unavailable.</p>`}
        </section>
        <section class="section" aria-labelledby="role-defaults-title">
          <h2 class="section-title" id="role-defaults-title">Role Model & Reasoning Effort Defaults</h2>
          <${RoleDefaultsForm} current=${current} busy=${busy.value} run=${run} />
        </section>
        <section class="section" aria-labelledby="orchestration-title">
          <h2 class="section-title" id="orchestration-title">Orchestration & Critic Limits</h2>
          <${OrchestrationForm} current=${current} busy=${busy.value} run=${run} />
        </section>
        <section class="section" aria-labelledby="budgets-title">
          <h2 class="section-title" id="budgets-title">Spend & Rate Limits</h2>
          <${BudgetsForm} busy=${busy.value} run=${run} />
        </section>
        <section class="section" aria-labelledby="neul-updates-title">
          <h2 class="section-title" id="neul-updates-title">Neul Updates</h2>
          <${NeulUpdates} busy=${busy.value} run=${run} />
        </section>
        <section class="section" aria-labelledby="owner-rules-title">
          <h2 class="section-title" id="owner-rules-title">Owner Rules</h2>
          <${OwnerRules} busy=${busy.value} run=${run} />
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
          <datalist id=${secretNamesId}>
            ${secrets.value.map(({ name }) => html`<option key=${name} value=${name}></option>`)}
          </datalist>
          ${registered.map((project) => html`<${ProjectCard} key=${project.projectRef}
            project=${project} busy=${busy.value} run=${run} secretNamesId=${secretNamesId} />`)}
          ${registered.length === 0 && html`<p class="muted">No projects registered.</p>`}
          <${RegisterProject} busy=${busy.value} run=${run} secretNamesId=${secretNamesId} />
        </section>
        <section class="section" aria-labelledby="skills-title">
          <h2 class="section-title" id="skills-title">Skills</h2>
          <${SkillsOverview} />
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
