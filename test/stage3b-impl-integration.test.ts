import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { contentText, type Message } from "@earendil-works/pi-ai";
import { NeulHost, type NeulHostOptions } from "../src/host/runtime.ts";
import type { ScriptedModelCallContext, ScriptedModelHandler, ScriptedToolCall } from "../src/host/scripted-model.ts";
import { startHostServer } from "../src/host/server.ts";
import type {
  DelegateResult,
  DelegationServiceV1,
  GitObjectFormat,
  IntegrateImplResult,
  TaskRecord,
} from "../src/kernel/index.ts";

const testTimeout = { timeout: 30_000 };
const barrierTimeout = 8_000;
const formats = ["sha1", "sha256"] as const;
const initialApp = Array.from({ length: 25 }, (_, index) => `line ${index + 1}\n`).join("");

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", [
    "-c", "core.hooksPath=/dev/null", "-c", "user.name=Stage 3B Test",
    "-c", "user.email=test@example.test", ...args,
  ], {
    cwd, encoding: "utf8", timeout: 5_000, stdio: "pipe",
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  }).trim();
}

function createSampleGitRepo(root: string, objectFormat: GitObjectFormat, files: Record<string, string>) {
  const source = path.join(root, "source");
  fs.mkdirSync(source);
  git(source, "init", "--initial-branch=main", `--object-format=${objectFormat}`);
  for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(source, name), content);
  git(source, "add", "-A");
  git(source, "commit", "-m", "Fixture base");
  return { source, initial: git(source, "rev-parse", "HEAD") };
}

async function bounded<T>(promise: Promise<T>, description: string) {
  const timeout = new AbortController();
  try {
    return await Promise.race([
      promise,
      delay(barrierTimeout, undefined, { signal: timeout.signal }).then(() => {
        throw new Error(`Timed out waiting for ${description}`);
      }),
    ]);
  } finally {
    timeout.abort();
  }
}

async function until(predicate: () => boolean, description: string) {
  const end = Date.now() + barrierTimeout;
  while (!predicate()) {
    assert.ok(Date.now() < end, `Timed out waiting for ${description}`);
    await delay(15);
  }
}

async function fixture(t: TestContext, handler: ScriptedModelHandler, options: Partial<NeulHostOptions> = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "neul-stage3b-")));
  const cwd = path.join(root, "home");
  fs.mkdirSync(cwd);
  const hostOptions = { cwd, stateDir: path.join(root, "state"), shellCancelGraceMs: 100, ...options };
  let host: NeulHost;
  let server: Awaited<ReturnType<typeof startHostServer>> | undefined;
  const releaseOnClose: (() => void)[] = [];
  t.after(async () => {
    for (const release of releaseOnClose) release();
    try {
      await server?.close();
    } finally {
      try {
        await host?.close();
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    }
  });
  host = await NeulHost.open({ ...hostOptions, scriptedHandler: handler });
  return {
    root,
    get host() { return host; },
    async restart(scriptedHandler: ScriptedModelHandler) {
      await host.close();
      host = await NeulHost.open({ ...hostOptions, scriptedHandler });
    },
    barrier(description: string) {
      const entered = Promise.withResolvers<void>();
      const released = Promise.withResolvers<void>();
      releaseOnClose.push(released.resolve);
      return {
        entered: () => bounded(entered.promise, description),
        release: () => released.resolve(),
        async hold() {
          entered.resolve();
          await bounded(released.promise, `release of ${description}`);
        },
      };
    },
    async project(format: GitObjectFormat = "sha1", files: Record<string, string> = { "app.txt": initialApp }) {
      const repo = createSampleGitRepo(root, format, files);
      const project = await host.projects.registerProject({
        name: "Stage 3B fixture", sourceType: "server_path", sourceUri: repo.source, deliveryMode: "local_merge",
      });
      assert.equal(project.headCommit, repo.initial);
      assert.equal(project.objectFormat, format);
      return { ...repo, project };
    },
    async putImplLimit(maxConcurrentImplPerTask: number) {
      server = await startHostServer(host, { insecureNoAuth: true });
      const response = await fetch(server.url + "/api/settings/defaults", {
        method: "PUT",
        headers: { origin: server.url, "content-type": "application/json" },
        body: JSON.stringify({ maxConcurrentImplPerTask }),
        signal: AbortSignal.timeout(5_000),
      });
      const body = await response.json();
      assert.equal(response.status, 200, JSON.stringify(body));
      assert.equal(body.settings.maxConcurrentImplPerTask, maxConcurrentImplPerTask);
    },
  };
}

function tool(name: string, args: Record<string, unknown>): ScriptedToolCall {
  return { name, arguments: args };
}

function write(file: string, content: string) {
  return tool("write", { path: file, content });
}

function edit(file: string, oldText: string, newText: string) {
  return tool("edit", { path: file, edits: [{ oldText, newText }] });
}

function unit(label: string) {
  return { role: "impl" as const, instruction: label, label };
}

function delegate(...labels: string[]) {
  return tool("delegate", { units: labels.map(unit) });
}

function modelTurn(ctx: ScriptedModelCallContext) {
  const messages = ctx.messages as readonly Message[];
  const prompt = ctx.systemPrompt ?? "";
  const role = [...prompt.matchAll(/"role":\s*"(lead|impl)"/g)].at(-1)?.[1];
  const taskRef = prompt.match(/^Task ref: (task:[\w-]+)$/m)?.[1];
  assert.ok(role && taskRef, prompt);
  const label = prompt.match(/^Label: (.+)$/m)?.[1];
  const input = messages.findLast((message) => message.role === "user");
  const results = messages.filter((message) => message.role === "toolResult");
  return { role, taskRef, label, input: input ? contentText(input.content) : "", results, round: results.length };
}

function toolOutput<T>(result: Extract<Message, { role: "toolResult" }>): T {
  assert.equal(result.isError, false, contentText(result.content));
  return JSON.parse(contentText(result.content)) as T;
}

function assignments(result: Extract<Message, { role: "toolResult" }>) {
  const output = toolOutput<DelegateResult>(result);
  assert.equal(output.kind, "completed");
  return output.results;
}

async function startTask(host: NeulHost, projectRef: string, prompt: string) {
  const result = await host.createTask({ projectRef, title: prompt, prompt });
  assert.equal(result.kind, "created");
  return result.task.taskRef;
}

function taskWorktree(host: NeulHost, taskRef: string) {
  const task = host.getTask(taskRef);
  assert.ok(task?.branch && task.worktreePath);
  assert.equal(task.branch, `neul/task/${taskRef.slice("task:".length)}`);
  return { ...task, branch: task.branch, worktreePath: task.worktreePath };
}

