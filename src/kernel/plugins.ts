import type { HookRegistration, PromptSection, ToolRegistration, Wrap, Extension } from "@earendil-works/pi-durable";
import { ToolTask } from "@earendil-works/pi-durable";
import type { EventRecord } from "./ledger.ts";
import { type PrivacyTier, canAccessTier, isPrivacyTier } from "./refs.ts";

export type Capability = "fs.read" | "fs.write" | "process.spawn" | "net.egress";

export const CAPABILITIES: readonly Capability[] = ["fs.read", "fs.write", "process.spawn", "net.egress"];

export interface PluginManifest {
  name: string;
  contractVersion: 1;
  privacyTier: PrivacyTier;
  capabilities: readonly Capability[];
  requires?: readonly string[];
  provides?: readonly string[];
}

export type PluginEventHandler = (event: EventRecord) => void | Promise<void>;

/** What a plugin may do while registering. Every call is only valid during its own `register()`. */
export interface PluginContext {
  readonly manifest: PluginManifest;
  /** Capabilities granted to this plugin (its declared set, after grant validation). */
  readonly capabilities: readonly Capability[];
  registerTool(tool: ToolRegistration): void;
  wrapTool(toolName: string, wrapper: (tool: ToolRegistration) => ToolRegistration): void;
  registerSection(section: PromptSection): void;
  /** Hooks on tasks other than the built-in tool task (the kernel owns the tool gate). */
  registerHook(hook: HookRegistration): void;
  /** Provide a service named in `manifest.provides`. */
  provideService<T>(name: string, implementation: T): void;
  /** Get a service named in `manifest.requires`. */
  getService<T>(name: string): T;
  /** Observe completed transitions. Receiving an event never authorizes a side effect. */
  subscribe(handler: PluginEventHandler): void;
}

export interface NeulPlugin {
  manifest: PluginManifest;
  register(ctx: PluginContext): void | Promise<void>;
}

export interface ActivateOptions {
  /**
   * Owner-approved capability grants by plugin name. When given, every capability a plugin declares must be granted
   * (a plugin missing from the map is granted nothing). When omitted, declared capabilities are granted as declared.
   */
  readonly grants?: Readonly<Record<string, readonly Capability[]>>;
  /** Called when an event subscriber throws; defaults to ignoring the error. */
  readonly onSubscriberError?: (error: unknown, plugin: string, event: EventRecord) => void;
}

export class PluginValidationError extends Error {
  readonly plugin: string | undefined;
  constructor(message: string, plugin?: string) {
    super(plugin === undefined ? message : `plugin ${plugin}: ${message}`);
    this.name = "PluginValidationError";
    this.plugin = plugin;
  }
}

export const PLUGIN_NAME_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
export const SERVICE_NAME_PATTERN = /^[a-z][a-z0-9.-]*@[1-9][0-9]*$/;
/** Extension names the kernel uses itself. */
export const RESERVED_PLUGIN_NAMES: readonly string[] = ["neul-kernel-gate"];

type ServiceMap = Map<string, { provider: string; implementation: unknown }>;
type ContributorMap = Map<string, PluginManifest[]>;

/** Activation-local state; committed to the manager only once every plugin has registered successfully. */
interface Staging {
  readonly services: ServiceMap;
  readonly toolContributors: ContributorMap;
}

interface PluginState {
  readonly plugin: NeulPlugin;
  readonly manifest: PluginManifest;
  readonly capabilities: readonly Capability[];
  readonly tools: ToolRegistration[];
  readonly wraps: Wrap[];
  readonly sections: PromptSection[];
  readonly hooks: HookRegistration[];
  readonly subscribers: PluginEventHandler[];
}

function freezeManifest(manifest: PluginManifest): PluginManifest {
  return Object.freeze({
    name: manifest.name,
    contractVersion: manifest.contractVersion,
    privacyTier: manifest.privacyTier,
    capabilities: Object.freeze([...manifest.capabilities]),
    ...(manifest.requires !== undefined ? { requires: Object.freeze([...manifest.requires]) } : {}),
    ...(manifest.provides !== undefined ? { provides: Object.freeze([...manifest.provides]) } : {}),
  });
}

