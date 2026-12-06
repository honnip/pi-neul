import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { ToolExecutionApi, ToolExecutionResult, ToolRegistration } from "@earendil-works/pi-durable";
import {
  type ArtifactStore,
  type ConversationScope,
  type NeulPlugin,
  type PluginContext,
  type StatePaths,
  canonicalizePathForGuard,
  isProtectedPath,
} from "../../kernel/index.ts";

const DEFAULT_MAX_BYTES = 16 * 1024;
const DEFAULT_GREP_MAX_RESULTS = 200;
const DEFAULT_FIND_MAX_RESULTS = 500;
const EXEC_TIMEOUT_MS = 15_000;
const EXEC_MAX_BUFFER = 8 * 1024 * 1024;

export interface SearchPluginOptions {
  readonly artifacts: ArtifactStore;
  readonly statePaths: StatePaths;
  readonly getConversationScope: (conversationId: number) => ConversationScope | undefined | Promise<ConversationScope | undefined>;
  readonly redact?: (text: string) => string;
  readonly maxOutputBytes?: number;
}

interface ExecResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly code: number;
}

function runCli(command: string, args: readonly string[], cwd: string): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      [...args],
      { cwd, maxBuffer: EXEC_MAX_BUFFER, timeout: EXEC_TIMEOUT_MS, encoding: "utf8" },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ stdout: stdout ?? "", stderr: stderr ?? "", code: 0 });
          return;
        }
        const err = error as NodeJS.ErrnoException & { code?: number | string; killed?: boolean };
        if (typeof err.code === "number") {
          resolve({ stdout: stdout ?? "", stderr: stderr ?? "", code: err.code });
          return;
        }
        reject(error);
      },
    );
  });
}

