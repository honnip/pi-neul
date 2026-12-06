import { execFile } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface DetectSelfRepoInput {
  readonly sourceType?: string;
  readonly sourceUri?: string | null;
  readonly bareRepoPath?: string;
  readonly neulRepoRoot?: string | null;
}

export interface SelfRepoDetectionResult {
  readonly isSelfRepo: boolean;
  readonly reasons: readonly string[];
}

const DEFAULT_NEUL_REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const GIT_GUARDS = [
  "-c", "core.hooksPath=/dev/null",
  "-c", "diff.external=",
  "-c", "filter.lfs.clean=",
  "-c", "filter.lfs.smudge=",
  "-c", "filter.lfs.process=",
  "-c", "core.attributesFile=/dev/null",
];
const GIT_TIMEOUT_MS = 60_000;

/** @internal Preserves process status for callers that need to distinguish dispatch failures. */
export class GuardedGitError extends Error {
  readonly code: number | string | undefined;
  readonly signal: NodeJS.Signals | null;
  readonly killed: boolean;

  constructor(
    message: string,
    code: number | string | undefined,
    signal: NodeJS.Signals | null,
    killed: boolean,
  ) {
    super(message);
    this.name = "GuardedGitError";
    this.code = code;
    this.signal = signal;
    this.killed = killed;
  }
}

/** @internal Shared by the project repository detector and forge adapters. */
export function runGuardedProjectGit(args: readonly string[], extraEnv?: NodeJS.ProcessEnv): Promise<string> {
  const env = { ...process.env };
  for (const key of [
    "GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_NAMESPACE", "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_CONFIG_PARAMETERS",
    "GIT_ASKPASS", "GIT_CURL_VERBOSE",
  ]) {
    delete env[key];
  }
  for (const key of Object.keys(env)) {
    if (key.startsWith("GIT_TRACE")) delete env[key];
  }
  return new Promise((resolve, reject) => {
    execFile("git", [...GIT_GUARDS, ...args], {
      env: {
        ...env,
        ...extraEnv,
        GIT_CONFIG_COUNT: "0",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_ATTR_NOSYSTEM: "1",
        GIT_TERMINAL_PROMPT: "0",
      },
      encoding: "utf8",
      timeout: GIT_TIMEOUT_MS,
    }, (error, stdout, stderr) => {
      if (error) {
        const detail = error.killed && error.signal && error.code === null
          ? `timed out after ${GIT_TIMEOUT_MS} ms (${error.signal})`
          : error.signal ? `terminated by ${error.signal}` : `status ${error.code ?? "unknown"}`;
        reject(new GuardedGitError(
          `${detail}: ${(stderr || stdout || error.message).trim()}`,
          error.code ?? undefined, error.signal ?? null, error.killed ?? false,
        ));
      } else {
        resolve(stdout.replace(/\r?\n$/, ""));
      }
    });
  });
}

const SCP_REMOTE = /^(?:[^@/:\s]+@)?(\[[^\]]+\]|[^@/:\s]+):([^\s].*)$/;

