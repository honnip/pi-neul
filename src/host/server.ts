import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import {
  type AuthSessionRecord,
  type EventRecord,
  type GitIdentity,
  CommandConflictError,
  VersionConflictError,
  DecisionConflictError,
  RefAccessDeniedError,
  isPrivacyTier,
  parseRef,
} from '../kernel/index.ts';
import { AuthError, buildClearSessionCookie, resolvePublicOrigin } from './auth.ts';
import { SettingsError } from './models.ts';
import { InvalidDecisionActionError, type NeulHost } from './runtime.ts';
import {
  isAppPagePath,
  isStaticWebAssetPath,
  sendAppHtml,
  sendEnrollmentRequiredHtml,
  tryServeWebAsset,
  wantsHtmlResponse,
} from './web-assets.ts';

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}
class BadRequest extends Error {}

const PASSKEY_AUTH_DISABLED = {
  error: 'Passkey authentication is disabled (--insecure-no-auth).',
  code: 'auth_disabled',
};

async function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  if (request.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
    throw new HttpError(415, 'Expected application/json');
  }
  let bytes = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > 1024 * 1024) {
      request.resume();
      throw new HttpError(413, 'Request body exceeds 1 MiB');
    }
    chunks.push(Buffer.from(chunk));
  }
  let body: unknown;
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new BadRequest('Invalid JSON'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new BadRequest('Expected a JSON object');
  return body as Record<string, unknown>;
}

async function readOptionalBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const hasContentType = request.headers['content-type'] !== undefined;
  const contentLength = request.headers['content-length'];
  const hasTransferEncoding = request.headers['transfer-encoding'] !== undefined;
  if (!hasContentType && (contentLength === undefined || contentLength === '0') && !hasTransferEncoding) {
    return {};
  }
  return readBody(request);
}

function requiredString(value: unknown, name: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new BadRequest('Expected a non-empty ' + name);
  return name === 'id' || name === 'scope' ? value.trim() : value;
}

function requiredObject(value: unknown, name: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new BadRequest('Expected an object for ' + name);
  }
  return value as Record<string, unknown>;
}

function safeSession(session: AuthSessionRecord) {
  return {
    id: session.id,
    credentialId: session.credentialId,
    createdAt: session.createdAt,
    lastSeenAt: session.lastSeenAt,
    expiresAt: session.expiresAt,
    absoluteExpiresAt: session.absoluteExpiresAt,
    reauthenticatedAt: session.reauthenticatedAt,
  };
}

function makeInsecureNoAuthSession(): AuthSessionRecord {
  const nowMs = Date.now();
  const iso = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + 24 * 60 * 60 * 1000).toISOString();
  return {
    id: 'insecure-no-auth',
    tokenHash: '',
    credentialId: 'insecure-no-auth',
    createdAt: iso,
    lastSeenAt: iso,
    expiresAt,
    absoluteExpiresAt: expiresAt,
    reauthenticatedAt: iso,
    revokedAt: null,
  };
}

function parseAfterSeq(req: IncomingMessage, url: URL): number {
  const rawHeader = req.headers['last-event-id'];
  if (rawHeader !== undefined) {
    const headerVal = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
    if (typeof headerVal === 'string' && headerVal.trim() !== '') {
      const parsed = Number(headerVal.trim());
      if (!Number.isSafeInteger(parsed) || parsed < 0) throw new BadRequest('Invalid Last-Event-ID');
      return parsed;
    }
  }
  const rawQuery = url.searchParams.get('afterSeq');
  if (rawQuery === null || rawQuery === '') return 0;
  const parsed = Number(rawQuery);
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new BadRequest('Invalid afterSeq');
  return parsed;
}

export interface HostServerOptions {
  readonly host?: string;
  readonly port?: number;
  readonly publicOrigin?: string;
  readonly insecureNoAuth?: boolean;
  readonly sseKeepaliveMs?: number;
  readonly minRetainedSeq?: number;
}

