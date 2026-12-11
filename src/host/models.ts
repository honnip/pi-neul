import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AuthOperationOptions, Credential, CredentialInfo, CredentialStore } from "@earendil-works/pi-ai";
import type { MutableModels } from "@earendil-works/pi-ai/models";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import type { ModelRef } from "@earendil-works/pi-durable";
import {
  type CatalogModelOwnerPatch,
  type CatalogModelSyncInput,
  type CriticThresholds,
  type GitIdentity,
  type Ledger,
  type ModelCatalogEntry,
  type ModelPricing,
  type PrivacyTier,
  type ReasoningEffort,
  type RoleOutcomeFilter,
  type RoleOutcomeInput,
  type RoleOutcomeRecord,
  type RoleOutcomeSummary,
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
  SCRIPTED_PROVIDER_ID,
  createScriptedModels,
  type ScriptedModelHandler,
  type ScriptedModelSpec,
  type ScriptedProviderSpec,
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
  | "bad_request"
  | "config_changed"
  | "unknown_rule";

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
  #revision = 0;

  constructor(secrets: SecretStore) {
    this.#secrets = secrets;
  }

  /** Bumped on every stored credential change; part of `ModelManager.configRevision`. */
  get revision(): number {
    return this.#revision;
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
          this.#revision++;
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
        this.#revision++;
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
  /** The owner's model-level tier, overriding the provider's classification. */
  readonly tierOverride: PrivacyTier | null;
  readonly effectiveTier: PrivacyTier | null;
  readonly pricing: ModelPricing;
}

/** One live model with its catalog record: the tier and price Neul routes by. */
export interface CatalogModelView {
  readonly provider: string;
  readonly providerName: string;
  readonly modelId: string;
  readonly name: string;
  readonly providerTier: PrivacyTier | null;
  readonly tierOverride: PrivacyTier | null;
  /** `tierOverride ?? providerTier`; `null` (unclassified) cannot handle any work. */
  readonly effectiveTier: PrivacyTier | null;
  readonly hasApiKey: boolean;
  readonly providerEnabled: boolean;
  readonly eligibleFor: readonly PrivacyTier[];
  readonly pricing: ModelPricing;
  readonly reasoning: boolean;
  readonly contextWindow: number;
  readonly maxTokens: number;
}

export interface CatalogModelUpdate {
  readonly privacyTierOverride?: PrivacyTier | null;
  readonly pricing?: {
    readonly inputPerMtok?: number | null;
    readonly outputPerMtok?: number | null;
    readonly cacheReadPerMtok?: number | null;
    readonly cacheWritePerMtok?: number | null;
  } | null;
}

/** Result of a pluggable availability check (rate limits, concurrency, budget caps); Stage 4B budgets hook in here. */
export interface ModelAvailabilityCheck {
  readonly allowed: boolean;
  readonly code?: "rate_limited" | "concurrency_full" | "budget_cap_reached";
  readonly reason?: string;
  readonly retryAfterMs?: number;
}

export type ModelAvailabilityChecker = (input: {
  readonly provider: string;
  readonly modelId: string;
  readonly privacyTier: PrivacyTier;
  readonly pricingKnown: boolean;
  readonly scopeRef?: string;
  readonly role?: WorkerRole;
}) => ModelAvailabilityCheck | Promise<ModelAvailabilityCheck>;

/** What a model selection is for: it feeds the availability check and the selection reason. */
export interface ModelSelectionContext {
  readonly role?: WorkerRole;
  readonly scopeRef?: string;
  /** Prefer reasoning models in automatic selection (the requested effort is not `off`). */
  readonly preferReasoning?: boolean;
  /** Where an explicitly requested model came from, e.g. "chat model" or "lead task override". */
  readonly source?: string;
}

/** Token usage of one or more model calls; cache tokens are priced at their own rates. */
export interface ModelUsage {
  readonly input: number;
  readonly output: number;
  readonly cacheRead?: number;
  readonly cacheWrite?: number;
}

export interface UsageCost {
  /** `null` when any used token class has no known price; never `0` for an unknown price. */
  readonly costUsd: number | null;
  readonly unpricedTokens: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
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
  /** Catalog models of providers with a credential (the full catalog is `GET /api/models/catalog`). */
  readonly catalog: readonly CatalogModelView[];
  readonly roleOutcomes: readonly RoleOutcomeSummary[];
  readonly secrets: readonly SecretMeta[];
}

export type ModelDenialCode =
  | "no_eligible_model"
  | "unclassified_model"
  | "under_tier_model"
  | "missing_api_key"
  | "provider_disabled"
  | "model_not_found"
  | NonNullable<ModelAvailabilityCheck["code"]>;

export interface ModelFallback {
  readonly provider: string;
  readonly modelId: string;
  readonly reason: string;
}

export type ModelResolutionResult =
  | {
      readonly ok: true;
      readonly modelRef: ModelRef;
      /** The model's effective tier (its override, else its provider's classification). */
      readonly providerTier: PrivacyTier;
      readonly selectionMode: "explicit" | "automatic";
      readonly selectionReason: string;
      readonly fallbackFrom?: readonly ModelFallback[];
      readonly pricingKnown: boolean;
    }
  | {
      readonly ok: false;
      readonly code: ModelDenialCode;
      readonly message: string;
      readonly requiredTier: PrivacyTier;
      readonly settingsPath: "/settings";
      readonly requestedModel?: ModelRef;
      /** Models that qualify right now; an explicit model is never replaced by one of them automatically. */
      readonly alternatives: readonly EligibleModelOption[];
      readonly retryAfterMs?: number;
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
  /** Further scripted providers next to `faux` (only with a scripted model or handler). */
  readonly extraProviders?: readonly ScriptedProviderSpec[];
  readonly counter?: ExternalCounter;
}

const UNKNOWN_PRICING: ModelPricing = Object.freeze({
  inputPerMtok: null,
  outputPerMtok: null,
  cacheReadPerMtok: null,
  cacheWritePerMtok: null,
  source: "unknown",
});

function pricingOf(entry: ModelCatalogEntry | undefined): ModelPricing {
  if (!entry || entry.pricingSource === "unknown") return UNKNOWN_PRICING;
  return {
    inputPerMtok: entry.priceInputPerMtok,
    outputPerMtok: entry.priceOutputPerMtok,
    cacheReadPerMtok: entry.priceCacheReadPerMtok,
    cacheWritePerMtok: entry.priceCacheWritePerMtok,
    source: entry.pricingSource,
  };
}

/** Live pi-ai model metadata as a catalog row; a model without a positive input or output price is unpriced. */
function catalogSyncInput(
  provider: string,
  model: {
    readonly id: string;
    readonly name: string;
    readonly reasoning: boolean;
    readonly contextWindow: number;
    readonly maxTokens: number;
    readonly cost: { readonly input: number; readonly output: number; readonly cacheRead: number; readonly cacheWrite: number };
  },
): CatalogModelSyncInput {
  const priced = model.cost.input > 0 || model.cost.output > 0;
  const rate = (value: number) => (priced && Number.isFinite(value) && value >= 0 ? value : null);
  return {
    provider,
    modelId: model.id,
    displayName: model.name,
    reasoningSupported: model.reasoning,
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
    priceInputPerMtok: rate(model.cost.input),
    priceOutputPerMtok: rate(model.cost.output),
    priceCacheReadPerMtok: rate(model.cost.cacheRead),
    priceCacheWritePerMtok: rate(model.cost.cacheWrite),
  };
}

function eligibleTiers(enabled: boolean, hasApiKey: boolean, tier: PrivacyTier | null): PrivacyTier[] {
  if (!enabled || !hasApiKey || tier === null) return [];
  return (["public", "private"] as const).filter((required) => canAccessTier(tier, required));
}

const modelLabel = (ref: { readonly provider: string; readonly modelId: string }) => `${ref.provider}/${ref.modelId}`;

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

function compareProviderIds(a: string, b: string): number {
  return providerSortWeight(a) - providerSortWeight(b) || a.localeCompare(b);
}

export class ModelManager {
  readonly settingsPath: string;
  readonly #ledger: Ledger;
  readonly #secrets: SecretStore;
  readonly #credentialStore: NeulCredentialStore;
  readonly #models: MutableModels;
  readonly #scripted?: ReturnType<typeof createScriptedModels>;
  readonly #autoClassifyFaux: boolean;
  /** Scripted providers (`faux` maps to `null`): keyless unless their fixture requires a key. */
  readonly #scriptedProviders = new Map<string, ScriptedProviderSpec | null>();
  /** Each provider's model list as last written to `model_catalog` (pi-ai republishes a new array on change). */
  readonly #syncedModels = new WeakMap<object, readonly unknown[]>();
  #availabilityChecker: ModelAvailabilityChecker | null = null;
  #settingsRevision = 0;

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
      this.#scripted = createScriptedModels(scriptedSpec, {
        counter: options.counter,
        ...(options.extraProviders ? { extraProviders: options.extraProviders } : {}),
      });
      for (const provider of this.#scripted.models.getProviders()) this.#models.setProvider(provider);
      this.#scriptedProviders.set(SCRIPTED_PROVIDER_ID, null);
      for (const extra of options.extraProviders ?? []) this.#scriptedProviders.set(extra.providerId, extra);
      this.#autoClassifyFaux = options.autoClassifyFaux ?? true;
    } else {
      this.#autoClassifyFaux = false;
    }
    this.#syncCatalog();
  }

  /** Writes new or changed live models into `model_catalog`, keeping the owner's tier overrides and prices. */
  #syncCatalog(): void {
    const entries: CatalogModelSyncInput[] = [];
    const synced: [object, readonly unknown[]][] = [];
    for (const provider of this.#models.getProviders()) {
      const models = provider.getModels();
      if (this.#syncedModels.get(provider) === models) continue;
      synced.push([provider, models]);
      for (const model of models) entries.push(catalogSyncInput(provider.id, model));
    }
    if (entries.length > 0) this.#ledger.syncCatalogModels(entries);
    for (const [provider, models] of synced) this.#syncedModels.set(provider, models);
  }

  /** Install (or clear with `null`) the availability hook consulted before any model is selected. */
  setAvailabilityChecker(checker: ModelAvailabilityChecker | null): void {
    this.#availabilityChecker = checker;
  }

  /** A scripted provider that needs no API key (`faux`, and fixtures that do not require one). */
  #isKeyless(providerId: string): boolean {
    return this.#scriptedProviders.has(providerId) && !this.#scriptedProviders.get(providerId)?.requiresApiKey;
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

  /**
   * Monotonic counter of routing-relevant configuration changes made through this manager: owner settings (providers,
   * defaults, role defaults), catalog overrides and stored credentials. A check that spans awaits compares it before
   * and after to tell whether its eligibility verdicts were made against one stable configuration.
   */
  get configRevision(): number {
    return this.#settingsRevision + this.#credentialStore.revision;
  }

  #saveSettings(settings: OwnerSettings): void {
    writeJsonAtomic(this.settingsPath, settings);
    this.#settingsRevision++;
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
    if (providerId === SCRIPTED_PROVIDER_ID && this.#autoClassifyFaux && this.#scripted !== undefined) {
      return {
        privacyTier: "private",
        enabled: true,
        secretName: null,
      };
    }
    return {
      privacyTier: this.#scriptedProviders.get(providerId)?.privacyTier ?? null,
      enabled: true,
      secretName: null,
    };
  }

  async hasProviderCredential(providerId: string): Promise<boolean> {
    if (providerId === SCRIPTED_PROVIDER_ID) {
      return this.#scripted !== undefined;
    }
    if (this.#isKeyless(providerId)) return true;
    const stored = await this.#credentialStore.read(providerId);
    if (!stored) return false;
    if (this.#scriptedProviders.has(providerId)) return true;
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
      secretName: !this.#isKeyless(providerId) && hasApiKey ? secretName : null,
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
    this.#syncCatalog();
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

  // -- catalog --------------------------------------------------------------------------------------------------

  /** Routing facts of every live model of `providers` (all providers by default), in provider preference order. */
  async #catalogViews(settings: OwnerSettings | undefined, providerIds?: ReadonlySet<string>): Promise<CatalogModelView[]> {
    this.#syncCatalog();
    const entries = settings && new Map(this.#ledger.listCatalogModels().map((entry) => [modelLabel(entry), entry]));
    const providers = [...this.#models.getProviders()]
      .filter((provider) => providerIds === undefined || providerIds.has(provider.id))
      .sort((a, b) => compareProviderIds(a.id, b.id));
    const views: CatalogModelView[] = [];
    for (const provider of providers) {
      const hasApiKey = await this.hasProviderCredential(provider.id);
      const state = this.#effectiveProviderState(settings ?? this.getSettings(), provider.id);
      for (const model of provider.getModels()) {
        const entry = entries
          ? entries.get(modelLabel({ provider: provider.id, modelId: model.id }))
          : this.#ledger.getCatalogModel(provider.id, model.id);
        const tierOverride = entry?.tierOverride ?? null;
        const effectiveTier = tierOverride ?? state.privacyTier;
        views.push({
          provider: provider.id,
          providerName: provider.name,
          modelId: model.id,
          name: model.name,
          providerTier: state.privacyTier,
          tierOverride,
          effectiveTier,
          hasApiKey,
          providerEnabled: state.enabled,
          eligibleFor: eligibleTiers(state.enabled, hasApiKey, effectiveTier),
          pricing: pricingOf(entry),
          reasoning: model.reasoning,
          contextWindow: model.contextWindow,
          maxTokens: model.maxTokens,
        });
      }
    }
    return views;
  }

  /** Every live model with its catalog tier, price and eligibility. */
  async listCatalog(): Promise<CatalogModelView[]> {
    return this.#catalogViews(this.getSettings());
  }

  async #catalogView(settings: OwnerSettings | undefined, ref: ModelRef): Promise<CatalogModelView | undefined> {
    return (await this.#catalogViews(settings, new Set([ref.provider]))).find((view) => view.modelId === ref.modelId);
  }

  getModelPricing(ref: ModelRef): ModelPricing {
    this.#syncCatalog();
    return pricingOf(this.#ledger.getCatalogModel(ref.provider, ref.modelId));
  }

  /**
   * Prices `usage` at the model's catalog rates. Tokens of a class without a known rate are reported as unpriced and
   * make the whole cost `null`: an unknown price is never recorded as `$0`.
   */
  estimateCost(ref: ModelRef, usage: ModelUsage): UsageCost {
    const pricing = this.getModelPricing(ref);
    const classes = [
      [usage.input, pricing.inputPerMtok],
      [usage.output, pricing.outputPerMtok],
      [usage.cacheRead ?? 0, pricing.cacheReadPerMtok],
      [usage.cacheWrite ?? 0, pricing.cacheWritePerMtok],
    ] as const;
    let cost = 0;
    let unpricedTokens = 0;
    for (const [tokens, rate] of classes) {
      if (tokens <= 0) continue;
      if (rate === null) unpricedTokens += tokens;
      else cost += (tokens * rate) / 1_000_000;
    }
    const inputTokens = usage.input + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
    return {
      costUsd: pricing.source === "unknown" || unpricedTokens > 0 ? null : cost,
      unpricedTokens: pricing.source === "unknown" ? inputTokens + usage.output : unpricedTokens,
      inputTokens,
      outputTokens: usage.output,
    };
  }

  /** The owner's model-level tier override and/or prices; recorded in `model_catalog` and as `settings.catalog.updated`. */
  async updateCatalogModel(provider: string, modelId: string, patch: CatalogModelUpdate): Promise<CatalogModelView> {
    if (!isRecord(patch)) throw new SettingsError(400, "bad_request", "Expected an object for the catalog update");
    for (const key of Object.keys(patch)) {
      if (key !== "privacyTierOverride" && key !== "pricing") throw new SettingsError(400, "bad_request", `Unknown field ${key}`);
    }
    if (!this.#models.getModel(provider, modelId)) {
      throw new SettingsError(404, "unknown_model", `Unknown model ${provider}/${modelId}`);
    }
    const { privacyTierOverride, pricing } = patch;
    if (privacyTierOverride !== undefined && privacyTierOverride !== null && !isPrivacyTier(privacyTierOverride)) {
      throw new SettingsError(400, "invalid_privacy_tier", `Invalid privacy tier: ${String(privacyTierOverride)}`);
    }
    const ownerPatch: CatalogModelOwnerPatch = {};
    if (privacyTierOverride !== undefined) ownerPatch.tierOverride = privacyTierOverride;
    if (pricing !== undefined) {
      if (pricing !== null && !isRecord(pricing)) {
        throw new SettingsError(400, "bad_request", "Expected an object or null for pricing");
      }
      for (const [key, value] of Object.entries(pricing ?? {})) {
        if (!["inputPerMtok", "outputPerMtok", "cacheReadPerMtok", "cacheWritePerMtok"].includes(key)) {
          throw new SettingsError(400, "bad_request", `Unknown field pricing.${key}`);
        }
        if (value !== null && !(typeof value === "number" && Number.isFinite(value) && value >= 0)) {
          throw new SettingsError(400, "bad_request", `pricing.${key} must be a non-negative number or null`);
        }
      }
      ownerPatch.pricing = pricing;
    }
    this.#syncCatalog();
    let entry = this.#ledger.updateCatalogModelOwner(provider, modelId, ownerPatch);
    this.#settingsRevision++;
    if (pricing === null) {
      // Cleared owner prices fall back to the live catalog's (or stay unknown) right away.
      this.#syncedModels.delete(this.#models.getProvider(provider)!);
      this.#syncCatalog();
      entry = this.#ledger.getCatalogModel(provider, modelId)!;
    }
    this.#ledger.appendEvent({
      type: "settings.catalog.updated",
      ref: "owner",
      commandId: null,
      data: { provider, modelId, tierOverride: entry.tierOverride, pricing: pricingOf(entry) },
    });
    return (await this.#catalogView(this.getSettings(), { provider, modelId }))!;
  }

  listRoleOutcomes(filter?: RoleOutcomeFilter): RoleOutcomeRecord[] {
    return this.#ledger.listRoleOutcomes(filter);
  }

  /** Records a run's samples (its final model and every earlier model) atomically: all of them or none. */
  recordRoleOutcomesBatch(inputs: readonly RoleOutcomeInput[]): RoleOutcomeRecord[] {
    return this.#ledger.recordRoleOutcomesBatch(inputs);
  }

  getRoleOutcomeSummaries(filter?: RoleOutcomeFilter): RoleOutcomeSummary[] {
    return this.#ledger.summarizeRoleOutcomes(filter);
  }

  // -- routing --------------------------------------------------------------------------------------------------

  async #checkAvailability(
    view: CatalogModelView, requiredTier: PrivacyTier, context: ModelSelectionContext,
  ): Promise<ModelAvailabilityCheck> {
    if (!this.#availabilityChecker) return { allowed: true };
    return this.#availabilityChecker({
      provider: view.provider,
      modelId: view.modelId,
      privacyTier: requiredTier,
      pricingKnown: view.pricing.source !== "unknown",
      ...(context.scopeRef !== undefined ? { scopeRef: context.scopeRef } : {}),
      ...(context.role !== undefined ? { role: context.role } : {}),
    });
  }

  /** Models that pass the privacy gate (enabled, credentialed, classified at or above `requiredTier`) and are available. */
  async #eligibleAlternatives(
    requiredTier: PrivacyTier, context: ModelSelectionContext,
  ): Promise<EligibleModelOption[]> {
    for (let pass = 0; pass < 5; pass++) {
      const revision = this.configRevision;
      const available: CatalogModelView[] = [];
      for (const view of await this.#catalogViews(this.getSettings())) {
        if (!view.eligibleFor.includes(requiredTier) || view.effectiveTier === null) continue;
        if ((await this.#checkAvailability(view, requiredTier, context)).allowed) available.push(view);
      }
      const options: EligibleModelOption[] = [];
      for (const view of available) {
        const current = await this.#revalidateCandidate(view, requiredTier);
        if (!current.ok) continue;
        options.push({
          provider: current.view.provider, modelId: current.view.modelId, name: current.view.name, privacyTier: current.tier,
        });
      }
      if (this.configRevision === revision) return options;
    }
    return [];
  }

  /**
   * Resolves the model for `requiredTier` work. An explicit model (`requested`, else the owner's `defaultModel`; `null`
   * means Automatic) must exist, be enabled, credentialed, classified at or above the tier and available; otherwise the
   * denial names the reason and lists eligible alternatives, and no other model is substituted. Automatic selection
   * only ever considers privacy-eligible models and falls back past unavailable ones in preference order.
   */
  async resolveModelForTier(
    requiredTier: PrivacyTier,
    requested?: ModelRef | null,
    context: ModelSelectionContext = {},
  ): Promise<ModelResolutionResult> {
    const settings = this.getSettings();
    const explicit = requested !== undefined ? requested : settings.defaultModel;
    if (explicit === null) return this.#resolveAutomatic(settings, requiredTier, context);
    const source = requested !== undefined ? (context.source ?? "requested model") : "default model";
    return this.#resolveExplicit(requiredTier, { provider: explicit.provider, modelId: explicit.modelId }, source, context);
  }

  async #revalidateCandidate(
    ref: ModelRef, requiredTier: PrivacyTier,
  ): Promise<{ ok: true; view: CatalogModelView; tier: PrivacyTier } |
    { ok: false; code: ModelDenialCode; message: string }> {
    const label = modelLabel(ref);
    const deny = (code: ModelDenialCode, message: string) => ({ ok: false as const, code, message });
    const view = this.#models.getModel(ref.provider, ref.modelId)
      ? await this.#catalogView(undefined, ref)
      : undefined;
    if (!view) {
      return deny("model_not_found", `Selected model ${label} is unavailable. Open Settings (/settings) to choose an eligible model.`);
    }
    if (!view.providerEnabled) {
      return deny("provider_disabled", `Provider ${view.provider} is disabled. Open Settings (/settings) to enable it or choose another model.`);
    }
    if (!view.hasApiKey) {
      return deny(
        "missing_api_key",
        `Provider ${view.provider} has no API key configured. Open Settings (/settings) to add an API key and classify its privacy tier.`,
      );
    }
    if (view.effectiveTier === null) {
      return deny(
        "unclassified_model",
        `Provider ${view.provider} is not classified for a privacy tier yet. Open Settings (/settings) to classify it as public or private.`,
      );
    }
    if (!canAccessTier(view.effectiveTier, requiredTier)) {
      return deny(
        "under_tier_model",
        `Model ${label} is classified as ${view.effectiveTier} and cannot handle ${requiredTier} conversations. Open Settings (/settings) to configure or classify a ${requiredTier} provider.`,
      );
    }
    return { ok: true, view, tier: view.effectiveTier };
  }

  async validateResolvedModel(
    ref: ModelRef, requiredTier: PrivacyTier, requested?: ModelRef | null,
  ): Promise<{ ok: true; tier: PrivacyTier } | { ok: false; code: ModelDenialCode; message: string }> {
    const candidate = await this.#revalidateCandidate(ref, requiredTier);
    if (!candidate.ok) return candidate;
    if (requested && modelLabel(requested) !== modelLabel(ref)) {
      const explicit = await this.#revalidateCandidate(requested, requiredTier);
      if (!explicit.ok) return explicit;
      return { ok: false, code: "model_not_found", message: "The resolved model differs from the explicitly selected model." };
    }
    return { ok: true, tier: candidate.tier };
  }

  async #resolveExplicit(
    requiredTier: PrivacyTier,
    explicit: ModelRef,
    source: string,
    context: ModelSelectionContext,
  ): Promise<ModelResolutionResult> {
    const label = modelLabel(explicit);
    const deny = async (code: ModelDenialCode, message: string, retryAfterMs?: number): Promise<ModelResolutionResult> => {
      const alternatives = await this.#eligibleAlternatives(requiredTier, context);
      const suggestion = alternatives.length > 0
        ? ` Eligible ${requiredTier} alternatives: ${alternatives.map(modelLabel).join(", ")}.`
        : "";
      return {
        ok: false,
        code,
        message: `${message}${suggestion}`,
        requiredTier,
        settingsPath: "/settings",
        requestedModel: explicit,
        alternatives,
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      };
    };
    const candidate = await this.#revalidateCandidate(explicit, requiredTier);
    if (!candidate.ok) return deny(candidate.code, candidate.message);
    const view = candidate.view;
    const availability = await this.#checkAvailability(view, requiredTier, context);
    if (!availability.allowed) {
      // The availability check yields: a downgrade, disable or removed credential that landed meanwhile is a
      // permanent ineligibility and must win over a transient availability denial.
      const rechecked = await this.#revalidateCandidate(explicit, requiredTier);
      if (!rechecked.ok) return deny(rechecked.code, rechecked.message);
      const code = availability.code ?? "rate_limited";
      return deny(
        code,
        `Model ${label} is unavailable right now (${code}${availability.reason ? `: ${availability.reason}` : ""}). ` +
          "Neul does not substitute another model for an explicitly selected one; wait, or choose another model in Settings (/settings).",
        availability.retryAfterMs,
      );
    }
    const current = await this.#revalidateCandidate(explicit, requiredTier);
    if (!current.ok) return deny(current.code, current.message);
    return {
      ok: true,
      modelRef: explicit,
      providerTier: current.tier,
      selectionMode: "explicit",
      selectionReason: `Explicit ${source}: ${label} (${current.tier} tier).`,
      pricingKnown: current.view.pricing.source !== "unknown",
    };
  }

  async #resolveAutomatic(
    settings: OwnerSettings, requiredTier: PrivacyTier, context: ModelSelectionContext,
  ): Promise<ModelResolutionResult> {
    const views = await this.#catalogViews(settings);
    // Stable: provider preference first, then (when reasoning is wanted) reasoning models within each provider.
    if (context.preferReasoning) {
      views.sort((a, b) => compareProviderIds(a.provider, b.provider) || Number(b.reasoning) - Number(a.reasoning));
    }
    let sawUnclassifiedWithKey = false;
    let sawUnderTierWithKey = false;
    const fallbackFrom: ModelFallback[] = [];
    const blocked: ModelAvailabilityCheck[] = [];
    let invalidated: { code: ModelDenialCode; message: string } | undefined;
    for (const view of views) {
      if (!view.providerEnabled || !view.hasApiKey) continue;
      if (view.effectiveTier === null) {
        sawUnclassifiedWithKey = true;
        continue;
      }
      if (!canAccessTier(view.effectiveTier, requiredTier)) {
        sawUnderTierWithKey = true;
        continue;
      }
      const availability = await this.#checkAvailability(view, requiredTier, context);
      const modelRef = { provider: view.provider, modelId: view.modelId };
      const current = await this.#revalidateCandidate(modelRef, requiredTier);
      if (!current.ok) {
        fallbackFrom.push({ ...modelRef, reason: current.code });
        invalidated ??= current;
        continue;
      }
      if (!availability.allowed) {
        const code = availability.code ?? "rate_limited";
        fallbackFrom.push({
          provider: view.provider,
          modelId: view.modelId,
          reason: availability.reason ? `${code}: ${availability.reason}` : code,
        });
        blocked.push({ ...availability, code });
        continue;
      }
      const fellBack = fallbackFrom.length > 0
        ? `; fell back from ${fallbackFrom.map((entry) => `${modelLabel(entry)} (${entry.reason})`).join(", ")}`
        : "";
      return {
        ok: true,
        modelRef,
        providerTier: current.tier,
        selectionMode: "automatic",
        selectionReason: `Automatic selection (${requiredTier} tier): ${modelLabel(view)}${fellBack}.`,
        ...(fallbackFrom.length > 0 ? { fallbackFrom } : {}),
        pricingKnown: current.view.pricing.source !== "unknown",
      };
    }

    const fail = (code: ModelDenialCode, message: string, retryAfterMs?: number): ModelResolutionResult => ({
      ok: false,
      code,
      message,
      requiredTier,
      settingsPath: "/settings",
      alternatives: [],
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    });
    if (blocked.length > 0) {
      const waits = blocked.flatMap((entry) => (entry.retryAfterMs !== undefined ? [entry.retryAfterMs] : []));
      return fail(
        blocked[0]!.code!,
        `Every model eligible for ${requiredTier} work is unavailable right now: ` +
          `${fallbackFrom.map((entry) => `${modelLabel(entry)} (${entry.reason})`).join(", ")}. ` +
          "Neul never falls back to an under-tier or unclassified model; wait, or adjust limits in Settings (/settings).",
        waits.length > 0 ? Math.min(...waits) : undefined,
      );
    }
    if (invalidated) return fail(invalidated.code, invalidated.message);
    if (sawUnclassifiedWithKey) {
      return fail(
        "unclassified_model",
        `No classified model is available for ${requiredTier} conversations. Open Settings (/settings) to classify a configured provider's privacy tier.`,
      );
    }
    if (sawUnderTierWithKey) {
      return fail(
        "under_tier_model",
        `No ${requiredTier}-tier model is configured (only public-tier providers exist). Open Settings (/settings) to configure and classify a ${requiredTier} provider.`,
      );
    }
    return fail(
      "no_eligible_model",
      `No classified model is configured for ${requiredTier} conversations. Open Settings (/settings) to add a provider API key and classify its privacy tier.`,
    );
  }

  /**
   * The model and reasoning effort for `role`: `overrides.model` when given (`null` selects Automatic), else the
   * role's configured model; without either, the owner's default model, else Automatic. `mode: "automatic"` ignores
   * every configured model.
   */
  async resolveModelForRole(
    role: WorkerRole,
    requiredTier: PrivacyTier,
    overrides?: {
      readonly model?: ModelRef | null;
      readonly reasoningEffort?: ReasoningEffort;
      readonly mode?: "automatic";
      /** Where `overrides.model` came from, for the selection reason. */
      readonly source?: string;
      readonly scopeRef?: string;
    },
  ): Promise<RoleModelResolutionResult> {
    const roleSettings = this.getSettings().roles[role];
    const fromOverride = overrides?.model !== undefined;
    const requestedModel = fromOverride ? overrides!.model : roleSettings?.model;
    const requestedEffort = overrides?.reasoningEffort ?? roleSettings?.reasoningEffort ?? DEFAULT_ROLE_REASONING_EFFORT[role];
    const context: ModelSelectionContext = {
      role,
      preferReasoning: requestedEffort !== "off",
      source: fromOverride ? (overrides?.source ?? `${role} override`) : `${role} role default`,
      ...(overrides?.scopeRef !== undefined ? { scopeRef: overrides.scopeRef } : {}),
    };
    const result = await this.resolveModelForTier(
      requiredTier,
      overrides?.mode === "automatic" || (fromOverride && requestedModel === null) ? null : (requestedModel ?? undefined),
      context,
    );
    if (!result.ok) return result;

    const model = this.#models.getModel(result.modelRef.provider, result.modelRef.modelId);
    const effectiveEffort = model ? resolveEffectiveReasoningEffort(model, requestedEffort) : "off";
    return { ...result, requestedEffort, effectiveEffort };
  }

  /**
   * The model for an audit route (task outcomes sent for review). It passes the same privacy and availability gate:
   * Automatic unless `requested` names a model, which is then never substituted.
   */
  resolveModelForAudit(requiredTier: PrivacyTier, requested?: ModelRef | null): Promise<ModelResolutionResult> {
    return this.resolveModelForTier(requiredTier, requested ?? null, { source: "audit model" });
  }

  async getSettingsView(): Promise<SettingsView> {
    const settings = this.getSettings();
    const views = await this.#catalogViews(settings);
    const providers: ProviderSettingsView[] = [];
    for (const provider of [...this.#models.getProviders()].sort((a, b) => compareProviderIds(a.id, b.id))) {
      const hasKey = await this.hasProviderCredential(provider.id);
      providers.push(this.#buildProviderView(provider.id, settings, hasKey));
    }
    const eligible = (tier: PrivacyTier): EligibleModelOption[] =>
      views.flatMap((view) => view.eligibleFor.includes(tier) && view.effectiveTier !== null
        ? [{ provider: view.provider, modelId: view.modelId, name: view.name, privacyTier: view.effectiveTier }]
        : []);

    return {
      defaultPrivacyTier: settings.defaultPrivacyTier,
      defaultModel: settings.defaultModel,
      gitIdentity: settings.gitIdentity,
      roles: settings.roles,
      maxConcurrentImplPerTask: settings.maxConcurrentImplPerTask,
      criticThresholds: settings.criticThresholds,
      providers,
      eligibleModels: {
        public: eligible("public"),
        private: eligible("private"),
      },
      catalog: views.filter((view) => view.hasApiKey),
      roleOutcomes: this.getRoleOutcomeSummaries(),
      secrets: this.#secrets.listSecrets(),
    };
  }

  #buildProviderView(providerId: string, settings: OwnerSettings, hasApiKey: boolean): ProviderSettingsView {
    const provider = this.#models.getProvider(providerId);
    if (!provider) {
      throw new SettingsError(404, "unknown_provider", `Unknown model provider: ${providerId}`);
    }
    this.#syncCatalog();
    const state = this.#effectiveProviderState(settings, providerId);
    const entries = new Map(this.#ledger.listCatalogModels(providerId).map((entry) => [entry.modelId, entry]));
    const models = provider.getModels().map((m): ProviderModelSummary => {
      const entry = entries.get(m.id);
      const tierOverride = entry?.tierOverride ?? null;
      return {
        id: m.id,
        name: m.name,
        api: m.api,
        reasoning: m.reasoning,
        contextWindow: m.contextWindow,
        maxTokens: m.maxTokens,
        tierOverride,
        effectiveTier: tierOverride ?? state.privacyTier,
        pricing: pricingOf(entry),
      };
    });
    return {
      id: provider.id,
      name: provider.name,
      hasApiKey,
      secretName: !this.#isKeyless(providerId) && hasApiKey ? providerSecretName(providerId) : state.secretName,
      privacyTier: state.privacyTier,
      enabled: state.enabled,
      eligibleFor: models.length === 0
        ? eligibleTiers(state.enabled, hasApiKey, state.privacyTier)
        : (["public", "private"] as const).filter((tier) =>
          state.enabled && hasApiKey && models.some((model) =>
            model.effectiveTier !== null && canAccessTier(model.effectiveTier, tier))),
      models,
    };
  }
}
