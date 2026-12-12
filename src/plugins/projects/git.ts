import { execFile, spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import {
  type GitIdentity,
  type GitObjectFormat,
  type ImplIntegrationResult,
  type ProjectReadiness,
  type TaskDiff,
  type TaskDiffFile,
  DEFAULT_GIT_IDENTITY,
  canonicalizePathForGuard,
  isValidGitHash,
} from "../../kernel/index.ts";

const GIT_TIMEOUT_MS = 60_000;
const GIT_MAX_BUFFER = 32 * 1024 * 1024;
const MAX_PATCH_BYTES = 256 * 1024;
const FILTER_COMMANDS = new Set(["add", "commit", "diff", "merge", "reset", "status", "worktree"]);

export interface GitRunOptions {
  readonly cwd?: string;
  readonly env?: Record<string, string>;
  readonly secretValue?: string;
  readonly allowFailure?: boolean;
  readonly stdin?: string;
}

export interface GitRunResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly code: number;
}

const repoLocks = new Map<string, Promise<void>>();

/** Serializes Git mutations and inspections targeting the same managed project key. */
export async function withRepoLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = repoLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => current, () => current);
  repoLocks.set(key, chained);
  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (repoLocks.get(key) === chained) {
      repoLocks.delete(key);
    }
  }
}

/** The process environment without repository overrides, plus Neul's fixed Git configuration. */
function sanitizedGitEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of [
    "GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_NAMESPACE", "GIT_CONFIG", "GIT_CONFIG_PARAMETERS", "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_ATTR_SOURCE",
  ]) {
    delete env[key];
  }
  return Object.assign(env, extra, {
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_ATTR_NOSYSTEM: "1",
    GIT_CONFIG_COUNT: "0",
    GIT_LFS_SKIP_SMUDGE: "1",
    GIT_TERMINAL_PROMPT: "0",
  });
}

export async function runGit(args: readonly string[], options: GitRunOptions = {}): Promise<GitRunResult> {
  let askpassPath: string | undefined;
  let mergeRepoPath: string | undefined;
  const env = sanitizedGitEnv(options.env);

  const repoPath = args[0] === "-C" ? args[1] : undefined;
  let commandIndex = repoPath === undefined ? 0 : 2;
  while (args[commandIndex] === "-c") commandIndex += 2;
  const command = args[commandIndex];
  const driverOverrides: string[] = [];
  if (command && FILTER_COMMANDS.has(command)) {
    const config = await runGit([
      ...(repoPath === undefined ? [] : ["-C", repoPath]),
      "config", "--null", "--name-only", "--get-regexp",
      "^filter\\..*\\.(clean|smudge|process|required)$",
    ], { cwd: options.cwd, env: options.env, allowFailure: true });
    if (config.code > 1) throw new Error(`Could not read Git driver configuration: ${config.stderr.trim()}`);
    for (const key of new Set(config.stdout.split("\0").filter(Boolean))) {
      driverOverrides.push("-c", `${key}=${key.endsWith(".required") ? "false" : ""}`);
    }
  }

  try {
    let commandPrefix = args.slice(0, commandIndex + 1);
    if (command === "merge-tree") {
      if (repoPath === undefined) throw new Error("A repository path is required for a guarded merge.");
      const [objectFormat, objects, attributes] = await Promise.all([
        detectObjectFormat(repoPath),
        runGit(["-C", repoPath, "rev-parse", "--path-format=absolute", "--git-path", "objects"]),
        runGit(["-C", repoPath, "rev-parse", "--path-format=absolute", "--git-path", "info/attributes"]),
      ]);
      mergeRepoPath = fs.mkdtempSync(path.join(os.tmpdir(), "neul-merge-"));
      await runGit(["init", "--bare", "--template=", `--object-format=${objectFormat}`, "--", mergeRepoPath]);
      const attributePath = attributes.stdout.trimEnd();
      if (fs.existsSync(attributePath)) {
        fs.mkdirSync(path.join(mergeRepoPath, "info"), { recursive: true });
        fs.copyFileSync(attributePath, path.join(mergeRepoPath, "info", "attributes"));
      }
      // Keep the object database and attributes while using Git's built-in merge drivers.
      env.GIT_OBJECT_DIRECTORY = objects.stdout.trimEnd();
      commandPrefix = ["-C", mergeRepoPath, "merge-tree"];
    }

    const fullArgs = [
      "-c", "core.hooksPath=/dev/null",
      "-c", "core.attributesFile=/dev/null",
      "-c", "core.fsmonitor=false",
      "-c", "diff.external=",
      "-c", "filter.lfs.clean=",
      "-c", "filter.lfs.smudge=",
      "-c", "filter.lfs.process=",
      "-c", "filter.lfs.required=false",
      ...driverOverrides,
      ...commandPrefix,
      ...(command === "diff" ? ["--no-ext-diff", "--no-textconv"] : []),
      ...args.slice(commandIndex + 1),
    ];

    if (options.secretValue !== undefined) {
      askpassPath = path.join(os.tmpdir(), `neul-askpass-${crypto.randomUUID()}.sh`);
      const script = "#!/bin/sh\nprintf '%s\\n' \"$NEUL_GIT_ASKPASS_SECRET\"\n";
      fs.writeFileSync(askpassPath, script, { mode: 0o700 });
      env["GIT_ASKPASS"] = askpassPath;
      env["NEUL_GIT_ASKPASS_SECRET"] = options.secretValue;
    }
    return await new Promise<GitRunResult>((resolve, reject) => {
      const child = execFile(
        "git",
        fullArgs,
        {
          cwd: options.cwd,
          env,
          maxBuffer: GIT_MAX_BUFFER,
          timeout: GIT_TIMEOUT_MS,
          encoding: "utf8",
        },
        (error, stdout, stderr) => {
          if (!error) {
            resolve({ stdout: stdout ?? "", stderr: stderr ?? "", code: 0 });
            return;
          }
          const err = error as NodeJS.ErrnoException & { code?: number | string };
          if (typeof err.code === "number" && options.allowFailure) {
            resolve({ stdout: stdout ?? "", stderr: stderr ?? "", code: err.code });
            return;
          }
          const detail = (stderr || stdout || error.message).trim();
          reject(new Error(`git ${args[0] ?? ""} failed: ${detail}`));
        },
      );
      if (options.stdin !== undefined) child.stdin?.end(options.stdin);
    });
  } finally {
    if (askpassPath) {
      fs.rmSync(askpassPath, { force: true });
    }
    if (mergeRepoPath) fs.rmSync(mergeRepoPath, { recursive: true, force: true });
  }
}

export function sanitizeGitUrl(rawUrl: string): string {
  try {
    const url = new URL(rawUrl);
    if (url.protocol === "http:" || url.protocol === "https:") {
      url.username = "";
      url.password = "";
      url.search = "";
      url.hash = "";
    } else if (url.protocol === "ssh:") {
      url.password = "";
    } else {
      return rawUrl;
    }
    return url.toString();
  } catch {
    return rawUrl;
  }
}

export function hasEmbeddedGitCredentials(rawUrl: string): boolean {
  try {
    const url = new URL(rawUrl);
    if (url.protocol === "http:" || url.protocol === "https:") {
      return Boolean(url.username || url.password || url.search || url.hash);
    }
    return url.protocol === "ssh:" && Boolean(url.password);
  } catch {
    return false;
  }
}

export async function detectObjectFormat(repoPath: string): Promise<GitObjectFormat> {
  const res = await runGit(["-C", repoPath, "rev-parse", "--show-object-format"], { allowFailure: true });
  const fmt = res.stdout.trim();
  return fmt === "sha256" ? "sha256" : "sha1";
}

export async function resolveBranchHead(repoPath: string, branch: string): Promise<string | null> {
  const res = await runGit(["-C", repoPath, "show-ref", "--verify", "--hash", "--", `refs/heads/${branch}`], { allowFailure: true });
  const oid = res.stdout.trim();
  return res.code === 0 && isValidGitHash(oid) ? oid : null;
}

export async function resolveSymbolicHeadBranch(repoPath: string): Promise<string | null> {
  const res = await runGit(["-C", repoPath, "symbolic-ref", "--short", "HEAD"], { allowFailure: true });
  const branch = res.stdout.trim();
  return res.code === 0 && branch ? branch : null;
}

function runGitCommit(
  repoPath: string,
  identity: GitIdentity,
  args: readonly ["commit" | "commit-tree", ...string[]],
): Promise<GitRunResult> {
  return runGit(
    ["-C", repoPath, "-c", `user.name=${identity.name}`, "-c", `user.email=${identity.email}`,
      "-c", "commit.gpgSign=false", ...args],
    {
      env: {
        GIT_AUTHOR_NAME: identity.name,
        GIT_AUTHOR_EMAIL: identity.email,
        GIT_COMMITTER_NAME: identity.name,
        GIT_COMMITTER_EMAIL: identity.email,
      },
    },
  );
}

async function seedInitialCommit(
  bareRepoPath: string,
  branch: string,
  objectFormat: GitObjectFormat,
  commitMessage: string,
  identity: GitIdentity = DEFAULT_GIT_IDENTITY,
  populateDir?: (workDir: string) => void,
): Promise<string> {
  const tempWork = fs.mkdtempSync(path.join(os.tmpdir(), "neul-seed-"));
  try {
    await runGit(["init", `--object-format=${objectFormat}`, `--initial-branch=${branch}`, tempWork]);
    if (populateDir) {
      populateDir(tempWork);
      await runGit(["-C", tempWork, "add", "-A"]);
    }
    await runGitCommit(tempWork, identity, ["commit", "--allow-empty", "-m", commitMessage]);
    const oidRes = await runGit(["-C", tempWork, "rev-parse", "--verify", "HEAD"]);
    const headCommit = oidRes.stdout.trim();
    await runGit(["-C", tempWork, "push", bareRepoPath, `HEAD:refs/heads/${branch}`]);
    await runGit(["-C", bareRepoPath, "symbolic-ref", "HEAD", `refs/heads/${branch}`]);
    return headCommit;
  } finally {
    fs.rmSync(tempWork, { recursive: true, force: true });
  }
}

export async function initEmptyBareRepo(
  bareRepoPath: string,
  defaultBranch = "main",
  objectFormat: GitObjectFormat = "sha256",
  identity: GitIdentity = DEFAULT_GIT_IDENTITY,
): Promise<{ defaultBranch: string; objectFormat: GitObjectFormat; headCommit: string }> {
  fs.mkdirSync(path.dirname(bareRepoPath), { recursive: true });
  fs.rmSync(bareRepoPath, { recursive: true, force: true });
  await runGit(["init", "--bare", `--object-format=${objectFormat}`, `--initial-branch=${defaultBranch}`, bareRepoPath]);
  const headCommit = await seedInitialCommit(bareRepoPath, defaultBranch, objectFormat, "chore: initialize project", identity);
  return { defaultBranch, objectFormat, headCommit };
}

export async function isGitDirectory(dirPath: string): Promise<boolean> {
  const res = await runGit(["-C", dirPath, "rev-parse", "--is-inside-work-tree"], { allowFailure: true });
  if (res.code === 0 && res.stdout.trim() === "true") {
    const top = await runGit(["-C", dirPath, "rev-parse", "--show-toplevel"], { allowFailure: true });
    if (top.code === 0) {
      return fs.realpathSync(top.stdout.trim()) === fs.realpathSync(dirPath);
    }
  }
  const bare = await runGit(["-C", dirPath, "rev-parse", "--is-bare-repository"], { allowFailure: true });
  return bare.code === 0 && bare.stdout.trim() === "true";
}

export async function cloneBareRepository(
  sourceUri: string,
  bareRepoPath: string,
  options: { preferredBranch?: string; secretValue?: string; gitIdentity?: GitIdentity } = {},
): Promise<{ defaultBranch: string; objectFormat: GitObjectFormat; headCommit: string }> {
  if (sourceUri.startsWith("-")) throw new Error("Git source cannot start with a dash.");
  const sanitized = sanitizeGitUrl(sourceUri);
  fs.mkdirSync(path.dirname(bareRepoPath), { recursive: true });
  fs.rmSync(bareRepoPath, { recursive: true, force: true });
  try {
    await runGit(["clone", "--bare", "--no-local", "--", sourceUri, bareRepoPath], {
      secretValue: options.secretValue,
    });
  } catch (error) {
    if (error instanceof Error && sanitized !== sourceUri) {
      throw new Error(error.message.replaceAll(sourceUri, sanitized));
    }
    throw error;
  }
  if (sanitized !== sourceUri) {
    await runGit(["-C", bareRepoPath, "remote", "set-url", "origin", sanitized]);
  }
  const objectFormat = await detectObjectFormat(bareRepoPath);
  let branch = options.preferredBranch ?? (await resolveSymbolicHeadBranch(bareRepoPath)) ?? "main";
  let headCommit = await resolveBranchHead(bareRepoPath, branch);
  if (!headCommit) {
    const symBranch = await resolveSymbolicHeadBranch(bareRepoPath);
    if (symBranch) {
      headCommit = await resolveBranchHead(bareRepoPath, symBranch);
      if (headCommit) branch = symBranch;
    }
  }
  if (!headCommit) {
    const refsRes = await runGit(["-C", bareRepoPath, "for-each-ref", "--format=%(refname:short)", "refs/heads"], {
      allowFailure: true,
    });
    const firstBranch = refsRes.stdout
      .split("\n")
      .map((s) => s.trim())
      .find(Boolean);
    if (firstBranch) {
      branch = firstBranch;
      headCommit = await resolveBranchHead(bareRepoPath, branch);
    }
  }
  if (!headCommit) {
    headCommit = await seedInitialCommit(bareRepoPath, branch, objectFormat, "chore: initialize repository", options.gitIdentity);
  } else {
    await runGit(["-C", bareRepoPath, "symbolic-ref", "HEAD", `refs/heads/${branch}`]);
  }
  return { defaultBranch: branch, objectFormat, headCommit };
}

