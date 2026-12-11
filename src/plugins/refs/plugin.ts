import type { ToolExecutionApi, ToolExecutionResult, ToolRegistration } from "@earendil-works/pi-durable";
import {
  type CallerScope,
  type NeulPlugin,
  type PluginContext,
  type ResolvedRef,
  RefAccessDeniedError,
} from "../../kernel/index.ts";

export interface RefsPluginOptions {
  readonly getCallerScope: (conversationId: number) => CallerScope | undefined | Promise<CallerScope | undefined>;
  readonly resolveRef: (rawRef: string, callerScope: CallerScope) => ResolvedRef;
  readonly redact?: (text: string) => string;
}

export function createRefsPlugin(options: RefsPluginOptions): NeulPlugin {
  const resolveRefTool: ToolRegistration = {
    name: "resolve_ref",
    description:
      "Resolve a canonical Neul reference (e.g. artifact:<uuid>, project:<slug>, task:<uuid>, decision:<uuid>, chat:<uuid>) subject to caller scope and privacy tier.",
    replay: "safe",
    parameters: {
      type: "object",
      properties: {
        ref: { type: "string", description: "Canonical Neul ref string to resolve." },
      },
      required: ["ref"],
      additionalProperties: false,
    },
    execute: async (rawArgs: unknown, api: ToolExecutionApi): Promise<ToolExecutionResult> => {
      const args = (rawArgs ?? {}) as Record<string, unknown>;
      const rawRef = typeof args["ref"] === "string" ? args["ref"].trim() : "";
      if (!rawRef) {
        return {
          output: [{ type: "text", text: "resolve_ref requires a non-empty string 'ref'." }],
          isError: true,
        };
      }
      const caller = await options.getCallerScope(api.conversationId);
      if (!caller) {
        return {
          output: [{ type: "text", text: "Conversation has no registered caller scope." }],
          isError: true,
        };
      }
      try {
        const resolved = options.resolveRef(rawRef, caller);
        const text = JSON.stringify(resolved, null, 2);
        return {
          output: [{ type: "text", text: options.redact ? options.redact(text) : text }],
        };
      } catch (error) {
        if (error instanceof RefAccessDeniedError) {
          // Never disclose the denied ref's tier, scope, metadata or content.
          const text = error.reason === "privacy_tier"
            ? `ref access denied (privacy_tier): ${rawRef} is above this ${caller.privacyTier} conversation's tier. ` +
              "Opening it needs an explicit tier raise by the owner first; nothing about it was read."
            : error.message;
          return {
            output: [{ type: "text", text }],
            isError: true,
          };
        }
        throw error;
      }
    },
  };

  return {
    manifest: {
      name: "neul-refs",
      contractVersion: 1,
      privacyTier: "private",
      capabilities: [],
    },
    register(ctx: PluginContext) {
      ctx.registerTool(resolveRefTool);
    },
  };
}