function implWorker(host: NeulHost, taskRef: string, label: string) {
  const worker = host.ledger.listWorkerSessions({ scope: taskRef, role: "impl" }).find((row) => row.label === label);
  assert.ok(worker);
  return worker;
}

function implWorktree(host: NeulHost, taskRef: string, label: string) {
  const worker = implWorker(host, taskRef, label);
  assert.ok(worker.branch && worker.worktreePath && worker.baseCommit);
  assert.equal(worker.branch, `neul/${taskRef.slice("task:".length)}/${worker.workerRef.slice("worker:".length)}`);
  return { ...worker, branch: worker.branch, worktreePath: worker.worktreePath, baseCommit: worker.baseCommit };
}

async function taskIdle(host: NeulHost, taskRef: string, status: TaskRecord["status"]) {
  await bounded(host.waitForTaskIdle(taskRef), `task ${taskRef} to settle`);
  const task = taskWorktree(host, taskRef);
  assert.equal(task.status, status, task.error ?? JSON.stringify(task));
  return task;
}

async function approveMerge(host: NeulHost, taskRef: string) {
  await taskIdle(host, taskRef, "waiting_owner");
  const [decision, ...extra] = host.ledger.listDecisions({ commandScope: taskRef, status: "open" });
  assert.ok(decision);
  assert.deepEqual(extra, []);
  assert.equal(decision.kind, "unchecked_merge");
  assert.equal(decision.subjectRef, taskRef);
  const approved = await host.resolveDecision(decision.ref, { action: "approve" });
  assert.equal(approved.decision.status, "resolved");
  assert.ok("task" in approved);
  assert.equal(approved.task.status, "completed");
  assert.equal(approved.task.deliveryResult?.kind, "local_merge");
  return approved.task.deliveryResult;
}

function branchHead(repo: string, branch: string) {
  return git(repo, "rev-parse", `refs/heads/${branch}`);
}

function readFile(cwd: string, file: string) {
  return fs.readFileSync(path.join(cwd, file), "utf8");
}

function worktrees(repo: string) {
  return git(repo, "worktree", "list", "--porcelain").split("\n")
    .flatMap((line) => line.startsWith("worktree ") ? [line.slice("worktree ".length)] : []);
}

test("parallel tasks edit separate worktrees and deliver cleanly to the same project", testTimeout, async (t) => {
  const fx = await fixture(t, async (ctx) => {
    const { role, input, round, results } = modelTurn(ctx);
    assert.equal(role, "lead");
    const name = input.includes("first task") ? "first" : "second";
    if (round === 0) return { toolCalls: [write(`${name}.txt`, `${name} task\n`)] };
    assert.equal(results[0].isError, false);
    await edited[name].hold();
    return { text: `${name} finished` };
  });
  const edited = { first: fx.barrier("first task edit"), second: fx.barrier("second task edit") };
  const { project, initial, source } = await fx.project();
  const [firstRef, secondRef] = await Promise.all([
    startTask(fx.host, project.projectRef, "Run the first task"),
    startTask(fx.host, project.projectRef, "Run the second task"),
  ]);
  await Promise.all([edited.first.entered(), edited.second.entered()]);
  const first = taskWorktree(fx.host, firstRef);
  const second = taskWorktree(fx.host, secondRef);
  assert.equal(first.status, "running");
  assert.equal(second.status, "running");
  assert.notEqual(first.branch, second.branch);
  assert.notEqual(first.worktreePath, second.worktreePath);
  assert.equal(readFile(first.worktreePath, "first.txt"), "first task\n");
  assert.equal(readFile(second.worktreePath, "second.txt"), "second task\n");
  assert.equal(fs.existsSync(path.join(first.worktreePath, "second.txt")), false);
  assert.equal(fs.existsSync(path.join(second.worktreePath, "first.txt")), false);
  assert.equal(branchHead(project.repoPath, "main"), initial);

  edited.first.release();
  const firstMerge = await approveMerge(fx.host, firstRef);
  assert.equal(branchHead(project.repoPath, "main"), firstMerge.mergedCommit);
  assert.equal(git(project.repoPath, "ls-tree", "--name-only", "main"), "app.txt\nfirst.txt");
  edited.second.release();
  const secondMerge = await approveMerge(fx.host, secondRef);
  assert.deepEqual(git(project.repoPath, "rev-parse", "main^1", "main^2").split("\n"),
    [firstMerge.mergedCommit, secondMerge.candidateCommit]);
  assert.equal(git(project.repoPath, "show", "main:first.txt"), "first task");
  assert.equal(git(project.repoPath, "show", "main:second.txt"), "second task");
  assert.deepEqual(worktrees(project.repoPath), [project.repoPath]);
  assert.equal(git(source, "rev-parse", "HEAD"), initial);
  assert.equal(git(source, "status", "--porcelain"), "");
});

