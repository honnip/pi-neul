import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import {
  type AuthSessionRecord,
  type CriticThresholds,
  type EventRecord,
  type GitIdentity,
  type JobKind,
  type JobStatus,
  type RoleSettingsRecord,
  type UpdateProjectInput,
  type WorkerRole,
  CommandConflictError,
  VersionConflictError,
  DecisionConflictError,
  GitIsolationDeferredError,
  RefAccessDeniedError,
  TaskTransitionError,
  isCanonicalRef,
  isPrivacyTier,
  isReasoningEffort,
  isWorkerRole,
  parseRef,
} from '../kernel/index.ts';
import { ProjectGrantError } from '../plugins/projects/plugin.ts';
import { isValidSkillName } from '../plugins/skills/loader.ts';
import { AuthError, buildClearSessionCookie, resolvePublicOrigin } from './auth.ts';
import { type CatalogModelUpdate, SettingsError } from './models.ts';
import { SelfUpdateError } from './self-update.ts';
import {
  CheckRequiredError,
  InvalidDecisionActionError,
  ModelSelectionError,
  StaleDecisionError,
  TaskRoleOverrideConflictError,
  PrivacyTierConflictError,
  type NeulHost,
} from './runtime.ts';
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

const SELF_CHANGE_APPROVAL_ACTIONS: ReadonlySet<string> = new Set(['approve', 'merge', 'deliver']);

function hasParts(parts: readonly string[], ...expected: readonly string[]): boolean {
  return parts.length === expected.length && expected.every((segment, index) => parts[index] === segment);
}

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

type ProjectSettings = Omit<UpdateProjectInput, 'projectRef'>;

function validateProjectSettings(body: Record<string, unknown>): asserts body is Record<string, unknown> & ProjectSettings {
  for (const key of ['name', 'defaultBranch'] as const) {
    if (body[key] !== undefined) requiredString(body[key], key);
  }
  for (const key of ['credentialSecretName', 'checkCommand'] as const) {
    if (body[key] != null && typeof body[key] !== 'string') throw new BadRequest(`Expected a string or null for ${key}`);
  }
  for (const key of ['isSelfRepo', 'autoDelivery'] as const) {
    if (body[key] !== undefined && typeof body[key] !== 'boolean') throw new BadRequest(`Expected a boolean for ${key}`);
  }
  if (body.deliveryMode !== undefined && body.deliveryMode !== 'local_merge' &&
      body.deliveryMode !== 'push' && body.deliveryMode !== 'pr') {
    throw new BadRequest('Invalid deliveryMode');
  }
  if (body.grants !== undefined) {
    const grants = requiredObject(body.grants, 'grants');
    for (const [key, value] of Object.entries(grants)) {
      if (key === 'remotePush' || key === 'openPr') {
        if (typeof value !== 'boolean') throw new BadRequest(`Expected a boolean for grants.${key}`);
      } else if (key === 'remoteName') {
        if (value !== null && typeof value !== 'string') throw new BadRequest('Expected a string or null for grants.remoteName');
      } else if (key === 'allowedBranches') {
        if (value !== null && (!Array.isArray(value) || value.some((branch) => typeof branch !== 'string'))) {
          throw new BadRequest('Expected a string array or null for grants.allowedBranches');
        }
      } else {
        throw new BadRequest(`Unknown field grants.${key}`);
      }
    }
  }
  if (body.forge != null) {
    const forge = requiredObject(body.forge, 'forge');
    if (forge.kind !== 'github' && forge.kind !== 'mock') throw new BadRequest('Invalid forge.kind');
    for (const [key, value] of Object.entries(forge)) {
      if (key === 'kind') continue;
      if (!['apiBaseUrl', 'owner', 'repo', 'remoteName', 'tokenSecretName'].includes(key)) {
        throw new BadRequest(`Unknown field forge.${key}`);
      }
      if (typeof value !== 'string' && !(key === 'tokenSecretName' && value === null)) {
        throw new BadRequest(`Invalid forge.${key}`);
      }
    }
  }
}

function projectSettings(body: Record<string, unknown>): ProjectSettings {
  validateProjectSettings(body);
  const { name, deliveryMode, defaultBranch, credentialSecretName, checkCommand, isSelfRepo, autoDelivery, grants, forge } = body;
  return { name, deliveryMode, defaultBranch, credentialSecretName, checkCommand, isSelfRepo, autoDelivery, grants, forge };
}

type RolesPatch = Partial<Record<WorkerRole, Partial<RoleSettingsRecord>>>;

const JOB_STATUSES: ReadonlySet<string> = new Set<JobStatus>(['running', 'completed', 'failed', 'cancelled', 'interrupted']);
const JOB_KINDS: ReadonlySet<string> = new Set<JobKind>(['shell', 'researcher', 'check']);

/** Shape check of a `{ [role]: { model?, reasoningEffort? } }` patch; the model manager validates model refs. */
function validateRolesPatch(value: unknown): asserts value is RolesPatch {
  const roles = requiredObject(value, 'roles');
  for (const [role, entry] of Object.entries(roles)) {
    if (!isWorkerRole(role)) throw new BadRequest(`Unknown worker role: ${role}`);
    const settings = requiredObject(entry, `roles.${role}`);
    for (const key of Object.keys(settings)) {
      if (key !== 'model' && key !== 'reasoningEffort') throw new BadRequest(`Unknown field roles.${role}.${key}`);
    }
    if (settings.reasoningEffort !== undefined && !isReasoningEffort(settings.reasoningEffort)) {
      throw new BadRequest(`Invalid reasoning effort for roles.${role}`);
    }
    const model = settings.model;
    if (
      model !== undefined &&
      model !== null &&
      (typeof model !== 'object' ||
        Array.isArray(model) ||
        typeof (model as Record<string, unknown>).provider !== 'string' ||
        typeof (model as Record<string, unknown>).modelId !== 'string')
    ) {
      throw new BadRequest(`Expected { provider, modelId } or null for roles.${role}.model`);
    }
  }
}

