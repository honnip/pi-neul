import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import { get } from 'node:http';
import { stripTypeScriptTypes } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import type { Message } from '@earendil-works/pi-ai';
import { contentText } from '@earendil-works/pi-ai';
import { Fragment, isValidElement, type ComponentChildren } from 'preact';
import { checkPluginBoundaries, checkPluginFile } from '../scripts/check-plugins.ts';
import { readCounterFile } from '../src/host/counter.ts';
import type { CrashPoint } from '../src/host/crash-points.ts';
import type { ProviderSettingsView, SettingsView } from '../src/host/models.ts';
import { NeulHost, type NeulHostOptions, type SendChatMessageResult } from '../src/host/runtime.ts';
import type { ScriptedModelSpec, ScriptedToolCall } from '../src/host/scripted-model.ts';
import { startHostServer } from '../src/host/server.ts';
import type {
  ChatRecord,
  CommandRecord,
  CreateTaskResult,
  DecisionRecord,
  EventRecord,
  GitObjectFormat,
  InstructionRecord,
  NotificationRecord,
  ProjectRecord,
  TaskDiff,
  TaskRecord,
} from '../src/kernel/index.ts';
import { isSafeUrl, MarkdownContent, parseInlineTokens, parseMarkdownBlocks } from '../src/web/markdown.ts';
import { enrollViaHttp, loginViaHttp, reauthViaHttp, VirtualAuthenticator } from './helpers/webauthn-sim.ts';

const repoRoot = path.resolve(import.meta.dirname, '..');
const webRoot = path.join(repoRoot, 'src/web');
const publicOrigin = 'https://neul-fixture.example.ts.net';
const timeout = 10_000;

type Address = { url: string; publicOrigin: string; enrollmentUrl: string | null };
type ChatEntries = Awaited<ReturnType<NeulHost['listChatEntries']>>;
type TaskInstruction = Awaited<ReturnType<NeulHost['instructTask']>>;

function workspace(t: TestContext) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'neul-stage2c-')));
  const cwd = path.join(root, 'workspace');
  const stateDir = path.join(root, 'state');
  fs.mkdirSync(cwd);
  const cleanup: (() => void | Promise<void>)[] = [];
  t.after(async () => {
    try {
      for (const close of cleanup.reverse()) await close();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  async function open(options: Omit<NeulHostOptions, 'cwd' | 'stateDir'> = {}) {
    const host = await NeulHost.open({ cwd, stateDir, scriptedModel: { steps: [] }, ...options });
    cleanup.push(() => host.close());
    const server = await startHostServer(host, { port: 0, publicOrigin });
    cleanup.push(async () => {
      const closed = server.close();
      server.server.closeAllConnections();
      await closed;
    });
    return { host, server };
  }

  return { root, cwd, stateDir, cleanup, open };
}

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
  cookie?: string;
  body?: unknown;
  status?: number;
  accept?: string;
}

function send(address: Address, route: string, options: RequestOptions = {}) {
  const { method = 'GET', cookie, body, accept = 'application/json' } = options;
  return fetch(address.url + route, {
    method,
    headers: {
      origin: address.publicOrigin,
      accept,
      ...(cookie && { cookie }),
      ...(body !== undefined && { 'content-type': 'application/json' }),
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(timeout),
  });
}

async function request(address: Address, route: string, options: RequestOptions = {}) {
  const response = await send(address, route, options);
  const body = await response.text();
  assert.equal(response.status, options.status ?? 200, `${options.method ?? 'GET'} ${route}: ${body.slice(0, 500)}`);
  return { body, headers: response.headers };
}

async function json<T>(address: Address, route: string, options: RequestOptions = {}): Promise<T> {
  const { body, headers } = await request(address, route, options);
  assert.match(headers.get('content-type') ?? '', /^application\/json\b/i, route);
  return JSON.parse(body) as T;
}

function enrollmentUrl(address: Address): string {
  assert.ok(address.enrollmentUrl, 'first start must issue an enrollment link');
  return address.enrollmentUrl;
}

async function enroll(address: Address, authenticator = new VirtualAuthenticator('Owner')) {
  return enrollViaHttp(address.url, enrollmentUrl(address), authenticator, { origin: address.publicOrigin });
}

async function addPhone(address: Address, laptop: VirtualAuthenticator, cookie: string) {
  await reauthViaHttp(address.url, cookie, laptop, { origin: address.publicOrigin });
  const { url } = await json<{ url: string }>(address, '/api/auth/enrollment-links', {
    method: 'POST', cookie, body: { label: 'Phone' },
  });
  const phone = new VirtualAuthenticator('Phone');
  const session = await enrollViaHttp(address.url, url, phone, { origin: address.publicOrigin });
  assert.equal(session.passkey.label, 'Phone');
  assert.notEqual(session.cookie, cookie);
  const { search } = new URL(url);
  assert.equal((await json<{ validToken: boolean }>(address, '/enroll' + search)).validToken, false);
  return { phone, ...session };
}

async function createChat(address: Address, cookie: string, title: string) {
  return (await json<{ chat: ChatRecord }>(address, '/api/chats', {
    method: 'POST', status: 201, cookie, body: { title, privacyTier: 'public' },
  })).chat;
}

function chatMessage(address: Address, cookie: string, chatRef: string, content: string, wait = true) {
  return json<SendChatMessageResult>(address, `/api/chats/${chatRef}/messages`, {
    method: 'POST', cookie, body: { content, wait },
  });
}

function chatEntries(address: Address, cookie: string, chatRef: string) {
  return json<ChatEntries>(address, `/api/chats/${chatRef}/messages`, { cookie });
}

async function events(address: Address, cookie: string) {
  return (await json<{ events: EventRecord[] }>(address, '/events', { cookie })).events;
}

async function decisions(address: Address, cookie: string, status?: DecisionRecord['status']) {
  const query = status ? `?status=${status}` : '';
  return (await json<{ decisions: DecisionRecord[] }>(address, '/api/decisions' + query, { cookie })).decisions;
}

async function approveUncheckedMerge(address: Address, cookie: string, task: TaskRecord) {
  assert.equal(task.status, 'waiting_owner', task.error ?? undefined);
  const decision = (await decisions(address, cookie, 'open')).find(
    row => row.kind === 'unchecked_merge' && row.subjectRef === task.taskRef,
  );
  assert.ok(decision);
  const approved = await json<{ task: TaskRecord; decision: DecisionRecord }>(
    address, `/api/decisions/${encodeURIComponent(decision.ref)}/resolve`,
    { method: 'POST', cookie, status: 200, body: { action: 'approve' } },
  );
  assert.equal(approved.task.status, 'completed');
  assert.equal(approved.decision.status, 'resolved');
  return approved;
}

async function taskCreation(address: Address, cookie: string, body: unknown) {
  const result = await json<CreateTaskResult>(address, '/api/tasks', { method: 'POST', status: 201, cookie, body });
  assert.equal(result.kind, 'created');
  return result;
}

function webTypeScriptFiles() {
  return fs.readdirSync(webRoot, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.ts'))
    .map(entry => path.relative(webRoot, path.join(entry.parentPath, entry.name)))
    .sort();
}

const vendorImports = {
  preact: '/vendor/preact.js',
  'preact/hooks': '/vendor/preact-hooks.js',
  '@preact/signals': '/vendor/preact-signals.js',
  '@preact/signals-core': '/vendor/preact-signals-core.js',
  htm: '/vendor/htm.js',
  'htm/preact': '/vendor/htm-preact.js',
};

const externalCdn = /https?:\/\/cdn|unpkg|jsdelivr|esm\.sh|cdnjs|skypack|esm\.run|jspm\.io/i;

function assertAppShell(body: string, headers: Headers) {
  assert.match(headers.get('content-type') ?? '', /^text\/html\b/i);
  assert.equal(headers.get('x-content-type-options'), 'nosniff');
  const csp = (headers.get('content-security-policy') ?? '').split(';').map(directive => directive.trim());
  const importMap = /<script\b[^>]*type="importmap"[^>]*nonce="([^"]+)"[^>]*>([\s\S]*?)<\/script>/i.exec(body);
  assert.ok(importMap, 'shell has a nonced import map');
  const [, nonce, map] = importMap;
  assert.match(nonce, /^[a-z\d+/=_-]+$/i);
  assert.deepEqual(JSON.parse(map), { imports: vendorImports });
  const module = /<script\b[^>]*type="module"[^>]*nonce="([^"]+)"[^>]*src="([^"]+)"[^>]*><\/script>/i.exec(body);
  assert.ok(module, 'shell has a nonced module entry point');
  assert.deepEqual(module.slice(1), [nonce, '/app/main.ts']);
  assert.equal([...body.matchAll(/<script\b/gi)].length, 2);
  for (const directive of [`script-src 'self' 'nonce-${nonce}'`, "object-src 'none'", "base-uri 'none'", "frame-ancestors 'none'"]) {
    assert.ok(csp.includes(directive), `missing CSP directive ${directive}`);
  }
  assert.doesNotMatch(body, externalCdn);
}

function rawGet(address: Address, route: string, cookie?: string) {
  const { hostname, port } = new URL(address.url);
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    // Pass the raw request target so the HTTP client cannot normalize dot segments.
    get({ hostname, port, path: route, headers: { origin: address.publicOrigin, ...(cookie && { cookie }) },
      signal: AbortSignal.timeout(timeout) }, async response => {
      try {
        const chunks: Buffer[] = [];
        for await (const chunk of response) chunks.push(Buffer.from(chunk));
        resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') });
      } catch (error) {
        reject(error);
      }
    }).once('error', reject);
  });
}

