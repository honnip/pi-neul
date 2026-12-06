import os from "node:os";
import path from "node:path";
import type { JsonValue } from "@earendil-works/chord/json";
import {
  type AfterToolsDecision,
  type ConversationId,
  type Extension,
  type ToolExecutionResult,
  type ToolHookCall,
  GenerationTask,
  ToolTask,
  defineTask,
  hook,
  hookTask,
} from "@earendil-works/pi-durable";
import type { Ledger } from "./ledger.ts";
import type { Capability, PluginManager, PluginManifest } from "./plugins.ts";
import { type CallerScope, type PrivacyTier, canAccessTier } from "./refs.ts";
import type { WorkerRole } from "./services.ts";
import { type GuardMode, type StatePaths, canonicalizePathForGuard, isInsideManagedState, isProtectedPath } from "./state-dir.ts";

/** The kernel's tool-to-capability map. A tool without an entry is denied. */
export const TOOL_CAPABILITY_MAP: Readonly<Record<string, readonly Capability[]>> = Object.freeze({
  read: Object.freeze(["fs.read"] as const),
  grep: Object.freeze(["fs.read"] as const),
  find: Object.freeze(["fs.read"] as const),
  resolve_ref: Object.freeze([] as const),
  edit: Object.freeze(["fs.write"] as const),
  write: Object.freeze(["fs.write"] as const),
  bash: Object.freeze(["process.spawn"] as const),
  ask_owner: Object.freeze([] as const),
  create_task: Object.freeze([] as const),
  instruct_task: Object.freeze([] as const),
});

/** Path guard mode per file tool; tools not listed take no path guard. */
export const TOOL_PATH_GUARD: Readonly<Record<string, GuardMode>> = Object.freeze({
  read: "read",
  grep: "read",
  find: "read",
  edit: "write",
  write: "write",
});

/** Per-role tool allowlist enforced alongside capability grants. */
export const ROLE_ALLOWED_TOOLS: Readonly<Record<WorkerRole, readonly string[]>> = Object.freeze({
  principal: Object.freeze(["read", "grep", "find", "write", "edit", "bash", "resolve_ref", "create_task", "instruct_task"] as const),
  lead: Object.freeze(["read", "grep", "find", "write", "edit", "bash", "resolve_ref", "ask_owner"] as const),
});

export const KERNEL_GATE_EXTENSION_NAME = "neul-kernel-gate";
export const UNCERTAIN_WRITE_DECISION = "uncertain_write";

export type ReadPathTierCheckResult = {
  readonly allowed: boolean;
  readonly reason?: string;
  readonly requiredTier?: PrivacyTier;
  readonly projectRef?: string;
};

/** Conversation identity as the gate sees it: scope, privacy tier and (optionally) the tools' working directory. */
export type ConversationScope = CallerScope & {
  /** Directory relative tool paths resolve against; defaults to `process.cwd()`. */
  readonly cwd?: string;
  /** Worker role driving this conversation; when set, enforces `ROLE_ALLOWED_TOOLS`. */
  readonly role?: WorkerRole;
  /** Write boundary root directory (`~` for principal, task worktree for lead). */
  readonly writeRoot?: string;
  /** When true (`principal`), writes inside Neul's XDG managed directories are denied. */
  readonly forbidManagedWrites?: boolean;
  /** Enforces registered project privacy tiers when reading or searching filesystem paths. */
  readonly checkReadPathTier?: (targetPath: string, cwd: string) => ReadPathTierCheckResult | undefined;
};

export type GetConversationScope = (
  conversationId: ConversationId,
) => ConversationScope | undefined | Promise<ConversationScope | undefined>;

export interface KernelGateOptions {
  readonly statePaths: StatePaths;
  readonly ledger: Ledger;
  readonly pluginManager: PluginManager;
  readonly getConversationScope: GetConversationScope;
  readonly redact?: (text: string) => string;
}

type TerminateCheckpoint = { readonly phase: "run" };