for (const format of formats) {
  test(`parallel impl workers honor the cap and integrate in answer sequence in ${format}`, testTimeout, async (t) => {
    const labels = ["u1", "u2", "u3"] as const;
    let active = 0;
    let maxActive = 0;
    let returned = false;
    const entered: string[] = [];
    const finished: string[] = [];
    const fx = await fixture(t, async (ctx) => {
      const { role, taskRef, label, round, results } = modelTurn(ctx);
      if (role === "impl") {
        const name = labels.find((item) => item === label);
        assert.ok(name);
        if (round === 0) {
          entered.push(name);
          maxActive = Math.max(maxActive, ++active);
          return { toolCalls: [write(`${name}.txt`, `${name} implementation\n`)] };
        }
        assert.equal(results[0].isError, false);
        try {
          await edited[name].hold();
          finished.push(name);
          return { text: `${name} answered` };
        } finally {
          active--;
        }
      }
      if (round === 0) return { toolCalls: [delegate(...labels)] };
      const task = taskWorktree(fx.host, taskRef);
      const workers = labels.map((name) => implWorktree(fx.host, taskRef, name));
      assert.deepEqual(assignments(results[0]).map(({ workerRef, status, integrationStatus, commit }) =>
        [workerRef, status, integrationStatus, commit]), workers.map((worker) =>
        [worker.workerRef, "answered", "integrated", worker.headCommit]));
      const hash = format === "sha1" ? /^[0-9a-f]{40}$/ : /^[0-9a-f]{64}$/;
      assert.equal(task.peakConcurrentImpl, 2);
      assert.deepEqual(workers.map(({ answerSeq }) => answerSeq), [2, 1, 3]);
      assert.match(task.headCommit ?? "", hash);
      for (const [index, worker] of workers.entries()) {
        assert.match(worker.baseCommit, hash);
        assert.match(worker.headCommit ?? "", hash);
        assert.equal(branchHead(project.repoPath, worker.branch), worker.headCommit);
        assert.equal(fs.existsSync(worker.worktreePath), false);
        assert.equal(readFile(task.worktreePath, `${labels[index]}.txt`), `${labels[index]} implementation\n`);
      }
      assert.deepEqual(worktrees(project.repoPath), [project.repoPath, task.worktreePath]);
      assert.equal(git(task.worktreePath, "status", "--porcelain"), "");
      const [u1, u2, u3] = workers;
      const [head, u1Merge, first] = git(task.worktreePath, "log", "--first-parent", "-3", "--format=%H").split("\n");
      assert.equal(head, task.headCommit);
      assert.equal(first, u2.headCommit);
      assert.equal(git(project.repoPath, "rev-parse", `${u1Merge}^2`), u1.headCommit);
      assert.equal(git(project.repoPath, "rev-parse", `${head}^2`), u3.headCommit);
      returned = true;
      return { text: "All implementations integrated" };
    });
    const edited = { u1: fx.barrier("u1 edit"), u2: fx.barrier("u2 edit"), u3: fx.barrier("u3 edit") };
    await fx.putImplLimit(2);
    const { project, initial } = await fx.project(format);
    const taskRef = await startTask(fx.host, project.projectRef, "Coordinate three implementations");
    await Promise.all([edited.u1.entered(), edited.u2.entered()]);
    const task = taskWorktree(fx.host, taskRef);
    const u1 = implWorktree(fx.host, taskRef, "u1");
    const u2 = implWorktree(fx.host, taskRef, "u2");
    assert.equal(active, 2);
    assert.deepEqual([...entered].sort(), ["u1", "u2"]);
    assert.equal(implWorker(fx.host, taskRef, "u3").worktreePath, null);
    assert.equal(new Set([task.worktreePath, u1.worktreePath, u2.worktreePath]).size, 3);
    assert.equal(u1.baseCommit, initial);
    assert.equal(u2.baseCommit, initial);
    for (const [worker, other] of [[u1, u2], [u2, u1]]) {
      assert.equal(worker.status, "running");
      assert.equal(readFile(worker.worktreePath, `${worker.label}.txt`), `${worker.label} implementation\n`);
      assert.equal(fs.existsSync(path.join(worker.worktreePath, `${other.label}.txt`)), false);
    }
    assert.equal(git(task.worktreePath, "status", "--porcelain"), "");

    edited.u2.release();
    await edited.u3.entered();
    const integratedU2 = implWorktree(fx.host, taskRef, "u2");
    assert.equal(integratedU2.answerSeq, 1);
    assert.equal(integratedU2.integrationStatus, "integrated");
    assert.equal(fs.existsSync(u2.worktreePath), false);
    assert.equal(branchHead(project.repoPath, u2.branch), integratedU2.headCommit);
    assert.equal(implWorker(fx.host, taskRef, "u1").answerSeq, null);
    assert.equal(implWorker(fx.host, taskRef, "u3").baseCommit, integratedU2.headCommit);
    assert.deepEqual(finished, ["u2"]);
    assert.equal(active, 2);
    edited.u1.release();
    await until(() => implWorker(fx.host, taskRef, "u1").integrationStatus === "integrated", "u1 integration");
    edited.u3.release();
    await taskIdle(fx.host, taskRef, "waiting_owner");
    assert.equal(returned, true);
    assert.deepEqual(finished, ["u2", "u1", "u3"]);
    assert.equal(maxActive, 2);
    assert.equal(active, 0);
  });
}

function installGitProbes(root: string, repo: string) {
  const markers = path.join(root, "git-markers");
  fs.mkdirSync(markers);
  function installHooks(directory: string, label: string) {
    fs.mkdirSync(directory, { recursive: true });
    for (const name of ["pre-commit", "post-commit", "post-merge"]) {
      fs.writeFileSync(path.join(directory, name), `#!/bin/sh\ntouch "${markers}/${label}-${name}"\nexit 1\n`, { mode: 0o755 });
    }
  }
  const bareHooks = path.join(repo, "hooks");
  installHooks(bareHooks, "bare");
  git(repo, "config", "core.hooksPath", bareHooks);
  git(repo, "config", "merge.probe.driver", `touch "${markers}/merge-driver"; exit 1`);
  for (const filter of ["clean", "smudge"]) {
    git(repo, "config", `filter.probe.${filter}`, `touch "${markers}/${filter}"; cat`);
  }
  git(repo, "config", "filter.probe.required", "true");
  fs.writeFileSync(path.join(repo, "info", "attributes"), "app.txt merge=probe filter=probe\n");

  // Git expects core.bare to be per-worktree when worktree-specific config is enabled.
  git(repo, "config", "extensions.worktreeConfig", "true");
  git(repo, "config", "--worktree", "core.bare", "true");
  git(repo, "config", "--unset", "core.bare");
  return {
    installWorktreeHooks(worktree: string, label: string) {
      const hooks = path.join(git(worktree, "rev-parse", "--absolute-git-dir"), "probe-hooks");
      installHooks(hooks, label);
      git(worktree, "config", "--worktree", "core.hooksPath", hooks);
      assert.equal(git(worktree, "config", "--worktree", "--get", "core.hooksPath"), hooks);
    },
    assertUnused() {
      assert.deepEqual(fs.readdirSync(markers), []);
    },
  };
}

