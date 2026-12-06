import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { get, type IncomingMessage } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { describe, test, type TestContext } from 'node:test';
import { AuthError, resolvePublicOrigin } from '../src/host/auth.ts';
import { NeulHost } from '../src/host/runtime.ts';
import { startHostServer } from '../src/host/server.ts';
import type { ScriptedModelSpec } from '../src/host/scripted-model.ts';
import {
  createVirtualAuthenticator,
  enrollViaHttp,
  loginViaHttp,
  reauthViaHttp,
} from './helpers/webauthn-sim.ts';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const CLI = path.join(REPO_ROOT, 'src', 'host', 'cli.ts');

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

function makeTempWorkspace(t: TestContext, prefix = 'neul-stage2a-'): { root: string; repo: string; stateDir: string } {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => rmTree(root));
  const repo = path.join(root, 'repo');
  const stateDir = path.join(root, 'state');
  fs.mkdirSync(repo, { recursive: true });
  return { root, repo, stateDir };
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
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) : null };
}

interface SseEvent {
  readonly id?: string;
  readonly event: string;
  readonly data: any;
}

interface SseClientHandle {
  nextEvent(timeoutMs?: number): Promise<SseEvent>;
  waitForClosed(timeoutMs?: number): Promise<void>;
  close(): void;
}

async function openSseStream(
  baseUrl: string,
  route: string,
  headers: Record<string, string> = {},
  { includeKeepalives = false } = {},
): Promise<SseClientHandle> {
  const controller = new AbortController();
  const response = await fetch(`${baseUrl}${route}`, {
    method: 'GET',
    headers: { accept: 'text/event-stream', ...headers },
    signal: controller.signal,
  });
  if (!response.ok || !response.body) {
    throw new Error(`SSE connect failed (${response.status}): ${await response.text()}`);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const queue: SseEvent[] = [];
  const waiters: { resolve: (ev: SseEvent) => void; reject: (err: Error) => void }[] = [];
  let closed = false;
  const closedWaiters: (() => void)[] = [];

  const markClosed = () => {
    if (closed) return;
    closed = true;
    while (waiters.length > 0) {
      waiters.shift()!.reject(new Error('SSE stream closed'));
    }
    while (closedWaiters.length > 0) {
      closedWaiters.shift()!();
    }
  };

  const dispatchEvent = (event: SseEvent) => {
    const waiter = waiters.shift();
    if (waiter) waiter.resolve(event);
    else queue.push(event);
  };

  const dispatchFrame = (rawFrame: string) => {
    if (includeKeepalives && rawFrame === ': keepalive') {
      dispatchEvent({ event: 'keepalive', data: null });
      return;
    }
    const lines = rawFrame.split(/\r?\n/);
    let id: string | undefined;
    let event = 'message';
    const dataLines: string[] = [];
    for (const line of lines) {
      if (!line || line.startsWith(':')) continue;
      const colon = line.indexOf(':');
      const field = colon === -1 ? line : line.slice(0, colon);
      const rawValue = colon === -1 ? '' : line.slice(colon + 1);
      const value = rawValue.startsWith(' ') ? rawValue.slice(1) : rawValue;
      if (field === 'id') id = value;
      else if (field === 'event') event = value;
      else if (field === 'data') dataLines.push(value);
    }
    if (dataLines.length === 0) return;
    const rawData = dataLines.join('\n');
    dispatchEvent({
      ...(id !== undefined ? { id } : {}),
      event,
      data: JSON.parse(rawData),
    });
  };

  void (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        for (;;) {
          const match = /\r?\n\r?\n/.exec(buffer);
          if (!match) break;
          const frame = buffer.slice(0, match.index);
          buffer = buffer.slice(match.index + match[0].length);
          dispatchFrame(frame);
        }
      }
    } catch {
      // Aborted or disconnected.
    } finally {
      markClosed();
    }
  })();

  return {
    nextEvent(timeoutMs = 5000): Promise<SseEvent> {
      if (queue.length > 0) return Promise.resolve(queue.shift()!);
      if (closed) return Promise.reject(new Error('SSE stream already closed'));
      return new Promise<SseEvent>((resolve, reject) => {
        const entry = {
          resolve: (ev: SseEvent) => {
            clearTimeout(timer);
            resolve(ev);
          },
          reject: (err: Error) => {
            clearTimeout(timer);
            reject(err);
          },
        };
        const timer = setTimeout(() => {
          const idx = waiters.indexOf(entry);
          if (idx !== -1) waiters.splice(idx, 1);
          reject(new Error(`Timed out waiting for SSE event after ${timeoutMs}ms`));
        }, timeoutMs);
        waiters.push(entry);
      });
    },
    waitForClosed(timeoutMs = 5000): Promise<void> {
      if (closed) return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Timed out waiting for SSE close')), timeoutMs);
        closedWaiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    },
    close() {
      controller.abort();
      markClosed();
    },
  };
}

