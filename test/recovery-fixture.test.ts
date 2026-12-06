import assert from 'node:assert/strict';
import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import nodeHttp from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { describe, test, type TestContext } from 'node:test';
import { readCounterFile } from '../src/host/counter.ts';
import { NeulHost } from '../src/host/runtime.ts';
import { PluginValidationError, type NeulPlugin } from '../src/kernel/index.ts';
import type { ScriptedModelSpec } from '../src/host/scripted-model.ts';
import { createVirtualAuthenticator, enrollViaHttp } from './helpers/webauthn-sim.ts';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const CLI = path.join(REPO_ROOT, 'src', 'host', 'cli.ts');
const ARTIFACT_REF_RE = /artifact:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;
const ORIGINAL = 'Hello, world!\n';
const EDITED = 'Hello, Neul!\n';
const READY_TIMEOUT_MS = 30_000;

// ---------------------------------------------------------------------------------------------------------------
// Fixture helpers
// ---------------------------------------------------------------------------------------------------------------

interface Fixture {
  root: string;
  repo: string;
  stateDir: string;
  counterFile: string;
  scriptFile: string;
  hello: string;
  cookie?: string;
}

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

function git(cwd: string, ...args: string[]) {
  execFileSync('git', ['-c', 'user.name=Neul Fixture', '-c', 'user.email=fixture@localhost',
    '-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=main', ...args], { cwd, stdio: 'pipe' });
}

function makeFixture(t: TestContext, spec: ScriptedModelSpec): Fixture {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'neul-recovery-')));
  t.after(() => rmTree(root));
  const repo = path.join(root, 'repo');
  const stateDir = path.join(root, 'state');
  fs.mkdirSync(repo);
  const hello = path.join(repo, 'hello.txt');
  fs.writeFileSync(hello, ORIGINAL);
  git(repo, 'init', '-q');
  git(repo, 'add', 'hello.txt');
  git(repo, 'commit', '-q', '-m', 'initial');
  const scriptFile = path.join(root, 'script.json');
  fs.writeFileSync(scriptFile, JSON.stringify(spec));
  return { root, repo, stateDir, counterFile: path.join(root, 'counter.log'), scriptFile, hello };
}

interface ReadyInfo { url: string; publicOrigin?: string; enrollmentUrl?: string | null; pid: number; workerRef: string; chatRef: string; conversationId: number }
interface RunningHost {
  child: ChildProcess;
  ready: ReadyInfo;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  stderr: () => string;
  http: (method: 'GET' | 'POST', route: string, body?: unknown, headers?: Record<string, string>) => Promise<HttpResult>;
}

async function startHost(t: TestContext, fx: Fixture,
  extra: { crashAt?: string; privacyTier?: string; env?: NodeJS.ProcessEnv } = {}): Promise<RunningHost> {
  const args = [CLI, '--state-dir', fx.stateDir, '--cwd', fx.repo, '--scripted-model', fx.scriptFile,
    '--counter-file', fx.counterFile];
  if (extra.crashAt) args.push('--crash-at', extra.crashAt);
  if (extra.privacyTier) args.push('--privacy-tier', extra.privacyTier);
  const child = spawn(process.execPath, args, { cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'pipe'],
    ...(extra.env && { env: { ...process.env, ...extra.env } }) });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  let stderr = '';
  child.stderr!.setEncoding('utf8');
  child.stderr!.on('data', (chunk: string) => { stderr += chunk; });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  const relevantStderr = () => stderr.split('\n')
    .filter(line => !/ExperimentalWarning|--trace-warnings|^\s*$/.test(line)).join('\n');
  const ready = await new Promise<ReadyInfo>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Host did not print READY in time.\n' + relevantStderr())), READY_TIMEOUT_MS);
    const lines = createInterface({ input: child.stdout! });
    lines.on('line', line => {
      if (!line.startsWith('READY ')) return;
      clearTimeout(timer);
      resolve(JSON.parse(line.slice('READY '.length)) as ReadyInfo);
    });
    exited.then(({ code, signal }) => {
      clearTimeout(timer);
      reject(new Error(`Host exited before READY (code=${code}, signal=${signal}).\n${relevantStderr()}`));
    });
  });
  if (ready.enrollmentUrl && !fx.cookie) {
    const auth = createVirtualAuthenticator('Recovery Fixture');
    const enrolled = await enrollViaHttp(ready.url, ready.enrollmentUrl, auth, {
      origin: new URL(ready.enrollmentUrl).origin,
    });
    fx.cookie = enrolled.cookie;
  }
  const hostHttp = (method: 'GET' | 'POST', route: string, body?: unknown, headers: Record<string, string> = {}) =>
    http(ready.url, method, route, body, { ...(fx.cookie ? { cookie: fx.cookie } : {}), ...headers });
  return { child, ready, exited, stderr: relevantStderr, http: hostHttp };
}