test("a conflicting impl is retained for manual integration and Git hooks, drivers and filters stay inactive", testTimeout, async (t) => {
  const winnerText = initialApp.replace("line 1\n", "winner\n");
  const loserText = initialApp.replace("line 1\n", "loser\n").replace("line 25\n", "additional change\n");
  const repairedText = loserText.replace("loser\n", "winner\n");
  let winnerHead: string;
  let repaired = false;
  const fx = await fixture(t, async (ctx) => {
    const { role, taskRef, label, round, results } = modelTurn(ctx);
    const task = taskWorktree(fx.host, taskRef);
    if (role === "impl") {
      assert.ok(label === "winner" || label === "loser");
      const worker = implWorktree(fx.host, taskRef, label);
      if (round === 0) {
        probes.installWorktreeHooks(worker.worktreePath, label);
        return { toolCalls: [write("app.txt", label === "winner" ? winnerText : loserText)] };
      }
      assert.equal(results[0].isError, false);
      await edited[label].hold();
      return { text: `${label} answered` };
    }
    if (round === 0) {
      probes.installWorktreeHooks(task.worktreePath, "lead");
      return { toolCalls: [delegate("winner", "loser")] };
    }
    const winner = implWorktree(fx.host, taskRef, "winner");
    const loser = implWorktree(fx.host, taskRef, "loser");
    if (round === 1) {
      assert.deepEqual(assignments(results[0]).map(({ workerRef, status, integrationStatus, conflictingFiles, commit }) =>
        [workerRef, status, integrationStatus, conflictingFiles, commit]), [
        [winner.workerRef, "answered", "integrated", [], winner.headCommit],
        [loser.workerRef, "answered", "not_integrated", ["app.txt"], loser.headCommit],
      ]);
      assert.equal(loser.status, "answered");
      assert.equal(loser.integrationStatus, "not_integrated");
      assert.deepEqual(loser.conflictFiles, ["app.txt"]);
      assert.ok(loser.headCommit);
      assert.notEqual(loser.headCommit, winnerHead);
      assert.equal(branchHead(project.repoPath, loser.branch), loser.headCommit);
      assert.equal(readFile(loser.worktreePath, "app.txt"), loserText);
      assert.equal(fs.existsSync(winner.worktreePath), false);
      assert.equal(task.headCommit, winnerHead);
      assert.equal(branchHead(project.repoPath, task.branch), winnerHead);
      assert.equal(readFile(task.worktreePath, "app.txt"), winnerText);
      assert.equal(git(task.worktreePath, "write-tree"), git(project.repoPath, "rev-parse", `${winnerHead}^{tree}`));
      assert.deepEqual(worktrees(project.repoPath), [project.repoPath, task.worktreePath, loser.worktreePath]);
      probes.assertUnused();

      // Repair the retained impl checkout, then let the real orchestration tool commit and integrate it.
      fs.writeFileSync(path.join(loser.worktreePath, "app.txt"), repairedText);
      return { toolCalls: [tool("integrate_impl", { workerRef: loser.workerRef })] };
    }
    assert.equal(loser.integrationStatus, "integrated");
    assert.equal(loser.conflictFiles, null);
    assert.equal(fs.existsSync(loser.worktreePath), false);
    assert.equal(branchHead(project.repoPath, loser.branch), loser.headCommit);
    assert.equal(readFile(task.worktreePath, "app.txt"), repairedText);
    const integrated = toolOutput<IntegrateImplResult>(results[1]);
    assert.partialDeepStrictEqual(integrated, {
      ok: true, integrated: true, workerRef: loser.workerRef, conflictingFiles: [], mergedCommit: task.headCommit,
    });
    assert.deepEqual(git(project.repoPath, "rev-parse", `${task.headCommit}^1`, `${task.headCommit}^2`).split("\n"),
      [winnerHead, loser.headCommit]);
    probes.assertUnused();
    if (round === 2) return { toolCalls: [tool("integrate_impl", { workerRef: loser.workerRef })] };
    assert.partialDeepStrictEqual(toolOutput<IntegrateImplResult>(results[2]), {
      ok: true, integrated: true, workerRef: loser.workerRef, mergedCommit: integrated.mergedCommit,
      conflictingFiles: [], summary: "Already integrated into task branch.",
    });
    assert.equal(branchHead(project.repoPath, task.branch), integrated.mergedCommit);
    repaired = true;
    await finished.hold();
    return { text: "Both implementation changes reconciled" };
  });
  const edited = { winner: fx.barrier("winner edit"), loser: fx.barrier("loser edit") };
  const finished = fx.barrier("lead's idempotent integration");
  const { project, source } = await fx.project("sha1", {
    "app.txt": initialApp, ".gitattributes": "app.txt merge=probe filter=probe\n",
  });
  const probes = installGitProbes(fx.root, project.repoPath);
  fx.host.models.updateDefaults({ maxConcurrentImplPerTask: 2 });
  const taskRef = await startTask(fx.host, project.projectRef, "Reconcile competing edits");
  await Promise.all([edited.winner.entered(), edited.loser.entered()]);
  const winner = implWorktree(fx.host, taskRef, "winner");
  const loser = implWorktree(fx.host, taskRef, "loser");
  assert.equal(winner.baseCommit, loser.baseCommit);
  edited.winner.release();
  await until(() => !fs.existsSync(winner.worktreePath), "winner worktree cleanup");
  winnerHead = branchHead(project.repoPath, taskWorktree(fx.host, taskRef).branch);
  assert.equal(winnerHead, implWorker(fx.host, taskRef, "winner").headCommit);
  assert.equal(implWorker(fx.host, taskRef, "loser").status, "running");
  edited.loser.release();
  await finished.entered();
  assert.equal(repaired, true);

  fs.writeFileSync(path.join(source, "app.txt"), initialApp.replace("line 13\n", "upstream\n"));
  git(source, "commit", "-am", "Independent upstream edit through the same attributes");
  const upstream = git(source, "rev-parse", "HEAD");
  assert.equal((await fx.host.projects.syncProject(project.projectRef)).headCommit, upstream);
  finished.release();
  const delivery = await approveMerge(fx.host, taskRef);
  assert.equal(branchHead(project.repoPath, "main"), delivery.mergedCommit);
  assert.deepEqual(git(project.repoPath, "rev-parse", "main^1", "main^2").split("\n"), [upstream, delivery.candidateCommit]);
  assert.equal(git(project.repoPath, "show", "main:app.txt"), repairedText.replace("line 13\n", "upstream\n").trim());
  probes.assertUnused();
  assert.deepEqual(worktrees(project.repoPath), [project.repoPath]);
});

async function fixtureWithDelegation(t: TestContext, handler: ScriptedModelHandler) {
  let service: DelegationServiceV1;
  const fx = await fixture(t, handler, {
    extraPlugins: [{
      manifest: {
        name: "test-delegation-client", contractVersion: 1, privacyTier: "private",
        capabilities: [], requires: ["delegation@1"],
      },
      register(ctx) { service = ctx.getService<DelegationServiceV1>("delegation@1"); },
    }],
  });
  return Object.assign(fx, {
    // A regular delegate tool call waits for all units. Start the same service from the fixture
    // so the lead can issue a real model tool call or finish while the impl assignment is active.
    delegateWhileLeadRuns(taskRef: string, label: string) {
      const task = taskWorktree(fx.host, taskRef);
      assert.ok(task.conversationId !== null);
      return service.delegate({
        callerConversationId: task.conversationId, callerToolCallId: `test-${label}`,
        callerRole: "lead", callerScope: taskRef, units: [unit(label)],
      });
    },
  });
}

