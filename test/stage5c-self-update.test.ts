import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { NeulHost, type NeulHostOptions } from "../src/host/runtime.ts";
import { emergencyRollback } from "../src/host/rollback.ts";
import { inspectCheckout } from "../src/host/self-update.ts";
import { startHostServer } from "../src/host/server.ts";
import { mintRef } from "../src/kernel/index.ts";
import { createVirtualAuthenticator, enrollViaHttp } from "./helpers/webauthn-sim.ts";

const TIMEOUT = { timeout: 60_000 };
// Signing off: the fixture must not depend on (or prompt for) the developer's signing setup.
const IDENTITY = ["-c", "user.name=Neul Test", "-c", "user.email=neul@example.test", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false"];

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...IDENTITY, ...args], { encoding: "utf8" }).trim();
}

/** A throwaway stand-in for the checkout Neul runs from; self-update never touches the real one in tests. */
async function fixture(t: TestContext, http = false) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "neul-stage5c-")));
  const checkout = path.join(root, "neul");
  fs.mkdirSync(path.join(checkout, "src"), { recursive: true });
  fs.mkdirSync(path.join(checkout, "roles"));
  fs.writeFileSync(path.join(checkout, "src", "app.ts"), "export const version = 1;\n");
  fs.writeFileSync(path.join(checkout, "roles", "lead.md"), "Lead role v1\n");
  fs.writeFileSync(path.join(checkout, "package.json"), '{ "name": "neul" }\n');
  execFileSync("git", ["init", "--quiet", "--initial-branch=main", checkout]);
  git(checkout, "add", ".");
  git(checkout, "commit", "--quiet", "-m", "Initial");
  const cwd = path.join(root, "home");
  fs.mkdirSync(cwd);
  let restarts = 0;
  const options: NeulHostOptions = {
    cwd, stateDir: path.join(root, "state"), neulRepoRoot: checkout, scriptedHandler: () => ({ text: "Done" }),
    onRestartRequested: () => { restarts += 1; },
  };
  let host = await NeulHost.open(options);
  // As the CLI does once the server listens.
  await host.recordStartedRevision();
  let server: Awaited<ReturnType<typeof startHostServer>> | undefined;
  let cookie: string | undefined;
  t.after(async () => {
    try {
      await server?.close();
    } finally {
      try {
        await host.close();
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    }
  });
  if (http) {
    server = await startHostServer(host);
    assert.ok(server.enrollmentUrl);
    ({ cookie } = await enrollViaHttp(server.url, server.enrollmentUrl, createVirtualAuthenticator("Stage 5C owner")));
  }
  // Neul's own project: accepted self-changes land on its default branch in the harness-owned clone.
  const project = await host.registerProject({ name: "Neul", sourceType: "server_path", sourceUri: checkout });
  assert.equal(project.isSelfRepo, true);

  /** Commits a change to Neul's project without the self-change flow (a sync from its remote, say). */
  function pushChange(file: string, body: string, message: string): string {
    const work = path.join(root, `work-${Math.random().toString(36).slice(2)}`);
    execFileSync("git", ["clone", "--quiet", project.repoPath, work]);
    fs.mkdirSync(path.dirname(path.join(work, file)), { recursive: true });
    fs.writeFileSync(path.join(work, file), body);
    git(work, "add", file);
    git(work, "commit", "--quiet", "-m", message);
    git(work, "push", "--quiet", "origin", "HEAD:main");
    return git(work, "rev-parse", "HEAD");
  }

  /** Commits a change to Neul's project as a delivery merges it; `approved` records the owner's self-change approval. */
  function acceptChange(file: string, body: string, message: string, approved = true): string {
    const revision = pushChange(file, body, message);
    const base = git(project.repoPath, "rev-parse", `${revision}^`);
    const taskRef = mintRef("task");
    host.ledger.createTask({
      taskRef, projectRef: project.projectRef, originKind: "board", title: message, prompt: message,
      status: "completed", privacyTier: "public", deliveryMode: "local_merge",
      deliveryResult: {
        kind: "local_merge", targetBranch: "main", baseCommit: base, candidateCommit: revision, mergedCommit: revision,
        deliveredAt: new Date().toISOString(),
      },
    });
    if (approved) {
      const id = `delivery:${revision}`;
      host.ledger.recordCommand({ id, scope: taskRef, type: "task.delivery", payload: {}, expectedVersion: null, ref: taskRef });
      host.ledger.markDispatched(taskRef, id, taskRef);
      const { decision } = host.ledger.markUncertainAndOpenDecision({
        scope: taskRef, id, ref: taskRef, decisionKind: "self_change", details: { candidateCommit: revision }, privacyTier: "public",
      });
      host.ledger.resolveDecision(decision.ref, { action: "approve" });
    }
    return revision;
  }

  async function request<T = Record<string, unknown>>(method: string, route: string, expected = 200, authenticated = true) {
    assert.ok(server);
    const response = await fetch(server.url + route, {
      method, headers: { origin: server.publicOrigin, ...(authenticated && cookie ? { cookie } : {}) },
    });
    const raw = await response.text();
    assert.equal(response.status, expected, `${method} ${route}: ${raw}`);
    return JSON.parse(raw) as T;
  }

  return {
    root, checkout, project, acceptChange, pushChange, request, stateDir: options.stateDir!,
    get host() {
      return host;
    },
    restarts: () => restarts,
    /** What the CLI does on a restart: close and open again on the same state. */
    async restart() {
      await host.close();
      host = await NeulHost.open(options);
      await host.recordStartedRevision();
    },
  };
}

