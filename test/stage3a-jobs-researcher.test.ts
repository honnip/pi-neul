import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { describe, test, type TestContext } from "node:test";
import { readCounterFile } from "../src/host/counter.ts";
import { NeulHost, type NeulHostOptions, type NormalizedChatMessage } from "../src/host/runtime.ts";
import type { ScriptedModelCallContext, ScriptedModelHandler, ScriptedModelSpec, ScriptedStep } from "../src/host/scripted-model.ts";
import { startHostServer } from "../src/host/server.ts";
import type { JobRecord } from "../src/kernel/index.ts";
import {
  isLiveMatchingProcess,
  readProcStartTicks,
  readProcStat,
  terminateProcessGroup,
} from "../src/plugins/shell/process-utils.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const CLI = path.join(REPO_ROOT, "src", "host", "cli.ts");
const READY_TIMEOUT_MS = 30_000;
const JOB_REF_RE = /job:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;
const ARTIFACT_REF_RE = /^artifact:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const REDACTED = "[REDACTED_SECRET]";
const SECRET_VALUE = "stage3a-very-secret-token-0xC0FFEE";

// ---------------------------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------------------------

function rmTree(dir: string) {
  // Artifacts are stored read-only; restore write bits so the tree can be removed.
  try {
    for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
      const full = path.join(entry.parentPath, entry.name);
      if (!entry.isSymbolicLink()) fs.chmodSync(full, entry.isDirectory() ? 0o755 : 0o644);
    }
  } catch {
    // best effort
  }
  fs.rmSync(dir, { recursive: true, force: true });
}

function makeTempDirs(t: TestContext, prefix = "neul-stage3a-") {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => rmTree(root));
  const homeDir = path.join(root, "home");
  const stateDir = path.join(root, "state");
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  return { root, homeDir, stateDir };
}

async function sleep(ms: number) {
  await new Promise<void>((resolve) => setTimeout(resolve, ms));
}

async function waitFor<T>(
  probe: () => T | undefined | null | false | Promise<T | undefined | null | false>,
  what: string,
  timeoutMs = 15_000,
  intervalMs = 25,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await sleep(intervalMs);
  }
}

/** Alive and not a zombie: `kill(pid, 0)` succeeds and `/proc/<pid>/stat` is not in state `Z`. */
function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return false;
    if (code !== "EPERM") throw error;
  }
  const stat = readProcStat(pid);
  return stat !== null && stat.state !== "Z";
}

function killGroupQuietly(pid: number | null | undefined) {
  if (!pid) return;
  for (const target of [-pid, pid]) {
    try {
      process.kill(target, "SIGKILL");
    } catch {
      // already gone
    }
  }
}

/** A manually released gate for a scripted model call; it always opens after `maxMs` so no request hangs forever. */
function createGate() {
  let release!: () => void;
  const opened = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    release,
    async wait(maxMs = 20_000) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([opened, new Promise<void>((resolve) => { timer = setTimeout(resolve, maxMs); })]);
      clearTimeout(timer);
    },
  };
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b): b is { type: string; text?: string } => Boolean(b && typeof b === "object"))
    .filter((b) => b.type === "text" && typeof b.text === "string")
    .map((b) => b.text!)
    .join("\n");
}

function lastMessages(messages: readonly unknown[]) {
  const userTexts: string[] = [];
  let lastRole: string | null = null;
  let lastToolName: string | null = null;
  let lastToolText = "";
  let lastToolIsError = false;
  for (const m of messages) {
    if (!m || typeof m !== "object") continue;
    const msg = m as Record<string, unknown>;
    const role = typeof msg["role"] === "string" ? msg["role"] : "";
    lastRole = role;
    if (role === "user") userTexts.push(textOf(msg["content"]));
    if (role === "toolResult") {
      lastToolName = typeof msg["toolName"] === "string" ? msg["toolName"] : null;
      lastToolIsError = msg["isError"] === true;
      lastToolText = textOf(msg["content"]);
    }
  }
  return { userTexts, lastUserText: userTexts.at(-1) ?? "", lastRole, lastToolName, lastToolText, lastToolIsError };
}

function isResearcherCall(ctx: ScriptedModelCallContext): boolean {
  if (ctx.systemPrompt?.includes("# Researcher")) return true;
  const names = new Set((ctx.tools ?? []).map((tool) => (tool as { name?: string }).name));
  return names.size > 0 && !names.has("delegate") && !names.has("bash");
}

/**
 * Principal behaviour shared by the tests: `CALL:<json>` makes one tool call; a tool result is echoed back as the final
 * answer (JSON of tool name, error flag and text).
 */
function principalStep(ctx: ScriptedModelCallContext): ScriptedStep {
  const info = lastMessages(ctx.messages);
  if (info.lastRole === "toolResult") {
    return { text: JSON.stringify({ tool: info.lastToolName, isError: info.lastToolIsError, text: info.lastToolText }) };
  }
  if (info.lastUserText.startsWith("CALL:")) {
    const spec = JSON.parse(info.lastUserText.slice("CALL:".length)) as {
      id?: string;
      name: string;
      arguments: Record<string, unknown>;
    };
    return { toolCalls: [{ ...(spec.id ? { id: spec.id } : {}), name: spec.name, arguments: spec.arguments }] };
  }
  return { text: "ok" };
}

function call(name: string, args: Record<string, unknown>, id?: string): string {
  return `CALL:${JSON.stringify({ ...(id ? { id } : {}), name, arguments: args })}`;
}

async function openHost(t: TestContext, options: NeulHostOptions): Promise<NeulHost> {
  const host = await NeulHost.open({ autoClassifyFaux: true, ...options });
  t.after(() => host.close());
  return host;
}

async function sendAndParse(host: NeulHost, chatRef: string, content: string) {
  const res = await host.sendChatMessage(chatRef, { content, wait: true });
  assert.equal(res.ok, true, `chat turn failed: ${res.error ?? ""}`);
  assert.ok(res.answerText, "expected an answer");
  return JSON.parse(res.answerText!) as { tool: string; isError: boolean; text: string };
}

async function jobUpdates(host: NeulHost, chatRef: string, jobRef: string): Promise<NormalizedChatMessage[]> {
  const { messages } = await host.listChatEntries(chatRef);
  return messages.filter((m) => m.kind === "job_update" && m.jobRef === jobRef);
}

async function toolResultFor(host: NeulHost, chatRef: string, jobRef: string): Promise<NormalizedChatMessage> {
  const { messages } = await host.listChatEntries(chatRef);
  const found = messages.find((m) => m.kind === "tool_result" && m.text.includes(jobRef));
  assert.ok(found, `tool_result mentioning ${jobRef}`);
  return found;
}

function jobNotifications(host: NeulHost, jobRef: string) {
  return host.listNotifications({ kind: "job_update" }).filter((n) => n.ref === jobRef);
}

