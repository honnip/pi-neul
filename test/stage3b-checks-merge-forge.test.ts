import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { contentText, type Message } from "@earendil-works/pi-ai";
import type { Cursor, EntryRecord } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { NeulHost, type NeulHostOptions } from "../src/host/runtime.ts";
import type { ScriptedModelCallContext, ScriptedModelHandler } from "../src/host/scripted-model.ts";
import { startHostServer } from "../src/host/server.ts";
import type {
  DecisionRecord, NotificationRecord, ProjectRecord, RegisterProjectInput, TaskCheckRecord, TaskRecord,
} from "../src/kernel/index.ts";
import { createGitHubForge, ForgeError, MockForge } from "../src/plugins/projects/forge.ts";
import { createVirtualAuthenticator, enrollViaHttp, reauthViaHttp } from "./helpers/webauthn-sim.ts";

const ORIGINAL = "initial app\n";
const CANDIDATE = "candidate app\n";
const UPSTREAM = "independent upstream change\n";
const REVIEW_INSTRUCTION = "Review the candidate edit.";
const ACCEPTED_CHECK = "bash test/accepted.sh";
const CLEAN_CHECK = [
  "set -eu",
  "if git symbolic-ref -q HEAD >/dev/null; then exit 91; fi",
  "printf 'detached check cwd: %s\\n' \"$(pwd -P)\"",
  "git rev-list --parents -n 1 HEAD",
  "cat app.txt",
  "if test -f upstream.txt; then cat upstream.txt; fi",
  "printf 'check-only output\\n' > check-scratch.txt",
  "",
].join("\n");
const TIMEOUT_MS = 30_000;

