import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { NeulHost, type NeulHostOptions } from "../src/host/runtime.ts";
import { AUDIT_RULE, ERRORS_RULE, FIX_TASK_COMMENT_INTERVAL_MS, SYNC_REMOTES_RULE, stripUrlCredentials } from "../src/host/rules.ts";
import { errorClass, failureCategory, taskEvidence } from "../src/host/audit.ts";
import { startHostServer } from "../src/host/server.ts";
import { classifyError, errorFingerprint } from "../src/plugins/errors/plugin.ts";
import { createVirtualAuthenticator, enrollViaHttp } from "./helpers/webauthn-sim.ts";

const TIMEOUT = { timeout: 60_000 };

async function fixture(t: TestContext, options: Partial<NeulHostOptions> = {}, http = false) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "neul-stage5a-")));
  const cwd = path.join(root, "home");
  fs.mkdirSync(cwd);
  // Starts at real time: the ledger stamps records with real time, and the rules compare against this clock.
  let clock = Date.now();
  const host = await NeulHost.open({
    cwd, stateDir: path.join(root, "state"), neulRepoRoot: null, now: () => clock,
    scriptedHandler: () => ({ text: "Done" }), ...options,
  });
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
    ({ cookie } = await enrollViaHttp(server.url, server.enrollmentUrl, createVirtualAuthenticator("Stage 5A owner")));
  }
  async function request<T = Record<string, unknown>>(method: string, route: string, body?: unknown, expected = 200, authenticated = true) {
    assert.ok(server);
    const response = await fetch(server.url + route, {
      method,
      headers: {
        origin: server.publicOrigin,
        ...(authenticated && cookie ? { cookie } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const raw = await response.text();
    assert.equal(response.status, expected, `${method} ${route}: ${raw}`);
    return JSON.parse(raw) as T;
  }
  return {
    root, host, request,
    advance(ms: number) {
      clock += ms;
    },
    now: () => clock,
  };
}

async function until<T>(check: () => T | undefined | false, label: string, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${label}`);
    await delay(20);
  }
}

/** Records a server error and waits for the errors rule to have handled it. */
async function serverError(host: NeulHost, message: string) {
  const record = host.recordError({ source: "server", message, stack: `Error: ${message}\n    at run (/repo/src/host/runtime.ts:10:5)` });
  assert.ok(record);
  await host.tickOwnerRules();
  return record;
}

const fixTasks = (host: NeulHost) => host.listTasks().filter((task) => task.originRuleRef === ERRORS_RULE);
const activity = (host: NeulHost, ruleRef: string) => host.listOwnerRules().find((rule) => rule.ruleRef === ruleRef)!.activity;

test("errors group by the first frame in Neul's sources, or by warning code, and repeats share a fingerprint", () => {
  assert.equal(classifyError({ source: "server", message: "x", stack: "Error: x\n    at f (/home/u/neul/src/kernel/ledger.ts:1:1)" }), "server: kernel/ledger");
  assert.equal(classifyError({ source: "server", message: "x", code: "NEUL_JOBS" }), "server: host/jobs");
  assert.equal(classifyError({ source: "client", message: "x", stack: "TypeError: x\n    at Board (https://neul.example/views/board.ts:42:7)" }), "client: views/board");
  assert.equal(classifyError({ source: "client", message: "x" }), "client: unknown");
  assert.equal(
    errorFingerprint("server: host/runtime", "failed to stop task task:1b4e28ba-2fa1-11d2-883f-0016d3cca427 after 3 tries"),
    errorFingerprint("server: host/runtime", "failed to stop task task:9c8f2a10-2fa1-11d2-883f-0016d3cca427 after 4 tries"),
  );
});

test("a disabled errors rule only records the fix task it would open; enabling it does not replay old errors", TIMEOUT, async (t) => {
  const fx = await fixture(t);
  const neul = await fx.host.registerProject({ name: "Neul", sourceType: "empty", isSelfRepo: true });
  await serverError(fx.host, "boom one");
  await serverError(fx.host, "boom two");
  assert.deepEqual(fixTasks(fx.host), []);
  const [wouldOpen] = activity(fx.host, ERRORS_RULE);
  assert.partialDeepStrictEqual(wouldOpen, { action: "would_open_task", count: 2, summary: 'Would open "Fix: server: host/runtime errors" on Neul\'s project.' });

  // Enabling does not act on what was seen before it.
  fx.advance(1000);
  await fx.host.updateOwnerRule(ERRORS_RULE, { enabled: true });
  await fx.host.tickOwnerRules();
  assert.deepEqual(fixTasks(fx.host), []);

  // A new error after enabling opens one fix task on Neul's project, even in a burst.
  await new Promise((resolve) => setTimeout(resolve, 5));
  const fresh = fx.host.recordError({ source: "server", message: "boom three", stack: "Error\n    at run (/repo/src/host/runtime.ts:1:1)" });
  fx.host.recordError({ source: "server", message: "boom four", stack: "Error\n    at run (/repo/src/host/runtime.ts:1:1)" });
  await fx.host.tickOwnerRules();
  const [task] = await until(() => fixTasks(fx.host).length > 0 && fixTasks(fx.host), "the fix task");
  assert.equal(fixTasks(fx.host).length, 1);
  assert.partialDeepStrictEqual(task, {
    projectRef: neul.projectRef, title: "Fix: server: host/runtime errors", status: "queued", privacyTier: "private",
  });
  assert.match(task!.prompt, new RegExp(fresh!.errorId));
  assert.doesNotMatch(task!.prompt, /boom one|boom two/, "errors from before enabling are not quoted");
  assert.match(task!.prompt, /Add a failing test/);
  assert.match(task!.prompt, /Run the full check/);
});

test("later errors of a kind being fixed become one comment an hour, and a finished task makes way for a new one", TIMEOUT, async (t) => {
  const fx = await fixture(t);
  await fx.host.registerProject({ name: "Neul", sourceType: "empty", isSelfRepo: true });
  await fx.host.updateOwnerRule(ERRORS_RULE, { enabled: true });
  await new Promise((resolve) => setTimeout(resolve, 5));
  await serverError(fx.host, "first failure");
  const [task] = fixTasks(fx.host);
  assert.ok(task);
  const comments = () => fx.host.ledger.listTaskActivity(task.taskRef).filter((entry) => entry.kind === "comment");

  await serverError(fx.host, "second failure");
  assert.equal(comments().length, 0, "nothing within the hour");
  assert.equal(fixTasks(fx.host).length, 1, "no second task for the same kind");

  fx.advance(FIX_TASK_COMMENT_INTERVAL_MS + 1000);
  await fx.host.tickOwnerRules();
  assert.equal(comments().length, 1);
  assert.match(comments()[0]!.message, /second failure/);
  await fx.host.tickOwnerRules();
  assert.equal(comments().length, 1, "no new errors, no new comment");

  // Once the task is finished, a new error opens a fresh task.
  await fx.host.cancelTask(task.taskRef);
  await serverError(fx.host, "after cancel");
  assert.equal(fixTasks(fx.host).length, 2);
});

test("without Neul's own project registered the rule records why it opened nothing", TIMEOUT, async (t) => {
  const fx = await fixture(t);
  await fx.host.updateOwnerRule(ERRORS_RULE, { enabled: true });
  await new Promise((resolve) => setTimeout(resolve, 5));
  await serverError(fx.host, "no project");
  assert.deepEqual(fixTasks(fx.host), []);
  assert.match(activity(fx.host, ERRORS_RULE)[0]!.summary, /not registered as a project/);
});

test("the host's own warnings are recorded as server errors", TIMEOUT, async (t) => {
  const fx = await fixture(t);
  process.emitWarning("failed to release something: disk on fire", { code: "NEUL_HOST" });
  process.emitWarning("unrelated library warning", { code: "SOME_LIB" });
  const [record] = await until(() => fx.host.ledger.listErrors().length > 0 && fx.host.ledger.listErrors(), "the recorded warning");
  assert.equal(record!.kind, "server: host/runtime");
  assert.match(record!.message, /disk on fire/);
  await delay(50);
  assert.equal(fx.host.ledger.listErrors().length, 1, "other warnings are ignored");
});

test("the sync rule records the run it would make, and syncs remote projects once enabled", TIMEOUT, async (t) => {
  const fx = await fixture(t);
  const remote = path.join(fx.root, "remote");
  fs.mkdirSync(remote);
  execFileSync("git", ["init", "--quiet", "--initial-branch=main", remote]);
  fs.writeFileSync(path.join(remote, "a.txt"), "a\n");
  execFileSync("git", ["-C", remote, "add", "a.txt"]);
  execFileSync("git", ["-C", remote, "-c", "user.name=T", "-c", "user.email=t@example.test", "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "A"]);
  const project = await fx.host.registerProject({ name: "Remote app", sourceType: "git_url", sourceUri: `file://${remote}` });

  await fx.host.tickOwnerRules();
  assert.partialDeepStrictEqual(activity(fx.host, SYNC_REMOTES_RULE)[0], { action: "would_run", summary: "Would sync 1 remote project(s): Remote app." });
  await fx.host.tickOwnerRules();
  assert.equal(activity(fx.host, SYNC_REMOTES_RULE)[0]!.count, 1, "not due again within the interval");

  fs.writeFileSync(path.join(remote, "a.txt"), "b\n");
  execFileSync("git", ["-C", remote, "-c", "user.name=T", "-c", "user.email=t@example.test", "-c", "commit.gpgsign=false", "commit", "--quiet", "-am", "B"]);
  const remoteHead = execFileSync("git", ["-C", remote, "rev-parse", "HEAD"]).toString().trim();
  await fx.host.updateOwnerRule(SYNC_REMOTES_RULE, { enabled: true, intervalMinutes: 30 });
  fx.advance(31 * 60_000);
  await fx.host.tickOwnerRules();
  assert.partialDeepStrictEqual(activity(fx.host, SYNC_REMOTES_RULE)[0], { action: "ran", summary: "Synced 1 remote project(s): Remote app." });
  assert.equal(fx.host.ledger.getProject(project.projectRef)?.headCommit, remoteHead);
});

test("rule and error routes need an owner session and validate input", TIMEOUT, async (t) => {
  const fx = await fixture(t, {}, true);
  await fx.request("GET", "/api/rules", undefined, 401, false);
  await fx.request("POST", "/api/errors", { message: "x" }, 401, false);
  const { rules } = await fx.request<{ rules: { ruleRef: string; enabled: boolean; title: string }[] }>("GET", "/api/rules");
  assert.deepEqual(rules.map(({ ruleRef, enabled }) => [ruleRef, enabled]), [[AUDIT_RULE, false], [ERRORS_RULE, false], [SYNC_REMOTES_RULE, false]]);
  await fx.request("PATCH", `/api/rules/${encodeURIComponent(ERRORS_RULE)}`, { enabled: "yes" }, 400);
  await fx.request("PATCH", `/api/rules/${encodeURIComponent(SYNC_REMOTES_RULE)}`, { intervalMinutes: 1 }, 400);
  await fx.request("PATCH", `/api/rules/${encodeURIComponent("rule:nope")}`, { enabled: true }, 404);
  const enabled = await fx.request<{ rule: { enabled: boolean; enabledAt: string } }>(
    "PATCH", `/api/rules/${encodeURIComponent(ERRORS_RULE)}`, { enabled: true },
  );
  assert.equal(enabled.rule.enabled, true);
  assert.ok(enabled.rule.enabledAt);

  await fx.request("POST", "/api/errors", {}, 400);
  assert.deepEqual(
    await fx.request("POST", "/api/errors", { message: "Cannot read properties of undefined", stack: "TypeError\n    at Board (https://x/views/board.ts:12:3)" }, 202),
    { recorded: true },
  );
  assert.equal(fx.host.ledger.listErrors()[0]?.kind, "client: views/board");
});

test("Git errors lose URL credentials before a rule records them", () => {
  assert.equal(
    stripUrlCredentials("fatal: unable to access 'https://bot:ghp_secret123@github.com/acme/app.git/': 403"),
    "fatal: unable to access 'https://[redacted]@github.com/acme/app.git/': 403",
  );
  assert.equal(stripUrlCredentials("fatal: repository 'https://github.com/acme/app.git' not found"),
    "fatal: repository 'https://github.com/acme/app.git' not found");
});

test("editing a rule's schedule returns it to recording only", TIMEOUT, async (t) => {
  const fx = await fixture(t);
  await fx.host.updateOwnerRule(SYNC_REMOTES_RULE, { enabled: true });
  assert.equal((await fx.host.updateOwnerRule(SYNC_REMOTES_RULE, { intervalMinutes: 60 })).enabled, false);
  assert.equal((await fx.host.updateOwnerRule(SYNC_REMOTES_RULE, { enabled: true, intervalMinutes: 90 })).enabled, true,
    "enabling in the same change keeps it on");
  assert.equal((await fx.host.updateOwnerRule(SYNC_REMOTES_RULE, { intervalMinutes: 90 })).enabled, true, "an unchanged value is no edit");
});

test("a fix-task comment skips errors from while the rule was off and lists every new group", TIMEOUT, async (t) => {
  const fx = await fixture(t);
  await fx.host.registerProject({ name: "Neul", sourceType: "empty", isSelfRepo: true });
  await fx.host.updateOwnerRule(ERRORS_RULE, { enabled: true });
  await new Promise((resolve) => setTimeout(resolve, 5));
  await serverError(fx.host, "opening failure");
  const [task] = fixTasks(fx.host);
  assert.ok(task);

  // Seen while the rule is off: never attached later.
  await fx.host.updateOwnerRule(ERRORS_RULE, { enabled: false });
  await serverError(fx.host, "while off");
  await new Promise((resolve) => setTimeout(resolve, 5));
  await fx.host.updateOwnerRule(ERRORS_RULE, { enabled: true });
  await new Promise((resolve) => setTimeout(resolve, 5));
  for (let i = 0; i < 7; i++) await serverError(fx.host, `distinct failure ${"abcdefg"[i]}`);

  fx.advance(FIX_TASK_COMMENT_INTERVAL_MS + 1000);
  await fx.host.tickOwnerRules();
  const comments = fx.host.ledger.listTaskActivity(task.taskRef).filter((entry) => entry.kind === "comment");
  assert.equal(comments.length, 1);
  assert.doesNotMatch(comments[0]!.message, /while off/);
  assert.match(comments[0]!.message, /2 more: /, "groups past the quoted five are still listed");
  assert.equal((comments[0]!.data as { errorIds: string[] }).errorIds.length, 7);
});

// -- audits (Stage 5B) ---------------------------------------------------------------------------------------------

/** Runs due rules once finished tasks have settled (an audit waits a minute after a task ends). */
async function auditTick(fx: { advance(ms: number): void; host: NeulHost }) {
  fx.advance(10 * 60_000);
  await fx.host.tickOwnerRules();
}

test("audit evidence: repeated tool failures, a failed first check, owner corrections and failures, each keyed once", () => {
  const evidence = taskEvidence({
    taskRef: "task:t1", title: "T", status: "failed", failed: true, ran: true, errorClass: "Git",
    toolFailures: [{ tool: "edit", count: 3, sample: "old text not found" }, { tool: "read", count: 2, sample: "x" }],
    firstCheckFailed: true, changesRequested: 1, ownerInstructions: 0,
  });
  assert.deepEqual(evidence.map((item) => item.eventKey), [
    "task:t1:tool_failures:edit", "task:t1:first_check_failed", "task:t1:changes_requested", "task:t1:task_failed",
  ]);
  assert.equal(evidence.at(-1)!.signal, "task_failed:Git", "failures group by category");
  assert.equal(taskEvidence({
    taskRef: "task:t2", title: "T", status: "completed", failed: false, ran: true, errorClass: null, toolFailures: [],
    firstCheckFailed: null, changesRequested: 0, ownerInstructions: 0,
  }).length, 0, "unknown and clean tasks contribute nothing");
  assert.equal(errorClass("ENOENT: /home/u/x/a.ts at line 42"), errorClass("ENOENT: /srv/y/b.ts at line 7"));
  // A failed task's error can carry raw command output: only a fixed category is kept.
  assert.equal(failureCategory("git fetch failed: fatal: could not read Username for 'https://github.com': secret-ish output"), "Git");
  assert.equal(failureCategory("[budget_cap_reached] Out of budget: the daily spend cap ($2.00) is reached."), "spend cap reached");
  assert.equal(failureCategory("something unexpected"), "other");
});

/** A lead that keeps working long enough for the owner to step in. */
const slowLead = { scriptedHandler: async () => {
  await delay(500);
  return { text: "Done" };
} };

/** A finished task the owner had to correct while its lead was running: started, steered, then finished. */
async function correctedTask(host: NeulHost, projectRef: string, title: string) {
  const created = await host.createTask({ projectRef, title, prompt: "Work", autoStart: false });
  assert.equal(created.kind, "created");
  const { taskRef } = created.task;
  void host.startTask(taskRef).catch(() => undefined);
  await until(() => host.ledger.listTaskActivity(taskRef).some((entry) => entry.kind === "started"), "the lead to start");
  await new Promise((resolve) => setTimeout(resolve, 5));
  const instructed = await host.instructTask(taskRef, { mode: "steer", message: "Also handle the edge case." });
  assert.equal(instructed.ok, true, instructed.error);
  // The lead takes the steer in its running turn, then finishes; a steer it never took would not count.
  await until(() => !["queued", "running", "waiting_owner"].includes(host.getTask(taskRef)?.status ?? ""), "the task to finish");
  await host.waitForTaskIdle(taskRef);
  return created.task;
}

test("an instruction queued before a task starts is a requirement, not a mid-task correction", TIMEOUT, async (t) => {
  const fx = await fixture(t);
  const app = await fx.host.registerProject({ name: "App", sourceType: "empty" });
  const created = await fx.host.createTask({ projectRef: app.projectRef, title: "Queued", prompt: "Work", autoStart: false });
  assert.equal(created.kind, "created");
  assert.equal((await fx.host.instructTask(created.task.taskRef, { message: "One more requirement." })).ok, true);
  await fx.host.cancelTask(created.task.taskRef);
  await auditTick(fx);
  assert.match(activity(fx.host, AUDIT_RULE)[0]!.summary, /Would audit 1 finished task\(s\); no evidence/);
});

test("repeated evidence across tasks produces one proposal, and the proposal itself is never audited", TIMEOUT, async (t) => {
  const fx = await fixture(t, slowLead);
  await fx.host.registerProject({ name: "Neul", sourceType: "empty", isSelfRepo: true });
  const app = await fx.host.registerProject({ name: "App", sourceType: "empty" });
  const proposals = () => fx.host.listTasks().filter((task) => task.originRuleRef === AUDIT_RULE);

  // Off: it only records what it would audit, and none of it is replayed once enabled.
  await correctedTask(fx.host, app.projectRef, "Before enabling");
  await auditTick(fx);
  assert.match(activity(fx.host, AUDIT_RULE)[0]!.summary, /Would audit 1 finished task\(s\); evidence: owner_instructions ×1/);
  await new Promise((resolve) => setTimeout(resolve, 5));
  await fx.host.updateOwnerRule(AUDIT_RULE, { enabled: true });
  await new Promise((resolve) => setTimeout(resolve, 5));

  // Two tasks with the same correction are not yet a finding; the third makes one proposal.
  const day = 24 * 60 * 60_000;
  for (const title of ["First", "Second"]) await correctedTask(fx.host, app.projectRef, title);
  fx.advance(day);
  await auditTick(fx);
  assert.deepEqual(proposals(), []);
  const third = await correctedTask(fx.host, app.projectRef, "Third");
  fx.advance(day);
  await auditTick(fx);
  const [proposal] = proposals();
  assert.ok(proposal);
  assert.equal(proposals().length, 1);
  assert.partialDeepStrictEqual(proposal, {
    title: "Proposal: fewer mid-task owner corrections", status: "queued", privacyTier: "private",
  });
  assert.match(proposal.prompt, /Seen in 3 of 3 audited task\(s\) \(100%\)/);
  assert.match(proposal.prompt, new RegExp(third.taskRef));
  assert.doesNotMatch(proposal.prompt, /Before enabling/);
  assert.match(proposal.prompt, /How success is measured: .*at most half the current rate/);

  // More of the same while it is open: a comment on the proposal, not another one. The proposal itself is never audited.
  await correctedTask(fx.host, app.projectRef, "Fourth");
  await fx.host.cancelTask(proposal.taskRef).catch(() => undefined);
  fx.advance(day);
  await auditTick(fx);
  assert.equal(proposals().length, 1);
  assert.equal(fx.host.ledger.listAuditEvidence().filter((item) => item.taskRef === proposal.taskRef).length, 0);
});

test("an open proposal collects new evidence as a comment", TIMEOUT, async (t) => {
  const fx = await fixture(t, slowLead);
  await fx.host.registerProject({ name: "Neul", sourceType: "empty", isSelfRepo: true });
  const app = await fx.host.registerProject({ name: "App", sourceType: "empty" });
  await fx.host.updateOwnerRule(AUDIT_RULE, { enabled: true });
  await new Promise((resolve) => setTimeout(resolve, 5));
  for (const title of ["One", "Two", "Three"]) await correctedTask(fx.host, app.projectRef, title);
  await auditTick(fx);
  const [proposal] = fx.host.listTasks().filter((task) => task.originRuleRef === AUDIT_RULE);
  assert.ok(proposal);
  const fourth = await correctedTask(fx.host, app.projectRef, "Four");
  fx.advance(24 * 60 * 60_000);
  await auditTick(fx);
  const comments = fx.host.ledger.listTaskActivity(proposal.taskRef).filter((entry) => entry.kind === "comment");
  assert.equal(comments.length, 1);
  assert.match(comments[0]!.message, new RegExp(fourth.taskRef));
  assert.equal(fx.host.listTasks().filter((task) => task.originRuleRef === AUDIT_RULE).length, 1);
});

test("an audit rate counts every eligible task of the enabled period, and evidence never outlives a disable", TIMEOUT, async (t) => {
  const fx = await fixture(t, slowLead);
  await fx.host.registerProject({ name: "Neul", sourceType: "empty", isSelfRepo: true });
  const app = await fx.host.registerProject({ name: "App", sourceType: "empty" });
  const proposals = () => fx.host.listTasks().filter((task) => task.originRuleRef === AUDIT_RULE);
  const day = 24 * 60 * 60_000;
  await fx.host.updateOwnerRule(AUDIT_RULE, { enabled: true });
  await new Promise((resolve) => setTimeout(resolve, 5));

  // Two corrected tasks, then the rule goes off and on again: their evidence does not carry over.
  for (const title of ["Old one", "Old two"]) await correctedTask(fx.host, app.projectRef, title);
  await auditTick(fx);
  await fx.host.updateOwnerRule(AUDIT_RULE, { enabled: false });
  await new Promise((resolve) => setTimeout(resolve, 5));
  await fx.host.updateOwnerRule(AUDIT_RULE, { enabled: true });
  await new Promise((resolve) => setTimeout(resolve, 5));
  await correctedTask(fx.host, app.projectRef, "New one");
  fx.advance(day);
  await auditTick(fx);
  assert.deepEqual(proposals(), [], "one new observation is not three");

  // Clean runs of the period count towards the rate; a task that never ran could not have been corrected.
  for (const title of ["Clean one", "Clean two"]) {
    const created = await fx.host.createTask({ projectRef: app.projectRef, title, prompt: "Work", autoStart: false });
    assert.equal(created.kind, "created");
    await fx.host.startTask(created.task.taskRef);
    await fx.host.waitForTaskIdle(created.task.taskRef);
  }
  const unstarted = await fx.host.createTask({ projectRef: app.projectRef, title: "Never ran", prompt: "Work", autoStart: false });
  assert.equal(unstarted.kind, "created");
  await fx.host.cancelTask(unstarted.task.taskRef);
  for (const title of ["New two", "New three"]) await correctedTask(fx.host, app.projectRef, title);
  fx.advance(day);
  await auditTick(fx);
  const [proposal] = proposals();
  assert.ok(proposal);
  assert.match(proposal.prompt, /Seen in 3 of 5 audited task\(s\) \(60%\)/);
  assert.doesNotMatch(proposal.prompt, /Old one|Old two/);
});

test("a signal returning after its proposal closed reports the whole period's rate", TIMEOUT, async (t) => {
  const fx = await fixture(t, slowLead);
  await fx.host.registerProject({ name: "Neul", sourceType: "empty", isSelfRepo: true });
  const app = await fx.host.registerProject({ name: "App", sourceType: "empty" });
  const proposals = () => fx.host.listTasks().filter((task) => task.originRuleRef === AUDIT_RULE);
  await fx.host.updateOwnerRule(AUDIT_RULE, { enabled: true });
  await new Promise((resolve) => setTimeout(resolve, 5));
  for (const title of ["A", "B", "C"]) await correctedTask(fx.host, app.projectRef, title);
  await auditTick(fx);
  const [first] = proposals();
  assert.ok(first);
  await fx.host.cancelTask(first.taskRef);
  for (const title of ["D", "E", "F"]) await correctedTask(fx.host, app.projectRef, title);
  fx.advance(24 * 60 * 60_000);
  await auditTick(fx);
  const second = proposals().find((task) => task.taskRef !== first.taskRef);
  assert.ok(second);
  assert.match(second.prompt, /Seen in 6 of 6 audited task\(s\) \(100%\)/);
});
