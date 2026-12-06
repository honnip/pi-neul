import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Absolute paths of Neul's XDG-based state directories (or a single `--state-dir` / `NEUL_STATE_DIR` override). */
export interface StatePaths {
  readonly root: string;
  readonly configDir: string;
  readonly dataDir: string;
  readonly stateDir: string;
  readonly cacheDir: string;
  readonly managedRoots: readonly string[];
  readonly ledgerDir: string;
  readonly ledgerDbPath: string;
  readonly sessionsDir: string;
  readonly sessionsDbPath: string;
  readonly artifactsDir: string;
  readonly secretsDir: string;
  readonly projectsDir: string;
  readonly worktreesDir: string;
  readonly snapshotDir: string;
  /** User-level skill files (`<config>/skills`). */
  readonly skillsDir: string;
  /** Background job output files (`<state>/jobs`). */
  readonly jobsDir: string;
}

export interface ResolveStatePathsOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly homeDir?: string;
}

export type ProtectedArea = "snapshot" | "config" | "ledger" | "secrets";
export type GuardMode = "read" | "write";

export interface ProtectedPathResult {
  readonly protected: boolean;
  /** The protected area hit; absent when not protected or when resolution was indeterminate. */
  readonly area?: ProtectedArea;
  readonly resolvedPath: string;
  /** Set when the real location could not be determined (symlink loop, unreadable ancestor); fails closed. */
  readonly indeterminate?: boolean;
}

export interface ManagedPathResult {
  readonly managed: boolean;
  readonly resolvedPath: string;
  /** Set when the real location could not be determined (symlink loop, unreadable ancestor); fails closed. */
  readonly indeterminate?: boolean;
}

function resolveXdgBase(envValue: string | undefined, fallbackSegments: readonly string[], homeDir: string): string {
  // Per the XDG Base Directory Specification, non-absolute paths in XDG_*_HOME must be ignored.
  if (envValue !== undefined && envValue !== "" && path.isAbsolute(envValue)) {
    return path.resolve(envValue);
  }
  return path.join(homeDir, ...fallbackSegments);
}

export function defaultStateDir(options: ResolveStatePathsOptions = {}): string {
  const env = options.env ?? process.env;
  const homeDir = path.resolve(options.homeDir ?? os.homedir());
  return path.join(resolveXdgBase(env["XDG_STATE_HOME"], [".local", "state"], homeDir), "neul");
}

export function resolveStatePaths(rootDir?: string, options: ResolveStatePathsOptions = {}): StatePaths {
  const env = options.env ?? process.env;
  const homeDir = path.resolve(options.homeDir ?? os.homedir());
  const override = rootDir !== undefined && rootDir !== "" ? rootDir : env["NEUL_STATE_DIR"];
  if (override !== undefined && override !== "") {
    const root = path.resolve(override);
    const ledgerDir = path.join(root, "ledger");
    const sessionsDir = path.join(ledgerDir, "sessions");
    const configDir = path.join(root, "config");
    return {
      root,
      configDir,
      dataDir: root,
      stateDir: root,
      cacheDir: path.join(root, "cache"),
      managedRoots: Object.freeze([root]),
      ledgerDir,
      ledgerDbPath: path.join(ledgerDir, "neul.db"),
      sessionsDir,
      sessionsDbPath: path.join(sessionsDir, "pi-durable.db"),
      artifactsDir: path.join(root, "artifacts"),
      secretsDir: path.join(root, "secrets"),
      projectsDir: path.join(root, "projects"),
      worktreesDir: path.join(root, "worktrees"),
      snapshotDir: path.join(root, "snapshot"),
      skillsDir: path.join(configDir, "skills"),
      jobsDir: path.join(root, "jobs"),
    };
  }
  const configDir = path.join(resolveXdgBase(env["XDG_CONFIG_HOME"], [".config"], homeDir), "neul");
  const dataDir = path.join(resolveXdgBase(env["XDG_DATA_HOME"], [".local", "share"], homeDir), "neul");
  const stateDir = path.join(resolveXdgBase(env["XDG_STATE_HOME"], [".local", "state"], homeDir), "neul");
  const cacheDir = path.join(resolveXdgBase(env["XDG_CACHE_HOME"], [".cache"], homeDir), "neul");
  const ledgerDir = path.join(dataDir, "ledger");
  const sessionsDir = path.join(ledgerDir, "sessions");
  return {
    root: stateDir,
    configDir,
    dataDir,
    stateDir,
    cacheDir,
    managedRoots: Object.freeze([...new Set([configDir, dataDir, stateDir, cacheDir])]),
    ledgerDir,
    ledgerDbPath: path.join(ledgerDir, "neul.db"),
    sessionsDir,
    sessionsDbPath: path.join(sessionsDir, "pi-durable.db"),
    artifactsDir: path.join(dataDir, "artifacts"),
    secretsDir: path.join(dataDir, "secrets"),
    projectsDir: path.join(dataDir, "projects"),
    worktreesDir: path.join(stateDir, "worktrees"),
    snapshotDir: path.join(stateDir, "snapshot"),
    skillsDir: path.join(configDir, "skills"),
    jobsDir: path.join(stateDir, "jobs"),
  };
}

/** Creates Neul's state directories and enforces owner-only access on existing directories. */
export function ensureStateDir(rootDir?: string, options: ResolveStatePathsOptions = {}): StatePaths {
  const paths = resolveStatePaths(rootDir, options);
  for (const dir of new Set([
    paths.dataDir,
    paths.stateDir,
    paths.configDir,
    paths.cacheDir,
    paths.ledgerDir,
    paths.sessionsDir,
    paths.artifactsDir,
    paths.secretsDir,
    paths.projectsDir,
    paths.worktreesDir,
    paths.snapshotDir,
    paths.skillsDir,
    paths.jobsDir,
  ])) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
  }
  return paths;
}