test("a code change waits until applied, then fast-forwards the checkout and restarts", TIMEOUT, async (t) => {
  const fx = await fixture(t);
  const before = git(fx.checkout, "rev-parse", "HEAD");
  assert.equal(fx.host.ledger.listSystemRevisions()[0]?.event, "started");

  const target = fx.acceptChange("src/app.ts", "export const version = 2;\n", "Bump version");
  const status = await fx.host.getSelfUpdateStatus();
  assert.equal(status.checkout?.revision, before, "nothing changes until the owner applies it");
  assert.partialDeepStrictEqual(status.pending, {
    targetRevision: target, changedFiles: ["src/app.ts"], restartRequired: true, blocked: null,
  });
  assert.deepEqual(status.pending?.commits.map((commit) => commit.subject), ["Bump version"]);

  const applied = await fx.host.applySelfUpdate();
  assert.deepEqual(applied, { revision: target, restarting: true, restartRequired: true });
  assert.equal(git(fx.checkout, "rev-parse", "HEAD"), target);
  assert.equal(fs.readFileSync(path.join(fx.checkout, "src", "app.ts"), "utf8"), "export const version = 2;\n");
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(fx.restarts(), 1);
  assert.partialDeepStrictEqual(fx.host.ledger.listSystemRevisions()[0], { event: "applied", revision: target, fromRevision: before });
  assert.equal((await fx.host.getSelfUpdateStatus()).pending, null);
});

test("role and skill changes apply without a restart", TIMEOUT, async (t) => {
  const fx = await fixture(t);
  fx.acceptChange("roles/lead.md", "Lead role v2\n", "Sharpen the lead role");
  assert.equal((await fx.host.getSelfUpdateStatus()).pending?.restartRequired, false);
  assert.partialDeepStrictEqual(await fx.host.applySelfUpdate(), { restarting: false, restartRequired: false });
  assert.equal(fs.readFileSync(path.join(fx.checkout, "roles", "lead.md"), "utf8"), "Lead role v2\n");
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(fx.restarts(), 0);
});

test("an update is refused over local changes or changed dependencies", TIMEOUT, async (t) => {
  const fx = await fixture(t);
  fx.acceptChange("src/app.ts", "export const version = 2;\n", "Bump version");
  fs.writeFileSync(path.join(fx.checkout, "src", "local.ts"), "// work in progress\n");
  assert.match((await fx.host.getSelfUpdateStatus()).pending?.blocked ?? "", /uncommitted changes/);
  await assert.rejects(fx.host.applySelfUpdate(), /uncommitted changes/);
  fs.rmSync(path.join(fx.checkout, "src", "local.ts"));

  fx.acceptChange("package.json", '{ "name": "neul", "version": "2.0.0" }\n', "Bump package");
  assert.match((await fx.host.getSelfUpdateStatus()).pending?.blocked ?? "", /Dependencies changed \(package\.json\).*npm ci/);
  await assert.rejects(fx.host.applySelfUpdate(), /npm ci/);
  assert.equal(fx.restarts(), 0);
});

