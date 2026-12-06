import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AuthOperationOptions, Credential, CredentialInfo, CredentialStore } from "@earendil-works/pi-ai";
import type { MutableModels } from "@earendil-works/pi-ai/models";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import type { ModelRef } from "@earendil-works/pi-durable";
import {
  type CriticThresholds,
  type GitIdentity,
  type Ledger,
  type PrivacyTier,
  type ReasoningEffort,
  type RoleSettingsRecord,
  type SecretMeta,
  type SecretStore,
  type StatePaths,
  type WorkerRole,
  DEFAULT_CRITIC_THRESHOLDS,
  DEFAULT_GIT_IDENTITY,
  DEFAULT_MAX_CONCURRENT_IMPL,
  DEFAULT_ROLE_REASONING_EFFORT,
  REASONING_EFFORTS,
  WORKER_ROLES,
  canAccessTier,
  isPrivacyTier,
  isReasoningEffort,
  isWorkerRole,
} from "../kernel/index.ts";
import type { ExternalCounter } from "./counter.ts";
import {
  createScriptedModels,
  type ScriptedModelHandler,
  type ScriptedModelSpec,
} from "./scripted-model.ts";

const PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,50}$/;
const PROVIDER_SECRET_PREFIX = "provider-";
const PROVIDER_SECRET_SUFFIX = "-api-key";
const PREFERRED_PROVIDERS = ["faux", "anthropic", "openai", "google", "openrouter"];

export type SettingsErrorCode =
  | "unknown_provider"
  | "unknown_model"
  | "invalid_privacy_tier"
  | "invalid_secret"
  | "secret_not_found"
  | "bad_request";

export class SettingsError extends Error {
  readonly status: number;
  readonly code: SettingsErrorCode;

  constructor(status: number, code: SettingsErrorCode, message: string) {
    super(message);
    this.name = "SettingsError";
    this.status = status;
    this.code = code;
  }
}

export function normalizeGitIdentity(input: unknown): GitIdentity {
  const invalidShape = "Expected a plain object with string name and email for gitIdentity";
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new SettingsError(400, "bad_request", invalidShape);
  }
  const prototype = Object.getPrototypeOf(input);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new SettingsError(400, "bad_request", invalidShape);
  }
  const { name, email } = input as Partial<GitIdentity>;
  if (typeof name !== "string" || typeof email !== "string") {
    throw new SettingsError(400, "bad_request", invalidShape);
  }

  const identity = { name: name.trim(), email: email.trim() };
  for (const [field, original, maxLength] of [["name", name, 128], ["email", email, 254]] as const) {
    const value = identity[field];
    if (value.length === 0 || value.length > maxLength) {
      throw new SettingsError(400, "bad_request", `gitIdentity.${field} must be between 1 and ${maxLength} characters`);
    }
    if (/[\u0000-\u001f\u007f<>]/.test(original) || value.startsWith("-")) {
      throw new SettingsError(400, "bad_request", `gitIdentity.${field} cannot contain control characters or angle brackets, or start with a hyphen`);
    }
  }
  return identity;
}

export function providerSecretName(providerId: string): string {
  if (!PROVIDER_ID_PATTERN.test(providerId)) {
    throw new SettingsError(400, "unknown_provider", `Invalid provider id: ${providerId}`);
  }
  return `${PROVIDER_SECRET_PREFIX}${providerId}${PROVIDER_SECRET_SUFFIX}`;
}

export class NeulCredentialStore implements CredentialStore {
  readonly #secrets: SecretStore;
  readonly #chains = new Map<string, Promise<void>>();

  constructor(secrets: SecretStore) {
    this.#secrets = secrets;
  }