test('the no-build PWA serves local ESM and nonced shells while owner APIs require a session', async t => {
  const { host, server } = await workspace(t).open();
  const ownerTitle = 'Private Stage 2C shell canary';
  const ownerChat = await host.createChat({ title: ownerTitle, privacyTier: 'private' });
  const link = new URL(enrollmentUrl(server));
  const token = link.searchParams.get('token');
  assert.ok(token);

  const locked = await request(server, '/', { accept: 'text/html', status: 401 });
  assert.match(locked.headers.get('content-type') ?? '', /^text\/html\b/i);
  assert.match(locked.headers.get('content-security-policy') ?? '', /(?:^|;\s*)script-src 'none'(?:;|$)/);
  assert.match(locked.body, /Enrollment Required/i);
  assert.doesNotMatch(locked.body, /<script\b/i);
  for (const value of [ownerTitle, ownerChat.chatRef, token]) {
    assert.ok(!locked.body.includes(value), 'enrollment-required page leaked fixture data');
  }

  const modules = await Promise.all(Object.values(vendorImports).map(async route => {
    const { body, headers } = await request(server, route);
    assert.match(headers.get('content-type') ?? '', /^application\/javascript\b/i, route);
    assert.equal(headers.get('x-content-type-options'), 'nosniff', route);
    assert.match(body, /\bexport\b/, route);
    assert.doesNotMatch(body, externalCdn, route);
    return [route, body];
  }));

  for (const [asset, mime] of [
    ['/manifest.webmanifest', /^application\/manifest\+json\b/i],
    ['/sw.js', /^application\/javascript\b/i],
    ['/icon.svg', /^image\/svg\+xml\b/i],
    ['/app/styles.css', /^text\/css\b/i],
  ] as const) {
    const { body, headers } = await request(server, asset);
    assert.match(headers.get('content-type') ?? '', mime, asset);
    assert.ok(body.trim(), `${asset} was empty`);
  }

  const files = webTypeScriptFiles();
  for (const entry of ['main.ts', 'api.ts', 'state.ts', 'sse.ts', 'webauthn.ts', 'markdown.ts',
    'views/auth.ts', 'views/board.ts', 'views/chats.ts', 'views/settings.ts', 'views/inbox.ts']) {
    assert.ok(files.includes(entry), `missing client entry ${entry}`);
  }
  const appModules = await Promise.all(files.map(async file => {
    const route = `/app/${file}`;
    const { body, headers } = await request(server, route);
    assert.match(headers.get('content-type') ?? '', /^application\/javascript\b/i, route);
    assert.equal(headers.get('x-content-type-options'), 'nosniff', route);
    assert.doesNotMatch(body, externalCdn, route);
    assert.equal(stripTypeScriptTypes(body, { mode: 'strip' }), body, `${route} still contains TypeScript`);
    return [route, body];
  }));
  // Node 22 exposes SourceTextModule behind this flag. Parse the actual responses without evaluating them.
  execFileSync(process.execPath, ['--experimental-vm-modules', '--no-warnings', '--input-type=module', '--eval', `
    import { readFileSync } from 'node:fs';
    import { SourceTextModule } from 'node:vm';
    for (const [identifier, source] of JSON.parse(readFileSync(0, 'utf8'))) {
      try { new SourceTextModule(source, { identifier }); }
      catch (error) { throw new Error(identifier + ': ' + error.message, { cause: error }); }
    }
  `], { input: JSON.stringify([...modules, ...appModules]), timeout });

  const traversalPaths = ['/app/../host/server.ts', '/app/%2e%2e/host/server.ts', '/app/%2e%2e%2fhost/server.ts'];
  function assertNoServerCode(body: string) {
    assert.doesNotMatch(body, /\b(?:startHostServer|resolvePublicOrigin|createServer|IncomingMessage)\b/);
  }

  for (const route of traversalPaths) {
    const result = await rawGet(server, route);
    // The server normalizes dot segments before routing. Before enrollment, its auth gate can reject that normalized path.
    const allowed = route.includes('%2f') ? [400, 403, 404] : [400, 401, 403, 404];
    assert.ok(allowed.includes(result.status), `${route}: ${result.status}`);
    assertNoServerCode(result.body);
  }

  const enrollmentRoute = link.pathname + link.search;
  assert.deepEqual(await json(server, enrollmentRoute), {
    ok: true, mode: 'enroll', enrolled: false, validToken: true,
  });
  const enrollmentPage = await request(server, enrollmentRoute, { accept: 'text/html' });
  assertAppShell(enrollmentPage.body, enrollmentPage.headers);
  for (const value of [ownerTitle, ownerChat.chatRef, token]) {
    assert.ok(!enrollmentPage.body.includes(value), 'enrollment shell leaked fixture data');
  }

  const owner = new VirtualAuthenticator('Private device label Stage 2C');
  const { cookie } = await enroll(server, owner);
  assert.equal((await json<{ validToken: boolean }>(server, enrollmentRoute)).validToken, false);
  for (const route of traversalPaths) {
    const result = await rawGet(server, route, cookie);
    assert.ok([400, 403, 404].includes(result.status), `${route}: ${result.status}`);
    assertNoServerCode(result.body);
  }

  for (const route of ['/board', '/chats', '/inbox', '/settings']) {
    const page = await request(server, route, { accept: 'text/html' });
    assertAppShell(page.body, page.headers);
    for (const value of [ownerTitle, ownerChat.chatRef, owner.label, owner.credentialId, token, cookie]) {
      assert.ok(!page.body.includes(value), `${route} leaked owner data`);
    }
  }

  for (const route of ['/api/chats', '/api/tasks', '/events/stream', '/events', '/api/decisions']) {
    const denied = await json<{ code: string }>(server, route, { status: 401 });
    assert.equal(denied.code, 'auth_required', route);
    assert.ok(!JSON.stringify(denied).includes(ownerTitle));
  }
  const deniedWrite = await json<{ code: string }>(server, '/api/chats', {
    method: 'POST', status: 401, body: { title: 'Unauthenticated write' },
  });
  assert.equal(deniedWrite.code, 'auth_required');
  assert.ok(!host.listChats().some(chat => chat.title === 'Unauthenticated write'));
});

test('--insecure-no-auth serves the app shell and owner APIs on localhost without passkeys', async t => {
  const { cwd, stateDir, cleanup } = workspace(t);
  const host = await NeulHost.open({ cwd, stateDir, scriptedModel: { steps: [] } });
  cleanup.push(() => host.close());

  await assert.rejects(
    startHostServer(host, { port: 0, insecureNoAuth: true, publicOrigin: 'https://neul.example.ts.net' }),
    /localhost|invalid_public_origin/i,
  );

  // No publicOrigin: the server defaults to its own http://localhost:<port> origin.
  const server = await startHostServer(host, { port: 0, insecureNoAuth: true });
  cleanup.push(async () => {
    const closed = server.close();
    server.server.closeAllConnections();
    await closed;
  });
  assert.match(server.publicOrigin, /^http:\/\/localhost:\d+$/);
  assert.equal(host.auth.hasEnrolledPasskeys(), false, 'test mode must not enroll a passkey');

  const shell = await send(server, '/', { accept: 'text/html' });
  const shellBody = await shell.text();
  assert.equal(shell.status, 200, shellBody.slice(0, 500));
  assert.equal(shell.headers.get('set-cookie'), null);
  assertAppShell(shellBody, shell.headers);

  const enrollPage = await fetch(server.url + '/enroll', {
    headers: { origin: server.publicOrigin, accept: 'text/html' },
    redirect: 'manual',
    signal: AbortSignal.timeout(timeout),
  });
  await enrollPage.body?.cancel();
  assert.equal(enrollPage.status, 302);
  assert.equal(enrollPage.headers.get('location'), '/');

  const status = await json<{
    enrolled: boolean; authenticated: boolean; authDisabled?: boolean; session?: unknown;
  }>(server, '/api/auth/status');
  assert.equal(status.enrolled, true);
  assert.equal(status.authenticated, true);
  assert.equal(status.authDisabled, true);
  assert.ok(status.session && typeof status.session === 'object', 'test mode reports a synthetic session');

  const settings = await json<SettingsView>(server, '/api/settings');
  assert.ok(settings && typeof settings === 'object');
  const { chat } = await json<{ chat: ChatRecord }>(server, '/api/chats', {
    method: 'POST', status: 201, body: { title: 'No-auth Stage 2C chat', privacyTier: 'public' },
  });
  assert.equal(chat.title, 'No-auth Stage 2C chat');
  assert.ok(host.listChats().some(record => record.chatRef === chat.chatRef));

  for (const file of ['main.ts', 'api.ts', 'views/settings.ts']) {
    const route = `/app/${file}`;
    const { body } = await request(server, route);
    assert.equal(stripTypeScriptTypes(body, { mode: 'strip' }), body, `${route} still contains TypeScript`);
  }
  const main = (await request(server, '/app/main.ts')).body;
  assert.match(main, /authDisabled/);
  assert.match(main, /--insecure-no-auth/);
});

