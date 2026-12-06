import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  type GitIdentity,
  type GitObjectFormat,
  type ProjectReadiness,
  type TaskDiff,
  type TaskDiffFile,
  DEFAULT_GIT_IDENTITY,
  isValidGitHash,
} from "../../kernel/index.ts";

const GIT_TIMEOUT_MS = 60_000;
const GIT_MAX_BUFFER = 32 * 1024 * 1024;
const MAX_PATCH_BYTES = 256 * 1024;

export interface GitRunOptions {
  readonly cwd?: string;
  readonly env?: Record<string, string>;
  readonly secretValue?: string;
  readonly allowFailure?: boolean;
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

export async function runGit(args: readonly string[], options: GitRunOptions = {}): Promise<GitRunResult> {
  let askpassPath: string | undefined;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_LFS_SKIP_SMUDGE: "1",
    GIT_TERMINAL_PROMPT: "0",
    ...options.env,
  };

  if (options.secretValue !== undefined) {
    askpassPath = path.join(os.tmpdir(), `neul-askpass-${crypto.randomUUID()}.sh`);
    const script = "#!/bin/sh\nprintf '%s\\n' \"$NEUL_GIT_ASKPASS_SECRET\"\n";
    fs.writeFileSync(askpassPath, script, { mode: 0o700 });
    env["GIT_ASKPASS"] = askpassPath;
    env["NEUL_GIT_ASKPASS_SECRET"] = options.secretValue;
  }

  const fullArgs = [
    "-c",
    "core.hooksPath=/dev/null",
    "-c",
    "diff.external=",
    "-c",
    "filter.lfs.clean=",
    "-c",
    "filter.lfs.smudge=",
    "-c",
    "filter.lfs.process=",
    ...args,
  ];

