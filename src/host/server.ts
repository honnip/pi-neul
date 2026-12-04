import { createServer, type IncomingMessage } from 'node:http';
import { CommandConflictError, VersionConflictError, DecisionConflictError, RefAccessDeniedError, isPrivacyTier } from '../kernel/index.ts';
import { InvalidDecisionActionError, type NeulHost } from './runtime.ts';

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}
class BadRequest extends Error {}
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
function requiredString(value: unknown, name: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new BadRequest('Expected a non-empty ' + name);
  return name === 'id' || name === 'scope' ? value.trim() : value;
}

export async function startHostServer(host: NeulHost, options: { host?: string; port?: number } = {}) {
  const server = createServer(async (req, res) => {
    function send(status: number, value: unknown) {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(value));
    }
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Expected a TCP address');
      const bound = address.address.includes(':') ? '[' + address.address + ']' : address.address;
      const hosts = [bound + ':' + address.port];
      const origins = ['http://127.0.0.1:' + address.port];
      if (bound === '127.0.0.1') {
        hosts.push('localhost:' + address.port);
        origins.push('http://localhost:' + address.port);
      }
      if (!hosts.includes(req.headers.host ?? '') || (req.headers.origin !== undefined && !origins.includes(req.headers.origin))) {
        return send(403, { error: 'Forbidden host or origin' });
      }
      const url = new URL(req.url ?? '/', 'http://localhost');
      const parts = url.pathname.slice(1).split('/').map(decodeURIComponent);
      const [route, key, id] = parts;
      if (req.method === 'GET') {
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
      if (req.method === 'POST' && url.pathname === '/commands') {
        const body = await readBody(req);
        const id = requiredString(body.id, 'id');
        const type = requiredString(body.type, 'type');
        const scope = body.scope === undefined ? undefined : requiredString(body.scope, 'scope');
        const expectedVersion = body.expectedVersion ?? null;
        if (expectedVersion !== null && (typeof expectedVersion !== 'number' || !Number.isSafeInteger(expectedVersion))) {
          throw new BadRequest('Invalid expectedVersion');
        }
        return send(200, await host.submitCommand({ id, scope, type, expectedVersion, payload: body.payload ?? null }));
      }
      if (req.method === 'POST' && route === 'decisions' && id === 'resolve' && parts.length === 3) {
        const body = await readBody(req);
        const action = requiredString(body.action, 'action');
        if (body.note !== undefined && typeof body.note !== 'string') throw new BadRequest('Invalid note');
        return send(200, await host.resolveDecision(key, { action, ...(body.note !== undefined && { note: body.note }) }));
      }
      const knownGet = ['/health', '/session', '/events', '/decisions'].includes(url.pathname)
        || (route === 'refs' && parts.length === 2) || (route === 'commands' && parts.length === 3);
      const knownPost = url.pathname === '/commands' || (route === 'decisions' && id === 'resolve' && parts.length === 3);
      if (knownGet || knownPost) {
        res.setHeader('Allow', knownGet ? 'GET' : 'POST');
        return send(405, { error: 'Method not allowed' });
      }
      send(404, { error: 'Route not found' });
    } catch (error) {
      let status = 500;
      if (error instanceof CommandConflictError || error instanceof VersionConflictError) status = 409;
      if (error instanceof DecisionConflictError) status = error.status === 'missing' ? 404 : 409;
      if (error instanceof HttpError) status = error.status;
      if (error instanceof InvalidDecisionActionError || error instanceof BadRequest || error instanceof URIError) status = 400;
      if (error instanceof RefAccessDeniedError) {
        status = { not_found: 404, invalid_ref: 400, scope_unauthorized: 403, privacy_tier: 403 }[error.reason];
      }
      send(status, { error: error instanceof Error ? error.message : String(error) });
    }
  });
  const hostname = options.host ?? '127.0.0.1';
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, hostname, () => { server.off('error', reject); resolve(); });
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a TCP address');
  const url = 'http://' + (hostname.includes(':') ? '[' + hostname + ']' : hostname) + ':' + address.port;
  return { server, url, port: address.port, close: () => new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
  }) };
}