test("rollback returns to the last revision Neul started on and keeps task worktrees", TIMEOUT, async (t) => {
  const fx = await fixture(t);
  const good = git(fx.checkout, "rev-parse", "HEAD");
  const worktree = path.join(fx.root, "state-worktree-marker");
  fs.mkdirSync(worktree);
  fs.writeFileSync(path.join(worktree, "draft.txt"), "uncommitted task work\n");

  const target = fx.acceptChange("src/app.ts", "export const version = 2;\n", "Bump version");
  await fx.host.applySelfUpdate();
  await fx.restart();
  assert.equal((await fx.host.getSelfUpdateStatus()).lastGoodRevision, good);

  const rolledBack = await fx.host.rollbackSelf();
  assert.deepEqual(rolledBack, { revision: good, restarting: true });
  assert.equal(git(fx.checkout, "rev-parse", "HEAD"), good);
  assert.equal(git(fx.checkout, "symbolic-ref", "--short", "HEAD"), "main", "still on its branch");
  assert.equal(fs.readFileSync(path.join(worktree, "draft.txt"), "utf8"), "uncommitted task work\n");
  assert.partialDeepStrictEqual(fx.host.ledger.listSystemRevisions()[0], { event: "rolled_back", revision: good, fromRevision: target });
  // The project still holds the change: it shows as pending again, for the owner to fix or re-apply.
  assert.equal((await fx.host.getSelfUpdateStatus()).pending?.targetRevision, target);
});

test("system routes need an owner session", TIMEOUT, async (t) => {
  const fx = await fixture(t, true);
  await fx.request("GET", "/api/system", 401, false);
  await fx.request("POST", "/api/system/apply", 401, false);
  const { system } = await fx.request<{ system: { checkout: { revision: string }; pending: null } }>("GET", "/api/system");
  assert.equal(system.checkout.revision, git(fx.checkout, "rev-parse", "HEAD"));
  assert.equal(system.pending, null);
  // Apply names the revision the owner reviewed.
  await fx.request("POST", "/api/system/apply", 400);
  assert.deepEqual(await fx.request("POST", "/api/system/restart", 202), { restarting: true });
});

test("Apply takes only the update that was shown, and renames cannot slip past the checks", TIMEOUT, async (t) => {
  const fx = await fixture(t);
  const shown = fx.acceptChange("roles/lead.md", "Lead role v2\n", "Sharpen the lead role");
  assert.equal((await fx.host.getSelfUpdateStatus()).pending?.targetRevision, shown);
  // A code change lands before the owner presses Apply: the shown role-only update is stale.
  fx.acceptChange("src/app.ts", "export const version = 2;\n", "Bump version");
  await assert.rejects(fx.host.applySelfUpdate(shown), /review it again/);
  assert.notEqual(git(fx.checkout, "rev-parse", "HEAD"), shown);

  // Moving the lockfile away is still a dependency change.
  const work = path.join(fx.root, "rename-work");
  execFileSync("git", ["clone", "--quiet", fx.project.repoPath, work]);
  git(work, "mv", "package.json", "docs-package.json");
  git(work, "commit", "--quiet", "-m", "Move package.json");
  git(work, "push", "--quiet", "origin", "HEAD:main");
  // Both sides of the rename are listed, so the dependency check sees package.json.
  const pending = (await fx.host.getSelfUpdateStatus()).pending;
  assert.ok(pending?.changedFiles.includes("package.json"));
  assert.ok(pending?.changedFiles.includes("docs-package.json"));
});

test("only commits an approved self-change delivered can be applied from Settings", TIMEOUT, async (t) => {
  const fx = await fixture(t);
  fx.pushChange("src/app.ts", "export const version = 2;\n", "Synced from the remote");
  assert.match((await fx.host.getSelfUpdateStatus()).pending?.blocked ?? "", /did not come through an accepted self-change/);
  await assert.rejects(fx.host.applySelfUpdate(), /accepted self-change/);
});

test("the emergency rollback works from the ledger alone", TIMEOUT, async (t) => {
  const fx = await fixture(t);
  const good = git(fx.checkout, "rev-parse", "HEAD");
  const target = fx.acceptChange("src/app.ts", "export const version = 2;\n", "Bump version");
  await fx.host.applySelfUpdate();
  // The new code "fails to start": no started record for it; the owner runs `--rollback`.
  assert.deepEqual(emergencyRollback(fx.stateDir, fx.checkout), { from: target, to: good });
  assert.equal(git(fx.checkout, "rev-parse", "HEAD"), good);
  assert.partialDeepStrictEqual(fx.host.ledger.listSystemRevisions()[0], { event: "rolled_back", revision: good, fromRevision: target });
});