test("the live task lead cannot write, edit, run bash or integrate while an impl is running", testTimeout, async (t) => {
  let inFlight: Promise<DelegateResult>;
  let resumedWrites = false;
  const fx = await fixtureWithDelegation(t, async (ctx) => {
    const { role, taskRef, round, results } = modelTurn(ctx);
    const task = taskWorktree(fx.host, taskRef);
    if (role === "impl") {
      if (round === 0) {
        return { toolCalls: [
          write(path.join(task.worktreePath, "outside.txt"), "out of bounds\n"),
          edit(path.join(task.worktreePath, "app.txt"), "line 1\n", "out of bounds\n"),
        ] };
      }
      if (round === 2) {
        for (const result of results) {
          assert.equal(result.isError, true);
          assert.match(contentText(result.content), /outside allowed boundary/i);
        }
        return { toolCalls: [write("impl.txt", "worker edit in bounds\n")] };
      }
      assert.equal(results[2].isError, false);
      await workerEdited.hold();
      return { text: "Isolated edit finished" };
    }
    if (round === 0) {
      inFlight = fx.delegateWhileLeadRuns(taskRef, "isolated");
      await workerEdited.entered();
      const { workerRef } = implWorktree(fx.host, taskRef, "isolated");
      return { toolCalls: [
        write("lead.txt", "blocked\n"),
        edit("app.txt", "line 1\n", "blocked\n"),
        tool("bash", { command: "printf 'blocked\\n' > shell.txt", timeout: 2 }),
        tool("integrate_impl", { workerRef }),
      ] };
    }
    if (round === 4) {
      const byTool = new Map(results.map((result) => [result.toolName, result]));
      for (const name of ["write", "edit", "bash"]) {
        const result = byTool.get(name);
        assert.equal(result?.isError, true);
        assert.match(contentText(result!.content), /while an impl worker is running/i);
      }
      const integration = byTool.get("integrate_impl");
      assert.equal(integration?.isError, true);
      assert.match(contentText(integration!.content), /wait for all impl workers to finish/i);
      for (const name of ["lead.txt", "shell.txt", "outside.txt", "impl.txt"]) {
        assert.equal(fs.existsSync(path.join(task.worktreePath, name)), false, name);
      }
      assert.equal(readFile(task.worktreePath, "app.txt"), initialApp);
      workerEdited.release();
      const output = await bounded(inFlight, "implementation to finish and integrate");
      assert.equal(output.kind, "completed");
      assert.equal(output.results[0].integrationStatus, "integrated");
      assert.equal(readFile(task.worktreePath, "impl.txt"), "worker edit in bounds\n");
      return { toolCalls: [
        write("lead.txt", "lead write\n"),
        edit("app.txt", "line 1\n", "lead edit\n"),
        tool("bash", { command: "printf 'lead bash\\n' > shell.txt", timeout: 2 }),
      ] };
    }
    assert.equal(round, 7);
    assert.ok(results.slice(4).every(({ isError }) => !isError));
    assert.equal(readFile(task.worktreePath, "lead.txt"), "lead write\n");
    assert.equal(readFile(task.worktreePath, "app.txt"), initialApp.replace("line 1\n", "lead edit\n"));
    assert.equal(readFile(task.worktreePath, "shell.txt"), "lead bash\n");
    resumedWrites = true;
    return { text: "Lead worktree unlocked" };
  });
  const workerEdited = fx.barrier("worker to write in its own worktree");
  const { project } = await fx.project();
  const taskRef = await startTask(fx.host, project.projectRef, "Keep lead writes isolated from an active implementation");
  await taskIdle(fx.host, taskRef, "waiting_owner");
  assert.equal(resumedWrites, true);
  const denials = fx.host.ledger.listEvents({ ref: taskRef, type: "tool.denied" })
    .map(({ data }) => data as { reason: string; tool: string });
  assert.equal(denials.filter(({ reason }) => reason.includes("outside allowed boundary")).length, 2);
  assert.deepEqual(denials.filter(({ reason }) => reason.includes("while an impl worker is running"))
    .map(({ tool }) => tool).sort(), ["bash", "edit", "write"]);
});

for (const checkpoint of ["before ref update", "after ref update"] as const) {
  test(`restart reconciles one impl merge and syncs the task worktree ${checkpoint}`, testTimeout, async (t) => {
    const fx = await fixture(t, async () => {
      await leadStarted.hold();
      return { text: "Paused at the fixture checkpoint" };
    });
    const leadStarted = fx.barrier("lead to start");
    const { project, initial } = await fx.project();
    const taskRef = await startTask(fx.host, project.projectRef, "Prepare integration recovery");
    await leadStarted.entered();
    const pausing = fx.host.pauseTask(taskRef);
    await until(() => fx.host.getTask(taskRef)?.status === "paused", "pause before crash fixture");
    leadStarted.release();
    await pausing;
    const task = await taskIdle(fx.host, taskRef, "paused");

    const worker = fx.host.ledger.getOrCreateWorkerSession({
      scope: taskRef, role: "impl", label: "recoverable", parentWorkerRef: task.workerSessionRef,
      privacyTier: task.privacyTier, status: "running",
    });
    const allocation = await fx.host.projects.allocateImplWorktree(project.projectRef, taskRef, worker.workerRef, task.branch);
    assert.equal(allocation.baseCommit, initial);
    fs.writeFileSync(path.join(allocation.worktreePath, "worker.txt"), "recover this edit\n");
    fs.writeFileSync(path.join(task.worktreePath, "lead.txt"), "preserve this edit\n");
    const { headCommit: implCommit } = await fx.host.projects.commitWorktreeChanges(allocation, "Impl change before crash");
    const { headCommit: taskParent } = await fx.host.projects.commitWorktreeChanges(task, "Independent lead change");
    assert.ok(implCommit && taskParent);
    const ledger = fx.host.ledger;
    ledger.updateTask(taskRef, { headCommit: taskParent });
    const command = { id: worker.workerRef, scope: taskRef, ref: worker.workerRef };
    ledger.recordCommand({ ...command, type: "worker.impl", payload: { instruction: "Write worker.txt" }, expectedVersion: null });
    ledger.markDispatched(command.scope, command.id, command.ref);
    assert.equal(ledger.assignNextWorkerAnswerSeq(taskRef, worker.workerRef).answerSeq, 1);
    ledger.updateWorkerSession(worker.workerRef, {
      status: "answered", integrationStatus: "waiting", summary: "Committed before interruption",
      branch: allocation.branch, worktreePath: allocation.worktreePath, baseCommit: allocation.baseCommit, headCommit: implCommit,
    });

    const ref = `refs/heads/${task.branch}`;
    const parentCount = Number(git(project.repoPath, "rev-list", "--count", "--first-parent", taskParent));
    let movedHead: string | undefined;
    if (checkpoint === "after ref update") {
      // Simulate the durable effects of merge-tree, commit-tree, and update-ref, before reset touches the index.
      const tree = git(project.repoPath, "merge-tree", "--write-tree", taskParent, implCommit);
      movedHead = git(project.repoPath, "commit-tree", tree, "-p", taskParent, "-p", implCommit, "-m", "Merge before crash");
      git(project.repoPath, "update-ref", ref, movedHead, taskParent);
    }
    assert.equal(branchHead(project.repoPath, task.branch), movedHead ?? taskParent);
    assert.equal(git(task.worktreePath, "write-tree"), git(project.repoPath, "rev-parse", `${taskParent}^{tree}`));
    assert.equal(fs.existsSync(path.join(task.worktreePath, "worker.txt")), false);
    assert.partialDeepStrictEqual(implWorker(fx.host, taskRef, "recoverable"), {
      status: "answered", answerSeq: 1, integrationStatus: "waiting", headCommit: implCommit,
    });

    const noModel: ScriptedModelHandler = () => assert.fail("reconciliation must not ask the model to replay");
    await fx.restart(noModel);
    const recovered = taskWorktree(fx.host, taskRef);
    const head = branchHead(project.repoPath, task.branch);
    if (movedHead) assert.equal(head, movedHead, "a recorded tree must not be merged a second time");
    assert.equal(recovered.headCommit, head);
    assert.equal(recovered.status, "paused");
    assert.deepEqual(git(project.repoPath, "rev-parse", `${head}^1`, `${head}^2`).split("\n"), [taskParent, implCommit]);
    assert.equal(Number(git(project.repoPath, "rev-list", "--count", "--first-parent", head)), parentCount + 1);
    assert.equal(git(project.repoPath, "rev-list", `${taskParent}..${head}`), `${head}\n${implCommit}`);
    assert.equal(git(task.worktreePath, "status", "--porcelain"), "");
    assert.equal(readFile(task.worktreePath, "worker.txt"), "recover this edit\n");
    assert.equal(readFile(task.worktreePath, "lead.txt"), "preserve this edit\n");
    assert.equal(fs.existsSync(allocation.worktreePath), false);
    assert.equal(branchHead(project.repoPath, allocation.branch), implCommit);
    assert.equal(fx.host.ledger.getCommand(command.scope, command.id)?.status, "completed");
    assert.partialDeepStrictEqual(implWorker(fx.host, taskRef, "recoverable"), {
      status: "answered", answerSeq: 1, integrationStatus: "integrated", headCommit: implCommit,
    });
    const integrated = () => fx.host.getTaskActivity(taskRef).filter(({ kind }) => kind === "impl_integrated");
    assert.equal(integrated().length, 1);
    assert.match(integrated()[0].message, movedHead ? /already integrated/i : /merged worker changes/i);
    assert.equal(fx.host.inProcessModelCalls, 0);

    await fx.restart(noModel);
    assert.equal(branchHead(project.repoPath, task.branch), head);
    assert.equal(integrated().length, 1);
    assert.equal(git(task.worktreePath, "status", "--porcelain"), "");
    assert.deepEqual(worktrees(project.repoPath), [project.repoPath, task.worktreePath]);
    assert.equal(fx.host.inProcessModelCalls, 0);
  });
}