/** @internal Parses the network forms shared by self-repo detection and forge URL handling. */
export function parseGitNetworkRemote(rawUrl: string): URL | null {
  const remote = rawUrl.trim();
  try {
    if (/^[a-z][\w+.-]*:\/\//i.test(remote)) {
      const url = new URL(remote);
      return url.hostname && ["http:", "https:", "ssh:", "git:"].includes(url.protocol) ? url : null;
    }
    if (path.isAbsolute(remote)) return null;
    const scp = SCP_REMOTE.exec(remote);
    if (!scp) return null;
    // SCP paths are literal. Escape URL delimiters before parsing the SSH form.
    const repoPath = scp[2]!.replace(/[%?#]/g, encodeURIComponent).replace(/^\/+/, "");
    return new URL(`ssh://${scp[1]}/${repoPath}`);
  } catch {
    return null;
  }
}

/** @internal Returns a local Git transport path, including decoded file URLs. */
export function localGitRemotePath(rawUrl: string, cwd = process.cwd()): string | null {
  if (!rawUrl.trim()) return null;
  try {
    if (/^file:\/\//i.test(rawUrl)) return fileURLToPath(rawUrl);
    if (!path.isAbsolute(rawUrl) && /^[^/]*:/.test(rawUrl)) return null;
    return path.resolve(cwd, rawUrl);
  } catch {
    return null;
  }
}

function realpath(target: string | null): string | null {
  if (!target) return null;
  try {
    return realpathSync.native(target);
  } catch {
    return null;
  }
}

function realDirectory(target: string | null): string | null {
  const resolved = realpath(target);
  try {
    return resolved && statSync(resolved).isDirectory() ? resolved : null;
  } catch {
    return null;
  }
}

function normalizeRemote(rawUrl: string, cwd?: string): string | null {
  const remote = parseGitNetworkRemote(rawUrl);
  if (!remote) return realpath(localGitRemotePath(rawUrl, cwd));

  const defaultPort = remote.protocol === "ssh:" ? "22" : remote.protocol === "git:" ? "9418" : "";
  const port = remote.port && remote.port !== defaultPort ? `:${remote.port}` : "";
  try {
    const repoPath = remote.pathname.split("/").map((segment) => encodeURIComponent(decodeURIComponent(segment)))
      .join("/").replace(/\/+$/, "").replace(/\.git$/, "");
    return repoPath ? `${remote.hostname.toLowerCase()}${port}${repoPath}` : null;
  } catch {
    return null;
  }
}

export function normalizeRemoteUrlForCompare(rawUrl: string): string | null {
  return normalizeRemote(rawUrl);
}

function readGit(dir: string, args: readonly string[]): Promise<string | null> {
  return runGuardedProjectGit(["-C", dir, ...args]).catch(() => null);
}

async function inspectRepo(dir: string) {
  const [topLevel, commonDir] = await Promise.all([
    readGit(dir, ["rev-parse", "--show-toplevel"]),
    readGit(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
  ]);
  const root = realDirectory(topLevel) ?? dir;
  const common = realDirectory(commonDir);
  const urls = common ? await readRemotes(dir) : [];
  const remotes = urls.map((url) => normalizeRemote(url, root)).filter((url) => url !== null);
  return { root, commonDir: common, remotes };
}

async function readRemotes(dir: string): Promise<string[]> {
  const names = await readGit(dir, ["remote"]);
  if (!names) return [];
  const urls = await Promise.all(names.split("\n").map((name) => readGit(dir, ["remote", "get-url", "--all", "--", name])));
  return urls.flatMap((value) => value?.split("\n") ?? []);
}

export async function detectSelfRepo(input: DetectSelfRepoInput): Promise<SelfRepoDetectionResult> {
  const root = realDirectory(input.neulRepoRoot === undefined ? DEFAULT_NEUL_REPO_ROOT : input.neulRepoRoot);
  if (!root) return { isSelfRepo: false, reasons: [] };

  const sourceUri = input.sourceUri ?? "";
  const sourceDir = realDirectory(localGitRemotePath(sourceUri));
  const bareDir = realDirectory(input.bareRepoPath ?? null);
  const candidates = [...new Set([sourceDir, bareDir].filter((dir) => dir !== null))];
  const [neul, projects] = await Promise.all([inspectRepo(root), Promise.all(candidates.map(inspectRepo))]);
  const reasons: string[] = [];

  if (sourceDir === neul.root) {
    reasons.push("source_realpath");
  }
  if (neul.commonDir && projects.some((repo) => repo.commonDir === neul.commonDir)) {
    reasons.push("git_common_dir");
  }

  const sourceRemote = normalizeRemote(sourceUri);
  const neulRemotes = new Set(neul.remotes);
  if ((sourceRemote !== null && neulRemotes.has(sourceRemote))
      || projects.some(({ remotes }) => remotes.some((remote) => neulRemotes.has(remote)))) {
    reasons.push("remote_url");
  }

  return { isSelfRepo: reasons.length > 0, reasons };
}