export async function startHostServer(host: NeulHost, options: HostServerOptions = {}) {
  const hostname = options.host ?? '127.0.0.1';
  const insecureNoAuth = Boolean(options.insecureNoAuth);
  if (hostname !== '127.0.0.1') {
    throw new Error('Neul only binds to loopback HTTP (127.0.0.1)');
  }
  if (options.publicOrigin !== undefined) {
    const pre = resolvePublicOrigin(options.publicOrigin, options.port ?? 3000);
    if (insecureNoAuth && pre.rpID !== 'localhost') {
      throw new AuthError(400, 'invalid_public_origin', '--insecure-no-auth can only be used with local loopback (localhost) origin.');
    }
  }

  const sseClients = new Map<ServerResponse, { sessionId: string; cleanup: () => void }>();
  host.auth.setOnSessionsRevoked((sessionIds) => {
    const revoked = new Set(sessionIds);
    for (const [res, client] of [...sseClients]) {
      if (revoked.has(client.sessionId)) {
        client.cleanup();
        if (!res.writableEnded) res.end();
      }
    }
  });

  let originConfig!: ReturnType<typeof resolvePublicOrigin>;

  const server = createServer(async (req, res) => {
    function send(status: number, value: unknown) {
      if (res.headersSent) return;
      res.writeHead(status, { 'content-type': 'application/json', 'x-content-type-options': 'nosniff' });
      res.end(JSON.stringify(value));
    }
    try {
      const hostHeader = req.headers.host ?? '';
      if (!originConfig.allowedHosts.has(hostHeader)) {
        return send(403, { error: 'Forbidden host', code: 'forbidden_origin' });
      }
      if (req.headers.origin !== undefined && !originConfig.allowedRequestOrigins.has(req.headers.origin)) {
        return send(403, { error: 'Forbidden origin', code: 'forbidden_origin' });
      }
      if (req.headers['sec-fetch-site'] === 'cross-site') {
        return send(403, { error: 'Forbidden cross-site request', code: 'forbidden_origin' });
      }

      const url = new URL(req.url ?? '/', originConfig.primaryOrigin);
      const method = req.method ?? 'GET';
      if (method === 'GET' && isStaticWebAssetPath(url.pathname)) {
        if (!tryServeWebAsset(url.pathname, res)) send(404, { error: 'Route not found' });
        return;
      }
      const parts = url.pathname.slice(1).split('/').map(decodeURIComponent);
      const [route, key, id] = parts;

      const enrolled = host.auth.hasEnrolledPasskeys();
      const isEnrollGet = method === 'GET' && url.pathname === '/enroll';
      const isEnrollOptions = method === 'POST' && url.pathname === '/api/auth/enroll/options';
      const isEnrollVerify = method === 'POST' && url.pathname === '/api/auth/enroll/verify';

      if (isEnrollGet) {
        if (insecureNoAuth) {
          if (wantsHtmlResponse(req)) {
            res.writeHead(302, { location: '/', 'cache-control': 'no-store' });
            res.end();
            return;
          }
          return send(200, { ok: true, mode: 'disabled', enrolled: true, validToken: false });
        }
        if (wantsHtmlResponse(req)) return sendAppHtml(res, 200, 'enroll');
        const token = url.searchParams.get('token') ?? '';
        return send(200, {
          ok: true,
          mode: 'enroll',
          enrolled,
          validToken: host.auth.isValidEnrollmentToken(token),
        });
      }
      if (isEnrollOptions) {
        if (insecureNoAuth) return send(400, PASSKEY_AUTH_DISABLED);
        const body = await readBody(req);
        const token = requiredString(body.token, 'token');
        return send(200, await host.auth.beginEnrollment(token, originConfig));
      }
      if (isEnrollVerify) {
        if (insecureNoAuth) return send(400, PASSKEY_AUTH_DISABLED);
        const body = await readBody(req);
        const token = requiredString(body.token, 'token');
        const challengeId = requiredString(body.challengeId, 'challengeId');
        const response = requiredObject(body.response, 'response');
        if (body.label !== undefined && typeof body.label !== 'string') throw new BadRequest('Invalid label');
        const result = await host.auth.finishEnrollment({
          token,
          challengeId,
          response: response as unknown as Parameters<typeof host.auth.finishEnrollment>[0]['response'],
          ...(body.label !== undefined ? { label: body.label } : {}),
        }, originConfig);
        res.setHeader('Set-Cookie', result.cookieHeader);
        return send(200, { ok: true, passkey: result.passkey, session: safeSession(result.session) });
      }

      const isAppHtml = method === 'GET' && isAppPagePath(url.pathname) && wantsHtmlResponse(req);
      if (!enrolled && !insecureNoAuth) {
        if (isAppHtml) return sendEnrollmentRequiredHtml(res);
        return send(401, { error: 'Passkey enrollment required', code: 'enrollment_required' });
      }
      if (isAppHtml) return sendAppHtml(res, 200, 'app');

      if (method === 'GET' && url.pathname === '/api/auth/status') {
        if (insecureNoAuth) {
          return send(200, {
            enrolled: true,
            authenticated: true,
            authDisabled: true,
            session: safeSession(makeInsecureNoAuthSession()),
          });
        }
        const activeSession = host.auth.authenticateRequest(req.headers.cookie);
        return send(200, {
          enrolled: true,
          authenticated: Boolean(activeSession),
          ...(activeSession ? { session: safeSession(activeSession) } : {}),
        });
      }
      if (method === 'POST' && url.pathname === '/api/auth/login/options') {
        if (insecureNoAuth) return send(400, PASSKEY_AUTH_DISABLED);
        await readOptionalBody(req);
        return send(200, await host.auth.beginLogin(originConfig));
      }
      if (method === 'POST' && url.pathname === '/api/auth/login/verify') {
        if (insecureNoAuth) return send(400, PASSKEY_AUTH_DISABLED);
        const body = await readBody(req);
        const challengeId = requiredString(body.challengeId, 'challengeId');
        const response = requiredObject(body.response, 'response');
        const result = await host.auth.finishLogin({
          challengeId,
          response: response as unknown as Parameters<typeof host.auth.finishLogin>[0]['response'],
        }, originConfig);
        res.setHeader('Set-Cookie', result.cookieHeader);
        return send(200, { ok: true, passkey: result.passkey, session: safeSession(result.session) });
      }

      // Authenticated session gate.
      const session = insecureNoAuth ? makeInsecureNoAuthSession() : host.auth.authenticateRequest(req.headers.cookie);
      if (!session) {
        return send(401, { error: 'Authentication required', code: 'auth_required' });
      }

      // Authenticated Auth endpoints.
      if (method === 'POST' && url.pathname === '/api/auth/logout') {
        if (insecureNoAuth) return send(400, PASSKEY_AUTH_DISABLED);
        await readOptionalBody(req);
        const { cookieHeader } = host.auth.logout(session, originConfig);
        res.setHeader('Set-Cookie', cookieHeader);
        res.setHeader('x-content-type-options', 'nosniff');
        return send(200, { ok: true });
      }
      if (method === 'POST' && url.pathname === '/api/auth/reauth/options') {
        if (insecureNoAuth) return send(400, PASSKEY_AUTH_DISABLED);
        await readOptionalBody(req);
        return send(200, await host.auth.beginReauth(session, originConfig));
      }
      if (method === 'POST' && url.pathname === '/api/auth/reauth/verify') {
        if (insecureNoAuth) return send(400, PASSKEY_AUTH_DISABLED);
        const body = await readBody(req);
        const challengeId = requiredString(body.challengeId, 'challengeId');
        const response = requiredObject(body.response, 'response');
        const result = await host.auth.finishReauth(session, {
          challengeId,
          response: response as unknown as Parameters<typeof host.auth.finishReauth>[1]['response'],
        }, originConfig);
        return send(200, { ok: true, reauthenticatedAt: result.reauthenticatedAt, session: safeSession(result.session) });
      }
      if (method === 'POST' && url.pathname === '/api/auth/enrollment-links') {
        if (insecureNoAuth) return send(400, PASSKEY_AUTH_DISABLED);
        const body = await readOptionalBody(req);
        if (body.label !== undefined && typeof body.label !== 'string') throw new BadRequest('Invalid label');
        if (body.ttlMs !== undefined && typeof body.ttlMs !== 'number') throw new BadRequest('Invalid ttlMs');
        return send(200, host.auth.createDeviceEnrollmentLink(session, originConfig.primaryOrigin, {
          ...(body.label !== undefined ? { label: body.label } : {}),
          ...(body.ttlMs !== undefined ? { ttlMs: body.ttlMs } : {}),
        }));
      }
      if (method === 'GET' && url.pathname === '/api/auth/passkeys') {
        return send(200, { passkeys: host.auth.listActivePasskeys(insecureNoAuth ? undefined : session.credentialId) });
      }
      if (
        parts[0] === 'api' &&
        parts[1] === 'auth' &&
        parts[2] === 'passkeys' &&
        ((method === 'DELETE' && parts.length === 4) || (method === 'POST' && parts.length === 5 && parts[4] === 'revoke'))
      ) {
        if (insecureNoAuth) return send(400, PASSKEY_AUTH_DISABLED);
        if (method === 'POST') await readOptionalBody(req);
        const passkeyId = parts[3]!;
        const result = host.auth.revokePasskey(session, passkeyId);
        if (result.selfRevoked) {
          res.setHeader('Set-Cookie', buildClearSessionCookie(originConfig.secureCookie));
        }
        return send(200, result);
      }

      // Authenticated Settings & Secrets endpoints.
      if (method === 'GET' && url.pathname === '/api/settings') {
        return send(200, await host.models.getSettingsView());
      }
      if (method === 'PUT' && parts[0] === 'api' && parts[1] === 'settings' && parts[2] === 'providers' && parts.length === 4) {
        const body = await readBody(req);
        const provider = await host.models.configureProvider(parts[3]!, {
          ...(Object.hasOwn(body, 'apiKey') ? { apiKey: body.apiKey as string | null } : {}),
          ...(Object.hasOwn(body, 'privacyTier') ? { privacyTier: body.privacyTier as 'public' | 'private' | null } : {}),
          ...(Object.hasOwn(body, 'enabled') ? { enabled: body.enabled as boolean } : {}),
        });
        return send(200, { provider });
      }
      if (
        method === 'DELETE' &&
        parts[0] === 'api' &&
        parts[1] === 'settings' &&
        parts[2] === 'providers' &&
        parts.length === 5 &&
        parts[4] === 'key'
      ) {
        const provider = await host.models.deleteProviderKey(parts[3]!);
        return send(200, { provider });
      }
      if (method === 'PUT' && url.pathname === '/api/settings/defaults') {
        const body = await readBody(req);
        const settings = host.models.updateDefaults({
          ...(Object.hasOwn(body, 'defaultPrivacyTier') ? { defaultPrivacyTier: body.defaultPrivacyTier as 'public' | 'private' } : {}),
          ...(Object.hasOwn(body, 'defaultModel') ? { defaultModel: body.defaultModel as { provider: string; modelId: string } | null } : {}),
          ...(Object.hasOwn(body, 'gitIdentity') ? { gitIdentity: body.gitIdentity as GitIdentity } : {}),
        });
        return send(200, { settings });
      }
      if (method === 'GET' && url.pathname === '/api/settings/secrets') {
        return send(200, { secrets: host.secrets.listSecrets() });
      }
      if (method === 'PUT' && parts[0] === 'api' && parts[1] === 'settings' && parts[2] === 'secrets' && parts.length === 4) {
        const name = parts[3]!;
        const body = await readBody(req);
        if (typeof body.value !== 'string' || body.value.length === 0) {
          throw new BadRequest('Expected a non-empty string value');
        }
        if (body.description !== undefined && typeof body.description !== 'string') throw new BadRequest('Invalid description');
        if (body.scope !== undefined && typeof body.scope !== 'string') throw new BadRequest('Invalid scope');
        const secret = host.secrets.setSecret(name, body.value, {
          ...(body.description !== undefined ? { description: body.description } : {}),
          ...(body.scope !== undefined ? { scope: body.scope } : {}),
        });
        host.ledger.appendEvent({
          type: 'settings.secret.updated',
          ref: 'owner',
          commandId: null,
          data: { name: secret.name, scope: secret.scope },
        });
        return send(200, { secret });
      }
      if (method === 'DELETE' && parts[0] === 'api' && parts[1] === 'settings' && parts[2] === 'secrets' && parts.length === 4) {
        const name = parts[3]!;
        const deleted = host.secrets.deleteSecret(name);
        if (!deleted) {
          return send(404, { error: `Secret not found: ${name}`, code: 'secret_not_found' });
        }
        host.ledger.appendEvent({
          type: 'settings.secret.deleted',
          ref: 'owner',
          commandId: null,
          data: { name },
        });
        return send(200, { deleted: true, name });
      }

      // Authenticated SSE Event Stream with sequence replay.
      if (method === 'GET' && url.pathname === '/events/stream') {
        const afterSeq = parseAfterSeq(req, url);
        const refParam = url.searchParams.get('ref');
        const refFilter = refParam !== null && refParam !== '' ? refParam : undefined;
        if (refFilter !== undefined && refFilter !== 'owner' && parseRef(refFilter) === undefined) {
          throw new BadRequest('Invalid ref filter');
        }

        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          'connection': 'keep-alive',
          'x-accel-buffering': 'no',
        });
        res.flushHeaders();

        let replaying = true;
        let lastSentSeq = afterSeq;
        let replayed = 0;
        const buffer: EventRecord[] = [];
        const writeEvent = (ev: EventRecord) => {
          if (res.writableEnded) return;
          if (refFilter !== undefined && ev.ref !== refFilter) return;
          if (ev.seq <= lastSentSeq) return;
          lastSentSeq = ev.seq;
          res.write(`id: ${ev.seq}\ndata: ${JSON.stringify(ev)}\n\n`);
        };
        const unsubscribe = host.ledger.onEvent((ev) => {
          if (replaying) buffer.push(ev);
          else writeEvent(ev);
        });

        let cleaned = false;
        let keepalive: ReturnType<typeof setInterval> | undefined;
        const cleanup = () => {
          if (cleaned) return;
          cleaned = true;
          if (keepalive !== undefined) clearInterval(keepalive);
          unsubscribe();
          sseClients.delete(res);
          if (!res.writableEnded) res.end();
        };
        sseClients.set(res, { sessionId: session.id, cleanup });
        req.once('close', cleanup);
        res.once('close', cleanup);

        const bounds = host.ledger.getEventSequenceBounds();
        const minRetained = options.minRetainedSeq ?? bounds.earliestSeq;
        const staleOrFuture =
          afterSeq > bounds.latestSeq ||
          (options.minRetainedSeq !== undefined && afterSeq > 0 && afterSeq < options.minRetainedSeq) ||
          (bounds.earliestSeq !== null && afterSeq > 0 && afterSeq + 1 < bounds.earliestSeq);
        if (staleOrFuture && !res.writableEnded) {
          res.write(
            `event: snapshot_required\ndata: ${JSON.stringify({
              requestedAfterSeq: afterSeq,
              earliestSeq: minRetained,
              latestSeq: bounds.latestSeq,
            })}\n\n`,
          );
        }

        let cursor = afterSeq;
        for (;;) {
          const batch = host.ledger.listEvents({
            afterSeq: cursor,
            ...(refFilter !== undefined ? { ref: refFilter } : {}),
            limit: 500,
          });
          if (batch.length === 0) break;
          for (const ev of batch) {
            cursor = ev.seq;
            if (ev.seq > lastSentSeq) {
              writeEvent(ev);
              replayed++;
            }
          }
          if (batch.length < 500) break;
        }
        replaying = false;
        for (const ev of buffer) {
          if (ev.seq > lastSentSeq) {
            writeEvent(ev);
            replayed++;
          }
        }
        buffer.length = 0;
        if (!res.writableEnded) {
          res.write(`event: ready\ndata: ${JSON.stringify({ latestSeq: lastSentSeq, replayed })}\n\n`);
        }

        keepalive = setInterval(() => {
          if (!res.writableEnded) res.write(': keepalive\n\n');
        }, options.sseKeepaliveMs ?? 15_000);
        keepalive.unref();
        return;
      }

      // Stage 2B Projects, Chats, Tasks & Notifications APIs.
      if (parts[0] === 'api' && parts[1] === 'projects') {
        if (parts.length === 2) {
          if (method === 'GET') return send(200, { projects: host.listProjects() });
          if (method === 'POST') {
            const body = await readBody(req);
            const name = requiredString(body.name, 'name');
            const sourceType = requiredString(body.sourceType, 'sourceType');
            if (!['empty', 'git_url', 'server_path'].includes(sourceType)) {
              throw new BadRequest('Invalid sourceType');
            }
            if (body.privacyTier !== undefined && !isPrivacyTier(body.privacyTier)) {
              throw new BadRequest('Invalid privacyTier');
            }
            if (body.deliveryMode !== undefined && body.deliveryMode !== 'local_merge' && body.deliveryMode !== 'pr') {
              throw new BadRequest('Invalid deliveryMode');
            }
            try {
              const project = await host.registerProject({
                name,
                sourceType: sourceType as 'empty' | 'git_url' | 'server_path',
                ...(typeof body.slug === 'string' && body.slug ? { slug: body.slug } : {}),
                ...(typeof body.sourceUri === 'string' ? { sourceUri: body.sourceUri } : {}),
                ...(typeof body.credentialSecretName === 'string' && body.credentialSecretName
                  ? { credentialSecretName: body.credentialSecretName }
                  : {}),
                ...(body.privacyTier ? { privacyTier: body.privacyTier } : {}),
                ...(body.deliveryMode ? { deliveryMode: body.deliveryMode } : {}),
                ...(typeof body.defaultBranch === 'string' && body.defaultBranch
                  ? { defaultBranch: body.defaultBranch }
                  : {}),
              });
              return send(201, { project });
            } catch (error) {
              throw new BadRequest(error instanceof Error ? error.message : String(error));
            }
          }
        } else if (parts.length === 3 && method === 'GET') {
          const project = host.getProject(parts[2]!);
          if (!project) return send(404, { error: `Unknown project: ${parts[2]!}` });
          return send(200, { project });
        } else if (parts.length === 4 && parts[3] === 'sync' && method === 'POST') {
          await readOptionalBody(req);
          const existing = host.getProject(parts[2]!);
          if (!existing) return send(404, { error: `Unknown project: ${parts[2]!}` });
          const project = await host.syncProject(parts[2]!);
          return send(200, { project });
        }
      }

      if (parts[0] === 'api' && parts[1] === 'chats') {
        if (parts.length === 2) {
          if (method === 'GET') {
            const includeArchived = url.searchParams.get('archived') === '1';
            return send(200, { chats: host.listChats({ includeArchived }) });
          }
          if (method === 'POST') {
            const body = await readOptionalBody(req);
            if (body.privacyTier !== undefined && !isPrivacyTier(body.privacyTier)) {
              throw new BadRequest('Invalid privacyTier');
            }
            const chat = await host.createChat({
              ...(typeof body.title === 'string' ? { title: body.title } : {}),
              ...(body.privacyTier ? { privacyTier: body.privacyTier } : {}),
            });
            return send(201, { chat });
          }
        } else if (parts.length === 3) {
          const chatRef = parts[2]!;
          if (method === 'GET') {
            const chat = host.getChat(chatRef);
            if (!chat) return send(404, { error: `Unknown chat: ${chatRef}` });
            return send(200, { chat });
          }
          if (method === 'PATCH') {
            if (!host.getChat(chatRef)) return send(404, { error: `Unknown chat: ${chatRef}` });
            const body = await readBody(req);
            const chat = await host.updateChat(chatRef, {
              ...(typeof body.title === 'string' ? { title: body.title } : {}),
              ...(typeof body.archived === 'boolean' ? { archived: body.archived } : {}),
            });
            return send(200, { chat });
          }
        } else if (parts.length === 4 && parts[3] === 'tier' && method === 'POST') {
          const chatRef = parts[2]!;
          if (!host.getChat(chatRef)) return send(404, { error: `Unknown chat: ${chatRef}` });
          const body = await readBody(req);
          if (!isPrivacyTier(body.privacyTier)) throw new BadRequest('Invalid privacyTier');
          try {
            const chat = await host.raiseChatPrivacyTier(chatRef, body.privacyTier);
            return send(200, { chat });
          } catch (error) {
            throw new BadRequest(error instanceof Error ? error.message : String(error));
          }
        } else if (parts.length === 4 && parts[3] === 'messages') {
          const chatRef = parts[2]!;
          if (!host.getChat(chatRef)) return send(404, { error: `Unknown chat: ${chatRef}` });
          if (method === 'GET') {
            return send(200, await host.listChatEntries(chatRef));
          }
          if (method === 'POST') {
            const body = await readBody(req);
            const content = requiredString(body.content, 'content');
            const mode = body.mode === 'steer' ? 'steer' : 'queue';
            if (body.mode !== undefined && body.mode !== 'queue' && body.mode !== 'steer') {
              throw new BadRequest('Invalid mode');
            }
            const result = await host.sendChatMessage(chatRef, {
              content,
              mode,
              ...(typeof body.targetTurnRef === 'string' && body.targetTurnRef ? { targetTurnRef: body.targetTurnRef } : {}),
              ...(typeof body.clientRequestId === 'string' && body.clientRequestId
                ? { clientRequestId: body.clientRequestId }
                : {}),
              ...(body.wait === true ? { wait: true } : {}),
            });
            return send(200, result);
          }
        } else if (parts.length === 5 && parts[3] === 'instructions' && method === 'DELETE') {
          const chatRef = parts[2]!;
          const instRef = parts[4]!;
          const cancelled = await host.cancelChatInstruction(chatRef, instRef);
          if (!cancelled) {
            return send(404, { error: `Queued instruction not found or not cancellable: ${instRef}` });
          }
          return send(200, { instruction: cancelled });
        }
      }

      if (parts[0] === 'api' && parts[1] === 'tasks') {
        if (parts.length === 2) {
          if (method === 'GET') {
            const projectRef = url.searchParams.get('projectRef') ?? undefined;
            const status = (url.searchParams.get('status') ?? undefined) as
              | 'queued'
              | 'running'
              | 'waiting_owner'
              | 'paused'
              | 'completed'
              | 'failed'
              | 'cancelled'
              | undefined;
            const originChatRef = url.searchParams.get('originChatRef') ?? undefined;
            return send(200, {
              tasks: host.listTasks({
                ...(projectRef ? { projectRef } : {}),
                ...(status ? { status } : {}),
                ...(originChatRef ? { originChatRef } : {}),
              }),
            });
          }
          if (method === 'POST') {
            const body = await readBody(req);
            const projectRef = requiredString(body.projectRef, 'projectRef');
            const title = requiredString(body.title, 'title');
            const prompt = requiredString(body.prompt, 'prompt');
            const originKind = body.originKind === 'chat' ? 'chat' : 'board';
            if (body.originKind !== undefined && body.originKind !== 'board' && body.originKind !== 'chat') {
              throw new BadRequest('Invalid originKind');
            }
            try {
              const result = await host.createTask({
                projectRef,
                title,
                prompt,
                originKind,
                ...(typeof body.originChatRef === 'string' && body.originChatRef ? { originChatRef: body.originChatRef } : {}),
                confirmTierEscalation: body.confirmTierEscalation === true,
                allowDuplicate: body.allowDuplicate === true,
                ...(body.autoStart === false ? { autoStart: false } : {}),
                ...(body.wait === true ? { wait: true } : {}),
              });
              return send(result.kind === 'created' ? 201 : 200, result);
            } catch (error) {
              throw new BadRequest(error instanceof Error ? error.message : String(error));
            }
          }
        } else if (parts.length === 3 && method === 'GET') {
          const taskRef = parts[2]!;
          const task = host.getTask(taskRef);
          if (!task) return send(404, { error: `Unknown task: ${taskRef}` });
          return send(200, {
            task,
            activity: host.getTaskActivity(taskRef),
            instructions: host.ledger.listInstructions(taskRef),
          });
        } else if (parts.length === 4) {
          const taskRef = parts[2]!;
          const subroute = parts[3]!;
          const task = host.getTask(taskRef);
          if (!task) return send(404, { error: `Unknown task: ${taskRef}` });
          if (subroute === 'diff' && method === 'GET') {
            return send(200, { diff: await host.getTaskDiff(taskRef, { includePatch: true }) });
          }
          if (subroute === 'patch' && method === 'GET') {
            const diff = await host.getTaskDiff(taskRef, { includePatch: true });
            if (res.headersSent) return;
            res.writeHead(200, {
              'content-type': 'text/plain; charset=utf-8',
              'x-content-type-options': 'nosniff',
              'content-disposition': 'attachment; filename="task.patch"',
            });
            res.end(diff.patch);
            return;
          }
          if (subroute === 'instruct' && method === 'POST') {
            const body = await readBody(req);
            const message = requiredString(body.message, 'message');
            const mode = body.mode === 'steer' ? 'steer' : 'queue';
            const result = await host.instructTask(taskRef, {
              mode,
              message,
              ...(typeof body.targetTurnRef === 'string' ? { targetTurnRef: body.targetTurnRef } : {}),
            });
            return send(result.ok ? 200 : 400, result);
          }
          if (subroute === 'pause' && method === 'POST') {
            await readOptionalBody(req);
            return send(200, { task: await host.pauseTask(taskRef) });
          }
          if (subroute === 'resume' && method === 'POST') {
            const body = await readOptionalBody(req);
            return send(
              200,
              {
                task: await host.resumeTask(taskRef, {
                  ...(typeof body.message === 'string' ? { message: body.message } : {}),
                  ...(body.wait === true ? { wait: true } : {}),
                }),
              },
            );
          }
          if (subroute === 'complete' && method === 'POST') {
            const body = await readOptionalBody(req);
            return send(
              200,
              {
                task: await host.completeTask(taskRef, {
                  ...(typeof body.summary === 'string' ? { summary: body.summary } : {}),
                  ...(typeof body.deliver === 'boolean' ? { deliver: body.deliver } : {}),
                }),
              },
            );
          }
          if (subroute === 'cancel' && method === 'POST') {
            const body = await readOptionalBody(req);
            return send(
              200,
              {
                task: await host.cancelTask(taskRef, {
                  ...(typeof body.forceWorktreeCleanup === 'boolean'
                    ? { forceWorktreeCleanup: body.forceWorktreeCleanup }
                    : {}),
                  ...(typeof body.reason === 'string' ? { reason: body.reason } : {}),
                }),
              },
            );
          }
        }
      }

      if (parts[0] === 'api' && parts[1] === 'notifications') {
        if (parts.length === 2 && method === 'GET') {
          const status = url.searchParams.get('status') ?? undefined;
          const kind = url.searchParams.get('kind') ?? undefined;
          const scopeRef = url.searchParams.get('scopeRef') ?? undefined;
          if (status !== undefined && status !== 'unread' && status !== 'read' && status !== 'resolved') {
            throw new BadRequest('Invalid notification status');
          }
          return send(200, {
            notifications: host.listNotifications({
              ...(status ? { status } : {}),
              ...(kind ? { kind } : {}),
              ...(scopeRef ? { scopeRef } : {}),
            }),
          });
        }
        if (parts.length === 4 && parts[3] === 'read' && method === 'POST') {
          await readOptionalBody(req);
          const notification = await host.markNotificationRead(parts[2]!);
          if (!notification) return send(404, { error: `Unknown notification: ${parts[2]!}` });
          return send(200, { notification });
        }
      }

      if (method === 'GET' && url.pathname === '/api/decisions') {
        const status = url.searchParams.get('status') ?? undefined;
        if (status !== undefined && status !== 'resolved' && status !== 'open' && status !== 'cancelled') {
          throw new BadRequest('Invalid status');
        }
        return send(200, { decisions: host.ledger.listDecisions({ status }) });
      }
      if (
        method === 'POST' &&
        parts[0] === 'api' &&
        parts[1] === 'decisions' &&
        parts[3] === 'resolve' &&
        parts.length === 4
      ) {
        const body = await readBody(req);
        const action = requiredString(body.action, 'action');
        if (body.note !== undefined && typeof body.note !== 'string') throw new BadRequest('Invalid note');
        if (body.answer !== undefined && typeof body.answer !== 'string') throw new BadRequest('Invalid answer');
        if (body.optionId !== undefined && typeof body.optionId !== 'string') throw new BadRequest('Invalid optionId');
        return send(
          200,
          await host.resolveDecision(parts[2]!, {
            action,
            ...(body.note !== undefined ? { note: body.note } : {}),
            ...(body.answer !== undefined ? { answer: body.answer } : {}),
            ...(body.optionId !== undefined ? { optionId: body.optionId } : {}),
          }),
        );
      }

      // Stage 1 authenticated routes.
      if (method === 'GET') {
        if (url.pathname === '/health') return send(200, { ok: true });
        if (url.pathname === '/session') return send(200, await host.getSessionInfo());
        if (route === 'commands' && parts.length === 3) {
          const command = host.ledger.getCommand(key, id);
          return send(command ? 200 : 404, command ?? { error: 'Command not found' });
        }
        if (url.pathname === '/events') {
          const afterSeq = Number(url.searchParams.get('afterSeq') ?? 0);
          if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) throw new BadRequest('Invalid afterSeq');
          return send(200, { events: host.ledger.listEvents({ afterSeq }) });
        }
        if (url.pathname === '/decisions') {
          const status = url.searchParams.get('status') ?? undefined;
          if (status !== undefined && status !== 'resolved' && status !== 'open' && status !== 'cancelled') throw new BadRequest('Invalid status');
          return send(200, { decisions: host.ledger.listDecisions({ status }) });
        }
        if (route === 'refs' && parts.length === 2) {
          const scope = req.headers['x-caller-scope'] ?? 'anonymous';
          const privacyTier = req.headers['x-caller-tier'] ?? 'public';
          if (typeof scope !== 'string' || !isPrivacyTier(privacyTier)) throw new BadRequest('Invalid caller scope or tier');
          return send(200, host.resolveRef(key, { scope, privacyTier }));
        }
      }
      if (method === 'POST' && url.pathname === '/commands') {
        const body = await readBody(req);
        const cmdId = requiredString(body.id, 'id');
        const type = requiredString(body.type, 'type');
        const scope = body.scope === undefined ? undefined : requiredString(body.scope, 'scope');
        const expectedVersion = body.expectedVersion ?? null;
        if (expectedVersion !== null && (typeof expectedVersion !== 'number' || !Number.isSafeInteger(expectedVersion))) {
          throw new BadRequest('Invalid expectedVersion');
        }
        return send(200, await host.submitCommand({ id: cmdId, scope, type, expectedVersion, payload: body.payload ?? null }));
      }
      if (method === 'POST' && route === 'decisions' && id === 'resolve' && parts.length === 3) {
        const body = await readBody(req);
        const action = requiredString(body.action, 'action');
        if (body.note !== undefined && typeof body.note !== 'string') throw new BadRequest('Invalid note');
        if (body.answer !== undefined && typeof body.answer !== 'string') throw new BadRequest('Invalid answer');
        if (body.optionId !== undefined && typeof body.optionId !== 'string') throw new BadRequest('Invalid optionId');
        return send(
          200,
          await host.resolveDecision(key, {
            action,
            ...(body.note !== undefined ? { note: body.note } : {}),
            ...(body.answer !== undefined ? { answer: body.answer } : {}),
            ...(body.optionId !== undefined ? { optionId: body.optionId } : {}),
          }),
        );
      }

      // Method Not Allowed checks for known routes.
      const allowedMethods = knownMethodsForPath(url.pathname, parts);
      if (allowedMethods && !allowedMethods.includes(method)) {
        res.setHeader('Allow', allowedMethods.join(', '));
        return send(405, { error: 'Method not allowed' });
      }
      send(404, { error: 'Route not found' });
    } catch (error) {
      if (res.headersSent) {
        if (!res.writableEnded) res.end();
        return;
      }
      let status = 500;
      let code: string | undefined;
      if (error instanceof AuthError) { status = error.status; code = error.code; }
      else if (error instanceof SettingsError) { status = error.status; code = error.code; }
      else if (error instanceof CommandConflictError || error instanceof VersionConflictError) status = 409;
      else if (error instanceof DecisionConflictError) status = error.status === 'missing' ? 404 : 409;
      else if (error instanceof HttpError) status = error.status;
      else if (
        error instanceof InvalidDecisionActionError ||
        error instanceof BadRequest ||
        error instanceof URIError ||
        error instanceof TypeError
      ) status = 400;
      else if (error instanceof RefAccessDeniedError) {
        status = { not_found: 404, invalid_ref: 400, scope_unauthorized: 403, privacy_tier: 403 }[error.reason];
      }
      send(status, {
        error: error instanceof Error ? error.message : String(error),
        ...(code ? { code } : {}),
      });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, hostname, () => { server.off('error', reject); resolve(); });
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('Expected a TCP address');
  }
  try {
    originConfig = resolvePublicOrigin(options.publicOrigin, address.port);
  } catch (error) {
    await new Promise<void>(resolve => server.close(() => resolve()));
    throw error;
  }
  const initialEnrollment = insecureNoAuth ? null : host.auth.ensureInitialEnrollmentLink(originConfig.primaryOrigin);
  const url = 'http://' + (hostname.includes(':') ? '[' + hostname + ']' : hostname) + ':' + address.port;
  return {
    server,
    url,
    port: address.port,
    publicOrigin: originConfig.primaryOrigin,
    enrollmentUrl: initialEnrollment?.url ?? null,
    authMode: insecureNoAuth ? ('disabled' as const) : ('passkey' as const),
    close: async () => {
      for (const [res, client] of [...sseClients]) {
        client.cleanup();
        if (!res.writableEnded) res.end();
      }
      await new Promise<void>((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
        server.closeIdleConnections();
      });
    },
  };
}

