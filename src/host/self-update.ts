import fs from "node:fs";
import type { Ledger, ProjectRecord } from "../kernel/index.ts";
import { resolveBranchHead, runGit } from "../plugins/projects/git.ts";

/** Changes to these paths take effect on the next run (roles and skills are read fresh); anything else needs a restart. */
const NEXT_RUN_PATHS = [/^roles\//, /^skills\//, /^docs\//, /\.md$/];
/** A change to these needs `npm ci`, which Neul never runs on its own checkout. */
const DEPENDENCY_PATHS = new Set(["package.json", "package-lock.json"]);

/** The checkout Neul runs from. */
export interface ActiveCheckout {
  readonly root: string;
  readonly revision: string;
  readonly branch: string | null;
  /** Uncommitted or untracked files: an apply or rollback would put them at risk, so both refuse. */
  readonly dirty: boolean;
}

/** Accepted changes in Neul's own project that the running checkout does not have yet. */
export interface PendingUpdate {
  readonly targetRevision: string;
  readonly commits: readonly { readonly revision: string; readonly subject: string }[];
  readonly changedFiles: readonly string[];
  /** Code changed: it takes effect after a restart. Roles, skills and docs alone apply on the next run. */
  readonly restartRequired: boolean;
  /** Why it cannot be applied from Settings, if it cannot. */
  readonly blocked: string | null;
}

/**
 * Where a rollback returns to: the newest revision Neul started on, on the checkout's branch, that is an ancestor of
 * the checkout (never another branch's or a rewritten history's commit).
 */
export async function rollbackTarget(ledger: Ledger, checkout: ActiveCheckout): Promise<string | null> {
  for (const revision of ledger.lastGoodRevisions(checkout.revision, checkout.branch)) {
    if ((await git(checkout.root, ["merge-base", "--is-ancestor", revision, checkout.revision])).code === 0) return revision;
  }
  return null;
}

export interface SelfUpdateStatus {
  readonly checkout: ActiveCheckout | null;
  /** The revision this server started on (`null` before it recorded one); differs from the checkout until a restart. */
  readonly runningRevision: string | null;
  /** The checkout moved past the running code in a way that needs a restart (not just roles, skills or docs). */
  readonly restartNeeded: boolean;
  readonly selfProjectRef: string | null;
  readonly pending: PendingUpdate | null;
  /** Why checking for an update failed; rollback stays available regardless. */
  readonly planError: string | null;
  /** Where a rollback would return to: the latest revision Neul started on other than the current one. */
  readonly lastGoodRevision: string | null;
  /** Why Neul cannot update itself at all (no Git checkout, no registered project). */
  readonly unavailable: string | null;
}

export class SelfUpdateError extends Error {
  readonly status = 409;
  readonly code = "self_update_refused";
}

async function git(root: string, args: readonly string[]) {
  return runGit(["-C", root, ...args], { allowFailure: true });
}

export async function inspectCheckout(root: string | null): Promise<ActiveCheckout | null> {
  if (!root) return null;
  // Only a checkout of its own: in a subdirectory of another repository, Git would act on that repository instead.
  const top = await git(root, ["rev-parse", "--show-toplevel"]);
  if (top.code !== 0 || realPath(top.stdout.trim()) !== realPath(root)) return null;
  const head = await git(root, ["rev-parse", "--verify", "HEAD"]);
  if (head.code !== 0) return null;
  // The full ref, shortened by hand: `--short` can say `heads/main` when a tag shares the name, and the emergency
  // rollback must find the same branch name in the history.
  const branch = await git(root, ["symbolic-ref", "--quiet", "HEAD"]);
  const status = await git(root, ["status", "--porcelain", "--untracked-files=normal"]);
  return {
    root,
    revision: head.stdout.trim(),
    branch: branch.code === 0 ? branch.stdout.trim().replace(/^refs\/heads\//, "") : null,
    // A status Git could not complete counts as dirty: nothing is changed without a clean check.
    dirty: status.code !== 0 || status.stdout.trim().length > 0,
  };
}

function realPath(value: string): string {
  try {
    return fs.realpathSync(value);
  } catch {
    return value;
  }
}

/** One owner-approved delivery into Neul's project: the commits from its base to its merge result. */
export interface AcceptedDelivery {
  readonly baseCommit: string;
  readonly mergedCommit: string;
}

/**
 * Fetches the self project's default branch into the checkout (no merge) and describes what applying it would do. Every
 * commit it would install must have come through an accepted self-change delivery.
 */
export async function planUpdate(
  checkout: ActiveCheckout, project: ProjectRecord, accepted: readonly AcceptedDelivery[],
): Promise<PendingUpdate | null> {
  const target = await resolveBranchHead(project.repoPath, project.defaultBranch);
  if (!target || target === checkout.revision) return null;
  const fetched = await git(checkout.root, [
    "fetch", "--no-tags", "--no-write-fetch-head", "--", project.repoPath,
    `+refs/heads/${project.defaultBranch}:refs/neul/apply-candidate`,
  ]);
  if (fetched.code !== 0) throw new Error(`Could not read Neul's project: ${fetched.stderr.trim()}`);
  const ancestor = await git(checkout.root, ["merge-base", "--is-ancestor", checkout.revision, target]);
  if (ancestor.code !== 0) {
    // The checkout has commits the project lacks (or the project was rewound): only a fast-forward is ever applied.
    const behind = await git(checkout.root, ["merge-base", "--is-ancestor", target, checkout.revision]);
    if (behind.code === 0) return null;
    return {
      targetRevision: target, commits: [], changedFiles: [], restartRequired: true,
      blocked: "The running checkout and Neul's project have diverged; reconcile them on the server first.",
    };
  }
  const log = await git(checkout.root, ["log", "--format=%H%x09%s", `${checkout.revision}..${target}`]);
  if (log.code !== 0) throw new Error(`Could not list the update's commits: ${log.stderr.trim()}`);
  const commits = log.stdout.split("\n").filter(Boolean).map((line) => {
    const [revision, ...subject] = line.split("\t");
    return { revision: revision!, subject: subject.join("\t") };
  });
  // Without rename detection, a rename lists both its old and new path, so neither check can be sidestepped by a move.
  const changedFiles = await changedPaths(checkout.root, checkout.revision, target);
  const restartRequired = changedFiles.some((file) => !NEXT_RUN_PATHS.some((pattern) => pattern.test(file)));
  const dependencies = changedFiles.filter((file) => DEPENDENCY_PATHS.has(file));
  // Commits each approved delivery brought in; anything else in the range (a sync from the project's remote, say) was
  // never part of an approval.
  const covered = new Set<string>();
  // Only deliveries merged inside the pending range matter; one already installed is reachable from the checkout.
  const pendingRevisions = new Set(commits.map((commit) => commit.revision));
  for (const delivery of accepted) {
    if (!pendingRevisions.has(delivery.mergedCommit)) continue;
    const range = await git(checkout.root, ["rev-list", `${delivery.baseCommit}..${delivery.mergedCommit}`]);
    if (range.code === 0) for (const revision of range.stdout.split("\n").filter(Boolean)) covered.add(revision);
  }
  const unapproved = commits.filter((commit) => !covered.has(commit.revision));
  let blocked: string | null = null;
  if (unapproved.length > 0) {
    blocked = `${unapproved.length} commit(s) did not come through an accepted self-change (a sync from the project's remote, say); review and apply them on the server.`;
  } else if (dependencies.length > 0) {
    blocked = `Dependencies changed (${dependencies.join(", ")}): apply it on the server and run \`npm ci\` before restarting.`;
  } else if (checkout.dirty) {
    blocked = "The running checkout has uncommitted changes; commit or remove them first.";
  } else if (checkout.branch === null) {
    blocked = "The running checkout is not on a branch.";
  }
  return { targetRevision: target, commits, changedFiles, restartRequired, blocked };
}

/** Paths that differ between two revisions, renames listed on both sides. */
export async function changedPaths(root: string, from: string, to: string, filter?: string): Promise<string[]> {
  // NUL-separated: Git quotes non-ASCII names (`docs/설치.md`) otherwise, and quoted names would match no pattern.
  const diff = await git(root, ["diff", "--name-only", "-z", "--no-renames", ...(filter ? [`--diff-filter=${filter}`] : []), from, to]);
  if (diff.code !== 0) throw new Error(`Could not list the changed files: ${diff.stderr.trim()}`);
  return diff.stdout.split("\0").filter(Boolean);
}

/**
 * Parent paths of `paths` that hold a file or symlink rather than a directory: an ignored file at `config` blocks
 * restoring `config/default.json`, but other files inside a `config` directory do not.
 */
export function blockedAncestors(root: string, paths: readonly string[]): string[] {
  const blocked = new Set<string>();
  for (const file of paths) {
    const parts = file.split("/");
    for (let i = 1; i < parts.length; i++) {
      const ancestor = parts.slice(0, i).join("/");
      try {
        if (!fs.lstatSync(`${root}/${ancestor}`).isDirectory()) blocked.add(ancestor);
      } catch {
        // Nothing there: nothing to overwrite.
      }
    }
  }
  return [...blocked];
}

/**
 * Local files Git does not track (ignored ones included, symlinks too) at or under a path the target revision adds:
 * moving there would overwrite them. Tracked files that the move replaces (a file that became a directory) are not.
 */
async function ignoredCollisions(root: string, from: string, to: string): Promise<string[]> {
  const added = await changedPaths(root, from, to, "A");
  if (added.length === 0) return [];
  // Literal pathspecs: a file name is never read as Git pathspec syntax.
  const others = await git(root, ["--literal-pathspecs", "ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--", ...added]);
  if (others.code !== 0) throw new Error(`Could not check for local files: ${others.stderr.trim()}`);
  // A parent that is a tracked file (it became a directory in the target) is replaced by Git itself, safely.
  const ancestors = blockedAncestors(root, added);
  const tracked = ancestors.length === 0 ? "" : (await git(root, ["--literal-pathspecs", "ls-files", "-z", "--", ...ancestors])).stdout;
  const trackedAncestors = new Set(tracked.split("\0").filter(Boolean));
  return [...new Set([...others.stdout.split("\0").filter(Boolean), ...ancestors.filter((entry) => !trackedAncestors.has(entry))])];
}

/** Whether moving between two revisions changes code (anything but roles, skills and docs), which needs a restart. */
export function needsRestart(files: readonly string[]): boolean {
  return files.some((file) => !NEXT_RUN_PATHS.some((pattern) => pattern.test(file)));
}

/** Fast-forwards the checkout to a planned update. Never merges, rewinds or touches anything outside the checkout. */
export async function applyUpdate(ledger: Ledger, checkout: ActiveCheckout, update: PendingUpdate): Promise<void> {
  if (update.blocked) throw new SelfUpdateError(update.blocked);
  // An ignored local file in the way of a newly tracked path stops the update rather than being overwritten.
  const merged = await git(checkout.root, ["merge", "--ff-only", "--no-overwrite-ignore", "--quiet", update.targetRevision]);
  if (merged.code !== 0) throw new SelfUpdateError(`Could not fast-forward the checkout: ${merged.stderr.trim()}`);
  ledger.recordSystemRevision("applied", update.targetRevision, checkout.revision, checkout.branch);
}

/**
 * Returns the checkout to the last revision Neul started on (other than the current one). `git reset --keep` refuses
 * rather than overwrite local changes, and task worktrees live outside the checkout, so none of them is touched.
 */
export async function rollbackCheckout(ledger: Ledger, checkout: ActiveCheckout): Promise<string> {
  const target = await rollbackTarget(ledger, checkout);
  if (!target) throw new SelfUpdateError("There is no earlier revision Neul started on to roll back to.");
  if (checkout.dirty) throw new SelfUpdateError("The running checkout has uncommitted changes; commit or remove them first.");
  if (checkout.branch === null) throw new SelfUpdateError("The running checkout is not on a branch.");
  // Restarting on other package files with the current node_modules could keep the server down.
  if ((await changedPaths(checkout.root, checkout.revision, target)).some((file) => DEPENDENCY_PATHS.has(file))) {
    throw new SelfUpdateError("Dependencies differ from that revision: roll back on the server (src/host/rollback-cli.ts) and run `npm ci`.");
  }
  // `reset --keep` would replace an ignored local file the target tracks; that stops the rollback instead.
  const collisions = await ignoredCollisions(checkout.root, checkout.revision, target);
  if (collisions.length > 0) {
    throw new SelfUpdateError(`Local files are in the way (${collisions.slice(0, 5).join(", ")}); move them before rolling back.`);
  }
  const reset = await git(checkout.root, ["reset", "--keep", "--quiet", target]);
  if (reset.code !== 0) throw new SelfUpdateError(`Could not roll back: ${reset.stderr.trim()}`);
  ledger.recordSystemRevision("rolled_back", target, checkout.revision, checkout.branch);
  return target;
}