test("an approved change on top of unapproved commits does not carry them in", TIMEOUT, async (t) => {
  const fx = await fixture(t);
  fx.pushChange("src/sync.ts", "export const synced = true;\n", "Synced from the remote");
  const approved = fx.acceptChange("roles/lead.md", "Lead role v2\n", "Approved role change");
  const pending = (await fx.host.getSelfUpdateStatus()).pending;
  assert.equal(pending?.targetRevision, approved);
  assert.match(pending?.blocked ?? "", /1 commit\(s\) did not come through an accepted self-change/);
  await assert.rejects(fx.host.applySelfUpdate(approved), /accepted self-change/);
});

test("a directory inside another repository is not taken for Neul's own checkout", TIMEOUT, async (t) => {
  const fx = await fixture(t);
  const nested = path.join(fx.checkout, "src");
  assert.equal(await inspectCheckout(nested), null);
  assert.throws(() => emergencyRollback(fx.stateDir, nested), /its own Git checkout/);
  assert.ok(await inspectCheckout(fx.checkout));
});

test("rollback goes only to the revision that was shown, and the running revision stays visible until a restart", TIMEOUT, async (t) => {
  const fx = await fixture(t);
  const good = git(fx.checkout, "rev-parse", "HEAD");
  const target = fx.acceptChange("src/app.ts", "export const version = 2;\n", "Bump version");
  await fx.host.applySelfUpdate(target);
  // Applied but not restarted yet: the server still runs the old code.
  assert.partialDeepStrictEqual(await fx.host.getSelfUpdateStatus(), { runningRevision: good, checkout: { revision: target } });
  await fx.restart();
  assert.equal((await fx.host.getSelfUpdateStatus()).runningRevision, target);
  await assert.rejects(fx.host.rollbackSelf("0".repeat(40)), /review it again/);
  assert.deepEqual(await fx.host.rollbackSelf(good), { revision: good, restarting: true });
});

test("a second rollback never reinstalls the revision just rolled back from, nor crosses a dependency change", TIMEOUT, async (t) => {
  const fx = await fixture(t);
  const a = git(fx.checkout, "rev-parse", "HEAD");
  const b = fx.acceptChange("src/app.ts", "export const version = 2;\n", "Bump version");
  await fx.host.applySelfUpdate(b);
  await fx.restart();
  assert.equal((await fx.host.rollbackSelf(a)).revision, a);
  await fx.restart();
  // A started again; B was rolled back from, so it is no rollback target.
  assert.equal((await fx.host.getSelfUpdateStatus()).lastGoodRevision, null);
  await assert.rejects(fx.host.rollbackSelf(), /no earlier revision/);

  // Across package files, Settings refuses: the owner rolls back on the server and reinstalls dependencies.
  const fx2 = await fixture(t);
  const c = fx2.acceptChange("src/app.ts", "export const version = 3;\n", "Code");
  await fx2.host.applySelfUpdate(c);
  await fx2.restart();
  const work = path.join(fx2.root, "deps-work");
  execFileSync("git", ["clone", "--quiet", fx2.checkout, work]);
  fs.writeFileSync(path.join(work, "package.json"), '{ "name": "neul", "dependencies": { "x": "1.0.0" } }\n');
  git(work, "commit", "--quiet", "-am", "Add a dependency");
  git(fx2.checkout, "pull", "--quiet", "--ff-only", work, "main");
  await fx2.restart();
  await assert.rejects(fx2.host.rollbackSelf(c), /Dependencies differ/);
});

test("a roles-only update needs no restart warning", TIMEOUT, async (t) => {
  const fx = await fixture(t);
  const roles = fx.acceptChange("roles/lead.md", "Lead role v2\n", "Sharpen the lead role");
  await fx.host.applySelfUpdate(roles);
  assert.partialDeepStrictEqual(await fx.host.getSelfUpdateStatus(), { restartNeeded: false, checkout: { revision: roles } });
  const code = fx.acceptChange("src/app.ts", "export const version = 2;\n", "Bump version");
  await fx.host.applySelfUpdate(code);
  assert.equal((await fx.host.getSelfUpdateStatus()).restartNeeded, true);
});

