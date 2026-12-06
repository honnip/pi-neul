import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test, type TestContext } from "node:test";
import { startHostServer } from "../src/host/server.ts";
import { NeulHost } from "../src/host/runtime.ts";
import type { ScriptedModelHandler, ScriptedStep } from "../src/host/scripted-model.ts";
import {
  GIT_HASH_PATTERN,
  type DecisionRecord,
  type GitObjectFormat,
  type TaskRecord,
} from "../src/kernel/index.ts";
import { createVirtualAuthenticator, enrollViaHttp } from "./helpers/webauthn-sim.ts";

function rmTree(dir: string) {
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

function makeTempDirs(t: TestContext, prefix = "neul-stage2b-") {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => rmTree(root));
  const homeDir = path.join(root, "home");
  const stateDir = path.join(root, "state");
  const reposDir = path.join(root, "repos");
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(reposDir, { recursive: true });
  return { root, homeDir, stateDir, reposDir };
}

function runGitSync(args: readonly string[], cwd?: string): string {
  return execFileSync(
    "git",
    ["-c", "core.hooksPath=/dev/null", ...args],
    {
      cwd,
      encoding: "utf8",
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_LFS_SKIP_SMUDGE: "1" },
    },
  ).trim();
}

function createSampleGitRepo(
  targetDir: string,
  options: {
    objectFormat: GitObjectFormat;
    branch?: string;
    files: Record<string, string>;
    bare?: boolean;
  },
): { commit: string; repoPath: string } {
  const branch = options.branch ?? "main";
  const workDir = options.bare ? `${targetDir}.work` : targetDir;
  fs.mkdirSync(workDir, { recursive: true });
  runGitSync(["init", `--object-format=${options.objectFormat}`, `--initial-branch=${branch}`, workDir]);
  for (const [relPath, content] of Object.entries(options.files)) {
    const abs = path.join(workDir, relPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
  runGitSync(["add", "-A"], workDir);
  runGitSync(["-c", "user.name=Test", "-c", "user.email=test@localhost", "commit", "-m", "initial"], workDir);
  const commit = runGitSync(["rev-parse", "HEAD"], workDir);
  if (!options.bare) {
    return { commit, repoPath: workDir };
  }
  runGitSync(["clone", "--bare", workDir, targetDir]);
  rmTree(workDir);
  return { commit, repoPath: targetDir };
}

async function apiJson(
  baseUrl: string,
  method: string,
  route: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: Headers; body: any }> {
  const response = await fetch(`${baseUrl}${route}`, {
    method,
    headers: {
      origin: baseUrl,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) : null };
}

async function approveUncheckedMerge(
  baseUrl: string,
  task: TaskRecord,
  headers: Record<string, string>,
): Promise<TaskRecord> {
  assert.equal(task.status, "waiting_owner", task.error ?? undefined);
  const open = await apiJson(baseUrl, "GET", "/api/decisions?status=open", undefined, headers);
  assert.equal(open.status, 200);
  const decision = (open.body.decisions as DecisionRecord[]).find(
    (row) => row.kind === "unchecked_merge" && row.subjectRef === task.taskRef,
  );
  assert.ok(decision);
  const approved = await apiJson(baseUrl, "POST", `/api/decisions/${encodeURIComponent(decision.ref)}/resolve`,
    { action: "approve" }, headers);
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  assert.equal(approved.body.task.status, "completed");
  return approved.body.task;
}

function extractTextFromMsgContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b): b is { type: string; text?: string } => Boolean(b && typeof b === "object"))
    .filter((b) => b.type === "text" && typeof b.text === "string")
    .map((b) => b.text!)
    .join("\n");
}

function getLastMessagesInfo(messages: readonly unknown[]): {
  allUserTexts: string[];
  lastUserText: string;
  lastToolResultText: string | null;
  lastToolName: string | null;
  lastToolIsError: boolean;
  lastMsgRole: string | null;
  toolResultCount: number;
} {
  const allUserTexts: string[] = [];
  let lastUserText = "";
  let lastToolResultText: string | null = null;
  let lastToolName: string | null = null;
  let lastToolIsError = false;
  let lastMsgRole: string | null = null;
  let toolResultCount = 0;

  for (const m of messages) {
    if (!m || typeof m !== "object") continue;
    const msg = m as Record<string, unknown>;
    const role = typeof msg["role"] === "string" ? msg["role"] : "";
    lastMsgRole = role;
    if (role === "user") {
      const text = extractTextFromMsgContent(msg["content"]);
      allUserTexts.push(text);
      lastUserText = text;
    } else if (role === "toolResult") {
      toolResultCount += 1;
      lastToolName = typeof msg["toolName"] === "string" ? msg["toolName"] : null;
      lastToolIsError = msg["isError"] === true;
      lastToolResultText = extractTextFromMsgContent(msg["content"]);
    }
  }
  return {
    allUserTexts,
    lastUserText,
    lastToolResultText,
    lastToolName,
    lastToolIsError,
    lastMsgRole,
    toolResultCount,
  };
}

async function openAuthenticatedServer(
  t: TestContext,
  options: { stateDir: string; cwd: string; scriptedHandler: ScriptedModelHandler },
) {
  const host = await NeulHost.open({
    stateDir: options.stateDir,
    cwd: options.cwd,
    scriptedHandler: options.scriptedHandler,
    autoClassifyFaux: true,
  });
  t.after(() => host.close());
  const srv = await startHostServer(host);
  t.after(() => srv.close());
  const auth = await enrollViaHttp(srv.url, srv.enrollmentUrl!, createVirtualAuthenticator("Owner Device"));
  const authHeaders = { cookie: auth.cookie, origin: srv.url };
  return { host, srv, cookie: auth.cookie, authHeaders };
}

async function openSseStream(baseUrl: string, route: string, cookie: string) {
  const controller = new AbortController();
  const response = await fetch(`${baseUrl}${route}`, {
    method: "GET",
    headers: { accept: "text/event-stream", cookie },
    signal: controller.signal,
  });
  if (!response.ok || !response.body) {
    throw new Error(`SSE failed (${response.status})`);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const events: { id?: string; event: string; data: any }[] = [];
  const waiters: ((ev: { id?: string; event: string; data: any }) => void)[] = [];

  void (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        for (;;) {
          const idx = /\r?\n\r?\n/.exec(buffer);
          if (!idx) break;
          const frame = buffer.slice(0, idx.index);
          buffer = buffer.slice(idx.index + idx[0].length);
          const lines = frame.split(/\r?\n/);
          let id: string | undefined;
          let event = "message";
          const dataLines: string[] = [];
          for (const line of lines) {
            if (!line || line.startsWith(":")) continue;
            const c = line.indexOf(":");
            const field = c === -1 ? line : line.slice(0, c);
            const val = c === -1 ? "" : line.slice(c + 1).replace(/^ /, "");
            if (field === "id") id = val;
            else if (field === "event") event = val;
            else if (field === "data") dataLines.push(val);
          }
          if (dataLines.length === 0) continue;
          const parsed = { ...(id !== undefined ? { id } : {}), event, data: JSON.parse(dataLines.join("\n")) };
          const w = waiters.shift();
          if (w) w(parsed);
          else events.push(parsed);
        }
      }
    } catch {
      // closed
    }
  })();

  return {
    async nextEvent(timeoutMs = 3000) {
      if (events.length > 0) return events.shift()!;
      return new Promise<{ id?: string; event: string; data: any }>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Timed out waiting for SSE event")), timeoutMs);
        waiters.push((ev) => {
          clearTimeout(timer);
          resolve(ev);
        });
      });
    },
    close() {
      controller.abort();
      void reader.cancel().catch(() => {});
    },
  };
}