function validateManifest(manifest: PluginManifest, grants: ActivateOptions["grants"]): readonly Capability[] {
  const raw = manifest as unknown as Record<string, unknown>;
  const name = typeof raw["name"] === "string" ? raw["name"] : undefined;
  if (name === undefined || !PLUGIN_NAME_PATTERN.test(name)) {
    throw new PluginValidationError(`invalid plugin name ${JSON.stringify(raw["name"])} (lowercase kebab-case required)`);
  }
  if (raw["contractVersion"] !== 1) {
    throw new PluginValidationError(`unsupported contractVersion ${JSON.stringify(raw["contractVersion"])}`, name);
  }
  if (!isPrivacyTier(raw["privacyTier"])) {
    throw new PluginValidationError(`invalid privacyTier ${JSON.stringify(raw["privacyTier"])}`, name);
  }
  if (!Array.isArray(raw["capabilities"])) throw new PluginValidationError("capabilities must be an array", name);
  const seen = new Set<Capability>();
  for (const capability of raw["capabilities"] as unknown[]) {
    if (!(CAPABILITIES as readonly unknown[]).includes(capability)) {
      throw new PluginValidationError(`unknown capability ${JSON.stringify(capability)}`, name);
    }
    if (seen.has(capability as Capability)) {
      throw new PluginValidationError(`duplicate capability ${String(capability)}`, name);
    }
    seen.add(capability as Capability);
  }
  if (grants !== undefined) {
    const granted = grants[name] ?? [];
    for (const capability of seen) {
      if (!granted.includes(capability)) {
        throw new PluginValidationError(`capability ${capability} is declared but not granted`, name);
      }
    }
  }
  for (const field of ["requires", "provides"] as const) {
    const list = raw[field];
    if (list === undefined) continue;
    if (!Array.isArray(list)) throw new PluginValidationError(`${field} must be an array`, name);
    const unique = new Set<string>();
    for (const service of list as unknown[]) {
      if (typeof service !== "string" || !SERVICE_NAME_PATTERN.test(service)) {
        throw new PluginValidationError(`invalid versioned service name ${JSON.stringify(service)} in ${field}`, name);
      }
      if (unique.has(service)) throw new PluginValidationError(`duplicate service ${service} in ${field}`, name);
      unique.add(service);
    }
  }
  return Object.freeze([...seen]);
}

/** Validates, orders and activates plugins, and tracks which plugins contribute to each tool. */
export class PluginManager {
  readonly #states: PluginState[] = [];
  readonly #byName = new Map<string, PluginState>();
  readonly #services: ServiceMap = new Map();
  readonly #toolContributors: ContributorMap = new Map();
  #activated = false;
  #activating = false;
  #onSubscriberError: ActivateOptions["onSubscriberError"];

  /** Plugin manifests by tool name, for every plugin that registered or wrapped the tool. */
  get toolContributors(): ReadonlyMap<string, readonly PluginManifest[]> {
    return this.#toolContributors;
  }

