import crypto from "node:crypto";
import type { ErrorsServiceV1, Ledger, NeulPlugin, RecordErrorInput } from "../../kernel/index.ts";

/** Identical errors (same kind and normalized message) this close together are one record. */
const MERGE_WITHIN_MS = 10 * 60_000;
const MAX_MESSAGE = 2_000;
const MAX_STACK = 8_000;

/** Server warning codes (`process.emitWarning`) and the module each comes from. */
const WARNING_CODE_KINDS: Readonly<Record<string, string>> = {
  NEUL_HOST: "server: host/runtime",
  NEUL_JOBS: "server: host/jobs",
};

/**
 * The group an error belongs to: the first frame inside Neul's own sources (`src/host/runtime.ts` becomes
 * `server: host/runtime`; the client's `views/board.ts` becomes `client: views/board`), else the warning code.
 */
export function classifyError(input: RecordErrorInput): string {
  if (input.kind) return input.kind;
  const frames = input.stack ?? "";
  if (input.source === "server") {
    const frame = /\/src\/((?:host|kernel|plugins)\/[\w./-]+?)\.ts/.exec(frames);
    if (frame) return `server: ${frame[1]}`;
    return (input.code && WARNING_CODE_KINDS[input.code]) ?? "server: unknown";
  }
  const frame = /\/((?:views\/)?[\w-]+)\.ts(?:[?#][^:\s]*)?:\d+/.exec(frames);
  return frame ? `client: ${frame[1]}` : "client: unknown";
}

/** The message with its variable parts (ids, hashes, numbers, quoted values) blanked, so repeats group together. */
export function errorFingerprint(kind: string, message: string): string {
  const normalized = message
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<id>")
    .replace(/\b[0-9a-f]{12,}\b/gi, "<hex>")
    .replace(/\d+/g, "<n>")
    .replace(/(["'`])[^"'`]{0,200}\1/g, "<value>");
  return crypto.createHash("sha256").update(`${kind}\n${normalized}`).digest("hex");
}

export interface ErrorsPluginOptions {
  readonly ledger: Ledger;
  /** Removes stored secret values; error text goes through it before anything is stored. */
  readonly redact: (text: string) => string;
}

/** Collects the errors Neul's own client and server log, redacted and grouped by kind. */
export function createErrorsPlugin(options: ErrorsPluginOptions): NeulPlugin {
  const { ledger, redact } = options;
  const service: ErrorsServiceV1 = {
    record(input) {
      const kind = classifyError(input);
      const message = redact(input.message).slice(0, MAX_MESSAGE) || "(no message)";
      const stack = input.stack ? redact(input.stack).slice(0, MAX_STACK) : null;
      return ledger.recordError({
        source: input.source, kind, message, stack, fingerprint: errorFingerprint(kind, message), mergeWithinMs: MERGE_WITHIN_MS,
      });
    },
    list: (filter) => ledger.listErrors(filter),
  };
  return {
    manifest: { name: "neul-errors", contractVersion: 1, privacyTier: "private", capabilities: [], provides: ["errors@1"] },
    register(ctx) {
      ctx.provideService<ErrorsServiceV1>("errors@1", service);
    },
  };
}