describe("Stage 2B: tools, projects, multi-chats, board/worktrees, and Question decisions", () => {
  test("grep (rg), find (fd), and resolve_ref enforce secrets/, bounded artifacts, and scope/tier isolation", async (t) => {
    const { homeDir, stateDir } = makeTempDirs(t);
    fs.writeFileSync(path.join(homeDir, "notes.md"), "needle alpha\nsecond line\n", "utf8");
    fs.mkdirSync(path.join(homeDir, "src"), { recursive: true });
    fs.writeFileSync(path.join(homeDir, "src", "big.txt"), `${"REPEAT_NEEDLE line content\n".repeat(900)}`, "utf8");

    let capturedArtifactRef = "";
    const handler: ScriptedModelHandler = async (ctx): Promise<ScriptedStep> => {
      const info = getLastMessagesInfo(ctx.messages);
      if (info.lastMsgRole === "toolResult") {
        const refMatch = /artifact:[0-9a-f-]{36}/.exec(info.lastToolResultText ?? "");
        if (refMatch) capturedArtifactRef = refMatch[0];
        return {
          text: JSON.stringify({
            isError: info.lastToolIsError,
            tool: info.lastToolName,
            text: info.lastToolResultText,
          }),
        };
      }
      if (info.lastUserText.startsWith("CALL:")) {
        const spec = JSON.parse(info.lastUserText.slice("CALL:".length)) as { name: string; arguments: Record<string, unknown> };
        return { toolCalls: [{ name: spec.name, arguments: spec.arguments }] };
      }
      return { text: "ok" };
    };

    const { host, srv, authHeaders } = await openAuthenticatedServer(t, {
      stateDir,
      cwd: homeDir,
      scriptedHandler: handler,
    });
    host.secrets.setSecret("api-key-test", "super-secret-token-value");
    // Put a copy under homeDir/secrets-trap? No, test real XDG secretsDir via path!
    const chatA = host.session.chatRef;
    const chatB = (await apiJson(srv.url, "POST", "/api/chats", { title: "Chat B", privacyTier: "private" }, authHeaders)).body.chat.chatRef;

    // 1. grep finds normal matches via rg
    const r1 = await apiJson(
      srv.url,
      "POST",
      `/api/chats/${chatA}/messages`,
      { content: `CALL:${JSON.stringify({ name: "grep", arguments: { pattern: "needle alpha", path: "notes.md" } })}`, wait: true },
      authHeaders,
    );
    const parsed1 = JSON.parse(r1.body.answerText);
    assert.equal(parsed1.isError, false, `grep error: ${parsed1.text}`);
    assert.match(parsed1.text, /notes\.md:1: needle alpha/);

    // 2. find locates files via fd
    const r2 = await apiJson(
      srv.url,
      "POST",
      `/api/chats/${chatA}/messages`,
      { content: `CALL:${JSON.stringify({ name: "find", arguments: { pattern: "notes" } })}`, wait: true },
      authHeaders,
    );
    const parsed2 = JSON.parse(r2.body.answerText);
    assert.equal(parsed2.isError, false);
    assert.match(parsed2.text, /notes\.md/);

    // 3. grep & find refuse secrets/
    const relSecrets = path.relative(homeDir, host.statePaths.secretsDir);
    const r3 = await apiJson(
      srv.url,
      "POST",
      `/api/chats/${chatA}/messages`,
      { content: `CALL:${JSON.stringify({ name: "grep", arguments: { pattern: "super-secret", path: relSecrets } })}`, wait: true },
      authHeaders,
    );
    const parsed3 = JSON.parse(r3.body.answerText);
    assert.equal(parsed3.isError, true);
    assert.match(parsed3.text, /protected Neul state \(secrets\/\)/i);

    const r4 = await apiJson(
      srv.url,
      "POST",
      `/api/chats/${chatA}/messages`,
      { content: `CALL:${JSON.stringify({ name: "find", arguments: { path: relSecrets } })}`, wait: true },
      authHeaders,
    );
    assert.equal(JSON.parse(r4.body.answerText).isError, true);

    // 4. oversized grep output spills into artifact:<uuid> & resolve_ref works in owning scope, denied in other chat
    capturedArtifactRef = "";
    const r5 = await apiJson(
      srv.url,
      "POST",
      `/api/chats/${chatA}/messages`,
      {
        content: `CALL:${JSON.stringify({ name: "grep", arguments: { pattern: "REPEAT_NEEDLE", path: "src/big.txt", maxResults: 1000 } })}`,
        wait: true,
      },
      authHeaders,
    );
    const parsed5 = JSON.parse(r5.body.answerText);
    assert.equal(parsed5.isError, false);
    assert.match(parsed5.text, /output truncated:/);
    assert.ok(capturedArtifactRef.startsWith("artifact:"), `Expected artifact ref, got: ${parsed5.text}`);

    const r6 = await apiJson(
      srv.url,
      "POST",
      `/api/chats/${chatA}/messages`,
      { content: `CALL:${JSON.stringify({ name: "resolve_ref", arguments: { ref: capturedArtifactRef } })}`, wait: true },
      authHeaders,
    );
    const parsed6 = JSON.parse(r6.body.answerText);
    assert.equal(parsed6.isError, false);
    assert.match(parsed6.text, /REPEAT_NEEDLE/);

    // Cross-chat resolve_ref denied (even though Chat B is private, scope mismatch denies Chat A's artifact)
    const r7 = await apiJson(
      srv.url,
      "POST",
      `/api/chats/${chatB}/messages`,
      { content: `CALL:${JSON.stringify({ name: "resolve_ref", arguments: { ref: capturedArtifactRef } })}`, wait: true },
      authHeaders,
    );
    const parsed7 = JSON.parse(r7.body.answerText);
    assert.equal(parsed7.isError, true);
    assert.match(parsed7.text, /scope_unauthorized/);
  });

  test("Projects plugin handles empty, git_url (SHA-1), server_path git (SHA-256), snapshot, readiness, sync & XDG/symlink guards", async (t) => {
    const { root, homeDir, stateDir, reposDir } = makeTempDirs(t);

    // SHA-1 bare repo via file:// git_url
    const sha1Bare = path.join(reposDir, "remote-sha1.git");
    const sha1Init = createSampleGitRepo(sha1Bare, {
      objectFormat: "sha1",
      bare: true,
      files: {
        "README.md": "# SHA-1 repo\n",
        ".gitmodules": "[submodule \"sub\"]\n\tpath = sub\n\turl = https://example.com/sub.git\n",
        "assets/blob.bin": "version https://git-lfs.github.com/spec/v1\noid sha256:0000\nsize 12\n",
      },
    });
    assert.equal(sha1Init.commit.length, 40);

    // SHA-256 working repo as server_path (with .git)
    const sha256Src = path.join(reposDir, "local-sha256");
    const sha256Init = createSampleGitRepo(sha256Src, {
      objectFormat: "sha256",
      bare: false,
      files: {
        "app.txt": "hello sha256 v1\n",
      },
    });
    assert.equal(sha256Init.commit.length, 64);

    // Non-git server_path plain dir snapshot
    const snapSrc = path.join(reposDir, "plain-snapshot");
    fs.mkdirSync(snapSrc, { recursive: true });
    fs.writeFileSync(path.join(snapSrc, "hello.txt"), "snapshot file\n", "utf8");

    // Non-git plain dir with symlink escaping root
    const badSymlinkSrc = path.join(reposDir, "bad-symlink-dir");
    const outsideFile = path.join(root, "outside-secret.txt");
    fs.writeFileSync(outsideFile, "outside", "utf8");
    fs.mkdirSync(badSymlinkSrc, { recursive: true });
    fs.symlinkSync(outsideFile, path.join(badSymlinkSrc, "escape.txt"));

    const emptyRemote = path.join(reposDir, "empty.git");
    runGitSync(["init", "--bare", "--object-format=sha1", "--initial-branch=main", emptyRemote]);

    const ambientIdentity = {
      GIT_AUTHOR_NAME: "Host Author",
      GIT_AUTHOR_EMAIL: "author@host.test",
      GIT_COMMITTER_NAME: "Host Committer",
      GIT_COMMITTER_EMAIL: "committer@host.test",
    };
    for (const [key, value] of Object.entries(ambientIdentity)) {
      const previous = process.env[key];
      process.env[key] = value;
      t.after(() => {
        if (previous === undefined) delete process.env[key];
        else process.env[key] = previous;
      });
    }

    const candidateReady = Promise.withResolvers<void>();
    const finishTask = Promise.withResolvers<void>();
    t.after(() => finishTask.resolve());
    const handler: ScriptedModelHandler = async (ctx) => {
      const info = getLastMessagesInfo(ctx.messages);
      if (ctx.systemPrompt?.includes("Task ref:")) {
        if (info.toolResultCount === 0) {
          return {
            toolCalls: [
              { name: "write", arguments: { path: "app.txt", content: "modified in neul task worktree\n" } },
            ],
          };
        }
        candidateReady.resolve();
        await finishTask.promise;
      }
      return { text: "Updated app.txt in isolated worktree" };
    };

    const { host, srv, authHeaders } = await openAuthenticatedServer(t, {
      stateDir,
      cwd: homeDir,
      scriptedHandler: handler,
    });

    const gitIdentity = { name: "Neul Projects", email: "projects@example.test" };
    const settings = await apiJson(srv.url, "PUT", "/api/settings/defaults", { gitIdentity }, authHeaders);
    assert.equal(settings.status, 200);
    const assertCommitIdentity = (repoPath: string, rev = "HEAD") => {
      const authorAndCommitter = runGitSync(["-C", repoPath, "log", "-1", "--format=%an<%ae>|%cn<%ce>", rev]);
      const expected = `${gitIdentity.name}<${gitIdentity.email}>`;
      assert.equal(authorAndCommitter, `${expected}|${expected}`, `${repoPath} ${rev}`);
    };

    // 1. Register empty project (defaults to SHA-256)
    const pEmpty = await apiJson(
      srv.url,
      "POST",
      "/api/projects",
      { name: "Scratch Empty", sourceType: "empty" },
      authHeaders,
    );
    assert.equal(pEmpty.status, 201);
    assert.equal(pEmpty.body.project.projectRef, "project:scratch-empty");
    assert.equal(pEmpty.body.project.objectFormat, "sha256");
    assert.ok(GIT_HASH_PATTERN.test(pEmpty.body.project.headCommit));
    assertCommitIdentity(pEmpty.body.project.repoPath);

    const pEmptyClone = await apiJson(
      srv.url,
      "POST",
      "/api/projects",
      { name: "Empty Clone", sourceType: "git_url", sourceUri: `file://${emptyRemote}` },
      authHeaders,
    );
    assert.equal(pEmptyClone.status, 201);
    assertCommitIdentity(pEmptyClone.body.project.repoPath);

    // 2. Register git_url SHA-1 project and verify readiness warnings for submodules & LFS pointers
    const pGitUrl = await apiJson(
      srv.url,
      "POST",
      "/api/projects",
      { name: "Legacy SHA1", sourceType: "git_url", sourceUri: `file://${sha1Bare}` },
      authHeaders,
    );
    assert.equal(pGitUrl.status, 201);
    assert.equal(pGitUrl.body.project.objectFormat, "sha1");
    assert.equal(pGitUrl.body.project.headCommit, sha1Init.commit);
    assert.equal(pGitUrl.body.project.readiness.hasSubmodules, true);
    assert.equal(pGitUrl.body.project.readiness.hasLfsPointers, true);
    assert.ok(pGitUrl.body.project.readiness.warnings.length >= 2);

    // 3. Register server_path SHA-256 git project (as private!)
    const pSha256 = await apiJson(
      srv.url,
      "POST",
      "/api/projects",
      { name: "Core SHA256", sourceType: "server_path", sourceUri: sha256Src, privacyTier: "private" },
      authHeaders,
    );
    assert.equal(pSha256.status, 201);
    assert.equal(pSha256.body.project.objectFormat, "sha256");
    assert.equal(pSha256.body.project.headCommit, sha256Init.commit);

    // Push a new upstream commit into sha256Src and verify Sync updates headCommit
    fs.writeFileSync(path.join(sha256Src, "app.txt"), "hello sha256 v2\n", "utf8");
    runGitSync(["add", "app.txt"], sha256Src);
    runGitSync(["-c", "user.name=Test", "-c", "user.email=test@localhost", "commit", "-m", "v2"], sha256Src);
    const v2Commit = runGitSync(["rev-parse", "HEAD"], sha256Src);
    assert.equal(v2Commit.length, 64);

    const synced = await apiJson(srv.url, "POST", `/api/projects/${pSha256.body.project.projectRef}/sync`, {}, authHeaders);
    assert.equal(synced.status, 200);
    assert.equal(synced.body.project.headCommit, v2Commit);

    // 4. Register non-git snapshot project
    const pSnap = await apiJson(
      srv.url,
      "POST",
      "/api/projects",
      { name: "Snap Dir", sourceType: "server_path", sourceUri: snapSrc },
      authHeaders,
    );
    assert.equal(pSnap.status, 201);
    assert.equal(pSnap.body.project.readiness.fileCount, 1);
    assertCommitIdentity(pSnap.body.project.repoPath);
    fs.writeFileSync(path.join(snapSrc, "hello.txt"), "updated snapshot file\n", "utf8");
    const syncedSnapshot = await apiJson(srv.url, "POST", `/api/projects/${pSnap.body.project.projectRef}/sync`, {}, authHeaders);
    assert.equal(syncedSnapshot.status, 200);
    assert.notEqual(syncedSnapshot.body.project.headCommit, pSnap.body.project.headCommit);
    assertCommitIdentity(pSnap.body.project.repoPath);

    // 5. Reject XDG managed path & escaping symlink directory
    const badManaged = await apiJson(
      srv.url,
      "POST",
      "/api/projects",
      { name: "Bad Managed", sourceType: "server_path", sourceUri: host.statePaths.projectsDir },
      authHeaders,
    );
    assert.equal(badManaged.status, 400);
    assert.match(badManaged.body.error, /managed XDG directory/i);

    const stateParent = await apiJson(srv.url, "POST", "/api/projects", {
      name: "State parent snapshot",
      sourceType: "server_path",
      sourceUri: path.dirname(host.statePaths.stateDir),
    }, authHeaders);
    assert.equal(stateParent.status, 400);
    assert.match(stateParent.body.error, /containing a Neul managed XDG directory/i);
    assert.equal(host.getProject("project:state-parent-snapshot"), undefined);

    const badSym = await apiJson(
      srv.url,
      "POST",
      "/api/projects",
      { name: "Bad Symlink", sourceType: "server_path", sourceUri: badSymlinkSrc },
      authHeaders,
    );
    assert.equal(badSym.status, 400);
    assert.match(badSym.body.error, /symlink/i);

    // 6. Run a board task on pSha256 -> merges locally into Neul bare repo while sha256Src remains untouched!
    const created = await apiJson(
      srv.url,
      "POST",
      "/api/tasks",
      {
        projectRef: pSha256.body.project.projectRef,
        title: "Update SHA256 app.txt",
        prompt: "Change app.txt",
        originKind: "board",
      },
      authHeaders,
    );
    assert.equal(created.status, 201);
    const taskRef = created.body.task.taskRef as string;
    const taskDone = host.waitForTaskIdle(taskRef);
    let v3Commit: string;
    try {
      assert.equal(await Promise.race([candidateReady.promise.then(() => true), taskDone.then(() => false)]), true);

      const staleTurnRef = "turn:00000000-0000-4000-8000-000000000000";
      const staleSteer = await apiJson(srv.url, "POST", `/api/tasks/${encodeURIComponent(taskRef)}/instruct`, {
        mode: "steer", message: "Late steer", targetTurnRef: staleTurnRef,
      }, authHeaders);
      assert.equal(staleSteer.status, 400);
      assert.equal(staleSteer.body.ok, false);
      assert.equal(staleSteer.body.instruction.status, "missed");
      assert.equal(staleSteer.body.instruction.targetTurnRef, staleTurnRef);
      assert.equal(staleSteer.body.instruction.reason, "target_turn_already_completed");
      assert.deepEqual(host.ledger.getInstruction(staleSteer.body.instruction.instructionRef), staleSteer.body.instruction);

      // Advance the base after the task starts to exercise the two-parent merge.
      fs.writeFileSync(path.join(sha256Src, "upstream.txt"), "upstream change\n", "utf8");
      runGitSync(["add", "upstream.txt"], sha256Src);
      runGitSync(["-c", "user.name=Test", "-c", "user.email=test@localhost", "commit", "-m", "v3"], sha256Src);
      v3Commit = runGitSync(["rev-parse", "HEAD"], sha256Src);
      const syncedWhileRunning = await apiJson(srv.url, "POST", `/api/projects/${pSha256.body.project.projectRef}/sync`, {}, authHeaders);
      assert.equal(syncedWhileRunning.status, 200);
      assert.equal(syncedWhileRunning.body.project.headCommit, v3Commit);
    } finally {
      finishTask.resolve();
      await taskDone;
    }
    const completed = await approveUncheckedMerge(srv.url, host.getTask(taskRef)!, authHeaders);
    assert.ok(completed.headCommit && completed.headCommit.length === 64);
    const managedRepo = pSha256.body.project.repoPath;
    assert.equal(runGitSync(["-C", managedRepo, "rev-parse", "HEAD"]), completed.headCommit);
    assert.equal(runGitSync(["-C", managedRepo, "rev-parse", "HEAD^1"]), v3Commit);
    assert.equal(runGitSync(["-C", managedRepo, "rev-parse", "HEAD^2^1"]), v2Commit);
    assertCommitIdentity(managedRepo);
    assertCommitIdentity(managedRepo, "HEAD^2");
    // Original server_path must NEVER be modified!
    assert.equal(fs.readFileSync(path.join(sha256Src, "app.txt"), "utf8"), "hello sha256 v2\n");
    assert.equal(runGitSync(["rev-parse", "HEAD"], sha256Src), v3Commit);

    // Sync must retain the managed merge whether the upstream is behind or has diverged.
    const upstreamTree = runGitSync(["rev-parse", "HEAD^{tree}"], sha256Src);
    const v4Commit = runGitSync([
      "-c", "user.name=Test", "-c", "user.email=test@localhost",
      "commit-tree", upstreamTree, "-p", v3Commit, "-m", "v4",
    ], sha256Src);
    for (const upstreamHead of [v3Commit, v4Commit]) {
      runGitSync(["update-ref", "refs/heads/main", upstreamHead], sha256Src);
      const res = await apiJson(srv.url, "POST", `/api/projects/${pSha256.body.project.projectRef}/sync`, {}, authHeaders);
      assert.equal(res.status, 200);
      assert.equal(res.body.project.headCommit, completed.headCommit);
      assert.equal(runGitSync(["-C", managedRepo, "rev-parse", "refs/heads/main"]), completed.headCommit);
      assert.equal(runGitSync(["-C", managedRepo, "rev-parse", "refs/remotes/origin/main"]), upstreamHead);
    }
  });

  test("find treats fd switches as operands and search excludes artifact and job output", async t => {
    const { homeDir } = makeTempDirs(t);
    const stateDir = path.join(homeDir, "state");
    const { host, srv, authHeaders } = await openAuthenticatedServer(t, {
      stateDir,
      cwd: homeDir,
      scriptedHandler: ctx => {
        const info = getLastMessagesInfo(ctx.messages);
        if (info.lastMsgRole === "toolResult") {
          return { text: JSON.stringify({ isError: info.lastToolIsError, text: info.lastToolResultText }) };
        }
        return { toolCalls: [JSON.parse(info.lastUserText)] };
      },
    });
    async function search(name: "grep" | "find", args: Record<string, unknown>): Promise<string> {
      const res = await apiJson(srv.url, "POST", `/api/chats/${host.session.chatRef}/messages`, {
        content: JSON.stringify({ name, arguments: args }),
        wait: true,
      }, authHeaders);
      assert.equal(res.status, 200);
      const result = JSON.parse(res.body.answerText);
      assert.equal(result.isError, false, result.text);
      return result.text;
    }

    for (const option of ["-x", "--exec"]) {
      const filename = `${option}-fixture.txt`;
      fs.mkdirSync(path.join(homeDir, option));
      fs.writeFileSync(path.join(homeDir, option, filename), "literal operand\n");
      // Both operands begin with "-" and must appear after fd's option separator.
      assert.equal(await search("find", { pattern: option, path: option, type: "f" }), `${option}/${filename}`);
    }

    fs.writeFileSync(path.join(homeDir, "search-public.txt"), "search-marker public\n");
    for (const [dir, label] of [[host.statePaths.artifactsDir, "artifact"], [host.statePaths.jobsDir, "job"]] as const) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `search-${label}.txt`), `search-marker ${label}\n`);
    }
    assert.equal(await search("find", { pattern: "^search-", type: "f" }), "search-public.txt");
    assert.match(await search("grep", { pattern: "search-marker" }), /^(?:\.\/)?search-public\.txt:1: search-marker public$/);
  });

  test("Multi-principal chats run concurrently, enforce ~ writes & project tiers, support Queue/Cancel/Steer/Missed, and stream per-chat SSE", async (t) => {
    const { homeDir, stateDir, reposDir } = makeTempDirs(t);
    const publicParent = path.join(reposDir, "public-parent");
    createSampleGitRepo(publicParent, { objectFormat: "sha256", files: { "README.md": "public parent\n" } });
    const privRepo = path.join(publicParent, "priv-repo");
    createSampleGitRepo(privRepo, {
      objectFormat: "sha256",
      files: { "README.md": "private project\n" },
    });
    const publicChild = path.join(privRepo, "public-child");
    createSampleGitRepo(publicChild, {
      objectFormat: "sha256",
      files: { "secret-code.ts": "export const SECRET_LOGIC = 42;\n" },
    });
    fs.writeFileSync(path.join(homeDir, "todo.txt"), "initial\n", "utf8");

    const order: string[] = [];
    const releaseSteerableTurn = Promise.withResolvers<void>();
    t.after(() => releaseSteerableTurn.resolve());
    const handler: ScriptedModelHandler = async (ctx): Promise<ScriptedStep> => {
      const info = getLastMessagesInfo(ctx.messages);
      if (ctx.systemPrompt?.includes("Task ref:")) {
        return { text: "Task done quickly" };
      }
      if (info.lastMsgRole === "user" && info.lastUserText.startsWith("STEER_NOW:")) {
        return { text: `ACK:${info.lastUserText}` };
      }
      if (info.lastMsgRole === "toolResult") {
        // Check if steered message arrived during the tool round
        const steered = info.allUserTexts.find((t) => t.startsWith("STEER_NOW:"));
        if (steered) {
          return { text: `ACK:${steered}|TOOL:${info.lastToolResultText}` };
        }
        return {
          text: JSON.stringify({ isError: info.lastToolIsError, text: info.lastToolResultText }),
        };
      }
      if (info.lastUserText === "CONCURRENT_SLOW") {
        order.push("slow_start");
        await new Promise((r) => setTimeout(r, 150));
        order.push("slow_end");
        return { text: "SLOW_OK" };
      }
      if (info.lastUserText === "CONCURRENT_FAST") {
        order.push("fast_done");
        return { text: "FAST_OK" };
      }
      if (info.lastUserText === "STEERABLE_TURN") {
        await releaseSteerableTurn.promise;
        return {
          toolCalls: [
            { name: "read", arguments: { path: "todo.txt" } },
          ],
        };
      }
      if (info.lastUserText.startsWith("CALL:")) {
        const spec = JSON.parse(info.lastUserText.slice("CALL:".length)) as { name: string; arguments: Record<string, unknown> };
        return { toolCalls: [{ name: spec.name, arguments: spec.arguments }] };
      }
      return { text: `ECHO:${info.lastUserText}` };
    };

    const { host, srv, cookie, authHeaders } = await openAuthenticatedServer(t, {
      stateDir,
      cwd: homeDir,
      scriptedHandler: handler,
    });

    const parent = await apiJson(srv.url, "POST", "/api/projects", {
      name: "Public parent", sourceType: "server_path", sourceUri: publicParent, privacyTier: "public",
    }, authHeaders);
    assert.equal(parent.status, 201);
    const privProj = (
      await apiJson(
        srv.url,
        "POST",
        "/api/projects",
        { name: "Priv Project", sourceType: "server_path", sourceUri: privRepo, privacyTier: "private" },
        authHeaders,
      )
    ).body.project;
    const child = await apiJson(srv.url, "POST", "/api/projects", {
      name: "Public child", sourceType: "server_path", sourceUri: publicChild, privacyTier: "public",
    }, authHeaders);
    assert.equal(child.status, 201);

    const chat1 = host.session.chatRef;
    const chat2 = (await apiJson(srv.url, "POST", "/api/chats", { title: "Second Chat", privacyTier: "public" }, authHeaders)).body.chat.chatRef;

    // 1. Concurrent execution across Chat 1 (slow) and Chat 2 (fast)
    const [resSlow, resFast] = await Promise.all([
      apiJson(srv.url, "POST", `/api/chats/${chat1}/messages`, { content: "CONCURRENT_SLOW", wait: true }, authHeaders),
      apiJson(srv.url, "POST", `/api/chats/${chat2}/messages`, { content: "CONCURRENT_FAST", wait: true }, authHeaders),
    ]);
    assert.equal(resSlow.body.answerText, "SLOW_OK");
    assert.equal(resFast.body.answerText, "FAST_OK");
    assert.equal(order[0], "slow_start");
    assert.equal(order[1], "fast_done", "Fast chat 2 must run and finish while slow chat 1 is still executing");

    // 2. Principal can write in ~, denied writing inside Neul managed XDG dirs, denied ask_owner
    const homeWrite = await apiJson(
      srv.url,
      "POST",
      `/api/chats/${chat1}/messages`,
      { content: `CALL:${JSON.stringify({ name: "write", arguments: { path: "home-note.txt", content: "ok\n" } })}`, wait: true },
      authHeaders,
    );
    assert.equal(JSON.parse(homeWrite.body.answerText).isError, false);
    assert.equal(fs.readFileSync(path.join(homeDir, "home-note.txt"), "utf8"), "ok\n");

    const xdgRel = path.relative(homeDir, path.join(host.statePaths.projectsDir, "pwn.txt"));
    const xdgDeny = await apiJson(
      srv.url,
      "POST",
      `/api/chats/${chat1}/messages`,
      { content: `CALL:${JSON.stringify({ name: "write", arguments: { path: xdgRel, content: "bad" } })}`, wait: true },
      authHeaders,
    );
    assert.equal(JSON.parse(xdgDeny.body.answerText).isError, true);

    const askDeny = await apiJson(
      srv.url,
      "POST",
      `/api/chats/${chat1}/messages`,
      { content: `CALL:${JSON.stringify({ name: "ask_owner", arguments: { question: "not allowed" } })}`, wait: true },
      authHeaders,
    );
    assert.equal(JSON.parse(askDeny.body.answerText).isError, true);

    // 3. Public chat denied reading registered private project until tier is raised; monotonic tier cannot be lowered
    const relPrivFile = path.relative(homeDir, path.join(publicChild, "secret-code.ts"));
    const denyPrivRead = await apiJson(
      srv.url,
      "POST",
      `/api/chats/${chat2}/messages`,
      { content: `CALL:${JSON.stringify({ name: "read", arguments: { path: relPrivFile } })}`, wait: true },
      authHeaders,
    );
    assert.equal(JSON.parse(denyPrivRead.body.answerText).isError, true);
    assert.ok(JSON.parse(denyPrivRead.body.answerText).text.includes(privProj.projectRef));

    // create_task from public chat2 targeting private project -> confirmation_required draft!
    const draftRes = await apiJson(
      srv.url,
      "POST",
      "/api/tasks",
      {
        projectRef: privProj.projectRef,
        originKind: "chat",
        originChatRef: chat2,
        title: "Refactor secret logic",
        prompt: "Do refactor",
      },
      authHeaders,
    );
    assert.equal(draftRes.status, 200);
    assert.equal(draftRes.body.kind, "confirmation_required");
    assert.equal(host.getChat(chat2)!.privacyTier, "public", "Tier must NOT rise automatically before confirmation");

    // Confirm tier escalation -> raises chat2 tier to private & creates task!
    const confirmedRes = await apiJson(
      srv.url,
      "POST",
      "/api/tasks",
      {
        projectRef: privProj.projectRef,
        originKind: "chat",
        originChatRef: chat2,
        title: "Refactor secret logic",
        prompt: "Do refactor",
        confirmTierEscalation: true,
        wait: true,
      },
      authHeaders,
    );
    assert.equal(confirmedRes.status, 201);
    assert.equal(confirmedRes.body.kind, "created");
    assert.equal(host.getChat(chat2)!.privacyTier, "private");

    // Verify monotonic tier cannot be lowered back to public
    const lowerRes = await apiJson(srv.url, "POST", `/api/chats/${chat2}/tier`, { privacyTier: "public" }, authHeaders);
    assert.equal(lowerRes.status, 400);

    // Verify passive task completion report landed in chat2 without triggering a new assistant turn
    const entries2 = await apiJson(srv.url, "GET", `/api/chats/${chat2}/messages`, undefined, authHeaders);
    assert.ok(entries2.body.messages.some((m: any) => m.kind === "task_report" && m.data?.taskRef === confirmedRes.body.task.taskRef));

    // Duplicate task detection returns notice without altering existing task
    const dupRes = await apiJson(
      srv.url,
      "POST",
      "/api/tasks",
      {
        projectRef: privProj.projectRef,
        originKind: "chat",
        originChatRef: chat2,
        title: "Refactor secret logic",
        prompt: "Do refactor again",
        wait: true,
      },
      authHeaders,
    );
    assert.equal(dupRes.status, 201);
    assert.ok(dupRes.body.duplicateMatches.some((m: any) => m.taskRef === confirmedRes.body.task.taskRef));

    // Now chat2 CAN read privRepo because its tier is private!
    const allowPrivRead = await apiJson(
      srv.url,
      "POST",
      `/api/chats/${chat2}/messages`,
      { content: `CALL:${JSON.stringify({ name: "read", arguments: { path: relPrivFile } })}`, wait: true },
      authHeaders,
    );
    assert.equal(JSON.parse(allowPrivRead.body.answerText).isError, false);
    assert.match(JSON.parse(allowPrivRead.body.answerText).text, /SECRET_LOGIC/);

    // 4. Queue + Cancel before dispatch + Steer active turn + Missed steer + per-chat SSE stream
    const { latestSeq } = host.ledger.getEventSequenceBounds();
    const sse = await openSseStream(srv.url, `/events/stream?ref=${encodeURIComponent(chat1)}&afterSeq=${latestSeq}`, cookie);
    t.after(() => sse.close());
    const ready = await sse.nextEvent();
    assert.equal(ready.event, "ready");
    assert.deepEqual(ready.data, { latestSeq, replayed: 0 });
    await host.updateChat(chat2, { title: "Other chat updated after subscribe" });

    const activeStart = await apiJson(
      srv.url,
      "POST",
      `/api/chats/${chat1}/messages`,
      { content: "STEERABLE_TURN", wait: false },
      authHeaders,
    );
    const activeTurnRef = activeStart.body.turnRef as string;
    assert.ok(activeTurnRef);

    for (;;) {
      const ev = await sse.nextEvent();
      assert.equal(ev.event, "message");
      assert.equal(ev.data.ref, chat1);
      if (ev.data.type === "turn.started" && ev.data.data?.turnRef === activeTurnRef) break;
    }

    // Queue Q_CANCEL and Q_KEEP behind the running turn, then cancel Q_CANCEL before dispatch
    const qCancel = await apiJson(
      srv.url,
      "POST",
      `/api/chats/${chat1}/messages`,
      { content: "SHOULD_NOT_RUN", mode: "queue", wait: false },
      authHeaders,
    );
    const qKeep = await apiJson(
      srv.url,
      "POST",
      `/api/chats/${chat1}/messages`,
      { content: "RUN_AFTER_STEER", mode: "queue", wait: false },
      authHeaders,
    );
    const delCancel = await apiJson(
      srv.url,
      "DELETE",
      `/api/chats/${chat1}/instructions/${encodeURIComponent(qCancel.body.instruction.instructionRef)}`,
      undefined,
      authHeaders,
    );
    assert.equal(delCancel.status, 200);
    assert.equal(delCancel.body.instruction.status, "cancelled");

    // Steer while the active turn is held at the model.
    const steerRes = await apiJson(
      srv.url,
      "POST",
      `/api/chats/${chat1}/messages`,
      { content: "STEER_NOW:focus", mode: "steer", targetTurnRef: activeTurnRef },
      authHeaders,
    );
    assert.equal(steerRes.status, 200);
    assert.equal(steerRes.body.missed, false);
    releaseSteerableTurn.resolve();

    // Wait for queued drain on chat1
    await host.waitForChatIdle(chat1);
    const chat1Hist = await apiJson(srv.url, "GET", `/api/chats/${chat1}/messages`, undefined, authHeaders);
    const assistantTexts = chat1Hist.body.messages
      .filter((m: any) => m.kind === "assistant")
      .map((m: any) => m.text);
    assert.ok(
      assistantTexts.some((txt: string) => txt.includes("ACK:STEER_NOW:focus")),
      `Missing steered ack in assistantTexts: ${JSON.stringify(assistantTexts)} | steerRes=${JSON.stringify(steerRes.body)}`,
    );
    assert.ok(assistantTexts.some((txt: string) => txt === "ECHO:RUN_AFTER_STEER"));
    assert.ok(!assistantTexts.some((txt: string) => txt.includes("SHOULD_NOT_RUN")));
    assert.ok(chat1Hist.body.instructions.some((i: any) => i.instructionRef === qKeep.body.instruction.instructionRef && i.status === "completed"));

    // Missed steer against completed turnRef must record missed and NOT apply to future turn
    const missedSteer = await apiJson(
      srv.url,
      "POST",
      `/api/chats/${chat1}/messages`,
      { content: "TOO_LATE_STEER", mode: "steer", targetTurnRef: activeTurnRef },
      authHeaders,
    );
    assert.equal(missedSteer.body.missed, true);
    assert.equal(missedSteer.body.instruction.status, "missed");
  });

  test("Board tasks, lead worktree boundary, pause/resume/cancel, diff/patch, and ask_owner Question lifecycle", async (t) => {
    const { homeDir, stateDir, reposDir } = makeTempDirs(t);
    const repoDir = path.join(reposDir, "board-repo");
    createSampleGitRepo(repoDir, {
      objectFormat: "sha256",
      files: { "index.ts": "export const value = 1;\n" },
    });
    const dirtyCancelFile = "cancel-only.txt";
    const dirtyCancelContent = "uncommitted cancel fixture\n";

    const handler: ScriptedModelHandler = async (ctx): Promise<ScriptedStep> => {
      const info = getLastMessagesInfo(ctx.messages);
      if (ctx.systemPrompt?.includes("Task ref:")) {
        if (info.lastUserText.includes("ASK_FIRST") && info.toolResultCount === 0) {
          return {
            toolCalls: [
              {
                name: "ask_owner",
                arguments: {
                  question: "Should config use JSON or TOML?",
                  options: [
                    { id: "json", label: "JSON" },
                    { id: "toml", label: "TOML" },
                  ],
                },
              },
            ],
          };
        }
        if (info.lastToolName === "ask_owner" && info.toolResultCount === 1) {
          const parsed = JSON.parse(info.lastToolResultText ?? "{}");
          return {
            toolCalls: [
              {
                name: "write",
                arguments: { path: "decision-result.txt", content: `choice=${parsed.answer ?? parsed.optionId}\n` },
              },
            ],
          };
        }
        if (info.lastUserText === "DIRTY_CANCEL_EDIT" && info.toolResultCount === 0) {
          return { toolCalls: [{ name: "write", arguments: { path: dirtyCancelFile, content: dirtyCancelContent } }] };
        }
        if (info.lastUserText === "DIRTY_CANCEL_EDIT" && info.lastToolName === "write") {
          return { toolCalls: [{ name: "ask_owner", arguments: { question: "Keep the cancellation fixture?" } }] };
        }
        if (info.lastUserText.includes("SLOW_PAUSE_EDIT") && info.toolResultCount === 0) {
          return {
            toolCalls: [
              { name: "write", arguments: { path: "untracked.txt", content: "wip content\n" } },
            ],
          };
        }
        if (info.lastToolName === "write" && ctx.messages.some((m: any) => extractTextFromMsgContent(m.content).includes("SLOW_PAUSE_EDIT"))) {
          return {
            toolCalls: [
              { name: "bash", arguments: { command: "sleep 0.5 && echo still_working" } },
            ],
          };
        }
        if (info.lastUserText.includes("TRY_ESCAPE") && info.toolResultCount === 0) {
          return {
            toolCalls: [
              { name: "write", arguments: { path: path.join(homeDir, "escape.txt"), content: "nope" } },
            ],
          };
        }
        if (info.lastMsgRole === "toolResult") {
          return { text: `TOOL_RES:${info.lastToolIsError}:${info.lastToolResultText}` };
        }
        return { text: "Lead finished work." };
      }

      // Principal
      if (info.lastMsgRole === "toolResult") {
        return { text: `PRINCIPAL:${info.lastToolIsError}:${info.lastToolResultText}` };
      }
      if (info.lastUserText.startsWith("CALL:")) {
        const spec = JSON.parse(info.lastUserText.slice("CALL:".length)) as { name: string; arguments: Record<string, unknown> };
        return { toolCalls: [{ name: spec.name, arguments: spec.arguments }] };
      }
      return { text: "Principal ok." };
    };

    const { host, srv, authHeaders } = await openAuthenticatedServer(t, {
      stateDir,
      cwd: homeDir,
      scriptedHandler: handler,
    });

    const proj = (
      await apiJson(srv.url, "POST", "/api/projects", { name: "Board Proj", sourceType: "server_path", sourceUri: repoDir }, authHeaders)
    ).body.project;

    // 1. Lead writing outside worktree is denied
    const tEscape = (
      await apiJson(
        srv.url,
        "POST",
        "/api/tasks",
        { projectRef: proj.projectRef, title: "Escape test", prompt: "TRY_ESCAPE", originKind: "board", wait: true },
        authHeaders,
      )
    ).body.task;
    assert.equal(tEscape.status, "completed");
    assert.match(tEscape.summary, /TOOL_RES:true:/);
    assert.equal(fs.existsSync(path.join(homeDir, "escape.txt")), false);

    // 2. ask_owner opens single Question + single Notification; answer once resumes to completion; duplicate returns 409
    const qTaskRes = await apiJson(
      srv.url,
      "POST",
      "/api/tasks",
      { projectRef: proj.projectRef, title: "Question task", prompt: "ASK_FIRST", originKind: "board" },
      authHeaders,
    );
    const qTaskRef = qTaskRes.body.task.taskRef as string;

    // Wait until task enters waiting_owner
    let openDec: any;
    for (let i = 0; i < 60; i++) {
      const decs = (await apiJson(srv.url, "GET", "/api/decisions?status=open", undefined, authHeaders)).body.decisions;
      openDec = decs.find((d: any) => d.kind === "question" && d.subjectRef === qTaskRef);
      if (openDec && host.getTask(qTaskRef)?.status === "waiting_owner") break;
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.ok(openDec, "ask_owner must open a Question decision");
    assert.equal(host.getTask(qTaskRef)!.status, "waiting_owner");
    const notifs = (await apiJson(srv.url, "GET", `/api/notifications?scopeRef=${encodeURIComponent(qTaskRef)}`, undefined, authHeaders)).body.notifications;
    assert.equal(notifs.filter((n: any) => n.kind === "question").length, 1);

    // Answer from device 1
    const ans1 = await apiJson(
      srv.url,
      "POST",
      `/api/decisions/${encodeURIComponent(openDec.ref)}/resolve`,
      { action: "answer", answer: "TOML", optionId: "toml" },
      authHeaders,
    );
    assert.equal(ans1.status, 200);
    assert.equal(ans1.body.decision.status, "resolved");

    // Late answer from device 2 must return 409 Conflict!
    const ans2 = await apiJson(
      srv.url,
      "POST",
      `/api/decisions/${encodeURIComponent(openDec.ref)}/resolve`,
      { action: "answer", answer: "JSON" },
      authHeaders,
    );
    assert.equal(ans2.status, 409);

    await host.waitForTaskIdle(qTaskRef);
    await approveUncheckedMerge(srv.url, host.getTask(qTaskRef)!, authHeaders);

    const diffRes = await apiJson(srv.url, "GET", `/api/tasks/${encodeURIComponent(qTaskRef)}/diff`, undefined, authHeaders);
    assert.ok(diffRes.body.diff.files.some((f: any) => f.path === "decision-result.txt"));
    const patchRes = await fetch(`${srv.url}/api/tasks/${encodeURIComponent(qTaskRef)}/patch`, { headers: authHeaders });
    const patchText = await patchRes.text();
    assert.match(patchText, /\+choice=TOML/);

    // Check board task never wrote passive reports into primary chat
    const primaryMsgs = await apiJson(srv.url, "GET", `/api/chats/${host.session.chatRef}/messages`, undefined, authHeaders);
    assert.equal(primaryMsgs.body.messages.filter((m: any) => m.kind === "task_report" && m.data?.taskRef === qTaskRef).length, 0);

    // 3. Cancel task with open Question closes decision as cancelled -> subsequent answer is 409
    const qCancelTask = await apiJson(
      srv.url,
      "POST",
      "/api/tasks",
      { projectRef: proj.projectRef, title: "Cancelled question task", prompt: "ASK_FIRST", originKind: "board" },
      authHeaders,
    );
    const qCancelRef = qCancelTask.body.task.taskRef as string;
    let cancelDec: any;
    for (let i = 0; i < 60; i++) {
      const decs = (await apiJson(srv.url, "GET", "/api/decisions?status=open", undefined, authHeaders)).body.decisions;
      cancelDec = decs.find((d: any) => d.kind === "question" && d.subjectRef === qCancelRef);
      if (cancelDec) break;
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.ok(cancelDec);
    const cancelResp = await apiJson(srv.url, "POST", `/api/tasks/${encodeURIComponent(qCancelRef)}/cancel`, {}, authHeaders);
    assert.equal(cancelResp.status, 200);
    assert.equal(cancelResp.body.task.status, "cancelled");
    const cancelledDecCheck = host.ledger.getDecision(cancelDec.ref)!;
    assert.equal(cancelledDecCheck.status, "cancelled");
    const lateAfterCancel = await apiJson(
      srv.url,
      "POST",
      `/api/decisions/${encodeURIComponent(cancelDec.ref)}/resolve`,
      { action: "answer", answer: "late" },
      authHeaders,
    );
    assert.equal(lateAfterCancel.status, 409);

    // 4. Pause retains dirty worktree & diff, Cancel retains dirty worktree unless force, Resume completes cleanly
    const pTaskRes = await apiJson(
      srv.url,
      "POST",
      "/api/tasks",
      { projectRef: proj.projectRef, title: "Pause resume task", prompt: "SLOW_PAUSE_EDIT", originKind: "board" },
      authHeaders,
    );
    const pTaskRef = pTaskRes.body.task.taskRef as string;
    for (let i = 0; i < 60; i++) {
      const curr = host.getTask(pTaskRef);
      if (curr?.worktreePath && fs.existsSync(path.join(curr.worktreePath, "untracked.txt"))) break;
      await new Promise((r) => setTimeout(r, 40));
    }
    const paused = await apiJson(srv.url, "POST", `/api/tasks/${encodeURIComponent(pTaskRef)}/pause`, {}, authHeaders);
    assert.equal(paused.status, 200);
    assert.equal(paused.body.task.status, "paused");
    assert.ok(fs.existsSync(path.join(paused.body.task.worktreePath, "untracked.txt")), "Pause must keep worktree");

    await host.waitForTaskIdle(pTaskRef);
    const pausedSteer = await apiJson(srv.url, "POST", `/api/tasks/${encodeURIComponent(pTaskRef)}/instruct`, {
      mode: "steer", message: "Steer while paused",
    }, authHeaders);
    assert.equal(pausedSteer.status, 400);
    assert.equal(pausedSteer.body.ok, false);
    assert.equal(pausedSteer.body.instruction.status, "missed");
    assert.equal(pausedSteer.body.instruction.reason, "no_active_turn");
    assert.deepEqual(host.ledger.getInstruction(pausedSteer.body.instruction.instructionRef), pausedSteer.body.instruction);

    // Inspect diff including untracked file while paused!
    const pauseDiff = await apiJson(srv.url, "GET", `/api/tasks/${encodeURIComponent(pTaskRef)}/diff`, undefined, authHeaders);
    assert.equal(pauseDiff.body.diff.hasUncommittedChanges, true);
    assert.ok(pauseDiff.body.diff.files.some((f: any) => f.path === "untracked.txt" && f.status === "untracked"));

    // Send chat-origin instruct_task via tool on paused task
    const instFromChat = await apiJson(
      srv.url,
      "POST",
      `/api/chats/${host.session.chatRef}/messages`,
      {
        content: `CALL:${JSON.stringify({ name: "instruct_task", arguments: { taskRef: pTaskRef, mode: "queue", message: "Finish up" } })}`,
        wait: true,
      },
      authHeaders,
    );
    assert.equal(JSON.parse(instFromChat.body.answerText.replace(/^PRINCIPAL:[^:]+:/, "")).ok, true);

    // Resume task to completion
    const resumed = await apiJson(
      srv.url,
      "POST",
      `/api/tasks/${encodeURIComponent(pTaskRef)}/resume`,
      { wait: true },
      authHeaders,
    );
    assert.equal(resumed.status, 200);
    await host.waitForTaskIdle(pTaskRef);
    await approveUncheckedMerge(srv.url, resumed.body.task, authHeaders);

    // Dirty cancel retains worktree unless forceWorktreeCleanup: true
    const dirtyCancelTask = await apiJson(
      srv.url,
      "POST",
      "/api/tasks",
      { projectRef: proj.projectRef, title: "Dirty cancel task", prompt: "DIRTY_CANCEL_EDIT", originKind: "board" },
      authHeaders,
    );
    const dTaskRef = dirtyCancelTask.body.task.taskRef as string;
    for (let i = 0; i < 60; i++) {
      const curr = host.getTask(dTaskRef);
      if (curr?.status === "waiting_owner") break;
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.equal(host.getTask(dTaskRef)?.status, "waiting_owner");
    const softCancelled = await apiJson(srv.url, "POST", `/api/tasks/${encodeURIComponent(dTaskRef)}/cancel`, {}, authHeaders);
    assert.equal(softCancelled.body.task.status, "cancelled");
    assert.equal(softCancelled.body.task.worktreeDirty, true);
    const dirtyWorktree = softCancelled.body.task.worktreePath;
    assert.equal(fs.readFileSync(path.join(dirtyWorktree, dirtyCancelFile), "utf8"), dirtyCancelContent);

    const forced = await apiJson(srv.url, "POST", `/api/tasks/${encodeURIComponent(dTaskRef)}/cancel`, {
      forceWorktreeCleanup: true,
    }, authHeaders);
    assert.equal(forced.status, 200);
    assert.equal(forced.body.task.status, "cancelled");
    assert.equal(forced.body.task.worktreeDirty, false);
    assert.equal(fs.existsSync(dirtyWorktree), false);

    // Clean worktree on cancel is removed automatically
    const cleanCancelTask = await apiJson(
      srv.url,
      "POST",
      "/api/tasks",
      { projectRef: proj.projectRef, title: "Clean cancel task", prompt: "ASK_FIRST", originKind: "board" },
      authHeaders,
    );
    const cTaskRef = cleanCancelTask.body.task.taskRef as string;
    for (let i = 0; i < 60; i++) {
      if (host.getTask(cTaskRef)?.status === "waiting_owner") break;
      await new Promise((r) => setTimeout(r, 40));
    }
    const cleanWt = host.getTask(cTaskRef)!.worktreePath!;
    const cleanCancelled = await apiJson(srv.url, "POST", `/api/tasks/${encodeURIComponent(cTaskRef)}/cancel`, {}, authHeaders);
    assert.equal(cleanCancelled.body.task.status, "cancelled");
    assert.equal(cleanCancelled.body.task.worktreeDirty, false);
    assert.equal(fs.existsSync(cleanWt), false);
  });
});