  #enqueue<T>(providerId: string, task: () => Promise<T>, options?: AuthOperationOptions): Promise<T> {
    options?.signal?.throwIfAborted();
    const previous = this.#chains.get(providerId) ?? Promise.resolve();
    const queued = (async () => {
      await previous.catch(() => {});
      options?.signal?.throwIfAborted();
      return task();
    })();
    const tail = queued.then(() => {}, () => {});
    this.#chains.set(providerId, tail);
    void tail.then(() => {
      if (this.#chains.get(providerId) === tail) {
        this.#chains.delete(providerId);
      }
    });
    return queued;
  }

  async read(providerId: string, options?: AuthOperationOptions): Promise<Credential | undefined> {
    options?.signal?.throwIfAborted();
    if (!PROVIDER_ID_PATTERN.test(providerId)) return undefined;
    const key = this.#secrets.getSecret(providerSecretName(providerId));
    if (key === undefined || key.length === 0) return undefined;
    return { type: "api_key", key };
  }

  async list(options?: AuthOperationOptions): Promise<readonly CredentialInfo[]> {
    options?.signal?.throwIfAborted();
    const secrets = this.#secrets.listSecrets();
    const out: CredentialInfo[] = [];
    for (const item of secrets) {
      if (!item.name.startsWith(PROVIDER_SECRET_PREFIX) || !item.name.endsWith(PROVIDER_SECRET_SUFFIX)) continue;
      const providerId = item.name.slice(PROVIDER_SECRET_PREFIX.length, -PROVIDER_SECRET_SUFFIX.length);
      if (!PROVIDER_ID_PATTERN.test(providerId)) continue;
      out.push({ providerId, type: "api_key" });
    }
    return out;
  }

  modify(
    providerId: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>,
    options?: AuthOperationOptions,
  ): Promise<Credential | undefined> {
    const secretName = providerSecretName(providerId);
    return this.#enqueue(
      providerId,
      async () => {
        const current = await this.read(providerId, options);
        const next = await fn(current);
        options?.signal?.throwIfAborted();
        if (next === undefined) return current;
        if (next.type === "api_key" && typeof next.key === "string" && next.key.length > 0) {
          this.#secrets.setSecret(secretName, next.key, {
            description: `API key for model provider ${providerId}`,
            scope: "owner",
          });
        } else {
          throw new SettingsError(400, "bad_request", `Unsupported credential shape for provider ${providerId}`);
        }
        return next;
      },
      options,
    );
  }

  delete(providerId: string, options?: AuthOperationOptions): Promise<void> {
    const secretName = providerSecretName(providerId);
    return this.#enqueue(
      providerId,
      async () => {
        this.#secrets.deleteSecret(secretName);
      },
      options,
    );
  }
}

export interface ProviderSettingsRecord {
  readonly providerId: string;
  readonly privacyTier: PrivacyTier | null;
  readonly enabled: boolean;
  readonly secretName: string | null;
  readonly updatedAt: string;
}

export interface OwnerSettings {
  readonly version: 1;
  readonly defaultPrivacyTier: PrivacyTier;
  readonly defaultModel: ModelRef | null;
  readonly gitIdentity: GitIdentity;
  readonly providers: Record<string, ProviderSettingsRecord>;
  readonly roles: Record<WorkerRole, RoleSettingsRecord>;
  readonly maxConcurrentImplPerTask: number;
  readonly criticThresholds: CriticThresholds;
}

export interface ProviderModelSummary {
  readonly id: string;
  readonly name: string;
  readonly api: string;
  readonly reasoning: boolean;
  readonly contextWindow: number;
  readonly maxTokens: number;
}

export interface ProviderSettingsView {
  readonly id: string;
  readonly name: string;
  readonly hasApiKey: boolean;
  readonly secretName: string | null;
  readonly privacyTier: PrivacyTier | null;
  readonly enabled: boolean;
  readonly eligibleFor: readonly PrivacyTier[];
  readonly models: readonly ProviderModelSummary[];
}

export interface EligibleModelOption {
  readonly provider: string;
  readonly modelId: string;
  readonly name: string;
  readonly privacyTier: PrivacyTier;
}

export interface SettingsView {
  readonly defaultPrivacyTier: PrivacyTier;
  readonly defaultModel: ModelRef | null;
  readonly gitIdentity: GitIdentity;
  readonly roles: Record<WorkerRole, RoleSettingsRecord>;
  readonly maxConcurrentImplPerTask: number;
  readonly criticThresholds: CriticThresholds;
  readonly providers: readonly ProviderSettingsView[];
  readonly eligibleModels: {
    readonly public: readonly EligibleModelOption[];
    readonly private: readonly EligibleModelOption[];
  };
  readonly secrets: readonly SecretMeta[];
}

export type ModelResolutionResult =
  | {
      readonly ok: true;
      readonly modelRef: ModelRef;
      readonly providerTier: PrivacyTier;
    }
  | {
      readonly ok: false;
      readonly code: "no_eligible_model" | "unclassified_model" | "under_tier_model" | "missing_api_key" | "provider_disabled" | "model_not_found";
      readonly message: string;
      readonly requiredTier: PrivacyTier;
      readonly settingsPath: "/settings";
    };