function isSameOrInside(candidate: string, root: string): boolean {
  if (candidate === root) return true;
  const rel = path.relative(root, candidate);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function secretsExcludeRel(searchRoot: string, secretsDir: string): string[] {
  const out: string[] = [];
  const candidates = new Set([path.resolve(secretsDir), canonicalizePathForGuard(secretsDir, path.dirname(secretsDir))]);
  let resolvedSearchRoot = searchRoot;
  try {
    if (fs.existsSync(searchRoot) && fs.statSync(searchRoot).isFile()) {
      resolvedSearchRoot = path.dirname(searchRoot);
    }
  } catch {
    // ignore stat errors; downstream guard handles them
  }
  const searchDirs = new Set([
    path.resolve(resolvedSearchRoot),
    canonicalizePathForGuard(resolvedSearchRoot, path.dirname(resolvedSearchRoot)),
  ]);
  for (const sDir of searchDirs) {
    for (const sec of candidates) {
      if (isSameOrInside(sec, sDir)) {
        const rel = path.relative(sDir, sec).replaceAll(path.sep, "/");
        if (rel && rel !== ".") out.push(rel);
      }
    }
  }
  return [...new Set(out)];
}

function errorResult(message: string): ToolExecutionResult {
  return {
    output: [{ type: "text", text: message }],
    isError: true,
  };
}

function clampMaxResults(value: unknown, fallback: number, maxCap: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(1, Math.min(Math.floor(value), maxCap));
}

export function createSearchPlugin(options: SearchPluginOptions): NeulPlugin {
  const maxBytes = options.maxOutputBytes ?? DEFAULT_MAX_BYTES;
  const redact = options.redact;

  const grepTool: ToolRegistration = {
    name: "grep",
    description: "Search file contents using ripgrep (`rg`), excluding Neul secrets and enforcing project privacy tiers.",
    replay: "safe",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Regular expression (or literal with fixedStrings) pattern to search for." },
        path: { type: "string", description: "Optional directory or file path relative to cwd (defaults to '.')." },
        glob: { type: "string", description: "Optional ripgrep glob filter (e.g. '*.ts')." },
        caseInsensitive: { type: "boolean", description: "Perform case-insensitive matching." },
        fixedStrings: { type: "boolean", description: "Treat pattern as a literal string rather than a regex." },
        maxResults: { type: "integer", minimum: 1, maximum: 2000, description: "Maximum number of matching lines to return." },
      },
      required: ["pattern"],
      additionalProperties: false,
    },
    execute: async (rawArgs: unknown, api: ToolExecutionApi): Promise<ToolExecutionResult> => {
      const args = (rawArgs ?? {}) as Record<string, unknown>;
      const pattern = typeof args["pattern"] === "string" ? args["pattern"] : "";
      if (!pattern) return errorResult("grep requires a non-empty string 'pattern'.");
      const rawPath = typeof args["path"] === "string" && args["path"].length > 0 ? args["path"] : ".";
      const conv = await options.getConversationScope(api.conversationId);
      if (!conv) return errorResult("Conversation has no registered scope.");
      const cwd = conv.cwd ?? process.cwd();

      const protectedCheck = isProtectedPath(rawPath, cwd, options.statePaths, "read");
      if (protectedCheck.protected) {
        return errorResult(`Access denied: cannot grep protected path (${rawPath}).`);
      }
      if (conv.checkReadPathTier) {
        const tierCheck = conv.checkReadPathTier(rawPath, cwd);
        if (tierCheck && !tierCheck.allowed) {
          return errorResult(tierCheck.reason ?? `Privacy tier denies reading ${rawPath}.`);
        }
      }

      const targetAbs = path.resolve(cwd, rawPath);
      const excludeRels = secretsExcludeRel(targetAbs, options.statePaths.secretsDir);
      const rgArgs: string[] = ["--json", "--no-heading", "--color=never"];
      if (args["caseInsensitive"] === true) rgArgs.push("-i");
      if (args["fixedStrings"] === true) rgArgs.push("-F");
      if (typeof args["glob"] === "string" && args["glob"].length > 0) {
        rgArgs.push("-g", args["glob"]);
      }
      for (const rel of excludeRels) {
        rgArgs.push("-g", `!${rel}/**`);
      }
      rgArgs.push("--", pattern, rawPath);

      let res: ExecResult;
      try {
        res = await runCli("rg", rgArgs, cwd);
      } catch (error) {
        return errorResult(`rg execution failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (res.code !== 0 && res.code !== 1) {
        const msg = res.stderr.trim() || `rg exited with status ${res.code}`;
        return errorResult(redact ? redact(msg) : msg);
      }

      const maxResults = clampMaxResults(args["maxResults"], DEFAULT_GREP_MAX_RESULTS, 2000);
      const matches: string[] = [];
      let withheldSecrets = 0;
      let withheldTier = 0;
      let hitLimit = false;

      if (res.code === 0 && res.stdout.length > 0) {
        for (const line of res.stdout.split("\n")) {
          if (!line) continue;
          let entry: { type?: string; data?: { path?: { text?: string }; line_number?: number; lines?: { text?: string } } };
          try {
            entry = JSON.parse(line) as typeof entry;
          } catch {
            continue;
          }
          if (entry.type !== "match") continue;
          const filePath = entry.data?.path?.text;
          if (!filePath) continue;

          if (isProtectedPath(filePath, cwd, options.statePaths, "read").protected) {
            withheldSecrets += 1;
            continue;
          }
          if (conv.checkReadPathTier) {
            const tierCheck = conv.checkReadPathTier(filePath, cwd);
            if (tierCheck && !tierCheck.allowed) {
              withheldTier += 1;
              continue;
            }
          }
          if (matches.length >= maxResults) {
            hitLimit = true;
            break;
          }
          const lineNumber = entry.data?.line_number ?? 0;
          const lineText = (entry.data?.lines?.text ?? "").replace(/\r?\n$/, "");
          const normalizedFile = path.isAbsolute(filePath)
            ? path.relative(cwd, filePath) || filePath
            : filePath;
          matches.push(`${normalizedFile}:${lineNumber}: ${lineText}`);
        }
      }

      if (matches.length === 0 && withheldTier > 0 && withheldSecrets === 0) {
        return errorResult(
          `Found ${withheldTier} match(es) only in private project paths that cannot be shown in a ${conv.privacyTier} conversation.`,
        );
      }

      const notes: string[] = [];
      if (hitLimit) notes.push(`[showing first ${maxResults} matches]`);
      if (withheldSecrets > 0) notes.push(`[omitted ${withheldSecrets} match(es) in protected secrets]`);
      if (withheldTier > 0) notes.push(`[omitted ${withheldTier} match(es) in private project paths]`);

      const body =
        matches.length === 0
          ? notes.length > 0
            ? `No accessible matches.\n${notes.join("\n")}`
            : "No matches found."
          : [...matches, ...notes].join("\n");

      const safeBody = redact ? redact(body) : body;
      const bounded = options.artifacts.boundToolOutput(safeBody, {
        scope: conv.scope,
        privacyTier: conv.privacyTier,
        maxBytes,
        label: "grep output",
      });

      return {
        output: [{ type: "text", text: bounded.text }],
        ...(bounded.artifactRef
          ? { diagnostics: [{ severity: "info" as const, code: "artifact_ref", message: bounded.artifactRef }] }
          : {}),
      };
    },
  };

  const findTool: ToolRegistration = {
    name: "find",
    description: "Find files and directories using `fd`, excluding Neul secrets and enforcing project privacy tiers.",
    replay: "safe",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Optional filename pattern (regex unless glob is true, or simple substring)." },
        path: { type: "string", description: "Optional search root directory relative to cwd (defaults to '.')." },
        type: { type: "string", enum: ["f", "d", "l"], description: "Entry type filter: 'f' (file), 'd' (directory), or 'l' (symlink)." },
        maxDepth: { type: "integer", minimum: 1, maximum: 50, description: "Maximum directory traversal depth." },
        maxResults: { type: "integer", minimum: 1, maximum: 5000, description: "Maximum number of paths to return." },
      },
      additionalProperties: false,
    },
    execute: async (rawArgs: unknown, api: ToolExecutionApi): Promise<ToolExecutionResult> => {
      const args = (rawArgs ?? {}) as Record<string, unknown>;
      const rawPath = typeof args["path"] === "string" && args["path"].length > 0 ? args["path"] : ".";
      const conv = await options.getConversationScope(api.conversationId);
      if (!conv) return errorResult("Conversation has no registered scope.");
      const cwd = conv.cwd ?? process.cwd();

      const protectedCheck = isProtectedPath(rawPath, cwd, options.statePaths, "read");
      if (protectedCheck.protected) {
        return errorResult(`Access denied: cannot search protected path (${rawPath}).`);
      }
      if (conv.checkReadPathTier) {
        const tierCheck = conv.checkReadPathTier(rawPath, cwd);
        if (tierCheck && !tierCheck.allowed) {
          return errorResult(tierCheck.reason ?? `Privacy tier denies searching ${rawPath}.`);
        }
      }

      const targetAbs = path.resolve(cwd, rawPath);
      const excludeRels = secretsExcludeRel(targetAbs, options.statePaths.secretsDir);
      const fdArgs: string[] = ["--color=never"];
      if (typeof args["type"] === "string" && ["f", "d", "l"].includes(args["type"])) {
        fdArgs.push("--type", args["type"]);
      }
      if (typeof args["maxDepth"] === "number" && Number.isFinite(args["maxDepth"])) {
        fdArgs.push("--max-depth", String(Math.max(1, Math.floor(args["maxDepth"]))));
      }
      for (const rel of excludeRels) {
        fdArgs.push("--exclude", rel);
      }
      const pattern = typeof args["pattern"] === "string" ? args["pattern"] : "";
      fdArgs.push(pattern, rawPath);

      let res: ExecResult;
      try {
        res = await runCli("fd", fdArgs, cwd);
      } catch (error) {
        return errorResult(`fd execution failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (res.code !== 0) {
        const msg = res.stderr.trim() || `fd exited with status ${res.code}`;
        return errorResult(redact ? redact(msg) : msg);
      }

      const maxResults = clampMaxResults(args["maxResults"], DEFAULT_FIND_MAX_RESULTS, 5000);
      const entries: string[] = [];
      let withheldSecrets = 0;
      let withheldTier = 0;
      let hitLimit = false;

      for (const rawLine of res.stdout.split("\n")) {
        const entry = rawLine.trim();
        if (!entry) continue;
        if (isProtectedPath(entry, cwd, options.statePaths, "read").protected) {
          withheldSecrets += 1;
          continue;
        }
        if (conv.checkReadPathTier) {
          const tierCheck = conv.checkReadPathTier(entry, cwd);
          if (tierCheck && !tierCheck.allowed) {
            withheldTier += 1;
            continue;
          }
        }
        if (entries.length >= maxResults) {
          hitLimit = true;
          break;
        }
        const normalized = (
          path.isAbsolute(entry) ? path.relative(cwd, entry) || entry : entry
        ).replace(/^\.\//, "");
        entries.push(normalized);
      }

      if (entries.length === 0 && withheldTier > 0 && withheldSecrets === 0) {
        return errorResult(
          `Found ${withheldTier} path(s) only in private project directories that cannot be shown in a ${conv.privacyTier} conversation.`,
        );
      }

      const notes: string[] = [];
      if (hitLimit) notes.push(`[showing first ${maxResults} entries]`);
      if (withheldSecrets > 0) notes.push(`[omitted ${withheldSecrets} path(s) in protected secrets]`);
      if (withheldTier > 0) notes.push(`[omitted ${withheldTier} path(s) in private project directories]`);

      const body =
        entries.length === 0
          ? notes.length > 0
            ? `No accessible files found.\n${notes.join("\n")}`
            : "No files found."
          : [...entries, ...notes].join("\n");

      const safeBody = redact ? redact(body) : body;
      const bounded = options.artifacts.boundToolOutput(safeBody, {
        scope: conv.scope,
        privacyTier: conv.privacyTier,
        maxBytes,
        label: "find output",
      });

      return {
        output: [{ type: "text", text: bounded.text }],
        ...(bounded.artifactRef
          ? { diagnostics: [{ severity: "info" as const, code: "artifact_ref", message: bounded.artifactRef }] }
          : {}),
      };
    },
  };

  return {
    manifest: {
      name: "neul-search",
      contractVersion: 1,
      privacyTier: "private",
      capabilities: ["fs.read"],
    },
    register(ctx: PluginContext) {
      ctx.registerTool(grepTool);
      ctx.registerTool(findTool);
    },
  };
}