/** `afterTools` task that ends the run after the current round: an open uncertain write blocks further dispatch. */
export const TerminateOnUncertainTask = defineTask<null, TerminateCheckpoint, AfterToolsDecision>({
  name: "neul.terminate-on-uncertain",
  version: 1,
  initial: () => ({ phase: "run" }),
  phases: {
    run: async (_task, runtime, context) => {
      await runtime.commit(
        () => ({ status: "terminal", outcome: { status: "completed", result: { terminate: true } } }),
        context,
      );
    },
  },
  abort: async (_task, runtime, context) => {
    await runtime.commit(
      () => ({ status: "terminal", outcome: { status: "completed", result: { terminate: true } } }),
      context,
    );
  },
});

export type GateDecision = { readonly allowed: true } | { readonly allowed: false; readonly reason: string; readonly detail?: Record<string, unknown> };

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

/** Every spelling a file tool might resolve `raw` to (Pi normalizes unicode spaces, a leading `@`, and `~`). */
function pathCandidates(raw: string): string[] {
  const candidates = new Set<string>([raw]);
  const normalized = raw.replace(UNICODE_SPACES, " ");
  const stripped = normalized.startsWith("@") ? normalized.slice(1) : normalized;
  for (const value of [normalized, stripped]) {
    candidates.add(value);
    if (value === "~") candidates.add(os.homedir());
    else if (value.startsWith("~/")) candidates.add(path.join(os.homedir(), value.slice(2)));
  }
  return [...candidates];
}