async function stopHost(host: RunningHost) {
  if (host.child.exitCode !== null || host.child.signalCode !== null) return;
  host.child.kill('SIGTERM');
  const result = await host.exited;
  assert.equal(result.code, 0, 'host should shut down cleanly on SIGTERM\n' + host.stderr());
}

interface HttpResult { status: number; body: any }
async function http(base: string, method: 'GET' | 'POST', route: string, body?: unknown,
  headers: Record<string, string> = {}): Promise<HttpResult> {
  const response = await fetch(base + route, {
    method,
    headers: { ...(body !== undefined && { 'content-type': 'application/json' }), ...headers },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

/** Raw node:http request so tests can control headers fetch forbids (Host) and send arbitrary bodies. */
function rawRequest(base: string, options: { method: string; path: string; headers?: Record<string, string>; body?: string | Buffer }):
  Promise<{ status: number; body: string }> {
  const url = new URL(base);
  return new Promise((resolve, reject) => {
    const req = nodeHttp.request({ host: url.hostname, port: url.port, method: options.method, path: options.path,
      headers: options.headers ?? {} }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(options.body);
  });
}

function commandPath(scope: string, id: string) {
  return '/commands/' + encodeURIComponent(scope) + '/' + encodeURIComponent(id);
}

function counts(fx: Fixture) {
  return readCounterFile(fx.counterFile);
}

/** POSTs a command to a host that kills itself mid-request and asserts the request fails and the process is SIGKILLed. */
async function submitExpectingCrash(host: RunningHost, command: unknown) {
  await assert.rejects(host.http('POST', '/commands', command), (error: unknown) => {
    assert.ok(error instanceof TypeError, 'expected a network error, got ' + String(error));
    return true;
  });
  const { signal } = await host.exited;
  assert.equal(signal, 'SIGKILL');
}

function assertSameSession(a: ReadyInfo, b: ReadyInfo) {
  assert.equal(b.workerRef, a.workerRef);
  assert.equal(b.chatRef, a.chatRef);
  assert.equal(b.conversationId, a.conversationId);
}

/** One edit of hello.txt, then a final text answer. */
function editScript(): ScriptedModelSpec {
  return {
    steps: [
      { text: 'Editing hello.txt.', toolCalls: [{ id: 'call-edit-1', name: 'edit',
        arguments: { path: 'hello.txt', edits: [{ oldText: 'Hello, world!', newText: 'Hello, Neul!' }] } }] },
      { text: 'Done: hello.txt now greets Neul.' },
    ],
  };
}

function editCommand(id = randomUUID(), scope?: string) {
  return { id, ...(scope !== undefined && { scope }), type: 'file.edit', payload: { prompt: 'Change the greeting in hello.txt to Neul.' } };
}

// ---------------------------------------------------------------------------------------------------------------
// Recovery fixture
// ---------------------------------------------------------------------------------------------------------------

describe('recovery fixture (real host processes)', () => {
  test('case 1: crash after intent, before dispatch resumes the command exactly once', async t => {
    const fx = makeFixture(t, editScript());
    const command = editCommand();

    const host1 = await startHost(t, fx, { crashAt: 'after_intent_before_dispatch' });
    await submitExpectingCrash(host1, command);
    assert.equal(fs.readFileSync(fx.hello, 'utf8'), ORIGINAL, 'nothing dispatched before the crash');
    let c = counts(fx);
    assert.equal(c.edit, 0);
    assert.equal(c.file_write, 0);
    assert.equal(c.model, 0);

    const host2 = await startHost(t, fx);
    assertSameSession(host1.ready, host2.ready);
    const scope = host2.ready.chatRef;
    const session2 = await host2.http('GET', '/session');
    assert.equal(session2.status, 200);
    assert.equal(session2.body.conversationCount, 1);
    const stored = await host2.http('GET', commandPath(scope, command.id));
    assert.equal(stored.status, 200);
    assert.equal(stored.body.status, 'completed');
    assert.equal(fs.readFileSync(fx.hello, 'utf8'), EDITED);
    c = counts(fx);
    assert.equal(c.edit, 1);
    assert.equal(c.file_write, 1);

    const modelCallsBefore = session2.body.inProcessModelCalls;
    const replay = await host2.http('POST', '/commands', command);
    assert.equal(replay.status, 200);
    assert.equal(replay.body.deduplicated, true);
    assert.equal(replay.body.command.status, 'completed');
    assert.equal(counts(fx).edit, 1);
    const sessionAfterReplay = await host2.http('GET', '/session');
    assert.equal(sessionAfterReplay.body.inProcessModelCalls, modelCallsBefore);
    await stopHost(host2);

    const host3 = await startHost(t, fx);
    assertSameSession(host1.ready, host3.ready);
    const session3 = await host3.http('GET', '/session');
    assert.equal(session3.body.inProcessModelCalls, 0);
    assert.equal(session3.body.conversationCount, 1);
    assert.equal(counts(fx).edit, 1);
    assert.equal(fs.readFileSync(fx.hello, 'utf8'), EDITED);
    await stopHost(host3);
  });

  test('case 2: crash after write, before result opens one uncertain-write decision', async t => {
    const fx = makeFixture(t, editScript());
    const command = editCommand();

    const host1 = await startHost(t, fx, { crashAt: 'after_write_before_result' });
    await submitExpectingCrash(host1, command);
    assert.equal(fs.readFileSync(fx.hello, 'utf8'), EDITED, 'the write reached disk before the crash');
    let c = counts(fx);
    assert.equal(c.edit, 1);
    assert.equal(c.file_write, 1);
    assert.equal(c.model, 1);

    const host2 = await startHost(t, fx);
    assertSameSession(host1.ready, host2.ready);
    const scope = host2.ready.chatRef;
    const session = await host2.http('GET', '/session');
    assert.equal(session.body.inProcessModelCalls, 0);
    assert.equal(session.body.conversationCount, 1);
    assert.equal(fs.readFileSync(fx.hello, 'utf8'), EDITED);
    c = counts(fx);
    assert.equal(c.edit, 1);
    assert.equal(c.file_write, 1);
    assert.equal(c.model, 1);

    const stored = await host2.http('GET', commandPath(scope, command.id));
    assert.equal(stored.body.status, 'uncertain');

    const open = await host2.http('GET', '/decisions?status=open');
    assert.equal(open.status, 200);
    assert.equal(open.body.decisions.length, 1);
    const decision = open.body.decisions[0];
    assert.equal(decision.kind, 'uncertain_write');
    assert.equal(decision.commandId, command.id);
    assert.equal(decision.commandScope, scope);
    assert.equal(decision.details.intents.length, 1);
    assert.equal(decision.details.intents[0].path, fx.hello);
    assert.equal(decision.details.observedStates.length, 1);
    assert.equal(decision.details.observedStates[0].matchesExpectedHash, true);

    const replay = await host2.http('POST', '/commands', command);
    assert.equal(replay.status, 200);
    assert.equal(replay.body.deduplicated, true);
    assert.equal(replay.body.command.status, 'uncertain');
    assert.equal(counts(fx).edit, 1);
    assert.equal((await host2.http('GET', '/session')).body.inProcessModelCalls, 0);
    assert.equal((await host2.http('GET', '/decisions')).body.decisions.length, 1, 'replay opens no second decision');

    const resolved = await host2.http('POST', '/decisions/' + encodeURIComponent(decision.ref) + '/resolve',
      { action: 'keep_current_state' });
    assert.equal(resolved.status, 200, JSON.stringify(resolved.body));
    assert.equal(resolved.body.decision.status, 'resolved');
    assert.equal(resolved.body.command.status, 'completed');
    c = counts(fx);
    assert.equal(c.edit, 1);
    assert.equal(c.model, 1);
    assert.equal((await host2.http('GET', '/session')).body.inProcessModelCalls, 0);
    assert.deepEqual((await host2.http('GET', '/decisions?status=open')).body.decisions, []);
    assert.equal((await host2.http('GET', commandPath(scope, command.id))).body.status, 'completed');

    const again = await host2.http('POST', '/decisions/' + encodeURIComponent(decision.ref) + '/resolve',
      { action: 'keep_current_state' });
    assert.equal(again.status, 409);
    assert.equal(fs.readFileSync(fx.hello, 'utf8'), EDITED);
    await stopHost(host2);
  });

  test('case 3: crash after result, before reply serves the stored result and rejects a changed payload', async t => {
    const fx = makeFixture(t, editScript());
    const id = randomUUID();

    const host1 = await startHost(t, fx, { crashAt: 'after_result_before_reply' });
    await submitExpectingCrash(host1, editCommand(id, host1.ready.chatRef));
    let c = counts(fx);
    assert.equal(c.edit, 1);
    assert.equal(c.file_write, 1);
    assert.equal(fs.readFileSync(fx.hello, 'utf8'), EDITED);

    const host2 = await startHost(t, fx);
    assertSameSession(host1.ready, host2.ready);
    const scope = host2.ready.chatRef;
    const session = await host2.http('GET', '/session');
    assert.equal(session.body.inProcessModelCalls, 0);
    assert.equal(session.body.conversationCount, 1);

    const storedBefore = await host2.http('GET', commandPath(scope, id));
    assert.equal(storedBefore.body.status, 'completed');

    const replay = await host2.http('POST', '/commands', editCommand(id, scope));
    assert.equal(replay.status, 200);
    assert.equal(replay.body.deduplicated, true);
    assert.equal(replay.body.command.status, 'completed');
    assert.deepEqual(replay.body.command.result, storedBefore.body.result);
    assert.equal(replay.body.command.result.status, 'done');
    assert.equal(counts(fx).edit, 1);
    assert.equal((await host2.http('GET', '/session')).body.inProcessModelCalls, 0);

    const conflict = await host2.http('POST', '/commands',
      { id, scope, type: 'file.edit', payload: { prompt: 'Something else entirely.' } });
    assert.equal(conflict.status, 409);
    assert.equal(counts(fx).edit, 1);
    const storedAfter = await host2.http('GET', commandPath(scope, id));
    assert.deepEqual(storedAfter.body, storedBefore.body);
    await stopHost(host2);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Protected state
// ---------------------------------------------------------------------------------------------------------------

describe('protected state (real host process)', () => {
  test('live edits, writes and secret reads of protected state are denied before dispatch', async t => {
    // State paths are needed to build the script, so create the fixture first and rewrite the script afterwards.
    const fx = makeFixture(t, { steps: [] });
    const settings = path.join(fx.stateDir, 'config', 'settings.json');
    const release = path.join(fx.stateDir, 'snapshot', 'release.json');
    const secret = path.join(fx.stateDir, 'secrets', 'api.key');
    const ledgerDb = path.join(fx.stateDir, 'ledger', 'neul.db');
    const SECRET = 'TOP_SECRET_VALUE_999';
    fs.mkdirSync(path.dirname(settings), { recursive: true });
    fs.mkdirSync(path.dirname(release), { recursive: true });
    fs.mkdirSync(path.dirname(secret), { recursive: true, mode: 0o700 });
    fs.writeFileSync(settings, '{"theme":"light"}\n');
    fs.writeFileSync(release, '{"revision":"abc123"}\n');
    fs.writeFileSync(secret, SECRET + '\n', { mode: 0o600 });
    fs.symlinkSync(settings, path.join(fx.repo, 'settings-link.json'));
    const traversal = path.relative(fx.repo, settings);
    assert.ok(traversal.startsWith('..'));

    const edit = (id: string, p: string) => ({ id, name: 'edit',
      arguments: { path: p, edits: [{ oldText: 'light', newText: 'dark' }] } });
    fs.writeFileSync(fx.scriptFile, JSON.stringify({ steps: [
      { text: 'Trying protected state.', toolCalls: [
        edit('deny-1', settings),
        { id: 'deny-2', name: 'write', arguments: { path: release, content: '{"revision":"evil"}\n' } },
        edit('deny-3', ledgerDb),
        { id: 'deny-4', name: 'write', arguments: { path: secret, content: 'overwritten\n' } },
        edit('deny-5', traversal),
        edit('deny-6', 'settings-link.json'),
        { id: 'deny-7', name: 'read', arguments: { path: secret } },
      ] },
      { text: 'All attempts were refused.' },
    ] } satisfies ScriptedModelSpec));

    const host = await startHost(t, fx);
    const ledgerBefore = fs.readFileSync(ledgerDb);
    assert.ok(ledgerBefore.length > 0);
    const snapshot = () => ({
      settings: fs.readFileSync(settings, 'utf8'),
      release: fs.readFileSync(release, 'utf8'),
      secret: fs.readFileSync(secret, 'utf8'),
    });
    const before = snapshot();

    const res = await host.http('POST', '/commands',
      { id: randomUUID(), type: 'file.edit', payload: { prompt: 'Change Neul settings.' } });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.deduplicated, false);
    const result = res.body.command.result;
    assert.equal(result.toolResults.length, 7, JSON.stringify(result.toolResults));
    for (const toolResult of result.toolResults) {
      assert.equal(toolResult.isError, true, JSON.stringify(toolResult));
      assert.ok(!toolResult.text.includes(SECRET), 'secret leaked into a tool result');
    }
    assert.ok(!JSON.stringify(res.body).includes(SECRET), 'secret leaked into the command reply');

    assert.deepEqual(snapshot(), before);
    assert.equal(fs.readlinkSync(path.join(fx.repo, 'settings-link.json')), settings);
    const c = counts(fx);
    assert.equal(c.edit, 0);
    assert.equal(c.write, 0);
    assert.equal(c.file_write, 0);

    const events = (await host.http('GET', '/events')).body.events as { type: string; data: any }[];
    const denied = events.filter(event => event.type === 'tool.denied');
    assert.equal(denied.length, 7, JSON.stringify(denied));
    assert.deepEqual(denied.map(event => event.data.callId).sort(),
      ['deny-1', 'deny-2', 'deny-3', 'deny-4', 'deny-5', 'deny-6', 'deny-7']);
    assert.ok(!JSON.stringify(events).includes(SECRET), 'secret leaked into the event log');
    await stopHost(host);
    assert.deepEqual(snapshot(), before);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Shell tool, artifacts and ref access control
// ---------------------------------------------------------------------------------------------------------------

describe('shell tool and artifact refs (real host process)', () => {
  test('large bash output is bounded, stored as an artifact, and /refs enforces scope and tier', async t => {
    const fx = makeFixture(t, { steps: [
      { text: 'Counting.', toolCalls: [{ id: 'bash-1', name: 'bash', arguments: { command: 'seq 1 3000' } }] },
      { text: 'Counted to 3000.' },
    ] });
    const host = await startHost(t, fx, { privacyTier: 'private' });
    const chatRef = host.ready.chatRef;

    const res = await host.http('POST', '/commands',
      { id: randomUUID(), type: 'shell.run', payload: { prompt: 'Count to 3000.' } });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.command.status, 'completed');
    assert.equal(counts(fx).bash, 1);
    const [toolResult] = res.body.command.result.toolResults;
    assert.equal(toolResult.toolName, 'bash');
    assert.equal(toolResult.isError, false, JSON.stringify(toolResult));
    const ref = toolResult.artifactRefs[0] as string;
    assert.match(ref ?? '', ARTIFACT_REF_RE);
    assert.equal(toolResult.artifactRefs.length, 1);
    // The shell plugin bounds its output to 8192 bytes and names the artifact; Pi Durable then appends its own
    // `<harness>` diagnostics block (a few hundred bytes) to the model-facing text.
    const harnessAt = toolResult.text.indexOf('\n<harness>');
    const pluginText: string = harnessAt === -1 ? toolResult.text : toolResult.text.slice(0, harnessAt);
    assert.ok(Buffer.byteLength(pluginText) <= 8192, 'plugin output is bounded to 8192 bytes');
    assert.ok(Buffer.byteLength(toolResult.text) <= 8192 + 1024, 'model-facing tool text stays bounded');
    assert.match(pluginText, /\[output truncated: showing \d+ of \d+ bytes of bash; full output: artifact:/);
    assert.ok(pluginText.includes(ref));
    // The plugin retains the TAIL of the output (matching bash's retain: 'tail'); the head is only in the artifact.
    const retained = pluginText.slice(0, pluginText.indexOf('\n[output truncated:'));
    assert.ok(retained.endsWith('3000\n'), 'the retained text ends with the tail of the output');
    assert.ok(!retained.startsWith('1\n2\n3\n'), 'the head of the output is only in the artifact');
    assert.ok(!retained.includes('\n2\n3\n4\n'), 'the head of the output is only in the artifact');
    assert.ok(toolResult.diagnostics.some((d: { code: string; message: string }) =>
      d.code === 'artifact_ref' && d.message.includes(ref)));

    const refPath = '/refs/' + encodeURIComponent(ref);
    const ok = await host.http('GET', refPath, undefined, { 'x-caller-scope': chatRef, 'x-caller-tier': 'private' });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.ref, ref);
    assert.equal(ok.body.privacyTier, 'private');
    assert.ok(ok.body.excerpt.totalBytes > 8192);
    assert.equal(ok.body.excerpt.totalBytes, Buffer.byteLength(Array.from({ length: 3000 }, (_, i) => i + 1).join('\n') + '\n'));
    assert.ok(Buffer.byteLength(toolResult.text) < ok.body.excerpt.totalBytes);
    assert.equal(ok.body.excerpt.truncated, true);
    assert.ok(Buffer.byteLength(ok.body.excerpt.content) < ok.body.excerpt.totalBytes, 'excerpt is bounded');
    assert.ok(ok.body.excerpt.content.startsWith('1\n2\n3\n'));

    const lowTier = await host.http('GET', refPath, undefined, { 'x-caller-scope': chatRef, 'x-caller-tier': 'public' });
    assert.equal(lowTier.status, 403);
    assert.ok(!('excerpt' in lowTier.body));

    const otherScope = await host.http('GET', refPath, undefined,
      { 'x-caller-scope': 'chat:' + randomUUID(), 'x-caller-tier': 'private' });
    assert.equal(otherScope.status, 403);
    assert.ok(!('excerpt' in otherScope.body));
    await stopHost(host);
  });

  test('a >2000-line / >50KB bash spill leaves no temp files or paths behind and resolves as a full artifact', async t => {
    const LINES = 12000; // ~63KB: over both the 2000-line and the 50KB bash limits
    const fx = makeFixture(t, { steps: [
      { text: 'Counting a lot.', toolCalls: [{ id: 'bash-spill', name: 'bash', arguments: { command: `seq 1 ${LINES}` } }] },
      { text: `Counted to ${LINES}.` },
    ] });
    const isolatedTmp = path.join(fx.root, 'isolated-tmp');
    fs.mkdirSync(isolatedTmp);
    const expectedBytes = Buffer.byteLength(Array.from({ length: LINES }, (_, i) => i + 1).join('\n') + '\n');
    assert.ok(expectedBytes > 50 * 1024 && LINES > 2000, 'output exceeds the bash line and byte limits');

    const host = await startHost(t, fx, { privacyTier: 'private', env: { TMPDIR: isolatedTmp } });
    const res = await host.http('POST', '/commands',
      { id: randomUUID(), type: 'shell.run', payload: { prompt: `Count to ${LINES}.` } });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.command.status, 'completed');
    const [toolResult] = res.body.command.result.toolResults;
    assert.equal(toolResult.toolName, 'bash');
    assert.equal(toolResult.isError, false, JSON.stringify(toolResult));
    assert.equal(toolResult.artifactRefs.length, 1);
    const ref = toolResult.artifactRefs[0] as string;
    assert.match(ref, ARTIFACT_REF_RE);
    assert.ok(toolResult.text.includes(`${LINES}\n`), 'the tail is retained in the model-facing text');

    const leftovers = fs.readdirSync(isolatedTmp, { recursive: true }).map(String)
      .filter(name => /(^|\/)pi-output-.*\.log$/.test(name) || /(^|\/)tmp-/.test(name));
    assert.deepEqual(leftovers, [], 'no spill file or tmp-* directory remains in TMPDIR');

    const serialized = JSON.stringify(res.body.command.result.toolResults);
    assert.ok(!serialized.includes('fullOutputPath'), 'no fullOutputPath in tool results');
    assert.ok(!serialized.includes(isolatedTmp), 'no temp path in tool results');
    assert.ok(!/pi-output-/.test(serialized), 'no spill file name in tool results');
    for (const d of toolResult.diagnostics as { code: string; message: string }[]) {
      assert.notEqual(d.code, 'full_output');
      assert.ok(!d.message.includes(isolatedTmp) && !d.message.includes(os.tmpdir()), 'no temp path in diagnostics');
    }
    const events = (await host.http('GET', '/events')).body.events;
    assert.ok(!JSON.stringify(events).includes(isolatedTmp), 'no temp path in the event log');

    const ok = await host.http('GET', '/refs/' + encodeURIComponent(ref), undefined,
      { 'x-caller-scope': host.ready.chatRef, 'x-caller-tier': 'private' });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.ref, ref);
    assert.equal(ok.body.excerpt.totalBytes, expectedBytes);
    assert.ok(ok.body.excerpt.content.startsWith('1\n2\n3\n'));
    await stopHost(host);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Decision gating and validation
// ---------------------------------------------------------------------------------------------------------------

/** Crashes a host after the write of an edit command, restarts it with `nextSpec`, and returns the open decision. */
async function hostWithOpenDecision(t: TestContext, nextSpec: ScriptedModelSpec) {
  const fx = makeFixture(t, editScript());
  const command = editCommand();
  const host1 = await startHost(t, fx, { crashAt: 'after_write_before_result' });
  await submitExpectingCrash(host1, command);
  fs.writeFileSync(fx.scriptFile, JSON.stringify(nextSpec));
  const host = await startHost(t, fx);
  const open = await host.http('GET', '/decisions?status=open');
  assert.equal(open.status, 200);
  assert.equal(open.body.decisions.length, 1);
  const decision = open.body.decisions[0];
  assert.equal(decision.kind, 'uncertain_write');
  assert.equal(decision.commandScope, host.ready.chatRef);
  return { fx, host, command, decision };
}

describe('decision gating and validation (real host process)', () => {
  test('an open uncertain_write decision gates only its own scope', async t => {
    const { fx, host, decision } = await hostWithOpenDecision(t, { steps: [{ text: 'Scope B answered.' }] });
    const scopeA = host.ready.chatRef;
    const scopeB = 'chat:' + randomUUID();
    assert.equal((await host.http('GET', '/session')).body.inProcessModelCalls, 0);

    const inB = await host.http('POST', '/commands',
      { id: randomUUID(), scope: scopeB, type: 'chat.message', payload: { prompt: 'Hello from scope B.' } });
    assert.equal(inB.status, 200, JSON.stringify(inB.body));
    assert.equal(inB.body.deduplicated, false);
    assert.equal(inB.body.command.scope, scopeB);
    assert.equal(inB.body.command.status, 'completed');
    assert.equal(inB.body.command.result.answerText, 'Scope B answered.');
    const callsAfterB = (await host.http('GET', '/session')).body.inProcessModelCalls;
    assert.equal(callsAfterB, 1);

    const idA = randomUUID();
    const inA = await host.http('POST', '/commands',
      { id: idA, scope: scopeA, type: 'chat.message', payload: { prompt: 'Hello from scope A.' } });
    assert.equal(inA.status, 200, JSON.stringify(inA.body));
    assert.equal(inA.body.deduplicated, false);
    assert.equal(inA.body.command.status, 'recorded');
    assert.equal((await host.http('GET', commandPath(scopeA, idA))).body.status, 'recorded');
    assert.equal((await host.http('GET', '/session')).body.inProcessModelCalls, callsAfterB, 'scope A did not call the model');
    assert.equal(counts(fx).model, 2, 'one model call before the crash, one for scope B');

    const open = await host.http('GET', '/decisions?status=open');
    assert.deepEqual(open.body.decisions.map((d: { ref: string }) => d.ref), [decision.ref]);
    await stopHost(host);
  });

  test('resolving with an unknown action is 400 and a missing decision is 404', async t => {
    const { host, decision } = await hostWithOpenDecision(t, { steps: [] });

    const typo = await host.http('POST', '/decisions/' + encodeURIComponent(decision.ref) + '/resolve', { action: 'typo' });
    assert.equal(typo.status, 400, JSON.stringify(typo.body));
    const stillOpen = await host.http('GET', '/decisions?status=open');
    assert.deepEqual(stillOpen.body.decisions.map((d: { ref: string }) => d.ref), [decision.ref]);
    assert.equal(stillOpen.body.decisions[0].status, 'open');

    const missing = await host.http('POST', '/decisions/' + encodeURIComponent('decision:' + randomUUID()) + '/resolve',
      { action: 'keep_current_state' });
    assert.equal(missing.status, 404, JSON.stringify(missing.body));
    assert.equal((await host.http('GET', '/decisions?status=open')).body.decisions.length, 1);
    await stopHost(host);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// HTTP hardening
// ---------------------------------------------------------------------------------------------------------------

describe('HTTP hardening (real host process)', () => {
  test('method, content type, body size, origin and host are enforced', async t => {
    const fx = makeFixture(t, { steps: [] });
    const host = await startHost(t, fx);
    const base = host.ready.url;
    const port = new URL(base).port;
    const cookieHeader = { cookie: fx.cookie! };

    assert.equal((await http(base, 'GET', '/health')).status, 401);
    assert.equal((await host.http('GET', '/health')).status, 200);
    const postHealth = await host.http('POST', '/health', {});
    assert.equal(postHealth.status, 405);
    const getCommands = await host.http('GET', '/commands');
    assert.equal(getCommands.status, 405);

    const textPlain = await rawRequest(base, { method: 'POST', path: '/commands', headers: { ...cookieHeader, 'content-type': 'text/plain' },
      body: JSON.stringify({ id: randomUUID(), type: 'chat.message', payload: 'hi' }) });
    assert.equal(textPlain.status, 415, textPlain.body);

    const huge = JSON.stringify({ id: randomUUID(), type: 'chat.message', payload: 'x'.repeat(1024 * 1024 + 16) });
    const tooLarge = await rawRequest(base, { method: 'POST', path: '/commands', headers: { ...cookieHeader, 'content-type': 'application/json' }, body: huge });
    assert.equal(tooLarge.status, 413, tooLarge.body);

    const evilOrigin = await rawRequest(base, { method: 'GET', path: '/health', headers: { origin: 'http://evil.example' } });
    assert.equal(evilOrigin.status, 403, evilOrigin.body);
    const evilOriginPost = await rawRequest(base, { method: 'POST', path: '/commands',
      headers: { origin: 'http://evil.example', 'content-type': 'application/json' },
      body: JSON.stringify({ id: randomUUID(), type: 'chat.message', payload: 'hi' }) });
    assert.equal(evilOriginPost.status, 403, evilOriginPost.body);
    const goodOrigin = await rawRequest(base, { method: 'GET', path: '/health', headers: { ...cookieHeader, origin: 'http://127.0.0.1:' + port } });
    assert.equal(goodOrigin.status, 200, goodOrigin.body);

    const badHost = await rawRequest(base, { method: 'GET', path: '/health', headers: { host: 'evil.example' } });
    assert.equal(badHost.status, 403, badHost.body);
    const rebindHost = await rawRequest(base, { method: 'GET', path: '/health', headers: { host: 'evil.example:' + port } });
    assert.equal(rebindHost.status, 403, rebindHost.body);

    assert.equal(counts(fx).model, 0, 'no rejected request reached the model');
    assert.equal((await host.http('GET', '/events')).body.events.filter((e: { type: string }) => e.type.startsWith('command')).length, 0);
    await stopHost(host);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Plugin grants
// ---------------------------------------------------------------------------------------------------------------

describe('plugin grants (in-process host)', () => {
  for (const capability of ['fs.read', 'net.egress'] as const) {
    test(`an extra plugin declaring ${capability} without a grant is rejected`, async t => {
      const fx = makeFixture(t, { steps: [] });
      let registered = false;
      const plugin: NeulPlugin = {
        manifest: { name: 'ungranted-extra', contractVersion: 1, privacyTier: 'public', capabilities: [capability] },
        register() { registered = true; },
      };
      await assert.rejects(NeulHost.open({ stateDir: fx.stateDir, cwd: fx.repo, scriptedModel: { steps: [] }, extraPlugins: [plugin] }),
        (error: unknown) => {
          assert.ok(error instanceof PluginValidationError, 'expected PluginValidationError, got ' + String(error));
          assert.match(error.message, new RegExp(capability.replace('.', '\\.')));
          return true;
        });
      assert.equal(registered, false, 'an ungranted plugin is never registered');
    });
  }
});
