import { execFile } from "node:child_process";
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
  utf8SafePrefix,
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
  readonly outputLimited?: boolean;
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
        if (err.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
          resolve({ stdout: stdout ?? "", stderr: stderr ?? "", code: 0, outputLimited: true });
          return;
        }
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

function pathSpellings(target: string, cwd: string): string[] {
  return [path.resolve(cwd, target), canonicalizePathForGuard(target, cwd)];
}

function excludeGlobs(searchRoots: readonly string[], excludedRoots: readonly string[]): string[] {
  const globs = new Set<string>();
  for (const root of searchRoots) {
    for (const excluded of excludedRoots) {
      if (root !== excluded && isSameOrInside(excluded, root)) {
        const rel = path.relative(root, excluded).replaceAll(path.sep, "/");
        globs.add(rel.replace(/[\\*?\[\]{}]/g, "\\$&"));
      }
    }
  }
  return [...globs];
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
  const { artifactsDir, jobsDir, secretsDir } = options.statePaths;
  const refOutputRoots = () => [artifactsDir, jobsDir].flatMap((dir) => pathSpellings(dir, path.dirname(dir)));
  const inRefOutput = (target: string, cwd: string, resolved: string, roots: readonly string[]) => {
    const lexical = path.resolve(cwd, target);
    return roots.some((root) => isSameOrInside(resolved, root) || isSameOrInside(lexical, root));
  };

  function searchResult(
    entries: readonly string[], maxResults: number, notes: readonly string[],
    emptyMessage: string, conv: ConversationScope, label: string,
  ): ToolExecutionResult {
    const preview = [...(entries.length ? entries.slice(0, maxResults) : [emptyMessage]), ...notes].join("\n");
    const safePreview = redact?.(preview) ?? preview;
    const artifactOptions = { scope: conv.scope, privacyTier: conv.privacyTier, label };
    let resultText: string;
    let artifactRef: string | undefined;
    if (entries.length > maxResults) {
      const full = entries.join("\n");
      artifactRef = options.artifacts.write({
        ...artifactOptions, content: redact?.(full) ?? full, mediaType: "text/plain; charset=utf-8",
      }).ref;
      const previewBytes = Buffer.from(safePreview, "utf8");
      const fullOutput = `full output: ${artifactRef}`;
      const notice = `\n[${fullOutput}]`;
      if (previewBytes.length + Buffer.byteLength(notice) <= maxBytes) {
        resultText = safePreview + notice;
      } else {
        const truncatedNotice = `\n[output truncated; ${fullOutput}]`;
        resultText = utf8SafePrefix(previewBytes, maxBytes - Buffer.byteLength(truncatedNotice)).toString("utf8")
          + truncatedNotice;
      }
    } else {
      const bounded = options.artifacts.boundToolOutput(safePreview, { ...artifactOptions, maxBytes });
      resultText = bounded.text;
      artifactRef = bounded.artifactRef;
    }
    return {
      output: [{ type: "text", text: resultText }],
      ...(artifactRef ? { diagnostics: [{ severity: "info", code: "artifact_ref", message: artifactRef }] } : {}),
    };
  }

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

      const refRoots = refOutputRoots();
      const protectedCheck = isProtectedPath(rawPath, cwd, options.statePaths, "read");
      if (inRefOutput(rawPath, cwd, protectedCheck.resolvedPath, refRoots)) {
        return errorResult("Access denied: use resolve_ref to read artifacts or job output.");
      }
      if (protectedCheck.protected) {
        return errorResult(`Access denied: cannot grep protected path (${rawPath}).`);
      }
      if (conv.checkReadPathTier) {
        const tierCheck = conv.checkReadPathTier(rawPath, cwd);
        if (tierCheck && !tierCheck.allowed) {
          return errorResult(tierCheck.reason ?? `Privacy tier denies reading ${rawPath}.`);
        }
      }

      const excludeRels = excludeGlobs(
        [...pathSpellings(rawPath, cwd), ...pathSpellings(cwd, cwd)],
        [...refRoots, ...pathSpellings(secretsDir, path.dirname(secretsDir))],
      );
      const rgArgs: string[] = ["--json", "--no-heading", "--color=never"];
      if (args["caseInsensitive"] === true) rgArgs.push("-i");
      if (args["fixedStrings"] === true) rgArgs.push("-F");
      if (typeof args["glob"] === "string" && args["glob"].length > 0) {
        rgArgs.push(`--glob=${args["glob"]}`);
      }
      for (const rel of excludeRels) {
        rgArgs.push("-g", `!/${rel}`, "-g", `!/${rel}/**`);
      }
      rgArgs.push("-e", pattern, "--", rawPath === "-" ? "./-" : rawPath);

      let res: ExecResult;
      try {
        res = await runCli("rg", rgArgs, cwd);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return errorResult(`rg execution failed: ${redact?.(message) ?? message}`);
      }
      if (res.code !== 0 && res.code !== 1) {
        const msg = res.stderr.trim() || `rg exited with status ${res.code}`;
        return errorResult(redact ? redact(msg) : msg);
      }

      const maxResults = clampMaxResults(args["maxResults"], DEFAULT_GREP_MAX_RESULTS, 2000);
      const matches: string[] = [];
      let withheldSecrets = 0;
      let withheldTier = 0;
      let withheldRefOutput = 0;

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

          const protection = isProtectedPath(filePath, cwd, options.statePaths, "read");
          if (inRefOutput(filePath, cwd, protection.resolvedPath, refRoots)) {
            withheldRefOutput += 1;
            continue;
          }
          if (protection.protected) {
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
      if (matches.length > maxResults) notes.push(`[showing first ${maxResults} matches]`);
      if (res.outputLimited) notes.push("[search stopped at the safety output limit]");
      if (withheldSecrets > 0) notes.push(`[omitted ${withheldSecrets} match(es) in protected secrets]`);
      if (withheldTier > 0) notes.push(`[omitted ${withheldTier} match(es) in private project paths]`);
      if (withheldRefOutput > 0) notes.push("[omitted artifact or job output; use resolve_ref]");

      return searchResult(matches, maxResults, notes, notes.length ? "No accessible matches." : "No matches found.", conv, "grep output");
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

      const refRoots = refOutputRoots();
      const protectedCheck = isProtectedPath(rawPath, cwd, options.statePaths, "read");
      if (inRefOutput(rawPath, cwd, protectedCheck.resolvedPath, refRoots)) {
        return errorResult("Access denied: use resolve_ref to read artifacts or job output.");
      }
      if (protectedCheck.protected) {
        return errorResult(`Access denied: cannot search protected path (${rawPath}).`);
      }
      if (conv.checkReadPathTier) {
        const tierCheck = conv.checkReadPathTier(rawPath, cwd);
        if (tierCheck && !tierCheck.allowed) {
          return errorResult(tierCheck.reason ?? `Privacy tier denies searching ${rawPath}.`);
        }
      }

      const excludeRels = excludeGlobs(
        pathSpellings(rawPath, cwd), [...refRoots, ...pathSpellings(secretsDir, path.dirname(secretsDir))],
      );
      const fdArgs: string[] = ["--color=never", "--print0"];
      if (typeof args["type"] === "string" && ["f", "d", "l"].includes(args["type"])) {
        fdArgs.push("--type", args["type"]);
      }
      if (typeof args["maxDepth"] === "number" && Number.isFinite(args["maxDepth"])) {
        fdArgs.push("--max-depth", String(Math.max(1, Math.floor(args["maxDepth"]))));
      }
      for (const rel of excludeRels) {
        fdArgs.push(`--exclude=${rel}`);
      }
      const pattern = typeof args["pattern"] === "string" ? args["pattern"] : "";
      fdArgs.push("--", pattern, rawPath);

      let res: ExecResult;
      try {
        res = await runCli("fd", fdArgs, cwd);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return errorResult(`fd execution failed: ${redact?.(message) ?? message}`);
      }
      if (res.code !== 0) {
        const msg = res.stderr.trim() || `fd exited with status ${res.code}`;
        return errorResult(redact ? redact(msg) : msg);
      }

      const maxResults = clampMaxResults(args["maxResults"], DEFAULT_FIND_MAX_RESULTS, 5000);
      const entries: string[] = [];
      let withheldSecrets = 0;
      let withheldTier = 0;
      let withheldRefOutput = 0;

      const paths = res.stdout.split("\0");
      paths.pop(); // The last field is empty, or incomplete if stdout reached the safety limit.
      for (const entry of paths) {
        if (!entry) continue;
        const protection = isProtectedPath(entry, cwd, options.statePaths, "read");
        if (inRefOutput(entry, cwd, protection.resolvedPath, refRoots)) {
          withheldRefOutput += 1;
          continue;
        }
        if (protection.protected) {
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
      if (entries.length > maxResults) notes.push(`[showing first ${maxResults} entries]`);
      if (res.outputLimited) notes.push("[search stopped at the safety output limit]");
      if (withheldSecrets > 0) notes.push(`[omitted ${withheldSecrets} path(s) in protected secrets]`);
      if (withheldTier > 0) notes.push(`[omitted ${withheldTier} path(s) in private project directories]`);
      if (withheldRefOutput > 0) notes.push("[omitted artifact or job output; use resolve_ref]");

      return searchResult(entries, maxResults, notes, notes.length ? "No accessible files found." : "No files found.", conv, "find output");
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