function isSameOrWithin(candidate: string, root: string): boolean {
  if (candidate === root) return true;
  const rel = path.relative(root, candidate);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/**
 * Pure gate check for one tool call (no ledger write). Order: open uncertain write, role tool ceiling,
 * capability map, contributor grants, contributor privacy tiers, protected paths, write boundaries & read tier.
 */
export function evaluateToolCall(
  options: Pick<KernelGateOptions, "statePaths" | "ledger" | "pluginManager">,
  conv: ConversationScope,
  toolName: string,
  args: Readonly<Record<string, unknown>>,
): GateDecision {
  const { statePaths, ledger, pluginManager } = options;

  if (ledger.hasOpenDecisionForScope(conv.scope, UNCERTAIN_WRITE_DECISION)) {
    return {
      allowed: false,
      reason: "An uncertain write in this scope awaits the owner's decision; no further tool calls are dispatched.",
    };
  }

  if (conv.role !== undefined) {
    const allowedForRole = Object.hasOwn(ROLE_ALLOWED_TOOLS, conv.role) ? ROLE_ALLOWED_TOOLS[conv.role] : [];
    if (!allowedForRole.includes(toolName)) {
      return {
        allowed: false,
        reason: `Tool "${toolName}" is not permitted for role "${conv.role}".`,
        detail: { role: conv.role, tool: toolName },
      };
    }
  }

  const required = Object.hasOwn(TOOL_CAPABILITY_MAP, toolName) ? TOOL_CAPABILITY_MAP[toolName] : undefined;
  if (required === undefined) {
    return { allowed: false, reason: `Tool "${toolName}" has no kernel capability mapping and is denied.` };
  }

  const contributors: readonly PluginManifest[] = pluginManager.getToolContributors(toolName);
  if (contributors.length === 0) {
    return { allowed: false, reason: `Tool "${toolName}" is not registered by any activated plugin.` };
  }
  for (const contributor of contributors) {
    const granted = pluginManager.getGrantedCapabilities(contributor.name);
    const missing = required.filter((capability) => !granted.includes(capability));
    if (missing.length > 0) {
      return {
        allowed: false,
        reason: `Plugin "${contributor.name}" contributes to tool "${toolName}" without capability ${missing.join(", ")}.`,
        detail: { plugin: contributor.name, missing },
      };
    }
  }

  for (const contributor of contributors) {
    if (!canAccessTier(contributor.privacyTier, conv.privacyTier)) {
      return {
        allowed: false,
        reason: `Plugin "${contributor.name}" (tier ${contributor.privacyTier}) may not receive ${conv.privacyTier} data from this conversation.`,
        detail: { plugin: contributor.name, pluginTier: contributor.privacyTier, conversationTier: conv.privacyTier },
      };
    }
  }

  const guardMode = Object.hasOwn(TOOL_PATH_GUARD, toolName) ? TOOL_PATH_GUARD[toolName] : undefined;
  if (guardMode !== undefined) {
    const optionalPath = toolName === "grep" || toolName === "find";
    const rawPathArg = args["path"];
    let rawPath: string;
    if (optionalPath && rawPathArg === undefined) {
      rawPath = ".";
    } else if (typeof rawPathArg !== "string" || rawPathArg === "") {
      return { allowed: false, reason: `Tool "${toolName}" needs a string "path" argument.` };
    } else {
      rawPath = rawPathArg;
    }

    const cwd = conv.cwd ?? process.cwd();
    const canonicalWriteRoot = conv.writeRoot ? canonicalizePathForGuard(conv.writeRoot, cwd) : undefined;
    const lexicalWriteRoot = conv.writeRoot ? path.resolve(conv.writeRoot) : undefined;

    for (const candidate of pathCandidates(rawPath)) {
      const result = isProtectedPath(candidate, cwd, statePaths, guardMode);
      if (result.protected) {
        return {
          allowed: false,
          reason:
            result.area !== undefined
              ? `Tool "${toolName}" may not ${guardMode} protected Neul state (${result.area}/): ${rawPath}`
              : `Tool "${toolName}" may not ${guardMode} a path whose real location cannot be determined: ${rawPath}`,
          detail: {
            area: result.area ?? null,
            resolvedPath: result.resolvedPath,
            mode: guardMode,
            ...(result.indeterminate ? { indeterminate: true } : {}),
          },
        };
      }

      if (guardMode === "write") {
        if (conv.forbidManagedWrites) {
          const managed = isInsideManagedState(candidate, cwd, statePaths);
          if (managed.managed) {
            return {
              allowed: false,
              reason: `Tool "${toolName}" may not write inside Neul-managed XDG directory: ${rawPath}`,
              detail: {
                resolvedPath: managed.resolvedPath,
                mode: guardMode,
                ...(managed.indeterminate ? { indeterminate: true } : {}),
              },
            };
          }
        }

        if (canonicalWriteRoot && lexicalWriteRoot) {
          const resolvedCandidate = canonicalizePathForGuard(candidate, cwd);
          const lexicalCandidate = path.resolve(cwd, candidate);
          if (
            !isSameOrWithin(resolvedCandidate, canonicalWriteRoot) ||
            (!isSameOrWithin(lexicalCandidate, lexicalWriteRoot) && !isSameOrWithin(lexicalCandidate, canonicalWriteRoot))
          ) {
            return {
              allowed: false,
              reason: `Tool "${toolName}" write outside allowed boundary (${conv.writeRoot}): ${rawPath}`,
              detail: {
                writeRoot: conv.writeRoot,
                resolvedPath: resolvedCandidate,
                mode: guardMode,
              },
            };
          }
        }
      } else if (guardMode === "read" && conv.checkReadPathTier) {
        const tierCheck = conv.checkReadPathTier(candidate, cwd);
        if (tierCheck && !tierCheck.allowed) {
          return {
            allowed: false,
            reason:
              tierCheck.reason ??
              `Tool "${toolName}" cannot read private project path under ${conv.privacyTier} conversation tier: ${rawPath}`,
            detail: {
              ...(tierCheck.requiredTier ? { requiredTier: tierCheck.requiredTier } : {}),
              ...(tierCheck.projectRef ? { projectRef: tierCheck.projectRef } : {}),
            },
          };
        }
      }
    }
  }

  return { allowed: true };
}

/**
 * The kernel's Pi extension. Install it before every plugin extension: its `beforeTool` gate blocks calls that fail
 * the capability, privacy-tier or protected-path checks (recording `tool.denied`), and its `afterTools` hook ends the
 * run while an uncertain write is open in the conversation's scope.
 */
function redactJsonValue(value: JsonValue, redact: (text: string) => string): JsonValue {
  if (typeof value === "string") return redact(value);
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    let changed = false;
    const out = value.map((item) => {
      const next = redactJsonValue(item, redact);
      if (next !== item) changed = true;
      return next;
    });
    return changed ? out : value;
  }
  const record = value as Record<string, JsonValue>;
  let changed = false;
  const out: Record<string, JsonValue> = {};
  for (const key of Object.keys(record)) {
    const val = record[key]!;
    const next = redactJsonValue(val, redact);
    if (next !== val) changed = true;
    out[key] = next;
  }
  return changed ? out : value;
}