export type RoleModelResolutionResult =
  | (Extract<ModelResolutionResult, { ok: true }> & {
      readonly requestedEffort: ReasoningEffort;
      readonly effectiveEffort: ReasoningEffort;
    })
  | Extract<ModelResolutionResult, { ok: false }>;

type RoleDefaultsPatch = Partial<Record<WorkerRole, Partial<RoleSettingsRecord>>>;

const CRITIC_THRESHOLD_KEYS = Object.keys(DEFAULT_CRITIC_THRESHOLDS) as (keyof CriticThresholds)[];

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isModelRef(value: unknown): value is ModelRef {
  return isRecord(value) && typeof value.provider === "string" && typeof value.modelId === "string";
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1;
}

function isConcurrentImplLimit(value: unknown): value is number {
  return isPositiveInteger(value) && value <= 16;
}

function defaultRoleSettings(): Record<WorkerRole, RoleSettingsRecord> {
  return Object.fromEntries(WORKER_ROLES.map((role) => [
    role,
    { model: null, reasoningEffort: DEFAULT_ROLE_REASONING_EFFORT[role] },
  ])) as Record<WorkerRole, RoleSettingsRecord>;
}

export function resolveEffectiveReasoningEffort(
  model: { readonly reasoning: boolean; readonly thinkingLevelMap?: Readonly<Record<string, string | null | undefined>> },
  requested: ReasoningEffort,
): ReasoningEffort {
  if (!model.reasoning) return "off";
  const map = model.thinkingLevelMap;
  if (map?.[requested] !== null) return requested;

  const requestedIndex = REASONING_EFFORTS.indexOf(requested);
  let closest: ReasoningEffort = "off";
  let closestDistance = Infinity;
  for (const [index, level] of REASONING_EFFORTS.entries()) {
    const distance = Math.abs(index - requestedIndex);
    if (distance < closestDistance && (level === "off" || map[level] !== null)) {
      closest = level;
      closestDistance = distance;
    }
  }
  return closest;
}

export interface ModelManagerOptions {
  readonly statePaths: StatePaths;
  readonly ledger: Ledger;
  readonly secretStore: SecretStore;
  readonly scriptedModel?: ScriptedModelSpec;
  readonly scriptedHandler?: ScriptedModelHandler;
  readonly autoClassifyFaux?: boolean;
  readonly counter?: ExternalCounter;
}