test('client CSS defines the visual palette, responsive layout, and native modal styling', () => {
  const css = fs.readFileSync(path.join(webRoot, 'styles.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const root = /:root\s*\{([^}]+)}/.exec(css)?.[1];
  assert.ok(root);
  for (const color of ['#EAECF0', '#F4F5F7', '#FFFFFF', '#D6D9DF', '#1A202A', '#5F6877', '#3A7D9B']) {
    assert.match(root, new RegExp(`--[a-z-]+:\\s*${color}\\s*;`, 'i'));
  }
  assert.match(css, /@media\s*\(\s*max-width\s*:\s*\d+px\s*\)\s*\{/i);
  assert.match(css, /dialog:modal\s*\{[^}]*\boverflow-y\s*:\s*auto\b/i);
  for (const [, selectors, declarations] of css.matchAll(/([^{}]+)\{([^{}]*)}/g)) {
    if (/(?:^|,)\s*(?:html|body)\b/i.test(selectors)) {
      assert.doesNotMatch(declarations, /\boverflow(?:-[xy])?\s*:\s*hidden\b/i, selectors.trim());
    }
  }
});

interface RenderedElement {
  tag: string;
  props: Record<string, unknown>;
  text: string;
}

function inspectMarkdown(content: string) {
  const elements: RenderedElement[] = [];
  function visit(child: ComponentChildren): string {
    if (child == null || typeof child === 'boolean') return '';
    if (Array.isArray(child)) return child.map(visit).join('');
    if (!isValidElement(child)) {
      assert.equal(typeof child, 'string');
      return String(child);
    }
    assert.equal(typeof child.type, 'string', 'Markdown should render native elements');
    const props = child.props as Record<string, unknown> & { children?: ComponentChildren };
    const el = { tag: String(child.type), props, text: '' };
    elements.push(el);
    el.text = visit(props.children);
    return el.text;
  }
  const markdown = MarkdownContent({ content });
  assert.ok(isValidElement(markdown));
  assert.equal(markdown.type, Fragment);
  const text = visit((markdown.props as { children?: ComponentChildren }).children);
  return { elements, text };
}

test('Markdown parses and renders headings, lists, quotes, fences, emphasis, and safe links', () => {
  const inline = '`inline` **bold** *italic* _also italic_ ~~deleted~~ [docs](https://example.invalid/docs)';
  const content = [
    '# One', '## Two', '### Three', '#### Four', '', '> Quoted **text**', '',
    '- First', '* Second', '', '3. Third', '4. Fourth', '', '---', '',
    '```ts', 'const sample: string = "<b>literal</b>";', '```', '', inline,
  ].join('\n');
  const blocks = parseMarkdownBlocks(content);
  assert.deepEqual(blocks.map(block => block.type), [
    'heading', 'heading', 'heading', 'heading', 'blockquote', 'list', 'list', 'hr', 'code', 'paragraph',
  ]);
  assert.deepEqual(blocks.flatMap(block => block.type === 'heading' ? [block.level] : []), [1, 2, 3, 4]);
  assert.deepEqual(blocks.find(block => block.type === 'code'), {
    type: 'code', lang: 'ts', text: 'const sample: string = "<b>literal</b>";\n',
  });
  assert.deepEqual(parseInlineTokens(inline).filter(token => token.type !== 'text').map(token => token.type),
    ['code', 'bold', 'italic', 'italic', 'strikethrough', 'link']);

  const { elements } = inspectMarkdown(content);
  assert.deepEqual(elements.map(el => el.tag), [
    'h1', 'h2', 'h3', 'h4', 'blockquote', 'p', 'strong', 'ul', 'li', 'li',
    'ol', 'li', 'li', 'hr', 'pre', 'code', 'p', 'code', 'strong', 'em', 'em', 'del', 'a',
  ]);
  assert.deepEqual(elements.filter(el => el.tag === 'li').map(el => el.text), ['First', 'Second', 'Third', 'Fourth']);
  assert.equal(elements.find(el => el.tag === 'blockquote')?.text, 'Quoted text');
  assert.equal(elements.find(el => el.tag === 'ol')?.props.start, 3);
  assert.equal(elements.find(el => el.tag === 'pre')?.props.class, 'md-pre');
  const code = elements.find(el => el.props['data-lang'] === 'ts');
  assert.equal(code?.tag, 'code');
  assert.equal(code.text, 'const sample: string = "<b>literal</b>";\n');
  const link = elements.find(el => el.tag === 'a');
  assert.ok(link);
  assert.deepEqual([link.text, link.props.href, link.props.rel, link.props.target], [
    'docs', 'https://example.invalid/docs', 'noopener noreferrer', '_blank',
  ]);
  for (const url of ['https://example.invalid/docs', 'http://example.invalid', 'mailto:owner@example.invalid', '/board', './notes', '../notes', '#diff']) {
    assert.equal(isSafeUrl(url), true, url);
  }
});

test('Markdown treats raw HTML as text and drops link destinations with unsafe schemes', () => {
  const htmlPayloads = ['<script>alert(1)</script>', '<img src=x onerror=alert(1)>', '<svg onload=alert(1)>'];
  const unsafeUrls = [
    'javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'data:text/html,<script>alert(1)</script>', 'vbscript:msgbox(1)',
    'java\tscript:alert(1)', '//example.invalid', '/\\example.invalid',
  ];

  for (const content of htmlPayloads) {
    assert.deepEqual(parseInlineTokens(content), [{ type: 'text', text: content }]);
    for (const [markdown, tags, expected] of [
      [content, ['p'], content],
      ['`' + content + '`', ['p', 'code'], content],
      ['```html\n' + content + '\n```', ['pre', 'code'], content + '\n'],
    ] as const) {
      const rendered = inspectMarkdown(markdown);
      assert.deepEqual(rendered.elements.map(el => el.tag), tags, markdown);
      assert.equal(rendered.text, expected);
      assert.ok(rendered.elements.every(el => !Object.hasOwn(el.props, 'href')));
    }
  }

  for (const url of unsafeUrls) {
    assert.equal(isSafeUrl(url), false, url);
    const content = `[click](${url})`;
    assert.deepEqual(parseInlineTokens(content), [{ type: 'text', text: '[click]' }], url);
    const rendered = inspectMarkdown(content);
    assert.deepEqual(rendered.elements.map(el => el.tag), ['p'], url);
    assert.ok(rendered.elements.every(el => !Object.hasOwn(el.props, 'href')));
    assert.equal(rendered.text, '[click]');
  }
  for (const file of webTypeScriptFiles()) {
    assert.doesNotMatch(fs.readFileSync(path.join(webRoot, file), 'utf8'),
      /\b(?:innerHTML|outerHTML|dangerouslySetInnerHTML)\b/, file);
  }
});

test('unclassified faux explains the Settings fix and accepts the same chat message after classification', async t => {
  const { host, server } = await workspace(t).open({
    autoClassifyFaux: false,
    scriptedModel: { steps: [{ text: 'Classified faux response' }] },
  });
  const laptop = new VirtualAuthenticator('Laptop');
  const enrolled = await enroll(server, laptop);
  const { cookie } = await loginViaHttp(server.url, laptop, { origin: server.publicOrigin });
  assert.notEqual(cookie, enrolled.cookie);
  const chat = await createChat(server, cookie, 'Classification');
  const before = await json<SettingsView>(server, '/api/settings', { cookie });
  assert.equal(before.providers.find(provider => provider.id === 'faux')?.privacyTier, null);
  const prompt = 'Classify the scripted model';
  const denied = await chatMessage(server, cookie, chat.chatRef, prompt);
  assert.equal(denied.ok, false);
  assert.equal(denied.instruction.status, 'failed');
  assert.match(denied.error ?? '', /open Settings.*classify.*privacy tier/i);
  const deniedEvents = (await events(server, cookie)).filter(ev => ev.ref === chat.chatRef && ev.type === 'model.denied');
  assert.equal(deniedEvents.length, 1);
  assert.equal(deniedEvents[0].commandId, denied.turnRef);
  assert.deepEqual(deniedEvents[0].data, {
    scope: chat.chatRef, code: 'unclassified_model', reason: denied.error, requiredTier: 'public', settingsPath: '/settings',
  });
  assert.equal(host.inProcessModelCalls, 0);

  const configured = await json<{ provider: ProviderSettingsView }>(server, '/api/settings/providers/faux', {
    method: 'PUT', cookie, body: { privacyTier: 'public', enabled: true },
  });
  assert.deepEqual(configured.provider.eligibleFor, ['public']);
  const retried = await chatMessage(server, cookie, chat.chatRef, prompt);
  assert.equal(retried.ok, true);
  assert.equal(retried.instruction.status, 'completed');
  assert.notEqual(retried.turnRef, denied.turnRef);
  assert.equal(retried.answerText, 'Classified faux response');
  assert.equal(host.inProcessModelCalls, 1);
});

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Neul Fixture',
    '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgSign=false', ...args], {
    cwd, encoding: 'utf8', timeout,
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_SYSTEM: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
      GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
    },
  }).trim();
}