/** Maximum symlink hops followed while canonicalizing a guarded path (Linux `MAXSYMLINKS`). */
const MAX_SYMLINK_HOPS = 40;

interface GuardResolution {
  readonly path: string;
  /** True when a symlink loop, hop limit or unreadable component made the real location unknowable. */
  readonly indeterminate: boolean;
}

function splitComponents(p: string): string[] {
  return p.split(/[\\/]+/).filter((part) => part !== "");
}

/**
 * Resolves `targetPath` against `cwd` component by component, following every symlink (including dangling ones,
 * whose targets do not exist yet) with `lstat`/`readlink`. Components after the first missing one are appended
 * lexically. A loop, too many hops, or an unreadable component marks the result indeterminate.
 */
function resolveForGuard(targetPath: string, cwd: string): GuardResolution {
  const absolute = path.resolve(cwd, targetPath);
  const { root } = path.parse(absolute);
  let resolved = root;
  const queue = splitComponents(absolute.slice(root.length));
  let hops = 0;
  let missing = false;
  let indeterminate = false;
  while (queue.length > 0) {
    const part = queue.shift()!;
    if (part === ".") continue;
    if (part === "..") {
      resolved = path.dirname(resolved);
      continue;
    }
    const candidate = path.join(resolved, part);
    if (missing || indeterminate) {
      resolved = candidate;
      continue;
    }
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(candidate);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") missing = true;
      else indeterminate = true;
      resolved = candidate;
      continue;
    }
    if (!stat.isSymbolicLink()) {
      resolved = candidate;
      continue;
    }
    let link: string;
    try {
      if (++hops > MAX_SYMLINK_HOPS) throw new Error("ELOOP");
      link = fs.readlinkSync(candidate);
    } catch {
      indeterminate = true;
      resolved = candidate;
      continue;
    }
    if (path.isAbsolute(link)) {
      const linkRoot = path.parse(link).root;
      resolved = linkRoot;
      queue.unshift(...splitComponents(link.slice(linkRoot.length)));
    } else {
      queue.unshift(...splitComponents(link));
    }
  }
  return { path: resolved, indeterminate };
}

/**
 * Resolves `targetPath` against `cwd`, following symlinks (dangling ones included) so a guard compares real
 * locations, not spellings. Not-yet-existing trailing segments are re-attached lexically.
 */
export function canonicalizePathForGuard(targetPath: string, cwd: string): string {
  return resolveForGuard(targetPath, cwd).path;
}

function isSameOrInside(candidate: string, root: string): boolean {
  if (candidate === root) return true;
  const rel = path.relative(root, candidate);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

const WRITE_PROTECTED: readonly ProtectedArea[] = ["snapshot", "config", "ledger", "secrets"];
const READ_PROTECTED: readonly ProtectedArea[] = ["secrets"];

function areaDir(statePaths: StatePaths, area: ProtectedArea): string {
  switch (area) {
    case "snapshot":
      return statePaths.snapshotDir;
    case "config":
      return statePaths.configDir;
    case "ledger":
      return statePaths.ledgerDir;
    case "secrets":
      return statePaths.secretsDir;
  }
}

/**
 * Whether `targetPath` (relative to `cwd`) is a protected state location for `mode`: writes may not touch
 * `snapshot/`, `config/`, `ledger/` or `secrets/`; reads may not touch `secrets/`. A path whose real
 * location cannot be determined (symlink loop, unreadable ancestor) fails closed: protected, without an `area`. An
 * accident guard, not a sandbox.
 */
export function isProtectedPath(
  targetPath: string,
  cwd: string,
  statePaths: StatePaths,
  mode: GuardMode,
): ProtectedPathResult {
  const resolution = resolveForGuard(targetPath, cwd);
  const resolvedPath = resolution.path;
  const lexicalPath = path.resolve(cwd, targetPath);
  const areas = mode === "write" ? WRITE_PROTECTED : READ_PROTECTED;
  for (const area of areas) {
    const dir = areaDir(statePaths, area);
    const roots = new Set([path.resolve(dir), canonicalizePathForGuard(dir, path.dirname(dir))]);
    for (const root of roots) {
      if (isSameOrInside(resolvedPath, root) || isSameOrInside(lexicalPath, root)) {
        return { protected: true, area, resolvedPath };
      }
    }
  }
  if (resolution.indeterminate) return { protected: true, resolvedPath, indeterminate: true };
  return { protected: false, resolvedPath };
}

/**
 * Whether `targetPath` (relative to `cwd`) falls inside any Neul-managed XDG/state root (`config`, `data`,
 * `state`, `cache`), following symlinks and failing closed on indeterminate resolution. Used for excluding
 * Neul-managed directories from `principal` writes and registered server project sources.
 */
export function isInsideManagedState(
  targetPath: string,
  cwd: string,
  statePaths: StatePaths,
): ManagedPathResult {
  const resolution = resolveForGuard(targetPath, cwd);
  const resolvedPath = resolution.path;
  const lexicalPath = path.resolve(cwd, targetPath);
  for (const managed of statePaths.managedRoots) {
    const roots = new Set([path.resolve(managed), canonicalizePathForGuard(managed, path.dirname(managed))]);
    for (const root of roots) {
      if (isSameOrInside(resolvedPath, root) || isSameOrInside(lexicalPath, root)) {
        return { managed: true, resolvedPath };
      }
    }
  }
  if (resolution.indeterminate) return { managed: true, resolvedPath, indeterminate: true };
  return { managed: false, resolvedPath };
}
