import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { contentText, type Message } from '@earendil-works/pi-ai';
import { batch } from '@preact/signals';
import { h, render, type FunctionComponent } from 'preact';
import type { SettingsView } from '../src/host/models.ts';
import {
  NeulHost,
  type NeulHostOptions,
  type NormalizedChatMessage,
  type RoleDefaultsView,
  type TaskDetail,
  type TaskEntries,
  type WorkerDetail,
} from '../src/host/runtime.ts';
import type { ScriptedModelCallContext, ScriptedModelHandler, ScriptedStep, ScriptedToolCall } from '../src/host/scripted-model.ts';
import { startHostServer } from '../src/host/server.ts';
import type {
  ChatRecord,
  DecisionRecord,
  DelegateResult,
  JobRecord,
  NotificationRecord,
  ProjectRecord,
  RoleSettingsRecord,
  SecretMeta,
  SkillSummary,
  TaskActivityRecord,
  TaskCheckRecord,
  TaskRecord,
  WorkerRole,
  WorkerSessionRecord,
} from '../src/kernel/index.ts';
import { MockForge } from '../src/plugins/projects/forge.ts';
import { enrollViaHttp, VirtualAuthenticator } from './helpers/webauthn-sim.ts';

const repoRoot = path.resolve(import.meta.dirname, '..');
const webRoot = path.join(repoRoot, 'src/web');
const PUBLIC_ORIGIN = 'https://neul-stage3c.example.ts.net';
const REQUEST_TIMEOUT_MS = 30_000;
const WAIT_TIMEOUT_MS = 15_000;
const testTimeout = { timeout: 90_000 };
const JOB_REF_RE = /job:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;
const ALL_ROLES = ['principal', 'lead', 'planner', 'impl', 'reviewer', 'researcher', 'critic'] as const;
const EFFORTS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;

/* ------------------------------------------------------------------ */
/* Shared fixtures: temp state, an authenticated HTTP host, git repos   */
/* ------------------------------------------------------------------ */

function rmTree(dir: string) {
  // Artifacts are stored read-only; restore write bits so the tree can be removed.
  try {
    for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
      const full = path.join(entry.parentPath, entry.name);
      if (!entry.isSymbolicLink()) fs.chmodSync(full, entry.isDirectory() ? 0o755 : 0o644);
    }
  } catch {
    // Best effort: the directory may already be gone.
  }
  fs.rmSync(dir, { recursive: true, force: true });
}

interface Address {
  readonly url: string;
  readonly publicOrigin: string;
  readonly enrollmentUrl: string | null;
}

function workspace(t: TestContext) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'neul-stage3c-')));
  const cwd = path.join(root, 'workspace');
  const stateDir = path.join(root, 'state');
  fs.mkdirSync(cwd);
  const cleanup: (() => unknown)[] = [];
  t.after(async () => {
    const errors: unknown[] = [];
    for (const stop of cleanup.reverse()) {
      try {
        await stop();
      } catch (error) {
        errors.push(error);
      }
    }
    rmTree(root);
    if (errors.length) throw new AggregateError(errors, 'Stage 3C fixture teardown');
  });

  async function openHost(options: Partial<NeulHostOptions> = {}) {
    const host = await NeulHost.open({
      neulRepoRoot: null,
      ...(options.scriptedHandler ? {} : { scriptedModel: { steps: [] } }),
      ...options,
      cwd,
      stateDir,
    });
    cleanup.push(() => host.close());
    return host;
  }

  async function open(options: Partial<NeulHostOptions> = {}) {
    const host = await openHost(options);
    const server = await startHostServer(host, { port: 0, publicOrigin: PUBLIC_ORIGIN });
    cleanup.push(async () => {
      const closed = server.close();
      server.server.closeAllConnections();
      await closed;
    });
    const address: Address = { url: server.url, publicOrigin: server.publicOrigin, enrollmentUrl: server.enrollmentUrl };
    return { host, server, address };
  }

  return { root, cwd, cleanup, open, openHost };
}

interface HttpOptions {
  readonly method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  readonly cookie?: string;
  readonly body?: unknown;
  readonly status?: number;
  readonly accept?: string;
}

async function http(address: Address, route: string, options: HttpOptions = {}) {
  const { method = 'GET', cookie, body, accept = 'application/json' } = options;
  const response = await fetch(address.url + route, {
    method,
    headers: {
      origin: address.publicOrigin,
      accept,
      ...(cookie ? { cookie } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const text = await response.text();
  if (options.status !== undefined) {
    assert.equal(response.status, options.status, `${method} ${route}: ${text.slice(0, 500)}`);
  }
  return { status: response.status, headers: response.headers, text };
}

async function json<T>(address: Address, route: string, options: HttpOptions = {}): Promise<T> {
  const { text, headers } = await http(address, route, { status: 200, ...options });
  assert.match(headers.get('content-type') ?? '', /^application\/json\b/i, route);
  return JSON.parse(text) as T;
}

async function enroll(address: Address) {
  assert.ok(address.enrollmentUrl, 'first start must issue an enrollment link');
  const { cookie } = await enrollViaHttp(address.url, address.enrollmentUrl, new VirtualAuthenticator('Stage 3C owner'), {
    origin: address.publicOrigin,
  });
  assert.ok(cookie);
  return cookie;
}

async function until<T>(probe: () => T | Promise<T>, description: string, timeoutMs = WAIT_TIMEOUT_MS): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value) return value as NonNullable<T>;
    assert.ok(Date.now() < deadline, `Timed out waiting for ${description}`);
    await delay(20);
  }
}

async function bounded<T>(pending: Promise<T>, description: string, timeoutMs = WAIT_TIMEOUT_MS): Promise<T> {
  const abort = new AbortController();
  try {
    return await Promise.race([
      pending,
      delay(timeoutMs, undefined, { signal: abort.signal }).then(() => {
        throw new Error(`Timed out waiting for ${description}`);
      }),
    ]);
  } finally {
    abort.abort();
  }
}

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', [
    '-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Stage 3C Fixture', '-c', 'user.email=stage3c@example.invalid',
    '-c', 'commit.gpgSign=false', ...args,
  ], {
    cwd, encoding: 'utf8', timeout: 10_000, stdio: 'pipe',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' },
  }).trim();
}

const initialApp = Array.from({ length: 25 }, (_, index) => `line ${index + 1}\n`).join('');

function initRepo(root: string, name: string, files: Record<string, string> = { 'app.txt': initialApp }) {
  const repo = path.join(root, name);
  fs.mkdirSync(repo);
  git(repo, 'init', '--quiet', '--initial-branch=main', '--object-format=sha1');
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    fs.writeFileSync(path.join(repo, file), content);
  }
  git(repo, 'add', '-A');
  git(repo, 'commit', '--quiet', '-m', 'Stage 3C fixture base');
  return { repo, head: git(repo, 'rev-parse', 'HEAD') };
}

function branchHead(repo: string, branch: string) {
  return git(repo, 'rev-parse', '--verify', `refs/heads/${branch}`);
}

/* ------------------------------------------------------------------ */
/* Scripted model helpers                                               */
/* ------------------------------------------------------------------ */

function lastMessages(messages: readonly unknown[]) {
  const typed = messages as readonly Message[];
  const users = typed.flatMap((message) => message.role === 'user' ? [contentText(message.content)] : []);
  return { users, last: typed.at(-1), lastUser: users.at(-1) ?? '' };
}

function isResearcherCall(ctx: ScriptedModelCallContext): boolean {
  if (ctx.systemPrompt?.includes('# Researcher')) return true;
  const names = new Set((ctx.tools ?? []).map((tool) => (tool as { name?: string }).name));
  return names.size > 0 && !names.has('delegate') && !names.has('bash');
}

/** `CALL:<json>` makes one principal tool call; the tool result is echoed back as the final JSON answer. */
function principalStep(ctx: ScriptedModelCallContext): ScriptedStep {
  const { last, lastUser } = lastMessages(ctx.messages);
  if (last?.role === 'toolResult') {
    return { text: JSON.stringify({ tool: last.toolName, isError: last.isError, text: contentText(last.content) }) };
  }
  if (lastUser.startsWith('CALL:')) {
    const call = JSON.parse(lastUser.slice('CALL:'.length)) as ScriptedToolCall;
    return { toolCalls: [call] };
  }
  return { text: 'ok' };
}

function callPrompt(id: string, name: string, args: Record<string, unknown>) {
  return `CALL:${JSON.stringify({ id, name, arguments: args })}`;
}

function tool(name: string, args: Record<string, unknown>): ScriptedToolCall {
  return { name, arguments: args };
}

function delegateImpl(...labels: string[]) {
  return tool('delegate', { units: labels.map((label) => ({ role: 'impl', instruction: `Implement ${label}`, label })) });
}

function modelTurn(ctx: ScriptedModelCallContext) {
  const messages = ctx.messages as readonly Message[];
  const prompt = ctx.systemPrompt ?? '';
  const role = [...prompt.matchAll(/"role":\s*"(lead|impl)"/g)].at(-1)?.[1];
  const taskRef = prompt.match(/^Task ref: (task:[\w-]+)$/m)?.[1];
  assert.ok(role && taskRef, `unexpected model call: ${prompt.slice(0, 400)}`);
  const label = prompt.match(/^Label: (.+)$/m)?.[1];
  const input = messages.findLast((message) => message.role === 'user');
  const results = messages.filter((message) => message.role === 'toolResult');
  return { role, taskRef, label, input: input ? contentText(input.content) : '', results, round: results.length };
}

function delegateOutput(result: Extract<Message, { role: 'toolResult' }>) {
  assert.equal(result.isError, false, contentText(result.content));
  const output = JSON.parse(contentText(result.content)) as DelegateResult;
  assert.equal(output.kind, 'completed');
  return output.results;
}

function implWorker(host: NeulHost, taskRef: string, label: string) {
  const worker = host.ledger.listWorkerSessions({ scope: taskRef, role: 'impl' }).find((row) => row.label === label);
  assert.ok(worker, `impl worker ${label}`);
  return worker;
}

function short(ref: string) {
  return ref.slice(ref.indexOf(':') + 1, ref.indexOf(':') + 9);
}

/* ------------------------------------------------------------------ */
/* Client modules (loaded without a DOM so module-level guards stay off) */
/* ------------------------------------------------------------------ */

interface ClientToolPair {
  readonly call?: { readonly id: string; readonly name: string; readonly arguments: unknown };
  readonly result?: NormalizedChatMessage;
  readonly jobUpdates: NormalizedChatMessage[];
  readonly liveJobs: JobRecord[];
}

type ClientTranscriptRow =
  | { readonly kind: 'message'; readonly key: string; readonly message: NormalizedChatMessage }
  | { readonly kind: 'assistant'; readonly key: string; readonly message: NormalizedChatMessage; readonly tools: readonly ClientToolPair[] }
  | { readonly kind: 'orphan_tool'; readonly key: string; readonly pair: ClientToolPair }
  | { readonly kind: 'orphan_job'; readonly key: string; readonly update: NormalizedChatMessage; readonly liveJob?: JobRecord };

interface ChatsModule {
  readonly ChatsView: FunctionComponent;
  readonly TranscriptFeed: FunctionComponent<Record<string, unknown>>;
  readonly buildTranscriptRows: (messages: readonly NormalizedChatMessage[], jobs?: readonly JobRecord[]) => ClientTranscriptRow[];
  readonly shortJobLabel: (jobRef: string) => string;
}
interface BoardModule {
  readonly BoardView: FunctionComponent;
}
interface InboxModule {
  readonly InboxView: FunctionComponent;
}
interface SettingsModule {
  readonly SettingsView: FunctionComponent;
}

interface ClientSignal<T = unknown> {
  value: T;
  peek(): T;
}

const SIGNAL_DEFAULTS = {
  activeView: 'board', mobileShowingDetail: false, savedListScroll: {}, listFilter: {}, loading: false,
  errorBanner: null, noticeBanner: null, authStatus: null, projects: [], chats: [], selectedChatRef: null,
  chatMessages: [], chatTurns: [], chatInstructions: [], tasks: [], selectedTaskRef: null, taskActivity: [],
  taskInstructions: [], taskDiff: null, taskCandidateRepoPath: null, taskWorkers: [], taskLeadWorker: null, taskJobs: [], taskChecks: [],
  taskOverlapFiles: [], taskOverlapByWorker: {}, taskMessages: [], selectedWorkerRef: null, selectedWorkerDetail: null,
  selectedWorkerLoading: false, decisions: [], notifications: [], settings: null, roleDefaults: null, skills: [],
  jobs: [], passkeys: [], secrets: [], focusDecisionRef: null, boardProjectFilter: null, boardShowCancelled: false,
  chatSearch: '', chatModelNotices: {}, budgetStatus: null, taskSpend: null, ownerRules: [],
} as const;
type SignalName = keyof typeof SIGNAL_DEFAULTS;

// The import specifier is computed so the server-side type check does not pull DOM-typed client code into its program.
async function clientModule<T>(file: string): Promise<T> {
  const url = pathToFileURL(path.join(webRoot, file)).href;
  return await import(url) as T;
}

const [chatsModule, boardModule, inboxModule, settingsModule, stateModule] = await Promise.all([
  clientModule<ChatsModule>('views/chats.ts'),
  clientModule<BoardModule>('views/board.ts'),
  clientModule<InboxModule>('views/inbox.ts'),
  clientModule<SettingsModule>('views/settings.ts'),
  clientModule<Record<string, unknown>>('state.ts'),
]);

function clientSignal<T = unknown>(name: SignalName): ClientSignal<T> {
  const candidate = stateModule[name] as ClientSignal<T> | undefined;
  assert.ok(candidate && typeof candidate === 'object' && 'value' in candidate, `state.ts exports signal ${name}`);
  return candidate;
}

function setClientState(values: Partial<Record<SignalName, unknown>>) {
  batch(() => {
    for (const [name, value] of Object.entries(values)) clientSignal(name as SignalName).value = value;
  });
}

function resetClientState() {
  setClientState(SIGNAL_DEFAULTS);
}

/* ------------------------------------------------------------------ */
/* Minimal pure-Node DOM for Preact                                     */
/* ------------------------------------------------------------------ */

const HTML_NS = 'http://www.w3.org/1999/xhtml';

interface FakeEvent {
  readonly type: string;
  readonly target: unknown;
  readonly currentTarget: unknown;
  defaultPrevented: boolean;
  preventDefault(): void;
  stopPropagation(): void;
  [key: string]: unknown;
}
type Listener = (this: FakeElement, event: FakeEvent) => unknown;

class FakeNode {
  readonly nodeType: number;
  readonly ownerDocument: FakeDocument;
  parentNode: FakeElement | null = null;

  constructor(nodeType: number, ownerDocument: FakeDocument) {
    this.nodeType = nodeType;
    this.ownerDocument = ownerDocument;
  }

  get nextSibling(): FakeNode | null {
    const siblings = this.parentNode?.childNodes;
    return siblings ? siblings[siblings.indexOf(this) + 1] ?? null : null;
  }

  get nextElementSibling(): FakeElement | null {
    for (let node = this.nextSibling; node; node = node.nextSibling) if (node instanceof FakeElement) return node;
    return null;
  }

  get previousElementSibling(): FakeElement | null {
    const siblings = this.parentNode?.childNodes ?? [];
    for (let index = siblings.indexOf(this) - 1; index >= 0; index--) {
      const node = siblings[index];
      if (node instanceof FakeElement) return node;
    }
    return null;
  }

  get textContent(): string {
    return '';
  }

  remove(): void {
    this.parentNode?.removeChild(this);
  }
}

class FakeText extends FakeNode {
  data: string;

  constructor(ownerDocument: FakeDocument, data: unknown) {
    super(3, ownerDocument);
    this.data = String(data);
  }

  override get textContent(): string {
    return this.data;
  }
}

class FakeElement extends FakeNode {
  readonly localName: string;
  readonly namespaceURI: string;
  readonly childNodes: FakeNode[] = [];
  readonly style = { cssText: '', setProperty() {} };
  scrollTop = 0;
  scrollHeight = 0;
  clientHeight = 0;
  readonly #attributes = new Map<string, string>();
  readonly #listeners = new Map<string, Set<Listener>>();

  constructor(ownerDocument: FakeDocument, localName: string, namespaceURI: string) {
    super(1, ownerDocument);
    this.localName = localName.toLowerCase();
    this.namespaceURI = namespaceURI;
  }