test("a merge without a self-change approval is not accepted, and a dirty start is no rollback target", TIMEOUT, async (t) => {
  const fx = await fixture(t);
  fx.acceptChange("src/app.ts", "export const version = 2;\n", "Auto-merged", false);
  assert.match((await fx.host.getSelfUpdateStatus()).pending?.blocked ?? "", /did not come through an accepted self-change/);

  const before = fx.host.ledger.listSystemRevisions().length;
  fs.writeFileSync(path.join(fx.checkout, "src", "local-fix.ts"), "// uncommitted\n");
  await fx.host.recordStartedRevision();
  assert.equal(fx.host.ledger.listSystemRevisions().length, before, "a start with local changes is not recorded as good");
  fs.rmSync(path.join(fx.checkout, "src", "local-fix.ts"));
});

test("rollback stays on the checkout's branch and its history, and survives a failed update check", TIMEOUT, async (t) => {
  const fx = await fixture(t);
  const a = git(fx.checkout, "rev-parse", "HEAD");
  // A start on another branch is never a rollback target for main.
  git(fx.checkout, "switch", "--quiet", "-c", "experiment");
  fs.writeFileSync(path.join(fx.checkout, "src", "experiment.ts"), "export const x = 1;\n");
  git(fx.checkout, "add", ".");
  git(fx.checkout, "commit", "--quiet", "-m", "Experiment");
  await fx.host.recordStartedRevision();
  git(fx.checkout, "switch", "--quiet", "main");

  const b = fx.acceptChange("src/app.ts", "export const version = 2;\n", "Bump version");
  await fx.host.applySelfUpdate(b);
  await fx.restart();
  assert.equal((await fx.host.getSelfUpdateStatus()).lastGoodRevision, a);

  // Neul's project becomes unreadable: the update check fails, rollback is still offered.
  fs.renameSync(fx.project.repoPath, `${fx.project.repoPath}.gone`);

  const status = await fx.host.getSelfUpdateStatus();
  assert.equal(status.lastGoodRevision, a);
  fs.renameSync(`${fx.project.repoPath}.gone`, fx.project.repoPath);
  assert.equal((await fx.host.rollbackSelf(a)).revision, a);
});

test("non-ASCII doc names, ignored local files and a second self-project registration are handled", TIMEOUT, async (t) => {
  const fx = await fixture(t);
  // A docs-only change with a Korean file name applies on the next run, not as a code change.
  const docs = fx.acceptChange("docs/설치.md", "설치 안내\n", "Add install notes");
  assert.equal((await fx.host.getSelfUpdateStatus()).pending?.restartRequired, false);
  await fx.host.applySelfUpdate(docs);

  // Rolling back onto a revision that tracks a path holding an ignored local file refuses rather than overwrite it.
  const fx2 = await fixture(t);
  fs.writeFileSync(path.join(fx2.checkout, ".gitignore"), "local.env\n");
  git(fx2.checkout, "add", ".gitignore");
  git(fx2.checkout, "commit", "--quiet", "-m", "Ignore local env");
  // Neul once started on a revision that tracked local.env; later revisions untrack and ignore it.
  const work = path.join(fx2.root, "env-work");
  execFileSync("git", ["clone", "--quiet", fx2.checkout, work]);
  fs.writeFileSync(path.join(work, "local.env"), "SHARED=1\n");
  git(work, "add", "-f", "local.env");
  git(work, "commit", "--quiet", "-m", "Track local.env");
  const tracked = git(work, "rev-parse", "HEAD");
  git(work, "rm", "--quiet", "--cached", "local.env");
  git(work, "commit", "--quiet", "-m", "Untrack local.env");
  git(fx2.checkout, "pull", "--quiet", "--ff-only", work, "main");
  git(fx2.checkout, "reset", "--quiet", "--keep", tracked);
  await fx2.host.recordStartedRevision();
  git(fx2.checkout, "pull", "--quiet", "--ff-only", work, "main");
  await fx2.restart();
  fs.writeFileSync(path.join(fx2.checkout, "local.env"), "MINE=secret\n");
  await assert.rejects(fx2.host.rollbackSelf(), /Local files are in the way \(local\.env\)/);
  assert.equal(fs.readFileSync(path.join(fx2.checkout, "local.env"), "utf8"), "MINE=secret\n");

  // Neul's repository registered twice: Settings says so instead of guessing one.
  await fx.host.registerProject({ name: "Neul again", sourceType: "server_path", sourceUri: fx.checkout });
  assert.match((await fx.host.getSelfUpdateStatus()).unavailable ?? "", /registered 2 times/);
});