  /**
   * Validates, orders and registers `plugins`. Atomic: all state is built in activation-local structures and committed
   * only when every plugin succeeds, so a failed activation leaves the manager unactivated, empty and retryable.
   * Concurrent calls are rejected while one is in flight.
   */
  async activate(plugins: readonly NeulPlugin[], options: ActivateOptions = {}): Promise<void> {
    if (this.#activated) throw new PluginValidationError("plugins are already activated");
    if (this.#activating) throw new PluginValidationError("plugin activation is already in progress");
    this.#activating = true;
    try {
      const staging: Staging = { services: new Map(), toolContributors: new Map() };
      const states = await this.#build(plugins, options, staging);
      // Commit.
      for (const state of states) {
        this.#states.push(state);
        this.#byName.set(state.manifest.name, state);
      }
      for (const [name, entry] of staging.services) this.#services.set(name, entry);
      for (const [name, list] of staging.toolContributors) this.#toolContributors.set(name, list);
      this.#onSubscriberError = options.onSubscriberError;
      this.#activated = true;
    } finally {
      this.#activating = false;
    }
  }

  async #build(plugins: readonly NeulPlugin[], options: ActivateOptions, staging: Staging): Promise<PluginState[]> {

    // 1. Validate each manifest and names.
    const validated: { plugin: NeulPlugin; manifest: PluginManifest; capabilities: readonly Capability[] }[] = [];
    const names = new Set<string>();
    for (const plugin of plugins) {
      if (plugin === null || typeof plugin !== "object" || typeof plugin.register !== "function") {
        throw new PluginValidationError("plugin must export { manifest, register }");
      }
      const capabilities = validateManifest(plugin.manifest, options.grants);
      const manifest = freezeManifest(plugin.manifest);
      if (names.has(manifest.name)) throw new PluginValidationError("duplicate plugin name", manifest.name);
      if (RESERVED_PLUGIN_NAMES.includes(manifest.name)) {
        throw new PluginValidationError("plugin name is reserved for the kernel", manifest.name);
      }
      names.add(manifest.name);
      validated.push({ plugin, manifest, capabilities });
    }

    // 2. Service providers: unique, then every requirement satisfied.
    const providerOf = new Map<string, string>();
    for (const { manifest } of validated) {
      for (const service of manifest.provides ?? []) {
        const existing = providerOf.get(service);
        if (existing !== undefined) {
          throw new PluginValidationError(`service ${service} is already provided by ${existing}`, manifest.name);
        }
        providerOf.set(service, manifest.name);
      }
    }
    for (const { manifest } of validated) {
      for (const service of manifest.requires ?? []) {
        if (!providerOf.has(service)) {
          throw new PluginValidationError(`required service ${service} is not provided by any plugin`, manifest.name);
        }
      }
    }

    // 3. Topological order (stable with respect to input order); reject cycles.
    const ordered: typeof validated = [];
    const placed = new Set<string>();
    let remaining = [...validated];
    while (remaining.length > 0) {
      const ready = remaining.filter(({ manifest }) =>
        (manifest.requires ?? []).every((service) => {
          const provider = providerOf.get(service)!;
          return provider === manifest.name || placed.has(provider);
        }),
      );
      if (ready.length === 0) {
        throw new PluginValidationError(
          `service dependency cycle among: ${remaining.map(({ manifest }) => manifest.name).join(", ")}`,
        );
      }
      for (const entry of ready) {
        ordered.push(entry);
        placed.add(entry.manifest.name);
      }
      remaining = remaining.filter((entry) => !placed.has(entry.manifest.name));
    }

    // 4. Register in dependency order, into activation-local state.
    const states: PluginState[] = [];
    for (const { plugin, manifest, capabilities } of ordered) {
      const state: PluginState = {
        plugin,
        manifest,
        capabilities,
        tools: [],
        wraps: [],
        sections: [],
        hooks: [],
        subscribers: [],
      };
      let open = true;
      const ctx = this.#createContext(state, () => open, staging);
      try {
        await plugin.register(ctx);
      } finally {
        open = false;
      }
      for (const service of manifest.provides ?? []) {
        if (!staging.services.has(service)) {
          throw new PluginValidationError(`declared service ${service} was not provided during register()`, manifest.name);
        }
      }
      states.push(state);
    }
    return states;
  }

  #createContext(state: PluginState, isOpen: () => boolean, staging: Staging): PluginContext {
    const { manifest } = state;
    const guard = (action: string): void => {
      if (!isOpen()) throw new PluginValidationError(`${action} is only allowed during register()`, manifest.name);
    };
    const addContributor = (toolName: string): void => {
      const list = staging.toolContributors.get(toolName) ?? [];
      if (!list.includes(manifest)) list.push(manifest);
      staging.toolContributors.set(toolName, list);
    };
    return {
      manifest,
      capabilities: state.capabilities,
      registerTool: (tool) => {
        guard("registerTool");
        if (!tool || typeof tool.name !== "string" || tool.name === "") {
          throw new PluginValidationError("registerTool needs a named tool", manifest.name);
        }
        if (state.tools.some((existing) => existing.name === tool.name)) {
          throw new PluginValidationError(`tool ${tool.name} registered twice`, manifest.name);
        }
        state.tools.push(tool);
        addContributor(tool.name);
      },
      wrapTool: (toolName, wrapper) => {
        guard("wrapTool");
        if (typeof toolName !== "string" || toolName === "" || typeof wrapper !== "function") {
          throw new PluginValidationError("wrapTool needs a tool name and a wrapper", manifest.name);
        }
        state.wraps.push({ kind: "tool", tool: toolName, wrap: wrapper });
        addContributor(toolName);
      },
      registerSection: (section) => {
        guard("registerSection");
        state.sections.push(section);
      },
      registerHook: (hook) => {
        guard("registerHook");
        if (hook.task === ToolTask.definition.name) {
          throw new PluginValidationError("hooks on the tool task are reserved for the kernel gate", manifest.name);
        }
        state.hooks.push(hook);
      },
      provideService: (name, implementation) => {
        guard("provideService");
        if (!(manifest.provides ?? []).includes(name)) {
          throw new PluginValidationError(`service ${name} is not declared in provides`, manifest.name);
        }
        if (staging.services.has(name)) {
          throw new PluginValidationError(`service ${name} is already provided`, manifest.name);
        }
        staging.services.set(name, { provider: manifest.name, implementation });
      },
      getService: <T>(name: string): T => {
        if (!(manifest.requires ?? []).includes(name) && !(manifest.provides ?? []).includes(name)) {
          throw new PluginValidationError(`service ${name} is not declared in requires`, manifest.name);
        }
        const entry = staging.services.get(name);
        if (!entry) throw new PluginValidationError(`service ${name} is not available`, manifest.name);
        return entry.implementation as T;
      },
      subscribe: (handler) => {
        guard("subscribe");
        state.subscribers.push(handler);
      },
    };
  }