function workspace(t: TestContext) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "neul-stage3b-")));
  const cleanup: Array<() => void | Promise<void>> = [];
  t.after(async () => {
    const errors: unknown[] = [];
    for (const stop of cleanup.reverse()) {
      try {
        await stop();
      } catch (error) {
        errors.push(error);
      }
    }
    fs.rmSync(root, { recursive: true, force: true });
    if (errors.length) throw new AggregateError(errors, "Stage 3B fixture teardown");
  });

  return {
    root,
    cleanup,
    async open(scriptedHandler: ScriptedModelHandler, options: Partial<NeulHostOptions> = {}) {
      const host = await NeulHost.open({
        neulRepoRoot: null,
        ...options,
        cwd: root,
        stateDir: path.join(root, "state"),
        scriptedHandler,
      });
      cleanup.push(() => host.close());
      const server = await startHostServer(host, { port: 0, insecureNoAuth: true });
      cleanup.push(async () => {
        const closed = server.close();
        server.server.closeAllConnections();
        await closed;
      });

      async function request<T>(method: string, route: string, status: number, body?: unknown) {
        const response = await fetch(server.url + route, {
          method,
          headers: {
            origin: server.publicOrigin,
            ...(body === undefined ? {} : { "content-type": "application/json" }),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        const raw = await response.text();
        assert.equal(response.status, status, `${method} ${route}`);
        return { body: JSON.parse(raw) as T, raw, headers: [...response.headers] };
      }

      return { host, request };
    },
  };
}

type Workspace = ReturnType<typeof workspace>;
type Fixture = Awaited<ReturnType<Workspace["open"]>>;
type Files = Record<string, string>;

function git(repo: string, ...args: string[]) {
  return execFileSync("git", ["-C", repo, "-c", "core.hooksPath=/dev/null", ...args], {
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    timeout: 10_000,
  }).trimEnd();
}

function commitFiles(repo: string, label: string, files: Files) {
  for (const [file, content] of Object.entries(files)) {
    const target = path.join(repo, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  git(repo, "add", "--", ...Object.keys(files));
  git(repo, "-c", "user.name=Stage 3B", "-c", "user.email=stage3b@example.test", "commit", "-m", label);
  return git(repo, "rev-parse", "HEAD");
}

function initRepo(root: string, name = "source", files: Files = {}) {
  const repo = path.join(root, name);
  fs.mkdirSync(repo);
  git(repo, "init", "--object-format=sha1", "--initial-branch=main");
  commitFiles(repo, "Initial fixture", { "app.txt": ORIGINAL, ...files });
  return repo;
}

function initRemote(root: string) {
  const source = initRepo(root);
  const remote = path.join(root, "remote.git");
  git(root, "clone", "--quiet", "--bare", source, remote);
  return remote;
}

function branchHead(repo: string, branch = "main") {
  return git(repo, "rev-parse", "--verify", `refs/heads/${branch}`);
}

function appAt(repo: string, commit: string) {
  return git(repo, "show", `${commit}:app.txt`);
}

function editModel(edits: Record<string, Files>, options: {
  review?: boolean;
  calls?: ScriptedModelCallContext[];
} = {}): ScriptedModelHandler {
  return (ctx) => {
    options.calls?.push(ctx);
    const last = (ctx.messages as readonly Message[]).findLast((message) => message.role !== "system");
    if (last?.role === "user") {
      const prompt = contentText(last.content);
      if (options.review && prompt === REVIEW_INSTRUCTION) return { text: "LGTM" };
      assert.ok(Object.hasOwn(edits, prompt), "lead received a fixture prompt");
      return {
        toolCalls: Object.entries(edits[prompt]).map(([file, content]) => ({
          name: "write", arguments: { path: file, content },
        })),
      };
    }
    assert.ok(last?.role === "toolResult" && !last.isError, "fixture tool call succeeded");
    if (options.review && last.toolName === "write") {
      return { toolCalls: [{ name: "delegate", arguments: { role: "reviewer", instruction: REVIEW_INSTRUCTION } }] };
    }
    return { text: "Candidate edits are ready." };
  };
}

async function register(fx: Fixture, sourceUri: string, settings: Partial<RegisterProjectInput> = {}) {
  const { body } = await fx.request<{ project: ProjectRecord }>("POST", "/api/projects", 201, {
    name: "Stage 3B project", sourceType: "server_path", sourceUri, ...settings,
  });
  return body.project;
}

async function runTask(fx: Fixture, project: ProjectRecord, prompt: string) {
  const { body } = await fx.request<{ task: TaskRecord }>("POST", "/api/tasks", 201, {
    projectRef: project.projectRef, title: prompt, prompt, originKind: "board", wait: true,
  });
  const task = body.task;
  assert.equal(task.status, "waiting_owner", task.error ?? undefined);
  assert.ok(task.headCommit && task.baseCommit && task.branch && task.worktreePath);
  assert.notEqual(task.headCommit, task.baseCommit);
  assert.equal(task.headCommit, branchHead(project.repoPath, task.branch));
  assert.equal(git(task.worktreePath, "status", "--porcelain"), "");
  return { ...task, headCommit: task.headCommit, baseCommit: task.baseCommit, branch: task.branch, worktreePath: task.worktreePath };
}

function openDecision(fx: Fixture, task: TaskRecord, kind: string, baseCommit = task.baseCommit) {
  const decisions = fx.host.ledger.listDecisions({ commandScope: task.taskRef, status: "open" });
  assert.equal(decisions.length, 1, "one open decision for the task");
  const [decision] = decisions;
  assert.equal(decision.kind, kind);
  assert.equal(decision.subjectRef, task.taskRef);
  const details = decision.details as Record<string, unknown>;
  assert.equal(details.baseCommit, baseCommit);
  assert.equal(details.candidateCommit, task.headCommit);
  if (kind === "unchecked_merge") {
    assert.equal(details.unchecked, true);
    assert.match(String(details.label), /unchecked merge.*no checkCommand configured/i);
  }
  return { ...decision, details };
}

function resolve(fx: Fixture, decision: DecisionRecord, action = "approve", status = 200, note?: string) {
  return fx.request<{ decision: DecisionRecord; task: TaskRecord; code?: string; error?: string;
    freshDecisionRef?: string; newBaseCommit?: string }>(
    "POST", `/api/decisions/${encodeURIComponent(decision.ref)}/resolve`, status,
    { action, ...(note === undefined ? {} : { note }) },
  );
}

async function moveBase(fx: Fixture, project: ProjectRecord, source: string) {
  const base2 = commitFiles(source, "Advance upstream", { "upstream.txt": UPSTREAM });
  const { body } = await fx.request<{ project: ProjectRecord }>(
    "POST", `/api/projects/${project.projectRef}/sync`, 200,
  );
  assert.equal(body.project.headCommit, base2);
  assert.equal(branchHead(project.repoPath), base2);
  return base2;
}

async function assertStaleApproval(fx: Fixture, project: ProjectRecord, task: TaskRecord, first: DecisionRecord, base2: string) {
  const { body } = await resolve(fx, first, "approve", 409);
  assert.equal(body.code, "stale_decision");
  assert.equal(body.newBaseCommit, base2);
  assert.equal(branchHead(project.repoPath), base2);
  assert.equal(appAt(project.repoPath, base2), ORIGINAL.trimEnd());
  assert.equal(fx.host.getTask(task.taskRef)?.status, "waiting_owner");
  assert.equal(fx.host.ledger.getDecision(first.ref)?.status, "cancelled");
  assert.deepEqual(fx.host.ledger.getDecision(first.ref)?.resolution, { cancelled: true, reason: "base_moved" });

  const fresh = openDecision(fx, task, first.kind, base2);
  assert.notEqual(fresh.ref, first.ref);
  assert.equal(body.freshDecisionRef, fresh.ref);
  return fresh;
}

async function approveLocal(fx: Fixture, project: ProjectRecord, task: TaskRecord, decision: DecisionRecord) {
  const { body } = await resolve(fx, decision);
  assert.equal(body.decision.status, "resolved");
  assert.equal(body.task.status, "completed");
  assert.equal(body.task.deliveryResult?.kind, "local_merge");
  const result = body.task.deliveryResult;
  assert.equal(result.candidateCommit, task.headCommit);
  assert.equal(result.targetBranch, project.defaultBranch);
  assert.equal(result.mergedCommit, body.task.headCommit);
  assert.equal(branchHead(project.repoPath, project.defaultBranch), result.mergedCommit);
  assert.equal(appAt(project.repoPath, result.mergedCommit), CANDIDATE.trimEnd());
  return result;
}

function assertCleanMerge(project: ProjectRecord, merged: string, base: string, candidate: string) {
  assert.equal(git(project.repoPath, "rev-list", "--parents", "-n", "1", merged), `${merged} ${base} ${candidate}`);
  assert.equal(git(project.repoPath, "show", `${merged}:upstream.txt`), UPSTREAM.trimEnd());
  assert.equal(git(project.repoPath, "diff", "--check", base, merged), "");
  assert.equal(git(project.repoPath, "diff", "--name-only", base, merged), "app.txt");
}

function assertCheckEvidence(fx: Fixture, project: ProjectRecord, task: TaskRecord, check: TaskCheckRecord, exitCode: number) {
  assert.equal(check.exitCode, exitCode);
  assert.ok(check.jobRef && check.artifactRef);
  assert.match(check.jobRef, /^job:[a-f0-9-]{36}$/);
  assert.match(check.artifactRef, /^artifact:[a-f0-9-]{36}$/);
  const job = fx.host.ledger.getJob(check.jobRef);
  assert.ok(job?.cwd);
  assert.equal(job.kind, "check");
  assert.equal(job.status, exitCode === 0 ? "completed" : "failed");
  assert.equal(job.scopeRef, task.taskRef);
  assert.equal(job.command, check.command);
  assert.equal(job.metadata?.checkId, check.checkId);
  assert.equal(job.exitCode, exitCode);
  assert.equal(job.artifactRef, check.artifactRef);
  assert.notEqual(job.cwd, task.worktreePath);
  assert.ok(path.relative(fx.host.statePaths.worktreesDir, job.cwd).startsWith(project.slug + path.sep));
  const artifact = fx.host.resolveRef(check.artifactRef, { scope: task.taskRef, privacyTier: task.privacyTier });
  assert.equal(artifact.kind, "artifact");
  assert.ok(artifact.excerpt);
  const output = artifact.excerpt.content;
  assert.ok(output.split("\n").includes(`detached check cwd: ${job.cwd}`));
  assert.equal(job.boundedOutput, output);
  assert.equal(fs.existsSync(job.cwd), false, "detached check worktree was removed");
  assert.equal(git(project.repoPath, "worktree", "list", "--porcelain").includes(job.cwd), false);
  assert.ok(task.worktreePath);
  assert.equal(fs.existsSync(path.join(task.worktreePath, "check-scratch.txt")), false);
  return output;
}

function assertNoToken(surface: string, value: unknown, token: string) {
  const serialized = typeof value === "string" ? value : JSON.stringify(value);
  assert.ok(serialized !== undefined && !serialized.includes(token), `${surface} contains a forge token`);
}

async function assertRedacted(fx: Fixture, token: string, calls: readonly ScriptedModelCallContext[], replies: unknown[]) {
  const { host } = fx;
  assert.ok(calls.length > 0);
  assertNoToken("model prompts and messages", calls, token);

  const storage = await openNodeSqliteStorage(host.statePaths.sessionsDbPath);
  try {
    const transcripts: EntryRecord[] = [];
    let cursor: Cursor | undefined;
    do {
      const conversations = await storage.scanConversations({}, 128, cursor, BACKGROUND_CONTEXT);
      for (const conversation of conversations.items) {
        let entryCursor: Cursor | undefined;
        do {
          const page = await storage.scanEntries({ conversationId: conversation.id }, 128, entryCursor, BACKGROUND_CONTEXT);
          transcripts.push(...page.items);
          entryCursor = page.next;
        } while (entryCursor);
      }
      cursor = conversations.next;
    } while (cursor);
    assert.ok(transcripts.length > 0);
    assertNoToken("persisted transcripts", transcripts, token);
  } finally {
    await storage.close(BACKGROUND_CONTEXT);
  }

  const tasks = host.listTasks();
  const events = host.ledger.listEvents({ limit: 10_000 });
  const decisions = host.ledger.listDecisions();
  const jobs = host.listJobs();
  const artifacts = fs.readdirSync(host.statePaths.artifactsDir);
  assert.ok(tasks.length && events.length && decisions.length && jobs.length && artifacts.length);
  assertNoToken("task records and activity", tasks.map((task) => host.getTaskDetail(task.taskRef)), token);
  assertNoToken("ledger events", events, token);
  assertNoToken("decisions", decisions, token);
  assertNoToken("notifications", host.listNotifications(), token);
  assertNoToken("jobs", jobs, token);
  for (const artifact of artifacts) {
    assertNoToken("artifact name", artifact, token);
    assertNoToken("artifact contents", fs.readFileSync(path.join(host.statePaths.artifactsDir, artifact), "utf8"), token);
  }
  assertNoToken("Neul HTTP responses", replies, token);
}

describe("unchecked local delivery", () => {
  const prompt = "Edit the unchecked app";
  const feedback = "Owner feedback: add a second line.";
  const followUp = `${CANDIDATE}follow-up from owner feedback\n`;

  for (const action of ["approve", "complete_without_delivery", "request_changes"] as const) {
    test(action, { timeout: TIMEOUT_MS }, async (t) => {
      const ws = workspace(t);
      const source = initRepo(ws.root);
      const calls: ScriptedModelCallContext[] = [];
      const fx = await ws.open(editModel({ [prompt]: { "app.txt": CANDIDATE }, [feedback]: { "app.txt": followUp } }, { calls }));
      const project = await register(fx, source);
      assert.equal(project.checkCommand, null);
      const task = await runTask(fx, project, prompt);
      const base = task.baseCommit;
      assert.equal(base, branchHead(source));
      assert.equal(branchHead(project.repoPath), base);
      assert.equal(appAt(project.repoPath, base), ORIGINAL.trimEnd());
      assert.equal(task.deliveryResult, null);
      assert.deepEqual(fx.host.listTaskChecks(task.taskRef), []);

      const decision = openDecision(fx, task, "unchecked_merge");
      assert.equal(fx.host.ledger.listDecisions({ commandScope: task.taskRef }).length, 1);
      assert.equal(decision.details.targetBranch, project.defaultBranch);
      const { body } = await fx.request<{ notifications: NotificationRecord[] }>(
        "GET", `/api/notifications?scopeRef=${encodeURIComponent(task.taskRef)}`, 200,
      );
      assert.deepEqual(body.notifications.map(({ kind, ref, status }) => [kind, ref, status]), [
        ["unchecked_merge", decision.ref, "unread"],
      ]);

      if (action === "approve") {
        const result = await approveLocal(fx, project, task, decision);
        assert.equal(result.baseCommit, base);
        assert.equal(result.mergedCommit, task.headCommit);
        assert.equal(branchHead(source), base);
      } else if (action === "complete_without_delivery") {
        const { body: resolved } = await resolve(fx, decision, action);
        assert.equal(resolved.decision.status, "resolved");
        assert.equal(resolved.task.status, "completed");
        assert.equal(resolved.task.deliveryResult?.kind, "none");
        assert.equal(resolved.task.deliveryResult.reason, "owner_declined_delivery");
        assert.equal(resolved.task.deliveryResult.candidateCommit, task.headCommit);
        assert.equal(branchHead(project.repoPath), base);
        assert.equal(branchHead(project.repoPath, task.branch), task.headCommit);
        assert.equal(appAt(project.repoPath, `refs/heads/${task.branch}`), CANDIDATE.trimEnd());
        assert.equal(fs.existsSync(task.worktreePath), false);
      } else {
        const { body: resolved } = await resolve(fx, decision, action, 200, feedback);
        assert.equal(resolved.decision.status, "resolved");
        assert.deepEqual(resolved.decision.resolution, { action, note: feedback });
        await fx.host.waitForTaskIdle(task.taskRef);
        const resumed = fx.host.getTask(task.taskRef);
        assert.ok(resumed?.headCommit);
        assert.equal(resumed.status, "waiting_owner", resumed.error ?? undefined);
        assert.equal(resumed.conversationId, task.conversationId);
        assert.notEqual(resumed.headCommit, task.headCommit);
        assert.equal(git(project.repoPath, "rev-parse", `${resumed.headCommit}^1`), task.headCommit);
        assert.equal(appAt(project.repoPath, resumed.headCommit), followUp.trimEnd());
        assert.equal(branchHead(project.repoPath), base);
        assert.ok(calls.some(({ messages }) => (messages as Message[]).some((message) =>
          message.role === "user" && contentText(message.content) === feedback)));
        const activity = fx.host.getTaskActivity(task.taskRef);
        assert.ok(activity.some((entry) => entry.kind === "changes_requested" && entry.message === feedback));
        assert.ok(activity.some((entry) => entry.kind === "resumed"));
        const fresh = openDecision(fx, resumed, "unchecked_merge", base);
        assert.notEqual(fresh.ref, decision.ref);
      }
    });
  }

  test("a moved base requires fresh unchecked approval", { timeout: TIMEOUT_MS }, async (t) => {
    const ws = workspace(t);
    const source = initRepo(ws.root);
    const fx = await ws.open(editModel({ [prompt]: { "app.txt": CANDIDATE } }));
    const project = await register(fx, source, { checkCommand: null });
    const task = await runTask(fx, project, prompt);
    const first = openDecision(fx, task, "unchecked_merge");
    const base2 = await moveBase(fx, project, source);
    assert.notEqual(base2, task.baseCommit);

    const fresh = await assertStaleApproval(fx, project, task, first, base2);
    const result = await approveLocal(fx, project, task, fresh);
    assert.equal(result.baseCommit, base2);
    assertCleanMerge(project, result.mergedCommit, base2, task.headCommit);
  });
});

test("a failed accepted check blocks delivery despite LGTM and candidate policy edits", { timeout: TIMEOUT_MS }, async (t) => {
  const ws = workspace(t);
  const prompt = "Edit the app and propose different check policy";
  const source = initRepo(ws.root, "source", {
    "test/accepted.sh": CLEAN_CHECK + "printf 'accepted policy failed\\n'\nexit 23\n",
    "test/dummy.sh": "exit 87\n",
    ".neul/check-command": ACCEPTED_CHECK + "\n",
  });
  const fx = await ws.open(editModel({
    [prompt]: {
      "app.txt": CANDIDATE,
      "test/dummy.sh": "printf 'candidate policy passed\\n'\nexit 0\n",
      ".neul/check-command": "bash test/dummy.sh\n",
    },
  }, { review: true }));
  const project = await register(fx, source, { checkCommand: ACCEPTED_CHECK, autoDelivery: true });
  const task = await runTask(fx, project, prompt);
  assert.match(task.error ?? "", /check failed.*exit code 23/i);
  assert.equal(task.deliveryResult, null);
  assert.equal(branchHead(project.repoPath), task.baseCommit);
  assert.deepEqual(fx.host.ledger.listDecisions({ commandScope: task.taskRef }), []);
  assert.deepEqual(fx.host.listWorkersForTask(task.taskRef).map(({ role, status, summary }) => [role, status, summary]), [
    ["reviewer", "answered", "LGTM"],
  ]);
  assert.equal(git(project.repoPath, "show", `${task.headCommit}:.neul/check-command`), "bash test/dummy.sh");
  assert.match(git(project.repoPath, "show", `${task.headCommit}:test/dummy.sh`), /exit 0$/);
  assert.equal(fx.host.getProject(project.projectRef)?.checkCommand, ACCEPTED_CHECK);

  const { body } = await fx.request<{ checks: TaskCheckRecord[] }>("GET", `/api/tasks/${task.taskRef}/checks`, 200);
  assert.equal(body.checks.length, 1);
  const [check] = body.checks;
  assert.deepEqual(fx.host.ledger.getTaskCheck(check.checkId), check);
  assert.equal(check.status, "failed");
  assert.equal(check.command, ACCEPTED_CHECK);
  assert.equal(check.candidateCommit, task.headCommit);
  assert.equal(check.baseCommit, task.baseCommit);
  const output = assertCheckEvidence(fx, project, task, check, 23);
  assert.ok(output.split("\n").includes(`${task.headCommit} ${task.baseCommit}`));
  assert.match(output, /candidate app\naccepted policy failed/);
  assert.doesNotMatch(output, /candidate policy passed/);

  const notices = fx.host.listNotifications({ scopeRef: task.taskRef, kind: "check_required" });
  assert.equal(notices.length, 1);
  assert.equal(notices[0].data?.checkId, check.checkId);
  assert.equal(notices[0].data?.artifactRef, check.artifactRef);
  assert.deepEqual(notices[0].data?.riskNotices, [
    "Project policy changes: .neul/check-command",
    "Policy-change risk: Review changes to project policy, safety tests, or check tooling against the accepted project configuration.",
  ]);
});

test("a moved base invalidates a passing check and approval checks a detached trial merge", { timeout: TIMEOUT_MS }, async (t) => {
  const ws = workspace(t);
  const prompt = "Edit the checked app";
  const source = initRepo(ws.root, "source", { "test/accepted.sh": CLEAN_CHECK });
  const fx = await ws.open(editModel({ [prompt]: { "app.txt": CANDIDATE } }));
  const project = await register(fx, source, { checkCommand: ACCEPTED_CHECK });
  const task = await runTask(fx, project, prompt);
  const first = openDecision(fx, task, "merge");
  assert.equal(branchHead(project.repoPath), task.baseCommit);
  const [check] = fx.host.listTaskChecks(task.taskRef);
  assert.equal(fx.host.listTaskChecks(task.taskRef).length, 1);
  assert.equal(first.details.checkId, check.checkId);
  assert.equal(first.details.artifactRef, check.artifactRef);
  assert.equal(check.status, "passed");
  assert.equal(check.command, ACCEPTED_CHECK);
  assert.equal(check.candidateCommit, task.headCommit);
  assert.equal(check.baseCommit, task.baseCommit);
  const initialOutput = assertCheckEvidence(fx, project, task, check, 0);
  assert.ok(initialOutput.split("\n").includes(`${task.headCommit} ${task.baseCommit}`));
  assert.doesNotMatch(initialOutput, /independent upstream change/);

  const base2 = await moveBase(fx, project, source);
  assert.equal(fx.host.ledger.getTaskCheck(check.checkId)?.status, "invalidated");
  assert.equal(fx.host.ledger.getTaskCheck(check.checkId)?.invalidatedReason, "base_moved");
  const fresh = await assertStaleApproval(fx, project, task, first, base2);
  assert.equal(fx.host.listTaskChecks(task.taskRef).length, 2);
  assert.equal(typeof fresh.details.checkId, "string");
  const check2 = fx.host.ledger.getTaskCheck(String(fresh.details.checkId));
  assert.ok(check2);
  assert.notEqual(check2.checkId, check.checkId);
  assert.equal(check2.status, "passed");
  assert.equal(check2.command, ACCEPTED_CHECK);
  assert.equal(check2.candidateCommit, task.headCommit);
  assert.equal(check2.baseCommit, base2);
  assert.equal(fresh.details.artifactRef, check2.artifactRef);

  const trialOutput = assertCheckEvidence(fx, project, task, check2, 0);
  const [trial, trialBase, trialCandidate] = trialOutput.split("\n")[1].split(" ");
  assert.match(trial, /^[a-f0-9]{40}$/);
  assert.notEqual(trial, task.headCommit);
  assert.equal(trialBase, base2);
  assert.equal(trialCandidate, task.headCommit);
  assert.match(trialOutput, /candidate app\nindependent upstream change/);

  const result = await approveLocal(fx, project, task, fresh);
  assert.equal(result.baseCommit, base2);
  assertCleanMerge(project, result.mergedCommit, base2, task.headCommit);
  assert.equal(git(project.repoPath, "rev-parse", `${trial}^{tree}`), git(project.repoPath, "rev-parse", `${result.mergedCommit}^{tree}`));
});

describe("self-repository delivery", () => {
  test("detects realpath, linked worktree common directory, and matching remotes", { timeout: TIMEOUT_MS }, async (t) => {
    const ws = workspace(t);
    const neulRepoRoot = initRepo(ws.root, "fake-neul");
    const alias = path.join(ws.root, "neul-alias");
    fs.symlinkSync(neulRepoRoot, alias, "dir");
    const linked = path.join(ws.root, "linked-neul");
    git(neulRepoRoot, "worktree", "add", "--quiet", "-b", "fixture-worktree", linked);
    const commonDir = (repo: string) => git(repo, "rev-parse", "--path-format=absolute", "--git-common-dir");
    assert.notEqual(fs.realpathSync(linked), neulRepoRoot);
    assert.equal(commonDir(linked), commonDir(neulRepoRoot));

    const fx = await ws.open(() => ({ text: "No work requested." }), { neulRepoRoot });
    const realpathProject = await register(fx, alias, { name: "Neul realpath" });
    assert.equal(realpathProject.sourceUri, neulRepoRoot);
    assert.equal(realpathProject.isSelfRepo, true);
    const commonDirProject = await register(fx, linked, { name: "Neul linked worktree" });
    assert.equal(commonDirProject.isSelfRepo, true);

    const remoteMatch = initRepo(ws.root, "independent");
    assert.notEqual(commonDir(remoteMatch), commonDir(neulRepoRoot));
    const unrelated = await register(fx, remoteMatch, { name: "Unrelated checkout" });
    assert.equal(unrelated.isSelfRepo, false);
    git(neulRepoRoot, "remote", "add", "origin", "git@code.example:neul/project.git");
    git(remoteMatch, "remote", "add", "upstream", "https://code.example/neul/project.git");
    const remoteProject = await register(fx, remoteMatch, { name: "Matching Neul remote" });
    assert.equal(remoteProject.isSelfRepo, true);
  });

  test("explicit self-repo requires a check even through a previously opened approval", { timeout: TIMEOUT_MS }, async (t) => {
    const ws = workspace(t);
    const prompt = "Edit an unchecked self-repo";
    const source = initRepo(ws.root);
    const fx = await ws.open(editModel({ [prompt]: { "app.txt": CANDIDATE } }));
    const project = await register(fx, source, { isSelfRepo: true, autoDelivery: true });
    assert.equal(project.isSelfRepo, true);
    assert.equal(project.checkCommand, null);
    const task = await runTask(fx, project, prompt);
    assert.match(task.error ?? "", /requires a passing checkCommand/i);
    assert.equal(task.deliveryResult, null);
    assert.equal(branchHead(project.repoPath), task.baseCommit);
    assert.deepEqual(fx.host.ledger.listDecisions({ commandScope: task.taskRef }), []);
    const { body: checkError } = await fx.request<{ code: string }>("POST", `/api/tasks/${task.taskRef}/check`, 400);
    assert.equal(checkError.code, "check_required");

    const reclassified = await register(fx, source, { name: "Reclassified self-repo" });
    const secondTask = await runTask(fx, reclassified, prompt);
    const oldApproval = openDecision(fx, secondTask, "unchecked_merge");
    await fx.request("PATCH", `/api/projects/${reclassified.projectRef}`, 200, { isSelfRepo: true });
    const { body: denied } = await resolve(fx, oldApproval, "approve", 409);
    assert.equal(denied.code, "stale_decision");
    assert.equal(denied.freshDecisionRef, undefined);
    assert.equal(branchHead(reclassified.repoPath), secondTask.baseCommit);
    const blocked = fx.host.getTask(secondTask.taskRef);
    assert.equal(blocked?.status, "waiting_owner");
    assert.equal(blocked.deliveryResult, null);
    assert.match(blocked.error ?? "", /requires a passing checkCommand/i);
    assert.equal(fx.host.ledger.getDecision(oldApproval.ref)?.status, "cancelled");
    assert.deepEqual(fx.host.ledger.listDecisions({ commandScope: secondTask.taskRef, status: "open" }), []);
  });

  test("checked self-repo changes always ask the owner and group restart risks", { timeout: TIMEOUT_MS }, async (t) => {
    const ws = workspace(t);
    const source = initRepo(ws.root, "source", { "test/accepted.sh": CLEAN_CHECK });
    const markdownPrompt = "Update a role for its next run";
    const kernelPrompt = "Update kernel tooling, its safety test, and documentation";
    const fx = await ws.open(editModel({
      [markdownPrompt]: { "roles/lead.md": "# Lead fixture\n" },
      [kernelPrompt]: {
        "README.md": "# Checked project fixture\n",
        "src/kernel/tool-gate.ts": "// Kernel fixture change\n",
        "test/kernel.test.ts": "// Safety test fixture change\n",
      },
    }));
    const project = await register(fx, source, { isSelfRepo: true, checkCommand: ACCEPTED_CHECK, autoDelivery: true });
    assert.equal(project.isSelfRepo, true);
    assert.equal(project.autoDelivery, true);

    for (const [prompt, requiresRestart, files, riskNotices] of [
      [markdownPrompt, false, ["roles/lead.md"], []],
      [kernelPrompt, true, ["README.md", "src/kernel/tool-gate.ts", "test/kernel.test.ts"], [
        "Kernel or tooling changes: src/kernel/tool-gate.ts",
        "Safety test changes: test/kernel.test.ts",
        "Policy-change risk: Review changes to project policy, safety tests, or check tooling against the accepted project configuration.",
      ]],
    ] as const) {
      const task = await runTask(fx, project, prompt);
      assert.equal(branchHead(project.repoPath), branchHead(source));
      assert.equal(task.deliveryResult, null);
      const decision = openDecision(fx, task, "self_change");
      const [check] = fx.host.listTaskChecks(task.taskRef);
      assert.equal(check?.status, "passed");
      assert.equal(decision.details.checkId, check.checkId);
      assert.deepEqual((decision.details.files as { path: string }[]).map((file) => file.path).sort(), files);
      assert.equal(decision.details.requiresRestart, requiresRestart);
      assert.deepEqual(decision.details.riskNotices, riskNotices);
    }
  });
});

test("MockForge enforces both PR grants before pushing and supports PR and push delivery", { timeout: TIMEOUT_MS }, async (t) => {
  const ws = workspace(t);
  const remote = initRemote(ws.root);
  const uri = pathToFileURL(remote).href;
  const forge = new MockForge({ performRealGitPush: true });
  const token = "ghs_SUPER_SECRET_TOKEN_98765";
  const prPrompt = "Create a mock pull request";
  const pushPrompt = "Push the candidate branch";
  const calls: ScriptedModelCallContext[] = [];
  const fx = await ws.open(editModel({
    [prPrompt]: { "app.txt": CANDIDATE },
    [pushPrompt]: { "app.txt": "push candidate\n" },
  }, { calls }), { forge });
  fx.host.secrets.setSecret("gh_token", token);
  assert.ok(fs.readFileSync(path.join(fx.host.statePaths.secretsDir, "gh_token"), "utf8") === token);
  const project = await register(fx, uri, {
    sourceType: "git_url", deliveryMode: "pr", checkCommand: "grep -qx 'candidate app' app.txt",
    forge: { kind: "mock", owner: "org", repo: "app", remoteName: "origin", tokenSecretName: "gh_token" },
    grants: { remotePush: false, openPr: false },
  });
  const task = await runTask(fx, project, prPrompt);
  const decision = openDecision(fx, task, "merge");
  const remoteHeads = () => git(remote, "for-each-ref", "--format=%(refname)", "refs/heads");
  const replies: unknown[] = [];

  for (const [remotePush, missingGrant] of [[false, "remotePush"], [true, "openPr"]] as const) {
    if (remotePush) {
      await fx.request("PATCH", `/api/projects/${project.projectRef}`, 200, {
        grants: { remotePush, openPr: false },
      });
    }
    const denied = await resolve(fx, decision, "approve", 403);
    replies.push(denied.raw);
    assert.equal(denied.body.code, "grant_denied");
    assert.match(denied.body.error ?? "", new RegExp(missingGrant));
    assert.equal(fx.host.ledger.getDecision(decision.ref)?.status, "open");
    assert.equal(fx.host.getTask(task.taskRef)?.status, "waiting_owner");
    assert.equal(fx.host.getTask(task.taskRef)?.deliveryResult, null);
    assert.equal(remoteHeads(), "refs/heads/main");
    assert.equal(forge.pushes.length, 0);
    assert.equal(forge.pullRequests.length, 0);
  }

  await fx.request("PATCH", `/api/projects/${project.projectRef}`, 200, {
    grants: { remotePush: true, openPr: true },
  });
  const approved = await resolve(fx, decision);
  replies.push(approved.raw);
  assert.equal(approved.body.decision.status, "resolved");
  assert.equal(approved.body.task.status, "completed");
  const pr = approved.body.task.deliveryResult;
  assert.equal(pr?.kind, "pr");
  assert.equal(pr.candidateCommit, task.headCommit);
  assert.equal(pr.headBranch, task.branch);
  assert.equal(pr.baseBranch, project.defaultBranch);
  assert.equal(pr.remoteName, "origin");
  assert.equal(pr.prNumber, 1);
  assert.equal(pr.prUrl, "https://mock.forge/org/app/pull/1");
  assert.equal(branchHead(remote, pr.headBranch), task.headCommit);
  assert.equal(branchHead(remote), task.baseCommit);

  const existing = await fx.host.projects.openTaskPullRequest({
    projectRef: project.projectRef, branch: task.branch, candidateCommit: task.headCommit,
    title: task.title, body: "Retry the same PR", baseBranch: project.defaultBranch,
  });
  assert.equal(existing.prNumber, pr.prNumber);
  assert.equal(existing.prUrl, pr.prUrl);
  assert.equal(forge.pullRequests.length, 1);
  assert.equal(forge.pullRequests[0].hadToken, true);
  assert.deepEqual(forge.pushes.map(({ remoteBranch, expectedCommit, hadToken }) => [remoteBranch, expectedCommit, hadToken]), [
    [task.branch, task.headCommit, true],
  ]);

  const pushProject = await register(fx, uri, {
    name: "Push-only project", sourceType: "git_url", deliveryMode: "push", checkCommand: "grep -qx 'push candidate' app.txt",
    forge: project.forge, grants: { remotePush: true, openPr: false },
  });
  const pushTask = await runTask(fx, pushProject, pushPrompt);
  const pushDecision = openDecision(fx, pushTask, "merge");
  assert.equal(pushDecision.details.targetBranch, pushTask.branch);
  const pushed = await resolve(fx, pushDecision);
  replies.push(pushed.raw);
  assert.equal(pushed.body.decision.status, "resolved");
  assert.equal(pushed.body.task.status, "completed");
  const push = pushed.body.task.deliveryResult;
  assert.equal(push?.kind, "push");
  assert.equal(push.remoteBranch, pushTask.branch);
  assert.equal(push.pushedCommit, pushTask.headCommit);
  assert.equal(push.candidateCommit, pushTask.headCommit);
  assert.equal(branchHead(remote, pushTask.branch), pushTask.headCommit);
  assert.equal(branchHead(remote), task.baseCommit);
  assert.equal(forge.pullRequests.length, 1);
  assert.equal(forge.pushes.length, 2);

  assertNoToken("MockForge push and PR records", [forge.pushes, forge.pullRequests], token);
  await assertRedacted(fx, token, calls, replies);
});

async function mockGitHub(ws: Workspace, token: string) {
  const pullsPath = "/repos/org/app/pulls";
  const requests: { method: string; pathname: string; query: Record<string, string>; authorized: boolean; body?: unknown }[] = [];
  const pullRequests: { number: number; html_url: string; head: string; base: string }[] = [];
  let postStatus = 500;
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const authorized = req.headers.authorization === `Bearer ${token}`;
      const method = req.method ?? "";
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;
      requests.push({
        method, pathname: url.pathname, query: Object.fromEntries(url.searchParams), authorized, body,
      });
      const send = (status: number, value: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(value));
      };
      if (!authorized || url.pathname !== pullsPath) {
        send(403, { message: "Unexpected endpoint or authorization" });
      } else if (method === "GET") {
        send(200, pullRequests.filter(({ head, base }) => url.searchParams.get("state") === "open"
          && url.searchParams.get("head") === `org:${head}` && url.searchParams.get("base") === base));
      } else if (method === "POST" && postStatus === 201) {
        const pr = { number: 73, html_url: "https://github.example/org/app/pull/73", head: body.head, base: body.base };
        pullRequests.push(pr);
        send(201, pr);
      } else if (method === "POST") {
        send(postStatus, { message: `upstream reflected credential ${req.headers.authorization}` });
      } else {
        send(405, { message: "Unexpected method" });
      }
    } catch {
      res.writeHead(400).end();
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  ws.cleanup.push(async () => {
    const closed = new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    server.closeAllConnections();
    await closed;
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return { url: `http://127.0.0.1:${address.port}`, requests, pullRequests, setPostStatus: (status: number) => { postStatus = status; } };
}

test("GitHubForge redacts reflected credentials, classifies failures, and retries PR delivery", { timeout: TIMEOUT_MS }, async (t) => {
  const ws = workspace(t);
  const token = "ghs_TOP_SECRET_ABC123";
  const remote = initRemote(ws.root);
  const api = await mockGitHub(ws, token);
  const forge = createGitHubForge({ defaultApiBaseUrl: api.url, timeoutMs: 5_000 });
  const prompt = "Create a GitHub pull request";
  const calls: ScriptedModelCallContext[] = [];
  const fx = await ws.open(editModel({ [prompt]: { "app.txt": CANDIDATE } }, { calls }), { forge });
  const project = await register(fx, pathToFileURL(remote).href, {
    sourceType: "git_url", deliveryMode: "pr", checkCommand: "grep -qx 'candidate app' app.txt",
    forge: { kind: "github", owner: "org", repo: "app", remoteName: "origin", tokenSecretName: "gh_token" },
    grants: { remotePush: true, openPr: true },
  });
  fx.host.secrets.setSecret("gh_token", token, { scope: project.projectRef });
  const task = await runTask(fx, project, prompt);
  const decision = openDecision(fx, task, "merge");
  const replies: unknown[] = [];

  for (const [postStatus, kind] of [[500, "uncertain"], [422, "failed"]] as const) {
    api.setPostStatus(postStatus);
    const response = await resolve(fx, decision, "approve", 500);
    replies.push({ body: response.raw, headers: response.headers });
    assertNoToken("delivery error response", replies.at(-1), token);
    assert.match(response.body.error ?? "", new RegExp(`HTTP ${postStatus}.*upstream reflected credential Bearer \\[REDACTED\\]`));
    const blocked = fx.host.getTask(task.taskRef);
    assert.equal(blocked?.status, "waiting_owner");
    assert.equal(blocked.completedAt, null);
    assert.equal(blocked.deliveryResult?.kind, kind);
    assert.equal(blocked.deliveryResult.candidateCommit, task.headCommit);
    assertNoToken("task delivery error", blocked.deliveryResult.error, token);
    assert.equal(blocked.deliveryResult.error, response.body.error);
    assert.equal(fx.host.ledger.getDecision(decision.ref)?.status, "open");
    assert.equal(branchHead(remote, task.branch), task.headCommit);
    assert.equal(branchHead(remote), task.baseCommit);
    assert.equal(api.pullRequests.length, 0);
  }

  api.setPostStatus(500);
  await assert.rejects(fx.host.resolveDecision(decision.ref, { action: "approve" }), (error: unknown) => {
    assert.ok(error instanceof ForgeError);
    assert.equal(error.uncertain, true);
    assertNoToken("ForgeError message", error.message, token);
    return true;
  });
  await assertRedacted(fx, token, calls, replies);

  api.setPostStatus(201);
  const approved = await resolve(fx, decision);
  replies.push({ body: approved.raw, headers: approved.headers });
  assert.equal(approved.body.decision.status, "resolved");
  assert.equal(approved.body.task.status, "completed");
  assert.equal(approved.body.task.error, null);
  const pr = approved.body.task.deliveryResult;
  assert.equal(pr?.kind, "pr");
  assert.equal(pr.prNumber, 73);
  assert.equal(pr.prUrl, "https://github.example/org/app/pull/73");
  assert.equal(pr.candidateCommit, task.headCommit);
  assert.equal(pr.headBranch, task.branch);
  assert.equal(pr.baseBranch, project.defaultBranch);
  assert.equal(branchHead(remote, task.branch), task.headCommit);
  assert.equal(branchHead(remote), task.baseCommit);

  const existing = await fx.host.projects.openTaskPullRequest({
    projectRef: project.projectRef, branch: task.branch, candidateCommit: task.headCommit,
    title: task.title, body: "Recover by looking up the same PR", baseBranch: project.defaultBranch,
  });
  assert.equal(existing.prNumber, pr.prNumber);
  assert.equal(existing.prUrl, pr.prUrl);
  assert.equal(api.pullRequests.length, 1);
  assertNoToken("GitHub request and PR records", [api.requests, api.pullRequests], token);
  assert.deepEqual(api.requests.map(({ method }) => method), ["GET", "POST", "GET", "POST", "GET", "POST", "GET", "POST", "GET"]);
  for (const request of api.requests) {
    assert.equal(request.authorized, true, "GitHub received the stored Bearer credential");
    assert.equal(request.pathname, "/repos/org/app/pulls");
    if (request.method === "GET") {
      assert.deepEqual(request.query, { state: "open", head: `org:${task.branch}`, base: project.defaultBranch });
    } else {
      assert.deepEqual(request.body, {
        title: task.title, head: task.branch, base: project.defaultBranch, body: task.summary,
      });
    }
  }
  await assertRedacted(fx, token, calls, replies);
});

// ---------------------------------------------------------------------------------------------------------------
// Review regressions
// ---------------------------------------------------------------------------------------------------------------

/** Open a host behind real passkey auth (no --insecure-no-auth) with a controllable auth clock. */
async function openWithPasskey(ws: Workspace, scriptedHandler: ScriptedModelHandler, clock: { nowMs: number }) {
  const host = await NeulHost.open({
    neulRepoRoot: null,
    cwd: ws.root,
    stateDir: path.join(ws.root, "state"),
    scriptedHandler,
    auth: { now: () => clock.nowMs, reauthWindowMs: 60_000 },
  });
  ws.cleanup.push(() => host.close());
  const server = await startHostServer(host, { port: 0 });
  ws.cleanup.push(async () => {
    const closed = server.close();
    server.server.closeAllConnections();
    await closed;
  });
  assert.equal(server.authMode, "passkey");
  assert.ok(server.enrollmentUrl);
  const authenticator = createVirtualAuthenticator("Stage 3B owner");
  const { cookie } = await enrollViaHttp(server.url, server.enrollmentUrl, authenticator, { origin: server.publicOrigin });

  async function request<T>(method: string, route: string, status: number, body?: unknown) {
    const response = await fetch(server.url + route, {
      method,
      headers: {
        origin: server.publicOrigin,
        cookie,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const raw = await response.text();
    assert.equal(response.status, status, `${method} ${route}: ${raw}`);
    return { body: JSON.parse(raw) as T, raw, headers: [...response.headers] };
  }
  const fx: Fixture = { host, request };
  return { fx, reauth: () => reauthViaHttp(server.url, cookie, authenticator, { origin: server.publicOrigin }) };
}

function initSha256Remote(root: string) {
  const source = path.join(root, "source256");
  fs.mkdirSync(source);
  git(source, "init", "--object-format=sha256", "--initial-branch=main");
  commitFiles(source, "Initial SHA-256 fixture", { "app.txt": ORIGINAL });
  const remote = path.join(root, "remote256.git");
  git(root, "clone", "--quiet", "--bare", source, remote);
  assert.equal(git(remote, "rev-parse", "--show-object-format"), "sha256");
  return remote;
}

/** Push `files` as a new commit on `branch` of `remote` from a scratch clone (another client moving the remote). */
function pushToRemote(root: string, remote: string, branch: string, from: string, files: Files) {
  const scratch = fs.mkdtempSync(path.join(root, "scratch-"));
  git(root, "clone", "--quiet", remote, scratch);
  git(scratch, "checkout", "--quiet", "-B", branch, from);
  const commit = commitFiles(scratch, `Remote drift on ${branch}`, files);
  git(scratch, "push", "--quiet", "--force", "origin", `HEAD:refs/heads/${branch}`);
  return commit;
}

describe("Stage 3B review regressions", () => {
  test("self_change approval needs recent passkey reauth; declining and cancelling do not", { timeout: 60_000 }, async (t) => {
    const ws = workspace(t);
    const source = initRepo(ws.root, "source", { "test/accepted.sh": CLEAN_CHECK });
    const prompts = { decline: "Self change to decline", approve: "Self change to approve", cancel: "Self change to cancel" };
    const clock = { nowMs: Date.now() };
    const { fx, reauth } = await openWithPasskey(ws, editModel({
      [prompts.decline]: { "roles/lead.md": "# Lead decline\n" },
      [prompts.approve]: { "roles/lead.md": "# Lead approve\n" },
      [prompts.cancel]: { "roles/lead.md": "# Lead cancel\n" },
    }), clock);
    const project = await register(fx, source, { isSelfRepo: true, checkCommand: ACCEPTED_CHECK });
    assert.equal(project.isSelfRepo, true);
    const base = branchHead(project.repoPath);

    // The enrollment counts as a fresh authentication; move past the 60 s reauth window.
    clock.nowMs += 70_000;

    // Declining (complete without delivery) needs no reauth.
    const declineTask = await runTask(fx, project, prompts.decline);
    const declineDecision = openDecision(fx, declineTask, "self_change");
    for (const action of ["approve", "merge", "deliver"]) {
      const denied = await resolve(fx, declineDecision, action, 403);
      assert.equal(denied.body.code, "reauth_required", action);
    }
    assert.equal(fx.host.ledger.getDecision(declineDecision.ref)?.status, "open", "a refused approval leaves the decision open");
    assert.equal(branchHead(project.repoPath), base);
    const declined = await resolve(fx, declineDecision, "complete_without_delivery");
    assert.equal(declined.body.decision.status, "resolved");
    assert.equal(declined.body.task.status, "completed");
    assert.equal(declined.body.task.deliveryResult?.kind, "none");
    assert.equal(branchHead(project.repoPath), base, "declining delivers nothing");

    // Cancelling the task needs no reauth either.
    const cancelTask = await runTask(fx, project, prompts.cancel);
    const cancelDecision = openDecision(fx, cancelTask, "self_change");
    assert.equal((await resolve(fx, cancelDecision, "approve", 403)).body.code, "reauth_required");
    const { body: cancelled } = await fx.request<{ task: TaskRecord }>(
      "POST", `/api/tasks/${encodeURIComponent(cancelTask.taskRef)}/cancel`, 200, {},
    );
    assert.equal(cancelled.task.status, "cancelled");
    assert.equal(branchHead(project.repoPath), base);

    // Approval is refused while stale and succeeds right after a passkey reauth.
    const approveTask = await runTask(fx, project, prompts.approve);
    const approveDecision = openDecision(fx, approveTask, "self_change");
    assert.equal((await resolve(fx, approveDecision, "approve", 403)).body.code, "reauth_required");
    assert.equal(fx.host.ledger.getDecision(approveDecision.ref)?.status, "open");
    assert.equal(fx.host.getTask(approveTask.taskRef)?.status, "waiting_owner");
    assert.equal(branchHead(project.repoPath), base);
    await reauth();
    const approved = await resolve(fx, approveDecision);
    assert.equal(approved.body.decision.status, "resolved");
    assert.equal(approved.body.task.status, "completed");
    assert.equal(approved.body.task.deliveryResult?.kind, "local_merge");
    assert.equal(branchHead(project.repoPath), approved.body.task.deliveryResult.mergedCommit);
    assert.equal(git(project.repoPath, "show", `${branchHead(project.repoPath)}:roles/lead.md`), "# Lead approve");

    // The reauth window expires again.
    clock.nowMs += 70_000;
    const another = await runTask(fx, project, prompts.decline);
    assert.equal((await resolve(fx, openDecision(fx, another, "self_change", another.baseCommit), "approve", 403)).body.code,
      "reauth_required");
  });

  test("forge and remote destination changes and remote drift invalidate pending PR/push decisions", { timeout: 90_000 }, async (t) => {
    const ws = workspace(t);
    const remote = initRemote(ws.root);
    const uri = pathToFileURL(remote).href;
    const otherRemote = path.join(ws.root, "other-remote.git");
    git(ws.root, "clone", "--quiet", "--bare", remote, otherRemote);
    const forge = new MockForge({ performRealGitPush: true });
    const prompts = {
      forge: "Forge owner change", remoteUrl: "Remote URL change", branchDrift: "Remote branch drift", baseDrift: "Remote base drift",
    };
    const fx = await ws.open(editModel(Object.fromEntries(Object.values(prompts).map((p) => [p, { "app.txt": CANDIDATE }]))), { forge });
    const project = await register(fx, uri, {
      sourceType: "git_url", deliveryMode: "pr", checkCommand: "grep -qx 'candidate app' app.txt",
      forge: { kind: "mock", owner: "org", repo: "app", remoteName: "origin" },
      grants: { remotePush: true, openPr: true },
    });
    const remoteUrlOf = () => git(project.repoPath, "remote", "get-url", "origin");

    // 1. Forge owner change: the pinned destination no longer matches.
    const forgeTask = await runTask(fx, project, prompts.forge);
    const forgeDecision = openDecision(fx, forgeTask, "merge");
    assert.equal(forgeDecision.details.forgeKind, "mock");
    assert.equal(forgeDecision.details.forgeOwner, "org");
    assert.equal(forgeDecision.details.forgeRepo, "app");
    assert.equal(forgeDecision.details.remoteName, "origin");
    assert.equal(forgeDecision.details.remoteUrl, remoteUrlOf());
    await fx.request("PATCH", `/api/projects/${project.projectRef}`, 200, {
      forge: { kind: "mock", owner: "other-org", repo: "app", remoteName: "origin" },
    });
    const forgeStale = await resolve(fx, forgeDecision, "approve", 409);
    assert.equal(forgeStale.body.code, "stale_decision");
    assert.equal(fx.host.ledger.getDecision(forgeDecision.ref)?.status, "cancelled");
    assert.equal(forge.pushes.length, 0, "nothing is pushed to the old or new destination");
    assert.equal(forge.pullRequests.length, 0);
    assert.equal(git(remote, "for-each-ref", "--format=%(refname)", "refs/heads"), "refs/heads/main");
    const freshForge = fx.host.ledger.listDecisions({ commandScope: forgeTask.taskRef, status: "open" });
    assert.equal(freshForge.length, 1, "a fresh decision pins the new destination");
    assert.equal(forgeStale.body.freshDecisionRef, freshForge[0]!.ref);
    assert.equal((freshForge[0]!.details as Record<string, unknown>).forgeOwner, "other-org");
    const forgeDone = await resolve(fx, freshForge[0]!);
    assert.equal(forgeDone.body.task.deliveryResult?.kind, "pr");
    assert.equal(forgeDone.body.task.deliveryResult.prUrl, "https://mock.forge/other-org/app/pull/1");

    // 2. Remote URL change of the delivery remote.
    const urlTask = await runTask(fx, project, prompts.remoteUrl);
    const urlDecision = openDecision(fx, urlTask, "merge");
    const pushesBefore = forge.pushes.length;
    git(project.repoPath, "remote", "set-url", "origin", pathToFileURL(otherRemote).href);
    try {
      const urlStale = await resolve(fx, urlDecision, "approve", 409);
      assert.equal(urlStale.body.code, "stale_decision");
      assert.equal(fx.host.ledger.getDecision(urlDecision.ref)?.status, "cancelled");
      assert.equal(forge.pushes.length, pushesBefore);
      assert.throws(() => branchHead(otherRemote, urlTask.branch), "nothing reached the new remote");
      const freshUrl = fx.host.ledger.listDecisions({ commandScope: urlTask.taskRef, status: "open" });
      assert.equal(freshUrl.length, 1);
      assert.equal((freshUrl[0]!.details as Record<string, unknown>).remoteUrl, pathToFileURL(otherRemote).href);
    } finally {
      git(project.repoPath, "remote", "set-url", "origin", uri);
    }
    // The fresh decision pins the other remote; cancel the task so it does not linger.
    await fx.request("POST", `/api/tasks/${encodeURIComponent(urlTask.taskRef)}/cancel`, 200, {});

    // 3. Remote branch drift: someone else pushed an unrelated commit to the task branch.
    const driftTask = await runTask(fx, project, prompts.branchDrift);
    const driftDecision = openDecision(fx, driftTask, "merge");
    const foreign = pushToRemote(ws.root, remote, driftTask.branch, "main", { "foreign.txt": "someone else\n" });
    const pushesBeforeDrift = forge.pushes.length;
    const branchStale = await resolve(fx, driftDecision, "approve", 409);
    assert.equal(branchStale.body.code, "stale_decision");
    assert.equal(fx.host.ledger.getDecision(driftDecision.ref)?.status, "cancelled");
    assert.deepEqual(fx.host.ledger.getDecision(driftDecision.ref)?.resolution, { cancelled: true, reason: "candidate_changed" });
    assert.equal(forge.pushes.length, pushesBeforeDrift, "the drifted remote branch is never overwritten");
    assert.equal(branchHead(remote, driftTask.branch), foreign);
    assert.equal(fx.host.getTask(driftTask.taskRef)?.status, "waiting_owner");
    assert.equal(fx.host.getTask(driftTask.taskRef)?.deliveryResult, null);

    // 4. Remote base drift: the remote default branch moved past the decision's base.
    const baseTask = await runTask(fx, project, prompts.baseDrift);
    const baseDecision = openDecision(fx, baseTask, "merge");
    const movedBase = pushToRemote(ws.root, remote, "main", "main", { "upstream.txt": UPSTREAM });
    const pushesBeforeBase = forge.pushes.length;
    const baseStale = await resolve(fx, baseDecision, "approve", 409);
    assert.equal(baseStale.body.code, "stale_decision");
    assert.equal(baseStale.body.newBaseCommit, movedBase);
    assert.equal(fx.host.ledger.getDecision(baseDecision.ref)?.status, "cancelled");
    assert.deepEqual(fx.host.ledger.getDecision(baseDecision.ref)?.resolution, { cancelled: true, reason: "base_moved" });
    assert.equal(forge.pushes.length, pushesBeforeBase);
    assert.throws(() => branchHead(remote, baseTask.branch), "the task branch was not pushed");
  });

  test("SHA-256 repositories deliver checked PR and push candidates; a push-denied grant refuses first", { timeout: 60_000 }, async (t) => {
    const ws = workspace(t);
    const remote = initSha256Remote(ws.root);
    const uri = pathToFileURL(remote).href;
    const forge = new MockForge({ performRealGitPush: true });
    const prPrompt = "SHA-256 pull request";
    const pushPrompt = "SHA-256 push";
    const fx = await ws.open(editModel({
      [prPrompt]: { "app.txt": CANDIDATE },
      [pushPrompt]: { "app.txt": "push candidate\n" },
    }), { forge });

    const prProject = await register(fx, uri, {
      name: "SHA-256 PR", sourceType: "git_url", deliveryMode: "pr", checkCommand: "grep -qx 'candidate app' app.txt",
      forge: { kind: "mock", owner: "org", repo: "app256", remoteName: "origin" },
      grants: { remotePush: true, openPr: true },
    });
    assert.equal(prProject.objectFormat, "sha256");
    const prTask = await runTask(fx, prProject, prPrompt);
    assert.match(prTask.headCommit, /^[0-9a-f]{64}$/, "SHA-256 candidate commit");
    assert.match(prTask.baseCommit, /^[0-9a-f]{64}$/);
    const [prCheck] = fx.host.listTaskChecks(prTask.taskRef);
    assert.equal(prCheck?.status, "passed");
    assert.equal(prCheck.candidateCommit, prTask.headCommit);
    const prDecision = openDecision(fx, prTask, "merge");
    assert.equal(prDecision.details.checkId, prCheck.checkId);
    const prDone = await resolve(fx, prDecision);
    assert.equal(prDone.body.task.status, "completed");
    const pr = prDone.body.task.deliveryResult;
    assert.equal(pr?.kind, "pr");
    assert.equal(pr.candidateCommit, prTask.headCommit);
    assert.equal(pr.prUrl, "https://mock.forge/org/app256/pull/1");
    assert.equal(branchHead(remote, prTask.branch), prTask.headCommit);
    assert.equal(branchHead(remote), prTask.baseCommit);

    const pushProject = await register(fx, uri, {
      name: "SHA-256 push", sourceType: "git_url", deliveryMode: "push", checkCommand: "grep -qx 'push candidate' app.txt",
      forge: { kind: "mock", owner: "org", repo: "app256", remoteName: "origin" },
      grants: { remotePush: false, openPr: false },
    });
    assert.equal(pushProject.objectFormat, "sha256");
    const pushTask = await runTask(fx, pushProject, pushPrompt);
    assert.match(pushTask.headCommit, /^[0-9a-f]{64}$/);
    const pushDecision = openDecision(fx, pushTask, "merge");
    assert.equal(pushDecision.details.targetBranch, pushTask.branch);
    const pushesBefore = forge.pushes.length;

    const denied = await resolve(fx, pushDecision, "approve", 403);
    assert.equal(denied.body.code, "grant_denied");
    assert.match(denied.body.error ?? "", /remotePush/);
    assert.equal(fx.host.ledger.getDecision(pushDecision.ref)?.status, "open");
    assert.equal(fx.host.getTask(pushTask.taskRef)?.status, "waiting_owner");
    assert.equal(fx.host.getTask(pushTask.taskRef)?.deliveryResult, null);
    assert.equal(forge.pushes.length, pushesBefore, "no push without the remotePush grant");
    assert.throws(() => branchHead(remote, pushTask.branch));

    await fx.request("PATCH", `/api/projects/${pushProject.projectRef}`, 200, { grants: { remotePush: true, openPr: false } });
    const pushed = await resolve(fx, pushDecision);
    assert.equal(pushed.body.task.status, "completed");
    const push = pushed.body.task.deliveryResult;
    assert.equal(push?.kind, "push");
    assert.equal(push.pushedCommit, pushTask.headCommit);
    assert.equal(push.remoteBranch, pushTask.branch);
    assert.equal(branchHead(remote, pushTask.branch), pushTask.headCommit);
    assert.equal(git(remote, "rev-parse", "--show-object-format"), "sha256");
    assert.equal(forge.pullRequests.length, 1);
  });
});