async function waitForDelivered(host: NeulHost, jobRef: string, timeoutMs = 15_000): Promise<JobRecord> {
  return waitFor(() => {
    const job = host.getJob(jobRef);
    return job && job.status !== "running" && job.delivered ? job : undefined;
  }, `${jobRef} to finish and be delivered`, timeoutMs);
}

function countFiles(dir: string): number {
  try {
    return fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).length;
  } catch {
    return 0;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// 1. bash: fast sync vs explicit background vs auto-background
// ---------------------------------------------------------------------------------------------------------------

describe("Stage 3A: background shell jobs", () => {
  test("bash runs fast commands synchronously, hands off explicit and slow commands to job:<uuid>, and delivers each once", async (t) => {
    const { root, homeDir, stateDir } = makeTempDirs(t);
    const secretFile = path.join(root, "secret-source.txt");
    fs.writeFileSync(secretFile, SECRET_VALUE, "utf8");

    let hostRef: NeulHost | undefined;
    const statusAtToolResult = new Map<string, string | undefined>();
    const handler: ScriptedModelHandler = (ctx) => {
      const info = lastMessages(ctx.messages);
      if (info.lastRole === "toolResult" && hostRef) {
        const ref = JOB_REF_RE.exec(info.lastToolText)?.[0];
        if (ref && !statusAtToolResult.has(ref)) statusAtToolResult.set(ref, hostRef.getJob(ref)?.status);
      }
      return principalStep(ctx);
    };
    const host = await openHost(t, {
      stateDir,
      cwd: homeDir,
      scriptedHandler: handler,
      shellAutoBackgroundMs: 250,
      shellCancelGraceMs: 150,
    });
    hostRef = host;
    host.secrets.setSecret("stage3a-token", SECRET_VALUE);
    const chatRef = host.session.chatRef;
    const caller = { scope: chatRef, privacyTier: "public" as const };

    // A. Fast sync: completes inline, no job row, secret redacted.
    const fast = await sendAndParse(host, chatRef, call("bash", { command: `cat '${secretFile}'; echo; echo FAST-DONE` }));
    assert.equal(fast.tool, "bash");
    assert.equal(fast.isError, false, fast.text);
    assert.match(fast.text, /FAST-DONE/);
    assert.ok(fast.text.includes(REDACTED), fast.text);
    assert.ok(!fast.text.includes(SECRET_VALUE));
    assert.doesNotMatch(fast.text, /background job/);
    assert.equal(host.listJobs().length, 0, "a fast command creates no job row");

    // B. Explicit background: returns job:<uuid> at once while running, then completes and is delivered once.
    const bgCommand = [
      "echo BG-MARKER-START",
      "seq 1 4000",
      "sleep 0.6",
      `echo "BG-SECRET=$(cat '${secretFile}')"`,
      "echo BG-MARKER-END",
    ].join("; ");
    const bg = await sendAndParse(host, chatRef, call("bash", { command: bgCommand, background: true }, "call-bg-explicit"));
    const bgRef = JOB_REF_RE.exec(bg.text)?.[0];
    assert.ok(bgRef, `expected a job ref in: ${bg.text}`);
    assert.match(bg.text, /Command moved to background job/);
    assert.equal(statusAtToolResult.get(bgRef), "running", "the tool result arrives while the job is running");
    const modelCallsAfterBg = host.inProcessModelCalls;

    const bgResult = await toolResultFor(host, chatRef, bgRef);
    assert.equal(bgResult.toolCallId, "call-bg-explicit");
    const bgDetails = bgResult.details as { jobRef?: string; backgrounded?: boolean; originToolCallId?: string } | undefined;
    assert.equal(bgDetails?.jobRef, bgRef);
    assert.equal(bgDetails?.backgrounded, true);

    const bgJob = await waitForDelivered(host, bgRef);
    assert.equal(bgJob.kind, "shell");
    assert.equal(bgJob.status, "completed");
    assert.equal(bgJob.exitCode, 0);
    assert.equal(bgJob.scopeRef, chatRef);
    assert.equal(bgJob.privacyTier, "public");
    assert.equal(bgJob.originToolCallId, "call-bg-explicit");
    assert.match(bgJob.artifactRef ?? "", ARTIFACT_REF_RE);
    const bounded = bgJob.boundedOutput ?? "";
    assert.ok(Buffer.byteLength(bounded, "utf8") <= 8192, "bounded output stays within its byte budget");
    assert.match(bounded, /output truncated/);
    assert.ok(bounded.includes(bgJob.artifactRef!), "the truncation notice names the full-output artifact");
    assert.match(bounded, /BG-MARKER-END/);
    assert.ok(bounded.includes(`BG-SECRET=${REDACTED}`), bounded.slice(-300));
    assert.ok(!bounded.includes(SECRET_VALUE));

    const artifact = host.resolveRef(bgJob.artifactRef!, caller);
    assert.equal(artifact.kind, "artifact");
    assert.ok(artifact.excerpt, "artifact excerpt");
    assert.ok(!artifact.excerpt.content.includes(SECRET_VALUE));
    const resolvedJob = host.resolveRef(bgRef, caller);
    assert.equal(resolvedJob.kind, "job");
    assert.equal(resolvedJob.privacyTier, "public");
    assert.ok(resolvedJob.excerpt, "job excerpt");
    assert.ok(!resolvedJob.excerpt.content.includes(SECRET_VALUE));
    assert.ok(resolvedJob.excerpt.totalBytes > 8192, "the job's artifact holds the full output");
    const otherChat = await host.createChat({ title: "Other", privacyTier: "private" });
    assert.throws(() => host.resolveRef(bgRef, { scope: otherChat.chatRef, privacyTier: "private" }), /scope/i);

    let updates = await jobUpdates(host, chatRef, bgRef);
    assert.equal(updates.length, 1, "exactly one neul.job_update entry");
    assert.equal(updates[0]!.status, "completed");
    assert.equal(updates[0]!.jobKind, "shell");
    assert.equal(updates[0]!.originToolCallId, bgResult.toolCallId, "the update groups with its tool_result");
    assert.equal(updates[0]!.artifactRef, bgJob.artifactRef);
    assert.equal(jobNotifications(host, bgRef).length, 1);
    assert.equal(host.inProcessModelCalls, modelCallsAfterBg, "delivery starts no model turn");

    // No duplicate delivery: a later cancel of a finished job is a no-op.
    const again = await host.cancelJob(bgRef);
    assert.equal(again.status, "completed");
    await sleep(100);
    updates = await jobUpdates(host, chatRef, bgRef);
    assert.equal(updates.length, 1);
    assert.equal(jobNotifications(host, bgRef).length, 1);

    // resolve_ref through the model tool: excerpt is redacted.
    const viaTool = await sendAndParse(host, chatRef, call("resolve_ref", { ref: bgRef }));
    assert.equal(viaTool.isError, false, viaTool.text);
    const resolvedViaTool = JSON.parse(viaTool.text) as { ref: string; kind: string; excerpt?: { content: string } };
    assert.equal(resolvedViaTool.ref, bgRef);
    assert.equal(resolvedViaTool.kind, "job");
    assert.match(resolvedViaTool.excerpt?.content ?? "", /BG-MARKER-START/);
    assert.ok(!viaTool.text.includes(SECRET_VALUE));

    // C. Auto-background: a slow command moves to a job after shellAutoBackgroundMs without blocking the turn.
    const autoCommand = `echo AUTO-START; echo "AUTO-SECRET=$(cat '${secretFile}')"; sleep 1; echo AUTO-END; exit 3`;
    const startedAt = Date.now();
    const auto = await sendAndParse(host, chatRef, call("bash", { command: autoCommand }, "call-auto-bg"));
    const turnMs = Date.now() - startedAt;
    assert.ok(turnMs < 900, `the turn returns before the command finishes (took ${turnMs}ms)`);
    const autoRef = JOB_REF_RE.exec(auto.text)?.[0];
    assert.ok(autoRef, `expected a job ref in: ${auto.text}`);
    assert.notEqual(autoRef, bgRef);
    assert.match(auto.text, /Command moved to background job/);
    assert.match(auto.text, /Output so far:[\s\S]*AUTO-START/, "a bounded preview of the output so far");
    assert.ok(!auto.text.includes(SECRET_VALUE));
    assert.equal(statusAtToolResult.get(autoRef), "running");
    const modelCallsAfterAuto = host.inProcessModelCalls;

    const autoJob = await waitForDelivered(host, autoRef);
    assert.equal(autoJob.kind, "shell");
    assert.equal(autoJob.status, "failed");
    assert.equal(autoJob.exitCode, 3);
    assert.match(autoJob.summary ?? "", /exited with code 3/);
    assert.match(autoJob.artifactRef ?? "", ARTIFACT_REF_RE);
    assert.match(autoJob.boundedOutput ?? "", /AUTO-START[\s\S]*AUTO-END/);
    assert.ok((autoJob.boundedOutput ?? "").includes(`AUTO-SECRET=${REDACTED}`));
    const autoArtifact = host.resolveRef(autoJob.artifactRef!, caller);
    assert.match(autoArtifact.excerpt?.content ?? "", /AUTO-END/);
    assert.ok(!(autoArtifact.excerpt?.content ?? "").includes(SECRET_VALUE));

    const autoUpdates = await jobUpdates(host, chatRef, autoRef);
    assert.equal(autoUpdates.length, 1);
    assert.equal(autoUpdates[0]!.status, "failed");
    assert.equal(autoUpdates[0]!.exitCode, 3);
    assert.equal(autoUpdates[0]!.originToolCallId, (await toolResultFor(host, chatRef, autoRef)).toolCallId);
    assert.equal(jobNotifications(host, autoRef).length, 1);
    await sleep(100);
    assert.equal(host.inProcessModelCalls, modelCallsAfterAuto, "no unprompted model turn after the job finished");

    const shellJobs = host.listJobs({ kind: "shell" });
    assert.deepEqual(shellJobs.map((j) => j.jobRef).sort(), [bgRef, autoRef].sort());
  });

  // -------------------------------------------------------------------------------------------------------------
  // 2. Process-group cancellation of a SIGTERM-trapping parent and its grandchild
  // -------------------------------------------------------------------------------------------------------------

  test("cancelling a background job escalates SIGTERM to SIGKILL for a TERM-trapping parent and its grandchild", async (t) => {
    const { root, homeDir, stateDir } = makeTempDirs(t);
    const pidFile = path.join(root, "pids.txt");
    const host = await openHost(t, {
      stateDir,
      cwd: homeDir,
      scriptedHandler: principalStep,
      shellAutoBackgroundMs: 200,
      shellCancelGraceMs: 200,
    });
    const srv = await startHostServer(host, { port: 0, insecureNoAuth: true });
    t.after(() => srv.close());
    const chatRef = host.session.chatRef;

    const command = `trap '' TERM; sleep 60 & echo "$$ $!" > '${pidFile}'; echo TRAP-READY; wait`;
    const res = await sendAndParse(host, chatRef, call("bash", { command, background: true }, "call-trap"));
    const jobRef = JOB_REF_RE.exec(res.text)?.[0];
    assert.ok(jobRef, res.text);

    const [parentPid, grandchildPid] = await waitFor(() => {
      const raw = fs.existsSync(pidFile) ? fs.readFileSync(pidFile, "utf8").trim() : "";
      const pids = raw.split(/\s+/).map(Number);
      return pids.length === 2 && pids.every((p) => Number.isInteger(p) && p > 0) ? pids : undefined;
    }, "the job to record its PIDs");
    t.after(() => {
      killGroupQuietly(parentPid);
      killGroupQuietly(grandchildPid);
    });
    const running = host.getJob(jobRef)!;
    assert.equal(running.status, "running");
    assert.equal(running.pid, parentPid);
    assert.equal(running.pgid, parentPid);
    assert.equal(readProcStat(grandchildPid!)?.pgrp, parentPid, "the grandchild shares the job's process group");
    // Give the shell time to reach `wait` with TERM ignored, then confirm SIGTERM alone does not stop it.
    await waitFor(() => (running.outputPath && fs.existsSync(running.outputPath) &&
      fs.readFileSync(running.outputPath, "utf8").includes("TRAP-READY")) || undefined, "TRAP-READY output");
    process.kill(-parentPid!, "SIGTERM");
    await sleep(150);
    assert.ok(isProcessAlive(parentPid!) && isProcessAlive(grandchildPid!), "SIGTERM is trapped by both");

    const cancelStarted = Date.now();
    const cancelRes = await fetch(`${srv.url}/api/jobs/${encodeURIComponent(jobRef)}/cancel`, {
      method: "POST",
      headers: { origin: srv.publicOrigin, "content-type": "application/json" },
      body: JSON.stringify({ reason: "test_cancel" }),
    });
    assert.equal(cancelRes.status, 200);
    const cancelled = ((await cancelRes.json()) as { job: JobRecord }).job;
    assert.equal(cancelled.jobRef, jobRef);
    assert.equal(cancelled.status, "cancelled");
    assert.ok(Date.now() - cancelStarted >= 150, "the grace period elapsed before SIGKILL");

    // Both PIDs must be gone: `kill(pid, 0)` throws ESRCH once they are reaped (a not-yet-reaped zombie also counts).
    await waitFor(() => !isProcessAlive(parentPid!) && !isProcessAlive(grandchildPid!), "parent and grandchild to die", 10_000);
    await waitFor(() => {
      try {
        process.kill(parentPid!, 0);
        return false;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === "ESRCH";
      }
    }, "the parent PID to be reaped", 5_000);

    const final = await waitForDelivered(host, jobRef);
    assert.equal(final.status, "cancelled");
    assert.equal(final.signal, "SIGKILL", "the trapped parent was SIGKILLed");
    assert.equal(final.metadata?.["reason"], "test_cancel");
    const updates = await jobUpdates(host, chatRef, jobRef);
    assert.equal(updates.length, 1);
    assert.equal(updates[0]!.status, "cancelled");
    assert.equal(updates[0]!.originToolCallId, "call-trap");
    assert.equal(jobNotifications(host, jobRef).length, 1);

    // Cancelling again is idempotent and delivers nothing new.
    const again = await fetch(`${srv.url}/api/jobs/${encodeURIComponent(jobRef)}/cancel`, {
      method: "POST",
      headers: { origin: srv.publicOrigin },
    });
    assert.equal(again.status, 200);
    assert.equal(((await again.json()) as { job: JobRecord }).job.status, "cancelled");
    assert.equal((await jobUpdates(host, chatRef, jobRef)).length, 1);
    assert.equal(jobNotifications(host, jobRef).length, 1);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// 3. PID-reuse guard and real cli.ts SIGKILL recovery
// ---------------------------------------------------------------------------------------------------------------

interface ReadyInfo { url: string; publicOrigin: string; pid: number; chatRef: string; conversationId: number }
interface CliHost {
  child: ChildProcess;
  ready: ReadyInfo;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  stderr: () => string;
  http: (method: "GET" | "POST", route: string, body?: unknown) => Promise<{ status: number; body: any }>;
}

async function startCliHost(t: TestContext, args: readonly string[]): Promise<CliHost> {
  const child = spawn(process.execPath, [CLI, ...args], { cwd: REPO_ROOT, stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  });
  let stderr = "";
  child.stderr!.setEncoding("utf8");
  child.stderr!.on("data", (chunk: string) => {
    stderr += chunk;
  });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  const relevantStderr = () =>
    stderr.split("\n").filter((line) => !/ExperimentalWarning|--trace-warnings|insecure-no-auth|^\s*$/.test(line)).join("\n");
  const ready = await new Promise<ReadyInfo>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Host did not print READY in time.\n${relevantStderr()}`)), READY_TIMEOUT_MS);
    const lines = createInterface({ input: child.stdout! });
    lines.on("line", (line) => {
      if (!line.startsWith("READY ")) return;
      clearTimeout(timer);
      resolve(JSON.parse(line.slice("READY ".length)) as ReadyInfo);
    });
    void exited.then(({ code, signal }) => {
      clearTimeout(timer);
      reject(new Error(`Host exited before READY (code=${code}, signal=${signal}).\n${relevantStderr()}`));
    });
  });
  const http = async (method: "GET" | "POST", route: string, body?: unknown) => {
    const response = await fetch(ready.url + route, {
      method,
      headers: { origin: ready.publicOrigin, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };
  return { child, ready, exited, stderr: relevantStderr, http };
}

async function stopCliHost(host: CliHost) {
  if (host.child.exitCode !== null || host.child.signalCode !== null) return;
  host.child.kill("SIGTERM");
  const result = await host.exited;
  assert.equal(result.code, 0, `host should shut down cleanly on SIGTERM\n${host.stderr()}`);
}

describe("Stage 3A: PID reuse guard and restart recovery", () => {
  test("a job row whose PID names a different process (wrong start ticks) never signals that process", async (t) => {
    const { homeDir, stateDir } = makeTempDirs(t);
    const dummy = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
    const dummyPid = dummy.pid!;
    t.after(() => killGroupQuietly(dummyPid));
    const realTicks = await waitFor(() => readProcStartTicks(dummyPid), "dummy start ticks");
    const wrongTicks = String(BigInt(realTicks) + 4242n);

    // Unit level: /proc/<pid>/stat start ticks gate every signal.
    assert.equal(isLiveMatchingProcess(dummyPid, realTicks), true);
    assert.equal(isLiveMatchingProcess(dummyPid, wrongTicks), false);
    const term = await terminateProcessGroup(dummyPid, dummyPid, wrongTicks, { graceMs: 100, strictProcCheck: true });
    assert.equal(term.pidReused, true);
    assert.equal(term.killed, false);
    assert.ok(isProcessAlive(dummyPid), "the innocent process survives terminateProcessGroup");

    const host1 = await openHost(t, { stateDir, cwd: homeDir, scriptedHandler: principalStep, shellCancelGraceMs: 100 });
    const chatRef = host1.session.chatRef;
    const fakeRow = (label: string) =>
      host1.ledger.createJob({
        kind: "shell",
        scopeRef: chatRef,
        originConversationId: host1.session.conversationId,
        originToolCallId: `fake-${label}`,
        privacyTier: "public",
        label: `bash: ${label}`,
        command: "sleep 60",
        cwd: homeDir,
        pid: dummyPid,
        pgid: dummyPid,
        procStartTicks: wrongTicks,
        outputPath: null,
        metadata: { startedAtMs: Date.now() },
      });

    // Cancel of an orphaned row (not adopted by this host).
    const cancelRow = fakeRow("cancel");
    const cancelled = await host1.cancelJob(cancelRow.jobRef);
    assert.equal(cancelled.status, "cancelled");
    assert.equal(cancelled.metadata?.["pidReused"], true);
    assert.equal(cancelled.delivered, true);
    assert.ok(isProcessAlive(dummyPid), "cancelJob leaves the reused PID alone");
    assert.equal((await jobUpdates(host1, chatRef, cancelRow.jobRef)).length, 1);

    // Restart reconciliation of a running row.
    const restartRow = fakeRow("restart");
    await host1.close();
    const host2 = await openHost(t, { stateDir, cwd: homeDir, scriptedHandler: principalStep, shellCancelGraceMs: 100 });
    const reconciled = host2.getJob(restartRow.jobRef)!;
    assert.equal(reconciled.status, "interrupted");
    assert.equal(reconciled.metadata?.["pidReused"], true);
    assert.match(reconciled.summary ?? "", /PID reused/);
    assert.equal(reconciled.delivered, true);
    assert.ok(isProcessAlive(dummyPid), "restart reconciliation leaves the reused PID alone");
    assert.equal((await jobUpdates(host2, chatRef, restartRow.jobRef)).length, 1);
    assert.equal(host2.inProcessModelCalls, 0);
    process.kill(dummyPid, 0); // still there
  });

  test("SIGKILLing a real cli.ts host with a running shell job interrupts it on restart and never reruns it", async (t) => {
    const { root, homeDir, stateDir } = makeTempDirs(t, "neul-stage3a-cli-");
    const sideEffectLog = path.join(root, "counter.log");
    const externalCounter = path.join(root, "external-counter.log");
    const command = `echo started >> '${sideEffectLog}'; sleep 30`;
    const spec: ScriptedModelSpec = {
      steps: [
        { text: "Running.", toolCalls: [{ id: "bash-long-1", name: "bash", arguments: { command } }] },
        { text: "It continues in the background." },
      ],
    };
    const scriptFile = path.join(root, "script.json");
    fs.writeFileSync(scriptFile, JSON.stringify(spec));
    execFileSync("git", ["init", "-q", homeDir]);
    const args = [
      "--state-dir", stateDir, "--cwd", homeDir, "--scripted-model", scriptFile, "--counter-file", externalCounter,
      "--shell-auto-background-ms", "120", "--insecure-no-auth",
    ];
    const lines = () => (fs.existsSync(sideEffectLog) ? fs.readFileSync(sideEffectLog, "utf8").split("\n").filter(Boolean) : []);

    const host1 = await startCliHost(t, args);
    const chatRef = host1.ready.chatRef;
    const sent = await host1.http("POST", `/api/chats/${encodeURIComponent(chatRef)}/messages`, { content: "Run the long job.", wait: true });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    assert.equal(sent.body.ok, true, JSON.stringify(sent.body));
    assert.match(sent.body.answerText ?? "", /background/);

    const listed = await host1.http("GET", "/api/jobs?kind=shell");
    assert.equal(listed.status, 200);
    assert.equal(listed.body.jobs.length, 1);
    const job1 = listed.body.jobs[0] as JobRecord;
    assert.equal(job1.status, "running");
    assert.equal(job1.originToolCallId, "bash-long-1");
    assert.ok(job1.pid && job1.procStartTicks, "the job records its PID and start ticks");
    const shellPid = job1.pid!;
    t.after(() => killGroupQuietly(shellPid));
    await waitFor(() => lines().length === 1 || undefined, "the side effect to run once");
    assert.ok(isProcessAlive(shellPid));

    host1.child.kill("SIGKILL");
    assert.equal((await host1.exited).signal, "SIGKILL");
    assert.ok(isProcessAlive(shellPid), "the detached shell process outlives the killed host");

    const host2 = await startCliHost(t, args);
    assert.equal(host2.ready.chatRef, chatRef);
    const after = await host2.http("GET", `/api/jobs/${encodeURIComponent(job1.jobRef)}`);
    assert.equal(after.status, 200);
    const job2 = after.body.job as JobRecord;
    assert.equal(job2.status, "interrupted");
    assert.equal(job2.delivered, true);
    assert.equal(job2.metadata?.["interruptedOnRestart"], true);
    assert.equal(job2.metadata?.["pidReused"], false);
    await waitFor(() => !isProcessAlive(shellPid), "the orphaned shell process group to be stopped", 10_000);

    const entries = await host2.http("GET", `/api/chats/${encodeURIComponent(chatRef)}/messages`);
    assert.equal(entries.status, 200);
    const updates = (entries.body.messages as NormalizedChatMessage[]).filter((m) => m.kind === "job_update" && m.jobRef === job1.jobRef);
    assert.equal(updates.length, 1);
    assert.equal(updates[0]!.status, "interrupted");
    assert.equal(updates[0]!.originToolCallId, "bash-long-1");
    const session2 = await host2.http("GET", "/session");
    assert.equal(session2.body.inProcessModelCalls, 0, "restart starts no model turn");
    await sleep(200);
    assert.equal(lines().length, 1, "the command never re-executes");
    await stopCliHost(host2);

    const host3 = await startCliHost(t, args);
    const entries3 = await host3.http("GET", `/api/chats/${encodeURIComponent(chatRef)}/messages`);
    assert.equal(
      (entries3.body.messages as NormalizedChatMessage[]).filter((m) => m.kind === "job_update" && m.jobRef === job1.jobRef).length,
      1,
      "no redelivery on a later restart",
    );
    const notifications = await host3.http("GET", "/api/notifications");
    assert.equal(notifications.status, 200);
    assert.equal(
      (notifications.body.notifications as { kind: string; ref: string }[]).filter((n) => n.kind === "job_update" && n.ref === job1.jobRef).length,
      1,
      "exactly one job_update notification",
    );
    assert.equal((await host3.http("GET", "/session")).body.inProcessModelCalls, 0);
    await stopCliHost(host3);

    assert.equal(lines().length, 1, "counter.log still has exactly one line");
    const counts = readCounterFile(externalCounter);
    assert.equal(counts.bash, 1, "bash executed exactly once across restarts");
    assert.equal(counts.model, 2, "no model call after the crash");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// 3b. Review regressions: secret redaction of job command/label, strict PID guards
// ---------------------------------------------------------------------------------------------------------------

describe("Stage 3A review regressions: jobs.ts redaction and strict PID guards", () => {
  test("a background job's persisted and returned command, label and cancel reason never contain a secret", async (t) => {
    const { homeDir, stateDir } = makeTempDirs(t);
    const host = await openHost(t, {
      stateDir,
      cwd: homeDir,
      scriptedHandler: principalStep,
      shellAutoBackgroundMs: 250,
      shellCancelGraceMs: 150,
    });
    host.secrets.setSecret("stage3a-cmd-token", SECRET_VALUE);
    const srv = await startHostServer(host, { port: 0, insecureNoAuth: true });
    t.after(() => srv.close());
    const chatRef = host.session.chatRef;

    // The secret is a literal in the command itself (first line, so it would land in the `bash: …` label too).
    const command = `echo "token=${SECRET_VALUE}" > /dev/null; sleep 30`;
    const res = await sendAndParse(host, chatRef, call("bash", { command, background: true }, "call-secret-cmd"));
    const jobRef = JOB_REF_RE.exec(res.text)?.[0];
    assert.ok(jobRef, res.text);
    const running = host.ledger.getJob(jobRef)!;
    t.after(() => killGroupQuietly(running.pid));
    assert.equal(running.status, "running");

    // Persisted row: command and label are redacted before they reach the ledger.
    assert.ok(running.command, "the job row records its command");
    assert.ok(!running.command!.includes(SECRET_VALUE), running.command!);
    assert.ok(running.command!.includes(REDACTED), running.command!);
    assert.match(running.label, /^bash: /);
    assert.ok(!running.label.includes(SECRET_VALUE), running.label);
    assert.ok(running.label.includes(REDACTED), running.label);

    // Returned over HTTP (list and single) without the secret.
    const listed = await fetch(`${srv.url}/api/jobs?kind=shell`, { headers: { origin: srv.publicOrigin } });
    assert.equal(listed.status, 200);
    const listedText = await listed.text();
    assert.ok(listedText.includes(jobRef));
    assert.ok(!listedText.includes(SECRET_VALUE), "GET /api/jobs never returns the secret");
    const single = await fetch(`${srv.url}/api/jobs/${encodeURIComponent(jobRef)}`, { headers: { origin: srv.publicOrigin } });
    assert.equal(single.status, 200);
    assert.ok(!(await single.text()).includes(SECRET_VALUE));

    // Cancel with a reason that embeds the secret: the returned and persisted reason are redacted.
    const cancelRes = await fetch(`${srv.url}/api/jobs/${encodeURIComponent(jobRef)}/cancel`, {
      method: "POST",
      headers: { origin: srv.publicOrigin, "content-type": "application/json" },
      body: JSON.stringify({ reason: `owner pasted ${SECRET_VALUE}` }),
    });
    assert.equal(cancelRes.status, 200);
    const cancelText = await cancelRes.text();
    assert.ok(!cancelText.includes(SECRET_VALUE), cancelText);
    const cancelled = (JSON.parse(cancelText) as { job: JobRecord }).job;
    assert.equal(cancelled.status, "cancelled");
    assert.ok(!cancelled.command!.includes(SECRET_VALUE));
    assert.ok(!cancelled.label.includes(SECRET_VALUE));
    assert.equal(cancelled.metadata?.["reason"], `owner pasted ${REDACTED}`);
    const final = await waitForDelivered(host, jobRef);
    assert.ok(!JSON.stringify(final).includes(SECRET_VALUE), "the delivered row holds no secret");
    const updates = await jobUpdates(host, chatRef, jobRef);
    assert.equal(updates.length, 1);
    assert.ok(!JSON.stringify(updates[0]).includes(SECRET_VALUE), "the job_update entry holds no secret");

    // A row written with a raw secret (e.g. by an older host) is still redacted on the way out of cancelJob.
    const dummy = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
    const dummyPid = dummy.pid!;
    t.after(() => killGroupQuietly(dummyPid));
    const legacy = host.ledger.createJob({
      kind: "shell",
      scopeRef: chatRef,
      originConversationId: host.session.conversationId,
      originToolCallId: "legacy-secret-row",
      privacyTier: "public",
      label: `bash: echo ${SECRET_VALUE}`,
      command: `echo ${SECRET_VALUE}; sleep 60`,
      cwd: homeDir,
      pid: dummyPid,
      pgid: dummyPid,
      procStartTicks: null,
      outputPath: null,
      metadata: { startedAtMs: Date.now() },
    });
    const legacyCancelled = await host.cancelJob(legacy.jobRef, `reason with ${SECRET_VALUE}`);
    assert.equal(legacyCancelled.status, "cancelled");
    assert.ok(!legacyCancelled.label.includes(SECRET_VALUE), legacyCancelled.label);
    assert.ok(!(legacyCancelled.command ?? "").includes(SECRET_VALUE), legacyCancelled.command ?? "");
    assert.ok(!JSON.stringify(legacyCancelled.metadata).includes(SECRET_VALUE));
    assert.ok(isProcessAlive(dummyPid), "a row without start ticks never signals its PID");
  });

  test("null procStartTicks or a pgid mismatch refuses to signal an arbitrary live PID on cancel and on restart", async (t) => {
    const { homeDir, stateDir } = makeTempDirs(t);
    const dummy = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
    const dummyPid = dummy.pid!;
    t.after(() => killGroupQuietly(dummyPid));
    const realTicks = await waitFor(() => readProcStartTicks(dummyPid), "dummy start ticks");
    assert.equal(readProcStat(dummyPid)?.pgrp, dummyPid, "the detached dummy leads its own process group");
    // A positive pgid the dummy is not in (the test runner's own PID); it must never be signalled either.
    const wrongPgid = process.pid;
    assert.notEqual(wrongPgid, dummyPid);

    // Unit level: strict mode with null ticks, and a pgid mismatch with correct ticks, both leave the PID alone.
    const strictNull = await terminateProcessGroup(dummyPid, dummyPid, null, { graceMs: 50, strictProcCheck: true });
    assert.equal(strictNull.killed, false);
    assert.equal(strictNull.escalatedToSigkill, false);
    assert.ok(isProcessAlive(dummyPid), "strict mode with null start ticks never signals");
    const mismatch = await terminateProcessGroup(dummyPid, wrongPgid, realTicks, { graceMs: 50, strictProcCheck: true });
    assert.equal(mismatch.killed, false);
    assert.equal(mismatch.pidReused, false);
    assert.ok(isProcessAlive(dummyPid), "a pgid mismatch never signals");
    const mismatchLoose = await terminateProcessGroup(dummyPid, wrongPgid, realTicks, { graceMs: 50 });
    assert.equal(mismatchLoose.killed, false, "a pgid mismatch refuses even without strictProcCheck");
    assert.ok(isProcessAlive(dummyPid));

    const host1 = await openHost(t, { stateDir, cwd: homeDir, scriptedHandler: principalStep, shellCancelGraceMs: 100 });
    const chatRef = host1.session.chatRef;
    const row = (label: string, fields: { procStartTicks: string | null; pgid: number }) =>
      host1.ledger.createJob({
        kind: "shell",
        scopeRef: chatRef,
        originConversationId: host1.session.conversationId,
        originToolCallId: `strict-${label}`,
        privacyTier: "public",
        label: `bash: ${label}`,
        command: "sleep 60",
        cwd: homeDir,
        pid: dummyPid,
        pgid: fields.pgid,
        procStartTicks: fields.procStartTicks,
        outputPath: null,
        metadata: { startedAtMs: Date.now() },
      });

    // Cancel of orphan rows.
    const nullTicksCancel = await host1.cancelJob(row("null-cancel", { procStartTicks: null, pgid: dummyPid }).jobRef);
    assert.equal(nullTicksCancel.status, "cancelled");
    assert.equal(nullTicksCancel.metadata?.["stopSkippedReason"], "missing_proc_start_ticks");
    assert.equal(nullTicksCancel.metadata?.["pidReused"], false);
    assert.match(nullTicksCancel.summary ?? "", /missing \/proc start ticks/);
    assert.ok(isProcessAlive(dummyPid), "cancel with null start ticks leaves the PID alone");

    const blankTicksCancel = await host1.cancelJob(row("blank-cancel", { procStartTicks: "  ", pgid: dummyPid }).jobRef);
    assert.equal(blankTicksCancel.metadata?.["stopSkippedReason"], "missing_proc_start_ticks");
    assert.ok(isProcessAlive(dummyPid), "blank start ticks are treated like missing ones");

    const pgidCancel = await host1.cancelJob(row("pgid-cancel", { procStartTicks: realTicks, pgid: wrongPgid }).jobRef);
    assert.equal(pgidCancel.status, "cancelled");
    assert.equal(pgidCancel.metadata?.["stopSkippedReason"], "pgid_mismatch");
    assert.equal(pgidCancel.metadata?.["pidReused"], false);
    assert.match(pgidCancel.summary ?? "", /process group mismatch/);
    assert.ok(isProcessAlive(dummyPid), "cancel with a pgid mismatch leaves the PID alone");

    // Restart reconciliation of running rows.
    const nullRestart = row("null-restart", { procStartTicks: null, pgid: dummyPid });
    const pgidRestart = row("pgid-restart", { procStartTicks: realTicks, pgid: wrongPgid });
    await host1.close();
    const host2 = await openHost(t, { stateDir, cwd: homeDir, scriptedHandler: principalStep, shellCancelGraceMs: 100 });
    const nullReconciled = host2.getJob(nullRestart.jobRef)!;
    assert.equal(nullReconciled.status, "interrupted");
    assert.equal(nullReconciled.metadata?.["stopSkippedReason"], "missing_proc_start_ticks");
    assert.equal(nullReconciled.metadata?.["interruptedOnRestart"], true);
    assert.equal(nullReconciled.delivered, true);
    const pgidReconciled = host2.getJob(pgidRestart.jobRef)!;
    assert.equal(pgidReconciled.status, "interrupted");
    assert.equal(pgidReconciled.metadata?.["stopSkippedReason"], "pgid_mismatch");
    assert.equal(pgidReconciled.metadata?.["pidReused"], false);
    assert.equal(pgidReconciled.delivered, true);
    assert.equal((await jobUpdates(host2, chatRef, nullRestart.jobRef)).length, 1);
    assert.equal((await jobUpdates(host2, chatRef, pgidRestart.jobRef)).length, 1);
    assert.equal(host2.inProcessModelCalls, 0);
    assert.ok(isProcessAlive(dummyPid), "restart reconciliation leaves the PID alone");
    assert.equal(readProcStartTicks(dummyPid), realTicks, "it is still the very same process");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// 4. Background researcher across restart, fixed privacy tier
// ---------------------------------------------------------------------------------------------------------------

describe("Stage 3A: background researcher jobs", () => {
  test("a background researcher interrupted by a host restart completes once after reopen", async (t) => {
    const { homeDir, stateDir } = makeTempDirs(t);
    const gate = createGate();
    let entered!: () => void;
    const researcherEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const counts1 = { principal: 0, researcher: 0 };
    const handler1: ScriptedModelHandler = async (ctx) => {
      if (isResearcherCall(ctx)) {
        counts1.researcher++;
        entered();
        await gate.wait();
        return { text: "STALE researcher answer from the closed host" };
      }
      counts1.principal++;
      return principalStep(ctx);
    };
    const host1 = await openHost(t, { stateDir, cwd: homeDir, scriptedHandler: handler1 });
    host1.secrets.setSecret("stage3a-research-token", SECRET_VALUE);
    const chatRef = host1.session.chatRef;

    const delegated = await sendAndParse(
      host1,
      chatRef,
      call("delegate", { role: "researcher", instruction: "Investigate RESTART-TOPIC.", background: true }, "call-research-1"),
    );
    assert.equal(delegated.tool, "delegate");
    assert.equal(delegated.isError, false, delegated.text);
    const jobRef = JOB_REF_RE.exec(delegated.text)?.[0];
    assert.ok(jobRef, delegated.text);
    await researcherEntered;
    const running = host1.getJob(jobRef)!;
    assert.equal(running.kind, "researcher");
    assert.equal(running.status, "running");
    assert.equal(running.originToolCallId, "call-research-1");
    const ws = host1.ledger.getWorkerSession(running.workerRef!)!;
    assert.equal(ws.role, "researcher");
    assert.equal(ws.tierFixed, true);
    assert.equal(ws.status, "running");
    const principalCallsBeforeClose = counts1.principal;

    // Close mid-run: release the gated request only once the close has begun (it is aborted, not answered).
    const closing = host1.close();
    setTimeout(() => gate.release(), 150);
    await closing;
    assert.equal(counts1.principal, principalCallsBeforeClose);

    const counts2 = { principal: 0, researcher: 0 };
    const handler2: ScriptedModelHandler = (ctx) => {
      if (isResearcherCall(ctx)) {
        counts2.researcher++;
        return { text: `FRESH research findings for RESTART-TOPIC. Token seen: ${SECRET_VALUE}.` };
      }
      counts2.principal++;
      return principalStep(ctx);
    };
    const host2 = await openHost(t, { stateDir, cwd: homeDir, scriptedHandler: handler2 });
    const done = await waitForDelivered(host2, jobRef);
    assert.equal(done.status, "completed");
    assert.ok(counts2.researcher >= 1, "the interrupted request is sent again after reopen");
    assert.equal(counts2.principal, 0, "delivery to the parent starts no principal turn");
    assert.match(done.summary ?? "", /FRESH research findings/);
    assert.doesNotMatch(done.summary ?? "", /STALE/);
    assert.ok(!(done.summary ?? "").includes(SECRET_VALUE));
    assert.match(done.artifactRef ?? "", ARTIFACT_REF_RE);
    const artifact = host2.resolveRef(done.artifactRef!, { scope: chatRef, privacyTier: "public" });
    assert.match(artifact.excerpt?.content ?? "", /FRESH research findings/);
    assert.ok((artifact.excerpt?.content ?? "").includes(REDACTED));
    assert.ok(!(artifact.excerpt?.content ?? "").includes(SECRET_VALUE));
    const wsDone = host2.ledger.getWorkerSession(done.workerRef!)!;
    assert.equal(wsDone.status, "answered");
    assert.equal(wsDone.artifactRef, done.artifactRef);

    const updates = await jobUpdates(host2, chatRef, jobRef);
    assert.equal(updates.length, 1);
    assert.equal(updates[0]!.jobKind, "researcher");
    assert.equal(updates[0]!.status, "completed");
    assert.equal(updates[0]!.workerRef, done.workerRef);
    assert.equal(updates[0]!.artifactRef, done.artifactRef);
    assert.equal(updates[0]!.originToolCallId, "call-research-1");
    assert.equal(updates[0]!.originToolCallId, (await toolResultFor(host2, chatRef, jobRef)).toolCallId);
    assert.equal(jobNotifications(host2, jobRef).length, 1);
    await sleep(100);
    assert.equal(counts2.principal, 0);
    const artifactFiles = countFiles(host2.statePaths.artifactsDir);
    await host2.close();

    // A second reopen delivers nothing again and creates no artifact.
    const counts3 = { calls: 0 };
    const host3 = await openHost(t, {
      stateDir,
      cwd: homeDir,
      scriptedHandler: (ctx) => {
        counts3.calls++;
        return principalStep(ctx);
      },
    });
    await sleep(150);
    const again = host3.getJob(jobRef)!;
    assert.equal(again.status, "completed");
    assert.equal(again.artifactRef, done.artifactRef);
    assert.equal(again.summary, done.summary);
    assert.equal((await jobUpdates(host3, chatRef, jobRef)).length, 1);
    assert.equal(jobNotifications(host3, jobRef).length, 1);
    assert.equal(countFiles(host3.statePaths.artifactsDir), artifactFiles);
    assert.equal(counts3.calls, 0);
  });

  test("a researcher's privacy tier stays fixed when its chat is raised, and an ineligible model fails it on restart", async (t) => {
    const { homeDir, stateDir } = makeTempDirs(t);
    const gate = createGate();
    const entered = new Set<string>();
    const topicOf = (ctx: ScriptedModelCallContext) =>
      lastMessages(ctx.messages).userTexts.some((text) => text.includes("PUBLIC-TOPIC")) ? "public" : "private";
    const handler1: ScriptedModelHandler = async (ctx) => {
      if (isResearcherCall(ctx)) {
        entered.add(topicOf(ctx));
        await gate.wait();
        return { text: "STALE answer" };
      }
      return principalStep(ctx);
    };
    const host1 = await openHost(t, { stateDir, cwd: homeDir, scriptedHandler: handler1 });
    const srv = await startHostServer(host1, { port: 0, insecureNoAuth: true });
    // Always close the server (and, via openHost, the host) even if an assertion fails before the explicit close below.
    let srvClosed = false;
    const closeSrv = async () => {
      if (srvClosed) return;
      srvClosed = true;
      await srv.close();
    };
    t.after(closeSrv);
    const publicChat = await host1.createChat({ title: "Public research", privacyTier: "public" });
    const privateChat = await host1.createChat({ title: "Private research", privacyTier: "private" });

    const pub = await sendAndParse(
      host1,
      publicChat.chatRef,
      call("delegate", { role: "researcher", instruction: "Look into PUBLIC-TOPIC.", background: true }, "call-pub"),
    );
    const pubRef = JOB_REF_RE.exec(pub.text)?.[0];
    assert.ok(pubRef, pub.text);
    const priv = await sendAndParse(
      host1,
      privateChat.chatRef,
      call("delegate", { role: "researcher", instruction: "Look into PRIVATE-TOPIC.", background: true }, "call-priv"),
    );
    const privRef = JOB_REF_RE.exec(priv.text)?.[0];
    assert.ok(privRef, priv.text);
    await waitFor(() => entered.size === 2 || undefined, "both researchers to be mid-run");

    const pubJob = host1.getJob(pubRef)!;
    const pubWs = host1.ledger.getWorkerSession(pubJob.workerRef!)!;
    assert.equal(pubJob.privacyTier, "public");
    assert.equal(pubWs.tierFixed, true);
    assert.equal(pubWs.privacyTier, "public");
    const privJob = host1.getJob(privRef)!;
    const privWs = host1.ledger.getWorkerSession(privJob.workerRef!)!;
    assert.equal(privJob.privacyTier, "private");
    assert.equal(privWs.tierFixed, true);
    assert.equal(privWs.privacyTier, "private");

    // Raise the parent chat over HTTP: the chat and its principal rise, the researcher and its job do not.
    const raised = await fetch(`${srv.url}/api/chats/${encodeURIComponent(publicChat.chatRef)}/tier`, {
      method: "POST",
      headers: { origin: srv.publicOrigin, "content-type": "application/json" },
      body: JSON.stringify({ privacyTier: "private" }),
    });
    assert.equal(raised.status, 200);
    assert.equal(((await raised.json()) as { chat: { privacyTier: string } }).chat.privacyTier, "private");
    await closeSrv();
    assert.equal(host1.getChat(publicChat.chatRef)!.privacyTier, "private");
    assert.equal(host1.ledger.getWorkerSession(publicChat.workerSessionRef!)!.privacyTier, "private");
    assert.equal(host1.ledger.getWorkerSession(pubWs.workerRef)!.privacyTier, "public", "researcher tier is not raised");
    assert.equal(host1.getJob(pubRef)!.privacyTier, "public", "researcher job tier is not raised");

    // While the host is down the scripted provider becomes public-only: still eligible for the fixed-public researcher,
    // no longer eligible for the private one.
    await host1.models.configureProvider("faux", { privacyTier: "public" });
    const closing = host1.close();
    setTimeout(() => gate.release(), 150);
    await closing;

    const calls2 = { public: 0, private: 0, principal: 0 };
    const handler2: ScriptedModelHandler = (ctx) => {
      if (isResearcherCall(ctx)) {
        const topic = topicOf(ctx);
        calls2[topic]++;
        return { text: `FRESH ${topic.toUpperCase()} findings.` };
      }
      calls2.principal++;
      return principalStep(ctx);
    };
    const host2 = await openHost(t, { stateDir, cwd: homeDir, scriptedHandler: handler2 });

    const failed = await waitForDelivered(host2, privRef);
    assert.equal(failed.status, "failed");
    assert.equal(failed.metadata?.["failedOnRestart"], true);
    assert.match(failed.summary ?? "", /Researcher failed/);
    assert.equal(failed.privacyTier, "private");
    assert.equal(host2.ledger.getWorkerSession(privWs.workerRef)!.status, "failed");
    const privUpdates = await jobUpdates(host2, privateChat.chatRef, privRef);
    assert.equal(privUpdates.length, 1);
    assert.equal(privUpdates[0]!.status, "failed");
    assert.equal(privUpdates[0]!.originToolCallId, "call-priv");
    assert.equal(jobNotifications(host2, privRef).length, 1);

    const completed = await waitForDelivered(host2, pubRef);
    assert.equal(completed.status, "completed", completed.summary ?? "");
    assert.match(completed.summary ?? "", /FRESH PUBLIC findings/);
    assert.equal(completed.privacyTier, "public");
    assert.equal(host2.ledger.getWorkerSession(pubWs.workerRef)!.privacyTier, "public");
    assert.equal(host2.ledger.getWorkerSession(pubWs.workerRef)!.modelProvider, "faux");
    const pubArtifact = host2.resolveRef(completed.artifactRef!, { scope: publicChat.chatRef, privacyTier: "public" });
    assert.equal(pubArtifact.privacyTier, "public");
    assert.equal((await jobUpdates(host2, publicChat.chatRef, pubRef)).length, 1);
    assert.equal(jobNotifications(host2, pubRef).length, 1);

    await sleep(150);
    assert.equal(calls2.private, 0, "the ineligible model is never invoked for the private researcher");
    assert.ok(calls2.public >= 1);
    assert.equal(calls2.principal, 0);
    await host2.close();

    // Another reopen: nothing is delivered twice.
    const host3 = await openHost(t, { stateDir, cwd: homeDir, scriptedHandler: principalStep });
    await sleep(150);
    assert.equal((await jobUpdates(host3, privateChat.chatRef, privRef)).length, 1);
    assert.equal((await jobUpdates(host3, publicChat.chatRef, pubRef)).length, 1);
    assert.equal(jobNotifications(host3, privRef).length, 1);
    assert.equal(jobNotifications(host3, pubRef).length, 1);
    assert.equal(host3.inProcessModelCalls, 0);
  });
});