  try {
    return await new Promise<GitRunResult>((resolve, reject) => {
      execFile(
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
    });
  } finally {
    if (askpassPath) {
      fs.rmSync(askpassPath, { force: true });
    }
  }
}

export function sanitizeGitUrl(rawUrl: string): string {
  try {
    const url = new URL(rawUrl);
    if (url.username || url.password) {
      url.username = "";
      url.password = "";
    }
    return url.toString();
  } catch {
    return rawUrl;
  }
}

export async function detectObjectFormat(repoPath: string): Promise<GitObjectFormat> {
  const res = await runGit(["-C", repoPath, "rev-parse", "--show-object-format"], { allowFailure: true });
  const fmt = res.stdout.trim();
  return fmt === "sha256" ? "sha256" : "sha1";
}

export async function resolveBranchHead(repoPath: string, branch: string): Promise<string | null> {
  const res = await runGit(["-C", repoPath, "rev-parse", "--verify", `refs/heads/${branch}`], { allowFailure: true });
  const oid = res.stdout.trim();
  return isValidGitHash(oid) ? oid : null;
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
    ["-C", repoPath, "-c", `user.name=${identity.name}`, "-c", `user.email=${identity.email}`, ...args],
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
  fs.mkdirSync(path.dirname(bareRepoPath), { recursive: true });
  fs.rmSync(bareRepoPath, { recursive: true, force: true });
  await runGit(["clone", "--bare", "--no-local", sourceUri, bareRepoPath], {
    secretValue: options.secretValue,
  });
  const sanitized = sanitizeGitUrl(sourceUri);
  if (sanitized !== sourceUri) {
    await runGit(["-C", bareRepoPath, "remote", "set-url", "origin", sanitized], { allowFailure: true });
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

function copyValidatedTree(sourceDir: string, destDir: string): number {
  const realRoot = fs.realpathSync(sourceDir);
  let copiedFiles = 0;

  const walk = (currSrc: string, currDest: string): void => {
    fs.mkdirSync(currDest, { recursive: true });
    const entries = fs.readdirSync(currSrc, { withFileTypes: true });
    for (const entry of entries) {
      const srcPath = path.join(currSrc, entry.name);
      const dstPath = path.join(currDest, entry.name);
      const rel = path.relative(sourceDir, srcPath);
      if (entry.name === ".git") {
        throw new Error(`Snapshot directory contains unexpected .git metadata at "${rel}"`);
      }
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
          realTarget = fs.realpathSync(resolved);
        } catch {
          throw new Error(`Snapshot rejected: dangling or looping symlink "${rel}" escapes verification in "${sourceDir}".`);
        }
        if (!isSameOrInside(realTarget, realRoot)) {
          throw new Error(`Snapshot rejected: symlink "${rel}" points outside "${sourceDir}" (${realTarget}).`);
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

  walk(sourceDir, destDir);
  return copiedFiles;
}

export async function importDirectorySnapshot(
  sourceDir: string,
  bareRepoPath: string,
  defaultBranch = "main",
  objectFormat: GitObjectFormat = "sha256",
  identity: GitIdentity = DEFAULT_GIT_IDENTITY,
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
      fileCount = copyValidatedTree(sourceDir, workDir);
    },
  );
  return { defaultBranch, objectFormat, headCommit, fileCount };
}

export async function refreshDirectorySnapshot(
  sourceDir: string,
  bareRepoPath: string,
  branch: string,
  identity: GitIdentity = DEFAULT_GIT_IDENTITY,
): Promise<{ headCommit: string; fileCount: number }> {
  const tempWork = fs.mkdtempSync(path.join(os.tmpdir(), "neul-sync-snap-"));
  let fileCount = 0;
  try {
    await runGit(["clone", "--branch", branch, bareRepoPath, tempWork]);
    for (const entry of fs.readdirSync(tempWork)) {
      if (entry === ".git") continue;
      fs.rmSync(path.join(tempWork, entry), { recursive: true, force: true });
    }
    fileCount = copyValidatedTree(sourceDir, tempWork);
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
  await runGit(
    ["-C", bareRepoPath, "fetch", "--prune", sourceUri, "+refs/heads/*:refs/remotes/origin/*"],
    { secretValue },
  );
  const remoteRes = await runGit(
    ["-C", bareRepoPath, "rev-parse", "--verify", `refs/remotes/origin/${defaultBranch}`],
    { allowFailure: true },
  );
  const remoteOid = remoteRes.stdout.trim();
  if (isValidGitHash(remoteOid)) {
    await runGit(["-C", bareRepoPath, "update-ref", `refs/heads/${defaultBranch}`, remoteOid]);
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
}): Promise<TaskDiff> {
  const objectFormat = params.objectFormat ?? (await detectObjectFormat(params.bareRepoPath));
  const includePatch = params.includePatch !== false;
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
    const truncated = Buffer.byteLength(patchRes.stdout, "utf8") > MAX_PATCH_BYTES;
    const patch = truncated ? patchRes.stdout.slice(0, MAX_PATCH_BYTES) : patchRes.stdout;
    return {
      taskRef: params.taskRef,
      projectRef: params.projectRef,
      baseCommit: params.baseCommit,
      headCommit,
      objectFormat,
      hasUncommittedChanges: false,
      files,
      patch,
      truncated,
    };
  }

  const headRes = await runGit(["-C", params.worktreePath, "rev-parse", "--verify", "HEAD"], { allowFailure: true });
  const headCommit = isValidGitHash(headRes.stdout.trim()) ? headRes.stdout.trim() : null;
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
    const truncated = Buffer.byteLength(patchRes.stdout, "utf8") > MAX_PATCH_BYTES;
    const patch = truncated ? patchRes.stdout.slice(0, MAX_PATCH_BYTES) : patchRes.stdout;
    return {
      taskRef: params.taskRef,
      projectRef: params.projectRef,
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
  options: { force?: boolean; deleteBranch?: boolean } = {},
): Promise<{ removed: boolean; reason?: string }> {
  if (!fs.existsSync(worktreePath)) {
    if (options.deleteBranch) {
      await runGit(["-C", bareRepoPath, "branch", "-D", branch], { allowFailure: true });
    }
    await runGit(["-C", bareRepoPath, "worktree", "prune"], { allowFailure: true });
    return { removed: true };
  }

  if (!options.force) {
    const dirtyRes = await runGit(
      ["-C", worktreePath, "status", "--porcelain=v1", "--untracked-files=all", "--ignored"],
      { allowFailure: true },
    );
    if (dirtyRes.code !== 0 || dirtyRes.stdout.trim().length > 0) {
      return { removed: false, reason: "dirty_worktree" };
    }
  }

  await runGit(["-C", bareRepoPath, "worktree", "remove", "--force", worktreePath], { allowFailure: true });
  fs.rmSync(worktreePath, { recursive: true, force: true });
  await runGit(["-C", bareRepoPath, "worktree", "prune"], { allowFailure: true });
  if (options.deleteBranch) {
    await runGit(["-C", bareRepoPath, "branch", "-D", branch], { allowFailure: true });
  }
  return { removed: true };
}

export async function mergeWorktreeBranchLocally(params: {
  readonly projectRef: string;
  readonly taskRef: string;
  readonly bareRepoPath: string;
  readonly worktreePath: string;
  readonly baseCommit: string;
  readonly branch: string;
  readonly baseBranch: string;
  readonly gitIdentity?: GitIdentity;
}): Promise<{ mergedCommit: string; diff: TaskDiff }> {
  const identity = params.gitIdentity ?? DEFAULT_GIT_IDENTITY;
  const worktreeExists = fs.existsSync(params.worktreePath);
  if (worktreeExists) {
    const status = await runGit(["-C", params.worktreePath, "status", "--porcelain=v1", "--untracked-files=all"]);
    if (status.stdout.trim().length > 0) {
      await runGit(["-C", params.worktreePath, "add", "-A"]);
      await runGitCommit(params.worktreePath, identity, ["commit", "-m", `${params.taskRef}: candidate changes`]);
    }
  }

  const diff = await computeTaskWorktreeDiff({
    projectRef: params.projectRef,
    taskRef: params.taskRef,
    bareRepoPath: params.bareRepoPath,
    worktreePath: params.worktreePath,
    baseCommit: params.baseCommit,
    branch: params.branch,
    includePatch: true,
  });

  const candidateCommit = await resolveBranchHead(params.bareRepoPath, params.branch);
  if (!candidateCommit) {
    throw new Error(`Candidate branch ${params.branch} missing head commit.`);
  }
  const currentBase = await resolveBranchHead(params.bareRepoPath, params.baseBranch);
  if (!currentBase) {
    throw new Error(`Base branch ${params.baseBranch} missing head commit.`);
  }

  if (candidateCommit === currentBase) {
    return { mergedCommit: currentBase, diff };
  }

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

  return { mergedCommit, diff };
}
