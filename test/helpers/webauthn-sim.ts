import crypto from 'node:crypto';
import type {
  AuthenticationResponseJSON,
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
  RegistrationResponseJSON,
} from '@simplewebauthn/server';

function encodeCborLength(major: number, length: number): Buffer {
  const prefix = major << 5;
  if (length < 24) return Buffer.from([prefix | length]);
  if (length <= 0xff) return Buffer.from([prefix | 24, length]);
  if (length <= 0xffff) {
    const out = Buffer.alloc(3);
    out[0] = prefix | 25;
    out.writeUInt16BE(length, 1);
    return out;
  }
  const out = Buffer.alloc(5);
  out[0] = prefix | 26;
  out.writeUInt32BE(length, 1);
  return out;
}

function encodeCborInt(value: number): Buffer {
  if (!Number.isInteger(value)) throw new TypeError(`Expected integer, got ${value}`);
  if (value >= 0) return encodeCborLength(0, value);
  return encodeCborLength(1, -1 - value);
}

function encodeCborBytes(bytes: Buffer): Buffer {
  return Buffer.concat([encodeCborLength(2, bytes.length), bytes]);
}

function encodeCborText(text: string): Buffer {
  const utf8 = Buffer.from(text, 'utf8');
  return Buffer.concat([encodeCborLength(3, utf8.length), utf8]);
}

function encodeCborMap(entries: readonly [Buffer, Buffer][]): Buffer {
  return Buffer.concat([
    encodeCborLength(5, entries.length),
    ...entries.flatMap(([k, v]) => [k, v]),
  ]);
}

export class VirtualAuthenticator {
  readonly label: string;
  readonly credentialIdBytes: Buffer;
  readonly credentialId: string;
  readonly #privateKey: crypto.KeyObject;
  readonly #cosePublicKey: Buffer;
  #counter = 0;