export function createKernelGateExtension(options: KernelGateOptions): Extension {
  const { ledger, getConversationScope, redact } = options;

  const deny = (scopeRef: string, call: ToolHookCall, reason: string, detail?: Record<string, unknown>) => {
    const safeReason = redact ? redact(reason) : reason;
    const safeDetail = redact && detail ? (redactJsonValue(detail as JsonValue, redact) as Record<string, unknown>) : detail;
    try {
      ledger.appendEvent({
        type: "tool.denied",
        ref: scopeRef,
        commandId: null,
        data: { tool: call.name, callId: call.id, reason: safeReason, ...(safeDetail ? { detail: safeDetail } : {}) },
      });
    } catch {
      // A failed audit write must not turn a denial into an allow.
    }
    return { block: safeReason };
  };

  const toolHooks = hook(ToolTask, {
    beforeTool: async (call, api) => {
      let conv: ConversationScope | undefined;
      try {
        conv = await getConversationScope(api.conversationId);
      } catch {
        conv = undefined;
      }
      if (!conv) {
        return deny(`conversation:${String(api.conversationId)}`, call, "Conversation has no recorded scope; denied.");
      }
      let decision: GateDecision;
      try {
        decision = evaluateToolCall(options, conv, call.name, (call.arguments ?? {}) as Record<string, unknown>);
      } catch (error) {
        decision = { allowed: false, reason: `Kernel gate error: ${error instanceof Error ? error.message : String(error)}` };
      }
      if (decision.allowed) return undefined;
      return deny(conv.scope, call, decision.reason, decision.detail);
    },
    ...(redact
      ? {
          afterTool: async (_call, result: ToolExecutionResult): Promise<ToolExecutionResult | undefined> => {
            let changed = false;
            let nextOutput = result.output;
            if (result.output) {
              let outputChanged = false;
              const mapped = result.output.map((block) => {
                if (block.type !== "text") return block;
                const safeText = redact(block.text);
                if (safeText !== block.text) {
                  outputChanged = true;
                  return { ...block, text: safeText };
                }
                return block;
              });
              if (outputChanged) {
                nextOutput = mapped;
                changed = true;
              }
            }
            let nextDiagnostics = result.diagnostics;
            if (result.diagnostics) {
              let diagChanged = false;
              const mapped = result.diagnostics.map((d) => {
                const safeMessage = redact(d.message);
                if (safeMessage !== d.message) {
                  diagChanged = true;
                  return { ...d, message: safeMessage };
                }
                return d;
              });
              if (diagChanged) {
                nextDiagnostics = mapped;
                changed = true;
              }
            }
            let nextStructured = result.structuredOutput;
            if (result.structuredOutput !== undefined) {
              const mapped = redactJsonValue(result.structuredOutput, redact);
              if (mapped !== result.structuredOutput) {
                nextStructured = mapped;
                changed = true;
              }
            }
            if (!changed) return undefined;
            return {
              ...result,
              ...(nextOutput !== undefined ? { output: nextOutput } : {}),
              ...(nextDiagnostics !== undefined ? { diagnostics: nextDiagnostics } : {}),
              ...(nextStructured !== undefined ? { structuredOutput: nextStructured } : {}),
            };
          },
        }
      : {}),
  });

  const afterTools = hook(GenerationTask, {
    afterTools: async (_assistant, _results, api) => {
      let conv: ConversationScope | undefined;
      try {
        conv = await getConversationScope(api.conversationId);
      } catch {
        conv = undefined;
      }
      if (!conv) return undefined;
      if (!ledger.hasOpenDecisionForScope(conv.scope, UNCERTAIN_WRITE_DECISION)) return undefined;
      return { tasks: [hookTask(TerminateOnUncertainTask, null)] };
    },
  });

  return {
    name: KERNEL_GATE_EXTENSION_NAME,
    hooks: [toolHooks, afterTools],
    tasks: [TerminateOnUncertainTask],
  };
}