function isSameOrInside(candidate: string, root: string): boolean {
  if (candidate === root) return true;
  const rel = path.relative(root, candidate);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function copyValidatedTree(sourceDir: string, destDir: string, managedRoots: readonly string[]): number {
  const realRoot = fs.realpathSync(sourceDir);
  let copiedFiles = 0;

  const walk = (currSrc: string, currDest: string): void => {
    fs.mkdirSync(currDest, { recursive: true });
    const entries = fs.readdirSync(currSrc, { withFileTypes: true });
    for (const entry of entries) {
      const srcPath = path.join(currSrc, entry.name);
      const dstPath = path.join(currDest, entry.name);
      const rel = path.relative(realRoot, srcPath);
      if (entry.name === ".git") continue;
      if (managedRoots.some((root) => isSameOrInside(canonicalizePathForGuard(srcPath, currSrc), root))) continue;
      if (entry.isSymbolicLink()) {
        let target: string;
        try {
          target = fs.readlinkSync(srcPath);
        } catch {
          throw new Error(`Snapshot rejected: unreadable symlink "${rel}" in "${sourceDir}".`);
        }
        const resolved = path.resolve(currSrc, target);
        let realTarget: string;
        try {
          realTarget = fs.realpathSync.native(srcPath);
        } catch {
          throw new Error(`Snapshot rejected: dangling or looping symlink "${rel}" escapes verification in "${sourceDir}".`);
        }
        if (!isSameOrInside(realTarget, realRoot)) {
          throw new Error(`Snapshot rejected: symlink "${rel}" points outside "${sourceDir}" (${realTarget}).`);
        }
        if (path.relative(realRoot, realTarget).split(path.sep).includes(".git")) continue;
        if (path.isAbsolute(target)) {
          throw new Error(`Snapshot rejected: symlink "${rel}" has an absolute target.`);
        }
        if (!isSameOrInside(resolved, realRoot)) {
          throw new Error(`Snapshot rejected: symlink "${rel}" traverses outside "${sourceDir}".`);
        }
        fs.symlinkSync(target, dstPath);
        continue;
      }
      if (entry.isDirectory()) {
        walk(srcPath, dstPath);
      } else if (entry.isFile()) {
        const stat = fs.statSync(srcPath);
        fs.copyFileSync(srcPath, dstPath);
        fs.chmodSync(dstPath, stat.mode & 0o777);
        copiedFiles += 1;
      }
    }
  };

  walk(realRoot, destDir);
  return copiedFiles;
}

export async function importDirectorySnapshot(
  sourceDir: string,
  bareRepoPath: string,
  defaultBranch = "main",
  objectFormat: GitObjectFormat = "sha256",
  identity: GitIdentity = DEFAULT_GIT_IDENTITY,
  managedRoots: readonly string[] = [],
): Promise<{ defaultBranch: string; objectFormat: GitObjectFormat; headCommit: string; fileCount: number }> {
  fs.mkdirSync(path.dirname(bareRepoPath), { recursive: true });
  fs.rmSync(bareRepoPath, { recursive: true, force: true });
  await runGit(["init", "--bare", `--object-format=${objectFormat}`, `--initial-branch=${defaultBranch}`, bareRepoPath]);

  let fileCount = 0;
  const headCommit = await seedInitialCommit(
    bareRepoPath,
    defaultBranch,
    objectFormat,
    "chore: initial server directory snapshot",
    identity,
    (workDir) => {
      fileCount = copyValidatedTree(sourceDir, workDir, managedRoots);
    },
  );
  return { defaultBranch, objectFormat, headCommit, fileCount };
}

export async function refreshDirectorySnapshot(
  sourceDir: string,
  bareRepoPath: string,
  branch: string,
  identity: GitIdentity = DEFAULT_GIT_IDENTITY,
  managedRoots: readonly string[] = [],
): Promise<{ headCommit: string; fileCount: number }> {
  const tempWork = fs.mkdtempSync(path.join(os.tmpdir(), "neul-sync-snap-"));
  let fileCount = 0;
  try {
    await runGit(["clone", "--branch", branch, bareRepoPath, tempWork]);
    for (const entry of fs.readdirSync(tempWork)) {
      if (entry === ".git") continue;
      fs.rmSync(path.join(tempWork, entry), { recursive: true, force: true });
    }
    fileCount = copyValidatedTree(sourceDir, tempWork, managedRoots);
    await runGit(["-C", tempWork, "add", "-A"]);
    const status = await runGit(["-C", tempWork, "status", "--porcelain=v1"]);
    if (status.stdout.trim()) {
      await runGitCommit(tempWork, identity, ["commit", "-m", "chore: sync server directory snapshot"]);
      await runGit(["-C", tempWork, "push", "origin", `HEAD:refs/heads/${branch}`]);
    }
    const headCommit = (await resolveBranchHead(bareRepoPath, branch)) ?? "";
    return { headCommit, fileCount };
  } finally {
    fs.rmSync(tempWork, { recursive: true, force: true });
  }
}

export async function fetchBareRepository(
  bareRepoPath: string,
  sourceUri: string,
  defaultBranch: string,
  secretValue?: string,
): Promise<{ headCommit: string | null }> {
  if (sourceUri.startsWith("-")) throw new Error("Git source cannot start with a dash.");
  await runGit(
    ["-C", bareRepoPath, "fetch", "--prune", "--", sourceUri, "+refs/heads/*:refs/remotes/origin/*"],
    { secretValue },
  );
  const remoteRes = await runGit(
    ["-C", bareRepoPath, "rev-parse", "--verify", `refs/remotes/origin/${defaultBranch}`],
    { allowFailure: true },
  );
  const remoteOid = remoteRes.stdout.trim();
  const localHead = await resolveBranchHead(bareRepoPath, defaultBranch);
  if (remoteRes.code === 0 && isValidGitHash(remoteOid) && remoteOid !== localHead
      && (localHead === null || await isAncestor(bareRepoPath, localHead, remoteOid))) {
    await runGit([
      "-C", bareRepoPath, "update-ref", `refs/heads/${defaultBranch}`, remoteOid, localHead ?? "0".repeat(remoteOid.length),
    ]);
  }
  const headCommit = await resolveBranchHead(bareRepoPath, defaultBranch);
  return { headCommit };
}

export async function inspectReadiness(
  bareRepoPath: string,
  defaultBranch: string,
): Promise<ProjectReadiness> {
  const objectFormat = await detectObjectFormat(bareRepoPath);
  const headCommit = await resolveBranchHead(bareRepoPath, defaultBranch);
  const warnings: string[] = [];
  let hasSubmodules = false;
  let hasLfsPointers = false;
  let fileCount = 0;

  if (headCommit) {
    const lsTree = await runGit(["-C", bareRepoPath, "ls-tree", "-r", headCommit], { allowFailure: true });
    if (lsTree.code === 0) {
      for (const line of lsTree.stdout.split("\n")) {
        if (!line) continue;
        fileCount += 1;
        const [meta, filePath] = line.split("\t");
        if (!meta || !filePath) continue;
        if (filePath === ".gitmodules" || meta.includes(" commit ")) {
          hasSubmodules = true;
        }
      }
    }
    const lfsGrep = await runGit(
      ["-C", bareRepoPath, "grep", "-l", "version https://git-lfs.github.com/spec/v1", headCommit],
      { allowFailure: true },
    );
    if (lfsGrep.code === 0 && lfsGrep.stdout.trim().length > 0) {
      hasLfsPointers = true;
    }
  }

  if (hasSubmodules) {
    warnings.push("Submodules detected (.gitmodules or gitlink entries); submodules are not checked out automatically.");
  }
  if (hasLfsPointers) {
    warnings.push("Unresolved Git LFS pointer files detected (LFS smudge disabled).");
  }

  return {
    objectFormat,
    defaultBranch,
    headCommit,
    hasSubmodules,
    hasLfsPointers,
    warnings,
    fileCount,
  };
}

export async function addTaskWorktree(
  bareRepoPath: string,
  worktreePath: string,
  branch: string,
  baseCommit: string,
): Promise<void> {
  fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
  await runGit(["-C", bareRepoPath, "worktree", "prune"], { allowFailure: true });
  await runGit(["-C", bareRepoPath, "worktree", "add", "-b", branch, worktreePath, baseCommit]);
}

function requireGitHash(value: string, label: string): string {
  if (!isValidGitHash(value)) throw new Error(`Invalid Git hash for ${label}.`);
  return value.trim().toLowerCase();
}

async function resolveWorktreeHead(worktreePath: string): Promise<string | null> {
  const result = await runGit(["-C", worktreePath, "rev-parse", "--verify", "HEAD"], { allowFailure: true });
  const head = result.stdout.trim();
  return result.code === 0 && isValidGitHash(head) ? head : null;
}

async function assertWorktreeBranch(worktreePath: string, branch: string, bareRepoPath?: string): Promise<void> {
  const head = await runGit(["-C", worktreePath, "symbolic-ref", "--quiet", "HEAD"], { allowFailure: true });
  if (head.code !== 0 || head.stdout.trim() !== `refs/heads/${branch}`) {
    throw new Error(`Worktree ${worktreePath} is not attached to branch ${branch}.`);
  }
  if (bareRepoPath !== undefined) {
    const common = await runGit(["-C", worktreePath, "rev-parse", "--path-format=absolute", "--git-common-dir"]);
    if (fs.realpathSync(common.stdout.trimEnd()) !== fs.realpathSync(bareRepoPath)) {
      throw new Error(`Worktree ${worktreePath} is not linked to the project repository.`);
    }
  }
}

export async function addImplWorktree(
  bareRepoPath: string,
  worktreePath: string,
  branch: string,
  startCommit: string,
  worktreeRoot?: string,
): Promise<void> {
  const commit = requireGitHash(startCommit, "implementation worktree start");
  fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
  await runGit(["-C", bareRepoPath, "worktree", "prune", "--expire", "now"]);
  const existingHead = await resolveBranchHead(bareRepoPath, branch);
  if (existingHead !== null && existingHead !== commit) {
    throw new Error(`Implementation branch ${branch} already has a different head commit.`);
  }
  const branchArgs = existingHead === null ? ["-b", branch] : [];
  const created = !fs.existsSync(path.join(worktreePath, ".git"));
  if (created) {
    await runGit(["-C", bareRepoPath, "worktree", "add", ...branchArgs, "--", worktreePath, existingHead ? branch : commit]);
  }
  try {
    await assertWorktreeBranch(worktreePath, branch, bareRepoPath);
    const status = await runGit(["-C", worktreePath, "status", "--porcelain=v1", "--untracked-files=all", "--ignored"]);
    if (status.stdout || (await resolveWorktreeHead(worktreePath)) !== commit) {
      throw new Error(`Implementation worktree ${worktreePath} is not clean at its start commit.`);
    }
  } catch (error) {
    if (created) {
      await removeWorktree(bareRepoPath, worktreePath, branch, { force: true, deleteBranch: existingHead === null, worktreeRoot });
    }
    throw error;
  }
}

export async function syncWorktreeToCommit(worktreePath: string, targetCommit: string, branchName?: string): Promise<void> {
  const commit = requireGitHash(targetCommit, "worktree sync");
  if (branchName !== undefined) await assertWorktreeBranch(worktreePath, branchName);
  await runGit(["-C", worktreePath, "reset", "--hard", commit]);
  await runGit(["-C", worktreePath, "clean", "-fd"]);
}

export async function commitAllWorktreeChanges(
  worktreePath: string,
  identity: GitIdentity,
  message: string,
): Promise<{ committed: boolean; headCommit: string | null }> {
  const status = await runGit(["-C", worktreePath, "status", "--porcelain=v1", "--untracked-files=all"]);
  const committed = status.stdout.length > 0;
  if (committed) {
    await runGit(["-C", worktreePath, "add", "-A"]);
    await runGitCommit(worktreePath, identity, ["commit", "-m", message]);
  }
  return { committed, headCommit: await resolveWorktreeHead(worktreePath) };
}

async function isAncestor(bareRepoPath: string, ancestor: string, descendant: string): Promise<boolean> {
  const result = await runGit(
    ["-C", bareRepoPath, "merge-base", "--is-ancestor", ancestor, descendant],
    { allowFailure: true },
  );
  if (result.code > 1) throw new Error(`git merge-base failed: ${result.stderr.trim()}`);
  return result.code === 0;
}

async function mergeCommitTrees(bareRepoPath: string, baseCommit: string, candidateCommit: string): Promise<
  { treeOid: string; conflictingFiles: null } | { treeOid: null; conflictingFiles: string[] }
> {
  const result = await runGit([
    "-C", bareRepoPath, "merge-tree", "--write-tree", "--name-only", "-z", "--no-messages", baseCommit, candidateCommit,
  ], { allowFailure: true });
  const [treeOid = "", ...paths] = result.stdout.split("\0");
  if (!isValidGitHash(treeOid)) throw new Error(`git merge-tree failed: ${result.stderr.trim() || "missing merge tree hash"}`);
  if (result.code !== 0) return { treeOid: null, conflictingFiles: [...new Set(paths.filter(Boolean))] };
  return { treeOid, conflictingFiles: null };
}

async function createMergeCommit(
  bareRepoPath: string,
  identity: GitIdentity,
  treeOid: string,
  baseCommit: string,
  candidateCommit: string,
  message: string,
): Promise<string> {
  const result = await runGitCommit(bareRepoPath, identity, [
    "commit-tree", treeOid, "-p", baseCommit, "-p", candidateCommit, "-m", message,
  ]);
  return requireGitHash(result.stdout, "merge commit");
}

export async function integrateCommitWithMergeTree(params: {
  readonly bareRepoPath: string;
  readonly taskBranch: string;
  readonly taskWorktreePath: string;
  readonly implCommit: string;
  readonly workerRef: string;
  readonly gitIdentity: GitIdentity;
}): Promise<ImplIntegrationResult> {
  const { bareRepoPath, taskBranch, taskWorktreePath, workerRef, gitIdentity } = params;
  const implCommit = requireGitHash(params.implCommit, "implementation commit");
  const currentTaskHead = await resolveBranchHead(bareRepoPath, taskBranch);
  if (currentTaskHead === null) throw new Error(`Task branch ${taskBranch} has no head commit.`);

  if (await isAncestor(bareRepoPath, implCommit, currentTaskHead)) {
    await assertWorktreeBranch(taskWorktreePath, taskBranch, bareRepoPath);
    const worktreeHead = await resolveWorktreeHead(taskWorktreePath);
    // A CAS ref update is visible through symbolic HEAD even if the preceding checkout failed.
    const tracked = await runGit(
      ["-C", taskWorktreePath, "status", "--porcelain=v1", "--untracked-files=no"],
    );
    if (worktreeHead !== currentTaskHead || tracked.stdout.length > 0) {
      await syncWorktreeToCommit(taskWorktreePath, currentTaskHead, taskBranch);
    }
    return {
      workerRef, integrated: true, alreadyIntegrated: true, implCommit, mergedCommit: currentTaskHead,
      conflictingFiles: [], summary: "Already integrated into task branch.",
    };
  }

  let mergedCommit = implCommit;
  let summary = "Fast-forward integrated worker changes.";
  if (!(await isAncestor(bareRepoPath, currentTaskHead, implCommit))) {
    const merge = await mergeCommitTrees(bareRepoPath, currentTaskHead, implCommit);
    if (merge.treeOid === null) {
      return {
        workerRef, integrated: false, implCommit, mergedCommit: null, conflictingFiles: merge.conflictingFiles,
        summary: "Worker changes conflict with the task branch.",
      };
    }
    mergedCommit = await createMergeCommit(
      bareRepoPath, gitIdentity, merge.treeOid, currentTaskHead, implCommit, `Merge worker ${workerRef} into ${taskBranch}`,
    );
    summary = "Merged worker changes into task branch.";
  }

  await assertWorktreeBranch(taskWorktreePath, taskBranch, bareRepoPath);
  await runGit(["-C", bareRepoPath, "update-ref", `refs/heads/${taskBranch}`, mergedCommit, currentTaskHead]);
  await syncWorktreeToCommit(taskWorktreePath, mergedCommit, taskBranch);
  return { workerRef, integrated: true, implCommit, mergedCommit, conflictingFiles: [], summary };
}

export async function listChangedFilesSinceBase(worktreePath: string, baseCommit: string): Promise<string[]> {
  const commit = requireGitHash(baseCommit, "changed files base");
  const changed = await runGit(["-C", worktreePath, "diff", "--name-only", "-z", "--no-renames", commit, "--"]);
  const status = await runGit([
    "-C", worktreePath, "status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames",
  ]);
  const files = new Set(changed.stdout.split("\0").filter(Boolean));
  for (const entry of status.stdout.split("\0")) {
    if (entry.startsWith("?? ")) files.add(entry.slice(3));
  }
  return [...files].sort();
}

export async function createDetachedCheckWorktree(params: {
  readonly bareRepoPath: string;
  readonly baseCommit: string;
  readonly candidateCommit: string;
  readonly checkWorktreePath: string;
  readonly gitIdentity: GitIdentity;
}): Promise<
  { ok: true; checkedCommit: string; worktreePath: string }
  | { ok: false; conflictingFiles: string[]; summary: string }
> {
  const { bareRepoPath, checkWorktreePath, gitIdentity } = params;
  const baseCommit = requireGitHash(params.baseCommit, "check base");
  const candidateCommit = requireGitHash(params.candidateCommit, "check candidate");
  let checkedCommit = candidateCommit;
  if (baseCommit !== candidateCommit && !(await isAncestor(bareRepoPath, baseCommit, candidateCommit))) {
    const merge = await mergeCommitTrees(bareRepoPath, baseCommit, candidateCommit);
    if (merge.treeOid === null) {
      return { ok: false, conflictingFiles: merge.conflictingFiles, summary: "Candidate changes conflict with the check base." };
    }
    checkedCommit = await createMergeCommit(
      bareRepoPath, gitIdentity, merge.treeOid, baseCommit, candidateCommit, "Merge candidate with check base",
    );
  }
  fs.mkdirSync(path.dirname(checkWorktreePath), { recursive: true });
  await runGit(["-C", bareRepoPath, "worktree", "prune", "--expire", "now"]);
  await runGit(["-C", bareRepoPath, "worktree", "add", "--detach", "--", checkWorktreePath, checkedCommit]);
  return { ok: true, checkedCommit, worktreePath: checkWorktreePath };
}

function defaultWorktreeRoot(bareRepoPath: string): string {
  const projectDir = path.dirname(bareRepoPath);
  return path.resolve(projectDir, "..", "..", "worktrees", path.basename(projectDir));
}

async function verifyWorktreeForRemoval(
  bareRepoPath: string, worktreePath: string, worktreeRoot: string, branch: string | null,
): Promise<string | null> {
  const canonical = canonicalizePathForGuard(worktreePath, process.cwd());
  const root = path.resolve(worktreeRoot);
  if (canonical === root || !isSameOrInside(canonical, root)) {
    throw new Error("Worktree path is outside the project's managed worktree root.");
  }
  try {
    if (!fs.lstatSync(worktreePath).isDirectory()) throw new Error("Worktree path must be a directory.");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }

  const listed = await runGit(["-C", bareRepoPath, "worktree", "list", "--porcelain", "-z"]);
  const state = branch === null ? "detached" : `branch refs/heads/${branch}`;
  for (const record of listed.stdout.split("\0\0")) {
    const [worktree, ...fields] = record.split("\0");
    if (!worktree?.startsWith("worktree ") || !fields.includes(state) || fields.includes("bare")) continue;
    const registered = worktree.slice("worktree ".length);
    if (path.resolve(registered) !== canonical) continue;

    const common = await runGit(["-C", canonical, "rev-parse", "--path-format=absolute", "--git-common-dir"]);
    const top = await runGit(["-C", canonical, "rev-parse", "--show-toplevel"]);
    const head = await runGit(["-C", canonical, "symbolic-ref", "--quiet", "HEAD"], { allowFailure: true });
    const expectedHead = branch === null ? head.code === 1 : head.code === 0 && head.stdout.trimEnd() === `refs/heads/${branch}`;
    if (fs.realpathSync(common.stdout.trimEnd()) === fs.realpathSync(bareRepoPath)
        && fs.realpathSync(top.stdout.trimEnd()) === canonical && expectedHead) {
      return canonical;
    }
    break;
  }
  throw new Error("Path is not a registered worktree of this project in the expected checkout state.");
}

export async function removeDetachedWorktree(
  bareRepoPath: string, checkWorktreePath: string, worktreeRoot = defaultWorktreeRoot(bareRepoPath),
): Promise<void> {
  const verified = await verifyWorktreeForRemoval(bareRepoPath, checkWorktreePath, worktreeRoot, null);
  if (verified !== null) {
    await runGit(["-C", bareRepoPath, "worktree", "remove", "--force", "--force", "--", verified]);
  }
  await runGit(["-C", bareRepoPath, "worktree", "prune", "--expire", "now"]);
}

function parseNameStatusZ(raw: string): Map<string, { status: TaskDiffFile["status"]; oldPath?: string }> {
  const out = new Map<string, { status: TaskDiffFile["status"]; oldPath?: string }>();
  const tokens = raw.split("\0").filter((t) => t.length > 0);
  let i = 0;
  while (i < tokens.length) {
    const code = tokens[i]!;
    const kind = code[0];
    if (kind === "R" || kind === "C") {
      const oldPath = tokens[i + 1] ?? "";
      const newPath = tokens[i + 2] ?? "";
      if (newPath) out.set(newPath, { status: "renamed", oldPath });
      i += 3;
      continue;
    }
    const filePath = tokens[i + 1] ?? "";
    i += 2;
    if (!filePath) continue;
    let status: TaskDiffFile["status"] = "modified";
    if (kind === "A") status = "added";
    else if (kind === "D") status = "deleted";
    out.set(filePath, { status });
  }
  return out;
}

function parseNumstatZ(raw: string): Map<string, { additions: number; deletions: number; binary: boolean }> {
  const out = new Map<string, { additions: number; deletions: number; binary: boolean }>();
  const tokens = raw.split("\0");
  let i = 0;
  while (i < tokens.length) {
    const entry = tokens[i];
    if (!entry) {
      i += 1;
      continue;
    }
    const parts = entry.split("\t");
    if (parts.length < 3) {
      i += 1;
      continue;
    }
    const addStr = parts[0]!;
    const delStr = parts[1]!;
    const binary = addStr === "-" || delStr === "-";
    const additions = binary ? 0 : Number.parseInt(addStr, 10) || 0;
    const deletions = binary ? 0 : Number.parseInt(delStr, 10) || 0;
    let filePath = parts.slice(2).join("\t");
    if (filePath === "") {
      // -z rename format emits two extra NUL-separated paths
      const oldPath = tokens[i + 1] ?? "";
      const newPath = tokens[i + 2] ?? "";
      filePath = newPath || oldPath;
      i += 3;
    } else {
      i += 1;
    }
    if (filePath) {
      out.set(filePath, { additions, deletions, binary });
    }
  }
  return out;
}

export async function computeTaskWorktreeDiff(params: {
  readonly projectRef: string;
  readonly taskRef: string;
  readonly bareRepoPath: string;
  readonly worktreePath: string;
  readonly baseCommit: string;
  readonly branch: string;
  readonly objectFormat?: GitObjectFormat;
  readonly includePatch?: boolean;
  /** Defaults to 256 KiB (JSON diff view); `Infinity` returns the full patch. */
  readonly maxPatchBytes?: number;
}): Promise<TaskDiff> {
  const objectFormat = params.objectFormat ?? (await detectObjectFormat(params.bareRepoPath));
  const includePatch = params.includePatch !== false;
  const maxPatchBytes = params.maxPatchBytes ?? MAX_PATCH_BYTES;
  const worktreeExists = fs.existsSync(params.worktreePath);

  if (!worktreeExists) {
    const headCommit = await resolveBranchHead(params.bareRepoPath, params.branch);
    const compareTarget = headCommit ?? params.baseCommit;
    const nsRes = await runGit([
      "-C",
      params.bareRepoPath,
      "diff",
      "--name-status",
      "-z",
      "-M",
      params.baseCommit,
      compareTarget,
    ]);
    const numRes = await runGit([
      "-C",
      params.bareRepoPath,
      "diff",
      "--numstat",
      "-z",
      "-M",
      params.baseCommit,
      compareTarget,
    ]);
    const patchRes = includePatch
      ? await runGit(["-C", params.bareRepoPath, "diff", "--no-ext-diff", "--no-color", "-M", params.baseCommit, compareTarget])
      : { stdout: "", stderr: "", code: 0 };

    const statusMap = parseNameStatusZ(nsRes.stdout);
    const numMap = parseNumstatZ(numRes.stdout);
    const files: TaskDiffFile[] = [];
    for (const [filePath, info] of statusMap) {
      const nums = numMap.get(filePath) ?? { additions: 0, deletions: 0, binary: false };
      files.push({
        path: filePath,
        status: info.status,
        ...(info.oldPath ? { oldPath: info.oldPath } : {}),
        additions: nums.additions,
        deletions: nums.deletions,
        binary: nums.binary,
      });
    }
    const truncated = Buffer.byteLength(patchRes.stdout, "utf8") > maxPatchBytes;
    const patch = truncated ? patchRes.stdout.slice(0, maxPatchBytes) : patchRes.stdout;
    return {
      taskRef: params.taskRef,
      projectRef: params.projectRef,
      fetchRepoPath: params.bareRepoPath,
      baseCommit: params.baseCommit,
      headCommit,
      objectFormat,
      hasUncommittedChanges: false,
      files,
      patch,
      truncated,
    };
  }

  const headCommit = await resolveWorktreeHead(params.worktreePath);
  const statusRes = await runGit(["-C", params.worktreePath, "status", "--porcelain=v1", "--untracked-files=all"]);
  const hasUncommittedChanges = statusRes.stdout.trim().length > 0;
  const untrackedFiles = new Set<string>();
  for (const line of statusRes.stdout.split("\n")) {
    if (line.startsWith("?? ")) {
      untrackedFiles.add(line.slice(3).trim());
    }
  }

  const tmpIndex = path.join(os.tmpdir(), `neul-diff-idx-${crypto.randomUUID()}`);
  try {
    await runGit(["-C", params.worktreePath, "add", "-A"], {
      env: { GIT_INDEX_FILE: tmpIndex },
    });
    const env = { GIT_INDEX_FILE: tmpIndex };
    const nsRes = await runGit(["-C", params.worktreePath, "diff", "--cached", "--name-status", "-z", "-M", params.baseCommit], {
      env,
    });
    const numRes = await runGit(["-C", params.worktreePath, "diff", "--cached", "--numstat", "-z", "-M", params.baseCommit], {
      env,
    });
    const patchRes = includePatch
      ? await runGit(["-C", params.worktreePath, "diff", "--cached", "--no-ext-diff", "--no-color", "-M", params.baseCommit], { env })
      : { stdout: "", stderr: "", code: 0 };

    const statusMap = parseNameStatusZ(nsRes.stdout);
    const numMap = parseNumstatZ(numRes.stdout);
    const files: TaskDiffFile[] = [];
    for (const [filePath, info] of statusMap) {
      const nums = numMap.get(filePath) ?? { additions: 0, deletions: 0, binary: false };
      const status = untrackedFiles.has(filePath) && info.status === "added" ? "untracked" : info.status;
      files.push({
        path: filePath,
        status,
        ...(info.oldPath ? { oldPath: info.oldPath } : {}),
        additions: nums.additions,
        deletions: nums.deletions,
        binary: nums.binary,
      });
    }
    const truncated = Buffer.byteLength(patchRes.stdout, "utf8") > maxPatchBytes;
    const patch = truncated ? patchRes.stdout.slice(0, maxPatchBytes) : patchRes.stdout;
    return {
      taskRef: params.taskRef,
      projectRef: params.projectRef,
      fetchRepoPath: params.bareRepoPath,
      baseCommit: params.baseCommit,
      headCommit,
      objectFormat,
      hasUncommittedChanges,
      files,
      patch,
      truncated,
    };
  } finally {
    fs.rmSync(tmpIndex, { force: true });
  }
}

export async function removeWorktree(
  bareRepoPath: string,
  worktreePath: string,
  branch: string,
  options: { force?: boolean; deleteBranch?: boolean; worktreeRoot?: string } = {},
): Promise<{ removed: boolean; reason?: string }> {
  const verified = await verifyWorktreeForRemoval(
    bareRepoPath, worktreePath, options.worktreeRoot ?? defaultWorktreeRoot(bareRepoPath), branch,
  );
  if (verified === null) {
    await runGit(["-C", bareRepoPath, "worktree", "prune", "--expire", "now"], { allowFailure: true });
    if (options.deleteBranch) {
      await runGit(["-C", bareRepoPath, "branch", "-D", "--", branch], { allowFailure: true });
    }
    return { removed: true };
  }

  if (!options.force) {
    const dirtyRes = await runGit(
      ["-C", verified, "status", "--porcelain=v1", "--untracked-files=all", "--ignored"],
      { allowFailure: true },
    );
    if (dirtyRes.code !== 0 || dirtyRes.stdout.trim().length > 0) {
      return { removed: false, reason: "dirty_worktree" };
    }
  }

  const result = await runGit(
    ["-C", bareRepoPath, "worktree", "remove", ...(options.force ? ["--force"] : []), "--", verified],
    { allowFailure: true },
  );
  if (result.code !== 0) return { removed: false, reason: "worktree_remove_failed" };
  if (options.deleteBranch) {
    await runGit(["-C", bareRepoPath, "branch", "-D", "--", branch], { allowFailure: true });
  }
  return { removed: true };
}

export async function mergeWorktreeBranchLocally(params: {
  readonly projectRef: string;
  readonly taskRef: string;
  readonly bareRepoPath: string;
  /** Repository holding the candidate branch and worktree (a private task's `private.git`); defaults to `bareRepoPath`. */
  readonly candidateRepoPath?: string;
  readonly worktreePath: string;
  readonly baseCommit: string;
  readonly branch: string;
  readonly baseBranch: string;
  /**
   * The exact candidate the owner approved. The merge refuses anything else: a branch that moved or a worktree that
   * changed after the approval was checked is never committed, fetched into the project repository or merged.
   */
  readonly expectedCandidateCommit?: string;
  readonly gitIdentity?: GitIdentity;
  readonly beforePrivateFetch?: () => void;
  readonly canPruneSharedRepo?: () => boolean;
  /** Runs once every temporary merge ref of a private candidate is gone from `bareRepoPath` (and pruned if needed). */
  readonly onMergeRefsRemoved?: () => void;
}): Promise<{ mergedCommit: string; diff: TaskDiff }> {
  const identity = params.gitIdentity ?? DEFAULT_GIT_IDENTITY;
  const candidateRepo = params.candidateRepoPath ?? params.bareRepoPath;
  const expected = params.expectedCandidateCommit;
  const assertApproved = (commit: string | null, where: string) => {
    if (expected !== undefined && commit !== expected) {
      throw new Error(`Candidate branch ${params.branch} ${where} is not the approved commit ${expected}.`);
    }
  };
  // An approved candidate is merged as it is: it is checked before anything is committed, and later edits in the
  // worktree are left there rather than swept into the merge.
  assertApproved(await resolveBranchHead(candidateRepo, params.branch), "head");
  if (expected === undefined && fs.existsSync(params.worktreePath)) {
    await commitAllWorktreeChanges(params.worktreePath, identity, `${params.taskRef}: candidate changes`);
  }

  const diff = await computeTaskWorktreeDiff({
    projectRef: params.projectRef,
    taskRef: params.taskRef,
    bareRepoPath: candidateRepo,
    worktreePath: params.worktreePath,
    baseCommit: params.baseCommit,
    branch: params.branch,
    includePatch: true,
  });

  const candidateCommit = await resolveBranchHead(candidateRepo, params.branch);
  if (!candidateCommit) {
    throw new Error(`Candidate branch ${params.branch} missing head commit.`);
  }
  // The fetched tip is compared with this one below, so a private merge publishes the approved commit or nothing.
  assertApproved(candidateCommit, "head");
  if (candidateRepo === params.bareRepoPath) {
    return { mergedCommit: await mergeCommitIntoBranch(params, identity, candidateCommit), diff };
  }
  // The owner approved merging a private candidate: only now do its commits enter the project repository, through a
  // temporary ref scoped to the task that never outlives the merge. A failed merge leaves no reachable trace and its
  // objects are pruned. The caller marks the task isolation-pending first, so a crash before the cleanup below leaves
  // the ref for restart isolation to delete (and keeps lower tiers out of the repository until then).
  const taskUuid = params.taskRef.replace(/^task:/, "");
  if (!TASK_UUID_SEGMENT.test(taskUuid)) throw new Error(`Invalid task ID for merge ref: ${params.taskRef}`);
  const tempRef = `${MERGE_REF_ROOT}/${taskUuid}/${crypto.randomUUID()}`;
  let merged = false;
  params.beforePrivateFetch?.();
  try {
    await runGit([
      "-C", params.bareRepoPath, "fetch", "--no-tags", "--no-write-fetch-head", "--", candidateRepo,
      `+refs/heads/${params.branch}:${tempRef}`,
    ]);
    const fetched = (await runGit(["-C", params.bareRepoPath, "rev-parse", "--verify", tempRef])).stdout.trim();
    if (fetched !== candidateCommit) throw new Error(`Candidate branch ${params.branch} moved during the merge.`);
    const mergedCommit = await mergeCommitIntoBranch(params, identity, candidateCommit);
    merged = true;
    return { mergedCommit, diff };
  } finally {
    // Also drops refs an earlier crashed merge of this task left behind; those need a prune even after a clean merge.
    const refs = await listRefs(params.bareRepoPath, `${MERGE_REF_ROOT}/${taskUuid}`);
    const needsPrune = !merged || refs.some((ref) => ref !== tempRef);
    const marker = path.join(params.bareRepoPath, MERGE_CLEANUP_MARKER);
    // If pruning is interrupted or deferred, the marker survives even after the last ref is gone.
    if (needsPrune) fs.writeFileSync(marker, "");
    await deleteMergeRefs(params.bareRepoPath, refs);
    const deferred = needsPrune && params.canPruneSharedRepo?.() === false;
    if (needsPrune && !deferred) {
      await pruneUnreachableObjects(params.bareRepoPath);
      fs.unlinkSync(marker);
    }
    if (!deferred) params.onMergeRefsRemoved?.();
  }
}

const MERGE_REF_ROOT = "refs/neul/merge";
const MERGE_CLEANUP_MARKER = "neul-merge-cleanup-pending";
/** Private-repository-only pins for task commits whose last shared reference was a reflog entry or pseudo-ref. */
const TASK_HISTORY_REF_ROOT = "refs/neul/task-history";
const TASK_UUID_SEGMENT = /^[a-z0-9][a-z0-9._-]*$/i;

export function hasPendingMergeCleanup(repoPath: string): boolean {
  if (fs.existsSync(path.join(repoPath, MERGE_CLEANUP_MARKER))) return true;
  const loose = path.join(repoPath, MERGE_REF_ROOT);
  try {
    const stat = fs.statSync(loose, { throwIfNoEntry: false });
    if (stat && (!stat.isDirectory() ||
        fs.readdirSync(loose, { recursive: true, withFileTypes: true }).some((entry) =>
          (entry.isFile() || entry.isSymbolicLink()) && !entry.name.endsWith(".lock")))) return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  try {
    return fs.readFileSync(path.join(repoPath, "packed-refs"), "utf8").split("\n").some((line) => {
      const ref = line.split(" ")[1];
      return ref === MERGE_REF_ROOT || ref?.startsWith(`${MERGE_REF_ROOT}/`);
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function listRefs(repoPath: string, prefix: string): Promise<string[]> {
  return (await runGit(["-C", repoPath, "for-each-ref", "--format=%(refname)", prefix])).stdout
    .split("\n").map((line) => line.trim()).filter(Boolean);
}

async function deleteMergeRefs(repoPath: string, refs: readonly string[]): Promise<void> {
  for (const ref of refs) await runGit(["-C", repoPath, "update-ref", "-d", ref]);
}

export async function cleanupOrphanPrivateMergeRefs(repoPath: string): Promise<number> {
  const refs = await listRefs(repoPath, MERGE_REF_ROOT);
  // Orphan refs may have no task flag to trigger another prune if cleanup is interrupted.
  const marker = path.join(repoPath, MERGE_CLEANUP_MARKER);
  if (refs.length > 0) fs.writeFileSync(marker, "");
  if (fs.existsSync(marker)) {
    await deleteMergeRefs(repoPath, refs);
    await pruneUnreachableObjects(repoPath);
    fs.unlinkSync(marker);
  }
  return refs.length;
}

async function mergeCommitIntoBranch(
  params: { readonly bareRepoPath: string; readonly branch: string; readonly baseBranch: string },
  identity: GitIdentity,
  candidateCommit: string,
): Promise<string> {
  const currentBase = await resolveBranchHead(params.bareRepoPath, params.baseBranch);
  if (!currentBase) {
    throw new Error(`Base branch ${params.baseBranch} missing head commit.`);
  }

  if (candidateCommit === currentBase) return currentBase;

  const ffCheck = await runGit(
    ["-C", params.bareRepoPath, "merge-base", "--is-ancestor", currentBase, candidateCommit],
    { allowFailure: true },
  );

  let mergedCommit: string;
  if (ffCheck.code === 0) {
    await runGit(["-C", params.bareRepoPath, "update-ref", `refs/heads/${params.baseBranch}`, candidateCommit, currentBase]);
    mergedCommit = candidateCommit;
  } else {
    const mergeTreeRes = await runGit(
      ["-C", params.bareRepoPath, "merge-tree", "--write-tree", currentBase, candidateCommit],
      { allowFailure: true },
    );
    if (mergeTreeRes.code !== 0) {
      throw new Error(`Merge conflict merging ${params.branch} into ${params.baseBranch}: ${mergeTreeRes.stdout || mergeTreeRes.stderr}`);
    }
    const treeOid = mergeTreeRes.stdout.trim().split(/\s+/)[0] ?? "";
    if (!isValidGitHash(treeOid)) {
      throw new Error(`Invalid merge tree oid from git merge-tree: ${mergeTreeRes.stdout}`);
    }
    const commitTreeRes = await runGitCommit(params.bareRepoPath, identity, [
      "commit-tree",
      treeOid,
      "-p",
      currentBase,
      "-p",
      candidateCommit,
      "-m",
      `Merge ${params.branch} into ${params.baseBranch}`,
    ]);
    mergedCommit = commitTreeRes.stdout.trim();
    await runGit(["-C", params.bareRepoPath, "update-ref", `refs/heads/${params.baseBranch}`, mergedCommit, currentBase]);
  }
  return mergedCommit;
}

// -- private task isolation -----------------------------------------------------------------------------------------

/** A public project's private tasks keep their branches, worktrees and objects here, never in `repo.git`. */
export function privateBareRepoPath(projectRepoPath: string): string {
  return path.join(path.dirname(projectRepoPath), "private.git");
}

/** Prunes unreachable objects while retaining unrelated refs and worktree reflogs. */
export async function pruneUnreachableObjects(
  bareRepoPath: string, options?: { expireReflogs?: readonly string[] },
): Promise<void> {
  for (const ref of options?.expireReflogs ?? []) {
    await runGit(["-C", bareRepoPath, "reflog", "expire", "--expire=now", "--expire-unreachable=now", ref]);
  }
  // GC never treats a worktree's operation state (`AUTO_MERGE`, `MERGE_HEAD`, a rebase's `onto`, ...) as a root: an
  // idle worktree sitting in an interrupted merge or rebase would lose objects only that state names. Every worktree
  // still linked here is someone else's (isolation has moved the task's away), so its state is pinned for the prune.
  // Pins left by a prune that crashed are stale: they go first, and the current state is pinned afresh below.
  for (const stale of await listRefs(bareRepoPath, PRUNE_PIN_REF_ROOT)) {
    await runGit(["-C", bareRepoPath, "update-ref", "--no-deref", "-d", stale], { allowFailure: true });
  }
  const pins: string[] = [];
  try {
    const adminRoot = path.join(bareRepoPath, "worktrees");
    const adminDirs = fs.existsSync(adminRoot)
      ? fs.readdirSync(adminRoot, { withFileTypes: true }).filter((entry) => entry.isDirectory())
        .map((entry) => path.join(adminRoot, entry.name))
      : [];
    const oids = new Set<string>();
    for (const adminDir of adminDirs) {
      for (const ref of [...WORKTREE_OPERATION_REFS, ...WORKTREE_TREE_REFS]) {
        for (const line of readWorktreeState(adminDir, ref)) {
          const oid = line.trim().split(/\s+/)[0] ?? "";
          if (isValidGitHash(oid)) oids.add(oid);
        }
      }
    }
    for (const oid of oids) {
      const exists = await runGit(["-C", bareRepoPath, "cat-file", "-e", oid], { allowFailure: true });
      if (exists.code !== 0) continue;
      const pin = `${PRUNE_PIN_REF_ROOT}/${crypto.randomUUID()}`;
      await runGit(["-C", bareRepoPath, "update-ref", "--no-deref", pin, oid]);
      pins.push(pin);
    }
    await runGit([
      "-C", bareRepoPath, "-c", "gc.reflogExpire=never", "-c", "gc.reflogExpireUnreachable=never",
      "-c", "gc.cruftPacks=false", "gc", "--prune=now", "--quiet",
    ]);
  } finally {
    for (const pin of pins) {
      await runGit(["-C", bareRepoPath, "update-ref", "--no-deref", "-d", pin], { allowFailure: true });
    }
  }
}

/** Temporary refs that keep linked worktrees' operation state alive across a prune; never outlive it. */
const PRUNE_PIN_REF_ROOT = "refs/neul/prune-pin";

/**
 * Creates `privateRepoPath` (no alternates, so it shares no object store with the project) on first use and fetches
 * the project's default branch into it one way. Nothing is ever fetched in the other direction here.
 */
export async function ensurePrivateBareRepo(params: {
  readonly projectRepoPath: string;
  readonly privateRepoPath: string;
  readonly defaultBranch: string;
  readonly objectFormat: GitObjectFormat;
}): Promise<void> {
  const { projectRepoPath, privateRepoPath, defaultBranch } = params;
  if (!fs.existsSync(path.join(privateRepoPath, "HEAD"))) {
    fs.rmSync(privateRepoPath, { recursive: true, force: true });
    await runGit([
      "init", "--bare", "--template=", `--object-format=${params.objectFormat}`, `--initial-branch=${defaultBranch}`,
      "--", privateRepoPath,
    ]);
  }
  await syncPrivateDefaultBranch(projectRepoPath, privateRepoPath, defaultBranch);
}

/** Namespace of `private.git` mirroring the project's public branches; no worktree ever checks out a ref in it. */
const PRIVATE_PUBLIC_HEADS_ROOT = "refs/neul/public-heads";

/**
 * Mirrors the project's default branch into `private.git` so private task bases are present there. The mirror is kept
 * out of `refs/heads/`: a migrated worktree may have the same branch checked out, and a forced update must never
 * rewind it.
 *
 * The private `refs/heads/<default>` still follows the mirror where that is safe, so commands in private worktrees
 * (a check running `git diff --check main`) can name the default branch: it is created when missing, and moved only
 * while no private worktree has it checked out and it either still sits at the previous mirror tip (so it follows a
 * public rewrite too) or holds nothing the new mirror does not. A branch a private worktree has checked out, or one a
 * private task advanced or diverged, is never moved.
 */
export async function syncPrivateDefaultBranch(
  projectRepoPath: string, privateRepoPath: string, defaultBranch: string,
): Promise<void> {
  if ((await resolveBranchHead(projectRepoPath, defaultBranch)) === null) return;
  const mirrorRef = `${PRIVATE_PUBLIC_HEADS_ROOT}/${defaultBranch}`;
  const resolveMirror = async (): Promise<string | null> => {
    const oid = (await runGit(["-C", privateRepoPath, "rev-parse", "--verify", "--quiet", `${mirrorRef}^{commit}`], {
      allowFailure: true,
    })).stdout.trim();
    return isValidGitHash(oid) ? oid : null;
  };
  // The tip the private branch last followed: a public rewrite (force-push) moves the mirror off it, and a private
  // branch still sitting there holds no private work, so it may follow the rewrite.
  const previousMirror = await resolveMirror();
  await runGit([
    "-C", privateRepoPath, "fetch", "--no-tags", "--no-write-fetch-head", "--", projectRepoPath,
    `+refs/heads/${defaultBranch}:${mirrorRef}`,
  ]);
  // Public tags mirror one way, so a private check that runs `git describe --tags` or compares against a release tag
  // sees what a public one would. The refspec is not forced: a tag already in `private.git` (a private tag of the same
  // name, or one the public side later moved) is kept, and that rejection is not an error. Nothing fetches tags back
  // out of `private.git` (candidate fetches use `--no-tags`).
  await runGit([
    "-C", privateRepoPath, "fetch", "--no-tags", "--no-write-fetch-head", "--", projectRepoPath,
    "refs/tags/*:refs/tags/*",
  ], { allowFailure: true });
  const mirror = await resolveMirror();
  if (mirror === null) return;
  const existing = await resolveBranchHead(privateRepoPath, defaultBranch);
  if (existing === mirror) return;
  if (existing !== null) {
    const checkedOut = (await listLinkedWorktrees(privateRepoPath)).some((entry) => entry.branch === defaultBranch);
    if (checkedOut) return;
    if (existing !== previousMirror && !(await isAncestor(privateRepoPath, existing, mirror))) return;
  }
  // Compare-and-swap: a concurrent writer that created or moved the branch meanwhile wins, and it is left alone.
  await runGit([
    "-C", privateRepoPath, "update-ref", "-m", "neul: follow the public default branch",
    `refs/heads/${defaultBranch}`, mirror, existing ?? "0".repeat(mirror.length),
  ], { allowFailure: true });
}

interface ListedWorktree {
  readonly path: string;
  readonly branch: string | null;
  readonly head: string | null;
}

const WORKTREE_OPERATION_REFS = [
  "MERGE_HEAD", "MERGE_AUTOSTASH", "CHERRY_PICK_HEAD", "REVERT_HEAD", "REBASE_HEAD", "ORIG_HEAD",
  "rebase-merge/autostash", "rebase-merge/orig-head", "rebase-merge/onto",
  "rebase-apply/autostash", "rebase-apply/orig-head", "rebase-apply/onto",
];

/**
 * Per-worktree pseudo-refs naming a tree rather than a commit: an `ort` merge conflict records its result, conflict
 * markers included, in `AUTO_MERGE`. Only this tree reaches the marked-up blobs.
 */
const WORKTREE_TREE_REFS = ["AUTO_MERGE"];

function readWorktreeState(adminDir: string, ref: string): string[] {
  const statePath = path.join(adminDir, ref);
  return fs.existsSync(statePath) ? fs.readFileSync(statePath, "utf8").trimEnd().split("\n") : [];
}

async function listLinkedWorktrees(bareRepoPath: string): Promise<ListedWorktree[]> {
  const listed = await runGit(["-C", bareRepoPath, "worktree", "list", "--porcelain", "-z"]);
  const out: ListedWorktree[] = [];
  for (const record of listed.stdout.split("\0\0")) {
    const [worktree, ...fields] = record.split("\0");
    if (!worktree?.startsWith("worktree ") || fields.includes("bare")) continue;
    const branchField = fields.find((field) => field.startsWith("branch refs/heads/"));
    const headField = fields.find((field) => field.startsWith("HEAD "));
    out.push({
      path: worktree.slice("worktree ".length),
      branch: branchField ? branchField.slice("branch refs/heads/".length) : null,
      head: headField ? headField.slice("HEAD ".length) : null,
    });
  }
  return out;
}

function readGitdirLink(worktreePath: string): string | null {
  try {
    const raw = fs.readFileSync(path.join(worktreePath, ".git"), "utf8");
    const match = /^gitdir: (.+)$/m.exec(raw);
    return match ? path.resolve(worktreePath, match[1]!.trim()) : null;
  } catch {
    return null;
  }
}

/** Which of `repos` a linked worktree's `.git` file points into, read without touching any repository. */
export function worktreeOwnerRepo(worktreePath: string, repos: readonly string[]): string | null {
  const adminDir = readGitdirLink(worktreePath);
  if (adminDir === null) return null;
  const owner = path.dirname(path.dirname(adminDir));
  return repos.find((repo) => sameDir(owner, repo)) ?? null;
}

function sameDir(a: string, b: string): boolean {
  try {
    return fs.realpathSync(a) === fs.realpathSync(b);
  } catch {
    return path.resolve(a) === path.resolve(b);
  }
}

/**
 * Copies every index blob `toRepo` lacks so the relinked index stays complete, across all stages: resolved entries
 * (stage 0) and an unresolved conflict's base, ours and theirs (stages 1-3).
 */
async function copyMissingIndexBlobs(worktreePath: string, toRepo: string): Promise<void> {
  const staged = await runGit(["-C", worktreePath, "ls-files", "--stage", "-z"]);
  const oids = new Set<string>();
  for (const entry of staged.stdout.split("\0")) {
    const tab = entry.indexOf("\t");
    if (tab < 0) continue;
    const [mode, oid] = entry.slice(0, tab).split(" ");
    if (mode !== "160000" && oid && isValidGitHash(oid) && !/^0+$/.test(oid)) oids.add(oid);
  }
  if (oids.size === 0) return;
  // One batched lookup: the index lists every tracked file, and almost all of them are already in `toRepo`.
  const checked = await new Promise<string>((resolve, reject) => {
    const child = execFile("git", ["-C", toRepo, "cat-file", "--batch-check=%(objectname)"], {
      encoding: "utf8", env: sanitizedGitEnv(), maxBuffer: GIT_MAX_BUFFER * 8, timeout: GIT_TIMEOUT_MS,
    }, (error, stdout) => (error ? reject(error) : resolve(stdout)));
    child.stdin?.end(`${[...oids].join("\n")}\n`);
  });
  const missing = checked.split("\n").filter((line) => line.endsWith(" missing")).map((line) => line.split(" ")[0]!);
  for (const oid of missing) {
    const env = sanitizedGitEnv();
    const source = spawn("git", ["-C", worktreePath, "cat-file", "blob", oid], {
      stdio: ["ignore", "pipe", "pipe"], env,
    });
    const destination = spawn("git", ["-C", toRepo, "hash-object", "-w", "--no-filters", "--stdin"], {
      stdio: ["pipe", "pipe", "pipe"], env,
    });
    const waitForGit = (child: ChildProcess, operation: string) => new Promise<void>((resolve, reject) => {
      let stderr = "";
      let spawnError: Error | undefined;
      child.stderr!.setEncoding("utf8").on("data", (chunk: string) => {
        stderr += chunk.slice(0, Math.max(0, 8192 - stderr.length));
      });
      child.once("error", (error) => { spawnError = error; });
      child.once("close", (code, signal) => {
        if (spawnError) reject(spawnError);
        else if (code === 0) resolve();
        else reject(new Error(`git ${operation} for ${oid} failed (${signal ?? code}): ${stderr.trim()}`));
      });
    });
    let written = "";
    destination.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      written += chunk.slice(0, Math.max(0, 256 - written.length));
    });
    const timeout = setTimeout(() => {
      source.kill("SIGKILL");
      destination.kill("SIGKILL");
    }, GIT_TIMEOUT_MS);
    try {
      const results = await Promise.allSettled([
        waitForGit(source, "cat-file"),
        waitForGit(destination, "hash-object"),
        pipeline(source.stdout, destination.stdin),
      ]);
      const errors = results.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
      if (errors.length) {
        throw new AggregateError(errors, `Could not copy staged blob ${oid}: ${errors.map(String).join("; ")}`);
      }
      if (written.trim() !== oid) throw new Error(`Could not copy staged blob ${oid} into the private repository.`);
    } finally {
      clearTimeout(timeout);
    }
  }
}

/**
 * Relinks a linked worktree from `fromRepo` to `toRepo` in place: its admin directory (HEAD, index, per-worktree
 * reflog) moves and the worktree's `.git` file is rewritten. Every file on disk, staged, unstaged, untracked or
 * ignored, stays exactly as it was, and a process running inside the worktree keeps its directory.
 */
async function relinkWorktree(worktreePath: string, fromRepo: string, toRepo: string): Promise<void> {
  const adminDir = readGitdirLink(worktreePath);
  if (adminDir === null) throw new Error(`Worktree ${worktreePath} has no gitdir link.`);
  const name = path.basename(adminDir);
  const targetAdmin = path.join(toRepo, "worktrees", name);
  if (fs.existsSync(adminDir) && sameDir(path.dirname(adminDir), path.join(fromRepo, "worktrees"))) {
    if (fs.existsSync(targetAdmin)) throw new Error(`Private worktree admin entry ${name} already exists.`);
    await copyMissingIndexBlobs(worktreePath, toRepo);
    fs.mkdirSync(path.join(toRepo, "worktrees"), { recursive: true });
    fs.renameSync(adminDir, targetAdmin);
  } else if (!fs.existsSync(targetAdmin)) {
    return;
  }
  // Crash recovery lands here too: the admin directory already moved but `.git` still pointed at `fromRepo`.
  fs.writeFileSync(path.join(targetAdmin, "commondir"), "../..\n");
  fs.writeFileSync(path.join(targetAdmin, "gitdir"), `${path.join(worktreePath, ".git")}\n`);
  fs.writeFileSync(path.join(worktreePath, ".git"), `gitdir: ${targetAdmin}\n`);
  const common = await runGit(["-C", worktreePath, "rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (!sameDir(common.stdout.trimEnd(), toRepo)) throw new Error(`Worktree ${worktreePath} did not relink.`);
}

interface StashEntry {
  readonly oid: string;
  readonly subject: string;
  readonly base: string;
  readonly index: number;
}

const AMBIGUOUS_STASH = "Cannot complete privacy isolation: shared refs/stash contains entries whose task ownership cannot be proved safely.";

async function listStashEntries(repo: string): Promise<StashEntry[]> {
  const tip = await runGit(["-C", repo, "rev-parse", "--verify", "--quiet", "refs/stash"], { allowFailure: true });
  if (tip.code === 1) return [];
  if (tip.code !== 0) throw new Error("Could not resolve refs/stash during privacy isolation.");
  const { stdout } = await runGit(["-C", repo, "log", "-g", "-z", "--format=%H%x00%s%x00%P", "refs/stash"]);
  const fields = stdout.split("\0");
  const entries: StashEntry[] = [];
  for (let i = 0; i + 2 < fields.length; i += 3) {
    const oid = fields[i]!;
    const subject = fields[i + 1]!;
    const base = fields[i + 2]!.split(" ")[0]!;
    entries.push({ oid, subject, base, index: entries.length });
  }
  if (fields.length !== entries.length * 3 + 1 || entries[0]?.oid !== tip.stdout.trim()) {
    throw new Error(AMBIGUOUS_STASH);
  }
  return entries;
}

async function taskStashEntries(
  repo: string, taskUuid: string, defaultBranch: string, branchSet: ReadonlySet<string>, seenOids: ReadonlySet<string>,
  hasSharedState: boolean, baseCommits: ReadonlySet<string>,
): Promise<StashEntry[]> {
  const entries = await listStashEntries(repo);
  const stashBranch = (entry: StashEntry) => /^(?:WIP on|On) ([^:]+):/.exec(entry.subject)?.[1];
  const namesTaskBranch = (branch: string | undefined) => branch !== undefined &&
    (branchSet.has(branch) || branch === `neul/task/${taskUuid}` ||
      branch === `neul/${taskUuid}` || branch.startsWith(`neul/${taskUuid}/`));
  if (entries.length === 0 || (!hasSharedState && !entries.some((entry) => namesTaskBranch(stashBranch(entry))))) return [];

  const { stdout } = await runGit(["-C", repo, "for-each-ref", "--format=%(refname)", "refs/heads"]);
  const taskRefs = new Set([...branchSet].map((branch) => `refs/heads/${branch}`));
  const otherRefs = stdout.trimEnd().split("\n").filter((ref) =>
    ref && (ref === `refs/heads/${defaultBranch}` || !taskRefs.has(ref)));
  otherRefs.push(...baseCommits);
  const taskTips = [...taskRefs, ...seenOids];
  const reachableFrom = async (oid: string, tips: readonly string[]): Promise<boolean> => {
    if (tips.length === 0) return false;
    const result = await runGit(["-C", repo, "rev-list", "--max-count=1", "--stdin", oid], {
      stdin: `${tips.map((tip) => `^${tip}`).join("\n")}\n`,
    });
    return result.stdout === "";
  };

  const owned: StashEntry[] = [];
  for (const entry of entries) {
    const branch = stashBranch(entry);
    if (namesTaskBranch(branch)) {
      owned.push(entry);
      continue;
    }
    if (isValidGitHash(entry.base) &&
      await reachableFrom(entry.base, taskTips) && !(await reachableFrom(entry.base, otherRefs))) {
      owned.push(entry);
      continue;
    }
    // Only another task's managed branch proves a stash unrelated. Scratch and default-branch stashes may hold this
    // task's uncommitted work, so they stay ambiguous rather than left behind in the shared repository.
    if (branch?.startsWith("neul/") && !namesTaskBranch(branch)) continue;
    throw new Error(AMBIGUOUS_STASH);
  }
  return owned;
}

interface ReflogRow {
  readonly oldOid: string;
  readonly newOid: string;
  /** Seconds since the epoch. */
  readonly time: number;
  readonly message: string;
}

/** A reflog file's entries, oldest first; empty when it does not exist. */
function readReflog(logPath: string): ReflogRow[] {
  let log: string;
  try {
    log = fs.readFileSync(logPath, "utf8");
  } catch {
    return [];
  }
  const rows: ReflogRow[] = [];
  for (const line of log.split("\n")) {
    const tab = line.indexOf("\t");
    const head = (tab < 0 ? line : line.slice(0, tab)).split(" ");
    const [oldOid, newOid] = head;
    if (!oldOid || !newOid || !isValidGitHash(oldOid) || !isValidGitHash(newOid)) continue;
    rows.push({ oldOid, newOid, time: Number(head.at(-2)), message: tab < 0 ? "" : line.slice(tab + 1) });
  }
  return rows;
}

const isNullOid = (oid: string) => /^0+$/.test(oid);

/** What the task's worktrees prove it did: the commits it created and the history of their HEADs. */
interface TaskEvidence {
  /** Commits a task worktree's HEAD reflog records as created by a commit-creating action. */
  readonly created: ReadonlySet<string>;
  /** HEAD reflog paths of the task's worktrees (shared or already relinked). */
  readonly headLogs: readonly string[];
  /** When the task was created (seconds); a branch created since then may be the task's own. */
  readonly taskCreatedAt: number | null;
}

/**
 * Finds local refs that retain commits attributable to this task. A ref holding no commit the task's worktrees
 * created is public history the task at most checked out: it is never moved, and its commits are never exclusive.
 * A pre-existing branch the task advanced moves into private Git, and the shared repository gets it back at the tip it
 * had before the task's commits (`restoredRefs`).
 */
async function taskExtraRefs(
  repo: string, defaultBranch: string, taskRefs: ReadonlySet<string>, seenOids: ReadonlySet<string>,
  baseCommits: ReadonlySet<string>, evidence: TaskEvidence,
): Promise<{
  extraRefs: Map<string, string>; reflogEntries: string[]; reflogOids: Set<string>; pseudoRefs: string[];
  /** Commits only the task's refs and worktree history reach (not shared branches nor its bases). */
  exclusive: Set<string>;
  /** Moved pre-existing branches and the public tip the shared repository keeps for them. */
  restoredRefs: Map<string, string>;
}> {
  const extraRefs = new Map<string, string>();
  const reflogEntries: string[] = [];
  const reflogOids = new Set<string>();
  const pseudoRefs: string[] = [];
  const exclusive = new Set<string>();
  const restoredRefs = new Map<string, string>();
  const result = { extraRefs, reflogEntries, reflogOids, pseudoRefs, exclusive, restoredRefs };
  if (taskRefs.size === 0 && seenOids.size === 0) return result;

  const { stdout } = await runGit(["-C", repo, "for-each-ref", "--format=%(refname) %(objectname) %(symref)"]);
  const refs = stdout.trimEnd().split("\n").filter(Boolean).map((line) => line.split(" "));
  const excluded = refs.flatMap(([ref]) =>
    ref && (ref === `refs/heads/${defaultBranch}` ||
      (ref.startsWith("refs/heads/neul/") && !taskRefs.has(ref))) ? [`^${ref}`] : []);
  for (const oid of baseCommits) excluded.push(`^${oid}`);
  // Grows below by refs and tips holding no commit the task created, so history checks stay correct against it.
  const revList = async (tips: Iterable<string>) => (await runGit(["-C", repo, "rev-list", "--stdin"], {
    stdin: [...tips, ...excluded].join("\n") + "\n",
  })).stdout.trimEnd().split("\n").filter(Boolean);

  // Commits the task created that public history (the default branch, its bases) does not already hold.
  const createdPrivate = new Set<string>();
  if (evidence.created.size > 0) {
    const checked = await runGit(["-C", repo, "cat-file", "--batch-check=%(objectname) %(objecttype)"], {
      stdin: `${[...evidence.created].join("\n")}\n`,
    });
    const commits = checked.stdout.split("\n").flatMap((line) => {
      const [oid, type] = line.split(" ");
      return oid && type === "commit" ? [oid] : [];
    });
    if (commits.length > 0) {
      for (const oid of await revList(commits)) if (evidence.created.has(oid)) createdPrivate.add(oid);
    }
  }
  const historyCache = new Map<string, boolean>();
  /** Whether `oid` reaches a commit the task created. */
  const holdsTaskHistory = async (oid: string): Promise<boolean> => {
    if (createdPrivate.size === 0) return false;
    let holds = historyCache.get(oid);
    if (holds === undefined) {
      const exists = await runGit(["-C", repo, "cat-file", "-e", `${oid}^{commit}`], { allowFailure: true });
      holds = exists.code === 0 &&
        (createdPrivate.has(oid) || (await revList([oid])).some((commit) => createdPrivate.has(commit)));
      historyCache.set(oid, holds);
    }
    return holds;
  };
  const sharedRef = (ref: string) =>
    (ref.startsWith("refs/heads/") && ref !== `refs/heads/${defaultBranch}` && !ref.startsWith("refs/heads/neul/")) ||
    ref.startsWith("refs/tags/") || ref.startsWith("refs/remotes/");
  const touched = new Set<string>();
  if (createdPrivate.size > 0) {
    const containing = await runGit([
      "-C", repo, "for-each-ref", "--format=%(refname)",
      ...[...createdPrivate].flatMap((oid) => ["--contains", oid]),
      "refs/heads", "refs/tags", "refs/remotes",
    ]);
    for (const ref of containing.stdout.split("\n")) if (ref) touched.add(ref);
  }
  for (const [ref] of refs) {
    if (ref && sharedRef(ref) && !touched.has(ref)) excluded.push(`^${ref}`);
  }

  /** The tip a branch the task advanced had before the task's commits, when it provably predates the task. */
  const preTaskTip = async (ref: string): Promise<string | null> => {
    let tip: string | null = null;
    const rows = readReflog(path.join(repo, "logs", ref));
    if (rows.length > 0) {
      const first = rows[0]!;
      // A branch created since the task exists (by its worktrees or not) may hold nothing public worth keeping.
      if (isNullOid(first.oldOid) && (evidence.taskCreatedAt === null || !(first.time < evidence.taskCreatedAt))) {
        return null;
      }
      for (const row of rows) {
        if (!(await holdsTaskHistory(row.newOid))) continue;
        tip = isNullOid(row.oldOid) ? null : row.oldOid;
        break;
      }
    } else {
      // Without a reflog, the tip the task's worktrees found when they first switched to the branch.
      const name = ref.slice("refs/heads/".length);
      const switches = evidence.headLogs.flatMap(readReflog)
        .filter((row) => /^checkout: moving from .+ to (.+)$/.exec(row.message)?.[1] === name)
        .sort((a, b) => a.time - b.time);
      tip = switches[0]?.newOid ?? null;
    }
    return tip !== null && !(await holdsTaskHistory(tip)) ? tip : null;
  };
  for (const ref of touched) {
    if (!ref.startsWith("refs/heads/") || !sharedRef(ref)) continue;
    const tip = await preTaskTip(ref);
    if (tip === null) continue;
    restoredRefs.set(ref, tip);
    excluded.push(`^${tip}`);
  }

  for (const oid of await revList([...taskRefs, ...seenOids])) exclusive.add(oid);
  if (exclusive.size === 0) {
    restoredRefs.clear();
    return result;
  }

  const reachesExclusive = async (oid: string) =>
    exclusive.has(oid) || (await revList([oid])).some((commit) => exclusive.has(commit));
  const ownership = new Map<string, boolean>();
  /** Pins every reflog entry that reaches task history; unless the ref itself moves, also marks it for deletion. */
  const collectReflog = async (target: string, moveRef: boolean) => {
    const log = await runGit(["-C", repo, "log", "-g", "--format=%gD %H", target], { allowFailure: true });
    for (const entry of log.stdout.trimEnd().split("\n").filter(Boolean)) {
      const [selector, entryOid] = entry.split(" ");
      if (!selector || !entryOid) continue;
      const owned = ownership.get(entryOid) ?? await reachesExclusive(entryOid);
      ownership.set(entryOid, owned);
      if (!owned) continue;
      reflogOids.add(entryOid);
      if (!moveRef) reflogEntries.push(selector);
    }
  };

  for (const [ref, oid, symref] of refs) {
    if (!ref || !oid || ref === `refs/heads/${defaultBranch}` || ref === "refs/stash" ||
      ref.startsWith("refs/heads/neul/") || ref.startsWith("refs/remotes/") || ref.startsWith("refs/neul/")) continue;
    const moveRef = await reachesExclusive(oid);
    if (moveRef) {
      if (symref) throw new Error(`Cannot isolate symbolic ref ${ref} safely.`);
      extraRefs.set(ref, oid);
    }
    if (symref && (await runGit(["-C", repo, "reflog", "exists", ref], { allowFailure: true })).code !== 0) continue;
    await collectReflog(`${ref}@{0}`, moveRef);
  }
  for (const ref of restoredRefs.keys()) if (!extraRefs.has(ref)) restoredRefs.delete(ref);
  // The default branch stays put, but its reflog keeps commits a task made on it before a reset: drop only those.
  const defaultRef = `refs/heads/${defaultBranch}`;
  if ((await runGit(["-C", repo, "reflog", "exists", defaultRef], { allowFailure: true })).code === 0) {
    await collectReflog(`${defaultRef}@{0}`, false);
  }
  // Shared pseudo-refs are not reflogs but still name task commits: migrate ORIG_HEAD, refuse in-progress operations.
  for (const pseudo of ["ORIG_HEAD", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "REBASE_HEAD"]) {
    const statePath = path.join(repo, pseudo);
    if (!fs.existsSync(statePath)) continue;
    const owned: string[] = [];
    for (const oid of fs.readFileSync(statePath, "utf8").split("\n").map((line) => line.trim())) {
      if (!isValidGitHash(oid)) continue;
      const commit = await runGit(["-C", repo, "cat-file", "-e", `${oid}^{commit}`], { allowFailure: true });
      if (commit.code === 0 && await reachesExclusive(oid)) owned.push(oid);
    }
    if (owned.length === 0) continue;
    if (pseudo !== "ORIG_HEAD") throw new Error(`Cannot isolate the task while the shared ${pseudo} names its history.`);
    for (const oid of owned) reflogOids.add(oid);
    pseudoRefs.push(pseudo);
  }
  // The shared HEAD reflog also records unrelated public history: drop only the entries that reach task commits.
  if (fs.existsSync(path.join(repo, "logs", "HEAD"))) {
    const symbolic = await runGit(["-C", repo, "symbolic-ref", "--quiet", "HEAD"], { allowFailure: true });
    const head = await runGit(["-C", repo, "rev-parse", "--verify", "--quiet", "HEAD"], { allowFailure: true });
    if (symbolic.code !== 0 && head.code === 0 && await reachesExclusive(head.stdout.trim())) {
      throw new Error("Cannot isolate a shared HEAD detached at task history.");
    }
    await collectReflog("HEAD", false);
  }
  return result;
}

/** Reflog actions that create a commit (rather than only move to one). */
const COMMIT_CREATING_REFLOG =
  /^(?:commit\b|cherry-pick\b|revert\b|am\b|(?:merge|pull)\b.*: Merge made by|(?:pull --)?rebase(?: -i)? \((?:pick|reword|edit|squash|fixup|continue)\))/;

/** Commits a reflog file records as created by a commit-creating action. */
function reflogCreatedCommits(logPath: string): Set<string> {
  const created = new Set<string>();
  let log: string;
  try {
    log = fs.readFileSync(logPath, "utf8");
  } catch {
    return created;
  }
  for (const line of log.split("\n")) {
    const tab = line.indexOf("\t");
    const newOid = line.split(" ", 2)[1];
    if (tab >= 0 && newOid && isValidGitHash(newOid) && COMMIT_CREATING_REFLOG.test(line.slice(tab + 1))) {
      created.add(newOid);
    }
  }
  return created;
}

/**
 * Throws when the shared default branch still contains a commit one of the task's worktrees created while that branch
 * was checked out there: the task's history is then part of public history, which isolation must not rewrite.
 */
async function assertDefaultBranchHoldsNoTaskCommits(
  repo: string, defaultBranch: string, worktrees: readonly ListedWorktree[],
): Promise<void> {
  const tip = await resolveBranchHead(repo, defaultBranch);
  if (tip === null) return;
  const madeOnDefault = reflogCreatedCommits(path.join(repo, "logs", "refs", "heads", defaultBranch));
  if (madeOnDefault.size === 0) return;
  for (const entry of worktrees) {
    const adminDir = readGitdirLink(entry.path);
    if (adminDir === null) continue;
    for (const oid of reflogCreatedCommits(path.join(adminDir, "logs", "HEAD"))) {
      if (!madeOnDefault.has(oid)) continue;
      const exists = await runGit(["-C", repo, "cat-file", "-e", `${oid}^{commit}`], { allowFailure: true });
      if (exists.code === 0 && await isAncestor(repo, oid, tip)) {
        throw new Error(
          `Cannot isolate the task: the shared repository's ${defaultBranch} branch retains commits the task made on it. ` +
          `The owner must remove them from ${defaultBranch} before isolation can finish.`,
        );
      }
    }
  }
}

/**
 * Checks whether a retained shared ref or reflog would keep any of the task's commits alive after pruning.
 */
async function assertNoSharedRefRetainsTaskCommits(
  repo: string, taskCommits: ReadonlySet<string>, baseCommits: ReadonlySet<string>,
  defaultTip: string | null, migratingWorktrees: readonly ListedWorktree[],
  removedEntries: ReadonlySet<string>, leavesRepo: (ref: string) => boolean,
): Promise<void> {
  if (taskCommits.size === 0) return;
  const { stdout } = await runGit(["-C", repo, "for-each-ref", "--format=%(refname) %(objecttype) %(*objecttype)"]);
  const remaining = stdout.trimEnd().split("\n").flatMap((line) => {
    const [ref, type, peeled] = line.split(" ");
    return ref && !leavesRepo(ref) && (type === "commit" || peeled === "commit") ? [ref] : [];
  });
  const bases = [...baseCommits].map((oid) => `^${oid}`);
  const retained = async (tips: readonly string[]) => (await runGit(["-C", repo, "rev-list", "--stdin"], {
    stdin: `${[...tips, ...bases].join("\n")}\n`,
  })).stdout.split("\n").find((commit) => taskCommits.has(commit));
  // One walk over every remaining ref; only on a hit, one per ref to name the culprit.
  if (remaining.length > 0 && await retained(remaining)) {
    for (const ref of remaining) {
      const oid = await retained([ref]);
      if (oid) throw new Error(`Cannot finish privacy isolation: shared ref ${ref} still retains task commit ${oid}.`);
    }
  }

  const retainedHistory = async (tips: readonly string[]) => {
    const objects = [...new Set(tips.filter((oid) => isValidGitHash(oid) && !/^0+$/.test(oid)))];
    if (objects.length === 0) return;
    const checked = await runGit(["-C", repo, "cat-file", "--batch-check=%(objectname) %(objecttype)"], {
      stdin: objects.join("\n") + "\n",
    });
    const commits = checked.stdout.split("\n").flatMap((line) => {
      const [oid, type] = line.split(" ");
      return oid && type === "commit" ? [oid] : [];
    });
    if (commits.length > 0) return retained(defaultTip === null ? commits : [...commits, `^${defaultTip}`]);
  };

  // Linked HEAD logs and operation state stay with their admin directory, even if the checkout is missing.
  const migratingAdminDirs = migratingWorktrees.map((entry) => readGitdirLink(entry.path));
  const worktreesDir = path.join(repo, "worktrees");
  if (fs.existsSync(worktreesDir)) {
    for (const entry of fs.readdirSync(worktreesDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const adminDir = path.join(worktreesDir, entry.name);
      if (migratingAdminDirs.some((dir) => dir !== null && sameDir(dir, adminDir))) continue;
      const head = await runGit([`--git-dir=${adminDir}`, "rev-parse", "--verify", "--quiet", "HEAD^{commit}"], {
        allowFailure: true,
      });
      const tips = [
        ...(head.code === 0 ? [head.stdout.trim()] : []),
        ...WORKTREE_OPERATION_REFS.flatMap((ref) => readWorktreeState(adminDir, ref).map((line) => line.trim())),
        ...readWorktreeState(adminDir, "logs/HEAD").flatMap((row) => row.split(" ", 2)),
        ...readWorktreeState(repo, `logs/worktrees/${entry.name}/HEAD`).flatMap((row) => row.split(" ", 2)),
      ];
      const oid = await retainedHistory(tips);
      if (oid) throw new Error(`Cannot finish privacy isolation: shared worktree ${entry.name} still retains task commit ${oid}.`);
    }
  }

  const logsDir = path.join(repo, "logs");
  if (!fs.existsSync(logsDir)) return;
  const editedLogs = new Set([...removedEntries].map((selector) => selector.slice(0, selector.lastIndexOf("@{"))));
  for (const entry of fs.readdirSync(logsDir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || entry.name.endsWith(".lock")) continue;
    const logPath = path.join(entry.parentPath, entry.name);
    const ref = path.relative(logsDir, logPath);
    if ((ref !== "HEAD" && !ref.startsWith("refs/")) || leavesRepo(ref)) continue;
    const rows = fs.readFileSync(logPath, "utf8").trimEnd().split("\n");
    // Git's reflog walk can miss orphaned logs and only reports new OIDs. GC also sees old OIDs.
    let tips = rows.flatMap((row) => row.split(" ", 2));
    if (editedLogs.has(ref)) {
      const log = await runGit(["-C", repo, "log", "-g", "--format=%gD %H", `${ref}@{0}`]);
      const entries = log.stdout.trimEnd().split("\n");
      tips = entries.flatMap((line) => {
        const [selector, oid] = line.split(" ");
        return oid && selector && !removedEntries.has(selector) ? [oid] : [];
      });
      // Deletion with --rewrite chains surviving entries together.
      const first = entries.at(-1)?.split(" ")[0];
      if (first && !removedEntries.has(first)) tips.push(rows[0]?.split(" ")[0] ?? "");
    }
    const oid = await retainedHistory(tips);
    if (oid) throw new Error(`Cannot finish privacy isolation: shared reflog ${ref} still retains task commit ${oid}.`);
  }
}

/**
 * Moves every branch, worktree (task, impl and check) and object of one task out of `projectRepoPath` into
 * `privateRepoPath`, then deletes the task's refs and prunes so no commit, tree or blob only the task reached remains.
 * Idempotent: with nothing left in the project repository it only repairs a half-finished earlier run, including
 * leftover `refs/neul/isolate/<taskUuid>/` pins, temporary `refs/neul/merge/` refs of a crashed private merge and a
 * prune a crash skipped.
 */
export async function isolateTaskIntoPrivateRepo(params: {
  readonly projectRepoPath: string;
  readonly privateRepoPath: string;
  readonly taskUuid: string;
  readonly projectDefaultBranch: string;
  /** Worktree paths of the task, its workers and its check worktrees (ledger records and on-disk directories). */
  readonly knownWorktreePaths: readonly string[];
  /** Recorded task and worker bases can outlive a rewrite of the project default branch. */
  readonly excludeBaseCommits?: readonly string[];
  /** An earlier isolation never confirmed completion: always prune, even with no branch or worktree left. */
  readonly pendingCleanup?: boolean;
  /** When the task was created: a shared branch that existed before it is public history the task never owns. */
  readonly taskCreatedAtMs?: number;
}): Promise<{ readonly moved: boolean }> {
  const { projectRepoPath, privateRepoPath, taskUuid } = params;
  const isolateRefPrefix = `refs/neul/isolate/${taskUuid}`;
  const listIsolateRefs = (repo: string): Promise<string[]> => listRefs(repo, isolateRefPrefix);
  const sharedIsolateRefs = await listIsolateRefs(projectRepoPath);
  const staleIsolateRefs = [
    ...sharedIsolateRefs,
    ...(await listIsolateRefs(privateRepoPath)),
  ];
  // A merge that crashed before deleting its temporary ref left a private candidate reachable from the project
  // repository. Isolation runs under the repository lock, where no merge is in flight, so every merge ref is stale:
  // this task's (`refs/neul/merge/<taskUuid>/`) as well as unscoped ones of earlier versions.
  const staleMergeRefs = await listRefs(projectRepoPath, MERGE_REF_ROOT);
  // A literal pattern also matches every ref below it (`neul/<task>` covers the impl branches `neul/<task>/<worker>`).
  const refs = await runGit([
    "-C", projectRepoPath, "for-each-ref", "--format=%(refname)",
    `refs/heads/neul/task/${taskUuid}`, `refs/heads/neul/${taskUuid}`,
  ]);
  const branches = refs.stdout.split("\n").map((line) => line.trim()).filter(Boolean)
    .map((ref) => ref.slice("refs/heads/".length));
  const branchSet = new Set(branches);
  const known = new Set(params.knownWorktreePaths.map((entry) => path.resolve(entry)));
  const linkedWorktrees = await listLinkedWorktrees(projectRepoPath);
  const worktrees = linkedWorktrees.filter((entry) =>
    (entry.branch !== null && branchSet.has(entry.branch)) || known.has(path.resolve(entry.path)) ||
    path.basename(entry.path).startsWith(`check-${taskUuid}-`));

  const worktreeBranches = new Set(worktrees.flatMap(({ branch }) =>
    branch !== null && !branchSet.has(branch) ? [branch] : []));
  // Before anything moves, so a failure leaves the task pending isolation.
  await assertDefaultBranchHoldsNoTaskCommits(projectRepoPath, params.projectDefaultBranch, worktrees);

  // Repair worktrees whose admin entry already moved before a crash.
  for (const worktreePath of known) {
    const link = readGitdirLink(worktreePath);
    if (link !== null && !fs.existsSync(link) && sameDir(path.dirname(path.dirname(link)), projectRepoPath)) {
      await relinkWorktree(worktreePath, projectRepoPath, privateRepoPath);
    }
  }
  // Detached HEADs and in-progress Git operations can reference commits outside the task branches.
  const candidates = new Set<string>();
  const addCandidate = (oid: string | undefined) => {
    if (oid && isValidGitHash(oid) && !/^0+$/.test(oid)) candidates.add(oid);
  };
  // Trees an `ort` conflict left in `AUTO_MERGE`: they move with the worktree and must stay intact in private Git.
  const treeCandidates = new Set<string>();
  for (const entry of worktrees) {
    if (entry.branch === null) addCandidate(entry.head ?? undefined);
    if (!fs.existsSync(path.join(entry.path, ".git"))) continue;
    const adminDir = readGitdirLink(entry.path);
    if (adminDir === null) continue;
    for (const ref of WORKTREE_OPERATION_REFS) {
      for (const line of readWorktreeState(adminDir, ref)) addCandidate(line.trim());
    }
    for (const ref of WORKTREE_TREE_REFS) {
      for (const line of readWorktreeState(adminDir, ref)) {
        const oid = line.trim();
        if (isValidGitHash(oid) && !isNullOid(oid)) treeCandidates.add(oid);
      }
    }
    const headLog = path.join(adminDir, "logs", "HEAD");
    if (fs.existsSync(headLog)) {
      for (const line of fs.readFileSync(headLog, "utf8").split("\n")) {
        const [oldOid, newOid] = line.split(" ", 2);
        addCandidate(oldOid);
        addCandidate(newOid);
      }
    }
  }
  const recordedBases = new Set(
    (params.excludeBaseCommits ?? []).map((oid) => oid.trim().toLowerCase()).filter(isValidGitHash),
  );
  const toCheck = new Set([...candidates, ...recordedBases, ...treeCandidates]);
  const seenOids = new Set<string>();
  const baseCommits = new Set<string>();
  const autoMergeTrees = new Set<string>();
  if (toCheck.size > 0) {
    const checked = await runGit(["-C", projectRepoPath, "cat-file", "--batch-check=%(objectname) %(objecttype)"], {
      stdin: `${[...toCheck].join("\n")}\n`,
    });
    for (const line of checked.stdout.split("\n")) {
      const [oid, type] = line.split(" ");
      if (oid && type === "tree" && treeCandidates.has(oid)) autoMergeTrees.add(oid);
      if (!oid || type !== "commit") continue;
      if (candidates.has(oid)) seenOids.add(oid);
      if (recordedBases.has(oid)) baseCommits.add(oid);
    }
  }
  // Ownership evidence comes from every worktree of the task, including one a crashed earlier run already relinked.
  const taskAdminDirs = new Map<string, string>();
  for (const worktreePath of [...worktrees.map((entry) => entry.path), ...known]) {
    const adminDir = readGitdirLink(worktreePath);
    if (adminDir !== null && fs.existsSync(adminDir)) taskAdminDirs.set(fs.realpathSync(adminDir), adminDir);
  }
  const headLogs = [...taskAdminDirs.values()].map((adminDir) => path.join(adminDir, "logs", "HEAD"));
  const createdByTask = new Set(headLogs.flatMap((log) => [...reflogCreatedCommits(log)]));
  const taskRefs = new Set(branches.map((branch) => `refs/heads/${branch}`));
  const { extraRefs, reflogEntries, reflogOids, pseudoRefs, exclusive, restoredRefs } = await taskExtraRefs(
    projectRepoPath, params.projectDefaultBranch, taskRefs, seenOids, baseCommits, {
      created: createdByTask,
      headLogs,
      taskCreatedAt: params.taskCreatedAtMs === undefined || !Number.isFinite(params.taskCreatedAtMs)
        ? null : Math.floor(params.taskCreatedAtMs / 1000),
    },
  );
  for (const entry of linkedWorktrees) {
    if (entry.branch !== null && extraRefs.has(`refs/heads/${entry.branch}`) && !worktrees.includes(entry)) {
      throw new Error(`Cannot isolate branch ${entry.branch} checked out in an unrelated worktree.`);
    }
  }
  // Before anything moves: a shared ref that keeps a task commit alive would survive the prune, so isolation stays
  // pending until the owner removes it. History delivered into the default branch is public by design and stays.
  const created = new Set([...createdByTask].filter((oid) => !baseCommits.has(oid) && !exclusive.has(oid)));
  const defaultTip = await resolveBranchHead(projectRepoPath, params.projectDefaultBranch);
  const taskCommits = new Set(exclusive);
  for (const oid of created) {
    const exists = await runGit(["-C", projectRepoPath, "cat-file", "-e", `${oid}^{commit}`], { allowFailure: true });
    if (exists.code === 0 && (defaultTip === null || !(await isAncestor(projectRepoPath, oid, defaultTip)))) {
      taskCommits.add(oid);
    }
  }
  const sharedStash = (await listRefs(projectRepoPath, "refs/stash")).includes("refs/stash");
  await assertNoSharedRefRetainsTaskCommits(
    projectRepoPath, taskCommits, baseCommits, defaultTip, worktrees, new Set(reflogEntries), (ref) =>
      taskRefs.has(ref) || extraRefs.has(ref) || (ref === "refs/stash" && sharedStash) ||
      staleMergeRefs.includes(ref) || sharedIsolateRefs.includes(ref),
  );
  const stashBranches = new Set(branchSet);
  for (const ref of extraRefs.keys()) {
    // A restored public branch's name proves nothing: its stashes may be anyone's.
    if (ref.startsWith("refs/heads/") && !restoredRefs.has(ref)) stashBranches.add(ref.slice("refs/heads/".length));
  }
  const movedGitState = branches.length > 0 || worktrees.length > 0 || extraRefs.size > 0 || reflogEntries.length > 0 ||
    pseudoRefs.length > 0;
  const hasSharedState = movedGitState ||
    staleIsolateRefs.length > 0 || params.pendingCleanup === true;
  const stashes = await taskStashEntries(
    projectRepoPath, taskUuid, params.projectDefaultBranch, stashBranches, seenOids, hasSharedState, baseCommits,
  );
  if (!hasSharedState && stashes.length === 0 && staleMergeRefs.length === 0) {
    return { moved: false };
  }
  const checkedOutSet = new Set(worktrees.flatMap(({ branch }) => branch === null ? [] : [`refs/heads/${branch}`]));
  const tempRefs: string[] = [];
  const refsToFetch = new Set([...taskRefs, ...extraRefs.keys()]);
  for (const branch of worktreeBranches) {
    if ((await resolveBranchHead(projectRepoPath, branch)) !== null) refsToFetch.add(`refs/heads/${branch}`);
  }
  // Fetching never moves a branch a private worktree has checked out (no `--update-head-ok`). One that another task's
  // private worktree has checked out stays put: a worktree being migrated with it checked out moves onto a
  // task-specific branch at the same commit instead. One that a worktree of this task, already relinked by a crashed
  // earlier run, has checked out is not fetched again; the checks below still verify it.
  const ownRelinked = new Set<string>();
  const occupied = new Set<string>();
  for (const entry of await listLinkedWorktrees(privateRepoPath)) {
    if (entry.branch === null) continue;
    const own = known.has(path.resolve(entry.path)) || path.basename(entry.path).startsWith(`check-${taskUuid}-`);
    (own ? ownRelinked : occupied).add(`refs/heads/${entry.branch}`);
  }
  const redirected = new Map<string, string>();
  const redirect = (ref: string) =>
    redirected.set(ref, `refs/heads/neul/isolated-${taskUuid}/${ref.slice("refs/heads/".length)}`);
  for (const ref of refsToFetch) {
    if (!occupied.has(ref)) continue;
    if (!checkedOutSet.has(ref)) throw new Error(`Cannot isolate ${ref}: another private worktree has it checked out.`);
    redirect(ref);
  }
  // A migrating worktree's HEAD must keep naming the exact commit its index and files hold. A non-forced fetch only
  // fast-forwards, so a private branch of the same name that another task advanced (or that diverged) would stay put
  // and silently become this worktree's HEAD: move the worktree onto a task-specific branch at its own commit instead.
  for (const ref of checkedOutSet) {
    if (redirected.has(ref) || ownRelinked.has(ref) || !refsToFetch.has(ref)) continue;
    const branch = ref.slice("refs/heads/".length);
    const existing = await resolveBranchHead(privateRepoPath, branch);
    const source = await resolveBranchHead(projectRepoPath, branch);
    if (existing === null || source === null || existing === source) continue;
    // A commit only private Git holds cannot be an ancestor of shared history.
    const inShared = await runGit(["-C", projectRepoPath, "cat-file", "-e", `${existing}^{commit}`], { allowFailure: true });
    if (inShared.code !== 0 || !(await isAncestor(projectRepoPath, existing, source))) redirect(ref);
  }
  const privateRef = (ref: string) => redirected.get(ref) ?? ref;
  const refspecs = [...refsToFetch].flatMap((ref) =>
    ownRelinked.has(privateRef(ref)) ? [] : [`${ref}:${privateRef(ref)}`]);
  const excludePublic = [...baseCommits, ...(defaultTip === null ? [] : [defaultTip])].map((tip) => `^${tip}`);
  const reachCache = new Map<string, boolean>();
  /** Whether a reflog entry's new OID keeps one of the task's commits alive. */
  const reachesTaskCommit = async (oid: string): Promise<boolean> => {
    if (reflogOids.has(oid) || taskCommits.has(oid)) return true;
    let hit = reachCache.get(oid);
    if (hit === undefined) {
      const exists = await runGit(["-C", projectRepoPath, "cat-file", "-e", `${oid}^{commit}`], { allowFailure: true });
      hit = exists.code === 0 && taskCommits.size > 0 &&
        (await runGit(["-C", projectRepoPath, "rev-list", "--stdin"], { stdin: `${[oid, ...excludePublic].join("\n")}\n` }))
          .stdout.split("\n").some((commit) => taskCommits.has(commit));
      reachCache.set(oid, hit);
    }
    return hit;
  };
  /** Takes a moved ref out of the shared repository; a pre-existing public branch keeps its pre-task tip there. */
  const releaseSharedRef = async (ref: string, oid: string) => {
    const restore = restoredRefs.get(ref);
    if (restore === undefined) {
      await runGit(["-C", projectRepoPath, "update-ref", "--no-deref", "-d", ref, oid]);
      return;
    }
    // One compare-and-swap move, then drop the reflog entries that record the task's commits on the branch (and the
    // move itself). Earlier public entries stay: they may be all that keeps an unrelated public commit alive.
    await runGit(["-C", projectRepoPath, "update-ref", "--no-deref", ref, restore, oid]);
    const logPath = path.join(projectRepoPath, "logs", ref);
    if (!fs.existsSync(logPath)) return;
    const lines = fs.readFileSync(logPath, "utf8").split("\n").filter(Boolean);
    const doomed: { index: number; newOid: string }[] = [];
    for (const [position, line] of lines.entries()) {
      const [oldOid = "", newOid = ""] = line.split(" ", 2);
      const swap = position === lines.length - 1 && oldOid === oid && newOid === restore;
      // `--rewrite` re-chains every surviving entry's old OID to the entry kept before it, so only new OIDs decide.
      if (swap || (isValidGitHash(newOid) && !isNullOid(newOid) && await reachesTaskCommit(newOid))) {
        doomed.push({ index: lines.length - 1 - position, newOid });
      }
    }
    // Oldest first: deleting an older entry never shifts the selectors of newer ones.
    for (const { index, newOid } of doomed.sort((a, b) => b.index - a.index)) {
      const selector = `${ref}@{${index}}`;
      const current = await runGit(["-C", projectRepoPath, "rev-parse", "--verify", "--quiet", selector], {
        allowFailure: true,
      });
      if (current.stdout.trim() !== newOid) throw new Error(`Shared reflog ${ref} changed during privacy isolation.`);
      await runGit(["-C", projectRepoPath, "reflog", "delete", "--rewrite", selector]);
    }
  };
  try {
    for (const oid of new Set([...seenOids, ...reflogOids, ...stashes.map((entry) => entry.oid)])) {
      const tempRef = `${isolateRefPrefix}/${crypto.randomUUID()}`;
      tempRefs.push(tempRef);
      await runGit(["-C", projectRepoPath, "update-ref", tempRef, oid]);
      refspecs.push(`${tempRef}:${tempRef}`);
    }
    // A tree is fetched like a commit: the pack holds it with every subtree and blob it names.
    const treeRefs = new Map<string, string>();
    for (const oid of autoMergeTrees) {
      const tempRef = `${isolateRefPrefix}/${crypto.randomUUID()}`;
      tempRefs.push(tempRef);
      treeRefs.set(tempRef, oid);
      await runGit(["-C", projectRepoPath, "update-ref", tempRef, oid]);
      refspecs.push(`${tempRef}:${tempRef}`);
    }
    if (refspecs.length > 0) {
      // Not forced: a branch the private repository already advanced (an earlier partial run) is never rewound.
      await runGit([
        "-C", privateRepoPath, "fetch", "--no-tags", "--no-write-fetch-head", "--",
        projectRepoPath, ...refspecs,
      ], { allowFailure: true });
    }
    for (const branch of [...branchSet, ...worktreeBranches]) {
      const source = await resolveBranchHead(projectRepoPath, branch);
      const target = await resolveBranchHead(privateRepoPath, privateRef(`refs/heads/${branch}`).slice("refs/heads/".length));
      if (target === null || (source === null
        ? branchSet.has(branch)
        : !(await isAncestor(privateRepoPath, source, target)))) {
        throw new Error(`Could not move branch ${branch} into the private repository.`);
      }
      // A worktree relinked onto this branch takes its tip as HEAD: it must be the commit checked out now.
      const ref = `refs/heads/${branch}`;
      if (source !== null && target !== source && checkedOutSet.has(ref) && !ownRelinked.has(privateRef(ref))) {
        throw new Error(`Could not move checked-out branch ${branch} into the private repository at its exact tip.`);
      }
    }
    for (const [ref, oid] of extraRefs) {
      const target = await runGit(["-C", privateRepoPath, "rev-parse", "--verify", privateRef(ref)]);
      if (target.stdout.trim() !== oid) throw new Error(`Could not move ref ${ref} into the private repository.`);
    }
    for (const tempRef of tempRefs) {
      const pinned = await runGit(["-C", privateRepoPath, "rev-parse", "--verify", "--quiet", tempRef], { allowFailure: true });
      if (pinned.code !== 0) throw new Error("Could not move a worktree's commit into the private repository.");
    }
    for (const [tempRef, oid] of treeRefs) {
      // Fails on a missing subtree or blob, so the conflict result is intact, not just present.
      const complete = await runGit(["-C", privateRepoPath, "rev-list", "--objects", tempRef], { allowFailure: true });
      const type = await runGit(["-C", privateRepoPath, "cat-file", "-t", oid], { allowFailure: true });
      if (complete.code !== 0 || type.stdout.trim() !== "tree") {
        throw new Error("Could not move a worktree's AUTO_MERGE tree into the private repository.");
      }
    }
    // A commit only a shared reflog or pseudo-ref named loses that reference below: pin it durably in private Git.
    for (const oid of new Set([...seenOids, ...reflogOids])) {
      await runGit(["-C", privateRepoPath, "update-ref", `${TASK_HISTORY_REF_ROOT}/${taskUuid}/${oid}`, oid]);
    }
    // Private GC never treats a worktree's AUTO_MERGE as a root: pin its tree as well.
    for (const oid of autoMergeTrees) {
      await runGit(["-C", privateRepoPath, "update-ref", `${TASK_HISTORY_REF_ROOT}/${taskUuid}/tree-${oid}`, oid]);
    }
    if (stashes.length > 0) {
      // A prior run may have stored some entries before failing. Count copies to retain repeated stash entries.
      const copied = new Map<string, number>();
      for (const { oid } of await listStashEntries(privateRepoPath)) {
        copied.set(oid, (copied.get(oid) ?? 0) + 1);
      }
      // Git requires a worktree argument for stash store/drop, which only update refs and reflogs.
      const oldestFirst = [...stashes].reverse();
      for (const { oid, subject } of oldestFirst) {
        const count = copied.get(oid) ?? 0;
        if (count > 0) {
          copied.set(oid, count - 1);
          continue;
        }
        await runGit([
          `--git-dir=${privateRepoPath}`, `--work-tree=${privateRepoPath}`,
          "-c", `user.name=${DEFAULT_GIT_IDENTITY.name}`,
          "-c", `user.email=${DEFAULT_GIT_IDENTITY.email}`, "stash", "store", "-m", subject, oid,
        ]);
      }
      // Drop from the bottom up so every earlier index still addresses its original entry.
      for (const { oid, index } of oldestFirst) {
        const selector = `stash@{${index}}`;
        const current = await runGit(["-C", projectRepoPath, "rev-parse", "--verify", selector]);
        if (current.stdout.trim() !== oid) throw new Error("Shared stash changed during privacy isolation.");
        await runGit([
          `--git-dir=${projectRepoPath}`, `--work-tree=${projectRepoPath}`, "stash", "drop", "--quiet", selector,
        ]);
      }
    }
    // Drop older entries first to keep the remaining selectors valid. Rewrite surviving old OIDs while leaving the
    // ref tip in place.
    for (const selector of reflogEntries.reverse()) {
      await runGit(["-C", projectRepoPath, "reflog", "delete", "--rewrite", selector]);
    }
    for (const pseudo of pseudoRefs) fs.rmSync(path.join(projectRepoPath, pseudo), { force: true });
    // Keep checked-out refs until their worktrees are relinked so retries retain ownership evidence.
    for (const [ref, oid] of extraRefs) {
      if (!checkedOutSet.has(ref)) await releaseSharedRef(ref, oid);
    }
    for (const entry of worktrees) {
      if (fs.existsSync(path.join(entry.path, ".git"))) {
        const moveTo = entry.branch === null ? undefined : redirected.get(`refs/heads/${entry.branch}`);
        // Re-point HEAD before the admin entry moves (it may dangle in the shared repository until then); the index
        // and files stay untouched, and the task-specific branch names the same commit.
        if (moveTo) await runGit(["-C", entry.path, "symbolic-ref", "HEAD", moveTo]);
        await relinkWorktree(entry.path, projectRepoPath, privateRepoPath);
      }
    }
  } finally {
    for (const tempRef of tempRefs) {
      await runGit(["-C", projectRepoPath, "update-ref", "-d", tempRef], { allowFailure: true });
      await runGit(["-C", privateRepoPath, "update-ref", "-d", tempRef], { allowFailure: true });
    }
  }
  for (const [ref, oid] of extraRefs) {
    if (checkedOutSet.has(ref)) await releaseSharedRef(ref, oid);
  }
  for (const ref of taskRefs) {
    await runGit(["-C", projectRepoPath, "update-ref", "-d", ref]);
  }
  // Pins an earlier run left behind (a crash between `update-ref` and the `finally` above) would keep objects alive.
  for (const repo of [projectRepoPath, privateRepoPath]) {
    for (const ref of await listIsolateRefs(repo)) await runGit(["-C", repo, "update-ref", "-d", ref]);
  }
  await deleteMergeRefs(projectRepoPath, staleMergeRefs);
  await runGit(["-C", projectRepoPath, "worktree", "prune", "--expire", "now"]);
  await pruneUnreachableObjects(projectRepoPath);
  // This prune also finishes any private merge cleanup that had to wait for a shared writer.
  fs.rmSync(path.join(projectRepoPath, MERGE_CLEANUP_MARKER), { force: true });
  return { moved: movedGitState || stashes.length > 0 };
}