function knownMethodsForPath(pathname: string, parts: readonly string[]): readonly string[] | undefined {
  if (isAppPagePath(pathname) || isStaticWebAssetPath(pathname) || pathname.startsWith('/vendor/')) return ['GET'];
  if (['/health', '/session', '/events', '/events/stream', '/decisions', '/enroll', '/api/auth/status', '/api/auth/passkeys', '/api/settings', '/api/notifications', '/api/decisions'].includes(pathname)) {
    return ['GET'];
  }
  if (pathname === '/api/settings/secrets') return ['GET'];
  if (pathname === '/api/settings/defaults') return ['PUT'];
  if (pathname === '/api/projects' || pathname === '/api/chats' || pathname === '/api/tasks') {
    return ['GET', 'POST'];
  }
  if ([
    '/commands',
    '/api/auth/enroll/options',
    '/api/auth/enroll/verify',
    '/api/auth/login/options',
    '/api/auth/login/verify',
    '/api/auth/logout',
    '/api/auth/reauth/options',
    '/api/auth/reauth/verify',
    '/api/auth/enrollment-links',
  ].includes(pathname)) {
    return ['POST'];
  }
  if (parts[0] === 'refs' && parts.length === 2) return ['GET'];
  if (parts[0] === 'commands' && parts.length === 3) return ['GET'];
  if (parts[0] === 'decisions' && parts[2] === 'resolve' && parts.length === 3) return ['POST'];
  if (parts[0] === 'api' && parts[1] === 'decisions' && parts[3] === 'resolve' && parts.length === 4) return ['POST'];
  if (parts[0] === 'api' && parts[1] === 'notifications' && parts.length === 4 && parts[3] === 'read') return ['POST'];
  if (parts[0] === 'api' && parts[1] === 'projects') {
    if (parts.length === 3) return ['GET'];
    if (parts.length === 4 && parts[3] === 'sync') return ['POST'];
  }
  if (parts[0] === 'api' && parts[1] === 'chats') {
    if (parts.length === 3) return ['GET', 'PATCH'];
    if (parts.length === 4 && parts[3] === 'tier') return ['POST'];
    if (parts.length === 4 && parts[3] === 'messages') return ['GET', 'POST'];
    if (parts.length === 5 && parts[3] === 'instructions') return ['DELETE'];
  }
  if (parts[0] === 'api' && parts[1] === 'tasks') {
    if (parts.length === 3) return ['GET'];
    if (parts.length === 4 && (parts[3] === 'diff' || parts[3] === 'patch')) return ['GET'];
    if (parts.length === 4 && ['instruct', 'pause', 'resume', 'complete', 'cancel'].includes(parts[3]!)) {
      return ['POST'];
    }
  }
  if (parts[0] === 'api' && parts[1] === 'auth' && parts[2] === 'passkeys') {
    if (parts.length === 4) return ['DELETE'];
    if (parts.length === 5 && parts[4] === 'revoke') return ['POST'];
  }
  if (parts[0] === 'api' && parts[1] === 'settings' && parts[2] === 'providers') {
    if (parts.length === 4) return ['PUT'];
    if (parts.length === 5 && parts[4] === 'key') return ['DELETE'];
  }
  if (parts[0] === 'api' && parts[1] === 'settings' && parts[2] === 'secrets' && parts.length === 4) {
    return ['PUT', 'DELETE'];
  }
  return undefined;
}