test("rollback is blocked only by local files in the way, not by ignored siblings", async () => {
  const { blockedAncestors } = await import("../src/host/self-update.ts");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "neul-ancestors-"));
  try {
    fs.mkdirSync(path.join(root, "config"));
    fs.writeFileSync(path.join(root, "config", "local.env"), "x\n");
    fs.writeFileSync(path.join(root, "cache"), "a file where a directory will be restored\n");
    assert.deepEqual(blockedAncestors(root, ["config/default.json", "cache/index.json", "new/dir/file.ts"]), ["cache"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a shutdown while a task waits on the owner pauses it, and the answer after the restart resumes it", TIMEOUT, async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "neul-stage5c-park-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "home"));
  let asked = false;
  const options: NeulHostOptions = {
    cwd: path.join(root, "home"), stateDir: path.join(root, "state"), neulRepoRoot: null,
    scriptedHandler: () => {
      if (asked) return { text: "Done" };
      asked = true;
      return { toolCalls: [{ name: "ask_owner", arguments: { question: "Which one?" } }] };
    },
  };
  let host = await NeulHost.open(options);
  t.after(() => host.close());
  const app = await host.registerProject({ name: "App", sourceType: "empty" });
  const created = await host.createTask({ projectRef: app.projectRef, title: "Ask", prompt: "Ask first", autoStart: false });
  assert.equal(created.kind, "created");
  const { taskRef } = created.task;
  void host.startTask(taskRef).catch(() => undefined);
  const deadline = Date.now() + 10_000;
  while (host.getTask(taskRef)?.status !== "waiting_owner" && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));

  // Closing does not wait for an answer that cannot come while the server is down (Apply & Restart would hang).
  const closing = Date.now();
  await host.close();
  assert.ok(Date.now() - closing < 5_000);
  host = await NeulHost.open(options);
  assert.equal(host.getTask(taskRef)?.status, "paused");
  const question = host.ledger.listDecisions({ status: "open" }).find((decision) => decision.kind === "question");
  assert.ok(question);
  await host.resolveDecision(question.ref, { action: "answer", answer: "This one" });
  const done = Date.now() + 15_000;
  while (host.getTask(taskRef)?.status !== "completed" && Date.now() < done) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(host.getTask(taskRef)?.status, "completed");
});

test("a turn that asks the owner after shutdown began does not hold the shutdown", TIMEOUT, async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "neul-stage5c-late-park-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "home"));
  let calls = 0;
  const host = await NeulHost.open({
    cwd: path.join(root, "home"), stateDir: path.join(root, "state"), neulRepoRoot: null,
    scriptedHandler: async () => {
      calls += 1;
      if (calls > 1) return { text: "Done" };
      // Still thinking when the shutdown starts; asks the owner afterwards.
      await new Promise((resolve) => setTimeout(resolve, 400));
      return { toolCalls: [{ name: "ask_owner", arguments: { question: "Which one?" } }] };
    },
  });
  const app = await host.registerProject({ name: "App", sourceType: "empty" });
  const created = await host.createTask({ projectRef: app.projectRef, title: "Late ask", prompt: "Ask", autoStart: false });
  assert.equal(created.kind, "created");
  void host.startTask(created.task.taskRef).catch(() => undefined);
  const deadline = Date.now() + 10_000;
  while (calls === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  const closing = Date.now();
  const result = await Promise.race([host.close().then(() => "closed"), new Promise((resolve) => setTimeout(() => resolve("hung"), 8_000))]);
  assert.equal(result, "closed");
  assert.ok(Date.now() - closing < 8_000);
});

test("Apply refuses when the checkout moved since the update was shown", TIMEOUT, async (t) => {
  const fx = await fixture(t);
  const shownFrom = git(fx.checkout, "rev-parse", "HEAD");
  const target = fx.acceptChange("roles/lead.md", "Lead role v2\n", "Sharpen the lead role");
  await assert.rejects(fx.host.applySelfUpdate(target, { fromRevision: "0".repeat(40), branch: "main" }), /checkout changed since/);
  await assert.rejects(fx.host.applySelfUpdate(target, { fromRevision: shownFrom, branch: "other" }), /checkout changed since/);
  assert.equal((await fx.host.applySelfUpdate(target, { fromRevision: shownFrom, branch: "main" })).revision, target);
});