/** `{ provider, modelId }` or `null` (Automatic); `undefined` when absent. */
function optionalModelRef(value: unknown, name: string): { provider: string; modelId: string } | null | undefined {
  if (value === undefined || value === null) return value;
  const model = requiredObject(value, name);
  if (typeof model.provider !== 'string' || typeof model.modelId !== 'string') {
    throw new BadRequest(`Expected { provider, modelId } or null for ${name}`);
  }
  return { provider: model.provider, modelId: model.modelId };
}

function optionalTier(value: unknown, name: string): 'public' | 'private' | undefined {
  if (value === undefined) return undefined;
  if (!isPrivacyTier(value)) throw new BadRequest(`Invalid ${name}`);
  return value;
}

/** Shared by `PUT /api/settings/roles` (many roles) and `PUT /api/settings/roles/:role` (one role). */
function updateRoles(host: NeulHost, patch: unknown) {
  validateRolesPatch(patch);
  return host.updateRoleDefaults(patch);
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
    function redactErrorMessage(message: string): string {
      try {
        return host.secrets.redactText(message);
      } catch {
        return 'Internal server error';
      }
    }
    function send(status: number, value: unknown) {
      if (res.headersSent) return;
      let payload = value;
      if (status >= 400 && payload && typeof payload === 'object' && !Array.isArray(payload)) {
        const record = payload as Record<string, unknown>;
        if (typeof record.error === 'string') {
          const redacted = redactErrorMessage(record.error);
          if (redacted !== record.error) {
            payload = { ...record, error: redacted };
          }
        }
      }
      res.writeHead(status, { 'content-type': 'application/json', 'x-content-type-options': 'nosniff' });
      res.end(JSON.stringify(payload));
    }
    async function resolveDecisionRequest(decisionRef: string, currentSession: AuthSessionRecord) {
      const body = await readBody(req);
      const action = requiredString(body.action, 'action');
      if (body.note !== undefined && typeof body.note !== 'string') throw new BadRequest('Invalid note');
      if (body.answer !== undefined && typeof body.answer !== 'string') throw new BadRequest('Invalid answer');
      if (body.optionId !== undefined && typeof body.optionId !== 'string') throw new BadRequest('Invalid optionId');
      if (body.raiseUsd !== undefined && (typeof body.raiseUsd !== 'number' || !Number.isFinite(body.raiseUsd))) {
        throw new BadRequest('Invalid raiseUsd');
      }
      if (!insecureNoAuth && SELF_CHANGE_APPROVAL_ACTIONS.has(action)) {
        const decision = host.ledger.getDecision(decisionRef);
        if (decision?.kind === 'self_change') {
          host.auth.requireRecentReauth(currentSession);
        }
      }
      return send(
        200,
        await host.resolveDecision(decisionRef, {
          action,
          ...(body.note !== undefined ? { note: body.note } : {}),
          ...(body.answer !== undefined ? { answer: body.answer } : {}),
          ...(body.optionId !== undefined ? { optionId: body.optionId } : {}),
          ...(body.raiseUsd !== undefined ? { raiseUsd: body.raiseUsd as number } : {}),
        }),
      );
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

      const enrolled = host.auth.hasEnrolledPasskeys(originConfig.rpID);
      const isEnrollGet = method === 'GET' && url.pathname === '/enroll';
      const isEnrollOptions = method === 'POST' && hasParts(parts, 'api', 'auth', 'enroll', 'options');
      const isEnrollVerify = method === 'POST' && hasParts(parts, 'api', 'auth', 'enroll', 'verify');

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

      if (method === 'GET' && hasParts(parts, 'api', 'auth', 'status')) {
        if (insecureNoAuth) {
          return send(200, {
            enrolled: true,
            authenticated: true,
            authDisabled: true,
            session: safeSession(makeInsecureNoAuthSession()),
          });
        }
        const activeSession = host.auth.authenticateRequest(req.headers.cookie, originConfig.rpID);
        return send(200, {
          enrolled: true,
          authenticated: Boolean(activeSession),
          ...(activeSession ? { session: safeSession(activeSession) } : {}),
        });
      }
      if (method === 'POST' && hasParts(parts, 'api', 'auth', 'login', 'options')) {
        if (insecureNoAuth) return send(400, PASSKEY_AUTH_DISABLED);
        await readOptionalBody(req);
        return send(200, await host.auth.beginLogin(originConfig));
      }
      if (method === 'POST' && hasParts(parts, 'api', 'auth', 'login', 'verify')) {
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
      const session = insecureNoAuth
        ? makeInsecureNoAuthSession()
        : host.auth.authenticateRequest(req.headers.cookie, originConfig.rpID);
      if (!session) {
        return send(401, { error: 'Authentication required', code: 'auth_required' });
      }

      // Authenticated Auth endpoints.
      if (method === 'POST' && hasParts(parts, 'api', 'auth', 'logout')) {
        if (insecureNoAuth) return send(400, PASSKEY_AUTH_DISABLED);
        await readOptionalBody(req);
        const { cookieHeader } = host.auth.logout(session, originConfig);
        res.setHeader('Set-Cookie', cookieHeader);
        res.setHeader('x-content-type-options', 'nosniff');
        return send(200, { ok: true });
      }
      if (method === 'POST' && hasParts(parts, 'api', 'auth', 'reauth', 'options')) {
        if (insecureNoAuth) return send(400, PASSKEY_AUTH_DISABLED);
        await readOptionalBody(req);
        return send(200, await host.auth.beginReauth(session, originConfig));
      }
      if (method === 'POST' && hasParts(parts, 'api', 'auth', 'reauth', 'verify')) {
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
      if (method === 'POST' && hasParts(parts, 'api', 'auth', 'enrollment-links')) {
        if (insecureNoAuth) return send(400, PASSKEY_AUTH_DISABLED);
        const body = await readOptionalBody(req);
        if (body.label !== undefined && typeof body.label !== 'string') throw new BadRequest('Invalid label');
        if (body.ttlMs !== undefined && typeof body.ttlMs !== 'number') throw new BadRequest('Invalid ttlMs');
        return send(200, host.auth.createDeviceEnrollmentLink(session, originConfig.primaryOrigin, {
          ...(body.label !== undefined ? { label: body.label } : {}),
          ...(body.ttlMs !== undefined ? { ttlMs: body.ttlMs } : {}),
        }));
      }
      if (method === 'GET' && hasParts(parts, 'api', 'auth', 'passkeys')) {
        return send(200, {
          passkeys: host.auth.listActivePasskeys(
            insecureNoAuth ? undefined : session.credentialId,
            insecureNoAuth ? undefined : originConfig.rpID,
          ),
        });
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
        const result = host.auth.revokePasskey(session, passkeyId, originConfig.rpID);
        if (result.selfRevoked) {
          res.setHeader('Set-Cookie', buildClearSessionCookie(originConfig.secureCookie));
        }
        return send(200, result);
      }

      // Authenticated Settings & Secrets endpoints.
      if (method === 'GET' && hasParts(parts, 'api', 'settings')) {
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
      if (method === 'PUT' && hasParts(parts, 'api', 'settings', 'defaults')) {
        const body = await readBody(req);
        if (Object.hasOwn(body, 'roles')) validateRolesPatch(body.roles);
        if (Object.hasOwn(body, 'criticThresholds')) requiredObject(body.criticThresholds, 'criticThresholds');
        const settings = host.models.updateDefaults({
          ...(Object.hasOwn(body, 'defaultPrivacyTier') ? { defaultPrivacyTier: body.defaultPrivacyTier as 'public' | 'private' } : {}),
          ...(Object.hasOwn(body, 'defaultModel') ? { defaultModel: body.defaultModel as { provider: string; modelId: string } | null } : {}),
          ...(Object.hasOwn(body, 'gitIdentity') ? { gitIdentity: body.gitIdentity as GitIdentity } : {}),
          ...(Object.hasOwn(body, 'roles') ? { roles: body.roles as RolesPatch } : {}),
          ...(Object.hasOwn(body, 'maxConcurrentImplPerTask')
            ? { maxConcurrentImplPerTask: body.maxConcurrentImplPerTask as number }
            : {}),
          ...(Object.hasOwn(body, 'criticThresholds') ? { criticThresholds: body.criticThresholds as CriticThresholds } : {}),
        });
        return send(200, { settings });
      }
      if (hasParts(parts, 'api', 'system') && method === 'GET') return send(200, { system: await host.getSelfUpdateStatus() });
      if (parts[0] === 'api' && parts[1] === 'system' && parts.length === 3 && method === 'POST'
          && ['apply', 'restart', 'rollback'].includes(parts[2]!)) {
        // Changing or restarting the code Neul runs needs a recent passkey check, like approving a self-change.
        if (!insecureNoAuth) host.auth.requireRecentReauth(session);
        /** The target and the checkout the owner saw it against: an Apply or Rollback is bound to all three. */
        const previewedCheckout = (body: Record<string, unknown>) => {
          if (typeof body.targetRevision !== 'string' || !body.targetRevision) throw new BadRequest('targetRevision is required');
          if (typeof body.fromRevision !== 'string' || !body.fromRevision) throw new BadRequest('fromRevision is required');
          if (body.branch !== null && typeof body.branch !== 'string') throw new BadRequest('branch is required');
          return { fromRevision: body.fromRevision, branch: body.branch as string | null };
        };
        if (parts[2] === 'apply') {
          // The revision the owner reviewed: anything else is refused as stale.
          const body = await readOptionalBody(req);
          return send(200, await host.applySelfUpdate(body.targetRevision as string, previewedCheckout(body)));
        }
        if (parts[2] === 'rollback') {
          const body = await readOptionalBody(req);
          return send(200, await host.rollbackSelf(body.targetRevision as string, previewedCheckout(body)));
        }
        const restarting = host.restartServer();
        return send(restarting ? 202 : 409, restarting
          ? { restarting: true }
          : { error: 'This server cannot restart itself; restart it on the server.', code: 'restart_unavailable' });
      }
      if (hasParts(parts, 'api', 'rules') && method === 'GET') return send(200, { rules: host.listOwnerRules() });
      if (parts[0] === 'api' && parts[1] === 'rules' && parts.length === 3 && method === 'PATCH') {
        return send(200, { rule: await host.updateOwnerRule(parts[2]!, await readBody(req)) });
      }
      if (hasParts(parts, 'api', 'errors') && method === 'POST') {
        // Errors the client caught (render failures, unhandled rejections); redacted and grouped by the errors plugin.
        const body = await readBody(req);
        const message = typeof body.message === 'string' ? body.message.slice(0, 4_000) : '';
        if (!message) throw new BadRequest('message is required');
        const stack = typeof body.stack === 'string' ? body.stack.slice(0, 16_000) : null;
        const record = host.recordError({ source: 'client', message, stack });
        return send(202, { recorded: record !== undefined });
      }
      if (hasParts(parts, 'api', 'settings', 'budgets')) {
        if (method === 'GET') return send(200, { budgets: host.getBudgetStatus() });
        if (method === 'PATCH') return send(200, { budgets: await host.updateBudgetSettings(await readBody(req)) });
      }
      if (hasParts(parts, 'api', 'settings', 'roles')) {
        if (method === 'GET') return send(200, await host.getRoleDefaults());
        if (method === 'PUT') {
          const body = await readBody(req);
          const roles = await updateRoles(host, Object.hasOwn(body, 'roles') ? body.roles : body);
          return send(200, { ok: true, roles });
        }
      }
      if (method === 'PUT' && parts[0] === 'api' && parts[1] === 'settings' && parts[2] === 'roles' && parts.length === 4) {
        const role = parts[3]!;
        if (!isWorkerRole(role)) throw new BadRequest(`Unknown worker role: ${role}`);
        const roles = await updateRoles(host, { [role]: await readBody(req) });
        return send(200, { ok: true, role, settings: roles[role], roles });
      }

      // Skills (repository and owner skills, discovered fresh on every request).
      if (method === 'GET' && hasParts(parts, 'api', 'skills')) {
        return send(200, { skills: host.listSkills() });
      }
      if (method === 'GET' && parts[0] === 'api' && parts[1] === 'skills' && parts.length === 3) {
        const name = parts[2]!;
        if (!isValidSkillName(name)) throw new BadRequest(`Invalid skill name: ${JSON.stringify(name)}`);
        const skill = host.getSkill(name);
        if (!skill) return send(404, { error: `Skill not found: ${name}`, code: 'skill_not_found' });
        return send(200, { skill });
      }

      // Background jobs (shell and researcher).
      if (method === 'GET' && hasParts(parts, 'api', 'jobs')) {
        const scopeRef = url.searchParams.get('scopeRef') ?? undefined;
        const status = url.searchParams.get('status') ?? undefined;
        const kind = url.searchParams.get('kind') ?? undefined;
        if (status !== undefined && !JOB_STATUSES.has(status)) throw new BadRequest('Invalid job status');
        if (kind !== undefined && !JOB_KINDS.has(kind)) throw new BadRequest('Invalid job kind');
        return send(200, {
          jobs: host.listJobs({
            ...(scopeRef ? { scopeRef } : {}),
            ...(status ? { status: status as JobStatus } : {}),
            ...(kind ? { kind: kind as JobKind } : {}),
          }),
        });
      }
      if (
        parts[0] === 'api' &&
        parts[1] === 'jobs' &&
        ((parts.length === 3 && method === 'GET') || (parts.length === 4 && parts[3] === 'cancel' && method === 'POST'))
      ) {
        const jobRef = parts[2]!;
        if (parseRef(jobRef)?.kind !== 'job') throw new BadRequest(`Invalid job ref: ${jobRef}`);
        if (parts.length === 3) {
          const job = host.getJob(jobRef);
          if (!job) return send(404, { error: `Unknown job: ${jobRef}`, code: 'job_not_found' });
          return send(200, { job });
        } else {
          const body = await readOptionalBody(req);
          if (body.reason !== undefined && typeof body.reason !== 'string') throw new BadRequest('Invalid reason');
          if (!host.getJob(jobRef)) return send(404, { error: `Unknown job: ${jobRef}`, code: 'job_not_found' });
          const job = await host.cancelJob(jobRef, typeof body.reason === 'string' && body.reason ? body.reason : 'owner_cancelled');
          return send(200, { job });
        }
      }
      if (method === 'GET' && hasParts(parts, 'api', 'settings', 'secrets')) {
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
      if (method === 'GET' && hasParts(parts, 'events', 'stream')) {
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

        let cleaned = false;
        let keepalive: ReturnType<typeof setInterval> | undefined;
        let unsubscribe: (() => void) | undefined;
        const cleanup = () => {
          if (cleaned) return;
          cleaned = true;
          if (keepalive !== undefined) {
            clearInterval(keepalive);
            keepalive = undefined;
          }
          unsubscribe?.();
          sseClients.delete(res);
          if (!res.writableEnded) res.end();
        };
        const ensureSessionActive = (): boolean => {
          if (cleaned || res.writableEnded) return false;
          if (!insecureNoAuth && !host.auth.isSessionValid(session, originConfig.rpID)) {
            cleanup();
            return false;
          }
          return true;
        };

        let replaying = true;
        let lastSentSeq = afterSeq;
        let replayed = 0;
        const buffer: EventRecord[] = [];
        const writeEvent = (ev: EventRecord) => {
          if (cleaned || res.writableEnded) return;
          if (refFilter !== undefined && ev.ref !== refFilter) return;
          if (ev.seq <= lastSentSeq) return;
          if (!ensureSessionActive()) return;
          lastSentSeq = ev.seq;
          res.write(`id: ${ev.seq}\ndata: ${JSON.stringify(ev)}\n\n`);
        };
        unsubscribe = host.ledger.onEvent((ev) => {
          if (replaying) buffer.push(ev);
          else writeEvent(ev);
        });

        sseClients.set(res, { sessionId: session.id, cleanup });
        req.once('close', cleanup);
        res.once('close', cleanup);

        const bounds = host.ledger.getEventSequenceBounds();
        const minRetained = options.minRetainedSeq ?? bounds.earliestSeq;
        const staleOrFuture =
          afterSeq > bounds.latestSeq ||
          (options.minRetainedSeq !== undefined && afterSeq > 0 && afterSeq < options.minRetainedSeq) ||
          (bounds.earliestSeq !== null && afterSeq > 0 && afterSeq + 1 < bounds.earliestSeq);
        if (staleOrFuture && ensureSessionActive()) {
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
          if (cleaned) break;
          const batch = host.ledger.listEvents({
            afterSeq: cursor,
            ...(refFilter !== undefined ? { ref: refFilter } : {}),
            limit: 500,
          });
          if (batch.length === 0) break;
          for (const ev of batch) {
            if (cleaned) break;
            cursor = ev.seq;
            if (ev.seq > lastSentSeq) {
              writeEvent(ev);
              if (!cleaned) replayed++;
            }
          }
          if (batch.length < 500) break;
        }
        replaying = false;
        for (const ev of buffer) {
          if (cleaned) break;
          if (ev.seq > lastSentSeq) {
            writeEvent(ev);
            if (!cleaned) replayed++;
          }
        }
        buffer.length = 0;
        if (!ensureSessionActive()) return;
        res.write(`event: ready\ndata: ${JSON.stringify({ latestSeq: lastSentSeq, replayed })}\n\n`);

        keepalive = setInterval(() => {
          if (!ensureSessionActive()) return;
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
            const settings = projectSettings(body);
            try {
              const project = await host.registerProject({
                ...settings,
                name,
                sourceType: sourceType as 'empty' | 'git_url' | 'server_path',
                ...(typeof body.slug === 'string' && body.slug ? { slug: body.slug } : {}),
                ...(typeof body.sourceUri === 'string' ? { sourceUri: body.sourceUri } : {}),
                ...(body.privacyTier ? { privacyTier: body.privacyTier } : {}),
              });
              return send(201, { project });
            } catch (error) {
              throw new BadRequest(error instanceof Error ? error.message : String(error));
            }
          }
        } else if (parts.length === 3 && (method === 'GET' || method === 'PATCH')) {
          const projectRef = parts[2]!;
          const project = host.getProject(projectRef);
          if (!project) return send(404, { error: `Unknown project: ${projectRef}` });
          if (method === 'GET') return send(200, { project });
          const settings = projectSettings(await readBody(req));
          try {
            return send(200, { project: await host.updateProject({ projectRef, ...settings }) });
          } catch (error) {
            throw new BadRequest(error instanceof Error ? error.message : String(error));
          }
        } else if (parts.length === 4 && parts[3] === 'sync' && method === 'POST') {
          await readOptionalBody(req);
          const existing = host.getProject(parts[2]!);
          if (!existing) return send(404, { error: `Unknown project: ${parts[2]!}` });
          const project = await host.syncProject(parts[2]!);
          return send(200, { project });
        } else if (parts.length === 4 && parts[3] === 'readiness' && method === 'GET') {
          const projectRef = parts[2]!;
          if (!host.getProject(projectRef)) return send(404, { error: `Unknown project: ${projectRef}` });
          const chatRef = url.searchParams.get('chatRef') || undefined;
          if (chatRef !== undefined && !host.getChat(chatRef)) return send(404, { error: `Unknown chat: ${chatRef}` });
          const effectiveTier = optionalTier(url.searchParams.get('tier') || undefined, 'tier');
          const contentTier = optionalTier(url.searchParams.get('contentTier') || undefined, 'contentTier');
          const refs = (url.searchParams.get('refs') ?? '').split(',').map((ref) => ref.trim()).filter(Boolean);
          return send(200, {
            readiness: await host.getProjectReadiness(projectRef, {
              ...(effectiveTier ? { effectiveTier } : {}),
              ...(chatRef ? { chatRef } : {}),
              ...(contentTier ? { contentTier } : {}),
              ...(refs.length > 0 ? { referencedRefs: refs } : {}),
            }),
          });
        }
      }

      // Stage 4A model catalog and per-role outcomes.
      if (method === 'GET' && hasParts(parts, 'api', 'models', 'catalog')) {
        return send(200, { catalog: await host.models.listCatalog() });
      }
      if (method === 'PUT' && parts[0] === 'api' && parts[1] === 'models' && parts[2] === 'catalog' && parts.length >= 5) {
        const body = await readBody(req);
        // Model ids may contain '/', whether or not the client encoded it.
        const model = await host.models.updateCatalogModel(parts[3]!, parts.slice(4).join('/'), body as CatalogModelUpdate);
        return send(200, { model });
      }
      if (method === 'GET' && hasParts(parts, 'api', 'models', 'outcomes')) {
        const rawRole = url.searchParams.get('role') || undefined;
        if (rawRole !== undefined && !isWorkerRole(rawRole)) throw new BadRequest(`Unknown worker role: ${rawRole}`);
        const role = rawRole as WorkerRole | undefined;
        const filter = {
          ...(role ? { role } : {}),
          ...(url.searchParams.get('provider') ? { provider: url.searchParams.get('provider')! } : {}),
          ...(url.searchParams.get('modelId') ? { modelId: url.searchParams.get('modelId')! } : {}),
          ...(url.searchParams.get('taskRef') ? { taskRef: url.searchParams.get('taskRef')! } : {}),
        };
        return send(200, {
          summaries: host.models.getRoleOutcomeSummaries(filter),
          outcomes: host.models.listRoleOutcomes(filter),
        });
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
            const model = optionalModelRef(body.model, 'model');
            const chat = await host.createChat({
              ...(typeof body.title === 'string' ? { title: body.title } : {}),
              ...(body.privacyTier ? { privacyTier: body.privacyTier } : {}),
              ...(model !== undefined ? { model } : {}),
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
            const model = optionalModelRef(body.model, 'model');
            const chat = await host.updateChat(chatRef, {
              ...(typeof body.title === 'string' ? { title: body.title } : {}),
              ...(typeof body.archived === 'boolean' ? { archived: body.archived } : {}),
              ...(model !== undefined ? { model } : {}),
            });
            return send(200, { chat });
          }
        } else if (parts.length === 4 && parts[3] === 'spend' && method === 'GET') {
          const chatRef = parts[2]!;
          if (!host.getChat(chatRef)) return send(404, { error: `Unknown chat: ${chatRef}` });
          return send(200, { spend: host.getChatSpend(chatRef) });
        } else if (parts.length === 4 && parts[3] === 'tier' && method === 'POST') {
          const chatRef = parts[2]!;
          if (!host.getChat(chatRef)) return send(404, { error: `Unknown chat: ${chatRef}` });
          const body = await readBody(req);
          if (!isPrivacyTier(body.privacyTier)) throw new BadRequest('Invalid privacyTier');
          let chat;
          try {
            chat = await host.raiseChatPrivacyTier(chatRef, body.privacyTier);
          } catch (error) {
            throw new BadRequest(error instanceof Error ? error.message : String(error));
          }
          // The raise is committed: a failing compatibility lookup must not report it as failed.
          try {
            return send(200, { chat, modelCompatibility: await host.getChatModelCompatibility(chatRef) });
          } catch (error) {
            return send(200, {
              chat, modelCompatibility: null,
              modelCompatibilityError: redactErrorMessage(error instanceof Error ? error.message : String(error)),
            });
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
            const effectiveTier = optionalTier(body.effectiveTier, 'effectiveTier');
            const tier = optionalTier(body.tier, 'tier');
            const contentTier = optionalTier(body.contentTier, 'contentTier');
            const referencedRefs = body.referencedRefs;
            if (referencedRefs !== undefined &&
                (!Array.isArray(referencedRefs) || !referencedRefs.every(isCanonicalRef))) {
              throw new BadRequest('Expected canonical refs in referencedRefs');
            }
            const originChatRef = typeof body.originChatRef === 'string' && body.originChatRef ? body.originChatRef : undefined;
            const originTierBefore = originChatRef ? host.getChat(originChatRef)?.privacyTier : undefined;
            try {
              const result = await host.createTask({
                projectRef,
                title,
                prompt,
                originKind,
                effectiveTier: effectiveTier ?? tier,
                contentTier,
                referencedRefs,
                ...(typeof body.originChatRef === 'string' && body.originChatRef ? { originChatRef: body.originChatRef } : {}),
                confirmTierEscalation: body.confirmTierEscalation === true,
                allowDuplicate: body.allowDuplicate === true,
                ...(body.autoStart === false ? { autoStart: false } : {}),
                ...(body.wait === true ? { wait: true } : {}),
                ...(body.roleOverrides !== undefined ? { roleOverrides: body.roleOverrides } : {}),
              });
              const raisedChat = result.kind === 'created' && originChatRef ? host.getChat(originChatRef) : undefined;
              if (!raisedChat || raisedChat.privacyTier === originTierBefore) return send(result.kind === 'created' ? 201 : 200, result);
              // Confirming the task raised its origin chat: report that chat's model compatibility as a tier raise does,
              // so a chat pinned to a model that no longer qualifies shows the mismatch before its next message fails.
              // The task is committed, so a failing lookup is reported beside it, never as a failed creation.
              let chatTierRaise;
              try {
                chatTierRaise = { chat: raisedChat, modelCompatibility: await host.getChatModelCompatibility(raisedChat.chatRef) };
              } catch (error) {
                chatTierRaise = {
                  chat: raisedChat, modelCompatibility: null,
                  modelCompatibilityError: redactErrorMessage(error instanceof Error ? error.message : String(error)),
                };
              }
              return send(201, { ...result, chatTierRaise });
            } catch (error) {
              if (error instanceof ModelSelectionError || error instanceof SettingsError) throw error;
              throw new BadRequest(error instanceof Error ? error.message : String(error));
            }
          }
        } else if (parts.length === 3 && method === 'GET') {
          const taskRef = parts[2]!;
          const detail = host.getTaskDetail(taskRef);
          if (!detail) return send(404, { error: `Unknown task: ${taskRef}` });
          return send(200, detail);
        } else if (parts.length === 4) {
          const taskRef = parts[2]!;
          const subroute = parts[3]!;
          const task = host.getTask(taskRef);
          if (!task) return send(404, { error: `Unknown task: ${taskRef}` });
          if (subroute === 'messages' && method === 'GET') {
            return send(200, await host.listTaskEntries(taskRef));
          }
          if (subroute === 'checks' && method === 'GET') {
            return send(200, { checks: host.listTaskChecks(taskRef) });
          }
          if (subroute === 'check' && method === 'POST') {
            await readOptionalBody(req);
            const check = await host.runTaskCheck(taskRef);
            return send(200, { check, task: host.getTask(taskRef) });
          }
          if (subroute === 'diff' && method === 'GET') {
            return send(200, { diff: await host.getTaskDiff(taskRef, { includePatch: true }) });
          }
          if (subroute === 'patch' && method === 'GET') {
            // The download is the full patch; only the JSON diff view is capped.
            const diff = await host.getTaskDiff(taskRef, { includePatch: true, maxPatchBytes: Number.POSITIVE_INFINITY });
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
          if (subroute === 'spend' && method === 'GET') {
            return send(200, { spend: host.getTaskSpend(taskRef) });
          }
          if (subroute === 'budget' && method === 'PATCH') {
            const body = await readBody(req);
            const capUsd = body.budgetCapUsd;
            if (capUsd !== null && (typeof capUsd !== 'number' || !Number.isFinite(capUsd) || capUsd < 0)) {
              throw new BadRequest('budgetCapUsd must be a non-negative number or null');
            }
            await host.setTaskBudgetCap(taskRef, capUsd as number | null);
            return send(200, { spend: host.getTaskSpend(taskRef) });
          }
          if (subroute === 'roles' && method === 'PATCH') {
            const body = await readBody(req);
            const patch = Object.hasOwn(body, 'roles') ? requiredObject(body.roles, 'roles') : body;
            return send(200, { task: await host.updateTaskRoleOverrides(taskRef, patch) });
          }
          if (subroute === 'start' && method === 'POST') {
            const body = await readOptionalBody(req);
            return send(200, { task: await host.startQueuedTask(taskRef, { wait: body.wait === true }) });
          }
          if (subroute === 'tier' && method === 'POST') {
            const body = await readBody(req);
            if (!isPrivacyTier(body.privacyTier)) throw new BadRequest('Invalid privacyTier');
            try {
              return send(200, { task: await host.raiseTaskPrivacyTier(taskRef, body.privacyTier) });
            } catch (error) {
              if (error instanceof GitIsolationDeferredError || error instanceof PrivacyTierConflictError) throw error;
              throw new BadRequest(error instanceof Error ? error.message : String(error));
            }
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
        } else if (parts.length === 5 && parts[3] === 'workers' && method === 'GET') {
          const taskRef = parts[2]!;
          const workerRef = parts[4]!;
          if (!host.getTask(taskRef)) return send(404, { error: `Unknown task: ${taskRef}` });
          const detail = await host.getTaskWorkerDetail(taskRef, workerRef);
          if (!detail) return send(404, { error: `Unknown worker ${workerRef} for task ${taskRef}` });
          return send(200, detail);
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

      if (method === 'GET' && hasParts(parts, 'api', 'decisions')) {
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
        return await resolveDecisionRequest(parts[2]!, session);
      }

      // Stage 1 authenticated routes.
      if (method === 'GET') {
        if (hasParts(parts, 'health')) return send(200, { ok: true });
        if (hasParts(parts, 'session')) return send(200, await host.getSessionInfo());
        if (route === 'commands' && parts.length === 3) {
          const command = host.ledger.getCommand(key, id);
          return send(command ? 200 : 404, command ?? { error: 'Command not found' });
        }
        if (hasParts(parts, 'events')) {
          const afterSeq = Number(url.searchParams.get('afterSeq') ?? 0);
          if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) throw new BadRequest('Invalid afterSeq');
          return send(200, { events: host.ledger.listEvents({ afterSeq }) });
        }
        if (hasParts(parts, 'decisions')) {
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
      if (method === 'POST' && hasParts(parts, 'commands')) {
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
        return await resolveDecisionRequest(key, session);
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
      else if (error instanceof SelfUpdateError) { status = error.status; code = error.code; }
      else if (error instanceof ProjectGrantError) { status = 403; code = 'grant_denied'; }
      else if (
        error instanceof StaleDecisionError || error instanceof CheckRequiredError ||
        error instanceof ModelSelectionError || error instanceof TaskRoleOverrideConflictError ||
        error instanceof PrivacyTierConflictError || error instanceof GitIsolationDeferredError
      ) {
        status = error.status;
        code = error.code;
      }
      else if (
        error instanceof CommandConflictError || error instanceof VersionConflictError || error instanceof TaskTransitionError
      ) status = 409;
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
      // An unexpected failure is a server error the errors rule can group and fix.
      if (status === 500) {
        host.recordError({ source: 'server', message: redactErrorMessage(error instanceof Error ? error.message : String(error)),
          stack: error instanceof Error ? error.stack ?? null : null });
      }
      send(status, {
        error: redactErrorMessage(error instanceof Error ? error.message : String(error)),
        ...(code ? { code } : {}),
        ...(error instanceof StaleDecisionError ? {
          freshDecisionRef: error.freshDecisionRef,
          newBaseCommit: error.newBaseCommit,
        } : {}),
        ...(error instanceof ModelSelectionError ? {
          requiredTier: error.requiredTier,
          alternatives: error.alternatives,
        } : {}),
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
  const initialEnrollment = insecureNoAuth
    ? null
    : host.auth.ensureInitialEnrollmentLink(originConfig.primaryOrigin, originConfig.rpID);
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
      // A request can be held open by a turn parked on an owner question, which no answer can release once the server
      // stops listening: requests get a short grace to finish, then their connections are closed (the parked turn
      // resumes after a restart).
      const forceClose = setTimeout(() => server.closeAllConnections(), 2_000);
      forceClose.unref();
      try {
        await new Promise<void>((resolve, reject) => {
          server.close(error => error ? reject(error) : resolve());
          server.closeIdleConnections();
        });
      } finally {
        clearTimeout(forceClose);
      }
    },
  };
}

function knownMethodsForPath(pathname: string, parts: readonly string[]): readonly string[] | undefined {
  if (isAppPagePath(pathname) || isStaticWebAssetPath(pathname) || pathname.startsWith('/vendor/') || pathname === '/enroll') {
    return ['GET'];
  }
  if (
    hasParts(parts, 'health') ||
    hasParts(parts, 'session') ||
    hasParts(parts, 'events') ||
    hasParts(parts, 'events', 'stream') ||
    hasParts(parts, 'decisions') ||
    hasParts(parts, 'api', 'auth', 'status') ||
    hasParts(parts, 'api', 'auth', 'passkeys') ||
    hasParts(parts, 'api', 'settings') ||
    hasParts(parts, 'api', 'settings', 'secrets') ||
    hasParts(parts, 'api', 'skills') ||
    hasParts(parts, 'api', 'jobs') ||
    hasParts(parts, 'api', 'notifications') ||
    hasParts(parts, 'api', 'decisions') ||
    hasParts(parts, 'api', 'models', 'catalog') ||
    hasParts(parts, 'api', 'models', 'outcomes')
  ) {
    return ['GET'];
  }
  if (parts[0] === 'api' && parts[1] === 'models' && parts[2] === 'catalog' && parts.length >= 5) return ['PUT'];
  if (hasParts(parts, 'api', 'settings', 'defaults')) return ['PUT'];
  if (hasParts(parts, 'api', 'settings', 'roles')) return ['GET', 'PUT'];
  if (hasParts(parts, 'api', 'settings', 'budgets')) return ['GET', 'PATCH'];
  if (hasParts(parts, 'api', 'rules')) return ['GET'];
  if (hasParts(parts, 'api', 'system')) return ['GET'];
  if (parts[0] === 'api' && parts[1] === 'system' && parts.length === 3 && ['apply', 'restart', 'rollback'].includes(parts[2]!)) {
    return ['POST'];
  }
  if (parts[0] === 'api' && parts[1] === 'rules' && parts.length === 3) return ['PATCH'];
  if (hasParts(parts, 'api', 'errors')) return ['POST'];
  if (parts[0] === 'api' && parts[1] === 'settings' && parts[2] === 'roles' && parts.length === 4) return ['PUT'];
  if (parts[0] === 'api' && parts[1] === 'skills' && parts.length === 3) return ['GET'];
  if (parts[0] === 'api' && parts[1] === 'jobs') {
    if (parts.length === 3) return ['GET'];
    if (parts.length === 4 && parts[3] === 'cancel') return ['POST'];
  }
  if (
    hasParts(parts, 'api', 'projects') ||
    hasParts(parts, 'api', 'chats') ||
    hasParts(parts, 'api', 'tasks')
  ) {
    return ['GET', 'POST'];
  }
  if (
    hasParts(parts, 'commands') ||
    hasParts(parts, 'api', 'auth', 'enroll', 'options') ||
    hasParts(parts, 'api', 'auth', 'enroll', 'verify') ||
    hasParts(parts, 'api', 'auth', 'login', 'options') ||
    hasParts(parts, 'api', 'auth', 'login', 'verify') ||
    hasParts(parts, 'api', 'auth', 'logout') ||
    hasParts(parts, 'api', 'auth', 'reauth', 'options') ||
    hasParts(parts, 'api', 'auth', 'reauth', 'verify') ||
    hasParts(parts, 'api', 'auth', 'enrollment-links')
  ) {
    return ['POST'];
  }
  if (parts[0] === 'refs' && parts.length === 2) return ['GET'];
  if (parts[0] === 'commands' && parts.length === 3) return ['GET'];
  if (parts[0] === 'decisions' && parts[2] === 'resolve' && parts.length === 3) return ['POST'];
  if (parts[0] === 'api' && parts[1] === 'decisions' && parts[3] === 'resolve' && parts.length === 4) return ['POST'];
  if (parts[0] === 'api' && parts[1] === 'notifications' && parts.length === 4 && parts[3] === 'read') return ['POST'];
  if (parts[0] === 'api' && parts[1] === 'projects') {
    if (parts.length === 3) return ['GET', 'PATCH'];
    if (parts.length === 4 && parts[3] === 'sync') return ['POST'];
    if (parts.length === 4 && parts[3] === 'readiness') return ['GET'];
  }
  if (parts[0] === 'api' && parts[1] === 'chats') {
    if (parts.length === 3) return ['GET', 'PATCH'];
    if (parts.length === 4 && parts[3] === 'tier') return ['POST'];
    if (parts.length === 4 && parts[3] === 'spend') return ['GET'];
    if (parts.length === 4 && parts[3] === 'messages') return ['GET', 'POST'];
    if (parts.length === 5 && parts[3] === 'instructions') return ['DELETE'];
  }
  if (parts[0] === 'api' && parts[1] === 'tasks') {
    if (parts.length === 3) return ['GET'];
    if (parts.length === 4 && ['diff', 'patch', 'checks', 'messages', 'spend'].includes(parts[3]!)) return ['GET'];
    if (parts.length === 4 && parts[3] === 'budget') return ['PATCH'];
    if (parts.length === 4 && ['instruct', 'pause', 'resume', 'complete', 'cancel', 'check', 'start', 'tier'].includes(parts[3]!)) {
      return ['POST'];
    }
    if (parts.length === 4 && parts[3] === 'roles') return ['PATCH'];
    if (parts.length === 5 && parts[3] === 'workers') return ['GET'];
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