  getPlugins(): readonly PluginManifest[] {
    return this.#states.map((state) => state.manifest);
  }

  getManifest(pluginName: string): PluginManifest | undefined {
    return this.#byName.get(pluginName)?.manifest;
  }

  /** Manifests of every plugin that registers or wraps `toolName` (empty when none). */
  getToolContributors(toolName: string): readonly PluginManifest[] {
    return this.#toolContributors.get(toolName) ?? [];
  }

  getGrantedCapabilities(pluginName: string): readonly Capability[] {
    return this.#byName.get(pluginName)?.capabilities ?? [];
  }

  getService<T>(serviceName: string): T | undefined {
    return this.#services.get(serviceName)?.implementation as T | undefined;
  }

  /**
   * Delivers a committed ledger event to every subscriber, in activation order; subscriber errors are isolated. When
   * `meta.privacyTier` is given, only plugins whose tier may receive data of that tier are notified.
   */
  async emitEvent(event: EventRecord, meta?: { readonly privacyTier?: PrivacyTier | (() => PrivacyTier) }): Promise<void> {
    for (const state of this.#states) {
      for (const handler of state.subscribers) {
        const eventTier = typeof meta?.privacyTier === "function" ? meta.privacyTier() : meta?.privacyTier;
        if (eventTier !== undefined && !canAccessTier(state.manifest.privacyTier, eventTier)) break;
        try {
          await handler(event);
        } catch (error) {
          this.#onSubscriberError?.(error, state.manifest.name, event);
        }
      }
    }
  }

  /** One Pi extension per activated plugin, in activation order. Install the kernel gate extension before these. */
  buildPiExtensions(): Extension[] {
    return this.#states.map((state) => ({
      name: state.manifest.name,
      tools: [...state.tools],
      wraps: [...state.wraps],
      sections: [...state.sections],
      hooks: [...state.hooks],
    }));
  }
}