function fsyncDirectory(dir: string): void {
  let fd: number | undefined;
  try {
    fd = fs.openSync(dir, "r");
    fs.fsyncSync(fd);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EINVAL" && code !== "EPERM" && code !== "EISDIR") throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function writeJsonAtomic(filePath: string, value: unknown): void {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tempPath = path.join(dir, `.${base}.${crypto.randomBytes(6).toString("hex")}.tmp`);
  const fd = fs.openSync(tempPath, "wx", 0o600);
  try {
    fs.writeFileSync(fd, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    fs.fsyncSync(fd);
  } catch (error) {
    fs.closeSync(fd);
    fs.rmSync(tempPath, { force: true });
    throw error;
  }
  fs.closeSync(fd);
  try {
    fs.chmodSync(tempPath, 0o600);
    fs.renameSync(tempPath, filePath);
    fsyncDirectory(dir);
  } catch (error) {
    fs.rmSync(tempPath, { force: true });
    throw error;
  }
}

function providerSortWeight(id: string): number {
  const idx = PREFERRED_PROVIDERS.indexOf(id);
  return idx === -1 ? PREFERRED_PROVIDERS.length : idx;
}

export class ModelManager {
  readonly settingsPath: string;
  readonly #ledger: Ledger;
  readonly #secrets: SecretStore;
  readonly #credentialStore: NeulCredentialStore;
  readonly #models: MutableModels;
  readonly #scripted?: ReturnType<typeof createScriptedModels>;
  readonly #autoClassifyFaux: boolean;

  constructor(options: ModelManagerOptions) {
    this.settingsPath = path.join(options.statePaths.configDir, "settings.json");
    this.#ledger = options.ledger;
    this.#secrets = options.secretStore;
    this.#credentialStore = new NeulCredentialStore(options.secretStore);
    this.#models = builtinModels({
      credentials: this.#credentialStore,
      authContext: {
        env: async () => undefined,
        fileExists: async () => false,
      },
    });
    const scriptedSpec = options.scriptedHandler ?? options.scriptedModel;
    if (scriptedSpec !== undefined) {
      this.#scripted = createScriptedModels(scriptedSpec, { counter: options.counter });
      const fauxProvider = this.#scripted.models.getProvider("faux");
      if (fauxProvider) {
        this.#models.setProvider(fauxProvider);
      }
      this.#autoClassifyFaux = options.autoClassifyFaux ?? true;
    } else {
      this.#autoClassifyFaux = false;
    }
  }

  get models(): MutableModels {
    return this.#models;
  }

  get credentialStore(): NeulCredentialStore {
    return this.#credentialStore;
  }

  get scriptedModelRef(): ModelRef | undefined {
    return this.#scripted?.modelRef;
  }

  getInProcessCallCount(): number {
    return this.#scripted?.getInProcessCallCount() ?? 0;
  }

  getSettings(): OwnerSettings {
    let raw: string;
    try {
      raw = fs.readFileSync(this.settingsPath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return {
          version: 1,
          defaultPrivacyTier: "public",
          defaultModel: null,
          gitIdentity: { ...DEFAULT_GIT_IDENTITY },
          providers: {},
          roles: defaultRoleSettings(),
          maxConcurrentImplPerTask: DEFAULT_MAX_CONCURRENT_IMPL,
          criticThresholds: { ...DEFAULT_CRITIC_THRESHOLDS },
        };
      }
      throw error;
    }
    const parsed = JSON.parse(raw) as Partial<OwnerSettings> | null;
    const defaultPrivacyTier = isPrivacyTier(parsed?.defaultPrivacyTier) ? parsed.defaultPrivacyTier : "public";
    const defaultModel = isModelRef(parsed?.defaultModel)
      ? { provider: parsed.defaultModel.provider, modelId: parsed.defaultModel.modelId }
      : null;
    let gitIdentity = { ...DEFAULT_GIT_IDENTITY };
    if (parsed?.gitIdentity !== undefined) {
      try {
        gitIdentity = normalizeGitIdentity(parsed.gitIdentity);
      } catch (error) {
        if (!(error instanceof SettingsError)) throw error;
      }
    }
    const providers: Record<string, ProviderSettingsRecord> = {};
    if (parsed?.providers && typeof parsed.providers === "object" && !Array.isArray(parsed.providers)) {
      for (const [id, entry] of Object.entries(parsed.providers)) {
        if (!entry || typeof entry !== "object") continue;
        const privacyTier = isPrivacyTier(entry.privacyTier) ? entry.privacyTier : null;
        providers[id] = {
          providerId: id,
          privacyTier,
          enabled: typeof entry.enabled === "boolean" ? entry.enabled : true,
          secretName: typeof entry.secretName === "string" ? entry.secretName : null,
          updatedAt: typeof entry.updatedAt === "string" ? entry.updatedAt : new Date(0).toISOString(),
        };
      }
    }
    const roles = defaultRoleSettings();
    for (const role of WORKER_ROLES) {
      const record = parsed?.roles?.[role];
      if (!isRecord(record)) continue;
      const { model, reasoningEffort } = record;
      roles[role] = {
        model: isModelRef(model) ? { provider: model.provider, modelId: model.modelId } : null,
        reasoningEffort: isReasoningEffort(reasoningEffort) ? reasoningEffort : roles[role].reasoningEffort,
      };
    }
    const criticThresholds = { ...DEFAULT_CRITIC_THRESHOLDS };
    for (const key of CRITIC_THRESHOLD_KEYS) {
      const value = parsed?.criticThresholds?.[key];
      if (isPositiveInteger(value)) criticThresholds[key] = value;
    }
    const maxConcurrentImplPerTask = isConcurrentImplLimit(parsed?.maxConcurrentImplPerTask)
      ? parsed.maxConcurrentImplPerTask
      : DEFAULT_MAX_CONCURRENT_IMPL;
    return { version: 1, defaultPrivacyTier, defaultModel, gitIdentity, providers, roles, maxConcurrentImplPerTask, criticThresholds };
  }

  #saveSettings(settings: OwnerSettings): void {
    writeJsonAtomic(this.settingsPath, settings);
  }

  #effectiveProviderState(settings: OwnerSettings, providerId: string): {
    privacyTier: PrivacyTier | null;
    enabled: boolean;
    secretName: string | null;
  } {
    const entry = settings.providers[providerId];
    if (entry) {
      return {
        privacyTier: entry.privacyTier,
        enabled: entry.enabled,
        secretName: entry.secretName,
      };
    }
    if (providerId === "faux" && this.#autoClassifyFaux && this.#scripted !== undefined) {
      return {
        privacyTier: "private",
        enabled: true,
        secretName: null,
      };
    }
    return {
      privacyTier: null,
      enabled: true,
      secretName: null,
    };
  }

  async hasProviderCredential(providerId: string): Promise<boolean> {
    if (providerId === "faux") {
      return this.#scripted !== undefined;
    }
    const stored = await this.#credentialStore.read(providerId);
    if (!stored) return false;
    const authCheck = await this.#models.checkAuth(providerId);
    return authCheck !== undefined;
  }

  async configureProvider(
    providerId: string,
    input: { readonly apiKey?: string | null; readonly privacyTier?: PrivacyTier | null; readonly enabled?: boolean },
  ): Promise<ProviderSettingsView> {
    const provider = this.#models.getProvider(providerId);
    if (!provider) {
      throw new SettingsError(404, "unknown_provider", `Unknown model provider: ${providerId}`);
    }
    if (input.privacyTier !== undefined && input.privacyTier !== null && !isPrivacyTier(input.privacyTier)) {
      throw new SettingsError(400, "invalid_privacy_tier", `Invalid privacy tier: ${String(input.privacyTier)}`);
    }
    if (input.enabled !== undefined && typeof input.enabled !== "boolean") {
      throw new SettingsError(400, "bad_request", "Expected boolean for enabled");
    }

    const secretName = providerSecretName(providerId);
    if (input.apiKey !== undefined) {
      if (input.apiKey === null || input.apiKey === "") {
        await this.#credentialStore.delete(providerId);
      } else if (typeof input.apiKey === "string") {
        const trimmed = input.apiKey.trim();
        if (!trimmed) {
          throw new SettingsError(400, "bad_request", "API key cannot be whitespace-only");
        }
        await this.#credentialStore.modify(providerId, async () => ({
          type: "api_key",
          key: trimmed,
        }));
      } else {
        throw new SettingsError(400, "bad_request", "Expected string or null for apiKey");
      }
    }

    const hasApiKey = await this.hasProviderCredential(providerId);
    const settings = this.getSettings();
    const current = this.#effectiveProviderState(settings, providerId);
    const nextTier = input.privacyTier !== undefined ? input.privacyTier : current.privacyTier;
    const nextEnabled = input.enabled !== undefined ? input.enabled : current.enabled;
    const nowIso = new Date().toISOString();

    const updatedRecord: ProviderSettingsRecord = {
      providerId,
      privacyTier: nextTier,
      enabled: nextEnabled,
      secretName: providerId !== "faux" && hasApiKey ? secretName : null,
      updatedAt: nowIso,
    };
    const nextSettings: OwnerSettings = {
      ...settings,
      providers: {
        ...settings.providers,
        [providerId]: updatedRecord,
      },
    };
    this.#saveSettings(nextSettings);
    this.#ledger.appendEvent({
      type: "settings.provider.updated",
      ref: "owner",
      commandId: null,
      data: {
        providerId,
        hasApiKey,
        privacyTier: nextTier,
        enabled: nextEnabled,
      },
    });
    return this.#buildProviderView(providerId, nextSettings, hasApiKey);
  }

  async deleteProviderKey(providerId: string): Promise<ProviderSettingsView> {
    const provider = this.#models.getProvider(providerId);
    if (!provider) {
      throw new SettingsError(404, "unknown_provider", `Unknown model provider: ${providerId}`);
    }
    await this.#credentialStore.delete(providerId);
    const settings = this.getSettings();
    const current = this.#effectiveProviderState(settings, providerId);
    const nowIso = new Date().toISOString();
    const nextSettings: OwnerSettings = {
      ...settings,
      providers: {
        ...settings.providers,
        [providerId]: {
          providerId,
          privacyTier: current.privacyTier,
          enabled: current.enabled,
          secretName: null,
          updatedAt: nowIso,
        },
      },
    };
    this.#saveSettings(nextSettings);
    this.#ledger.appendEvent({
      type: "settings.provider.updated",
      ref: "owner",
      commandId: null,
      data: {
        providerId,
        hasApiKey: false,
        privacyTier: current.privacyTier,
        enabled: current.enabled,
      },
    });
    return this.#buildProviderView(providerId, nextSettings, false);
  }

  #validateModelRef(value: unknown, field: string): ModelRef | null {
    if (value === null) return null;
    if (!isModelRef(value)) {
      throw new SettingsError(400, "bad_request", `Expected { provider, modelId } or null for ${field}`);
    }
    const { provider, modelId } = value;
    if (!this.#models.getModel(provider, modelId)) {
      throw new SettingsError(404, "unknown_model", `Unknown model ${provider}/${modelId}`);
    }
    return { provider, modelId };
  }

  #applyRoleDefaults(roles: OwnerSettings["roles"], patch: RoleDefaultsPatch): OwnerSettings["roles"] {
    if (!isRecord(patch)) {
      throw new SettingsError(400, "bad_request", "Expected an object for roles");
    }
    const next = { ...roles };
    for (const [role, entry] of Object.entries(patch)) {
      if (!isWorkerRole(role)) {
        throw new SettingsError(400, "bad_request", `Unknown worker role: ${role}`);
      }
      if (!isRecord(entry)) {
        throw new SettingsError(400, "bad_request", `Expected an object for roles.${role}`);
      }
      const { model, reasoningEffort } = entry;
      if (reasoningEffort !== undefined && !isReasoningEffort(reasoningEffort)) {
        throw new SettingsError(400, "bad_request", `Invalid reasoning effort for roles.${role}`);
      }
      next[role] = {
        model: model === undefined ? roles[role].model : this.#validateModelRef(model, `roles.${role}.model`),
        reasoningEffort: reasoningEffort ?? roles[role].reasoningEffort,
      };
    }
    return next;
  }

  updateRoleDefaults(patch: RoleDefaultsPatch): OwnerSettings {
    const current = this.getSettings();
    const roles = this.#applyRoleDefaults(current.roles, patch);
    const next = { ...current, roles };
    this.#saveSettings(next);
    this.#ledger.appendEvent({
      type: "settings.roles.updated",
      ref: "owner",
      commandId: null,
      data: { roles },
    });
    return next;
  }

  updateDefaults(input: {
    readonly defaultPrivacyTier?: PrivacyTier;
    readonly defaultModel?: ModelRef | null;
    readonly gitIdentity?: GitIdentity;
    readonly roles?: RoleDefaultsPatch;
    readonly maxConcurrentImplPerTask?: number;
    readonly criticThresholds?: CriticThresholds;
  }): OwnerSettings {
    const current = this.getSettings();
    let defaultPrivacyTier = current.defaultPrivacyTier;
    if (input.defaultPrivacyTier !== undefined) {
      if (!isPrivacyTier(input.defaultPrivacyTier)) {
        throw new SettingsError(400, "invalid_privacy_tier", `Invalid privacy tier: ${String(input.defaultPrivacyTier)}`);
      }
      defaultPrivacyTier = input.defaultPrivacyTier;
    }
    const defaultModel = input.defaultModel === undefined
      ? current.defaultModel
      : this.#validateModelRef(input.defaultModel, "defaultModel");
    const maxConcurrentImplPerTask = input.maxConcurrentImplPerTask ?? current.maxConcurrentImplPerTask;
    if (input.maxConcurrentImplPerTask !== undefined && !isConcurrentImplLimit(input.maxConcurrentImplPerTask)) {
      throw new SettingsError(400, "bad_request", "maxConcurrentImplPerTask must be an integer between 1 and 16");
    }
    const criticThresholds = { ...current.criticThresholds };
    if (input.criticThresholds !== undefined) {
      for (const key of CRITIC_THRESHOLD_KEYS) {
        const value = input.criticThresholds?.[key];
        if (!isPositiveInteger(value)) {
          throw new SettingsError(400, "bad_request", `criticThresholds.${key} must be an integer of at least 1`);
        }
        criticThresholds[key] = value;
      }
    }
    const next: OwnerSettings = {
      ...current,
      defaultPrivacyTier,
      defaultModel,
      gitIdentity: input.gitIdentity === undefined ? current.gitIdentity : normalizeGitIdentity(input.gitIdentity),
      roles: input.roles === undefined ? current.roles : this.#applyRoleDefaults(current.roles, input.roles),
      maxConcurrentImplPerTask,
      criticThresholds,
    };
    this.#saveSettings(next);
    this.#ledger.appendEvent({
      type: "settings.defaults.updated",
      ref: "owner",
      commandId: null,
      data: {
        defaultPrivacyTier: next.defaultPrivacyTier,
        defaultModel: next.defaultModel,
        gitIdentity: next.gitIdentity,
        ...(input.roles !== undefined ? { roles: next.roles } : {}),
        ...(input.maxConcurrentImplPerTask !== undefined ? { maxConcurrentImplPerTask: next.maxConcurrentImplPerTask } : {}),
        ...(input.criticThresholds !== undefined ? { criticThresholds: next.criticThresholds } : {}),
      },
    });
    return next;
  }

  async resolveModelForTier(requiredTier: PrivacyTier, requested?: ModelRef | null): Promise<ModelResolutionResult> {
    const settings = this.getSettings();
    const explicit = requested !== undefined ? requested : settings.defaultModel;
    if (explicit !== null) {
      const provider = this.#models.getProvider(explicit.provider);
      const model = this.#models.getModel(explicit.provider, explicit.modelId);
      if (!provider || !model) {
        return {
          ok: false,
          code: "model_not_found",
          message: `Selected model ${explicit.provider}/${explicit.modelId} is unavailable. Open Settings (/settings) to choose an eligible model.`,
          requiredTier,
          settingsPath: "/settings",
        };
      }
      const state = this.#effectiveProviderState(settings, provider.id);
      if (!state.enabled) {
        return {
          ok: false,
          code: "provider_disabled",
          message: `Provider ${provider.id} is disabled. Open Settings (/settings) to enable it or choose another model.`,
          requiredTier,
          settingsPath: "/settings",
        };
      }
      const hasCredential = await this.hasProviderCredential(provider.id);
      if (!hasCredential) {
        return {
          ok: false,
          code: "missing_api_key",
          message: `Provider ${provider.id} has no API key configured. Open Settings (/settings) to add an API key and classify its privacy tier.`,
          requiredTier,
          settingsPath: "/settings",
        };
      }
      if (state.privacyTier === null) {
        return {
          ok: false,
          code: "unclassified_model",
          message: `Provider ${provider.id} is not classified for a privacy tier yet. Open Settings (/settings) to classify it as public or private.`,
          requiredTier,
          settingsPath: "/settings",
        };
      }
      if (!canAccessTier(state.privacyTier, requiredTier)) {
        return {
          ok: false,
          code: "under_tier_model",
          message: `Model ${explicit.provider}/${explicit.modelId} is classified as ${state.privacyTier} and cannot handle ${requiredTier} conversations. Open Settings (/settings) to configure or classify a ${requiredTier} provider.`,
          requiredTier,
          settingsPath: "/settings",
        };
      }
      return {
        ok: true,
        modelRef: explicit,
        providerTier: state.privacyTier,
      };
    }

    const providers = [...this.#models.getProviders()].sort(
      (a, b) => providerSortWeight(a.id) - providerSortWeight(b.id) || a.id.localeCompare(b.id),
    );
    let sawUnclassifiedWithKey = false;
    let sawUnderTierWithKey = false;

    for (const provider of providers) {
      const state = this.#effectiveProviderState(settings, provider.id);
      if (!state.enabled) continue;
      const models = provider.getModels();
      if (models.length === 0) continue;
      const hasCredential = await this.hasProviderCredential(provider.id);
      if (!hasCredential) continue;
      if (state.privacyTier === null) {
        sawUnclassifiedWithKey = true;
        continue;
      }
      if (!canAccessTier(state.privacyTier, requiredTier)) {
        sawUnderTierWithKey = true;
        continue;
      }
      const chosen = provider.id === "faux" && this.#scripted
        ? this.#scripted.modelRef
        : { provider: provider.id, modelId: models[0]!.id };
      return {
        ok: true,
        modelRef: chosen,
        providerTier: state.privacyTier,
      };
    }

    if (sawUnclassifiedWithKey) {
      return {
        ok: false,
        code: "unclassified_model",
        message: `No classified model is available for ${requiredTier} conversations. Open Settings (/settings) to classify a configured provider's privacy tier.`,
        requiredTier,
        settingsPath: "/settings",
      };
    }
    if (sawUnderTierWithKey) {
      return {
        ok: false,
        code: "under_tier_model",
        message: `No ${requiredTier}-tier model is configured (only public-tier providers exist). Open Settings (/settings) to configure and classify a ${requiredTier} provider.`,
        requiredTier,
        settingsPath: "/settings",
      };
    }
    return {
      ok: false,
      code: "no_eligible_model",
      message: `No classified model is configured for ${requiredTier} conversations. Open Settings (/settings) to add a provider API key and classify its privacy tier.`,
      requiredTier,
      settingsPath: "/settings",
    };
  }

  async resolveModelForRole(
    role: WorkerRole,
    requiredTier: PrivacyTier,
    overrides?: { readonly model?: ModelRef | null; readonly reasoningEffort?: ReasoningEffort },
  ): Promise<RoleModelResolutionResult> {
    const roleSettings = this.getSettings().roles[role];
    const requestedModel = overrides?.model !== undefined ? overrides.model : roleSettings?.model;
    const requestedEffort = overrides?.reasoningEffort ?? roleSettings?.reasoningEffort ?? DEFAULT_ROLE_REASONING_EFFORT[role];
    const result = await this.resolveModelForTier(requiredTier, requestedModel ?? undefined);
    if (!result.ok) return result;

    const model = this.#models.getModel(result.modelRef.provider, result.modelRef.modelId);
    const effectiveEffort = model ? resolveEffectiveReasoningEffort(model, requestedEffort) : "off";
    return { ...result, requestedEffort, effectiveEffort };
  }

  async getSettingsView(): Promise<SettingsView> {
    const settings = this.getSettings();
    const registered = [...this.#models.getProviders()].sort(
      (a, b) => providerSortWeight(a.id) - providerSortWeight(b.id) || a.id.localeCompare(b.id),
    );
    const providers: ProviderSettingsView[] = [];
    const publicModels: EligibleModelOption[] = [];
    const privateModels: EligibleModelOption[] = [];

    for (const provider of registered) {
      const hasKey = await this.hasProviderCredential(provider.id);
      const view = this.#buildProviderView(provider.id, settings, hasKey);
      providers.push(view);
      if (view.enabled && view.hasApiKey && view.privacyTier !== null) {
        for (const model of view.models) {
          const item: EligibleModelOption = {
            provider: view.id,
            modelId: model.id,
            name: model.name,
            privacyTier: view.privacyTier,
          };
          if (canAccessTier(view.privacyTier, "public")) publicModels.push(item);
          if (canAccessTier(view.privacyTier, "private")) privateModels.push(item);
        }
      }
    }

    return {
      defaultPrivacyTier: settings.defaultPrivacyTier,
      defaultModel: settings.defaultModel,
      gitIdentity: settings.gitIdentity,
      roles: settings.roles,
      maxConcurrentImplPerTask: settings.maxConcurrentImplPerTask,
      criticThresholds: settings.criticThresholds,
      providers,
      eligibleModels: {
        public: publicModels,
        private: privateModels,
      },
      secrets: this.#secrets.listSecrets(),
    };
  }

  #buildProviderView(providerId: string, settings: OwnerSettings, hasApiKey: boolean): ProviderSettingsView {
    const provider = this.#models.getProvider(providerId);
    if (!provider) {
      throw new SettingsError(404, "unknown_provider", `Unknown model provider: ${providerId}`);
    }
    const state = this.#effectiveProviderState(settings, providerId);
    const eligibleFor: PrivacyTier[] = [];
    if (state.enabled && hasApiKey && state.privacyTier !== null) {
      if (canAccessTier(state.privacyTier, "public")) eligibleFor.push("public");
      if (canAccessTier(state.privacyTier, "private")) eligibleFor.push("private");
    }
    const models = provider.getModels().map((m) => ({
      id: m.id,
      name: m.name,
      api: m.api,
      reasoning: m.reasoning,
      contextWindow: m.contextWindow,
      maxTokens: m.maxTokens,
    }));
    return {
      id: provider.id,
      name: provider.name,
      hasApiKey,
      secretName: providerId !== "faux" && hasApiKey ? providerSecretName(providerId) : state.secretName,
      privacyTier: state.privacyTier,
      enabled: state.enabled,
      eligibleFor,
      models,
    };
  }
}