const backgroundSleep = tool("bash", { command: "exec sleep 20", timeout: 25, background: true });

function runningShell(host: NeulHost, taskRef: string, label: string) {
  const worker = implWorktree(host, taskRef, label);
  const [job, ...extra] = host.listJobs({ scopeRef: taskRef, kind: "shell", status: "running" });
  assert.deepEqual(extra, []);
  assert.ok(job?.pid);
  assert.equal(job.originConversationId, worker.conversationId);
  assert.equal(job.cwd, worker.worktreePath);
  assert.doesNotThrow(() => process.kill(job.pid!, 0));
  return { ...job, pid: job.pid };
}

function assertWorkerStopped(host: NeulHost, taskRef: string, label: string) {
  const worker = implWorker(host, taskRef, label);
  assert.equal(worker.status, "cancelled");
  assert.equal(worker.integrationStatus, "not_integrated");
  assert.equal(worker.answerSeq, null);
  assert.equal(worker.headCommit, null);
  assert.equal(host.ledger.getCommand(taskRef, worker.workerRef)?.status, "failed");
}

function assertShellStopped(host: NeulHost, job: ReturnType<typeof runningShell>) {
  assert.equal(host.getJob(job.jobRef)?.status, "cancelled");
  assert.throws(() => process.kill(job.pid, 0), { code: "ESRCH" });
  assert.deepEqual(host.listJobs({ scopeRef: job.scopeRef, status: "running" }), []);
}

test("a finishing lead cancels an active impl and reaps its background shell", testTimeout, async (t) => {
  let delegated: Promise<DelegateResult>;
  const fx = await fixtureWithDelegation(t, async (ctx) => {
    const { role, taskRef, round, results } = modelTurn(ctx);
    if (role === "impl") {
      if (round === 0) return { toolCalls: [backgroundSleep] };
      assert.equal(results[0].isError, false);
      await workerRunning.hold();
      return { text: "Cancelled worker must not integrate" };
    }
    assert.equal(round, 0);
    delegated = fx.delegateWhileLeadRuns(taskRef, "discarded");
    await workerRunning.entered();
    await leadReady.hold();
    return { text: "Lead finished without implementation changes" };
  });
  const workerRunning = fx.barrier("impl with background shell");
  const leadReady = fx.barrier("lead to be ready to finish");
  const { project, initial } = await fx.project();
  const taskRef = await startTask(fx.host, project.projectRef, "Finish while an implementation is still running");
  await leadReady.entered();
  const job = runningShell(fx.host, taskRef, "discarded");
  leadReady.release();
  await until(() => implWorker(fx.host, taskRef, "discarded").status === "cancelled", "lead to cancel the impl");
  workerRunning.release();
  const task = await taskIdle(fx.host, taskRef, "completed");
  const output = await bounded(delegated!, "cancelled delegation to settle");
  assert.equal(output.kind, "completed");
  assert.partialDeepStrictEqual(output.results[0], { status: "cancelled", integrationStatus: "not_integrated" });
  assertWorkerStopped(fx.host, taskRef, "discarded");
  assertShellStopped(fx.host, job);
  assert.equal(branchHead(project.repoPath, task.branch), initial);
  assert.equal(fx.host.getTaskActivity(taskRef).some(({ kind }) => kind === "impl_integrated"), false);
});