function commitFixture(dir: string, content: string, label: string) {
  fs.writeFileSync(path.join(dir, 'app.txt'), content);
  git(dir, 'add', 'app.txt');
  git(dir, 'commit', '--quiet', '-m', label);
  return git(dir, 'rev-parse', 'HEAD');
}

function initRepo(dir: string, format: GitObjectFormat) {
  fs.mkdirSync(dir);
  git(dir, 'init', '--quiet', '--initial-branch=main', `--object-format=${format}`);
  return commitFixture(dir, 'original fixture line\n', 'Initial fixture');
}

async function bounded<T>(pending: Promise<T>, description: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([pending, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timed out waiting for ${description}`)), timeout);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

async function startCliFixture(ws: ReturnType<typeof workspace>, spec: ScriptedModelSpec, crashAt?: CrashPoint) {
  const script = path.join(ws.root, 'model.json');
  const counter = path.join(ws.root, 'counter.log');
  fs.writeFileSync(script, JSON.stringify(spec));
  const child = spawn(process.execPath, [path.join(repoRoot, 'src/host/cli.ts'),
    '--cwd', ws.cwd, '--state-dir', ws.stateDir, '--public-origin', publicOrigin,
    '--scripted-model', script, '--counter-file', counter, ...(crashAt ? ['--crash-at', crashAt] : []),
  ], { stdio: ['ignore', 'pipe', 'pipe'] });

  const ready = Promise.withResolvers<Address>();
  const exited = Promise.withResolvers<{ code: number | null; signal: NodeJS.Signals | null }>();
  const links: string[] = [];
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
  const output = createInterface({ input: child.stdout });
  output.on('line', line => {
    if (line.startsWith('ENROLLMENT_LINK ')) links.push(line.slice('ENROLLMENT_LINK '.length));
    if (line.startsWith('READY ')) {
      try {
        ready.resolve(JSON.parse(line.slice('READY '.length)) as Address);
      } catch (error) {
        ready.reject(error);
      }
    }
  });
  child.once('error', error => ready.reject(error));
  child.once('close', (code, signal) => {
    ready.reject(new Error(`Fixture exited before READY (${code ?? signal})\n${stderr}`));
    exited.resolve({ code, signal });
  });
  async function stop() {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    output.close();
    return bounded(exited.promise, 'fixture process to exit');
  }
  ws.cleanup.push(async () => { await stop(); });
  const address = await bounded(ready.promise, 'fixture host to start');
  assert.deepEqual(links, [enrollmentUrl(address)], 'the CLI prints exactly one first-run enrollment link');
  return { address, counter, exited: exited.promise, stop };
}

test('a phone reconnects, reviews a SHA-256 chat task diff, and cannot overwrite the laptop recovery decision', async t => {
  const ws = workspace(t);
  const recoveryFile = path.join(ws.cwd, 'recovery.txt');
  fs.writeFileSync(recoveryFile, 'before crash\n');
  const crashed = await startCliFixture(ws, {
    steps: [{ toolCalls: [{
      id: 'edit-before-crash', name: 'edit',
      arguments: { path: 'recovery.txt', edits: [{ oldText: 'before crash', newText: 'after write' }] },
    }] }],
  }, 'after_write_before_result');
  const laptop = new VirtualAuthenticator('Laptop');
  const laptopSession = await enroll(crashed.address, laptop);
  const { cookie } = laptopSession;
  const phoneDevice = await addPhone(crashed.address, laptop, cookie);

  const command = { id: 'stage2c-crash-write', type: 'file.edit', payload: { prompt: 'Update recovery.txt once' } };
  await assert.rejects(send(crashed.address, '/commands', { method: 'POST', cookie, body: command }), /fetch failed/i);
  assert.deepEqual(await bounded(crashed.exited, 'crash at the write checkpoint'), { code: null, signal: 'SIGKILL' });
  assert.equal(fs.readFileSync(recoveryFile, 'utf8'), 'after write\n');
  assert.equal(readCounterFile(crashed.counter).edit, 1);

  const newContent = 'updated only in the task worktree\n';
  const { host, server } = await ws.open({
    scriptedModel: { steps: [
      { toolCalls: [{ name: 'write', arguments: { path: 'app.txt', content: newContent } }] },
      { text: 'SHA-256 task edit finished' },
    ] },
  });
  assert.equal(server.enrollmentUrl, null);
  assert.equal(host.inProcessModelCalls, 0, 'opening the interrupted state must not replay the model');
  const reconnected = await loginViaHttp(server.url, phoneDevice.phone, { origin: server.publicOrigin });
  assert.notEqual(reconnected.cookie, phoneDevice.cookie);
  assert.notEqual(reconnected.cookie, cookie);
  assert.equal(reconnected.passkey.id, phoneDevice.passkey.id);

  const [openDecision] = await decisions(server, reconnected.cookie, 'open');
  assert.ok(openDecision);
  assert.equal(openDecision.kind, 'uncertain_write');
  assert.equal(openDecision.commandId, command.id);
  assert.equal(openDecision.subjectRef, host.session.chatRef);
  const details = openDecision.details as { observedStates: { path: string; matchesExpectedHash: boolean }[] };
  assert.equal(details.observedStates.length, 1);
  assert.equal(details.observedStates[0].path, recoveryFile);
  assert.equal(details.observedStates[0].matchesExpectedHash, true);
  const replayed = await json<{ deduplicated: boolean; command: CommandRecord }>(server, '/commands', {
    method: 'POST', cookie, body: command,
  });
  assert.equal(replayed.deduplicated, true);
  assert.equal(replayed.command.status, 'uncertain');
  assert.deepEqual(await decisions(server, cookie, 'open'), [openDecision]);
  assert.equal(host.inProcessModelCalls, 0);

  const source = path.join(ws.root, 'sha256-source');
  const initial = initRepo(source, 'sha256');
  assert.match(initial, /^[a-f0-9]{64}$/);
  const { project } = await json<{ project: ProjectRecord }>(server, '/api/projects', {
    method: 'POST', status: 201, cookie,
    body: { name: 'SHA-256 fixture', sourceType: 'server_path', sourceUri: source, privacyTier: 'private' },
  });
  assert.equal(project.objectFormat, 'sha256');
  assert.equal(project.headCommit, initial);
  const reviewChat = await createChat(server, cookie, 'Review worktree changes');
  const input = {
    projectRef: project.projectRef, originKind: 'chat', originChatRef: reviewChat.chatRef,
    title: 'Edit SHA-256 fixture', prompt: 'Update app.txt',
  };
  const draft = await json<CreateTaskResult>(server, '/api/tasks', { method: 'POST', cookie, body: input });
  assert.equal(draft.kind, 'confirmation_required');
  assert.equal(draft.reason, 'tier_escalation');
  assert.equal(draft.targetTier, 'private');
  assert.deepEqual(await json(server, '/api/tasks', { cookie }), { tasks: [] });
  assert.equal((await chatEntries(server, cookie, reviewChat.chatRef)).chat.privacyTier, 'public');

  const awaitingApproval = await taskCreation(server, cookie, { ...input, confirmTierEscalation: true, wait: true });
  await host.waitForTaskIdle(awaitingApproval.task.taskRef);
  const { task, decision: mergeDecision } = await approveUncheckedMerge(server, cookie, awaitingApproval.task);
  assert.equal(task.originChatRef, reviewChat.chatRef);
  assert.equal(task.status, 'completed', task.error ?? undefined);
  assert.equal(task.privacyTier, 'private');
  assert.equal(task.baseCommit, initial);
  assert.match(task.headCommit ?? '', /^[a-f0-9]{64}$/);
  assert.notEqual(task.headCommit, initial);
  const taskPath = `/api/tasks/${task.taskRef}`;
  const { diff } = await json<{ diff: TaskDiff }>(server, taskPath + '/diff', { cookie: reconnected.cookie });
  assert.equal(diff.taskRef, task.taskRef);
  assert.equal(diff.objectFormat, 'sha256');
  assert.equal(diff.baseCommit, initial);
  assert.deepEqual(diff.files.map(({ path, status, additions, deletions }) => ({ path, status, additions, deletions })),
    [{ path: 'app.txt', status: 'modified', additions: 1, deletions: 1 }]);
  const patch = await request(server, taskPath + '/patch', { cookie: reconnected.cookie, accept: 'text/plain' });
  assert.match(patch.headers.get('content-type') ?? '', /^text\/plain\b/i);
  assert.equal(patch.body, diff.patch);
  assert.match(patch.body, /^-original fixture line$/m);
  assert.match(patch.body, /^\+updated only in the task worktree$/m);
  assert.equal(fs.readFileSync(path.join(source, 'app.txt'), 'utf8'), 'original fixture line\n');
  assert.equal(git(source, 'rev-parse', 'HEAD'), initial);
  assert.equal(git(source, 'status', '--porcelain'), '');

  const resolution = { action: 'keep_current_state', note: 'Laptop checked the recovered file' };
  const decisionRoute = `/api/decisions/${openDecision.ref}/resolve`;
  const accepted = await json<{ decision: DecisionRecord; command: CommandRecord }>(server, decisionRoute, {
    method: 'POST', cookie, body: resolution,
  });
  assert.equal(accepted.decision.status, 'resolved');
  assert.equal(accepted.command.status, 'completed');
  assert.deepEqual(accepted.decision.resolution, resolution);
  await json(server, decisionRoute, {
    method: 'POST', cookie: reconnected.cookie, status: 409,
    body: { action: 'keep_current_state', note: 'Late phone answer' },
  });
  const resolved = await decisions(server, reconnected.cookie);
  assert.equal(resolved.length, 2);
  assert.deepEqual(resolved.find(row => row.ref === openDecision.ref), accepted.decision);
  assert.deepEqual(resolved.find(row => row.ref === mergeDecision.ref), mergeDecision);
  assert.deepEqual(await decisions(server, cookie, 'open'), []);
  assert.equal((await events(server, cookie)).filter(ev => ev.type === 'decision.resolved' && ev.ref === openDecision.ref).length, 1);
  assert.equal(readCounterFile(crashed.counter).edit, 1);
  assert.equal(fs.readFileSync(recoveryFile, 'utf8'), 'after write\n');

  await reauthViaHttp(server.url, cookie, laptop, { origin: server.publicOrigin });
  const revoked = await json<{ revokedSessions: number }>(server, `/api/auth/passkeys/${phoneDevice.passkey.id}`, {
    method: 'DELETE', cookie,
  });
  assert.equal(revoked.revokedSessions, 2);
  for (const phoneCookie of [phoneDevice.cookie, reconnected.cookie]) {
    assert.equal((await json<{ code: string }>(server, '/api/chats', { cookie: phoneCookie, status: 401 })).code, 'auth_required');
  }
  await assert.rejects(loginViaHttp(server.url, phoneDevice.phone, { origin: server.publicOrigin }), /login\/verify failed \(401\)/);
  const last = await json<{ code: string }>(server, `/api/auth/passkeys/${laptopSession.passkey.id}`, {
    method: 'DELETE', cookie, status: 409,
  });
  assert.equal(last.code, 'last_passkey');
  assert.deepEqual(await json(server, '/health', { cookie }), { ok: true });
});

async function replay(address: Address, cookie: string, ref: string, afterSeq: number) {
  const query = new URLSearchParams({ ref, afterSeq: String(afterSeq) });
  const response = await send(address, `/events/stream?${query}`, { cookie, accept: 'text/event-stream' });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /^text\/event-stream\b/i);
  assert.ok(response.body);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const records: EventRecord[] = [];
  let buffer = '';
  try {
    for (;;) {
      const chunk = await reader.read();
      assert.equal(chunk.done, false, 'stream ended before the ready frame');
      buffer += decoder.decode(chunk.value, { stream: true });
      let separator: RegExpExecArray | null;
      while ((separator = /\r?\n\r?\n/.exec(buffer))) {
        const frame = buffer.slice(0, separator.index);
        buffer = buffer.slice(separator.index + separator[0].length);
        const data = /^data: (.+)$/m.exec(frame)?.[1];
        if (data === undefined) continue;
        if (/^event: ready$/m.test(frame)) {
          const ready = JSON.parse(data) as { replayed: number; latestSeq: number };
          assert.equal(ready.replayed, records.length);
          assert.equal(ready.latestSeq, records.at(-1)?.seq ?? afterSeq);
          return { records, latestSeq: ready.latestSeq };
        }
        assert.doesNotMatch(frame, /^event:/m, 'unexpected SSE control event');
        const record = JSON.parse(data) as EventRecord;
        assert.equal(/^id: (\d+)$/m.exec(frame)?.[1], String(record.seq));
        assert.equal(record.ref, ref);
        assert.ok(record.seq > (records.at(-1)?.seq ?? afterSeq), 'SSE replay must be strictly ordered');
        records.push(record);
      }
    }
  } finally {
    await reader.cancel();
  }
}

function modelInput(messages: readonly unknown[]) {
  const typed = messages as readonly Message[];
  return {
    last: typed.at(-1),
    users: typed.flatMap(message => message.role === 'user' ? [contentText(message.content)] : []),
  };
}

function gate() {
  const entered = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  return {
    entered: entered.promise,
    release: () => released.resolve(),
    async hold() {
      entered.resolve();
      await released.promise;
    },
  };
}

test('concurrent chats isolate their queues and replay cursors while a phone targets the task lead', async t => {
  const startA = gate();
  const finishA = gate();
  const finishB = gate();
  const leadStep = gate();
  const ws = workspace(t);
  const aPrompt = 'Chat A requests an isolated task';
  const bPrompt = 'Chat B independent turn';
  const bQueued = 'Chat B queued follow-up';
  const leadPrompt = 'Edit the concurrent fixture';
  const inline = 'Phone instruction for the lead only';
  const reply = 'Ordinary phone reply for the principal';
  const late = 'Late steer must never reach a model';
  const duplicatePrompt = 'Request a duplicate notice';
  const received: { role: string; text: string }[] = [];
  const userHistories: string[][] = [];
  let projectRef: string;
  const title = 'Chat A task';
  const { host, server } = await ws.open({
    scriptedHandler: async ({ messages, systemPrompt }) => {
      const { last, users } = modelInput(messages);
      const user = users.at(-1) ?? '';
      const lead = systemPrompt?.includes('Task ref:');
      received.push({ role: lead ? 'lead' : 'principal', text: user });
      userHistories.push(users);
      if (lead) {
        if (user === inline) return { text: 'Lead applied the phone instruction' };
        if (user === leadPrompt && last?.role === 'user') {
          await leadStep.hold();
          return { toolCalls: [{ name: 'write', arguments: { path: 'app.txt', content: 'Chat A lead edit\n' } }] };
        }
        return { text: 'Lead completed work' };
      }
      if (user === bPrompt) await finishB.hold();
      if ((user === aPrompt || user === duplicatePrompt) && last?.role === 'user') {
        if (user === aPrompt) await startA.hold();
        return { toolCalls: [{ name: 'create_task', arguments: {
          projectRef, title, prompt: user === aPrompt ? leadPrompt : 'A duplicate proposal',
        } }] };
      }
      if (user === aPrompt && last?.role === 'toolResult') await finishA.hold();
      if (user === duplicatePrompt && last?.role === 'toolResult') {
        const result = JSON.parse(contentText(last.content)) as CreateTaskResult;
        return { text: `Duplicate matches: ${result.duplicateMatches.map(task => task.taskRef).join(', ')}` };
      }
      return { text: `Principal: ${user}` };
    },
  });
  ws.cleanup.push(() => [startA, finishA, finishB, leadStep].forEach(step => step.release()));
  const laptop = new VirtualAuthenticator('Laptop');
  const { cookie } = await enroll(server, laptop);
  const { cookie: phoneCookie } = await addPhone(server, laptop, cookie);
  const { project } = await json<{ project: ProjectRecord }>(server, '/api/projects', {
    method: 'POST', status: 201, cookie, body: { name: 'Concurrent workspace', sourceType: 'empty' },
  });
  projectRef = project.projectRef;
  const { chatRef: a } = await createChat(server, cookie, 'Chat A');
  const { chatRef: b } = await createChat(server, cookie, 'Chat B');
  const initialA = await replay(server, cookie, a, 0);
  const initialB = await replay(server, cookie, b, 0);
  assert.ok(initialA.latestSeq > 0);
  assert.ok(initialB.latestSeq > 0);
  assert.notEqual(initialA.latestSeq, initialB.latestSeq);

  await chatMessage(server, cookie, a, aPrompt, false);
  await bounded(startA.entered, 'Chat A to enter the model');
  await chatMessage(server, cookie, b, bPrompt, false);
  await bounded(finishB.entered, 'Chat B to enter while Chat A is running');
  const queued = await chatMessage(server, cookie, b, bQueued, false);
  assert.equal(queued.instruction.status, 'queued');
  const bDuring = await chatEntries(server, cookie, b);
  assert.ok(bDuring.chat.activeTurnRef);

  startA.release();
  await bounded(finishA.entered, 'the Chat A principal to create its task');
  await bounded(leadStep.entered, 'the Chat A task lead to start');
  assert.deepEqual(await chatEntries(server, cookie, b), bDuring);
  const aDuring = await chatEntries(server, cookie, a);
  const aTurn = aDuring.chat.activeTurnRef;
  assert.ok(aTurn);
  const createdResult = aDuring.messages.find(message => message.toolName === 'create_task');
  assert.ok(createdResult);
  assert.equal(createdResult.isError, false);
  const created = JSON.parse(createdResult.text) as CreateTaskResult;
  assert.equal(created.kind, 'created');
  const { taskRef } = created.task;
  assert.equal(created.task.originChatRef, a);
  assert.deepEqual(await json(server, `/api/tasks?originChatRef=${b}`, { cookie }), { tasks: [] });

  finishB.release();
  await bounded(host.waitForChatIdle(b), 'Chat B to finish both turns while Chat A is still running');
  const bAfter = await chatEntries(server, cookie, b);
  assert.equal((await chatEntries(server, cookie, a)).chat.activeTurnRef, aTurn);
  assert.deepEqual(bAfter.messages.filter(message => message.kind === 'user').map(message => message.text), [bPrompt, bQueued]);
  assert.deepEqual(bAfter.messages.filter(message => message.kind === 'assistant').map(message => message.text),
    [`Principal: ${bPrompt}`, `Principal: ${bQueued}`]);
  assert.ok(bAfter.instructions.every(inst => inst.scopeRef === b && inst.status === 'completed'));
  assert.ok(!JSON.stringify(bAfter).includes(taskRef));

  finishA.release();
  await bounded(host.waitForChatIdle(a), 'the Chat A principal to finish');
  const beforeReport = await chatEntries(server, phoneCookie, a);
  const taskTurn = (await events(server, phoneCookie)).find(event => event.ref === taskRef && event.type === 'command.dispatched');
  assert.ok(taskTurn?.commandId);
  const instruction = await json<TaskInstruction>(server, `/api/tasks/${taskRef}/instruct`, {
    method: 'POST', cookie: phoneCookie,
    body: { message: inline, mode: 'steer', targetTurnRef: taskTurn.commandId },
  });
  assert.ok(instruction.ok && instruction.instruction);
  assert.equal(instruction.instruction.scopeRef, taskRef);
  assert.equal(instruction.instruction.targetTurnRef, taskTurn.commandId);
  assert.equal(instruction.instruction.status, 'dispatched');
  assert.equal(typeof instruction.instruction.submissionId, 'number');

  leadStep.release();
  await bounded(host.waitForTaskIdle(taskRef), 'the task lead to finish');
  await approveUncheckedMerge(server, cookie, host.getTask(taskRef)!);
  const aReport = await chatEntries(server, phoneCookie, a);
  const reports = aReport.messages.filter(message => message.kind === 'task_report');
  assert.equal(reports.length, 1);
  assert.match(reports[0].text, /Chat A task.*completed/i);
  const report = reports[0].data as { taskRef: string; summary: string };
  assert.equal(report.taskRef, taskRef);
  assert.match(report.summary, /Lead applied the phone instruction/);
  assert.deepEqual(aReport.turns, beforeReport.turns);
  assert.deepEqual(aReport.instructions, beforeReport.instructions);
  assert.deepEqual(aReport.messages.filter(message => message.kind !== 'task_report'), beforeReport.messages);
  assert.deepEqual(received.filter(call => call.text === inline), [{ role: 'lead', text: inline }]);
  assert.deepEqual(await chatEntries(server, cookie, b), bAfter);

  const completedLead = await json<TaskInstruction>(server, `/api/tasks/${report.taskRef}/instruct`, {
    method: 'POST', cookie: phoneCookie, status: 400, body: { message: 'Instruction after completion' },
  });
  assert.equal(completedLead.instruction, null);
  assert.match(completedLead.error ?? '', /already completed/i);

  const missed = await json<SendChatMessageResult>(server, `/api/chats/${a}/messages`, {
    method: 'POST', cookie: phoneCookie, body: { mode: 'steer', targetTurnRef: aTurn, content: late },
  });
  assert.equal(missed.ok, false);
  assert.equal(missed.missed, true);
  assert.equal(missed.instruction.status, 'missed');
  assert.equal(missed.instruction.targetTurnRef, aTurn);
  const ordinary = await chatMessage(server, phoneCookie, a, reply);
  assert.equal(ordinary.answerText, `Principal: ${reply}`);
  assert.notEqual(ordinary.turnRef, aTurn);
  assert.deepEqual(received.filter(call => call.text === reply), [{ role: 'principal', text: reply }]);
  const aAfterReply = await chatEntries(server, cookie, a);
  assert.ok(aAfterReply.messages.some(message => message.kind === 'user' && message.text === reply));
  assert.ok(aAfterReply.messages.every(message => !message.text.includes(inline) && !message.text.includes(late)));
  assert.deepEqual(aAfterReply.instructions.filter(inst => inst.content === late), [missed.instruction]);
  assert.deepEqual(await chatEntries(server, cookie, b), bAfter);
  const bFollowUp = 'Chat B after Chat A missed the steer';
  assert.equal((await chatMessage(server, cookie, b, bFollowUp)).answerText, `Principal: ${bFollowUp}`);
  assert.ok(userHistories.every(users => users.every(user => !user.includes(late))));

  const beforeDuplicate = await json<{ task: TaskRecord }>(server, `/api/tasks/${taskRef}`, { cookie });
  const duplicate = await chatMessage(server, cookie, a, duplicatePrompt);
  assert.equal(duplicate.answerText, `Duplicate matches: ${taskRef}`);
  const duplicateEntries = await chatEntries(server, cookie, a);
  const duplicateOutput = duplicateEntries.messages.filter(message => message.toolName === 'create_task').at(-1);
  assert.ok(duplicateOutput);
  const duplicateResult = JSON.parse(duplicateOutput.text) as CreateTaskResult;
  assert.deepEqual(duplicateResult.duplicateMatches.map(task => task.taskRef), [taskRef]);
  assert.equal(duplicateResult.kind, 'created');
  assert.notEqual(duplicateResult.task.taskRef, taskRef);
  await bounded(host.waitForTaskIdle(duplicateResult.task.taskRef), 'the independently created duplicate to settle');
  assert.deepEqual(await json(server, `/api/tasks/${taskRef}`, { cookie }), beforeDuplicate);

  const all = await events(server, cookie);
  for (const [ref, cursor, reconnectCookie] of [[a, initialA.latestSeq, phoneCookie], [b, initialB.latestSeq, cookie]] as const) {
    const expected = all.filter(event => event.ref === ref && event.seq > cursor);
    assert.ok(expected.some(event => event.type === 'command.completed'));
    if (ref === a) assert.ok(expected.some(event => event.type === 'chat.task_report' &&
      (event.data as { taskRef: string }).taskRef === taskRef));
    const reconnect = await replay(server, reconnectCookie, ref, cursor);
    assert.deepEqual(reconnect.records, expected);
    assert.deepEqual((await replay(server, reconnectCookie, ref, reconnect.latestSeq)).records, []);
  }
});

test('a SHA-1 Git URL fetches before board work, Sync refreshes it again, and a Question resumes exactly once', async t => {
  const ws = workspace(t);
  const source = path.join(ws.root, 'upstream');
  const initial = initRepo(source, 'sha1');
  assert.match(initial, /^[a-f0-9]{40}$/);
  const question = 'Which fixture format should the lead use?';
  const { host, server } = await ws.open({
    scriptedHandler: ({ messages }) => {
      const { last } = modelInput(messages);
      if (last?.role === 'user') {
        return { toolCalls: [{ name: 'ask_owner', arguments: {
          question, options: [{ id: 'json', label: 'JSON' }, { id: 'toml', label: 'TOML' }],
        } }] };
      }
      if (last?.role === 'toolResult' && last.toolName === 'ask_owner') {
        const answer = JSON.parse(contentText(last.content)) as { optionId: string };
        return { text: `Lead received ${answer.optionId}` };
      }
      throw new Error('Unexpected board lead model call');
    },
  });
  ws.cleanup.push(async () => {
    for (const task of host.listTasks({ status: 'waiting_owner' })) await host.cancelTask(task.taskRef);
  });
  const laptop = new VirtualAuthenticator('Laptop');
  const { cookie } = await enroll(server, laptop);
  const { cookie: phoneCookie } = await addPhone(server, laptop, cookie);
  const { chatRef } = await createChat(server, cookie, 'Unaffected by board tasks');
  const before = await chatEntries(server, cookie, chatRef);
  const primaryBefore = await chatEntries(server, cookie, host.session.chatRef);

  const { project } = await json<{ project: ProjectRecord }>(server, '/api/projects', {
    method: 'POST', cookie, status: 201,
    body: { name: 'Local remote fixture', sourceType: 'git_url', sourceUri: pathToFileURL(source).href },
  });
  assert.equal(project.objectFormat, 'sha1');
  assert.equal(project.headCommit, initial);
  const rejected = await json<{ error: string }>(server, '/api/projects', {
    method: 'POST', cookie, status: 400,
    body: { name: 'Managed state', sourceType: 'server_path', sourceUri: host.statePaths.projectsDir },
  });
  assert.match(rejected.error, /managed XDG/i);

  const fetched = commitFixture(source, 'upstream before task\n', 'Before board task');
  const opened = Promise.withResolvers<EventRecord>();
  const unsubscribe = host.ledger.onEvent(event => {
    if (event.type === 'decision.opened') opened.resolve(event);
  });
  ws.cleanup.push(unsubscribe);
  const { task } = await taskCreation(server, cookie, {
    projectRef: project.projectRef, title: 'Board-format decision', prompt: 'Ask the owner for a format', originKind: 'board',
  });
  const event = await bounded(opened.promise, 'the board task to open a Question');
  unsubscribe();
  const [decision] = await decisions(server, phoneCookie, 'open');
  assert.ok(decision);
  assert.equal(decision.ref, event.ref);
  assert.equal(decision.kind, 'question');
  assert.equal(decision.subjectRef, task.taskRef);
  const waiting = await json<{ tasks: TaskRecord[] }>(server, '/api/tasks?status=waiting_owner', { cookie });
  assert.deepEqual(waiting.tasks.map(row => row.taskRef), [task.taskRef]);
  assert.equal(waiting.tasks[0].baseCommit, fetched);
  assert.equal(waiting.tasks[0].originChatRef, null);

  const inbox = `/api/notifications?scopeRef=${task.taskRef}`;
  const unread = await json<{ notifications: NotificationRecord[] }>(server, inbox, { cookie: phoneCookie });
  assert.equal(unread.notifications.length, 1);
  const [notice] = unread.notifications;
  assert.equal(notice.kind, 'question');
  assert.equal(notice.ref, decision.ref);
  assert.equal(notice.body, question);
  assert.equal(notice.status, 'unread');
  assert.deepEqual(await chatEntries(server, cookie, chatRef), before);

  const answer = { action: 'answer', optionId: 'toml' };
  const route = `/api/decisions/${decision.ref}/resolve`;
  const answered = await json<{ decision: DecisionRecord }>(server, route, { method: 'POST', cookie: phoneCookie, body: answer });
  assert.deepEqual(answered.decision.resolution, answer);
  await json(server, route, { method: 'POST', cookie, status: 409, body: { action: 'answer', optionId: 'json' } });
  await bounded(host.waitForTaskIdle(task.taskRef), 'the board lead to resume after the answer');
  const completed = await json<{ task: TaskRecord }>(server, `/api/tasks/${task.taskRef}`, { cookie });
  assert.equal(completed.task.status, 'completed');
  assert.equal(completed.task.summary, 'Lead received toml');
  assert.deepEqual(await chatEntries(server, cookie, chatRef), before);
  assert.deepEqual(await chatEntries(server, cookie, host.session.chatRef), primaryBefore);
  assert.deepEqual(await decisions(server, cookie), [answered.decision]);
  const resolved = await json<{ notifications: NotificationRecord[] }>(server, inbox, { cookie });
  assert.deepEqual(resolved.notifications.map(item => [item.notificationRef, item.status]), [[notice.notificationRef, 'resolved']]);

  const updated = commitFixture(source, 'upstream before manual sync\n', 'Before manual sync');
  const { project: synced } = await json<{ project: ProjectRecord }>(server, `/api/projects/${project.projectRef}/sync`, {
    method: 'POST', cookie, body: {},
  });
  assert.equal(synced.headCommit, updated);
  assert.equal(git(synced.repoPath, 'rev-parse', 'refs/heads/main'), updated);
});

for (const questionTiming of ['before restart', 'during startup']) {
  test(`NeulHost.open returns with an ask_owner question opened ${questionTiming}`, async t => {
    const ws = workspace(t);
    const question = 'Which format should the restarted lead use?';
    const ask: ScriptedToolCall = { id: 'restart-question', name: 'ask_owner', arguments: { question } };
    const first = await startCliFixture(ws, {
      steps: [questionTiming === 'before restart' ? { toolCalls: [ask] } : { delayMs: 3 * timeout }],
    });
    const { cookie } = await enroll(first.address);
    const { project } = await json<{ project: ProjectRecord }>(first.address, '/api/projects', {
      method: 'POST', cookie, status: 201, body: { name: 'Question restart fixture', sourceType: 'empty' },
    });
    const { task } = await taskCreation(first.address, cookie, {
      projectRef: project.projectRef, title: 'Question across restart', prompt: question, originKind: 'board',
    });
    const deadline = Date.now() + timeout;
    let saved: DecisionRecord | undefined;
    if (questionTiming === 'before restart') {
      while (!saved && Date.now() < deadline) {
        saved = (await decisions(first.address, cookie, 'open')).find(row => row.subjectRef === task.taskRef);
        if (!saved) await new Promise(resolve => setTimeout(resolve, 20));
      }
      assert.equal(saved?.kind, 'question');
    } else {
      // Stop after the first model call starts, while its scripted response is still withheld.
      while (!readCounterFile(first.counter).model && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      assert.equal(readCounterFile(first.counter).model, 1);
      assert.deepEqual(await decisions(first.address, cookie, 'open'), []);
    }
    assert.deepEqual(await first.stop(), { code: null, signal: 'SIGKILL' });

    const answered = Promise.withResolvers<{ answer: string }>();
    const { host, server } = await bounded(ws.open({
      scriptedHandler: ({ messages }) => {
        const { last } = modelInput(messages);
        if (!saved && last?.role === 'user') return { toolCalls: [ask] };
        assert.ok(last?.role === 'toolResult' && last.toolName === 'ask_owner');
        answered.resolve(JSON.parse(contentText(last.content)));
        return { text: 'Lead continued after restart' };
      },
    }), 'NeulHost.open with the lead waiting for an owner answer');
    const open = await decisions(server, cookie, 'open');
    assert.equal(open.length, 1);
    const [decision] = open;
    assert.equal(decision.kind, 'question');
    assert.equal(decision.subjectRef, task.taskRef);
    if (saved) assert.deepEqual(decision, saved);
    assert.equal(host.getTask(task.taskRef)?.status, 'waiting_owner');
    await json(server, `/api/decisions/${decision.ref}/resolve`, {
      method: 'POST', cookie, body: { action: 'answer', answer: 'TOML' },
    });
    assert.equal((await bounded(answered.promise, 'the restarted lead to receive the answer')).answer, 'TOML');
    assert.equal(host.ledger.listEvents({ type: 'decision.opened', ref: decision.ref }).length, 1);
  });
}

test('Settings stores and redacts a real OpenAI credential alongside the working faux provider', async t => {
  const ws = workspace(t);
  const key = 'sk-stage2c-synthetic-credential-value';
  fs.writeFileSync(path.join(ws.cwd, 'fixture.txt'), `fixture credential: ${key}\n`);
  const { host, server } = await ws.open({
    scriptedModel: { steps: [
      { toolCalls: [{ name: 'read', arguments: { path: 'fixture.txt' } }] },
      { text: 'Faux rendered the redacted tool result' },
    ] },
  });
  const { cookie } = await enroll(server);
  const initial = await json<SettingsView>(server, '/api/settings', { cookie });
  for (const id of ['openai', 'anthropic']) {
    const provider = initial.providers.find(item => item.id === id);
    assert.ok(provider && provider.models.length > 0, `missing real ${id} model catalog`);
    assert.equal(provider.hasApiKey, false);
    assert.equal(provider.privacyTier, null);
  }
  assert.ok(initial.providers.some(provider => provider.id === 'faux' && provider.hasApiKey));
  assert.ok(!initial.eligibleModels.private.some(model => model.provider === 'openai'));
  assert.deepEqual(initial.gitIdentity, { name: 'Neul', email: 'neul@localhost' });

  const configured = await json<{ provider: ProviderSettingsView }>(server, '/api/settings/providers/openai', {
    method: 'PUT', cookie, body: { apiKey: key, privacyTier: 'private', enabled: true },
  });
  const secretName = 'provider-openai-api-key';
  const secretFile = path.join(host.statePaths.secretsDir, secretName);
  assert.equal(configured.provider.hasApiKey, true);
  assert.equal(configured.provider.secretName, secretName);
  assert.equal(configured.provider.privacyTier, 'private');
  assert.deepEqual(configured.provider.eligibleFor, ['public', 'private']);
  assert.equal(fs.readFileSync(secretFile, 'utf8'), key);
  assert.equal(fs.statSync(secretFile).mode & 0o777, 0o600);
  assert.deepEqual(await host.models.models.checkAuth('openai'), { type: 'api_key', source: 'stored credential' });

  const settings = await json<SettingsView>(server, '/api/settings', { cookie });
  const openaiModels = settings.eligibleModels.private.filter(model => model.provider === 'openai');
  assert.ok(openaiModels.length > 0);
  assert.ok(openaiModels.every(model =>
    model.privacyTier === 'private' && configured.provider.models.some(item => item.id === model.modelId)));
  assert.ok(settings.eligibleModels.public.some(model => model.provider === 'faux' && model.modelId === 'scripted'));
  const secrets = await json<{ secrets: { name: string }[] }>(server, '/api/settings/secrets', { cookie });
  assert.ok(secrets.secrets.some(secret => secret.name === secretName));
  assert.ok(settings.secrets.some(secret => secret.name === secretName));
  await json(server, '/api/settings/defaults', {
    method: 'PUT', cookie, body: {
      defaultModel: { provider: 'faux', modelId: 'scripted' },
      gitIdentity: { name: 'Neul Tester', email: 'tester@example.com' },
    },
  });
  const updated = await json<SettingsView>(server, '/api/settings', { cookie });
  assert.deepEqual(updated.gitIdentity, { name: 'Neul Tester', email: 'tester@example.com' });
  assert.deepEqual(updated.defaultModel, { provider: 'faux', modelId: 'scripted' });

  const { chatRef } = await createChat(server, cookie, 'Provider redaction');
  assert.equal((await chatMessage(server, cookie, chatRef, 'Read the synthetic fixture')).answerText,
    'Faux rendered the redacted tool result');
  assert.equal(host.inProcessModelCalls, 2);
  const transcript = await chatEntries(server, cookie, chatRef);
  const read = transcript.messages.find(message => message.kind === 'tool_result' && message.toolName === 'read');
  assert.ok(read);
  assert.equal(read.isError, false);
  assert.match(read.text, /fixture credential: \[REDACTED_SECRET\]/);
  const log = await events(server, cookie);
  assert.ok(log.some(event => event.type === 'settings.provider.updated'));
  assert.ok(log.some(event => event.type === 'command.completed' && event.ref === chatRef));
  for (const view of [configured, settings, secrets, transcript, log, fs.readFileSync(host.models.settingsPath, 'utf8')]) {
    assert.ok(!JSON.stringify(view).includes(key), 'the OpenAI credential leaked outside the secret file');
  }

  const deleted = await json<{ provider: ProviderSettingsView }>(server, '/api/settings/providers/openai/key', {
    method: 'DELETE', cookie,
  });
  assert.equal(deleted.provider.hasApiKey, false);
  assert.equal(deleted.provider.secretName, null);
  assert.ok(!JSON.stringify(deleted).includes(key));
  assert.equal(fs.existsSync(secretFile), false);
  assert.equal(await host.models.models.checkAuth('openai'), undefined);
  const after = await json<SettingsView>(server, '/api/settings', { cookie });
  assert.ok(!after.eligibleModels.private.some(model => model.provider === 'openai'));
  assert.ok(!after.secrets.some(secret => secret.name === secretName));
  assert.ok(after.eligibleModels.public.some(model => model.provider === 'faux'));
});

test('the plugin boundary check rejects static imports, re-exports, dynamic imports, and host internals', () => {
  const { scripts } = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as {
    scripts: Record<string, string>;
  };
  assert.match(scripts.check, /\bnpm run check:plugins\b/);
  assert.match(scripts['check:plugins'], /\bnode\s+scripts\/check-plugins\.ts\b/);
  assert.deepEqual(checkPluginBoundaries(repoRoot), { ok: true, errors: [] });
  const pluginsDir = path.join(repoRoot, 'src/plugins');
  const file = path.join(pluginsDir, 'board', 'fixture.ts');
  const options = { pluginsDir, pluginName: 'board', kernelContractPath: path.join(repoRoot, 'src/kernel/index.ts') };
  assert.deepEqual(checkPluginFile(file, "import type { NeulPlugin } from '../../kernel/index.ts';", options), []);
  for (const [source, diagnostic] of [
    ["import '../files/plugin.ts';", /cross-plugin import/],
    ["export * from '../files/plugin.ts';", /cross-plugin import/],
    ["void import('../files/plugin.ts');", /cross-plugin import/],
    ["import '../../host/server.ts';", /may only import/],
  ] as const) {
    const errors = checkPluginFile(file, source, options);
    assert.equal(errors.length, 1, source);
    assert.match(errors[0], diagnostic, source);
  }
});

test('raising chat privacy leaves the in-flight public turn at its original tier', async t => {
  const ws = workspace(t);
  const model = gate();
  const privateRepo = path.join(ws.root, 'private-source');
  initRepo(privateRepo, 'sha256');
  const file = path.join(privateRepo, 'app.txt');
  const { host, server } = await ws.open({
    scriptedHandler: async ({ messages }) => {
      const { last, users } = modelInput(messages);
      if (last?.role === 'user') {
        if (users.at(-1) === 'Read during privacy raise') await model.hold();
        return { toolCalls: [{ name: 'read', arguments: { path: file } }] };
      }
      return { text: 'Read attempt finished' };
    },
  });
  ws.cleanup.push(model.release);
  const { cookie } = await enroll(server);
  const { project } = await json<{ project: ProjectRecord }>(server, '/api/projects', {
    method: 'POST', cookie, status: 201,
    body: { name: 'Private tier fixture', sourceType: 'server_path', sourceUri: privateRepo, privacyTier: 'private' },
  });
  const chat = await createChat(server, cookie, 'Privacy transition');
  assert.equal(chat.privacyTier, 'public');
  const inFlight = await chatMessage(server, cookie, chat.chatRef, 'Read during privacy raise', false);
  assert.equal(inFlight.ok, true, inFlight.error);
  await bounded(model.entered, 'the public turn to enter the model');
  assert.equal((await host.raiseChatPrivacyTier(chat.chatRef, 'private')).privacyTier, 'private');
  model.release();
  await bounded(host.waitForChatIdle(chat.chatRef), 'the original public turn to finish');
  const publicRead = (await chatEntries(server, cookie, chat.chatRef)).messages
    .findLast(message => message.kind === 'tool_result' && message.toolName === 'read');
  assert.ok(publicRead);
  assert.equal(publicRead.isError, true);
  assert.match(publicRead.text, /cannot be read from public scope/);
  assert.ok(publicRead.text.includes(project.projectRef));
  assert.doesNotMatch(publicRead.text, /original fixture line/);

  const next = await chatMessage(server, cookie, chat.chatRef, 'Read as a private turn');
  assert.equal(next.ok, true, next.error);
  const privateRead = (await chatEntries(server, cookie, chat.chatRef)).messages
    .findLast(message => message.kind === 'tool_result' && message.toolName === 'read');
  assert.ok(privateRead);
  assert.equal(privateRead.isError, false);
  assert.match(privateRead.text, /original fixture line/);
});

test('scripted search and ref tools enforce protected paths, privacy tiers, and artifact scope', async t => {
  const ws = workspace(t);
  fs.writeFileSync(path.join(ws.cwd, 'notes.txt'), 'workspace search fixture\n');
  fs.writeFileSync(path.join(ws.cwd, 'large.txt'), 'bounded output fixture line\n'.repeat(700));
  const privateRepo = path.join(ws.root, 'private-source');
  initRepo(privateRepo, 'sha256');
  await assert.rejects(ws.open({ grants: { 'neul-search': [] } }), /neul-search.*fs\.read.*not granted/);
  const { host, server } = await ws.open({
    scriptedHandler: ({ messages }) => {
      const { last, users } = modelInput(messages);
      return last?.role === 'user'
        ? { toolCalls: [JSON.parse(users.at(-1)!) as ScriptedToolCall] }
        : { text: 'Tool round complete' };
    },
  });
  const { cookie } = await enroll(server);
  const { chatRef: a } = await createChat(server, cookie, 'Artifact origin');
  const { chatRef: b } = await createChat(server, cookie, 'Different artifact scope');
  const { project } = await json<{ project: ProjectRecord }>(server, '/api/projects', {
    method: 'POST', status: 201, cookie, body: {
      name: 'Private search fixture', sourceType: 'server_path', sourceUri: privateRepo, privacyTier: 'private',
    },
  });
  async function tool(chatRef: string, name: string, args: Record<string, unknown>, isError = false) {
    const reply = await chatMessage(server, cookie, chatRef, JSON.stringify({ name, arguments: args }));
    assert.equal(reply.ok, true, reply.error);
    const result = (await chatEntries(server, cookie, chatRef)).messages
      .findLast(message => message.kind === 'tool_result');
    assert.ok(result);
    assert.equal(result.toolName, name);
    assert.equal(result.isError, isError, result.text);
    return result.text;
  }

  assert.match(await tool(a, 'grep', { path: 'notes.txt', pattern: 'workspace search' }), /notes\.txt:1: workspace search fixture/);
  assert.match(await tool(a, 'find', { pattern: 'notes' }), /notes\.txt/);
  for (const name of ['grep', 'find']) {
    assert.match(await tool(a, name, { path: host.statePaths.secretsDir, pattern: 'fixture' }, true), /protected|secrets/i);
  }

  const output = await tool(a, 'grep', { path: 'large.txt', pattern: 'bounded output', maxResults: 700 });
  const artifactRef = /artifact:[a-f0-9-]{36}\b/.exec(output)?.[0];
  assert.ok(artifactRef);
  assert.match(output, /output truncated/i);
  assert.match(await tool(a, 'resolve_ref', { ref: artifactRef }), /bounded output fixture line/);
  assert.match(await tool(b, 'resolve_ref', { ref: artifactRef }, true), /scope_unauthorized/);

  const projectFile = path.join(privateRepo, 'app.txt');
  assert.match(await tool(b, 'grep', { path: projectFile, pattern: 'original fixture' }, true), /private|privacy tier/i);
  assert.match(await tool(b, 'resolve_ref', { ref: project.projectRef }, true), /privacy_tier/);
  await json(server, `/api/chats/${b}/tier`, { method: 'POST', cookie, body: { privacyTier: 'private' } });
  assert.match(await tool(b, 'grep', { path: projectFile, pattern: 'original fixture' }), /original fixture line/);
  assert.match(await tool(b, 'find', { path: privateRepo, pattern: 'app', type: 'f' }), /app\.txt/);
  assert.match(await tool(b, 'resolve_ref', { ref: project.projectRef }), /Private search fixture/);
});