  constructor(label = 'Virtual Passkey') {
    this.label = label;
    this.credentialIdBytes = crypto.randomBytes(32);
    this.credentialId = this.credentialIdBytes.toString('base64url');
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    this.#privateKey = privateKey;
    const jwk = publicKey.export({ format: 'jwk' });
    if (typeof jwk.x !== 'string' || typeof jwk.y !== 'string') {
      throw new Error('Expected EC P-256 JWK coordinates');
    }
    const x = Buffer.from(jwk.x, 'base64url');
    const y = Buffer.from(jwk.y, 'base64url');
    // COSE EC2 ES256 key: { 1 (kty): 2 (EC2), 3 (alg): -7 (ES256), -1 (crv): 1 (P-256), -2 (x): x, -3 (y): y }
    this.#cosePublicKey = encodeCborMap([
      [encodeCborInt(1), encodeCborInt(2)],
      [encodeCborInt(3), encodeCborInt(-7)],
      [encodeCborInt(-1), encodeCborInt(1)],
      [encodeCborInt(-2), encodeCborBytes(x)],
      [encodeCborInt(-3), encodeCborBytes(y)],
    ]);
  }

  get counter(): number {
    return this.#counter;
  }

  createRegistrationResponse(
    options: PublicKeyCredentialCreationOptionsJSON,
    origin: string,
    overrides: { rpId?: string; origin?: string; challenge?: string } = {},
  ): RegistrationResponseJSON {
    const rpId = overrides.rpId ?? options.rp.id ?? new URL(origin).hostname;
    const effectiveOrigin = overrides.origin ?? origin;
    const challenge = overrides.challenge ?? options.challenge;

    const rpIdHash = crypto.createHash('sha256').update(rpId, 'utf8').digest();
    const flags = Buffer.from([0x01 | 0x04 | 0x40]); // UP | UV | AT
    const signCount = Buffer.alloc(4);
    signCount.writeUInt32BE(this.#counter, 0);
    const aaguid = Buffer.alloc(16);
    const credIdLen = Buffer.alloc(2);
    credIdLen.writeUInt16BE(this.credentialIdBytes.length, 0);

    const authData = Buffer.concat([
      rpIdHash,
      flags,
      signCount,
      aaguid,
      credIdLen,
      this.credentialIdBytes,
      this.#cosePublicKey,
    ]);

    const attestationObject = encodeCborMap([
      [encodeCborText('fmt'), encodeCborText('none')],
      [encodeCborText('attStmt'), encodeCborMap([])],
      [encodeCborText('authData'), encodeCborBytes(authData)],
    ]);

    const clientDataBytes = Buffer.from(
      JSON.stringify({
        type: 'webauthn.create',
        challenge,
        origin: effectiveOrigin,
        crossOrigin: false,
      }),
      'utf8',
    );

    return {
      id: this.credentialId,
      rawId: this.credentialId,
      response: {
        clientDataJSON: clientDataBytes.toString('base64url'),
        attestationObject: attestationObject.toString('base64url'),
        transports: ['internal'],
      },
      clientExtensionResults: {},
      type: 'public-key',
    };
  }

  createAuthenticationResponse(
    options: PublicKeyCredentialRequestOptionsJSON,
    origin: string,
    overrides: { rpId?: string; origin?: string; challenge?: string; tamperSignature?: boolean } = {},
  ): AuthenticationResponseJSON {
    const rpId = overrides.rpId ?? options.rpId ?? new URL(origin).hostname;
    const effectiveOrigin = overrides.origin ?? origin;
    const challenge = overrides.challenge ?? options.challenge;

    this.#counter += 1;
    const rpIdHash = crypto.createHash('sha256').update(rpId, 'utf8').digest();
    const flags = Buffer.from([0x01 | 0x04]); // UP | UV
    const signCount = Buffer.alloc(4);
    signCount.writeUInt32BE(this.#counter, 0);
    const authData = Buffer.concat([rpIdHash, flags, signCount]);

    const clientDataBytes = Buffer.from(
      JSON.stringify({
        type: 'webauthn.get',
        challenge,
        origin: effectiveOrigin,
        crossOrigin: false,
      }),
      'utf8',
    );
    const clientDataHash = crypto.createHash('sha256').update(clientDataBytes).digest();
    const signatureBase = Buffer.concat([authData, clientDataHash]);
    const signature = crypto.sign('sha256', signatureBase, this.#privateKey);
    if (overrides.tamperSignature) {
      signature[signature.length - 1] ^= 0xff;
    }

    return {
      id: this.credentialId,
      rawId: this.credentialId,
      response: {
        clientDataJSON: clientDataBytes.toString('base64url'),
        authenticatorData: authData.toString('base64url'),
        signature: signature.toString('base64url'),
      },
      clientExtensionResults: {},
      type: 'public-key',
    };
  }
}

export function createVirtualAuthenticator(label = 'Virtual Passkey'): VirtualAuthenticator {
  return new VirtualAuthenticator(label);
}

export function extractSessionCookie(headers: Headers): string | undefined {
  const cookies = headers.getSetCookie();
  for (const entry of cookies) {
    const first = entry.split(';', 1)[0]?.trim();
    if (first?.startsWith('neul_session=')) return first;
  }
  const single = headers.get('set-cookie');
  if (!single) return undefined;
  const first = single.split(';', 1)[0]?.trim();
  return first?.startsWith('neul_session=') ? first : undefined;
}

export async function enrollViaHttp(
  baseUrl: string,
  enrollmentUrl: string,
  authenticator: VirtualAuthenticator,
  options: { origin?: string; label?: string; headers?: Record<string, string> } = {},
): Promise<{ cookie: string; passkey: any; session: any }> {
  const token = new URL(enrollmentUrl).searchParams.get('token');
  if (!token) throw new Error(`Missing enrollment token in URL: ${enrollmentUrl}`);
  const origin = options.origin ?? new URL(enrollmentUrl).origin;
  const baseHeaders: Record<string, string> = {
    'content-type': 'application/json',
    origin,
    ...(options.headers ?? {}),
  };

  const optRes = await fetch(`${baseUrl}/api/auth/enroll/options`, {
    method: 'POST',
    headers: baseHeaders,
    body: JSON.stringify({ token }),
  });
  const optBody = await optRes.json() as { challengeId?: string; options?: PublicKeyCredentialCreationOptionsJSON; error?: string };
  if (!optRes.ok || !optBody.challengeId || !optBody.options) {
    throw new Error(`enroll/options failed (${optRes.status}): ${JSON.stringify(optBody)}`);
  }

  const response = authenticator.createRegistrationResponse(optBody.options, origin);
  const verRes = await fetch(`${baseUrl}/api/auth/enroll/verify`, {
    method: 'POST',
    headers: baseHeaders,
    body: JSON.stringify({
      token,
      challengeId: optBody.challengeId,
      response,
      label: options.label ?? authenticator.label,
    }),
  });
  const verBody = await verRes.json() as { ok?: boolean; passkey?: any; session?: any; error?: string };
  if (!verRes.ok || !verBody.ok) {
    throw new Error(`enroll/verify failed (${verRes.status}): ${JSON.stringify(verBody)}`);
  }
  const cookie = extractSessionCookie(verRes.headers);
  if (!cookie) throw new Error('Missing Set-Cookie header on enroll/verify');
  return { cookie, passkey: verBody.passkey, session: verBody.session };
}

export async function loginViaHttp(
  baseUrl: string,
  authenticator: VirtualAuthenticator,
  options: { origin?: string; headers?: Record<string, string> } = {},
): Promise<{ cookie: string; passkey: any; session: any }> {
  const origin = options.origin ?? baseUrl;
  const baseHeaders: Record<string, string> = {
    'content-type': 'application/json',
    origin,
    ...(options.headers ?? {}),
  };
  const optRes = await fetch(`${baseUrl}/api/auth/login/options`, {
    method: 'POST',
    headers: baseHeaders,
    body: JSON.stringify({}),
  });
  const optBody = await optRes.json() as { challengeId?: string; options?: PublicKeyCredentialRequestOptionsJSON };
  if (!optRes.ok || !optBody.challengeId || !optBody.options) {
    throw new Error(`login/options failed (${optRes.status}): ${JSON.stringify(optBody)}`);
  }
  const response = authenticator.createAuthenticationResponse(optBody.options, origin);
  const verRes = await fetch(`${baseUrl}/api/auth/login/verify`, {
    method: 'POST',
    headers: baseHeaders,
    body: JSON.stringify({ challengeId: optBody.challengeId, response }),
  });
  const verBody = await verRes.json() as { ok?: boolean; passkey?: any; session?: any };
  if (!verRes.ok || !verBody.ok) {
    throw new Error(`login/verify failed (${verRes.status}): ${JSON.stringify(verBody)}`);
  }
  const cookie = extractSessionCookie(verRes.headers);
  if (!cookie) throw new Error('Missing Set-Cookie header on login/verify');
  return { cookie, passkey: verBody.passkey, session: verBody.session };
}

export async function reauthViaHttp(
  baseUrl: string,
  cookie: string,
  authenticator: VirtualAuthenticator,
  options: { origin?: string; headers?: Record<string, string> } = {},
): Promise<{ reauthenticatedAt: string; session: any }> {
  const origin = options.origin ?? baseUrl;
  const baseHeaders: Record<string, string> = {
    'content-type': 'application/json',
    cookie,
    origin,
    ...(options.headers ?? {}),
  };
  const optRes = await fetch(`${baseUrl}/api/auth/reauth/options`, {
    method: 'POST',
    headers: baseHeaders,
    body: JSON.stringify({}),
  });
  const optBody = await optRes.json() as { challengeId?: string; options?: PublicKeyCredentialRequestOptionsJSON };
  if (!optRes.ok || !optBody.challengeId || !optBody.options) {
    throw new Error(`reauth/options failed (${optRes.status}): ${JSON.stringify(optBody)}`);
  }
  const response = authenticator.createAuthenticationResponse(optBody.options, origin);
  const verRes = await fetch(`${baseUrl}/api/auth/reauth/verify`, {
    method: 'POST',
    headers: baseHeaders,
    body: JSON.stringify({ challengeId: optBody.challengeId, response }),
  });
  const verBody = await verRes.json() as { ok?: boolean; reauthenticatedAt?: string; session?: any };
  if (!verRes.ok || !verBody.ok || !verBody.reauthenticatedAt) {
    throw new Error(`reauth/verify failed (${verRes.status}): ${JSON.stringify(verBody)}`);
  }
  return { reauthenticatedAt: verBody.reauthenticatedAt, session: verBody.session };
}