for (const pauseFirst of [false, true]) {
  test(pauseFirst
    ? "pause preserves task and impl drafts, then cancel removes only clean worktrees until forced"
    : "cancelling a task with a running impl reaps its shell and removes clean worktrees", testTimeout, async (t) => {
    const fx = await fixture(t, async (ctx) => {
      const { role, label, round, results } = modelTurn(ctx);
      if (role === "lead") {
        const labels = pauseFirst ? ["clean", "dirty"] : ["clean"];
        return round === 0 ? { toolCalls: [delegate(...labels)] } : { text: "Assignment stopped" };
      }
      if (round === 0) {
        return { toolCalls: label === "clean" ? [backgroundSleep] : [write("impl-draft.txt", "uncommitted impl draft\n")] };
      }
      assert.equal(results[0].isError, false);
      assert.ok(label === "clean" || label === "dirty");
      await running[label].hold();
      return { text: "Stopped impl must not integrate" };
    });
    const running = { clean: fx.barrier("clean impl with shell"), dirty: fx.barrier("dirty impl with draft") };
    fx.host.models.updateDefaults({ maxConcurrentImplPerTask: 2 });
    const { project, initial } = await fx.project();
    const taskRef = await startTask(fx.host, project.projectRef, "Stop implementation work");
    await running.clean.entered();
    const task = taskWorktree(fx.host, taskRef);
    const clean = implWorktree(fx.host, taskRef, "clean");
    const job = runningShell(fx.host, taskRef, "clean");
    assert.equal(git(clean.worktreePath, "status", "--porcelain"), "");
    assert.equal(git(task.worktreePath, "status", "--porcelain"), "");

    if (pauseFirst) {
      await running.dirty.entered();
      const dirty = implWorktree(fx.host, taskRef, "dirty");
      // Create a draft in the real task checkout while the model's lead write tools are locked.
      fs.writeFileSync(path.join(task.worktreePath, "task-draft.txt"), "uncommitted task draft\n");
      const pause = fx.host.pauseTask(taskRef);
      await until(() => [clean, dirty].every(({ workerRef }) =>
        fx.host.ledger.getWorkerSession(workerRef)?.status === "cancelled"), "pause to stop both implementations");
      running.clean.release();
      running.dirty.release();
      assert.equal((await pause).status, "paused");
      await taskIdle(fx.host, taskRef, "paused");
      assertWorkerStopped(fx.host, taskRef, "clean");
      assertWorkerStopped(fx.host, taskRef, "dirty");
      assertShellStopped(fx.host, job);
      assert.equal(git(task.worktreePath, "status", "--porcelain"), "?? task-draft.txt");
      assert.equal(git(dirty.worktreePath, "status", "--porcelain"), "?? impl-draft.txt");
      assert.ok(worktrees(project.repoPath).includes(clean.worktreePath));

      const cancelled = await fx.host.cancelTask(taskRef);
      assert.equal(cancelled.status, "cancelled");
      assert.equal(cancelled.worktreeDirty, true);
      assert.equal(fs.existsSync(clean.worktreePath), false);
      assert.equal(readFile(task.worktreePath, "task-draft.txt"), "uncommitted task draft\n");
      assert.equal(readFile(dirty.worktreePath, "impl-draft.txt"), "uncommitted impl draft\n");
      assert.deepEqual(worktrees(project.repoPath).sort(), [project.repoPath, task.worktreePath, dirty.worktreePath].sort());
      const forced = await fx.host.cancelTask(taskRef, { forceWorktreeCleanup: true });
      assert.equal(forced.status, "cancelled");
      assert.equal(forced.worktreeDirty, false);
      assert.equal(fs.existsSync(dirty.worktreePath), false);
      assert.equal(branchHead(project.repoPath, dirty.branch), initial);
    } else {
      const cancel = fx.host.cancelTask(taskRef);
      await until(() => implWorker(fx.host, taskRef, "clean").status === "cancelled", "cancel to stop the implementation");
      running.clean.release();
      const cancelled = await cancel;
      assert.equal(cancelled.status, "cancelled");
      assert.equal(cancelled.worktreeDirty, false);
      assert.equal(fs.existsSync(clean.worktreePath), false);
      assertWorkerStopped(fx.host, taskRef, "clean");
      assertShellStopped(fx.host, job);
    }
    assert.equal(fs.existsSync(task.worktreePath), false);
    assert.deepEqual(worktrees(project.repoPath), [project.repoPath]);
    assert.deepEqual(fx.host.ledger.listWorkerSessions({ scope: taskRef, role: "impl", status: "running" }), []);
    assert.equal(branchHead(project.repoPath, task.branch), initial);
    assert.equal(branchHead(project.repoPath, clean.branch), initial);
    assert.equal(branchHead(project.repoPath, "main"), initial);
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Review regressions
// ---------------------------------------------------------------------------------------------------------------

function promptRole(ctx: ScriptedModelCallContext) {
  return [...(ctx.systemPrompt ?? "").matchAll(/"role":\s*"(\w+)"/g)].at(-1)?.[1];
}

const leadBackgroundShell = tool("bash", { command: "exec sleep 30", timeout: 35, background: true });
const backgroundResearcher = tool("delegate", { role: "researcher", instruction: "Research PAUSE-TOPIC.", background: true });

for (const mode of ["owner pause", "critic pause"] as const) {
  test(`${mode} cancels task-scoped shell jobs but keeps a background researcher job running`, testTimeout, async (t) => {
    const critic = mode === "critic pause";
    let leadCalls = 0;
    const fx = await fixture(t, async (ctx) => {
      const role = promptRole(ctx);
      if (role === "researcher") {
        await researcher.hold();
        return { text: "Research findings for PAUSE-TOPIC." };
      }
      if (role === "critic") {
        return { text: JSON.stringify({ action: "pause", message: "Stop looping", rationale: "Turn limit" }) };
      }
      assert.equal(role, "lead");
      const round = leadCalls++;
      if (round === 0) return { toolCalls: [leadBackgroundShell, backgroundResearcher] };
      if (critic) return { toolCalls: [tool("read", { path: "app.txt" })] };
      await leadHeld.hold();
      return { text: "Lead stopped" };
    });
    const researcher = fx.barrier("background researcher");
    const leadHeld = fx.barrier("lead after starting background work");
    if (critic) {
      await fx.host.updateRoleDefaults({ critic: { model: { provider: "faux", modelId: "scripted" }, reasoningEffort: "low" } });
      fx.host.models.updateDefaults({
        criticThresholds: { consecutiveToolFailures: 3, repeatedFileEditsWithoutCheck: 4, maxTurnsPerAssignment: 2 },
      });
    }
    const { project } = await fx.project();
    const taskRef = await startTask(fx.host, project.projectRef, `Start background work then ${mode}`);
    await researcher.entered();
    const task = taskWorktree(fx.host, taskRef);

    const shellJobs = () => fx.host.listJobs({ scopeRef: taskRef, kind: "shell" });
    const researcherJob = () => {
      const jobs = fx.host.listJobs({ kind: "researcher" }).filter((job) => job.originConversationId === task.conversationId);
      assert.equal(jobs.length, 1, "one researcher job started by the lead");
      return jobs[0]!;
    };
    await until(() => shellJobs().length === 1, "the lead's background shell job");
    const shell = shellJobs()[0]!;
    assert.equal(shell.status, "running");
    assert.ok(shell.pid);
    const shellPid = shell.pid;
    t.after(() => {
      try {
        process.kill(-shellPid, "SIGKILL");
      } catch {
        // already gone
      }
    });
    assert.equal(researcherJob().status, "running");
    const researcherWorker = researcherJob().workerRef!;
    assert.ok(researcherWorker);

    if (critic) {
      await until(() => fx.host.getTask(taskRef)?.status === "paused", "the critic to pause the task");
      await bounded(fx.host.waitForTaskIdle(taskRef), "the critic-paused task to settle");
      assert.ok(fx.host.getTaskActivity(taskRef).some(({ kind, data }) => kind === "paused" && data?.by === "critic"));
    } else {
      await leadHeld.entered();
      const pause = fx.host.pauseTask(taskRef);
      await until(() => fx.host.getJob(shell.jobRef)?.status === "cancelled", "pause to cancel the shell job");
      leadHeld.release();
      assert.equal((await bounded(pause, "pauseTask")).status, "paused");
      await taskIdle(fx.host, taskRef, "paused");
    }

    // The task-scoped shell job is gone…
    await until(() => fx.host.getJob(shell.jobRef)?.status === "cancelled", "the shell job to be cancelled");
    assert.equal(fx.host.getJob(shell.jobRef)?.metadata?.["reason"], critic ? "critic_paused" : "task_paused");
    await until(() => {
      try {
        process.kill(shellPid, 0);
        return false;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === "ESRCH";
      }
    }, "the shell process to exit");
    assert.deepEqual(fx.host.listJobs({ scopeRef: taskRef, kind: "shell", status: "running" }), []);

    // …while the background researcher keeps running and later completes once.
    assert.equal(researcherJob().status, "running", "pausing never cancels a background researcher job");
    assert.equal(fx.host.ledger.getWorkerSession(researcherWorker)?.status, "running");
    researcher.release();
    await until(() => researcherJob().status !== "running" && researcherJob().delivered, "the researcher job to finish");
    assert.equal(researcherJob().status, "completed", researcherJob().summary ?? "");
    assert.match(researcherJob().summary ?? "", /Research findings for PAUSE-TOPIC/);
    assert.equal(fx.host.ledger.getWorkerSession(researcherWorker)?.status, "answered");
    assert.equal(fx.host.getTask(taskRef)?.status, "paused");
  });
}

test("a no-change task completion keeps ignored files and the worktree; unowned worktree paths are never removed", testTimeout, async (t) => {
  const fx = await fixture(t, async (ctx) => {
    const { role, round, results } = modelTurn(ctx);
    assert.equal(role, "lead");
    if (round === 0) return { toolCalls: [write("build/cache.bin", "ignored build output\n"), write("debug.log", "ignored log\n")] };
    assert.ok(results.every((result) => !result.isError));
    return { text: "Only ignored files were produced" };
  });
  const { project, initial } = await fx.project("sha1", { "app.txt": initialApp, ".gitignore": "build/\n*.log\n" });
  const taskRef = await startTask(fx.host, project.projectRef, "Produce only ignored files");
  const task = await taskIdle(fx.host, taskRef, "completed");

  assert.partialDeepStrictEqual(task.deliveryResult, { kind: "none", reason: "no_changes" });
  assert.equal(task.worktreeDirty, true, "the worktree with ignored files is retained, not force-removed");
  assert.equal(readFile(task.worktreePath, "build/cache.bin"), "ignored build output\n");
  assert.equal(readFile(task.worktreePath, "debug.log"), "ignored log\n");
  assert.equal(git(task.worktreePath, "status", "--porcelain"), "", "only ignored files are present");
  assert.match(git(task.worktreePath, "status", "--porcelain", "--ignored"), /!! build\/[\s\S]*!! debug\.log/);
  assert.ok(fx.host.getTaskActivity(taskRef).some(({ kind }) => kind === "worktree_retained"));
  assert.ok(worktrees(project.repoPath).includes(task.worktreePath));
  assert.equal(branchHead(project.repoPath, task.branch), initial);
  assert.equal(branchHead(project.repoPath, "main"), initial);

  // A non-forced cleanup of the real worktree still refuses because of the ignored files.
  const allocation = { projectRef: project.projectRef, worktreePath: task.worktreePath, branch: task.branch };
  assert.deepEqual(await fx.host.projects.removeTaskWorktree(allocation, { force: false }),
    { removed: false, reason: "dirty_worktree" });
  assert.equal(readFile(task.worktreePath, "build/cache.bin"), "ignored build output\n");

  // Paths the project does not own are refused even with force.
  const managedRoot = path.dirname(task.worktreePath);
  const outside = path.join(fx.root, "outside-checkout");
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "keep.txt"), "owner data\n");
  const stray = path.join(managedRoot, "stray-unowned");
  fs.mkdirSync(stray);
  fs.writeFileSync(path.join(stray, "keep.txt"), "stray data\n");
  const link = path.join(managedRoot, "link-to-outside");
  fs.symlinkSync(outside, link, "dir");
  const refusals: [string, { worktreePath: string; branch: string }, RegExp][] = [
    ["outside the managed root", { worktreePath: outside, branch: task.branch }, /outside the project's managed worktree root/],
    ["the managed root itself", { worktreePath: managedRoot, branch: task.branch }, /outside the project's managed worktree root/],
    ["an unregistered directory inside the root", { worktreePath: stray, branch: task.branch }, /not a registered worktree/],
    ["a symlink inside the root pointing outside", { worktreePath: link, branch: task.branch }, /outside the project's managed worktree root/],
    ["the task worktree under another branch", { worktreePath: task.worktreePath, branch: "main" }, /not a registered worktree/],
  ];
  for (const [what, target, pattern] of refusals) {
    await assert.rejects(
      fx.host.projects.removeTaskWorktree({ projectRef: project.projectRef, ...target }, { force: true, deleteBranch: true }),
      pattern,
      what,
    );
  }
  assert.equal(readFile(outside, "keep.txt"), "owner data\n");
  assert.equal(readFile(stray, "keep.txt"), "stray data\n");
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  assert.equal(readFile(task.worktreePath, "debug.log"), "ignored log\n");
  assert.equal(branchHead(project.repoPath, "main"), initial, "deleteBranch never touched another branch");
  assert.equal(branchHead(project.repoPath, task.branch), initial);
  assert.ok(worktrees(project.repoPath).includes(task.worktreePath));
});