describe('Stage 2A: passkey auth, tailnet origin guard, SSE replay, and provider settings', () => {
  test('first run fails closed until single-use enrollment, rejects token reuse and forged WebAuthn origins', async t => {
    const ws = makeTempWorkspace(t);
    const host = await NeulHost.open({ stateDir: ws.stateDir, cwd: ws.repo, scriptedModel: { steps: [] } });
    t.after(() => host.close());
    const srv = await startHostServer(host, { port: 0 });
    t.after(() => srv.close());

    assert.match(srv.url, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.equal(srv.authMode, 'passkey');
    assert.ok(srv.enrollmentUrl, 'initial enrollment URL must be minted');
    const token = new URL(srv.enrollmentUrl).searchParams.get('token')!;
    assert.ok(token.length >= 32);

    // Pre-enrollment: every endpoint except /enroll and /api/auth/enroll/* refuses with 401 enrollment_required.
    for (const [method, route] of [
      ['GET', '/health'],
      ['GET', '/session'],
      ['GET', '/events'],
      ['GET', '/events/stream'],
      ['GET', '/decisions'],
      ['GET', '/api/settings'],
      ['GET', '/api/auth/status'],
      ['POST', '/commands'],
    ] as const) {
      const res = await apiJson(srv.url, method, route, method === 'POST' ? { id: randomUUID(), type: 'chat.message', payload: 'hi' } : undefined);
      assert.equal(res.status, 401, `${method} ${route} should refuse pre-enrollment`);
      assert.equal(res.body.code, 'enrollment_required');
    }

    assert.equal((await apiJson(srv.url, 'GET', `/enroll?token=${encodeURIComponent(token)}`)).body.validToken, true);
    assert.equal((await apiJson(srv.url, 'GET', '/enroll?token=not-a-valid-token')).body.validToken, false);

    // Tampered origin in WebAuthn response must fail verification without consuming enrollment or adding a passkey.
    const auth1 = createVirtualAuthenticator('MacBook');
    const badOpt = await apiJson(srv.url, 'POST', '/api/auth/enroll/options', { token });
    assert.equal(badOpt.status, 200);
    const forgedResp = auth1.createRegistrationResponse(badOpt.body.options, srv.publicOrigin, { origin: 'https://evil.example' });
    const badVerify = await apiJson(srv.url, 'POST', '/api/auth/enroll/verify', {
      token,
      challengeId: badOpt.body.challengeId,
      response: forgedResp,
    });
    assert.equal(badVerify.status, 401);
    assert.equal(badVerify.body.code, 'verification_failed');
    assert.equal(host.auth.hasEnrolledPasskeys(), false);

    // Real enrollment succeeds and issues session cookie.
    const enrolled = await enrollViaHttp(srv.url, srv.enrollmentUrl, auth1, { origin: srv.publicOrigin, label: 'MacBook' });
    assert.equal(enrolled.passkey.label, 'MacBook');
    assert.equal(host.auth.hasEnrolledPasskeys(), true);

    // Single-use token cannot be reused.
    const reuseOpt = await apiJson(srv.url, 'POST', '/api/auth/enroll/options', { token });
    assert.equal(reuseOpt.status, 401);
    assert.equal(reuseOpt.body.code, 'invalid_token');

    // Authenticated requests work with cookie; unauthenticated requests fail with 401 auth_required.
    assert.equal((await apiJson(srv.url, 'GET', '/health')).status, 401);
    assert.equal((await apiJson(srv.url, 'GET', '/events')).status, 401);
    assert.equal((await apiJson(srv.url, 'GET', '/events/stream')).status, 401);
    assert.equal((await apiJson(srv.url, 'GET', '/api/settings')).status, 401);
    const statusAnon = await apiJson(srv.url, 'GET', '/api/auth/status');
    assert.deepEqual(statusAnon.body, { enrolled: true, authenticated: false });

    const authedHealth = await apiJson(srv.url, 'GET', '/health', undefined, { cookie: enrolled.cookie });
    assert.equal(authedHealth.status, 200);
    const passkeys = await apiJson(srv.url, 'GET', '/api/auth/passkeys', undefined, { cookie: enrolled.cookie });
    assert.equal(passkeys.status, 200);
    assert.equal(passkeys.body.passkeys.length, 1);
    assert.equal(passkeys.body.passkeys[0].current, true);
  });

  test('--public-origin enforces tailnet HTTPS RP ID, origin/host/Sec-Fetch-Site and loopback-only binding', async t => {
    const ws = makeTempWorkspace(t);
    const host = await NeulHost.open({ stateDir: ws.stateDir, cwd: ws.repo, scriptedModel: { steps: [] } });
    t.after(() => host.close());

    await assert.rejects(
      startHostServer(host, { host: '0.0.0.0', port: 0 }),
      /loopback HTTP/i,
    );
    await assert.rejects(
      startHostServer(host, { port: 0, publicOrigin: 'http://neul.example.ts.net' }),
      /https:\/\//i,
    );
    await assert.rejects(
      startHostServer(host, { port: 0, publicOrigin: 'https://100.64.0.1' }),
      /domain name/i,
    );

    const publicOrigin = 'https://neul.example.ts.net';
    const srv = await startHostServer(host, { port: 0, publicOrigin });
    t.after(() => srv.close());

    assert.match(srv.url, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.equal(srv.publicOrigin, publicOrigin);
    assert.ok(srv.enrollmentUrl?.startsWith(`${publicOrigin}/enroll?token=`));

    // Rejects wrong origin or cross-site Sec-Fetch-Site.
    const localOriginRejected = await apiJson(srv.url, 'GET', '/enroll', undefined, { origin: srv.url });
    assert.equal(localOriginRejected.status, 403);
    const crossSiteRejected = await apiJson(srv.url, 'GET', '/enroll', undefined, { 'sec-fetch-site': 'cross-site' });
    assert.equal(crossSiteRejected.status, 403);

    // Enrolling through the configured public origin verifies RP ID neul.example.ts.net and sets Secure cookie.
    const auth = createVirtualAuthenticator('Tailnet Mac');
    const token = new URL(srv.enrollmentUrl!).searchParams.get('token')!;
    const opt = await apiJson(srv.url, 'POST', '/api/auth/enroll/options', { token }, { origin: publicOrigin });
    assert.equal(opt.status, 200);
    assert.equal(opt.body.options.rp.id, 'neul.example.ts.net');

    const reg = auth.createRegistrationResponse(opt.body.options, publicOrigin);
    const ver = await apiJson(srv.url, 'POST', '/api/auth/enroll/verify', {
      token,
      challengeId: opt.body.challengeId,
      response: reg,
    }, { origin: publicOrigin });
    assert.equal(ver.status, 200);
    assert.equal(ver.body.passkey.rpId, 'neul.example.ts.net');
    const rawSetCookie = ver.headers.getSetCookie().join(';');
    assert.match(rawSetCookie, /\bSecure\b/);
    assert.match(rawSetCookie, /\bHttpOnly\b/);
  });

  test('--insecure-no-auth allows cookie-free loopback access while enforcing request guards', async t => {
    const ws = makeTempWorkspace(t);
    const host = await NeulHost.open({ stateDir: ws.stateDir, cwd: ws.repo, scriptedModel: { steps: [] } });
    t.after(() => host.close());
    const ensureInitialEnrollmentLink = t.mock.method(host.auth, 'ensureInitialEnrollmentLink');

    await assert.rejects(
      startHostServer(host, { host: '0.0.0.0', port: 0, insecureNoAuth: true }),
      /loopback HTTP/i,
    );
    await assert.rejects(
      startHostServer(host, { port: 0, publicOrigin: 'https://neul.tail1234.ts.net', insecureNoAuth: true }),
      (error: unknown) => error instanceof AuthError && error.status === 400 &&
        error.code === 'invalid_public_origin' && /loopback/i.test(error.message),
    );

    const publicOrigin = 'http://localhost:3000';
    const explicit = await startHostServer(host, { port: 0, publicOrigin, insecureNoAuth: true });
    await explicit.close();
    assert.equal(explicit.publicOrigin, publicOrigin);

    const srv = await startHostServer(host, { port: 0, insecureNoAuth: true });
    t.after(() => srv.close());
    assert.equal(srv.publicOrigin, `http://localhost:${srv.port}`);
    assert.equal(srv.enrollmentUrl, null);
    assert.equal(srv.authMode, 'disabled');
    assert.equal(ensureInitialEnrollmentLink.mock.callCount(), 0);
    assert.equal(host.auth.hasEnrolledPasskeys(), false);

    const status = await apiJson(srv.url, 'GET', '/api/auth/status');
    assert.equal(status.status, 200);
    assert.equal(status.headers.get('set-cookie'), null);
    const { createdAt } = status.body.session;
    const expiresAt = new Date(Date.parse(createdAt) + 24 * 60 * 60 * 1000).toISOString();
    assert.deepEqual(status.body, {
      enrolled: true,
      authenticated: true,
      authDisabled: true,
      session: {
        id: 'insecure-no-auth',
        credentialId: 'insecure-no-auth',
        createdAt,
        lastSeenAt: createdAt,
        expiresAt,
        absoluteExpiresAt: expiresAt,
        reauthenticatedAt: createdAt,
      },
    });

    const htmlHeaders = { accept: 'text/html' };
    for (const route of ['/', '/chats', '/board', '/inbox', '/settings']) {
      const response = await fetch(srv.url + route, { headers: htmlHeaders });
      assert.equal(response.status, 200, route);
      assert.match(await response.text(), /<title>Neul<\/title>/, route);
    }
    const enrollHtml = await fetch(srv.url + '/enroll', { headers: htmlHeaders, redirect: 'manual' });
    assert.equal(enrollHtml.status, 302);
    assert.equal(enrollHtml.headers.get('location'), '/');
    assert.equal(enrollHtml.headers.get('cache-control'), 'no-store');
    const enrollJson = await apiJson(srv.url, 'GET', '/enroll');
    assert.equal(enrollJson.status, 200);
    assert.deepEqual(enrollJson.body, { ok: true, mode: 'disabled', enrolled: true, validToken: false });

    const originHeaders = { origin: srv.publicOrigin };
    for (const route of ['/health', '/api/settings']) {
      assert.equal((await apiJson(srv.url, 'GET', route, undefined, originHeaders)).status, 200, route);
    }
    const passkeys = await apiJson(srv.url, 'GET', '/api/auth/passkeys');
    assert.equal(passkeys.status, 200);
    assert.deepEqual(passkeys.body, { passkeys: [] });

    const { latestSeq } = host.ledger.getEventSequenceBounds();
    const stream = await openSseStream(srv.url, `/events/stream?afterSeq=${latestSeq}`, originHeaders);
    try {
      assert.equal((await stream.nextEvent()).event, 'ready');
    } finally {
      stream.close();
    }

    for (const [header, value] of [
      ['host', 'evil.example'],
      ['origin', 'https://evil.example'],
      ['sec-fetch-site', 'cross-site'],
    ]) {
      const response = await new Promise<IncomingMessage>((resolve, reject) => {
        get(srv.url + '/health', { headers: { [header]: value } }, resolve).once('error', reject);
      });
      response.setEncoding('utf8');
      let body = '';
      for await (const chunk of response) body += chunk;
      assert.equal(response.statusCode, 403, header);
      assert.equal(JSON.parse(body).code, 'forbidden_origin', header);
    }

    for (const [method, route] of [
      ['POST', '/api/auth/enroll/options'],
      ['POST', '/api/auth/enroll/verify'],
      ['POST', '/api/auth/login/options'],
      ['POST', '/api/auth/login/verify'],
      ['POST', '/api/auth/logout'],
      ['POST', '/api/auth/reauth/options'],
      ['POST', '/api/auth/reauth/verify'],
      ['POST', '/api/auth/enrollment-links'],
      ['POST', '/api/auth/passkeys/example/revoke'],
      ['DELETE', '/api/auth/passkeys/example'],
    ]) {
      const response = await apiJson(srv.url, method, route);
      assert.equal(response.status, 400, `${method} ${route}`);
      assert.deepEqual(response.body, {
        error: 'Passkey authentication is disabled (--insecure-no-auth).',
        code: 'auth_disabled',
      }, `${method} ${route}`);
    }
  });

  test('second device enrollment, recent re-auth, sliding expiry, passkey revocation & last-passkey protection', async t => {
    const ws = makeTempWorkspace(t);
    let nowMs = Date.UTC(2026, 11, 4, 10, 0, 0);
    const host = await NeulHost.open({
      stateDir: ws.stateDir,
      cwd: ws.repo,
      scriptedModel: { steps: [] },
      auth: {
        now: () => nowMs,
        reauthWindowMs: 60_000,
        idleTimeoutMs: 120_000,
        maxLifetimeMs: 300_000,
        enrollmentTtlMs: 300_000,
      },
    });
    t.after(() => host.close());
    const srv = await startHostServer(host, { port: 0 });
    t.after(() => srv.close());

    const laptop = createVirtualAuthenticator('Laptop');
    const phone = createVirtualAuthenticator('Phone');
    const dev1 = await enrollViaHttp(srv.url, srv.enrollmentUrl!, laptop, { origin: srv.publicOrigin, label: 'Laptop' });

    // Advance past reauth window: creating a second-device enrollment link must require fresh re-auth.
    nowMs += 70_000;
    const staleLinkAttempt = await apiJson(srv.url, 'POST', '/api/auth/enrollment-links', { label: 'Phone' }, {
      cookie: dev1.cookie,
      origin: srv.publicOrigin,
    });
    assert.equal(staleLinkAttempt.status, 403);
    assert.equal(staleLinkAttempt.body.code, 'reauth_required');

    // Re-auth succeeds and allows creating a short-lived device enrollment link.
    await reauthViaHttp(srv.url, dev1.cookie, laptop, { origin: srv.publicOrigin });
    const linkRes = await apiJson(srv.url, 'POST', '/api/auth/enrollment-links', { label: 'Phone', ttlMs: 120_000 }, {
      cookie: dev1.cookie,
      origin: srv.publicOrigin,
    });
    assert.equal(linkRes.status, 200);
    assert.ok(linkRes.body.url.includes('/enroll?token='));

    const dev2 = await enrollViaHttp(srv.url, linkRes.body.url, phone, { origin: srv.publicOrigin, label: 'Phone' });
    // Single-use device link cannot be reused.
    const reuseLink = await apiJson(srv.url, 'POST', '/api/auth/enroll/options', { token: linkRes.body.token });
    assert.equal(reuseLink.status, 401);

    // Open SSE stream as Phone (dev2) so we can verify immediate revocation termination.
    const phoneSse = await openSseStream(srv.url, '/events/stream', { cookie: dev2.cookie });
    for (;;) {
      const ev = await phoneSse.nextEvent();
      if (ev.event === 'ready') break;
    }

    // Sliding renewal keeps Phone session alive past initial idle window, then hits hard maxLifetime cap.
    nowMs += 80_000; // t = 150s since start, 80s since dev2 enrolled (< 120s idle)
    const renew1 = await apiJson(srv.url, 'GET', '/health', undefined, { cookie: dev2.cookie });
    assert.equal(renew1.status, 200);
    // Keep Laptop (dev1) session alive via sliding renewal without refreshing its reauthenticatedAt.
    assert.equal((await apiJson(srv.url, 'GET', '/health', undefined, { cookie: dev1.cookie })).status, 200);
    nowMs += 80_000; // t = 230s, 160s since dev2 enrolled (> 120s idle, but renewed at +80s!)
    const renew2 = await apiJson(srv.url, 'GET', '/health', undefined, { cookie: dev2.cookie });
    assert.equal(renew2.status, 200);

    // Re-auth laptop (dev1) before revoking phone (since 160s elapsed > 60s reauth window).
    const revokeNoReauth = await apiJson(srv.url, 'DELETE', `/api/auth/passkeys/${encodeURIComponent(dev2.passkey.id)}`, undefined, {
      cookie: dev1.cookie,
      origin: srv.publicOrigin,
    });
    assert.equal(revokeNoReauth.status, 403);
    assert.equal(revokeNoReauth.body.code, 'reauth_required');

    await reauthViaHttp(srv.url, dev1.cookie, laptop, { origin: srv.publicOrigin });
    const revoked = await apiJson(srv.url, 'DELETE', `/api/auth/passkeys/${encodeURIComponent(dev2.passkey.id)}`, undefined, {
      cookie: dev1.cookie,
      origin: srv.publicOrigin,
    });
    assert.equal(revoked.status, 200);
    assert.equal(revoked.body.revokedPasskeyId, dev2.passkey.id);
    assert.equal(revoked.body.revokedSessions, 1);

    // Phone's active SSE stream closes immediately, its cookie is rejected, and it can no longer sign in.
    await phoneSse.waitForClosed(3000);
    assert.equal((await apiJson(srv.url, 'GET', '/health', undefined, { cookie: dev2.cookie })).status, 401);
    await assert.rejects(loginViaHttp(srv.url, phone, { origin: srv.publicOrigin }), /login\/verify failed \(401\)/);

    // Cannot revoke the last remaining passkey (Laptop).
    const revokeLast = await apiJson(srv.url, 'DELETE', `/api/auth/passkeys/${encodeURIComponent(dev1.passkey.id)}`, undefined, {
      cookie: dev1.cookie,
      origin: srv.publicOrigin,
    });
    assert.equal(revokeLast.status, 409);
    assert.equal(revokeLast.body.code, 'last_passkey');

    // Explicit logout revokes session cookie & closes SSE stream; fresh login succeeds and expires at maxLifetimeMs.
    const dev1Sse = await openSseStream(srv.url, '/events/stream', { cookie: dev1.cookie });
    for (;;) {
      const ev = await dev1Sse.nextEvent();
      if (ev.event === 'ready') break;
    }
    const logoutRes = await apiJson(srv.url, 'POST', '/api/auth/logout', {}, { cookie: dev1.cookie, origin: srv.publicOrigin });
    assert.equal(logoutRes.status, 200);
    assert.match(logoutRes.headers.getSetCookie().join(';'), /Max-Age=0/);
    await dev1Sse.waitForClosed(3000);
    assert.equal((await apiJson(srv.url, 'GET', '/health', undefined, { cookie: dev1.cookie })).status, 401);

    const freshLogin = await loginViaHttp(srv.url, laptop, { origin: srv.publicOrigin });
    assert.equal((await apiJson(srv.url, 'GET', '/health', undefined, { cookie: freshLogin.cookie })).status, 200);
    nowMs += 300_001; // Exceed absolute maxLifetimeMs
    assert.equal((await apiJson(srv.url, 'GET', '/health', undefined, { cookie: freshLogin.cookie })).status, 401);
  });

  test('passkey revocation wins against in-flight login and re-authentication', async t => {
    const ws = makeTempWorkspace(t);
    const host = await NeulHost.open({ stateDir: ws.stateDir, cwd: ws.repo, scriptedModel: { steps: [] } });
    t.after(() => host.close());
    const srv = await startHostServer(host);
    t.after(() => srv.close());
    const origin = srv.publicOrigin;
    const originConfig = resolvePublicOrigin(origin, Number(new URL(srv.url).port));
    const owner = createVirtualAuthenticator('Owner');
    const phone = createVirtualAuthenticator('Phone');
    const ownerDevice = await enrollViaHttp(srv.url, srv.enrollmentUrl!, owner);
    const ownerSession = host.auth.authenticateRequest(ownerDevice.cookie, originConfig.rpID);
    assert.ok(ownerSession);
    const link = host.auth.createDeviceEnrollmentLink(ownerSession, origin);
    const phoneDevice = await enrollViaHttp(srv.url, link.url, phone);
    const login = await host.auth.beginLogin(originConfig);
    const reauth = await host.auth.beginReauth(ownerSession, originConfig);

    // Both verifier calls load the active credential before their first await.
    const loginPending = host.auth.finishLogin({
      challengeId: login.challengeId,
      response: phone.createAuthenticationResponse(login.options, origin),
    }, originConfig);
    const reauthPending = host.auth.finishReauth(ownerSession, {
      challengeId: reauth.challengeId,
      response: phone.createAuthenticationResponse(reauth.options, origin),
    }, originConfig);
    const loginRejected = assert.rejects(loginPending, { code: 'unknown_credential', status: 401 });
    const reauthRejected = assert.rejects(reauthPending, { code: 'unknown_credential', status: 401 });
    const revoked = host.auth.revokePasskey(ownerSession, phoneDevice.passkey.id, originConfig.rpID);
    assert.equal(revoked.revokedSessions, 1);
    await Promise.all([loginRejected, reauthRejected]);

    assert.deepEqual(host.auth.listActivePasskeys(undefined, originConfig.rpID).map(key => key.id), [owner.credentialId]);
    assert.equal(host.auth.authenticateRequest(phoneDevice.cookie, originConfig.rpID), undefined);
    assert.deepEqual(host.ledger.listEvents({ type: 'auth.session.created' }), []);
    assert.deepEqual(host.ledger.listEvents({ type: 'auth.session.reauthenticated' }), []);

    const logoutReauth = await host.auth.beginReauth(ownerSession, originConfig);
    const pending = host.auth.finishReauth(ownerSession, {
      challengeId: logoutReauth.challengeId,
      response: owner.createAuthenticationResponse(logoutReauth.options, origin),
    }, originConfig);
    const rejected = assert.rejects(pending, { code: 'auth_required', status: 401 });
    host.auth.logout(ownerSession, originConfig);
    await rejected;
    assert.deepEqual(host.ledger.listEvents({ type: 'auth.session.reauthenticated' }), []);
  });

  test('login and reauth credentials and passkey revocation are scoped to the relying party', async t => {
    const ws = makeTempWorkspace(t);
    const host = await NeulHost.open({ stateDir: ws.stateDir, cwd: ws.repo, scriptedModel: { steps: [] } });
    t.after(() => host.close());
    const a = await startHostServer(host, { publicOrigin: 'https://alpha.example.ts.net' });
    t.after(() => a.close());
    const aKey = createVirtualAuthenticator('Alpha');
    const aDevice = await enrollViaHttp(a.url, a.enrollmentUrl!, aKey);
    const b = await startHostServer(host, { publicOrigin: 'https://beta.example.ts.net' });
    t.after(() => b.close());
    const bKey = createVirtualAuthenticator('Beta');
    const bDevice = await enrollViaHttp(b.url, b.enrollmentUrl!, bKey);

    for (const [srv, device, key] of [[a, aDevice, aKey], [b, bDevice, bKey]] as const) {
      const headers = { origin: srv.publicOrigin, cookie: device.cookie };
      for (const kind of ['login', 'reauth']) {
        const options = await apiJson(srv.url, 'POST', `/api/auth/${kind}/options`, {}, headers);
        assert.equal(options.status, 200);
        assert.deepEqual(options.body.options.allowCredentials.map((entry: { id: string }) => entry.id), [
          key.credentialId,
        ]);
      }
      const lastKey = await apiJson(srv.url, 'DELETE', `/api/auth/passkeys/${key.credentialId}`, undefined, headers);
      assert.equal(lastKey.status, 409);
      assert.equal(lastKey.body.code, 'last_passkey');
    }

    const wrongRp = await apiJson(a.url, 'DELETE', `/api/auth/passkeys/${bKey.credentialId}`, undefined, {
      origin: a.publicOrigin,
      cookie: aDevice.cookie,
    });
    assert.equal(wrongRp.status, 404);
    assert.equal(wrongRp.body.code, 'passkey_not_found');
    assert.equal((await loginViaHttp(b.url, bKey, { origin: b.publicOrigin })).passkey.id, bKey.credentialId);
  });

  for (const scenario of [
    { name: 'idle expiry', idleTimeoutMs: 100, maxLifetimeMs: 500 },
    { name: 'absolute expiry', idleTimeoutMs: 500, maxLifetimeMs: 100 },
    { name: 'session revocation', idleTimeoutMs: 500, maxLifetimeMs: 500 },
  ]) {
    test(`SSE keepalive closes the stream after ${scenario.name} without extending the session`, async t => {
      const ws = makeTempWorkspace(t);
      let nowMs = Date.UTC(2026, 11, 4);
      const host = await NeulHost.open({
        stateDir: ws.stateDir,
        cwd: ws.repo,
        scriptedModel: { steps: [] },
        auth: { now: () => nowMs, idleTimeoutMs: scenario.idleTimeoutMs, maxLifetimeMs: scenario.maxLifetimeMs },
      });
      t.after(() => host.close());
      const srv = await startHostServer(host, { sseKeepaliveMs: 20 });
      t.after(() => srv.close());
      const { cookie } = await enrollViaHttp(srv.url, srv.enrollmentUrl!, createVirtualAuthenticator('SSE Owner'));
      const session = host.auth.authenticateRequest(cookie);
      assert.ok(session);
      const { latestSeq } = host.ledger.getEventSequenceBounds();
      const stream = await openSseStream(srv.url, `/events/stream?afterSeq=${latestSeq}`, { cookie }, {
        includeKeepalives: true,
      });
      t.after(() => stream.close());
      assert.equal((await stream.nextEvent()).event, 'ready');

      nowMs += 80;
      const live = host.ledger.appendEvent({ type: 'test.sse.live', ref: 'owner', commandId: null, data: {} });
      let event = await stream.nextEvent();
      while (event.event === 'keepalive') event = await stream.nextEvent();
      assert.equal(event.id, String(live.seq));
      assert.equal((await stream.nextEvent()).event, 'keepalive');
      assert.deepEqual(host.ledger.getAuthSessionByTokenHash(session.tokenHash), session);

      if (scenario.name === 'session revocation') {
        // Write directly to the ledger so the keepalive must observe revocation itself.
        assert.equal(host.ledger.revokeAuthSession(session.id, new Date(nowMs).toISOString()), true);
      } else {
        nowMs += 20;
      }
      await stream.waitForClosed();
      assert.equal(host.ledger.getAuthSessionByTokenHash(session.tokenHash)?.expiresAt, session.expiresAt);
      assert.equal((await apiJson(srv.url, 'GET', '/health', undefined, { cookie })).status, 401);
    });
  }

  test('recovery CLI --mint-enrollment-link prints a single-use link accepted by a running server', async t => {
    const ws = makeTempWorkspace(t);
    const scriptFile = path.join(ws.root, 'script.json');
    fs.writeFileSync(scriptFile, JSON.stringify({ steps: [] }));

    const child = spawn(process.execPath, [CLI, '--state-dir', ws.stateDir, '--cwd', ws.repo, '--scripted-model', scriptFile], {
      cwd: REPO_ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });

    const ready = await new Promise<{ url: string; publicOrigin: string; enrollmentUrl: string }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CLI timeout')), 20_000);
      const rl = createInterface({ input: child.stdout! });
      rl.on('line', (line) => {
        if (line.startsWith('READY ')) {
          clearTimeout(timer);
          resolve(JSON.parse(line.slice('READY '.length)));
        }
      });
    });

    const firstDevice = createVirtualAuthenticator('Original');
    await enrollViaHttp(ready.url, ready.enrollmentUrl, firstDevice, { origin: ready.publicOrigin });

    // Owner loses passkeys and runs recovery CLI as harness account.
    function mintLink(...args: string[]) {
      const result = spawnSync(process.execPath, [CLI, '--mint-enrollment-link', '--state-dir', ws.stateDir, ...args], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
      });
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stderr);
      const links = result.stdout.split('\n').filter(line => line.startsWith('ENROLLMENT_LINK '));
      assert.equal(links.length, 1, result.stdout);
      return { url: links[0]!.slice('ENROLLMENT_LINK '.length).trim(), output: result.stdout + result.stderr };
    }
    const { url: recoveryUrl, output } = mintLink();
    assert.ok(recoveryUrl.startsWith('/enroll?token='), recoveryUrl);
    assert.match(output, /NOTE:.*--port.*--public-origin/);

    const replacement = createVirtualAuthenticator('Replacement');
    const resolvedUrl = new URL(recoveryUrl, ready.url).toString();
    const recovered = await enrollViaHttp(ready.url, resolvedUrl, replacement, { origin: ready.publicOrigin });
    assert.equal((await apiJson(ready.url, 'GET', '/health', undefined, { cookie: recovered.cookie })).status, 200);
    await assert.rejects(enrollViaHttp(ready.url, resolvedUrl, replacement), /enroll\/options failed \(401\)/);

    const explicitOrigin = 'https://recovery.example.ts.net';
    const absoluteLink = new URL(mintLink('--public-origin', explicitOrigin).url);
    assert.equal(absoluteLink.origin, explicitOrigin);
    assert.equal(absoluteLink.pathname, '/enroll');
    assert.ok(absoluteLink.searchParams.get('token'));

    child.kill('SIGTERM');
    await new Promise<void>((resolve) => child.once('exit', () => resolve()));
  });

  test('SSE /events/stream delivers live events, replays via Last-Event-ID and ?afterSeq=, filters by ?ref=, and emits snapshot_required', async t => {
    const ws = makeTempWorkspace(t);
    const script: ScriptedModelSpec = {
      steps: [{ text: 'First answer.' }, { text: 'Second answer.' }, { text: 'Third answer.' }],
    };
    const host = await NeulHost.open({ stateDir: ws.stateDir, cwd: ws.repo, scriptedModel: script });
    t.after(() => host.close());
    const srv = await startHostServer(host, { port: 0, minRetainedSeq: 3 });
    t.after(() => srv.close());

    const auth = createVirtualAuthenticator('SSE Client');
    const enrolled = await enrollViaHttp(srv.url, srv.enrollmentUrl!, auth, { origin: srv.publicOrigin });

    // Trigger initial events before connecting SSE (seq 1..n).
    const c1 = await apiJson(srv.url, 'POST', '/commands', {
      id: randomUUID(),
      type: 'chat.message',
      payload: { prompt: 'Hello 1' },
    }, { cookie: enrolled.cookie });
    assert.equal(c1.status, 200);

    // Connect from scratch (afterSeq=0) and drain replay up to ready.
    const stream1 = await openSseStream(srv.url, '/events/stream', { cookie: enrolled.cookie });
    const seen1: number[] = [];
    for (;;) {
      const ev = await stream1.nextEvent();
      if (ev.event === 'ready') break;
      assert.equal(ev.event, 'message');
      seen1.push(Number(ev.id));
    }
    assert.ok(seen1.length >= 3);
    const seqAtReady = seen1[seen1.length - 1]!;

    // Trigger live event while connected.
    const liveEvent = host.ledger.appendEvent({ type: 'custom.live', ref: 'owner', data: { step: 'live-1' } });
    const receivedLive = await stream1.nextEvent();
    assert.equal(Number(receivedLive.id), liveEvent.seq);
    assert.equal(receivedLive.data.type, 'custom.live');
    stream1.close();

    // Disconnect and emit two more events while disconnected (one on chatRef, one on owner).
    const chatEv = host.ledger.appendEvent({ type: 'custom.chat', ref: host.session.chatRef, data: { n: 1 } });
    const ownerEv = host.ledger.appendEvent({ type: 'custom.owner', ref: 'owner', data: { n: 2 } });

    // Reconnect using Last-Event-ID header from liveEvent.seq: must replay exact missed events without duplicates.
    const stream2 = await openSseStream(srv.url, '/events/stream', {
      cookie: enrolled.cookie,
      'last-event-id': String(liveEvent.seq),
    });
    const replayed2: SseEvent[] = [];
    for (;;) {
      const ev = await stream2.nextEvent();
      if (ev.event === 'ready') {
        assert.equal(ev.data.latestSeq, ownerEv.seq);
        assert.equal(ev.data.replayed, 2);
        break;
      }
      replayed2.push(ev);
    }
    assert.deepEqual(replayed2.map(e => Number(e.id)), [chatEv.seq, ownerEv.seq]);
    stream2.close();

    // Reconnect using ?afterSeq= and ?ref=<chatRef> filter.
    const stream3 = await openSseStream(
      srv.url,
      `/events/stream?afterSeq=${seqAtReady}&ref=${encodeURIComponent(host.session.chatRef)}`,
      { cookie: enrolled.cookie },
    );
    const replayed3: SseEvent[] = [];
    for (;;) {
      const ev = await stream3.nextEvent();
      if (ev.event === 'ready') break;
      replayed3.push(ev);
    }
    assert.deepEqual(replayed3.map(e => e.data.type), ['custom.chat']);
    stream3.close();

    // Expired/out-of-range sequence triggers snapshot_required.
    const stream4 = await openSseStream(srv.url, '/events/stream?afterSeq=1', { cookie: enrolled.cookie });
    const firstEv = await stream4.nextEvent();
    assert.equal(firstEv.event, 'snapshot_required');
    assert.equal(firstEv.data.requestedAfterSeq, 1);
    assert.equal(firstEv.data.earliestSeq, 3);
    stream4.close();

    const stream5 = await openSseStream(srv.url, '/events/stream?afterSeq=99999', { cookie: enrolled.cookie });
    const futureEv = await stream5.nextEvent();
    assert.equal(futureEv.event, 'snapshot_required');
    stream5.close();
  });

  test('Settings API persists Git identity and rejects invalid updates', async t => {
    const { stateDir, repo } = makeTempWorkspace(t);
    const host = await NeulHost.open({ stateDir, cwd: repo });
    t.after(() => host.close());
    const srv = await startHostServer(host, { port: 0 });
    t.after(() => srv.close());
    const session = await enrollViaHttp(srv.url, srv.enrollmentUrl!, createVirtualAuthenticator('Git Identity Owner'));
    const headers = { cookie: session.cookie };

    const initial = await apiJson(srv.url, 'GET', '/api/settings', undefined, headers);
    assert.equal(initial.status, 200);
    const defaultIdentity = { name: 'Neul', email: 'neul@localhost' };
    assert.deepEqual(initial.body.gitIdentity, defaultIdentity);

    const identity = { name: 'Neul Projects', email: 'projects@example.test' };
    const updated = await apiJson(srv.url, 'PUT', '/api/settings/defaults', {
      defaultPrivacyTier: 'private',
      gitIdentity: { name: `  ${identity.name} `, email: ` ${identity.email}  ` },
    }, headers);
    assert.equal(updated.status, 200);
    assert.deepEqual(updated.body.settings.gitIdentity, identity);
    const persisted = fs.readFileSync(host.models.settingsPath, 'utf8');
    assert.deepEqual(JSON.parse(persisted).gitIdentity, identity);
    const recordedUpdates = () => host.ledger.listEvents({ type: 'settings.defaults.updated' }).map(event => event.data);
    const expectedUpdates = [{ defaultPrivacyTier: 'private', defaultModel: null, gitIdentity: identity }];
    assert.deepEqual(recordedUpdates(), expectedUpdates);

    for (const gitIdentity of [
      null,
      [],
      { name: identity.name },
      { ...identity, name: 123 },
      { ...identity, name: ' ' },
      { ...identity, email: '' },
      { ...identity, name: 'a'.repeat(129) },
      { ...identity, email: 'a'.repeat(255) },
      { ...identity, name: 'Name\nInjected' },
      { ...identity, email: `${identity.email}\n` },
      { ...identity, email: 'mail\u007f@example.test' },
      { ...identity, name: '<Name' },
      { ...identity, email: 'mail@example.test>' },
      { ...identity, name: ' -name' },
      { ...identity, email: '-mail@example.test' },
    ]) {
      const rejected = await apiJson(srv.url, 'PUT', '/api/settings/defaults', { gitIdentity }, headers);
      assert.equal(rejected.status, 400, JSON.stringify(gitIdentity));
      assert.equal(rejected.body.code, 'bad_request');
      assert.match(rejected.body.error, /gitIdentity/);
    }

    const current = await apiJson(srv.url, 'GET', '/api/settings', undefined, headers);
    assert.equal(current.status, 200);
    assert.deepEqual(current.body.gitIdentity, identity);
    assert.equal(fs.readFileSync(host.models.settingsPath, 'utf8'), persisted);
    assert.deepEqual(recordedUpdates(), expectedUpdates);

    for (const gitIdentity of [undefined, { name: 'Corrupt', email: null }]) {
      fs.writeFileSync(host.models.settingsPath, JSON.stringify({ ...JSON.parse(persisted), gitIdentity }));
      const recovered = await apiJson(srv.url, 'GET', '/api/settings', undefined, headers);
      assert.equal(recovered.status, 200);
      assert.deepEqual(recovered.body.gitIdentity, defaultIdentity);
      assert.equal(recovered.body.defaultPrivacyTier, 'private');
    }
  });

  test('Settings API manages real @earendil-works/pi-ai keys in secrets/, enforces classification & tier, and redacts secrets', async t => {
    // Part A: Real @earendil-works/pi-ai host with no scripted model and no configured provider keys.
    const wsReal = makeTempWorkspace(t, 'neul-real-ai-');
    const realHost = await NeulHost.open({ stateDir: wsReal.stateDir, cwd: wsReal.repo });
    t.after(() => realHost.close());
    const realSrv = await startHostServer(realHost, { port: 0 });
    t.after(() => realSrv.close());

    const authA = createVirtualAuthenticator('Real AI Owner');
    const sessA = await enrollViaHttp(realSrv.url, realSrv.enrollmentUrl!, authA, { origin: realSrv.publicOrigin });

    // No model configured -> command fails before any model call and explains Settings fix.
    const noModelRes = await apiJson(realSrv.url, 'POST', '/commands', {
      id: randomUUID(),
      type: 'chat.message',
      payload: { prompt: 'Hello' },
    }, { cookie: sessA.cookie });
    assert.equal(noModelRes.status, 200);
    assert.equal(noModelRes.body.command.status, 'failed');
    assert.equal(noModelRes.body.command.result.status, 'no_eligible_model');
    assert.equal(noModelRes.body.command.result.settingsPath, '/settings');
    assert.match(noModelRes.body.command.result.reason, /Settings/i);

    const initialSettings = await apiJson(realSrv.url, 'GET', '/api/settings', undefined, { cookie: sessA.cookie });
    assert.equal(initialSettings.status, 200);
    assert.deepEqual(initialSettings.body.eligibleModels, { public: [], private: [] });
    const anthropicBefore = initialSettings.body.providers.find((p: { id: string }) => p.id === 'anthropic');
    assert.ok(anthropicBefore, 'real built-in anthropic provider is present');
    assert.equal(anthropicBefore.hasApiKey, false);
    assert.equal(anthropicBefore.privacyTier, null);
    assert.ok(anthropicBefore.models.length > 0);

    // Configure real Anthropic API key as public first.
    const fakeAnthropicKey = 'sk-ant-real-key-secret-value-12345';
    const putPublic = await apiJson(realSrv.url, 'PUT', '/api/settings/providers/anthropic', {
      apiKey: fakeAnthropicKey,
      privacyTier: 'public',
    }, { cookie: sessA.cookie });
    assert.equal(putPublic.status, 200);
    assert.equal(putPublic.body.provider.hasApiKey, true);
    assert.equal(putPublic.body.provider.privacyTier, 'public');
    assert.deepEqual(putPublic.body.provider.eligibleFor, ['public']);
    assert.ok(!JSON.stringify(putPublic.body).includes(fakeAnthropicKey));

    // Secret file exists in secrets/ with mode 0600; settings.json and ledger never contain the key.
    const keyFile = path.join(realHost.statePaths.secretsDir, 'provider-anthropic-api-key');
    assert.equal(fs.readFileSync(keyFile, 'utf8'), fakeAnthropicKey);
    assert.equal(fs.statSync(keyFile).mode & 0o777, 0o600);
    assert.ok(!fs.readFileSync(realHost.models.settingsPath, 'utf8').includes(fakeAnthropicKey));
    const eventsJson = JSON.stringify((await apiJson(realSrv.url, 'GET', '/events', undefined, { cookie: sessA.cookie })).body);
    assert.ok(!eventsJson.includes(fakeAnthropicKey));

    // @earendil-works/pi-ai Models resolves the stored credential cleanly (without env fallback).
    const authCheck = await realHost.models.models.checkAuth('anthropic');
    assert.deepEqual(authCheck, { type: 'api_key', source: 'stored credential' });

    // Tier enforcement: public-only provider qualifies for public, NOT private.
    const pubResolution = await realHost.models.resolveModelForTier('public');
    assert.equal(pubResolution.ok, true);
    const privResolution = await realHost.models.resolveModelForTier('private');
    assert.equal(privResolution.ok, false);
    if (!privResolution.ok) assert.equal(privResolution.code, 'under_tier_model');

    // Reclassify to private -> now eligible for both public and private.
    const putPrivate = await apiJson(realSrv.url, 'PUT', '/api/settings/providers/anthropic', {
      privacyTier: 'private',
    }, { cookie: sessA.cookie });
    assert.equal(putPrivate.status, 200);
    assert.deepEqual(putPrivate.body.provider.eligibleFor, ['public', 'private']);
    assert.equal((await realHost.models.resolveModelForTier('private')).ok, true);

    // Delete provider key -> removes file and clears checkAuth.
    const delKey = await apiJson(realSrv.url, 'DELETE', '/api/settings/providers/anthropic/key', undefined, { cookie: sessA.cookie });
    assert.equal(delKey.status, 200);
    assert.equal(delKey.body.provider.hasApiKey, false);
    assert.equal(fs.existsSync(keyFile), false);
    assert.equal(await realHost.models.models.checkAuth('anthropic'), undefined);

    // Part B: Scripted faux host with autoClassifyFaux: false + secret redaction across bash/read/artifacts.
    const wsFaux = makeTempWorkspace(t, 'neul-faux-redaction-');
    const SECRET_RAW = 'ghp_SuperSecretTokenXYZ987';
    const SECRET_B64 = Buffer.from(SECRET_RAW, 'utf8').toString('base64');
    const SECRET_PCT = encodeURIComponent(SECRET_RAW + '&x=1');
    fs.writeFileSync(path.join(wsFaux.repo, 'leak.txt'), `token=${SECRET_RAW}\nb64=${SECRET_B64}\npct=${SECRET_PCT}\n`);

    const fauxHost = await NeulHost.open({
      stateDir: wsFaux.stateDir,
      cwd: wsFaux.repo,
      autoClassifyFaux: false,
      scriptedModel: {
        steps: [
          {
            text: 'Checking tools.',
            toolCalls: [
              { id: 'r1', name: 'read', arguments: { path: 'leak.txt' } },
              {
                id: 'b1',
                name: 'bash',
                arguments: {
                  command: `printf 'raw=%s\\nb64=%s\\npct=%s\\n' '${SECRET_RAW}' '${SECRET_B64}' '${SECRET_PCT}' && seq 1 2500`,
                },
              },
            ],
          },
          { text: 'Checked cleanly.' },
        ],
      },
    });
    t.after(() => fauxHost.close());
    const fauxSrv = await startHostServer(fauxHost, { port: 0 });
    t.after(() => fauxSrv.close());

    const authB = createVirtualAuthenticator('Faux Owner');
    const sessB = await enrollViaHttp(fauxSrv.url, fauxSrv.enrollmentUrl!, authB, { origin: fauxSrv.publicOrigin });

    // Add scoped secrets via Settings API (ensure neither value leaks into API response or events).
    const putSec1 = await apiJson(fauxSrv.url, 'PUT', '/api/settings/secrets/gh-token', {
      value: SECRET_RAW,
      description: 'GitHub PAT',
      scope: 'owner',
    }, { cookie: sessB.cookie });
    assert.equal(putSec1.status, 200);
    assert.equal(putSec1.body.secret.name, 'gh-token');
    assert.ok(!JSON.stringify(putSec1.body).includes(SECRET_RAW));

    const putSec2 = await apiJson(fauxSrv.url, 'PUT', '/api/settings/secrets/url-token', {
      value: `${SECRET_RAW}&x=1`,
      description: 'URL encoded token',
      scope: 'owner',
    }, { cookie: sessB.cookie });
    assert.equal(putSec2.status, 200);

    // Initially faux is unclassified -> command fails without calling scripted model.
    const blockedCmd = await apiJson(fauxSrv.url, 'POST', '/commands', {
      id: randomUUID(),
      type: 'chat.message',
      payload: { prompt: 'Run before classifying' },
    }, { cookie: sessB.cookie });
    assert.equal(blockedCmd.body.command.status, 'failed');
    assert.equal(blockedCmd.body.command.result.code, 'unclassified_model');
    assert.equal(fauxHost.inProcessModelCalls, 0);

    // Classify faux as public -> now scripted model executes.
    const classifyFaux = await apiJson(fauxSrv.url, 'PUT', '/api/settings/providers/faux', {
      privacyTier: 'public',
    }, { cookie: sessB.cookie });
    assert.equal(classifyFaux.status, 200);
    assert.deepEqual(classifyFaux.body.provider.eligibleFor, ['public']);

    const runCmd = await apiJson(fauxSrv.url, 'POST', '/commands', {
      id: randomUUID(),
      type: 'chat.message',
      payload: { prompt: 'Inspect output' },
    }, { cookie: sessB.cookie });
    assert.equal(runCmd.status, 200);
    assert.equal(runCmd.body.command.status, 'completed');
    assert.equal(fauxHost.inProcessModelCalls, 2);

    const serializedReply = JSON.stringify(runCmd.body);
    assert.ok(!serializedReply.includes(SECRET_RAW), 'raw secret must be redacted');
    assert.ok(!serializedReply.includes(SECRET_B64), 'base64 secret must be redacted');
    assert.ok(!serializedReply.includes(SECRET_PCT), 'percent-encoded secret must be redacted');

    const bashResult = runCmd.body.command.result.toolResults.find((r: { toolName: string }) => r.toolName === 'bash');
    assert.ok(bashResult?.artifactRefs?.[0], 'large bash output produced an artifact');
    const artifactRes = await apiJson(
      fauxSrv.url,
      'GET',
      `/refs/${encodeURIComponent(bashResult.artifactRefs[0])}`,
      undefined,
      {
        cookie: sessB.cookie,
        'x-caller-scope': fauxHost.session.chatRef,
        'x-caller-tier': 'private',
      },
    );
    assert.equal(artifactRes.status, 200);
    assert.ok(artifactRes.body.excerpt.content.includes('[REDACTED_SECRET]'));
    assert.ok(!artifactRes.body.excerpt.content.includes(SECRET_RAW));
    assert.ok(!artifactRes.body.excerpt.content.includes(SECRET_B64));
  });
});
