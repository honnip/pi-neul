/**
 * Emergency rollback for an update whose code does not start. It depends only on Node built-ins and the state-directory
 * resolver, so a broken host, server or plugin module cannot stop it from running.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { resolveStatePaths } from "../kernel/state-dir.ts";

/** The environment without Git's repository overrides, which `-C` does not undo. */
const GIT_ENV = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
  !["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES"].includes(name)));

function gitRaw(root: string, args: readonly string[]): string {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: GIT_ENV });
}

/** One value (a revision, a path): trimmed. NUL-separated lists use `gitRaw`, since a name can start with a space. */
function git(root: string, args: readonly string[]): string {
  return gitRaw(root, args).trim();
}

/** Parent paths holding a file or symlink rather than a directory, as the server's rollback checks them. */
function blockedAncestors(root: string, paths: readonly string[]): string[] {
  const blocked = new Set<string>();
  for (const file of paths) {
    const parts = file.split("/");
    for (let i = 1; i < parts.length; i++) {
      const ancestor = parts.slice(0, i).join("/");
      try {
        if (!fs.lstatSync(`${root}/${ancestor}`).isDirectory()) blocked.add(ancestor);
      } catch {
        // Nothing there.
      }
    }
  }
  return [...blocked];
}

/** Returns the checkout to the last revision Neul started on (other than the current one). */
export function emergencyRollback(stateDir: string | undefined, checkoutRoot: string): { readonly from: string; readonly to: string } {
  // Only a checkout of its own: never a repository that merely contains this directory.
  if (fs.realpathSync(git(checkoutRoot, ["rev-parse", "--show-toplevel"])) !== fs.realpathSync(checkoutRoot)) {
    throw new Error("Neul is not running from its own Git checkout.");
  }
  const from = git(checkoutRoot, ["rev-parse", "--verify", "HEAD"]);
  if (git(checkoutRoot, ["status", "--porcelain", "--untracked-files=normal"]) !== "") {
    throw new Error("The checkout has uncommitted changes; commit or remove them first.");
  }
  try {
    git(checkoutRoot, ["symbolic-ref", "--quiet", "HEAD"]);
  } catch {
    throw new Error("The checkout is not on a branch.");
  }
  const db = new DatabaseSync(resolveStatePaths(stateDir).ledgerDbPath);
  try {
    // As the server's rollback: on this branch, an ancestor of the checkout, never one already rolled back away from.
    const branch = git(checkoutRoot, ["symbolic-ref", "--quiet", "HEAD"]).replace(/^refs\/heads\//, "");
    const rows = db.prepare(`SELECT s.revision FROM system_revisions s WHERE s.event = 'started' AND s.revision != ? AND s.branch IS ?
         AND NOT EXISTS (SELECT 1 FROM system_revisions r WHERE r.event = 'rolled_back' AND r.from_revision = s.revision AND r.branch IS s.branch AND r.id > s.id)
       ORDER BY s.id DESC`).all(from, branch) as { revision: string }[];
    const to = rows.map((row) => row.revision).find((revision) => {
      try {
        git(checkoutRoot, ["merge-base", "--is-ancestor", revision, from]);
        return true;
      } catch {
        return false;
      }
    });
    if (!to) throw new Error("There is no earlier revision Neul started on to roll back to.");
    // `--keep` refuses rather than overwrite local changes; task worktrees live outside the checkout.
    const dependencies = git(checkoutRoot, ["diff", "--name-only", "--no-renames", from, to, "--", "package.json", "package-lock.json"]);
    // `reset --keep` would replace an ignored local file the target tracks; that stops the rollback instead.
    // Untracked or ignored local files (symlinks too) at or under a path the target adds; tracked ones the move replaces
    // do not count.
    const added = gitRaw(checkoutRoot, ["diff", "--name-only", "-z", "--no-renames", "--diff-filter=A", from, to]).split("\0").filter(Boolean);
    const ancestors = blockedAncestors(checkoutRoot, added);
    const trackedAncestors = new Set(ancestors.length === 0 ? [] :
      gitRaw(checkoutRoot, ["--literal-pathspecs", "ls-files", "-z", "--", ...ancestors]).split("\0").filter(Boolean));
    const collisions = added.length === 0 ? [] : [
      ...gitRaw(checkoutRoot, ["--literal-pathspecs", "ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--", ...added])
        .split("\0").filter(Boolean),
      ...ancestors.filter((entry) => !trackedAncestors.has(entry)),
    ];
    if (collisions.length > 0) throw new Error(`Local files are in the way (${collisions.slice(0, 5).join(", ")}); move them first.`);
    git(checkoutRoot, ["reset", "--keep", "--quiet", to]);
    if (dependencies) console.error(`NOTE: dependencies differ (${dependencies.split("\n").join(", ")}); run \`npm ci\` before starting Neul.`);
    db.prepare("INSERT INTO system_revisions (event, revision, from_revision, branch, created_at) VALUES ('rolled_back', ?, ?, ?, ?)")
      .run(to, from, branch, new Date().toISOString());
    return { from, to };
  } finally {
    db.close();
  }
}
