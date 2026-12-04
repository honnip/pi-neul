import os from "node:os";
import path from "node:path";
import {
  type AfterToolsDecision,
  type ConversationId,
  type Extension,
  type ToolHookCall,
  GenerationTask,
  ToolTask,
  defineTask,
  hook,
  hookTask,
} from "@earendil-works/pi-durable";
import type { Ledger } from "./ledger.ts";
import type { Capability, PluginManager, PluginManifest } from "./plugins.ts";
import { type CallerScope, canAccessTier } from "./refs.ts";
import { type GuardMode, type StatePaths, isProtectedPath } from "./state-dir.ts";

/** The kernel's tool-to-capability map. A tool without an entry is denied. */
export const TOOL_CAPABILITY_MAP: Readonly<Record<string, readonly Capability[]>> = Object.freeze({
  read: Object.freeze(["fs.read"] as const),
  edit: Object.freeze(["fs.write"] as const),
  write: Object.freeze(["fs.write"] as const),
  bash: Object.freeze(["process.spawn"] as const),
});

/** Path guard mode per file tool; tools not listed take no path guard. */
export const TOOL_PATH_GUARD: Readonly<Record<string, GuardMode>> = Object.freeze({
  read: "read",
  edit: "write",
  write: "write",
});

export const KERNEL_GATE_EXTENSION_NAME = "neul-kernel-gate";
export const UNCERTAIN_WRITE_DECISION = "uncertain_write";

/** Conversation identity as the gate sees it: scope, privacy tier and (optionally) the tools' working directory. */
export type ConversationScope = CallerScope & {
  /** Directory relative tool paths resolve against; defaults to `process.cwd()`. */
  readonly cwd?: string;
};

export type GetConversationScope = (
  conversationId: ConversationId,
) => ConversationScope | undefined | Promise<ConversationScope | undefined>;

export interface KernelGateOptions {
  readonly statePaths: StatePaths;
  readonly ledger: Ledger;
  readonly pluginManager: PluginManager;
  readonly getConversationScope: GetConversationScope;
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

/**
 * Pure gate check for one tool call (no ledger write). Order: open uncertain write, capability map, contributor
 * grants, contributor privacy tiers, protected paths.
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
    const rawPath = args["path"];
    if (typeof rawPath !== "string" || rawPath === "") {
      return { allowed: false, reason: `Tool "${toolName}" needs a string "path" argument.` };
    }
    const cwd = conv.cwd ?? process.cwd();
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
    }
  }

  return { allowed: true };
}

/**
 * The kernel's Pi extension. Install it before every plugin extension: its `beforeTool` gate blocks calls that fail
 * the capability, privacy-tier or protected-path checks (recording `tool.denied`), and its `afterTools` hook ends the
 * run while an uncertain write is open in the conversation's scope.
 */
export function createKernelGateExtension(options: KernelGateOptions): Extension {
  const { ledger, getConversationScope } = options;

  const deny = (scopeRef: string, call: ToolHookCall, reason: string, detail?: Record<string, unknown>) => {
    try {
      ledger.appendEvent({
        type: "tool.denied",
        ref: scopeRef,
        commandId: null,
        data: { tool: call.name, callId: call.id, reason, ...(detail ? { detail } : {}) },
      });
    } catch {
      // A failed audit write must not turn a denial into an allow.
    }
    return { block: reason };
  };

  const beforeTool = hook(ToolTask, {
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
    hooks: [beforeTool, afterTools],
    tasks: [TerminateOnUncertainTask],
  };
}