  get tagName(): string {
    return this.localName.toUpperCase();
  }

  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }

  get children(): FakeElement[] {
    return this.childNodes.filter((node): node is FakeElement => node instanceof FakeElement);
  }

  get attributes(): { name: string; value: string }[] {
    return [...this.#attributes].map(([name, value]) => ({ name, value }));
  }

  override get textContent(): string {
    return this.childNodes.map((node) => node.textContent).join('');
  }

  setAttribute(name: string, value: unknown): void {
    this.#attributes.set(name.toLowerCase(), String(value));
  }

  getAttribute(name: string): string | null {
    return this.#attributes.get(name.toLowerCase()) ?? null;
  }

  hasAttribute(name: string): boolean {
    return this.#attributes.has(name.toLowerCase());
  }

  removeAttribute(name: string): void {
    this.#attributes.delete(name.toLowerCase());
  }

  insertBefore<T extends FakeNode>(node: T, reference: FakeNode | null): T {
    if (node.parentNode) node.parentNode.removeChild(node);
    const index = reference ? this.childNodes.indexOf(reference) : -1;
    if (reference && index === -1) throw new Error('insertBefore: reference is not a child');
    if (index === -1) this.childNodes.push(node);
    else this.childNodes.splice(index, 0, node);
    node.parentNode = this;
    return node;
  }

  appendChild<T extends FakeNode>(node: T): T {
    return this.insertBefore(node, null);
  }

  removeChild<T extends FakeNode>(node: T): T {
    const index = this.childNodes.indexOf(node);
    if (index === -1) throw new Error('removeChild: not a child');
    this.childNodes.splice(index, 1);
    node.parentNode = null;
    return node;
  }

  contains(node: FakeNode | null): boolean {
    for (let current = node; current; current = current.parentNode) if (current === this) return true;
    return false;
  }

  addEventListener(type: string, listener: Listener): void {
    const set = this.#listeners.get(type) ?? new Set();
    set.add(listener);
    this.#listeners.set(type, set);
  }

  removeEventListener(type: string, listener: Listener): void {
    this.#listeners.get(type)?.delete(listener);
  }

  listenerCount(type: string): number {
    return this.#listeners.get(type)?.size ?? 0;
  }

  /** Calls this element's own listeners (no bubbling) and resolves after async handlers settle. */
  async fire(type: string, init: Record<string, unknown> = {}): Promise<FakeEvent> {
    const event: FakeEvent = {
      type,
      target: this,
      currentTarget: this,
      defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() {},
      ...init,
    };
    const results = [...this.#listeners.get(type) ?? []].map((listener) => listener.call(this, event));
    await Promise.all(results);
    return event;
  }

  focus(): void {
    this.ownerDocument.activeElement = this;
  }

  scrollIntoView(): void {}

  *descendants(): Generator<FakeElement> {
    for (const child of this.children) {
      yield child;
      yield* child.descendants();
    }
  }

  matches(selector: string): boolean {
    return matchesSteps(this, parseSelector(selector), parseSelector(selector).length - 1);
  }

  querySelectorAll(selector: string): FakeElement[] {
    const steps = parseSelector(selector);
    return [...this.descendants()].filter((element) => matchesSteps(element, steps, steps.length - 1));
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  closest(selector: string): FakeElement | null {
    const steps = parseSelector(selector);
    for (let current: FakeElement | null = this; current; current = current.parentNode) {
      if (matchesSteps(current, steps, steps.length - 1)) return current;
    }
    return null;
  }
}

class FakeDialog extends FakeElement {
  returnValue = '';
  modal = false;

  get open(): boolean {
    return this.hasAttribute('open');
  }

  showModal(): void {
    if (this.open) throw new Error('InvalidStateError: dialog is already open');
    this.setAttribute('open', '');
    this.modal = true;
  }

  close(returnValue?: string): void {
    if (!this.open) return;
    if (returnValue !== undefined) this.returnValue = returnValue;
    this.removeAttribute('open');
    this.modal = false;
    void this.fire('close');
  }
}

class FakeDocument {
  readonly nodeType = 9;
  activeElement: FakeElement | null = null;
  readonly documentElement: FakeElement;
  readonly body: FakeElement;

  constructor() {
    this.documentElement = new FakeElement(this, 'html', HTML_NS);
    this.body = this.documentElement.appendChild(new FakeElement(this, 'body', HTML_NS));
  }

  createElementNS(namespaceURI: string, localName: string): FakeElement {
    return localName === 'dialog' ? new FakeDialog(this, localName, namespaceURI) : new FakeElement(this, localName, namespaceURI);
  }

  createElement(localName: string): FakeElement {
    return this.createElementNS(HTML_NS, localName);
  }

  createTextNode(data: unknown): FakeText {
    return new FakeText(this, data);
  }

  getElementById(id: string): FakeElement | null {
    return [...this.documentElement.descendants()].find((element) => element.getAttribute('id') === id) ?? null;
  }
}

interface SelectorStep {
  readonly combinator: ' ' | '>' | null;
  readonly test: (element: FakeElement) => boolean;
}

function compileCompound(source: string): (element: FakeElement) => boolean {
  const tests: ((element: FakeElement) => boolean)[] = [];
  const pattern = /\*|([a-zA-Z][\w-]*)|#([\w-]+)|\.([\w-]+)|\[([\w-]+)(?:([\^$*]?=)"([^"]*)")?\]/y;
  let index = 0;
  while (index < source.length) {
    pattern.lastIndex = index;
    const match = pattern.exec(source);
    if (!match) throw new Error(`Unsupported selector: ${source}`);
    index = pattern.lastIndex;
    const [, tag, id, className, attribute, operator, expected = ''] = match;
    if (tag) tests.push((element) => element.localName === tag.toLowerCase());
    else if (id) tests.push((element) => element.getAttribute('id') === id);
    else if (className) tests.push((element) => (element.getAttribute('class') ?? '').split(/\s+/).includes(className));
    else if (attribute) {
      tests.push((element) => {
        const actual = element.getAttribute(attribute);
        if (actual === null) return false;
        switch (operator) {
          case undefined: return true;
          case '=': return actual === expected;
          case '^=': return actual.startsWith(expected);
          case '$=': return actual.endsWith(expected);
          default: return actual.includes(expected);
        }
      });
    }
  }
  return (element) => tests.every((check) => check(element));
}

function parseSelector(selector: string): SelectorStep[] {
  const steps: SelectorStep[] = [];
  let combinator: '>' | null = null;
  for (const token of selector.trim().match(/(?:\[[^\]]*\]|[^\s>[])+|>/g) ?? []) {
    if (token === '>') {
      combinator = '>';
      continue;
    }
    steps.push({ combinator: steps.length === 0 ? null : combinator ?? ' ', test: compileCompound(token) });
    combinator = null;
  }
  assert.ok(steps.length > 0, `empty selector ${selector}`);
  return steps;
}

function matchesSteps(element: FakeElement, steps: readonly SelectorStep[], index: number): boolean {
  if (!steps[index].test(element)) return false;
  if (index === 0) return true;
  if (steps[index].combinator === '>') return element.parentNode !== null && matchesSteps(element.parentNode, steps, index - 1);
  for (let ancestor = element.parentNode; ancestor; ancestor = ancestor.parentNode) {
    if (matchesSteps(ancestor, steps, index - 1)) return true;
  }
  return false;
}

/** Rendered text with element boundaries read as word breaks (as laid-out inline/flex children read), whitespace collapsed. */
function textOf(node: FakeNode | null | undefined): string {
  function words(current: FakeNode): string {
    if (!(current instanceof FakeElement)) return current.textContent;
    return current.childNodes.map((child) => child instanceof FakeElement ? ` ${words(child)} ` : child.textContent).join('');
  }
  return node ? words(node).replace(/\s+/g, ' ').trim() : '';
}

function one(root: FakeElement, selector: string, description = selector): FakeElement {
  const found = root.querySelectorAll(selector);
  assert.equal(found.length, 1, `expected exactly one ${description}, found ${found.length}`);
  return found[0];
}

function byText(root: FakeElement, selector: string, text: string | RegExp): FakeElement {
  const found = root.querySelectorAll(selector).filter((element) =>
    typeof text === 'string' ? textOf(element) === text : text.test(textOf(element)));
  assert.equal(found.length, 1, `expected one ${selector} with text ${String(text)}, found ${found.length}`);
  return found[0];
}

function asDialog(element: FakeElement): FakeDialog {
  assert.ok(element instanceof FakeDialog, `${element.localName} is a native <dialog>`);
  return element;
}

interface FakeFetchCall {
  readonly method: string;
  readonly url: string;
  readonly body: unknown;
}
type FakeRoute = (call: FakeFetchCall) => { readonly status?: number; readonly body: unknown } | undefined;

function fakeFetch(route: FakeRoute) {
  const calls: FakeFetchCall[] = [];
  async function fetchStub(input: string | URL, init: RequestInit = {}) {
    const call = {
      method: init.method ?? 'GET',
      url: String(input),
      body: typeof init.body === 'string' ? JSON.parse(init.body) as unknown : undefined,
    };
    calls.push(call);
    const reply = route(call) ?? { status: 404, body: { error: `Unexpected ${call.method} ${call.url}` } };
    return new Response(JSON.stringify(reply.body), {
      status: reply.status ?? 200,
      headers: { 'content-type': 'application/json' },
    });
  }
  return { calls, fetch: fetchStub };
}

/**
 * Installs window/document/rAF (and optionally fetch) on globalThis for one test. Cleanup unmounts the tree,
 * clears pending frames, resets every client signal and restores the original globals.
 */
function mountDom(t: TestContext, fetchStub?: ReturnType<typeof fakeFetch>['fetch']) {
  const document = new FakeDocument();
  const frames = new Set<ReturnType<typeof setTimeout>>();
  const window = {
    document,
    innerHeight: 900,
    innerWidth: 1280,
    scrollY: 0,
    matchMedia: (media: string) => ({ matches: false, media, addEventListener() {}, removeEventListener() {} }),
    addEventListener() {},
    removeEventListener() {},
    scrollTo() {},
    getSelection: () => null,
    location: { pathname: '/board', search: '', hash: '' },
    history: { state: null, replaceState() {}, pushState() {}, back() {} },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  };
  const globals: Record<string, unknown> = {
    window,
    document,
    requestAnimationFrame(callback: (time: number) => void) {
      const frame = setTimeout(() => {
        frames.delete(frame);
        callback(performance.now());
      }, 0);
      frames.add(frame);
      return frame;
    },
    cancelAnimationFrame(frame: ReturnType<typeof setTimeout>) {
      clearTimeout(frame);
      frames.delete(frame);
    },
    ...(fetchStub ? { fetch: fetchStub } : {}),
  };
  const saved = Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true, enumerable: false });
  }
  const root = document.body;
  t.after(async () => {
    try {
      render(null, root as never);
      await delay(50);
    } finally {
      for (const frame of frames) clearTimeout(frame);
      resetClientState();
      for (const [key, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    }
  });
  return {
    document,
    root,
    mount(component: FunctionComponent) {
      render(h(component, null), root as never);
    },
  };
}

/** Lets queued signal re-renders and Preact's deferred `useEffect` callbacks (35 ms without rAF at load) run. */
function settle(ms = 80) {
  return delay(ms);
}

/* ------------------------------------------------------------------ */
/* Record fixtures for client rendering                                 */
/* ------------------------------------------------------------------ */

const NOW = new Date().toISOString();
const EARLIER = new Date(Date.now() - 60_000).toISOString();
const COMMIT_A = 'a'.repeat(40);
const COMMIT_B = 'b'.repeat(40);
const COMMIT_C = 'c'.repeat(40);

function ref(kind: string) {
  return `${kind}:${randomUUID()}`;
}

function jobFixture(fields: Partial<JobRecord> & Pick<JobRecord, 'kind' | 'status' | 'scopeRef'>): JobRecord {
  return {
    jobRef: ref('job'), originConversationId: 1, originToolCallId: null, workerRef: null, privacyTier: 'public',
    label: `${fields.kind} job`, command: null, cwd: '/srv/neul/home', pid: null, pgid: null, procStartTicks: null,
    outputPath: null, exitCode: null, signal: null, durationMs: null, summary: null, boundedOutput: null,
    artifactRef: null, delivered: fields.status !== 'running', metadata: null, startedAt: NOW,
    completedAt: fields.status === 'running' ? null : NOW, updatedAt: NOW,
    ...fields,
  };
}

function jobUpdateEntry(entryId: number, job: JobRecord, overrides: Partial<NormalizedChatMessage> = {}): NormalizedChatMessage {
  return {
    entryId,
    kind: 'job_update',
    id: String(entryId),
    createdAt: NOW,
    text: `Job ${job.jobRef} ${job.status}`,
    jobRef: job.jobRef,
    jobKind: job.kind,
    status: job.status,
    originToolCallId: job.originToolCallId,
    workerRef: job.workerRef,
    exitCode: job.exitCode,
    durationMs: job.durationMs,
    summary: job.summary,
    artifactRef: job.artifactRef,
    errorMessage: null,
    ...overrides,
  };
}

function projectFixture(fields: Partial<ProjectRecord> = {}): ProjectRecord {
  const slug = fields.slug ?? 'demo';
  return {
    projectRef: ref('project'), slug, name: 'Demo app', sourceType: 'git_url', sourceUri: 'https://code.example/acme/demo.git',
    credentialSecretName: null, privacyTier: 'public', deliveryMode: 'local_merge', defaultBranch: 'main',
    objectFormat: 'sha1', repoPath: `/srv/neul/projects/${slug}.git`, headCommit: COMMIT_A, status: 'ready',
    readiness: {
      objectFormat: 'sha1', defaultBranch: 'main', headCommit: COMMIT_A, hasSubmodules: false, hasLfsPointers: false, warnings: [],
    },
    lastSyncedAt: NOW, lastError: null, checkCommand: null, isSelfRepo: false, autoDelivery: false,
    grants: { remotePush: false, openPr: false }, forge: null, createdAt: EARLIER, updatedAt: NOW,
    ...fields,
  };
}

function taskFixture(project: ProjectRecord, fields: Partial<TaskRecord> = {}): TaskRecord {
  const taskRef = fields.taskRef ?? ref('task');
  return {
    taskRef, projectRef: project.projectRef, originKind: 'board', originChatRef: null, title: 'Reconcile parallel edits',
    prompt: 'Split the change across two impl workers.', status: 'waiting_owner', privacyTier: 'public',
    deliveryMode: project.deliveryMode, branch: `neul/task/${taskRef.slice('task:'.length)}`, baseCommit: COMMIT_A,
    headCommit: COMMIT_B, worktreePath: `/srv/neul/worktrees/${project.slug}/${short(taskRef)}`, worktreeDirty: false,
    workerSessionRef: null, conversationId: 7, summary: null, error: null, deliveryResult: null, peakConcurrentImpl: 0,
    createdAt: EARLIER, updatedAt: NOW, completedAt: null,
    ...fields,
  };
}

function workerFixture(task: TaskRecord, fields: Partial<WorkerSessionRecord> & Pick<WorkerSessionRecord, 'role'>): WorkerSessionRecord {
  return {
    workerRef: `worker:${randomUUID()}`, scope: task.taskRef, sessionKey: `${task.taskRef}:${fields.role}:${randomUUID()}`,
    privacyTier: 'public', conversationId: 11, primary: fields.role === 'lead', tierFixed: false, parentWorkerRef: null,
    modelProvider: 'faux', modelId: 'faux-1', requestedEffort: 'medium', effectiveEffort: 'medium', status: 'answered',
    label: null, worktreePath: null, branch: null, baseCommit: null, headCommit: null, integrationStatus: null,
    answerSeq: null, conflictFiles: null, summary: null, artifactRef: null, completedAt: NOW, createdAt: EARLIER, updatedAt: NOW,
    ...fields,
  };
}

function decisionFixture(kind: string, subjectRef: string, details: Record<string, unknown>, fields: Partial<DecisionRecord> = {}): DecisionRecord {
  return {
    ref: `decision:${randomUUID()}`, kind, status: 'open', commandScope: subjectRef, commandId: randomUUID(), subjectRef,
    privacyTier: 'public', details, resolution: null, createdAt: NOW, updatedAt: NOW,
    ...fields,
  };
}

/* ================================================================== */
/* 1. No-build PWA assets and Stage 3C CSS                              */
/* ================================================================== */

const vendorRoutes = [
  '/vendor/preact.js', '/vendor/preact-hooks.js', '/vendor/preact-signals.js', '/vendor/preact-signals-core.js',
  '/vendor/htm.js', '/vendor/htm-preact.js',
];
const externalCdn = /https?:\/\/cdn|unpkg|jsdelivr|esm\.sh|cdnjs|skypack|esm\.run|jspm\.io/i;

function webTypeScriptFiles() {
  return fs.readdirSync(webRoot, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.ts'))
    .map((entry) => path.relative(webRoot, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'))
    .sort();
}

test('the PWA serves every client module as type-stripped local ESM and Stage 3C styles over HTTP', testTimeout, async (t) => {
  const { address } = await workspace(t).open();

  const vendor = await Promise.all(vendorRoutes.map(async (route) => {
    const { text, headers } = await http(address, route, { status: 200, accept: '*/*' });
    assert.match(headers.get('content-type') ?? '', /^application\/javascript\b/i, route);
    assert.equal(headers.get('x-content-type-options'), 'nosniff', route);
    assert.match(text, /\bexport\b/, route);
    assert.doesNotMatch(text, externalCdn, route);
    return [route, text] as const;
  }));

  const files = webTypeScriptFiles();
  for (const entry of ['main.ts', 'api.ts', 'state.ts', 'sse.ts', 'webauthn.ts', 'markdown.ts',
    'views/auth.ts', 'views/chats.ts', 'views/board.ts', 'views/inbox.ts', 'views/settings.ts']) {
    assert.ok(files.includes(entry), `missing client module ${entry}`);
  }
  const app = await Promise.all(files.map(async (file) => {
    const route = `/app/${file}`;
    const { text, headers } = await http(address, route, { status: 200, accept: '*/*' });
    assert.match(headers.get('content-type') ?? '', /^application\/javascript\b/i, route);
    assert.equal(headers.get('x-content-type-options'), 'nosniff', route);
    assert.ok(text.trim(), `${route} was empty`);
    assert.doesNotMatch(text, externalCdn, route);
    assert.equal(stripTypeScriptTypes(text, { mode: 'strip' }), text, `${route} still contains TypeScript syntax`);
    assert.doesNotMatch(text, /^\s*import\s+type\b|\binterface\s+\w+\s*\{|:\s*readonly\s/m, `${route} kept type-only syntax`);
    return [route, text] as const;
  }));
  // Served Stage 3C client code carries its new UI hooks.
  const served = new Map(app);
  assert.match(served.get('/app/views/chats.ts') ?? '', /export function buildTranscriptRows\b/);
  assert.match(served.get('/app/views/board.ts') ?? '', /worker-detail-dialog/);
  assert.match(served.get('/app/api.ts') ?? '', /\/workers\//);
  assert.match(served.get('/app/state.ts') ?? '', /selectedWorkerDetail/);
  assert.match(served.get('/app/views/settings.ts') ?? '', /skills-list/);
  assert.match(served.get('/app/views/inbox.ts') ?? '', /risk-notice-quiet/);

  // Node 22 exposes SourceTextModule behind this flag. Parse (never evaluate) the exact HTTP responses.
  execFileSync(process.execPath, ['--experimental-vm-modules', '--no-warnings', '--input-type=module', '--eval', `
    import { readFileSync } from 'node:fs';
    import { SourceTextModule } from 'node:vm';
    for (const [identifier, source] of JSON.parse(readFileSync(0, 'utf8'))) {
      try { new SourceTextModule(source, { identifier }); }
      catch (error) { throw new Error(identifier + ': ' + error.message, { cause: error }); }
    }
  `], { input: JSON.stringify([...vendor, ...app]), timeout: REQUEST_TIMEOUT_MS });

  const { text: rawCss, headers } = await http(address, '/app/styles.css', { status: 200, accept: 'text/css' });
  assert.match(headers.get('content-type') ?? '', /^text\/css\b/i);
  assert.doesNotMatch(rawCss, externalCdn);
  const css = rawCss.replace(/\/\*[\s\S]*?\*\//g, '');
  const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selectors, body]) => ({
    selectors: selectors.split(',').map((selector) => selector.trim()),
    body,
  }));
  const ruleFor = (selector: string | RegExp) => rules.filter(({ selectors }) =>
    selectors.some((candidate) => typeof selector === 'string' ? candidate === selector : selector.test(candidate)));
  const declares = (selector: string, property: string, value: string) =>
    ruleFor(selector).some(({ body }) => new RegExp(`(?:^|[;{\\s])${property}\\s*:\\s*${value}\\s*(?:;|$)`, 'i').test(body));

  const root = /:root\s*\{([^}]+)\}/.exec(css)?.[1] ?? '';
  assert.match(root, /--activity-job\s*:\s*#3A7D9B\s*;/i);
  assert.ok(declares('dialog:modal', 'overscroll-behavior', 'contain'), 'dialog:modal contains overscroll');
  assert.ok(declares('dialog::backdrop', 'overscroll-behavior', 'contain'), 'dialog::backdrop contains overscroll');
  for (const selector of ['.job-group', '.job-chip', '.roster', '.overlap-badge', '.integration-badge', '.risk-notice', '.risk-notice-quiet']) {
    assert.ok(ruleFor(selector).length > 0, `missing CSS rule for ${selector}`);
  }
  assert.ok(ruleFor('.job-chip').some(({ body }) => /var\(--activity-job\)/.test(body)), '.job-chip uses the job accent');
  assert.ok(ruleFor('.job-group').some(({ body }) => /border-left\s*:/.test(body)), '.job-group draws its grouping rule');
  assert.ok(ruleFor(/^\S*:focus-visible$/).some(({ body }) => /outline\s*:/.test(body)), ':focus-visible draws an outline');
  assert.ok(ruleFor(':focus-visible').length > 0, 'global :focus-visible rule');
});

/* ================================================================== */
/* 2. Auth gate for Stage 3C endpoints                                  */
/* ================================================================== */

test('Stage 3C endpoints answer 401 auth_required to unauthenticated GET, PUT and POST requests', testTimeout, async (t) => {
  const { address } = await workspace(t).open();
  const cookie = await enroll(address);
  const routes = [
    '/api/tasks/task:fake/messages',
    '/api/tasks/task:fake/workers/worker:fake',
    '/api/settings/roles',
    '/api/skills',
    '/api/jobs',
  ];
  for (const route of routes) {
    for (const method of ['GET', 'PUT', 'POST'] as const) {
      for (const credentials of [undefined, 'neul_session=forged-session-token']) {
        const denied = await json<{ code: string; error: string }>(address, route, {
          method, status: 401, ...(credentials ? { cookie: credentials } : {}),
          ...(method === 'GET' ? {} : { body: { impl: { reasoningEffort: 'max' } } }),
        });
        assert.equal(denied.code, 'auth_required', `${method} ${route}`);
      }
    }
  }
  // The unauthenticated PUT changed nothing, and the same routes work with the owner's session.
  const roles = await json<RoleDefaultsView>(address, '/api/settings/roles', { cookie });
  assert.notEqual(roles.roles.impl.reasoningEffort, 'max');
  assert.ok(Array.isArray((await json<{ skills: SkillSummary[] }>(address, '/api/skills', { cookie })).skills));
  assert.deepEqual(await json(address, '/api/jobs', { cookie }), { jobs: [] });
  assert.equal((await json<{ error: string }>(address, '/api/tasks/task:fake/messages', { cookie, status: 404 })).error,
    'Unknown task: task:fake');
});

/* ================================================================== */
/* 3. Transcript job grouping, task roster/transcript, impl detail API  */
/* ================================================================== */

type ChatEntries = Awaited<ReturnType<NeulHost['listChatEntries']>>;

function assistantPair(rows: readonly ClientTranscriptRow[], callId: string): ClientToolPair {
  const pairs = rows.flatMap((row) => row.kind === 'assistant' ? row.tools.filter((pair) => pair.call?.id === callId) : []);
  assert.equal(pairs.length, 1, `one assistant tool pair for ${callId}`);
  return pairs[0];
}

test('background bash and researcher job updates group under their parent tool calls over HTTP', testTimeout, async (t) => {
  const ws = workspace(t);
  const researchGate = Promise.withResolvers<void>();
  const researcherEntered = Promise.withResolvers<void>();
  const { host, address } = await ws.open({
    shellCancelGraceMs: 150,
    scriptedHandler: async (ctx) => {
      if (isResearcherCall(ctx)) {
        researcherEntered.resolve();
        await researchGate.promise;
        return { text: 'Stage 3C research findings: the lockfile is stale.' };
      }
      return principalStep(ctx);
    },
  });
  ws.cleanup.push(() => researchGate.resolve());
  const cookie = await enroll(address);
  const { chat } = await json<{ chat: ChatRecord }>(address, '/api/chats', {
    method: 'POST', status: 201, cookie, body: { title: 'Stage 3C jobs', privacyTier: 'public' },
  });
  const chatPath = `/api/chats/${encodeURIComponent(chat.chatRef)}`;

  async function callTool(id: string, name: string, args: Record<string, unknown>) {
    const sent = await json<{ ok: boolean; answerText?: string; error?: string }>(address, `${chatPath}/messages`, {
      method: 'POST', cookie, body: { content: callPrompt(id, name, args), wait: true },
    });
    assert.equal(sent.ok, true, sent.error);
    const answer = JSON.parse(sent.answerText ?? '{}') as { tool: string; isError: boolean; text: string };
    assert.equal(answer.tool, name);
    assert.equal(answer.isError, false, answer.text);
    const jobRef = JOB_REF_RE.exec(answer.text)?.[0];
    assert.ok(jobRef, `${name} returned a job ref: ${answer.text}`);
    return jobRef;
  }
  const entries = () => json<ChatEntries>(address, `${chatPath}/messages`, { cookie });
  const scopeJobs = async () => (await json<{ jobs: JobRecord[] }>(address,
    `/api/jobs?scopeRef=${encodeURIComponent(chat.chatRef)}`, { cookie })).jobs;
  const delivered = (jobRef: string) => until(async () => {
    const { job } = await json<{ job: JobRecord }>(address, `/api/jobs/${encodeURIComponent(jobRef)}`, { cookie });
    return job.status !== 'running' && job.delivered ? job : undefined;
  }, `${jobRef} to finish and be delivered`);

  const bashRef = await callTool('call-stage3c-bash', 'bash', {
    command: 'echo STAGE3C-BG-START; sleep 0.3; echo STAGE3C-BG-END', background: true,
  });
  const bashJob = await delivered(bashRef);
  assert.equal(bashJob.kind, 'shell');
  assert.equal(bashJob.status, 'completed');
  assert.equal(bashJob.originToolCallId, 'call-stage3c-bash');

  const researchRef = await callTool('call-stage3c-research', 'delegate', {
    role: 'researcher', instruction: 'Investigate the STAGE3C flaky build.', background: true,
  });
  await bounded(researcherEntered.promise, 'the background researcher to start');
  const running = await scopeJobs();
  assert.deepEqual(running.map(({ jobRef }) => jobRef).sort(), [bashRef, researchRef].sort());
  const researchRunning = running.find(({ jobRef }) => jobRef === researchRef);
  assert.equal(researchRunning?.status, 'running');
  assert.equal(researchRunning.kind, 'researcher');
  assert.equal(researchRunning.originToolCallId, 'call-stage3c-research');

  // While the researcher runs: the shell update is grouped; the researcher is attached by its live record.
  const during = await entries();
  const updatesDuring = during.messages.filter((message) => message.kind === 'job_update');
  assert.deepEqual(updatesDuring.map(({ jobRef, originToolCallId, status, jobKind }) => [jobRef, originToolCallId, status, jobKind]),
    [[bashRef, 'call-stage3c-bash', 'completed', 'shell']]);
  let rows = chatsModule.buildTranscriptRows(during.messages, running);
  const bashPair = assistantPair(rows, 'call-stage3c-bash');
  assert.equal(bashPair.call?.name, 'bash');
  assert.equal(bashPair.result?.toolCallId, 'call-stage3c-bash');
  assert.equal((bashPair.result?.details as { jobRef?: string } | undefined)?.jobRef, bashRef);
  assert.deepEqual(bashPair.jobUpdates.map(({ jobRef }) => jobRef), [bashRef]);
  assert.deepEqual(bashPair.liveJobs.map(({ jobRef }) => jobRef), [bashRef]);
  const researchPairDuring = assistantPair(rows, 'call-stage3c-research');
  assert.deepEqual(researchPairDuring.jobUpdates, []);
  assert.deepEqual(researchPairDuring.liveJobs.map(({ jobRef, status }) => [jobRef, status]), [[researchRef, 'running']]);
  assert.equal(rows.some((row) => row.kind === 'orphan_job'), false, 'no detached job cards');

  researchGate.resolve();
  const researchJob = await delivered(researchRef);
  assert.equal(researchJob.status, 'completed', researchJob.summary ?? undefined);
  assert.ok(researchJob.workerRef);
  const after = await entries();
  const finalJobs = await scopeJobs();
  const updates = after.messages.filter((message) => message.kind === 'job_update');
  assert.equal(updates.length, 2, 'exactly one update per job');
  const researchUpdate = updates.find(({ jobRef }) => jobRef === researchRef);
  assert.equal(researchUpdate?.originToolCallId, 'call-stage3c-research');
  assert.equal(researchUpdate.jobKind, 'researcher');
  assert.equal(researchUpdate.status, 'completed');
  assert.equal(researchUpdate.workerRef, researchJob.workerRef);
  assert.equal(researchUpdate.artifactRef, researchJob.artifactRef);
  const delegateResult = after.messages.find((message) => message.kind === 'tool_result' && message.toolCallId === 'call-stage3c-research');
  assert.equal((delegateResult?.details as { jobRef?: string } | undefined)?.jobRef, researchRef);

  rows = chatsModule.buildTranscriptRows(after.messages, finalJobs);
  assert.equal(rows.some((row) => row.kind === 'orphan_job'), false);
  assert.equal(rows.some((row) => row.kind === 'message' && row.message.kind === 'job_update'), false);
  for (const [callId, jobRef, kind] of [['call-stage3c-bash', bashRef, 'shell'], ['call-stage3c-research', researchRef, 'researcher']] as const) {
    const pair = assistantPair(rows, callId);
    assert.deepEqual(pair.jobUpdates.map((update) => [update.jobRef, update.jobKind, update.originToolCallId]), [[jobRef, kind, callId]]);
    assert.deepEqual(pair.liveJobs.map((job) => [job.jobRef, job.status]), [[jobRef, 'completed']]);
  }

  // Orphans: an update without a parent row shows once (its latest state); a parentless ID falls back to its job ref.
  const bashUpdate = updates.find(({ jobRef }) => jobRef === bashRef);
  assert.ok(bashUpdate);
  const orphanRef = `job:${randomUUID()}`;
  const orphanRunning = { ...bashUpdate, entryId: 900_001, id: '900001', jobRef: orphanRef, originToolCallId: 'call-compacted', status: 'running' as const };
  const orphanFinal = { ...orphanRunning, entryId: 900_003, id: '900003', status: 'interrupted' as const, summary: 'Interrupted on restart' };
  const byJobRef = { ...bashUpdate, entryId: 900_002, id: '900002', originToolCallId: null };
  const withOrphans = chatsModule.buildTranscriptRows([...after.messages, orphanRunning, byJobRef, orphanFinal], finalJobs);
  const orphans = withOrphans.filter((row) => row.kind === 'orphan_job');
  assert.equal(orphans.length, 1);
  assert.equal(orphans[0].kind === 'orphan_job' && orphans[0].update, orphanFinal);
  assert.equal(withOrphans.at(-1), orphans[0], 'an orphan stays at its transcript position');
  assert.deepEqual(assistantPair(withOrphans, 'call-stage3c-bash').jobUpdates.map(({ entryId }) => entryId),
    [bashUpdate.entryId, byJobRef.entryId]);
  assert.equal(chatsModule.shortJobLabel(bashRef), `job/${short(bashRef)}`);
  assert.equal(host.listJobs({ scopeRef: chat.chatRef }).length, 2);
});

test('task roster, lead transcript and impl worker detail APIs cover integrated and conflicting workers', testTimeout, async (t) => {
  const ws = workspace(t);
  const cleanText = initialApp.replace('line 1\n', 'clean edit\n');
  const conflictText = initialApp.replace('line 1\n', 'conflict edit\n');
  const conflictEntered = Promise.withResolvers<void>();
  let hostRef: NeulHost | undefined;
  const handler: ScriptedModelHandler = async (ctx) => {
    const { role, taskRef, label, input, round, results } = modelTurn(ctx);
    const host = hostRef!;
    if (role === 'impl') {
      if (label === 'clean') {
        if (round === 0) return { toolCalls: [tool('write', { path: 'app.txt', content: cleanText })] };
        await bounded(conflictEntered.promise, 'the conflicting impl to start in parallel');
        return { text: 'clean impl answered' };
      }
      assert.equal(label, 'conflict');
      if (round === 0) {
        conflictEntered.resolve();
        return { toolCalls: [tool('write', { path: 'app.txt', content: conflictText })] };
      }
      await until(() => implWorker(host, taskRef, 'clean').integrationStatus === 'integrated', 'clean impl integration');
      return { text: 'conflict impl answered' };
    }
    if (input === 'Leave the project untouched') return { text: 'Nothing to change.' };
    if (round === 0) return { toolCalls: [delegateImpl('clean', 'conflict')] };
    const assigned = delegateOutput(results[0]);
    assert.deepEqual(assigned.map(({ status, integrationStatus }) => [status, integrationStatus]),
      [['answered', 'integrated'], ['answered', 'not_integrated']]);
    return { text: 'Lead reviewed both implementations.' };
  };
  const { host, address } = await ws.open({ scriptedHandler: handler, shellCancelGraceMs: 100 });
  hostRef = host;
  const cookie = await enroll(address);
  await json(address, '/api/settings/defaults', { method: 'PUT', cookie, body: { maxConcurrentImplPerTask: 2 } });
  const { repo } = initRepo(ws.root, 'source');
  const { project } = await json<{ project: ProjectRecord }>(address, '/api/projects', {
    method: 'POST', status: 201, cookie, body: { name: 'Stage 3C roster', sourceType: 'server_path', sourceUri: repo },
  });
  const created = await json<{ kind: string; task: TaskRecord }>(address, '/api/tasks', {
    method: 'POST', status: 201, cookie,
    body: { projectRef: project.projectRef, title: 'Parallel impl roster', prompt: 'Split app.txt edits', originKind: 'board', wait: true },
  });
  assert.equal(created.kind, 'created');
  const taskRef = created.task.taskRef;
  const taskPath = `/api/tasks/${encodeURIComponent(taskRef)}`;

  const detail = await json<TaskDetail>(address, taskPath, { cookie });
  assert.equal(detail.task.status, 'waiting_owner', detail.task.error ?? undefined);
  assert.ok(detail.leadWorker);
  assert.equal(detail.leadWorker.role, 'lead');
  assert.equal(detail.leadWorker.workerRef, detail.task.workerSessionRef);
  assert.ok(detail.workers.every(({ role, workerRef }) => role !== 'lead' && workerRef !== detail.leadWorker?.workerRef),
    'workers lists delegated workers only');
  const impls = detail.workers.filter(({ role }) => role === 'impl');
  assert.deepEqual(impls.map(({ label }) => label).sort(), ['clean', 'conflict']);
  const clean = impls.find(({ label }) => label === 'clean')!;
  const conflict = impls.find(({ label }) => label === 'conflict')!;
  assert.equal(clean.integrationStatus, 'integrated');
  assert.equal(conflict.integrationStatus, 'not_integrated');
  assert.deepEqual(conflict.conflictFiles, ['app.txt']);
  assert.ok(detail.overlapFiles.includes('app.txt'), JSON.stringify(detail.overlapFiles));
  assert.deepEqual(detail.checks, []);
  assert.ok(detail.peakConcurrentImpl >= 2, `peak ${detail.peakConcurrentImpl}`);
  assert.equal(detail.task.peakConcurrentImpl, detail.peakConcurrentImpl);
  assert.equal(detail.deliveryResult, null);

  const transcript = await json<TaskEntries>(address, `${taskPath}/messages`, { cookie });
  assert.equal(transcript.task.taskRef, taskRef);
  assert.ok(Array.isArray(transcript.instructions) && Array.isArray(transcript.jobs));
  assert.equal(transcript.messages.find(({ kind }) => kind === 'user')?.text, 'Split app.txt edits');
  const delegateCall = transcript.messages.flatMap(({ toolCalls }) => toolCalls ?? []).find(({ name }) => name === 'delegate');
  assert.ok(delegateCall);
  assert.ok(transcript.messages.some(({ kind, toolCallId }) => kind === 'tool_result' && toolCallId === delegateCall.id));
  assert.ok(transcript.messages.some(({ kind, text }) => kind === 'assistant' && text === 'Lead reviewed both implementations.'));
  // The lead transcript holds the lead's own turns; impl turns only reach it through the delegate tool result.
  assert.ok(!transcript.messages.some(({ kind, text }) => kind === 'assistant' && /impl answered/.test(text)));
  assert.ok(!transcript.messages.some(({ kind, text }) => kind === 'user' && /^Implement (clean|conflict)/.test(text)));

  const workerPath = (worker: WorkerSessionRecord, task = taskRef) =>
    `/api/tasks/${encodeURIComponent(task)}/workers/${encodeURIComponent(worker.workerRef)}`;
  const cleanDetail = await json<WorkerDetail>(address, workerPath(clean), { cookie });
  assert.deepEqual(Object.keys(cleanDetail).sort(), ['diff', 'jobs', 'messages', 'worker']);
  assert.equal(cleanDetail.worker.workerRef, clean.workerRef);
  assert.ok(cleanDetail.worker.worktreePath && !fs.existsSync(cleanDetail.worker.worktreePath), 'integrated worktree was removed');
  assert.ok(cleanDetail.worker.branch);
  assert.equal(branchHead(project.repoPath, cleanDetail.worker.branch), cleanDetail.worker.headCommit, 'branch kept in the bare repo');
  assert.ok(cleanDetail.diff);
  assert.deepEqual(cleanDetail.diff.files.map(({ path: file, status }) => [file, status]), [['app.txt', 'modified']]);
  assert.match(cleanDetail.diff.patch, /^\+clean edit$/m);
  assert.match(cleanDetail.diff.patch, /^-line 1$/m);
  assert.equal(cleanDetail.diff.headCommit, clean.headCommit);
  assert.equal(cleanDetail.messages.find(({ kind }) => kind === 'user')?.text.includes('Implement clean'), true);
  assert.ok(cleanDetail.messages.some(({ kind, text }) => kind === 'assistant' && text === 'clean impl answered'));
  assert.ok(Array.isArray(cleanDetail.jobs));

  const conflictDetail = await json<WorkerDetail>(address, workerPath(conflict), { cookie });
  assert.equal(conflictDetail.worker.integrationStatus, 'not_integrated');
  assert.deepEqual(conflictDetail.worker.conflictFiles, ['app.txt']);
  assert.ok(conflictDetail.worker.worktreePath && fs.existsSync(conflictDetail.worker.worktreePath), 'conflicting worktree is retained');
  assert.ok(conflictDetail.diff);
  assert.deepEqual(conflictDetail.diff.files.map(({ path: file }) => file), ['app.txt']);
  assert.match(conflictDetail.diff.patch, /^\+conflict edit$/m);
  assert.ok(conflictDetail.messages.some(({ kind, text }) => kind === 'assistant' && text === 'conflict impl answered'));

  const leadDetail = await json<WorkerDetail>(address, workerPath(detail.leadWorker), { cookie });
  assert.equal(leadDetail.worker.role, 'lead');
  assert.equal(leadDetail.diff, null, 'only impl workers have a worker diff');

  // Scope: another task's ref, unknown tasks and unknown workers are all 404.
  const other = await json<{ task: TaskRecord }>(address, '/api/tasks', {
    method: 'POST', status: 201, cookie,
    body: { projectRef: project.projectRef, title: 'Unrelated task', prompt: 'Leave the project untouched', wait: true },
  });
  for (const route of [
    workerPath(clean, other.task.taskRef),
    workerPath(detail.leadWorker, other.task.taskRef),
    `/api/tasks/task:${randomUUID()}/workers/${encodeURIComponent(clean.workerRef)}`,
    `${taskPath}/workers/worker:${randomUUID()}`,
  ]) {
    assert.match((await json<{ error: string }>(address, route, { cookie, status: 404 })).error, /^Unknown (task|worker)/, route);
  }

  for (const [route, methods] of [
    [`${taskPath}/messages`, ['POST', 'PUT', 'DELETE']],
    [workerPath(clean), ['POST', 'PUT', 'PATCH', 'DELETE']],
  ] as const) {
    for (const method of methods) {
      const denied = await http(address, route, { method, cookie, status: 405, ...(method === 'DELETE' ? {} : { body: {} }) });
      assert.equal(denied.headers.get('allow'), 'GET', `${method} ${route}`);
    }
  }
});

/* ================================================================== */
/* 4. Client views rendered with Preact onto a pure-Node DOM            */
/* ================================================================== */

test('ChatsView groups running and finished background jobs under their tool calls', testTimeout, async (t) => {
  const chatRef = ref('chat');
  const runningShell = jobFixture({
    kind: 'shell', status: 'running', scopeRef: chatRef, originToolCallId: 'call-shell-running',
    command: 'npm run watch -- --poll', label: 'bash: npm run watch', pid: 4242,
  });
  const runningResearch = jobFixture({
    kind: 'researcher', status: 'running', scopeRef: chatRef, originToolCallId: 'call-research-running',
    command: 'Investigate the flaky Stage 3C build', workerRef: `worker:${randomUUID()}`,
  });
  const doneShell = jobFixture({
    kind: 'shell', status: 'failed', scopeRef: chatRef, originToolCallId: 'call-shell-done', command: 'make build',
    exitCode: 3, durationMs: 1200, summary: 'exited with code 3', artifactRef: ref('artifact'),
  });
  const doneResearch = jobFixture({
    kind: 'researcher', status: 'completed', scopeRef: chatRef, originToolCallId: 'call-research-done',
    command: 'Research why the lockfile drifts', durationMs: 2500, summary: 'Root cause: stale lockfile',
    artifactRef: ref('artifact'), workerRef: `worker:${randomUUID()}`,
  });
  const orphan = jobFixture({
    kind: 'shell', status: 'interrupted', scopeRef: chatRef, originToolCallId: 'call-compacted', summary: 'Interrupted on restart',
  });
  const backgrounded = (entryId: number, job: JobRecord, toolName: string): NormalizedChatMessage => ({
    entryId, kind: 'tool_result', toolName, toolCallId: job.originToolCallId ?? undefined, isError: false,
    text: `Command moved to background job ${job.jobRef}`, details: { jobRef: job.jobRef, backgrounded: true },
  });
  const messages: NormalizedChatMessage[] = [
    { entryId: 1, kind: 'user', text: 'Start the watcher and research the flake' },
    { entryId: 2, kind: 'assistant', text: 'Starting both in the background.', toolCalls: [
      { id: 'call-shell-running', name: 'bash', arguments: { command: runningShell.command, background: true } },
      { id: 'call-research-running', name: 'delegate', arguments: { role: 'researcher', instruction: runningResearch.command, background: true } },
    ] },
    backgrounded(3, runningShell, 'bash'),
    backgrounded(4, runningResearch, 'delegate'),
    { entryId: 5, kind: 'assistant', text: 'Both jobs are running.' },
    { entryId: 6, kind: 'user', text: 'Now build and research the lockfile' },
    { entryId: 7, kind: 'assistant', text: '', toolCalls: [
      { id: 'call-shell-done', name: 'bash', arguments: { command: 'make build', background: true } },
      { id: 'call-research-done', name: 'delegate', arguments: { role: 'researcher', instruction: doneResearch.command, background: true } },
    ] },
    backgrounded(8, doneShell, 'bash'),
    backgrounded(9, doneResearch, 'delegate'),
    { entryId: 10, kind: 'assistant', text: 'I will report back.' },
    jobUpdateEntry(11, doneShell),
    jobUpdateEntry(12, doneResearch),
    jobUpdateEntry(13, orphan),
  ];
  const chat: ChatRecord = {
    chatRef, title: 'Background jobs', privacyTier: 'public', cwd: '/srv/neul/home', conversationId: 3,
    workerSessionRef: `worker:${randomUUID()}`, activeTurnRef: null, archivedAt: null, createdAt: EARLIER, updatedAt: NOW,
  };
  let liveJobs = [runningShell, runningResearch, doneShell, doneResearch];
  const server = fakeFetch(({ method, url }) => {
    if (method === 'POST' && url === `/api/jobs/${encodeURIComponent(runningShell.jobRef)}/cancel`) {
      liveJobs = liveJobs.map((job) => job.jobRef === runningShell.jobRef
        ? { ...job, status: 'cancelled', durationMs: 3000, signal: 'SIGTERM', delivered: true, completedAt: NOW }
        : job);
      return { body: { job: liveJobs[0] } };
    }
    if (method === 'GET' && url === '/api/jobs') return { body: { jobs: liveJobs } };
    if (method === 'GET' && url === `/api/chats/${encodeURIComponent(chatRef)}/messages`) {
      return { body: { chat, messages, turns: [], instructions: [] } };
    }
    return undefined;
  });
  const dom = mountDom(t, server.fetch);
  setClientState({ chats: [chat], selectedChatRef: chatRef, chatMessages: messages, jobs: liveJobs, activeView: 'chats' });
  dom.mount(chatsModule.ChatsView);
  await settle();

  const log = one(dom.root, 'div[role="log"]', 'conversation transcript');
  assert.equal(log.getAttribute('aria-label'), 'Conversation transcript');
  const groups = log.querySelectorAll('.job-group');
  assert.equal(groups.length, 5, 'four grouped jobs and one orphan update');

  function groupFor(job: JobRecord, toolName: string, preview: string) {
    const chip = byText(log, '.job-chip', `job/${short(job.jobRef)}`);
    assert.equal(chip.getAttribute('title'), job.jobRef);
    const group = chip.closest('.job-group');
    assert.ok(group, 'chip sits inside a .job-group');
    const parent = group.closest('article.msg-assistant');
    assert.ok(parent, `${job.jobRef} is grouped under an assistant message, not a detached card`);
    // The group directly follows its tool row (the call/result pair).
    const toolRow = group.previousElementSibling;
    assert.ok(toolRow && toolRow.matches('details.tool-details'), 'the tool row immediately precedes the group');
    assert.equal(textOf(toolRow.querySelector('.tool-name')), toolName);
    assert.equal(textOf(toolRow.querySelector('.tool-cmd')), preview);
    assert.equal(toolRow.querySelector('summary .job-group'), null);
    return group;
  }

  for (const [job, toolName, label] of [
    [runningShell, 'bash', 'Command'], [runningResearch, 'delegate', 'Prompt'],
  ] as const) {
    const group = groupFor(job, toolName, job.command ?? '');
    assert.match(textOf(group), /^backgrounded job\/[0-9a-f]{8} running · started just now/);
    assert.ok(group.querySelector('.job-dot'));
    const cancel = one(group, 'button', 'Cancel button');
    assert.equal(textOf(cancel), 'Cancel');
    assert.equal(cancel.getAttribute('aria-label'), `Cancel job/${short(job.jobRef)}`);
    assert.equal(cancel.closest('summary'), null, 'Cancel is never inside a <summary>');
    assert.equal(group.querySelector('.job-outcome'), null);
    assert.equal(textOf(one(group, `pre.job-command-preview[aria-label="${label}"]`)), job.command);
  }

  const failedShell = groupFor(doneShell, 'bash', 'make build');
  assert.equal(textOf(failedShell.querySelector('.job-outcome')), 'exited with code 3 after 1.2s');
  assert.equal(failedShell.querySelector('button'), null, 'finished jobs cannot be cancelled');
  assert.equal(one(failedShell, 'code').getAttribute('title'), doneShell.artifactRef);
  assert.match(textOf(failedShell), new RegExp(`artifact ${doneShell.artifactRef}`));
  assert.equal(textOf(one(failedShell, 'pre.job-command-preview[aria-label="Command"]')), 'make build');

  const finishedResearch = groupFor(doneResearch, 'delegate', doneResearch.command ?? '');
  assert.equal(textOf(finishedResearch.querySelector('.job-outcome')), 'completed after 2.5s');
  assert.match(textOf(finishedResearch), /Root cause: stale lockfile/);
  assert.equal(one(finishedResearch, 'code').getAttribute('title'), doneResearch.artifactRef);
  assert.equal(textOf(one(finishedResearch, 'pre.job-command-preview[aria-label="Prompt"]')), doneResearch.command);

  const orphanGroup = byText(log, '.job-chip', `job/${short(orphan.jobRef)}`).closest('.job-group');
  assert.ok(orphanGroup);
  assert.equal(orphanGroup.parentNode, log, 'an orphan update renders as its own transcript row');
  assert.equal(orphanGroup.closest('article'), null);
  assert.match(textOf(orphanGroup), /^background job job\/[0-9a-f]{8} interrupted Interrupted on restart$/);

  // The header strip also offers Cancel for running jobs; no Cancel control anywhere sits inside a <summary>.
  const cancels = dom.root.querySelectorAll('button[aria-label^="Cancel job/"]');
  assert.equal(cancels.length, 4);
  assert.ok(cancels.every((button) => button.closest('summary') === null));
  const strip = one(dom.root, '.job-strip', 'background job strip');
  assert.equal(strip.querySelectorAll('.job-chip').length, 4);
  assert.equal(strip.querySelectorAll('button').length, 2);
  assert.equal(dom.root.querySelectorAll('summary button').length, 0);

  // Cancel posts to the job API and the refreshed job record replaces the running state in place.
  const cancel = one(groupFor(runningShell, 'bash', runningShell.command ?? ''), 'button');
  await cancel.fire('click');
  assert.deepEqual(server.calls[0], {
    method: 'POST', url: `/api/jobs/${encodeURIComponent(runningShell.jobRef)}/cancel`, body: {},
  });
  await until(() => textOf(groupFor(runningShell, 'bash', runningShell.command ?? '').querySelector('.job-outcome')) === 'cancelled after 3s',
    'the cancelled job outcome');
  assert.equal(groupFor(runningShell, 'bash', runningShell.command ?? '').querySelector('button'), null);
});

test('ChatsView keeps a raised chat\'s model mismatch visible and offers eligible models and a new chat', testTimeout, async (t) => {
  const chatRef = ref('chat');
  const chat: ChatRecord = {
    chatRef, title: 'Raise me', privacyTier: 'public', cwd: '/srv/neul/home', conversationId: 4,
    workerSessionRef: `worker:${randomUUID()}`, activeTurnRef: null, archivedAt: null, createdAt: EARLIER, updatedAt: NOW,
  };
  const raised: ChatRecord = { ...chat, privacyTier: 'private', updatedAt: NOW };
  const newChat: ChatRecord = { ...raised, chatRef: ref('chat'), title: 'New chat', conversationId: 5 };
  const alternative = { provider: 'fx-private', modelId: 'priv-1', name: 'Fx Private', privacyTier: 'private' };
  const mismatch = {
    eligible: false, model: { provider: 'fx-public', modelId: 'pub-1' }, code: 'privacy_tier',
    message: 'fx-public/pub-1 is classified public and cannot answer a private chat.',
    alternatives: [alternative], suggestNewChat: true,
  };
  const encoded = encodeURIComponent(chatRef);
  let checkFails = false;
  let createFails = false;
  // The principal default is the public model that just failed; settings list another private model as eligible.
  const settingsView = {
    defaultPrivacyTier: 'public', defaultModel: { provider: 'fx-public', modelId: 'pub-1' },
    gitIdentity: { name: 'Neul', email: 'neul@example.test' }, providers: [], secrets: [],
    eligibleModels: {
      public: [{ provider: 'fx-public', modelId: 'pub-1', name: 'Fx Public', privacyTier: 'public' }],
      private: [{ provider: 'fx-private', modelId: 'priv-2', name: 'Fx Private 2', privacyTier: 'private' }],
    },
  };
  const server = fakeFetch(({ method, url }) => {
    if (method === 'GET' && url === '/api/settings') return { body: settingsView };
    if (method === 'POST' && url === `/api/chats/${encoded}/tier`) {
      return {
        body: checkFails
          ? { chat: raised, modelCompatibility: null, modelCompatibilityError: 'availability checker failed' }
          : { chat: raised, modelCompatibility: mismatch },
      };
    }
    if (method === 'PATCH' && url === `/api/chats/${encoded}`) return { body: { chat: raised } };
    if (method === 'POST' && url === '/api/chats') {
      return createFails
        ? { status: 503, body: { error: 'chat store unavailable' } }
        : { body: { chat: newChat } };
    }
    if (method === 'GET' && url === '/api/jobs') return { body: { jobs: [] } };
    if (method === 'GET' && /^\/api\/chats\/[^/]+\/messages$/.test(url)) {
      return { body: { chat: url.includes(encoded) ? raised : newChat, messages: [], turns: [], instructions: [] } };
    }
    return undefined;
  });
  const dom = mountDom(t, server.fetch);
  setClientState({ chats: [chat], selectedChatRef: chatRef, activeView: 'chats' });
  dom.mount(chatsModule.ChatsView);
  await settle();

  const notice = () => dom.root.querySelectorAll('.chat-model-notice');
  const raise = async () => {
    await byText(dom.root, 'button', 'Raise to Private').fire('click');
    await settle();
    const confirm = one(dom.root, '.chat-detail-header .warning-edge[role="alert"]', 'raise confirmation');
    await byText(confirm, 'button', 'Raise to Private').fire('click');
    await until(() => notice().length === 1, 'the model compatibility notice');
  };
  await raise();
  assert.deepEqual(server.calls.find((call) => call.method === 'POST')?.body, { privacyTier: 'private' });
  assert.ok(clientSignal<Record<string, unknown>>('chatModelNotices').value[chatRef], 'the notice is kept in UI state');

  // The mismatch is visible right away, not only after a later turn fails, with every recovery path.
  const banner = one(dom.root, '.chat-model-notice');
  assert.equal(banner.getAttribute('role'), 'alert');
  assert.ok(banner.matches('.warning-edge'));
  assert.match(textOf(banner), /does not qualify for a private chat/);
  assert.match(textOf(banner), /fx-public\/pub-1 is classified public and cannot answer a private chat\./);
  const eligibleModels = one(banner, '[aria-label="Eligible models"]');
  assert.equal(byText(eligibleModels, 'button', 'Use Fx Private').getAttribute('title'), 'fx-private/priv-1');
  byText(eligibleModels, 'button', 'Use Automatic');
  byText(banner, 'button', 'Start new private chat');
  byText(banner, 'button', 'Dismiss');

  // Switching to an eligible model saves it on the chat and clears the notice.
  await byText(banner, 'button', 'Use Fx Private').fire('click');
  await until(() => notice().length === 0, 'the notice to clear after switching models');
  assert.deepEqual(server.calls.find((call) => call.method === 'PATCH'), {
    method: 'PATCH', url: `/api/chats/${encoded}`, body: { model: { provider: 'fx-private', modelId: 'priv-1' } },
  });

  // "Start new private chat" from a mismatch starts the replacement on the qualified alternative, never on the
  // ineligible default it would otherwise inherit.
  setClientState({ chats: [chat], selectedChatRef: chatRef });
  await settle();
  let calls = server.calls.length;
  await raise();
  await byText(one(dom.root, '.chat-model-notice'), 'button', 'Start new private chat').fire('click');
  await until(() => clientSignal('selectedChatRef').value === newChat.chatRef, 'the replacement chat to open');
  assert.deepEqual(server.calls.slice(calls).find((call) => call.method === 'POST' && call.url === '/api/chats')?.body,
    { privacyTier: 'private', model: { provider: 'fx-private', modelId: 'priv-1' } });
  assert.equal(clientSignal<Record<string, unknown>>('chatModelNotices').value[chatRef], undefined,
    'the notice clears once the replacement chat exists');

  // A failed compatibility check is shown too; without alternatives the replacement takes the first model the
  // settings list as eligible for the tier, and the notice stays until the new chat has actually been created.
  setClientState({ chats: [chat], selectedChatRef: chatRef });
  await settle();
  calls = server.calls.length;
  checkFails = true;
  await raise();
  const errorBanner = one(dom.root, '.chat-model-notice');
  assert.match(textOf(errorBanner), /Could not check this chat’s model for a private chat/);
  assert.match(textOf(errorBanner), /availability checker failed/);
  assert.equal(errorBanner.querySelector('[aria-label="Eligible models"]'), null);
  createFails = true;
  await byText(errorBanner, 'button', 'Start new private chat').fire('click');
  await until(() => clientSignal('errorBanner').value, 'the failed chat creation to be reported');
  assert.ok(clientSignal<Record<string, unknown>>('chatModelNotices').value[chatRef], 'a failed create keeps the notice');
  assert.equal(notice().length, 1);
  assert.equal(clientSignal('selectedChatRef').value, chatRef);

  createFails = false;
  await byText(one(dom.root, '.chat-model-notice'), 'button', 'Start new private chat').fire('click');
  await until(() => clientSignal('selectedChatRef').value === newChat.chatRef, 'the new private chat to open');
  const creates = server.calls.slice(calls).filter((call) => call.method === 'POST' && call.url === '/api/chats');
  assert.equal(creates.length, 2);
  for (const create of creates) {
    assert.deepEqual(create.body, { privacyTier: 'private', model: { provider: 'fx-private', modelId: 'priv-2' } },
      'the replacement never inherits the ineligible default');
  }
  assert.equal(clientSignal<Record<string, unknown>>('chatModelNotices').value[chatRef], undefined,
    'starting a new chat from the notice clears it');
});

test('BoardView fetches private candidates and public local merge targets from their owning repositories', testTimeout, async (t) => {
  const project = projectFixture({ repoPath: '/srv/neul/projects/demo/repo.git' });
  const privateRepo = '/srv/neul/projects/demo/private.git';
  const task = taskFixture(project, {
    privacyTier: 'private', status: 'completed',
    deliveryResult: { kind: 'none', candidateCommit: COMMIT_B, deliveredAt: NOW },
  });
  const diff = {
    taskRef: task.taskRef, projectRef: project.projectRef, baseCommit: COMMIT_A, headCommit: COMMIT_B,
    objectFormat: 'sha1', hasUncommittedChanges: false, truncated: false, files: [], patch: '',
  };
  const dom = mountDom(t, fakeFetch((call) => call.url === `/api/tasks/${encodeURIComponent(task.taskRef)}`
    ? { body: { task, candidateRepoPath: privateRepo, activity: [], workers: [], jobs: [] } }
    : undefined).fetch);
  setClientState({ projects: [project], tasks: [task], selectedTaskRef: task.taskRef, taskCandidateRepoPath: privateRepo });
  dom.mount(boardModule.BoardView);
  await settle();
  const candidateCommand = `git fetch ${privateRepo} ${task.branch}`;
  const deliveryCommand = () => textOf(one(dom.root, '.delivery-result .cmd-box code'));
  assert.equal(deliveryCommand(), candidateCommand);

  setClientState({ taskDiff: { ...diff, fetchRepoPath: privateRepo }, taskCandidateRepoPath: null });
  await one(dom.root, '#task-tab-diff').fire('click');
  await settle();
  assert.equal(textOf(one(dom.root, '#task-panel-diff .cmd-box code')), candidateCommand);
  await one(dom.root, '#task-tab-activity').fire('click');
  assert.equal(deliveryCommand(), candidateCommand);

  setClientState({ taskDiff: { ...diff, fetchRepoPath: project.repoPath } });
  const refreshTaskDetail = stateModule['refreshTaskDetail'] as (ref: string) => Promise<string>;
  assert.equal(await refreshTaskDetail(task.taskRef), 'ok');
  await settle();
  assert.equal(deliveryCommand(), candidateCommand);
  await one(dom.root, '#task-tab-diff').fire('click');
  assert.equal(textOf(one(dom.root, '#task-panel-diff .cmd-box code')), candidateCommand);
  await one(dom.root, '#task-tab-activity').fire('click');

  // While privacy isolation is pending the candidate path already names private.git, which does not hold the branch
  // yet: no fetch command is offered anywhere, only a note saying isolation is still pending.
  setClientState({ tasks: [{ ...task, gitIsolationPending: true }], taskCandidateRepoPath: privateRepo });
  await settle();
  const delivery = one(dom.root, '.delivery-result');
  assert.equal(delivery.querySelector('.cmd-box'), null, 'no candidate fetch command while isolation is pending');
  assert.doesNotMatch(textOf(delivery), /private\.git/);
  assert.match(textOf(one(delivery, '.isolation-pending-note')), /awaiting privacy isolation/);
  byText(delivery, 'a', 'Download .patch');
  await one(dom.root, '#task-tab-diff').fire('click');
  await settle();
  const diffPanel = one(dom.root, '#task-panel-diff');
  assert.equal(diffPanel.querySelector('.cmd-box'), null, 'the diff tab withholds the fetch command too');
  assert.doesNotMatch(textOf(diffPanel), /git fetch \S*private\.git/);
  assert.match(textOf(one(diffPanel, '.isolation-pending-note')), /awaiting privacy isolation/);
  await one(dom.root, '#task-tab-activity').fire('click');

  // Once isolation completes the private fetch command returns.
  setClientState({ tasks: [{ ...task, gitIsolationPending: false }] });
  await settle();
  assert.equal(deliveryCommand(), candidateCommand);
  assert.equal(dom.root.querySelectorAll('.isolation-pending-note').length, 0);

  setClientState({ tasks: [{ ...task, deliveryResult: {
    kind: 'local_merge', targetBranch: 'main', baseCommit: COMMIT_A, candidateCommit: COMMIT_B,
    mergedCommit: COMMIT_C, deliveredAt: NOW,
  } }] });
  await settle();
  assert.equal(deliveryCommand(), `git fetch ${project.repoPath} main`);
});

test('NewTaskDialog shows effective-tier readiness for the selected origin chat and ignores stale responses', testTimeout, async (t) => {
  const project = projectFixture({ privacyTier: 'public', deliveryMode: 'pr', checkCommand: null });
  const chatFixture = (title: string, privacyTier: ChatRecord['privacyTier'], conversationId: number): ChatRecord => ({
    chatRef: ref('chat'), title, privacyTier, cwd: '/srv/neul/home', conversationId,
    workerSessionRef: `worker:${randomUUID()}`, activeTurnRef: null, archivedAt: null, createdAt: EARLIER, updatedAt: NOW,
  });
  const publicChat = chatFixture('Public chat', 'public', 7);
  const privateChat = chatFixture('Private chat', 'private', 8);
  const mentionedRef = ref('task');
  const readinessPath = `/api/projects/${encodeURIComponent(project.projectRef)}/readiness`;
  const warnings = {
    checks: { status: 'warning', blocksWork: false, summary: 'No check configured.', settingsSection: 'projects', code: 'no_check', checkCommand: null },
    delivery: {
      status: 'warning', blocksWork: false, summary: 'PR delivery needs permission (remote access unverified).',
      settingsSection: 'projects', code: 'missing_grant', mode: 'pr', destination: 'origin:main', hasGrant: false, remoteVerified: false,
    },
  };
  // With the grant present remote access is still unverified: the row neither blocks nor warns, but stays visible.
  const grantedDelivery = {
    status: 'unknown', blocksWork: false, summary: 'PR delivery to origin:main (remote access unverified).',
    settingsSection: 'projects', mode: 'pr', destination: 'origin:main', hasGrant: true, remoteVerified: false,
  };
  const source = { status: 'ok', blocksWork: false, summary: `Imported ${COMMIT_A.slice(0, 12)} on main.`, settingsSection: 'projects' };
  const readinessFor = (chatRef: string | null) => chatRef === privateChat.chatRef
    ? {
        projectRef: project.projectRef, effectiveTier: 'private', tierRaisedBy: 'chat', canStartWork: false,
        headline: 'Blocked: no eligible model for private tier', source,
        model: {
          status: 'blocked', blocksWork: true, code: 'no_eligible_model', settingsSection: 'providers', eligibleCount: 0,
          modelRef: null, summary: 'No enabled model is classified private.',
        },
        ...warnings,
      }
    : {
        projectRef: project.projectRef, effectiveTier: 'public', tierRaisedBy: null, canStartWork: true,
        headline: 'Ready for work · PR delivery needs permission · No check configured', source,
        model: {
          status: 'ok', blocksWork: false, settingsSection: 'providers', eligibleCount: 1,
          modelRef: { provider: 'fx-public', modelId: 'pub-1' }, summary: '1 model(s) qualify for public work.',
        },
        ...warnings,
        ...(chatRef === publicChat.chatRef ? { delivery: grantedDelivery } : {}),
      };
  const server = fakeFetch(({ method, url }) => {
    if (method === 'POST' && url === '/api/tasks') {
      // The prompt names a private record: the public chat must be raised although the project itself is public.
      return { body: {
        kind: 'confirmation_required', reason: 'tier_escalation', chatRef: publicChat.chatRef, currentTier: 'public',
        targetTier: 'private', projectRef: project.projectRef,
        draft: { projectRef: project.projectRef, title: 'Follow up', prompt: `Follow up on ${mentionedRef}` },
        duplicateMatches: [],
      } };
    }
    if (method !== 'GET' || !url.startsWith(readinessPath)) return undefined;
    const query = new URL(url, 'http://neul.test').searchParams;
    return { body: { readiness: readinessFor(query.get('chatRef')) } };
  });
  // Responses for anything but the private chat are held, so they settle after the newer private selection.
  const held: (() => void)[] = [];
  const fetchStub: typeof server.fetch = async (input, init) => {
    const query = new URL(String(input), 'http://neul.test').searchParams;
    const response = server.fetch(input, init);
    if (String(input).startsWith(readinessPath) && query.get('chatRef') !== privateChat.chatRef) {
      await new Promise<void>((resolve) => held.push(resolve));
    }
    return response;
  };
  const dom = mountDom(t, fetchStub);
  setClientState({ projects: [project], chats: [publicChat, privateChat], tasks: [], boardProjectFilter: project.projectRef });
  dom.mount(boardModule.BoardView);
  await settle();
  await one(dom.root, '.pane-header button.btn-primary', 'New task button').fire('click');
  await settle();
  const dialog = one(dom.root, 'dialog[open]', 'the open new-task dialog');
  const readinessCalls = () => server.calls.filter((call) => call.url.startsWith(readinessPath))
    .map((call) => Object.fromEntries(new URL(call.url, 'http://neul.test').searchParams));
  await until(() => readinessCalls().length === 1, 'the board-origin readiness request');
  assert.deepEqual(readinessCalls()[0], {});

  await one(dialog, 'input[name="new-task-origin"][value="chat"]').fire('change');
  await settle();
  await one(dialog, '#new-task-chat').fire('change', { currentTarget: { value: privateChat.chatRef } });
  await until(() => one(dialog, '.draft-readiness').getAttribute('data-readiness-state') === 'ready', 'the private readiness');
  assert.deepEqual(readinessCalls().at(-1), { chatRef: privateChat.chatRef });

  const showsPrivate = () => {
    const summary = one(dialog, '.draft-readiness');
    assert.equal(summary.getAttribute('data-effective-tier'), 'private');
    assert.match(textOf(summary), /Effective tier private/);
    assert.match(textOf(one(summary, '.tier-raised-note')), /Raised from public by the origin chat/);
    assert.equal(textOf(one(summary, '.readiness-headline')), 'Blocked: no eligible model for private tier');
    const blocking = summary.querySelectorAll('[data-blocks-work="true"]');
    assert.deepEqual(blocking.map((row) => row.getAttribute('data-readiness-row')), ['model']);
    assert.ok(blocking[0].matches('.error-banner'));
    assert.equal(blocking[0].getAttribute('data-code'), 'no_eligible_model');
    assert.match(textOf(blocking[0]), /^Blocks work — Model: No eligible model for private work\./);
    const nonBlocking = summary.querySelectorAll('[data-blocks-work="false"]');
    assert.deepEqual(nonBlocking.map((row) => [row.getAttribute('data-readiness-row'), row.getAttribute('data-code')]),
      [['checks', 'no_check'], ['delivery', 'missing_grant']]);
    for (const row of nonBlocking) {
      assert.ok(row.matches('.warning-edge') && !row.matches('.error-banner'));
      assert.match(textOf(row), /Work can still start/);
      assert.doesNotMatch(textOf(row), /Blocks work/);
    }
  };
  showsPrivate();

  // Older selections (board origin, then the public chat) settle last and must not overwrite the private result.
  assert.ok(held.length >= 1, 'an older readiness response is still in flight');
  for (const release of held.splice(0)) release();
  await settle();
  showsPrivate();

  // Mentioning a ref in the prompt refetches with it; switching back to the public chat drops the elevated tier.
  await one(dialog, '#new-task-prompt').fire('input', { currentTarget: { value: `Follow up on ${mentionedRef}` } });
  await until(() => readinessCalls().some((call) => call.refs === mentionedRef), 'a readiness request with the mentioned ref');
  assert.deepEqual(readinessCalls().at(-1), { chatRef: privateChat.chatRef, refs: mentionedRef });
  await one(dialog, '#new-task-chat').fire('change', { currentTarget: { value: publicChat.chatRef } });
  await until(() => held.length > 0, 'the public-chat readiness request');
  for (const release of held.splice(0)) release();
  await until(() => one(dialog, '.draft-readiness').getAttribute('data-effective-tier') === 'public' &&
    one(dialog, '.draft-readiness').getAttribute('data-readiness-state') === 'ready', 'the public readiness');
  const publicSummary = one(dialog, '.draft-readiness');
  assert.equal(publicSummary.querySelectorAll('.tier-raised-note').length, 0);
  assert.equal(publicSummary.querySelectorAll('[data-blocks-work="true"]').length, 0);
  assert.deepEqual(publicSummary.querySelectorAll('[data-blocks-work="false"]')
    .map((row) => [row.getAttribute('data-readiness-row'), row.getAttribute('data-status')]),
  [['checks', null], ['delivery', 'unknown']]);
  const unverified = one(publicSummary, '[data-status="unknown"]');
  assert.ok(!unverified.matches('.warning-edge') && !unverified.matches('.error-banner'));
  assert.match(textOf(unverified), /^Delivery: PR delivery to origin:main \(remote access unverified\)\.$/);
  assert.deepEqual(readinessCalls().at(-1), { chatRef: publicChat.chatRef, refs: mentionedRef });

  // The raise confirmation names the draft, not the public project, as what requires the private tier.
  await one(dialog, '#new-task-title').fire('input', { currentTarget: { value: 'Follow up' } });
  await settle();
  await one(dialog, 'form').fire('submit');
  await until(() => dialog.querySelectorAll('[role="alert"]').length > 0, 'the tier confirmation');
  const confirmText = textOf(one(dialog, '.warning-edge[role="alert"]'));
  assert.match(confirmText, /The draft's content or references require private\./);
  assert.doesNotMatch(confirmText, /The project is private/);
});

test('BoardView renders the task roster, delivery state and native Cancel and impl worker dialogs', testTimeout, async (t) => {
  const project = projectFixture({
    name: 'Demo app', deliveryMode: 'pr', checkCommand: 'npm test', grants: { remotePush: true, openPr: true },
    forge: { kind: 'mock', owner: 'acme', repo: 'demo', tokenSecretName: 'forge-tok' },
  });
  const leadRef = `worker:${randomUUID()}` as const;
  const task = taskFixture(project, {
    workerSessionRef: leadRef, peakConcurrentImpl: 2,
    deliveryResult: { kind: 'uncertain', mode: 'pr', error: 'Mock forge timed out after the push', attemptedAt: NOW, candidateCommit: COMMIT_B },
  });
  const lead = workerFixture(task, { role: 'lead', workerRef: leadRef, status: 'answered', effectiveEffort: 'high' });
  // Integration removes the impl worktree but, like runtime.ts, leaves ws.worktreePath recorded; only a
  // `worktree_retained` activity naming the worker means the directory is still on disk.
  const clean = workerFixture(task, {
    role: 'impl', label: 'clean', integrationStatus: 'integrated', answerSeq: 1, parentWorkerRef: leadRef,
    branch: `neul/${short(task.taskRef)}/clean`, baseCommit: COMMIT_A, headCommit: COMMIT_B,
    worktreePath: `/srv/neul/worktrees/demo/impl-${short(task.taskRef)}-clean`,
  });
  const conflict = workerFixture(task, {
    role: 'impl', label: 'conflict', integrationStatus: 'not_integrated', answerSeq: 2, conflictFiles: ['app.txt'],
    parentWorkerRef: leadRef, branch: `neul/${short(task.taskRef)}/conflict`, baseCommit: COMMIT_A, headCommit: COMMIT_C,
    worktreePath: `/srv/neul/worktrees/demo/impl-${short(task.taskRef)}`, summary: 'Changed **app.txt** line 1.',
  });
  const check: TaskCheckRecord = {
    checkId: randomUUID(), taskRef: task.taskRef, projectRef: project.projectRef, jobRef: ref('job'), command: 'npm test',
    candidateCommit: COMMIT_B, baseCommit: COMMIT_A, status: 'passed', exitCode: 0, durationMs: 4200,
    artifactRef: ref('artifact'), summary: 'All tests passed', invalidatedReason: null, createdAt: NOW, completedAt: NOW,
  };
  const decision = decisionFixture('merge', task.taskRef, {
    deliveryMode: 'pr', targetBranch: 'main', candidateCommit: COMMIT_B, baseCommit: COMMIT_A, checkId: check.checkId,
  });
  const workerDetail: WorkerDetail = {
    worker: conflict,
    diff: {
      taskRef: task.taskRef, projectRef: project.projectRef, baseCommit: COMMIT_A, headCommit: COMMIT_C, objectFormat: 'sha1',
      hasUncommittedChanges: false, truncated: false,
      files: [{ path: 'app.txt', status: 'modified', additions: 1, deletions: 1, binary: false }],
      patch: 'diff --git a/app.txt b/app.txt\nindex 1111111..2222222 100644\n--- a/app.txt\n+++ b/app.txt\n@@ -1,2 +1,2 @@\n-line 1\n+conflict edit\n line 2\n',
    },
    messages: [
      { entryId: 1, kind: 'user', text: 'Implement conflict' },
      { entryId: 2, kind: 'assistant', text: 'Conflict impl finished its edit.' },
    ],
    jobs: [],
  };
  const dom = mountDom(t, fakeFetch(() => undefined).fetch);
  setClientState({
    projects: [project], tasks: [task], selectedTaskRef: task.taskRef, taskLeadWorker: lead, taskWorkers: [clean, conflict],
    taskChecks: [check], taskOverlapFiles: ['app.txt'], decisions: [decision], selectedWorkerRef: conflict.workerRef,
    selectedWorkerDetail: workerDetail,
  });
  dom.mount(boardModule.BoardView);
  await settle();

  // Roster
  const roster = one(dom.root, 'section.roster');
  assert.equal(roster.getAttribute('aria-label'), 'Task roster');
  assert.equal(textOf(one(roster, '.roster-header strong')), `@lead/${short(leadRef)}`);
  assert.equal(textOf(one(roster, '.roster-header .roster-summary')), '2 subagents, all finished · Peak parallel impl: 2');
  const rows = roster.querySelectorAll('li.roster-row');
  assert.equal(rows.length, 3);
  assert.equal(textOf(rows[0].querySelector('span.ref')), `@lead/${short(leadRef)}`);
  assert.equal(rows[0].querySelector('span.ref')?.getAttribute('title'), leadRef);
  assert.equal(rows[0].querySelector('button'), null);
  assert.deepEqual(roster.querySelectorAll('button.roster-worker-btn').map((button) =>
    [textOf(button), button.getAttribute('aria-haspopup'), button.getAttribute('title')]), [
    [`@impl/${short(clean.workerRef)}`, 'dialog', clean.workerRef],
    [`@impl/${short(conflict.workerRef)}`, 'dialog', conflict.workerRef],
  ]);
  assert.deepEqual(roster.querySelectorAll('.integration-badge').map((badge) => [badge.getAttribute('data-status'), textOf(badge)]),
    [['integrated', 'Integrated'], ['not_integrated', 'Not integrated']]);
  const overlap = one(roster, '.overlap-badge');
  assert.equal(textOf(overlap), 'Overlap');
  assert.equal(overlap.getAttribute('title'), 'app.txt');
  assert.equal(overlap.closest('li.roster-row'), rows[2]);
  assert.match(textOf(rows[2]), /1 conflict/);
  assert.match(textOf(rows[0]), /faux\/faux-1 · high/);

  // Delivery state: passed check, pending decision banner and uncertain prior delivery
  assert.equal(textOf(one(dom.root, '.check-badge[data-status="passed"]')), 'Check passed');
  const banner = byText(dom.root, '.delivery-banner', /^Waiting for owner approval/);
  assert.match(textOf(banner), /Delivery approval · Pull request → main Open Inbox$/);
  const uncertain = one(dom.root, '.delivery-banner[data-status="uncertain"]');
  assert.match(textOf(uncertain), /Delivery outcome uncertain Attempted Pull request candidate bbbbbbbb .* Mock forge timed out after the push Check the destination before retrying\./);

  // Native dialogs: closedby="any", never role="dialog" or aria-modal
  const dialogs = dom.root.querySelectorAll('dialog');
  assert.ok(dialogs.length >= 4);
  for (const dialog of dialogs) {
    assert.equal(dialog.hasAttribute('role'), false);
    assert.equal(dialog.hasAttribute('aria-modal'), false);
  }
  const cancelDialog = asDialog(one(dom.root, 'dialog[aria-labelledby="cancel-task-title"]'));
  assert.equal(cancelDialog.getAttribute('closedby'), 'any');
  assert.equal(cancelDialog.open, false);
  await byText(one(dom.root, '.detail-actions'), 'button', 'Cancel task').fire('click');
  assert.equal(cancelDialog.open, true);
  assert.equal(cancelDialog.modal, true);
  assert.equal(textOf(one(cancelDialog, '.risk-notice-title')), 'These 2 worktrees will be removed');
  assert.deepEqual(cancelDialog.querySelectorAll('.risk-notice li').map(textOf), [
    `${task.worktreePath} — task worktree`,
    `${conflict.worktreePath} — @impl/${short(conflict.workerRef)} worktree`,
  ]);
  assert.ok(clean.worktreePath);
  assert.equal(textOf(cancelDialog).includes(clean.worktreePath), false,
    'the integrated impl worktree was already removed, so Cancel does not list it');
  assert.match(textOf(cancelDialog), new RegExp(`The branch ${task.branch} is kept\\.`));
  await byText(cancelDialog, 'button', 'Keep working').fire('click');
  assert.equal(cancelDialog.open, false);

  // If removal after integration failed, the runtime records `worktree_retained` and Cancel lists it again.
  const retained: TaskActivityRecord = {
    activityId: 1, taskRef: task.taskRef, kind: 'worktree_retained', message: 'worktree is locked',
    data: { workerRef: clean.workerRef }, createdAt: NOW,
  };
  setClientState({ taskActivity: [retained] });
  await settle();
  await byText(one(dom.root, '.detail-actions'), 'button', 'Cancel task').fire('click');
  assert.equal(cancelDialog.open, true);
  assert.equal(textOf(one(cancelDialog, '.risk-notice-title')), 'These 3 worktrees will be removed');
  assert.deepEqual(cancelDialog.querySelectorAll('.risk-notice li').map(textOf), [
    `${task.worktreePath} — task worktree`,
    `${clean.worktreePath} — @impl/${short(clean.workerRef)} worktree`,
    `${conflict.worktreePath} — @impl/${short(conflict.workerRef)} worktree`,
  ]);
  await byText(cancelDialog, 'button', 'Keep working').fire('click');
  assert.equal(cancelDialog.open, false);
  setClientState({ taskActivity: [] });
  await settle();

  const workerDialog = asDialog(one(dom.root, 'dialog.worker-detail-dialog'));
  assert.equal(workerDialog.getAttribute('closedby'), 'any');
  assert.equal(workerDialog.getAttribute('aria-labelledby'), 'worker-detail-title');
  assert.equal(workerDialog.open, true, 'selecting an impl worker opens its native modal');
  assert.equal(textOf(one(workerDialog, '#worker-detail-title')), `@impl/${short(conflict.workerRef)} on ${task.title}`);
  assert.equal(one(workerDialog, '.integration-badge').getAttribute('data-status'), 'not_integrated');
  assert.match(textOf(workerDialog), new RegExp(`branch ${conflict.branch}`));
  assert.match(textOf(workerDialog), /aaaaaaaa → cccccccc/);
  assert.match(textOf(workerDialog), new RegExp(`worktree ${conflict.worktreePath}`));
  assert.equal(textOf(one(workerDialog, 'strong')), 'app.txt', 'worker summary Markdown');
  assert.deepEqual(workerDialog.querySelectorAll('ul.conflict-files li').map(textOf), ['app.txt']);
  assert.equal(textOf(one(workerDialog, '.diff-file-path')), 'app.txt');
  assert.deepEqual(workerDialog.querySelectorAll('.diff-line-add').map(textOf), ['+conflict edit']);
  assert.deepEqual(workerDialog.querySelectorAll('.diff-line-del').map(textOf), ['-line 1']);
  const workerTranscript = one(workerDialog, `[aria-label="@impl/${short(conflict.workerRef)} transcript"]`);
  assert.equal(textOf(one(workerTranscript, 'article.msg-user .msg-author')), 'Assignment');
  assert.equal(textOf(one(workerTranscript, 'article.msg-assistant .msg-author')), `@impl/${short(conflict.workerRef)}`);
  assert.match(textOf(one(workerTranscript, 'article.msg-assistant')), /Conflict impl finished its edit\./);

  await byText(workerDialog, '.dialog-actions button', 'Close').fire('click');
  await settle();
  assert.equal(clientSignal('selectedWorkerRef').value, null);
  assert.equal(workerDialog.open, false);

  // A delivered PR replaces the approval banner and Cancel action.
  setClientState({
    tasks: [{ ...task, status: 'completed', completedAt: NOW, deliveryResult: {
      kind: 'pr', remoteName: 'origin', headBranch: task.branch ?? '', baseBranch: 'main', candidateCommit: COMMIT_B,
      prNumber: 7, prUrl: 'https://mock.forge/acme/demo/pull/7', deliveredAt: NOW,
    } }],
    decisions: [{ ...decision, status: 'resolved', resolution: { action: 'approve' } }],
  });
  await settle();
  const link = one(dom.root, 'section.delivery-result a');
  assert.deepEqual([textOf(link), link.getAttribute('href'), link.getAttribute('rel'), link.getAttribute('target')],
    ['#7', 'https://mock.forge/acme/demo/pull/7', 'noopener noreferrer', '_blank']);
  assert.equal(dom.root.querySelectorAll('.delivery-banner').length, 0);
  assert.equal(one(dom.root, '.detail-actions').querySelectorAll('button').length, 0);
});

test('InboxView shows destination-named delivery decisions, ordered risk notices and recovery actions', testTimeout, async (t) => {
  const prProject = projectFixture({
    name: 'Demo app', deliveryMode: 'pr', checkCommand: 'npm test', grants: { remotePush: true, openPr: false },
    forge: { kind: 'mock', owner: 'acme', repo: 'demo' },
  });
  const localProject = projectFixture({ slug: 'local', name: 'Local app', deliveryMode: 'local_merge' });
  const selfProject = projectFixture({ slug: 'neul', name: 'Neul', isSelfRepo: true, checkCommand: 'npm run check' });
  const prTask = taskFixture(prProject, { title: 'Ship the PR' });
  const localTask = taskFixture(localProject, { title: 'Merge without checks' });
  const selfTask = taskFixture(selfProject, { title: 'Tune the kernel gate' });
  const merge = decisionFixture('merge', prTask.taskRef, {
    deliveryMode: 'pr', targetBranch: 'main', candidateCommit: COMMIT_B, baseCommit: COMMIT_A,
    checkId: 'check-pr', checkCommand: 'npm test', artifactRef: 'artifact:00000000-0000-4000-8000-000000000001',
  }, { createdAt: '2026-12-06T10:00:00.000Z' });
  const unchecked = decisionFixture('unchecked_merge', localTask.taskRef, {
    deliveryMode: 'local_merge', targetBranch: 'main', candidateCommit: COMMIT_B, baseCommit: COMMIT_A, unchecked: true,
    label: 'Unchecked merge: no checkCommand configured',
  }, { createdAt: '2026-12-06T09:00:00.000Z' });
  const selfChange = decisionFixture('self_change', selfTask.taskRef, {
    deliveryMode: 'local_merge', targetBranch: 'main', candidateCommit: COMMIT_C, baseCommit: COMMIT_A, checkId: 'check-self',
    requiresRestart: true,
    riskNotices: [
      'Policy-change risk: Review changes to project policy, safety tests, or check tooling against the accepted project configuration.',
      'Safety test changes: test/kernel.test.ts',
      'Documentation-only note',
      'Kernel or tooling changes: src/kernel/tool-gate.ts',
    ],
  }, { createdAt: '2026-12-06T08:00:00.000Z' });
  const fresh = decisionFixture('merge', prTask.taskRef, { ...merge.details as Record<string, unknown>, baseCommit: COMMIT_C },
    { createdAt: '2026-12-06T11:00:00.000Z' });
  let decisionList: DecisionRecord[] = [merge, unchecked, selfChange];
  const server = fakeFetch(({ method, url, body }) => {
    if (method === 'GET' && url === '/api/decisions') return { body: { decisions: decisionList } };
    if (method === 'GET' && url === '/api/notifications') return { body: { notifications: [] satisfies NotificationRecord[] } };
    if (method !== 'POST') return undefined;
    if (url === `/api/decisions/${encodeURIComponent(unchecked.ref)}/resolve`) {
      const resolved = { ...unchecked, status: 'resolved' as const, resolution: body };
      decisionList = decisionList.map((record) => record.ref === unchecked.ref ? resolved : record);
      return { body: { decision: resolved, command: null } };
    }
    if (url === `/api/decisions/${encodeURIComponent(merge.ref)}/resolve`) {
      decisionList = [fresh, { ...merge, status: 'cancelled', resolution: { cancelled: true, reason: 'base_moved' } }, unchecked, selfChange];
      return { status: 409, body: { error: 'Decision is stale', code: 'stale_decision', freshDecisionRef: fresh.ref, newBaseCommit: COMMIT_C } };
    }
    if (url === `/api/decisions/${encodeURIComponent(fresh.ref)}/resolve`) {
      return { status: 403, body: { error: '[grant_denied] Project grant openPr is required to open a pull request', code: 'grant_denied' } };
    }
    return undefined;
  });
  const dom = mountDom(t, server.fetch);
  setClientState({
    activeView: 'inbox', projects: [prProject, localProject, selfProject], tasks: [prTask, localTask, selfTask],
    decisions: decisionList, focusDecisionRef: selfChange.ref, mobileShowingDetail: true,
  });
  dom.mount(inboxModule.InboxView);
  await settle();
  const detail = () => one(dom.root, 'section.detail-pane .detail-body');
  const buttons = () => detail().querySelectorAll('button').map(textOf);

  // Self-change: kernel/tooling and safety-test notices come first, then the quieter restart notice.
  assert.equal(textOf(one(dom.root, 'h2.detail-title')), 'Self-change');
  const blocks = detail().children.map((element) => element.getAttribute('class'));
  assert.deepEqual(blocks.slice(0, 6), ['risk-notice', 'risk-notice', 'risk-notice', 'risk-notice', 'risk-notice-quiet', 'delivery-banner md-body']);
  assert.deepEqual(detail().querySelectorAll('.risk-notice .risk-notice-title').map(textOf),
    ['Kernel or tooling changes', 'Safety test changes', 'Policy-change risk', 'Documentation-only note']);
  assert.deepEqual(detail().querySelectorAll('.risk-notice p').map(textOf), [
    'src/kernel/tool-gate.ts', 'test/kernel.test.ts',
    'Review changes to project policy, safety tests, or check tooling against the accepted project configuration.',
  ]);
  assert.equal(textOf(one(detail(), '.risk-notice-quiet')),
    'Server restart required to apply this change. Role and skill Markdown changes take effect on the next run.');
  assert.equal(textOf(one(detail(), '.check-badge')), 'Check passed');
  assert.deepEqual(buttons(), ['Approve merge into main', 'Complete without delivery', 'Request changes']);

  // Unchecked merge: warning, labelled note field, and a request-changes resolution with the note.
  clientSignal('focusDecisionRef').value = unchecked.ref;
  await settle();
  assert.equal(textOf(one(dom.root, 'h2.detail-title')), 'Unchecked merge');
  assert.equal(textOf(one(detail(), 'p.warning-edge')), 'Unchecked merge · No project check command is configured.');
  assert.equal(detail().querySelectorAll('.check-badge').length, 0);
  assert.deepEqual(buttons(), ['Approve merge into main', 'Complete without delivery', 'Request changes']);
  const noteLabel = byText(detail(), 'label', 'Request changes note (optional)');
  const note = one(detail(), `textarea#${noteLabel.getAttribute('for')}`);
  await note.fire('input', { currentTarget: { value: 'Please add a regression test.' } });
  await settle(10);
  await byText(detail(), 'button', 'Request changes').fire('click');
  assert.deepEqual(server.calls.find(({ method }) => method === 'POST'), {
    method: 'POST', url: `/api/decisions/${encodeURIComponent(unchecked.ref)}/resolve`,
    body: { action: 'request_changes', note: 'Please add a regression test.' },
  });
  await until(() => /Changes requested/.test(textOf(detail())), 'the resolved request-changes state');
  assert.match(textOf(detail()), /Please add a regression test\./);
  assert.equal(detail().querySelectorAll('button').length, 0);

  // PR merge: destination names the forge repo; a stale approval offers the fresh decision.
  clientSignal('focusDecisionRef').value = merge.ref;
  await settle();
  assert.equal(textOf(one(dom.root, 'h2.detail-title')), 'Delivery approval');
  assert.match(textOf(one(detail(), '.delivery-banner')), /Ship the PR Demo app Pull request PR target acme\/demo\/main$/);
  assert.match(textOf(one(detail(), '.check-summary')), /Check passed Check ID check-pr npm test Check artifact artifact:/);
  assert.deepEqual(buttons(), ['Approve PR into acme/demo/main', 'Complete without delivery', 'Request changes']);
  await byText(detail(), 'button', 'Approve PR into acme/demo/main').fire('click');
  const viewFresh = await until(() => detail().querySelectorAll('button').find((button) => textOf(button) === 'View fresh decision'),
    'the stale decision recovery action');
  assert.match(textOf(one(detail(), '[role="alert"]')), /^This delivery decision is stale\. Current base cccccccc \.\s?Review the latest candidate/);
  assert.deepEqual(buttons(), ['View fresh decision'], 'stale delivery hides approval');
  await viewFresh.fire('click');
  await settle();
  assert.equal(clientSignal('focusDecisionRef').value, fresh.ref);

  // The fresh decision is approvable; a denied grant points at project settings and keeps the decision open.
  assert.deepEqual(buttons(), ['Approve PR into acme/demo/main', 'Complete without delivery', 'Request changes']);
  await byText(detail(), 'button', 'Approve PR into acme/demo/main').fire('click');
  const openSettings = await until(() => detail().querySelectorAll('button').find((button) => textOf(button) === 'Open project settings'),
    'the grant-denied recovery action');
  assert.equal(textOf(one(detail(), '.error-banner [role="alert"]')),
    'Delivery grant denied. Project grant openPr is required to open a pull request');
  assert.ok(buttons().includes('Approve PR into acme/demo/main'), 'a denied grant can be retried after fixing settings');
  await openSettings.fire('click');
  assert.equal(clientSignal('activeView').value, 'settings');
  assert.deepEqual(server.calls.filter(({ method }) => method === 'POST').map(({ url }) => url), [
    `/api/decisions/${encodeURIComponent(unchecked.ref)}/resolve`,
    `/api/decisions/${encodeURIComponent(merge.ref)}/resolve`,
    `/api/decisions/${encodeURIComponent(fresh.ref)}/resolve`,
  ]);
});

test('SettingsView renders role, orchestration, skills and project delivery controls with explicit saves', testTimeout, async (t) => {
  const ws = workspace(t);
  const skillsDir = path.join(ws.root, 'owner-skills');
  fs.mkdirSync(path.join(skillsDir, 'stage3c-owner'), { recursive: true });
  fs.writeFileSync(path.join(skillsDir, 'stage3c-owner', 'SKILL.md'),
    '---\nname: stage3c-owner\ndescription: Owner fixture skill for Stage 3C\n---\n# Stage 3C owner skill\n');
  const host = await ws.openHost({ skillsDir });
  const settings: SettingsView = await host.models.getSettingsView();
  const roleDefaults: RoleDefaultsView = await host.getRoleDefaults();
  const skills = host.listSkills();
  assert.deepEqual([...roleDefaults.workerRoles], [...ALL_ROLES]);
  assert.deepEqual([...roleDefaults.reasoningEfforts], [...EFFORTS]);
  assert.ok(skills.some(({ name, source }) => name === 'stage3c-owner' && source === 'xdg'));
  assert.ok(skills.some(({ source }) => source === 'repo'));

  const deliveryProject = projectFixture({
    name: 'Forge app', slug: 'forge-app', deliveryMode: 'pr', checkCommand: 'npm test', autoDelivery: false,
    grants: { remotePush: true, openPr: true, remoteName: 'origin' },
    forge: { kind: 'mock', owner: 'acme', repo: 'demo', tokenSecretName: 'forge-tok', remoteName: 'origin' },
  });
  const selfProject = projectFixture({ name: 'Neul itself', slug: 'neul', isSelfRepo: true, autoDelivery: true, checkCommand: 'npm run check' });
  const secret: SecretMeta = { name: 'forge-tok', description: 'Forge token', scope: 'global', createdAt: NOW, updatedAt: NOW };
  let savedRoles: Record<WorkerRole, RoleSettingsRecord> = roleDefaults.roles;
  const server = fakeFetch(({ method, url, body }) => {
    if (method === 'PUT' && url === '/api/settings/roles/impl') {
      savedRoles = { ...savedRoles, impl: { ...savedRoles.impl, ...body as Partial<RoleSettingsRecord> } };
      return { body: { ok: true, role: 'impl', settings: savedRoles.impl, roles: savedRoles } };
    }
    if (method === 'GET' && url === '/api/settings') return { body: { ...settings, roles: savedRoles } };
    if (method === 'GET' && url === '/api/settings/roles') return { body: { ...roleDefaults, roles: savedRoles } };
    return undefined;
  });
  const dom = mountDom(t, server.fetch);
  setClientState({
    activeView: 'settings', authStatus: { enrolled: true, authenticated: true }, settings, roleDefaults, skills,
    projects: [deliveryProject, selfProject], secrets: [secret],
  });
  dom.mount(settingsModule.SettingsView);
  await settle();
  // Opening Settings reads the spend snapshot once; what follows checks that edits alone send nothing.
  server.calls.length = 0;

  // Seven role rows, each with model + effort selects and its own explicit Save button.
  const roleRows = dom.root.querySelectorAll('ul.role-defaults-list > li.role-row');
  assert.deepEqual(roleRows.map((row) => textOf(row.querySelector('strong'))), [...ALL_ROLES]);
  for (const [index, role] of ALL_ROLES.entries()) {
    const row = roleRows[index];
    const group = one(row, '.role-controls[role="group"]');
    assert.equal(group.getAttribute('aria-labelledby'), row.querySelector('strong')?.getAttribute('id'));
    const model = one(row, 'select[name="model"]');
    const effort = one(row, 'select[name="reasoningEffort"]');
    assert.equal(textOf(model.querySelector('option')), 'Inherit default');
    assert.deepEqual(effort.querySelectorAll('option').map((option) => option.getAttribute('value')), [...EFFORTS]);
    assert.equal(effort.getAttribute('value'), roleDefaults.roles[role].reasoningEffort);
    const save = one(row, 'button', `${role} Save button`);
    assert.deepEqual([textOf(save), save.getAttribute('type'), save.getAttribute('aria-label')], ['Save', 'button', `Save ${role} defaults`]);
  }
  const saveAll = byText(dom.root, 'button', 'Save all roles');
  assert.equal(saveAll.getAttribute('type'), 'submit');

  // Changing selects only edits a draft; the API is called by the explicit Save button.
  const implRow = roleRows[ALL_ROLES.indexOf('impl')];
  await one(implRow, 'select[name="reasoningEffort"]').fire('change', { currentTarget: { value: 'xhigh' } });
  await one(implRow, 'select[name="model"]').fire('change', { currentTarget: { value: '' } });
  await settle(20);
  assert.deepEqual(server.calls, [], 'onChange never auto-submits');
  assert.equal(one(implRow, 'select[name="reasoningEffort"]').getAttribute('value'), 'xhigh');
  await one(implRow, 'button').fire('click');
  assert.deepEqual(server.calls[0], {
    method: 'PUT', url: '/api/settings/roles/impl', body: { model: null, reasoningEffort: 'xhigh' },
  });
  await until(() => server.calls.some(({ url }) => url === '/api/settings/roles'), 'role defaults to refresh');
  assert.equal(clientSignal<SettingsView | null>('settings').value?.roles.impl.reasoningEffort, 'xhigh');

  // Orchestration limits
  const concurrency = one(dom.root, 'input[name="maxConcurrentImplPerTask"]');
  assert.deepEqual([concurrency.getAttribute('type'), concurrency.getAttribute('min'), concurrency.getAttribute('max'), concurrency.getAttribute('value')],
    ['number', '1', '16', String(settings.maxConcurrentImplPerTask)]);
  for (const name of ['consecutiveToolFailures', 'repeatedFileEditsWithoutCheck', 'maxTurnsPerAssignment'] as const) {
    assert.equal(one(dom.root, `input[name="${name}"]`).getAttribute('value'), String(settings.criticThresholds[name]));
  }
  const legends = dom.root.querySelectorAll('legend').map(textOf);
  for (const legend of ['Worker role defaults', 'Implementation concurrency', 'Critic thresholds', 'Delivery and checks', 'Remote grants', 'Forge']) {
    assert.ok(legends.includes(legend), `missing legend ${legend}`);
  }
  byText(dom.root, 'button', 'Save orchestration settings');

  // Skills
  const skillRows = one(dom.root, 'ul.skills-list').querySelectorAll('li.skill-row');
  assert.deepEqual(skillRows.map((row) => textOf(row.querySelector('strong'))), skills.map(({ name }) => name));
  const ownerSkill = skillRows.find((row) => textOf(row.querySelector('strong')) === 'stage3c-owner');
  assert.ok(ownerSkill);
  assert.equal(textOf(one(ownerSkill, '.badge')), 'xdg');
  assert.match(textOf(ownerSkill), /Owner fixture skill for Stage 3C/);

  // Accessible structure: every fieldset has a legend first; every id is unique; every label targets one control.
  for (const fieldset of dom.root.querySelectorAll('fieldset')) {
    const first = fieldset.children[0];
    assert.equal(first?.localName, 'legend', 'fieldset starts with a legend');
    assert.ok(textOf(first));
  }
  const ids = dom.root.querySelectorAll('[id]').map((element) => element.getAttribute('id') ?? '');
  assert.equal(new Set(ids).size, ids.length, `duplicate ids: ${ids.filter((id, index) => ids.indexOf(id) !== index).join(', ')}`);
  const labelled = dom.root.querySelectorAll('label[for]');
  assert.ok(labelled.length > 40);
  for (const label of labelled) {
    const targets = dom.root.querySelectorAll(`[id="${label.getAttribute('for')}"]`);
    assert.equal(targets.length, 1, `label ${textOf(label)} has one target`);
    assert.ok(['input', 'select', 'textarea'].includes(targets[0].localName), `label ${textOf(label)} targets a form control`);
  }

  // Project delivery controls
  const projectForm = (name: string) => {
    const card = dom.root.querySelectorAll('article.card').find((article) => textOf(article.querySelector('h3')) === name);
    assert.ok(card, `project card ${name}`);
    return one(card, 'form.project-settings-form');
  };
  const forge = projectForm('Forge app');
  assert.equal(one(forge, 'input[name="checkCommand"]').getAttribute('value'), 'npm test');
  assert.equal(one(forge, 'select[name="deliveryMode"]').getAttribute('value'), 'pr');
  assert.deepEqual(one(forge, 'select[name="deliveryMode"]').querySelectorAll('option').map(textOf), ['Local merge', 'Remote push', 'Pull request']);
  for (const grant of ['remotePush', 'openPr']) assert.ok(one(forge, `input[name="${grant}"]`).hasAttribute('checked'), grant);
  assert.equal(one(forge, 'input[name="remoteName"]').getAttribute('value'), 'origin');
  assert.equal(one(forge, 'select[name="forgeKind"]').getAttribute('value'), 'mock');
  for (const [name, value] of [['owner', 'acme'], ['repo', 'demo'], ['tokenSecretName', 'forge-tok']]) {
    const input = one(forge, `input[name="${name}"]`);
    assert.equal(input.getAttribute('value'), value);
    assert.equal(input.closest('.field')?.hasAttribute('hidden'), false);
  }
  assert.equal(one(forge, 'input[name="tokenSecretName"]').getAttribute('list'), one(dom.root, 'datalist').getAttribute('id'));
  const forgeAuto = one(forge, 'input[name="autoDelivery"]');
  assert.equal(forgeAuto.hasAttribute('disabled'), false);

  const self = projectForm('Neul itself');
  assert.ok(one(self, 'input[name="isSelfRepo"]').hasAttribute('checked'));
  const selfAuto = one(self, 'input[name="autoDelivery"]');
  assert.ok(selfAuto.hasAttribute('disabled'), 'self repo disables auto-delivery');
  assert.equal(selfAuto.hasAttribute('checked'), false);
  assert.equal(textOf(one(self, `#${selfAuto.getAttribute('aria-describedby')}`)),
    'Neul’s own repository always requires a passing check and owner approval.');

  const register = one(dom.root, 'form.card.project-settings-form');
  assert.equal(one(register, 'input[name="autoDelivery"]').hasAttribute('disabled'), false);
  await one(register, 'input[name="isSelfRepo"]').fire('change', { currentTarget: { checked: true } });
  await settle(20);
  assert.ok(one(register, 'input[name="autoDelivery"]').hasAttribute('disabled'), 'marking a new project as self repo disables auto-delivery');
  assert.equal(server.calls.filter(({ method }) => method !== 'GET').length, 1, 'only the explicit role Save wrote to the API');
});

/* ================================================================== */
/* 5. Full Stage 3 workflow over HTTP                                   */
/* ================================================================== */

test('E2E: role defaults, forge secret, parallel impl, accepted check, PR approval and token redaction over HTTP', testTimeout, async (t) => {
  const ws = workspace(t);
  const token = 'ghs_STAGE3C_E2E_TOKEN_5f2c91d7';
  const source = initRepo(ws.root, 'source', { 'app.txt': 'stage 3c app\n' });
  const remote = path.join(ws.root, 'remote.git');
  git(ws.root, 'clone', '--quiet', '--bare', source.repo, remote);
  const forge = new MockForge({ performRealGitPush: true });
  const entered = { alpha: Promise.withResolvers<void>(), beta: Promise.withResolvers<void>() };
  const calls: ScriptedModelCallContext[] = [];
  const handler: ScriptedModelHandler = async (ctx) => {
    calls.push(ctx);
    const { role, label, round, results } = modelTurn(ctx);
    if (role === 'impl') {
      assert.ok(label === 'alpha' || label === 'beta');
      if (round === 0) {
        entered[label].resolve();
        return { toolCalls: [tool('write', { path: `${label}.txt`, content: `${label}\n` })] };
      }
      await bounded(entered[label === 'alpha' ? 'beta' : 'alpha'].promise, 'both impl workers to run in parallel');
      return { text: `${label} implemented` };
    }
    if (round === 0) return { toolCalls: [delegateImpl('alpha', 'beta')] };
    assert.deepEqual(delegateOutput(results[0]).map(({ status, integrationStatus }) => [status, integrationStatus]),
      [['answered', 'integrated'], ['answered', 'integrated']]);
    return { text: 'Alpha and beta are integrated.' };
  };
  const { address } = await ws.open({ scriptedHandler: handler, forge });
  const cookie = await enroll(address);
  const replies: string[] = [];
  async function owner<T>(route: string, options: HttpOptions = {}) {
    const { text, headers } = await http(address, route, { status: 200, cookie, ...options });
    assert.match(headers.get('content-type') ?? '', /^application\/json\b/i, route);
    replies.push(text);
    return JSON.parse(text) as T;
  }

  // Role defaults
  const before = await owner<RoleDefaultsView>('/api/settings/roles');
  const researcherModel = before.availableModels.public[0] as { provider: string; modelId: string } | undefined;
  assert.ok(researcherModel, 'an eligible public model');
  const patch = {
    impl: { reasoningEffort: 'low' },
    researcher: { model: { provider: researcherModel.provider, modelId: researcherModel.modelId }, reasoningEffort: 'high' },
    critic: { model: null, reasoningEffort: 'max' },
  } as const;
  const updated = await owner<{ ok: boolean; roles: Record<WorkerRole, RoleSettingsRecord> }>('/api/settings/roles', { method: 'PUT', body: patch });
  assert.equal(updated.ok, true);
  const persisted = await owner<RoleDefaultsView>('/api/settings/roles');
  for (const roles of [updated.roles, persisted.roles]) {
    assert.equal(roles.impl.reasoningEffort, 'low');
    assert.deepEqual(roles.researcher, { model: patch.researcher.model, reasoningEffort: 'high' });
    assert.deepEqual(roles.critic, { model: null, reasoningEffort: 'max' });
    assert.deepEqual(roles.lead, before.roles.lead);
  }

  // Forge token secret (redaction canary)
  const { secret } = await owner<{ secret: SecretMeta }>('/api/settings/secrets/forge-tok', {
    method: 'PUT', body: { value: token, description: 'Mock forge token' },
  });
  assert.equal(secret.name, 'forge-tok');

  // Project registration and delivery configuration
  const registered = await owner<{ project: ProjectRecord }>('/api/projects', {
    method: 'POST', status: 201, body: { name: 'Stage 3C delivery', sourceType: 'git_url', sourceUri: pathToFileURL(remote).href },
  });
  const checkCommand = 'grep -qx alpha alpha.txt && grep -qx beta beta.txt';
  const { project } = await owner<{ project: ProjectRecord }>(`/api/projects/${encodeURIComponent(registered.project.projectRef)}`, {
    method: 'PATCH',
    body: {
      checkCommand, deliveryMode: 'pr',
      forge: { kind: 'mock', owner: 'acme', repo: 'demo', tokenSecretName: 'forge-tok' },
      grants: { remotePush: true, openPr: true },
    },
  });
  assert.equal(project.checkCommand, checkCommand);
  assert.equal(project.deliveryMode, 'pr');
  assert.deepEqual([project.forge?.kind, project.forge?.owner, project.forge?.repo, project.forge?.tokenSecretName],
    ['mock', 'acme', 'demo', 'forge-tok']);
  assert.equal(project.grants.remotePush, true);
  assert.equal(project.grants.openPr, true);

  // Task: parallel impl workers integrate automatically, then the accepted check runs.
  const created = await owner<{ kind: string; task: TaskRecord }>('/api/tasks', {
    method: 'POST', status: 201,
    body: { projectRef: project.projectRef, title: 'Add alpha and beta', prompt: 'Implement alpha and beta in parallel', wait: true },
  });
  assert.equal(created.kind, 'created');
  const taskRef = created.task.taskRef;
  const taskPath = `/api/tasks/${encodeURIComponent(taskRef)}`;
  const waiting = await owner<TaskDetail>(taskPath);
  assert.equal(waiting.task.status, 'waiting_owner', waiting.task.error ?? undefined);
  assert.equal(waiting.leadWorker?.role, 'lead');
  const impls = waiting.workers.filter(({ role }) => role === 'impl');
  assert.deepEqual(impls.map(({ label, integrationStatus }) => [label, integrationStatus]).sort(),
    [['alpha', 'integrated'], ['beta', 'integrated']]);
  assert.ok(impls.every(({ requestedEffort }) => requestedEffort === 'low'), 'impl workers use the saved role default');
  assert.ok(waiting.peakConcurrentImpl >= 2);
  assert.equal(waiting.checks.length, 1);
  const [check] = waiting.checks;
  assert.equal(check.status, 'passed');
  assert.equal(check.command, checkCommand);
  assert.equal(check.candidateCommit, waiting.task.headCommit);
  assert.ok(waiting.task.headCommit && waiting.task.branch);
  const candidate = waiting.task.headCommit;
  const branch = waiting.task.branch;
  assert.equal(git(project.repoPath, 'show', `${candidate}:alpha.txt`), 'alpha');
  assert.equal(git(project.repoPath, 'show', `${candidate}:beta.txt`), 'beta');

  const { decisions } = await owner<{ decisions: DecisionRecord[] }>('/api/decisions?status=open');
  assert.equal(decisions.length, 1);
  const [decision] = decisions;
  assert.equal(decision.kind, 'merge');
  assert.equal(decision.subjectRef, taskRef);
  assert.equal((decision.details as { checkId?: string }).checkId, check.checkId);
  assert.equal(forge.pushes.length, 0, 'nothing leaves the host before approval');

  const approved = await owner<{ decision: DecisionRecord; task: TaskRecord }>(
    `/api/decisions/${encodeURIComponent(decision.ref)}/resolve`, { method: 'POST', body: { action: 'approve' } },
  );
  assert.equal(approved.decision.status, 'resolved');
  assert.equal(approved.task.status, 'completed', approved.task.error ?? undefined);
  const delivery = approved.task.deliveryResult;
  assert.equal(delivery?.kind, 'pr');
  assert.equal(delivery.prNumber, 1);
  assert.equal(delivery.prUrl, 'https://mock.forge/acme/demo/pull/1');
  assert.equal(delivery.candidateCommit, candidate);
  assert.equal(delivery.headBranch, branch);
  assert.equal(delivery.baseBranch, 'main');
  assert.equal(branchHead(remote, branch), candidate, 'the candidate branch was pushed');
  assert.equal(branchHead(remote, 'main'), source.head, 'the PR base is untouched');
  assert.deepEqual(forge.pushes.map(({ remoteBranch, expectedCommit, hadToken }) => [remoteBranch, expectedCommit, hadToken]),
    [[branch, candidate, true]]);
  assert.deepEqual(forge.pullRequests.map(({ hadToken }) => hadToken), [true]);

  const completed = await owner<TaskDetail>(taskPath);
  assert.equal(completed.task.status, 'completed');
  assert.deepEqual(completed.deliveryResult, delivery);

  // The token never leaves the secret store through any owner surface, prompt or transcript.
  const surfaces = [
    '/api/projects', `/api/projects/${encodeURIComponent(project.projectRef)}`, taskPath, `${taskPath}/messages`,
    `${taskPath}/checks`, ...impls.map(({ workerRef }) => `${taskPath}/workers/${encodeURIComponent(workerRef)}`),
    '/api/decisions', '/api/notifications', '/events', '/api/jobs', '/api/settings', '/api/settings/secrets',
  ];
  for (const route of surfaces) {
    const { text } = await http(address, route, { status: 200, cookie });
    assert.ok(!text.includes(token), `${route} leaked the forge token`);
    replies.push(text);
  }
  assert.ok((await owner<{ secrets: SecretMeta[] }>('/api/settings/secrets')).secrets.some(({ name }) => name === 'forge-tok'));
  assert.ok(replies.every((reply) => !reply.includes(token)), 'no HTTP reply contains the token');
  assert.ok(!JSON.stringify(calls).includes(token), 'no model prompt contains the token');
  assert.ok(!JSON.stringify([forge.pushes, forge.pullRequests]).includes(token), 'forge records are redacted');
});

/* ================================================================== */
/* 6. Review regressions in the PWA views                              */
/* ================================================================== */

/** Replaces a global for one test and restores the original descriptor afterwards. */
function stubGlobal(t: TestContext, name: string, value: unknown) {
  const saved = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true, enumerable: false });
  t.after(() => {
    if (saved) Object.defineProperty(globalThis, name, saved);
    else Reflect.deleteProperty(globalThis, name);
  });
}

/** A FormData stand-in that reads the fake DOM the way a browser serializes a form's enabled, named controls. */
class FakeFormData {
  readonly #entries: [string, string][] = [];

  constructor(form?: unknown) {
    if (!(form instanceof FakeElement)) return;
    for (const control of form.descendants()) {
      const name = control.getAttribute('name');
      if (!name || !['input', 'select', 'textarea'].includes(control.localName)) continue;
      if (control.hasAttribute('disabled')) continue;
      let disabledByFieldset = false;
      for (let parent = control.parentNode; parent && parent !== form; parent = parent.parentNode) {
        if (parent.localName === 'fieldset' && parent.hasAttribute('disabled')) disabledByFieldset = true;
      }
      if (disabledByFieldset) continue;
      const type = control.getAttribute('type');
      if (type === 'checkbox' || type === 'radio') {
        if (control.hasAttribute('checked')) this.#entries.push([name, control.getAttribute('value') ?? 'on']);
      } else {
        this.#entries.push([name, control.getAttribute('value') ?? '']);
      }
    }
  }

  get(name: string): string | null {
    return this.#entries.find(([key]) => key === name)?.[1] ?? null;
  }

  getAll(name: string): string[] {
    return this.#entries.filter(([key]) => key === name).map(([, value]) => value);
  }

  has(name: string): boolean {
    return this.#entries.some(([key]) => key === name);
  }
}

test('InboxView keeps a reauth_required self-change open with an inline passkey prompt and shows the pinned destination', testTimeout, async (t) => {
  const selfProject = projectFixture({ slug: 'neul', name: 'Neul', isSelfRepo: true, checkCommand: 'npm run check' });
  const prProject = projectFixture({
    slug: 'demo', name: 'Demo app', deliveryMode: 'pr', checkCommand: 'npm test', grants: { remotePush: true, openPr: true },
    forge: { kind: 'github', owner: 'acme', repo: 'demo', remoteName: 'origin' },
  });
  const selfTask = taskFixture(selfProject, { title: 'Tune the kernel gate' });
  const prTask = taskFixture(prProject, { title: 'Ship the pinned PR' });
  const selfChange = decisionFixture('self_change', selfTask.taskRef, {
    deliveryMode: 'local_merge', targetBranch: 'main', candidateCommit: COMMIT_C, baseCommit: COMMIT_A, checkId: 'check-self',
    requiresRestart: false, riskNotices: [],
  }, { createdAt: '2026-12-06T08:00:00.000Z' });
  const pinned = decisionFixture('merge', prTask.taskRef, {
    deliveryMode: 'pr', targetBranch: 'release', baseBranch: 'release', headBranch: 'neul/task/pinned',
    candidateCommit: COMMIT_B, baseCommit: COMMIT_A, checkId: 'check-pr', checkCommand: 'npm test',
    remoteName: 'upstream', remoteUrl: 'https://forge.internal/pinned-org/pinned-repo.git', forgeKind: 'mock',
    forgeOwner: 'pinned-org', forgeRepo: 'pinned-repo', forgeApiBaseUrl: 'https://forge.internal/api',
  }, { createdAt: '2026-12-06T07:00:00.000Z' });

  const session = {
    id: 'session-1', credentialId: 'credential-1', createdAt: EARLIER, lastSeenAt: NOW, expiresAt: NOW, absoluteExpiresAt: NOW,
    reauthenticatedAt: NOW,
  };
  let reauthenticated = false;
  let decisionList: DecisionRecord[] = [selfChange, pinned];
  const selfResolveUrl = `/api/decisions/${encodeURIComponent(selfChange.ref)}/resolve`;
  const server = fakeFetch(({ method, url }) => {
    if (method === 'GET' && url === '/api/decisions') return { body: { decisions: decisionList } };
    if (method === 'GET' && url === '/api/notifications') return { body: { notifications: [] satisfies NotificationRecord[] } };
    if (method === 'POST' && url === '/api/auth/reauth/options') {
      return { body: { challengeId: 'reauth-challenge-1', options: { challenge: 'Y2hhbGxlbmdl', rpId: 'neul-stage3c.example.ts.net' } } };
    }
    if (method === 'POST' && url === '/api/auth/reauth/verify') {
      reauthenticated = true;
      return { body: { ok: true, reauthenticatedAt: NOW, session: { ...session, reauthenticatedAt: NOW } } };
    }
    if (method === 'POST' && url === selfResolveUrl) {
      if (!reauthenticated) {
        return { status: 403, body: { error: 'Recent passkey re-authentication required', code: 'reauth_required' } };
      }
      const resolved = { ...selfChange, status: 'resolved' as const, resolution: { action: 'approve' } };
      decisionList = decisionList.map((record) => record.ref === selfChange.ref ? resolved : record);
      return { body: { decision: resolved, command: null } };
    }
    return undefined;
  });

  // A browser passkey API whose assertion the fake server accepts.
  const assertionRequests: unknown[] = [];
  class FakePublicKeyCredential {
    readonly id = 'credential-1';
    readonly type = 'public-key';
    static parseRequestOptionsFromJSON(options: unknown) {
      return options;
    }
    toJSON() {
      return { id: this.id, rawId: this.id, type: this.type, clientExtensionResults: {},
        response: { clientDataJSON: 'e30', authenticatorData: 'AA', signature: 'AA' } };
    }
  }
  stubGlobal(t, 'PublicKeyCredential', FakePublicKeyCredential);
  stubGlobal(t, 'navigator', {
    credentials: {
      async get(request: { publicKey: unknown }) {
        assertionRequests.push(request.publicKey);
        return new FakePublicKeyCredential();
      },
    },
  });

  const dom = mountDom(t, server.fetch);
  // The signed-in session the reauth refreshes (same session id, so owner state is kept).
  setClientState({
    authStatus: { enrolled: true, authenticated: true, session: { ...session, reauthenticatedAt: EARLIER } },
    activeView: 'inbox', projects: [selfProject, prProject], tasks: [selfTask, prTask], decisions: decisionList,
    focusDecisionRef: selfChange.ref, mobileShowingDetail: true,
  });
  dom.mount(inboxModule.InboxView);
  await settle();
  const detail = () => one(dom.root, 'section.detail-pane .detail-body');
  const buttons = () => detail().querySelectorAll('button').map(textOf);

  assert.equal(textOf(one(dom.root, 'h2.detail-title')), 'Self-change');
  assert.deepEqual(buttons(), ['Approve merge into main', 'Complete without delivery', 'Request changes']);
  await byText(detail(), 'button', 'Approve merge into main').fire('click');
  const verify = await until(() => detail().querySelectorAll('button').find((button) => textOf(button) === 'Verify with passkey'),
    'the inline passkey verification prompt');

  // The owner stays on the same open decision; nothing navigates, refreshes or resolves it.
  const prompt = one(detail(), '.warning-edge[role="alert"]');
  assert.equal(textOf(prompt), 'Passkey verification required. Recent passkey re-authentication required Verify with passkey');
  assert.equal(clientSignal('focusDecisionRef').value, selfChange.ref);
  assert.equal(clientSignal('mobileShowingDetail').value, true);
  assert.equal(clientSignal('activeView').value, 'inbox');
  assert.equal(textOf(one(dom.root, 'h2.detail-title')), 'Self-change');
  assert.equal(clientSignal<DecisionRecord[]>('decisions').value.find(({ ref }) => ref === selfChange.ref)?.status, 'open');
  assert.equal(server.calls.filter(({ method }) => method === 'GET').length, 0, 'a reauth prompt does not refresh the inbox');
  assert.deepEqual(buttons(), ['Verify with passkey', 'Approve merge into main', 'Complete without delivery', 'Request changes'],
    'approval stays available next to the passkey prompt');
  assert.equal(dom.root.querySelectorAll('.error-banner').length, 0);

  await verify.fire('click');
  const verified = await until(() => detail().querySelector('p[role="status"]'), 'the passkey verified status');
  assert.equal(textOf(verified), 'Passkey verified. Review the destination and click Approve to continue.');
  assert.equal(assertionRequests.length, 1, 'one passkey assertion was requested');
  assert.deepEqual(server.calls.filter(({ method }) => method === 'POST').map(({ url }) => url),
    [selfResolveUrl, '/api/auth/reauth/options', '/api/auth/reauth/verify']);
  assert.equal((server.calls.at(-1)?.body as { challengeId?: string }).challengeId, 'reauth-challenge-1');
  assert.equal(clientSignal('focusDecisionRef').value, selfChange.ref);
  assert.equal(detail().querySelectorAll('.warning-edge[role="alert"]').length, 0, 'the prompt is replaced by the verified note');

  await byText(detail(), 'button', 'Approve merge into main').fire('click');
  await until(() => /Delivery approved/.test(textOf(detail())), 'the approved self-change');
  const resolves = server.calls.filter(({ url }) => url === selfResolveUrl);
  assert.deepEqual(resolves.map(({ body }) => body), [{ action: 'approve' }, { action: 'approve' }]);
  assert.equal(detail().querySelectorAll('button').length, 0);

  // A pinned delivery destination wins over the project's current forge settings.
  clientSignal('focusDecisionRef').value = pinned.ref;
  await settle();
  assert.equal(textOf(one(dom.root, 'h2.detail-title')), 'Delivery approval');
  assert.equal(textOf(one(detail(), '[aria-label="Pinned delivery destination"]')),
    'Remote upstream Forge mock Repository pinned-org/pinned-repo Forge API https://forge.internal/api '
    + 'Head branch neul/task/pinned Base branch release');
  assert.match(textOf(one(detail(), '.delivery-banner')), /PR target pinned-org\/pinned-repo\/release$/);
  assert.deepEqual(buttons(), ['Approve PR into pinned-org/pinned-repo/release', 'Complete without delivery', 'Request changes']);
  assert.equal(/acme\/demo|\borigin\b/.test(textOf(detail())), false, 'the current project forge is not shown as the destination');
});

test('BoardView attributes overlap per worker, rejects unsafe PR URLs, quotes fetch paths and resets forced cleanup', testTimeout, async (t) => {
  const project = projectFixture({
    slug: 'demo-app', name: 'Demo app', checkCommand: 'npm test', repoPath: "/srv/neul/projects/demo app/it's.git",
  });
  const leadRef = `worker:${randomUUID()}` as const;
  const task = taskFixture(project, { status: 'running', workerSessionRef: leadRef, peakConcurrentImpl: 3 });
  const lead = workerFixture(task, { role: 'lead', workerRef: leadRef, status: 'running' });
  const impl = (label: string) => workerFixture(task, {
    role: 'impl', label, status: 'running', parentWorkerRef: leadRef, integrationStatus: 'waiting',
    worktreePath: `/srv/neul/worktrees/demo-app/impl-${label}`,
  });
  const [alpha, beta, gamma] = [impl('alpha'), impl('beta'), impl('gamma')];
  const check: TaskCheckRecord = {
    checkId: randomUUID(), taskRef: task.taskRef, projectRef: project.projectRef, jobRef: null, command: 'npm test',
    candidateCommit: COMMIT_B, baseCommit: COMMIT_A, status: 'passed', exitCode: 0, durationMs: 1200,
    artifactRef: null, summary: 'All tests passed', invalidatedReason: null, createdAt: NOW, completedAt: NOW,
  };
  const cancelUrl = `/api/tasks/${encodeURIComponent(task.taskRef)}/cancel`;
  const server = fakeFetch(({ method, url }) => {
    if (method === 'POST' && url === cancelUrl) return { body: { task } };
    return undefined;
  });
  const dom = mountDom(t, server.fetch);
  setClientState({
    projects: [project], tasks: [task], selectedTaskRef: task.taskRef, taskLeadWorker: lead, taskWorkers: [alpha, beta, gamma],
    taskChecks: [check], taskOverlapFiles: ['app.txt', 'lib.txt'],
    taskOverlapByWorker: { [alpha.workerRef]: ['app.txt'], [beta.workerRef]: ['app.txt', 'lib.txt'] },
  });
  dom.mount(boardModule.BoardView);
  await settle();

  // Overlap: only the workers that actually touch the overlapping files are flagged, each with its own files.
  const roster = one(dom.root, 'section.roster');
  const rowFor = (worker: WorkerSessionRecord) => {
    const button = roster.querySelectorAll('button.roster-worker-btn').find((element) => element.getAttribute('title') === worker.workerRef);
    assert.ok(button, `roster button for ${worker.label}`);
    return button.closest('li.roster-row')!;
  };
  const badges = () => roster.querySelectorAll('.overlap-badge');
  assert.equal(badges().length, 2);
  assert.equal(one(rowFor(alpha), '.overlap-badge').getAttribute('title'), 'app.txt');
  assert.equal(one(rowFor(beta), '.overlap-badge').getAttribute('title'), 'app.txt\nlib.txt');
  assert.equal(rowFor(gamma).querySelectorAll('.overlap-badge').length, 0, 'an unrelated running worker is not blamed');
  assert.equal(roster.querySelectorAll('li.roster-row')[0].querySelectorAll('.overlap-badge').length, 0, 'the lead is never flagged');
  // Without per-worker data the global overlap is the only signal, shown on every running impl.
  setClientState({ taskOverlapByWorker: {} });
  await settle();
  assert.deepEqual(badges().map((badge) => badge.getAttribute('title')), ['app.txt\nlib.txt', 'app.txt\nlib.txt', 'app.txt\nlib.txt']);
  setClientState({ taskOverlapByWorker: { [alpha.workerRef]: ['app.txt'] } });
  await settle();
  assert.equal(badges().length, 1);
  assert.equal(badges()[0].closest('li.roster-row'), rowFor(alpha));

  // A passing check is invalidated as soon as the project's checkCommand changes.
  assert.equal(textOf(one(dom.root, '.check-badge')), 'Check passed');
  assert.equal(one(dom.root, '.check-badge').getAttribute('data-status'), 'passed');
  setClientState({ projects: [{ ...project, checkCommand: 'npm run test:ci' }] });
  await settle();
  const staleBadge = one(dom.root, '.check-badge');
  assert.equal(staleBadge.getAttribute('data-status'), 'invalidated');
  assert.equal(textOf(staleBadge), 'Check invalidated');
  assert.match(textOf(one(dom.root, '.check-summary[aria-label="Latest check"]')), /Invalidated: check command changed$/);
  setClientState({ projects: [project] });
  await settle();
  assert.equal(one(dom.root, '.check-badge').getAttribute('data-status'), 'passed');

  // Cancel: the forced-cleanup checkbox never carries over into a newly opened dialog.
  const cancelDialog = asDialog(one(dom.root, 'dialog[aria-labelledby="cancel-task-title"]'));
  const force = () => one(cancelDialog, 'input[type="checkbox"]');
  const openCancel = () => byText(one(dom.root, '.detail-actions'), 'button', 'Cancel task').fire('click');
  const checkForce = async () => {
    await force().fire('change', { currentTarget: { checked: true } });
    await settle(20);
    assert.equal(force().hasAttribute('checked'), true);
  };
  await openCancel();
  assert.equal(cancelDialog.open, true);
  assert.equal(force().hasAttribute('checked'), false);
  await checkForce();
  await byText(cancelDialog, 'button', 'Keep working').fire('click');
  await settle(20);
  await openCancel();
  await settle(20);
  assert.equal(force().hasAttribute('checked'), false, 'reopening after Keep working starts unforced');
  await checkForce();
  // Dismissed without a close event (e.g. a light dismiss the page never saw): opening again still resets.
  cancelDialog.removeAttribute('open');
  await openCancel();
  await settle(20);
  assert.equal(cancelDialog.open, true);
  assert.equal(force().hasAttribute('checked'), false, 'opening the dialog resets forced cleanup');
  await checkForce();
  await byText(cancelDialog, '.dialog-actions button', 'Cancel task').fire('click');
  await settle();
  await openCancel();
  await settle(20);
  assert.equal(force().hasAttribute('checked'), false);
  await byText(cancelDialog, '.dialog-actions button', 'Cancel task').fire('click');
  await settle();
  const cancels = server.calls.filter(({ url }) => url === cancelUrl).map(({ body }) => body);
  assert.deepEqual(cancels, [{ forceWorktreeCleanup: true }, {}], 'only the explicitly forced cancel asks for forced cleanup');

  // Delivery result: the fetch command shell-quotes a repo path with spaces and quotes.
  setClientState({
    tasks: [{ ...task, status: 'completed', completedAt: NOW, deliveryResult: {
      kind: 'local_merge', targetBranch: 'main', baseCommit: COMMIT_A, candidateCommit: COMMIT_B, mergedCommit: COMMIT_C, deliveredAt: NOW,
    } }],
  });
  await settle();
  const result = () => one(dom.root, 'section.delivery-result');
  assert.equal(textOf(one(result(), '.cmd-box code')), `git fetch '/srv/neul/projects/demo app/it'\\''s.git' main`);

  // PR links: only http(s) URLs become links; anything else is shown inert.
  const prResult = (prUrl: string) => ({
    ...task, status: 'completed' as const, completedAt: NOW, deliveryResult: {
      kind: 'pr' as const, remoteName: 'origin', headBranch: task.branch ?? '', baseBranch: 'main', candidateCommit: COMMIT_B,
      prNumber: 7, prUrl, deliveredAt: NOW,
    },
  });
  for (const unsafe of ['javascript:alert(document.cookie)', 'data:text/html,<script>alert(1)</script>', 'not a url', 'file:///etc/passwd']) {
    setClientState({ tasks: [prResult(unsafe)] });
    await settle();
    assert.equal(result().querySelectorAll('a').length, 0, `no link for ${unsafe}`);
    const inert = one(result(), 'code[title]');
    assert.equal(inert.getAttribute('title'), unsafe);
    assert.equal(textOf(inert), '#7');
    assert.equal(result().querySelectorAll('.cmd-box').length, 0, 'remote deliveries have no fetch command');
  }
  setClientState({ tasks: [prResult('https://forge.example/acme/demo/pull/7')] });
  await settle();
  const link = one(result(), 'a');
  assert.deepEqual([link.getAttribute('href'), link.getAttribute('rel'), link.getAttribute('target'), textOf(link)],
    ['https://forge.example/acme/demo/pull/7', 'noopener noreferrer', '_blank', '#7']);
});

test('SettingsView sends diff-only project PATCHes, warns about mock forges, defaults sensitive sources to private and edits allowed branches', testTimeout, async (t) => {
  const github = projectFixture({
    slug: 'gh-app', name: 'GitHub app', deliveryMode: 'pr', checkCommand: 'npm test',
    grants: { remotePush: true, openPr: true, allowedBranches: ['main', 'release/1.x'] },
    forge: { kind: 'github', owner: 'acme', repo: 'demo', tokenSecretName: 'forge-tok' },
  });
  const mock = projectFixture({
    slug: 'mock-app', name: 'Mock app', deliveryMode: 'pr', forge: { kind: 'mock', owner: 'acme', repo: 'sandbox' },
  });
  // Server-side the GitHub grants were already revoked (e.g. from another device); the page still shows them granted.
  let serverProjects: ProjectRecord[] = [
    { ...github, grants: { ...github.grants, remotePush: false, openPr: false } },
    mock,
  ];
  const server = fakeFetch(({ method, url, body }) => {
    if (method === 'GET' && url === '/api/projects') return { body: { projects: serverProjects } };
    if (method === 'PATCH' && url.startsWith('/api/projects/')) {
      const projectRef = decodeURIComponent(url.slice('/api/projects/'.length));
      const patch = body as Partial<ProjectRecord> & { grants?: Partial<ProjectRecord['grants']> };
      serverProjects = serverProjects.map((record) => record.projectRef !== projectRef ? record : {
        ...record, ...patch, grants: { ...record.grants, ...patch.grants }, updatedAt: NOW,
      });
      return { body: { project: serverProjects.find((record) => record.projectRef === projectRef) } };
    }
    if (method === 'POST' && url === '/api/projects') {
      const created = projectFixture({ slug: 'private-src', name: (body as { name: string }).name });
      serverProjects = [...serverProjects, created];
      return { status: 201, body: { project: created } };
    }
    return undefined;
  });
  stubGlobal(t, 'FormData', FakeFormData);
  const dom = mountDom(t, server.fetch);
  setClientState({
    activeView: 'settings', authStatus: { enrolled: true, authenticated: true }, settings: null, roleDefaults: null, skills: [],
    projects: [github, mock], secrets: [],
  });
  dom.mount(settingsModule.SettingsView);
  await settle();

  const card = (name: string) => {
    const found = dom.root.querySelectorAll('article.card').find((article) => textOf(article.querySelector('h3')) === name);
    assert.ok(found, `project card ${name}`);
    return found;
  };
  const projectForm = (name: string) => one(card(name), 'form.project-settings-form');
  const register = () => one(dom.root, 'form.card.project-settings-form');
  const writes = () => server.calls.filter(({ method }) => method !== 'GET');
  const type = async (form: FakeElement, selector: string, value: string) => {
    const control = one(form, selector);
    await control.fire(control.localName === 'select' ? 'change' : 'input',
      { currentTarget: { name: control.getAttribute('name'), value } });
    await settle(20);
  };
  const save = async (form: FakeElement) => {
    await form.fire('submit');
    await settle();
  };

  // Mock forge danger warnings: on the configured card and while selecting it in a form.
  const mockNotice = one(card('Mock app'), '.risk-notice[role="status"]');
  assert.equal(textOf(one(mockNotice, '.risk-notice-title')), 'Danger: Mock forge configured (testing only)');
  assert.equal(textOf(one(projectForm('Mock app'), '.risk-notice[role="alert"] .risk-notice-title')),
    'Danger: Mock forge is selected (testing only)');
  assert.equal(/Danger/.test(textOf(card('GitHub app'))), false, 'a real forge shows no danger warning');
  assert.equal(register().querySelectorAll('.risk-notice').length, 0);
  await type(register(), 'select[name="forgeKind"]', 'mock');
  assert.equal(textOf(one(register(), '.risk-notice[role="alert"] .risk-notice-title')), 'Danger: Mock forge is selected (testing only)');
  await type(register(), 'select[name="forgeKind"]', 'github');
  assert.equal(register().querySelectorAll('.risk-notice').length, 0);
  await type(register(), 'select[name="forgeKind"]', '');

  // Diff-only PATCH: editing the check command never resends the stale (granted) grants or the forge.
  const ghForm = projectForm('GitHub app');
  assert.ok(one(ghForm, 'input[name="remotePush"]').hasAttribute('checked'), 'the stale page still shows the grant');
  await type(ghForm, 'input[name="checkCommand"]', 'npm run test:ci');
  await save(ghForm);
  assert.deepEqual(writes().map(({ method, url, body }) => [method, url, body]), [
    ['PATCH', `/api/projects/${encodeURIComponent(github.projectRef)}`, { checkCommand: 'npm run test:ci' }],
  ]);
  const savedGithub = serverProjects.find(({ projectRef }) => projectRef === github.projectRef)!;
  assert.deepEqual([savedGithub.grants.remotePush, savedGithub.grants.openPr], [false, false], 'revoked grants stay revoked');
  await until(() => /Remote push blocked/.test(textOf(card('GitHub app'))), 'the refreshed project card');
  assert.match(textOf(card('GitHub app')), /Pull requests blocked/);
  assert.equal(one(projectForm('GitHub app'), 'input[name="remotePush"]').hasAttribute('checked'), false);

  // Re-granting one permission sends only that grant.
  await one(projectForm('GitHub app'), 'input[name="openPr"]').fire('change', { currentTarget: { checked: true } });
  await settle(20);
  await save(projectForm('GitHub app'));
  assert.deepEqual(writes().at(-1)?.body, { grants: { openPr: true } });

  // Allowed branches editor: shown one per line; reformatting is not a change; edits are deduplicated; empty clears.
  assert.match(textOf(card('GitHub app')), /Branches: main, release\/1\.x/);
  const branches = () => one(projectForm('GitHub app'), 'textarea[name="allowedBranches"]');
  assert.equal(branches().getAttribute('value'), 'main\nrelease/1.x');
  assert.equal(textOf(one(projectForm('GitHub app'), `[id="${branches().getAttribute('aria-describedby')}"]`)),
    'Restricts remote pushes to the listed branch names. Leave empty for no branch restriction.');
  const writesBefore = writes().length;
  await type(projectForm('GitHub app'), 'textarea[name="allowedBranches"]', ' main , release/1.x\n');
  await save(projectForm('GitHub app'));
  assert.equal(writes().length, writesBefore, 'the same branch list is not a change');
  assert.equal(clientSignal('noticeBanner').value, 'No project setting changes to save.');
  await type(projectForm('GitHub app'), 'textarea[name="allowedBranches"]', 'main\nhotfix/*\nmain');
  await save(projectForm('GitHub app'));
  assert.deepEqual(writes().at(-1)?.body, { grants: { allowedBranches: ['main', 'hotfix/*'] } });
  await until(() => /Branches: main, hotfix\/\*/.test(textOf(card('GitHub app'))), 'the saved branch list');
  await type(projectForm('GitHub app'), 'textarea[name="allowedBranches"]', '');
  await save(projectForm('GitHub app'));
  assert.deepEqual(writes().at(-1)?.body, { grants: { allowedBranches: null } });

  // Register form: server paths and credentialed Git URLs default to private.
  const tier = () => one(register(), 'select[name="privacyTier"]');
  const hint = () => register().querySelectorAll('.field-hint').find((element) => /Defaults to private/.test(textOf(element)));
  assert.equal(tier().getAttribute('value'), 'public');
  assert.equal(hint(), undefined);
  await type(register(), 'select[name="sourceType"]', 'server_path');
  assert.equal(tier().getAttribute('value'), 'private');
  assert.equal(textOf(hint()), 'Defaults to private for server paths and credentialed Git URLs.');
  assert.equal(tier().getAttribute('aria-describedby'), hint()?.getAttribute('id'));
  await type(register(), 'select[name="sourceType"]', 'git_url');
  assert.equal(tier().getAttribute('value'), 'public');
  for (const [uri, expected] of [
    ['https://owner:token@code.example/acme/demo.git', 'private'],
    ['git@code.example:acme/demo.git', 'private'],
    ['ssh://code.example/acme/demo.git', 'private'],
    ['https://code.example/acme/demo.git', 'public'],
  ] as const) {
    await type(register(), 'input[name="sourceUri"]', uri);
    assert.equal(tier().getAttribute('value'), expected, uri);
  }
  await type(register(), 'input[name="credentialSecretName"]', 'git-cred');
  assert.equal(tier().getAttribute('value'), 'private', 'a credential secret makes the source sensitive');
  await type(register(), 'select[name="privacyTier"]', 'public');
  assert.equal(tier().getAttribute('value'), 'public', 'an explicit choice wins');
  await type(register(), 'select[name="privacyTier"]', 'private');
  await type(register(), 'input[name="name"]', 'Private source');
  await type(register(), 'textarea[name="allowedBranches"]', 'main, feature/x\nmain');
  await save(register());
  const posted = writes().at(-1);
  assert.equal(posted?.method, 'POST');
  assert.equal(posted?.url, '/api/projects');
  assert.partialDeepStrictEqual(posted?.body, {
    name: 'Private source', sourceType: 'git_url', sourceUri: 'https://code.example/acme/demo.git',
    credentialSecretName: 'git-cred', privacyTier: 'private',
    grants: { remotePush: false, openPr: false, remoteName: null, allowedBranches: ['main', 'feature/x'] },
    forge: null,
  });
});

const budgetStatusFixture = {
  settings: { dailyCapUsd: 2, monthlyCapUsd: null, providerLimits: {} },
  daily: { periodKey: '2026-12-06', capUsd: 2, resetAt: '2026-12-07T00:00:00.000Z',
    spend: { costUsd: 1.95, reservedUsd: 0, hasUnpriced: true, unpricedTokens: 1200, inputTokens: 0, outputTokens: 0, calls: 4, workers: [] } },
  monthly: { periodKey: '2026-12', capUsd: null, resetAt: '2027-01-01T00:00:00.000Z',
    spend: { costUsd: 1.95, reservedUsd: 0, hasUnpriced: false, unpricedTokens: 0, inputTokens: 0, outputTokens: 0, calls: 4, workers: [] } },
  cooldowns: [],
};

test('InboxView resolves a spend cap decision with Raise cap, and a task cap offers no Wait', testTimeout, async (t) => {
  const project = projectFixture({ name: 'Budget app' });
  const task = taskFixture(project, { title: 'Capped task', status: 'paused' });
  const chat = {
    chatRef: ref('chat'), title: 'Capped chat', privacyTier: 'private', cwd: '/srv/neul/home', conversationId: 9,
    workerSessionRef: `worker:${randomUUID()}`, activeTurnRef: null, archivedAt: null, createdAt: EARLIER, updatedAt: NOW,
  };
  const daily = decisionFixture('budget_cap', 'owner', {
    capKind: 'daily', periodKey: '2026-12-06', capUsd: 2, resetAt: '2026-12-07T00:00:00.000Z', scopes: [chat.chatRef, task.taskRef],
  }, { commandScope: 'owner' });
  const taskCap = decisionFixture('budget_cap', 'owner', {
    capKind: 'task', periodKey: task.taskRef, capUsd: 0.5, resetAt: null, scopes: [task.taskRef],
  }, { commandScope: 'owner' });
  const server = fakeFetch(({ method, url, body }) => {
    if (method === 'GET' && url === '/api/decisions') return { body: { decisions: [daily, taskCap] } };
    if (method === 'GET' && url === '/api/notifications') return { body: { notifications: [] } };
    if (method === 'POST' && url.endsWith('/resolve')) {
      return { body: { decision: { ...daily, status: 'resolved', resolution: body }, command: null } };
    }
    return undefined;
  });
  const dom = mountDom(t, server.fetch);
  setClientState({
    authStatus: { enrolled: true, authenticated: true }, activeView: 'inbox', projects: [project], tasks: [task], chats: [chat],
    decisions: [daily, taskCap], focusDecisionRef: daily.ref, mobileShowingDetail: true,
  });
  dom.mount(inboxModule.InboxView);
  await settle();
  const detail = () => one(dom.root, 'section.detail-pane .detail-body');
  assert.equal(textOf(one(dom.root, 'h2.detail-title')), 'Spend cap reached');
  assert.match(textOf(detail()), /Today's spend cap of \$2\.00 is reached/);
  assert.deepEqual(detail().querySelectorAll('.queue-text').map(textOf), ['Chat · Capped chat', 'Task · Capped task']);
  const buttons = () => detail().querySelectorAll('button').map((button) => [textOf(button), button.hasAttribute('disabled')]);
  assert.deepEqual(buttons().slice(2).map(([label]) => label), ['Raise cap', `Wait until ${new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date('2026-12-07T00:00:00.000Z'))}`, 'Stop']);
  assert.equal(buttons()[2]![1], true, 'Raise cap needs an amount');

  await one(detail(), 'input[type="number"]').fire('input', { currentTarget: { value: '5' } });
  await settle();
  await one(detail(), 'form').fire('submit');
  await until(() => server.calls.some(({ method }) => method === 'POST'), 'the raise request');
  assert.deepEqual(server.calls.find(({ method }) => method === 'POST')?.body, { action: 'raise_cap', raiseUsd: 5 });

  // A task cap never resets on its own: no Wait.
  setClientState({ focusDecisionRef: taskCap.ref });
  await settle();
  assert.deepEqual(detail().querySelectorAll('button').map(textOf).slice(1), ['Raise cap', 'Stop']);

});

test('SettingsView shows spend against the caps and saves them, blank meaning no cap', testTimeout, async (t) => {
  const server = fakeFetch(({ method, url, body }) => {
    if (method === 'PATCH' && url === '/api/settings/budgets') {
      return { body: { budgets: { ...budgetStatusFixture, settings: { ...budgetStatusFixture.settings, ...(body as object) } } } };
    }
    return undefined;
  });
  stubGlobal(t, 'FormData', FakeFormData);
  const dom = mountDom(t, server.fetch);
  setClientState({
    activeView: 'settings', authStatus: { enrolled: true, authenticated: true }, settings: null, budgetStatus: budgetStatusFixture,
    projects: [], secrets: [],
  });
  dom.mount(settingsModule.SettingsView);
  await settle();
  const section = one(dom.root, 'section[aria-labelledby="budgets-title"]');
  assert.match(textOf(section), /Today \(UTC\): \$1\.95 of \$2\.00 · 1,200 unpriced tokens/);
  one(section, 'input[name="dailyCapUsd"]').setAttribute('value', '3.5');
  one(section, 'input[name="monthlyCapUsd"]').setAttribute('value', '');
  await one(section, 'form').fire('submit');
  await until(() => server.calls.some(({ method }) => method === 'PATCH'), 'the budget PATCH');
  assert.deepEqual(server.calls.find(({ method }) => method === 'PATCH')?.body, { dailyCapUsd: 3.5, monthlyCapUsd: null, providerLimits: {} });
});

test('SettingsView lists owner rules with what they would do, and Enable sends one PATCH', testTimeout, async (t) => {
  const errorsRule = {
    ruleRef: 'rule:errors', kind: 'errors', title: 'Fix tasks for grouped errors', description: 'Opens one fix task per error kind.',
    enabled: false, enabledAt: null, lastRunAt: null, settings: {},
    activity: [{ id: 1, action: 'would_open_task', summary: 'Would open "Fix: client: views/board errors" on Neul\'s project.',
      taskRef: null, count: 3, updatedAt: NOW }],
  };
  const server = fakeFetch(({ method, url }) => {
    if (method === 'PATCH' && url === '/api/rules/rule%3Aerrors') return { body: { rule: { ...errorsRule, enabled: true } } };
    if (method === 'GET' && url === '/api/rules') return { body: { rules: [{ ...errorsRule, enabled: true, activity: [] }] } };
    if (method === 'GET' && url === '/api/settings/budgets') return { body: { budgets: budgetStatusFixture } };
    return undefined;
  });
  const dom = mountDom(t, server.fetch);
  setClientState({
    activeView: 'settings', authStatus: { enrolled: true, authenticated: true }, settings: null, ownerRules: [errorsRule],
    projects: [], secrets: [],
  });
  dom.mount(settingsModule.SettingsView);
  await settle();
  const card = one(dom.root, '[data-rule="rule:errors"]');
  assert.match(textOf(card), /Off · records only/);
  assert.match(textOf(card), /Would open "Fix: client: views\/board errors" on Neul's project\. \(×3\)/);
  await byText(card, 'button', 'Enable').fire('click');
  await until(() => server.calls.some(({ method }) => method === 'PATCH'), 'the rule PATCH');
  assert.deepEqual(server.calls.find(({ method }) => method === 'PATCH')?.body, { enabled: true });
  await until(() => textOf(one(dom.root, '[data-rule="rule:errors"]')).includes('Enabled'), 'the refreshed rule');
});
