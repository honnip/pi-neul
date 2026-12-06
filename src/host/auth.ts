import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import {
  type AuthenticationResponseJSON,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "@simplewebauthn/server";
import type { AuthSessionRecord, Ledger } from "../kernel/index.ts";

export const SESSION_COOKIE_NAME = "neul_session";

const DEFAULT_IDLE_TIMEOUT_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_REAUTH_WINDOW_MS = 5 * 60 * 1000;
const DEFAULT_ENROLLMENT_TTL_MS = 15 * 60 * 1000;
const MIN_ENROLLMENT_TTL_MS = 30 * 1000;
const MAX_ENROLLMENT_TTL_MS = 15 * 60 * 1000;
const DEFAULT_CHALLENGE_TTL_MS = 5 * 60 * 1000;

export type AuthErrorCode =
  | "enrollment_required"
  | "auth_required"
  | "invalid_token"
  | "reauth_required"
  | "last_passkey"
  | "passkey_not_found"
  | "unknown_credential"
  | "forbidden_origin"
  | "invalid_public_origin"
  | "bad_request"
  | "verification_failed";

export class AuthError extends Error {
  readonly status: number;
  readonly code: AuthErrorCode;

  constructor(status: number, code: AuthErrorCode, message: string) {
    super(message);
    this.name = "AuthError";
    this.status = status;
    this.code = code;
  }
}

export interface PublicOriginConfig {
  readonly rpID: string;
  readonly expectedOrigins: readonly string[];
  readonly primaryOrigin: string;
  readonly allowedHosts: ReadonlySet<string>;
  readonly allowedRequestOrigins: ReadonlySet<string>;
  readonly secureCookie: boolean;
}

export function resolvePublicOrigin(publicOrigin: string | undefined, boundPort: number): PublicOriginConfig {
  if (!publicOrigin) {
    const localhostOrigin = `http://localhost:${boundPort}`;
    const loopbackOrigin = `http://127.0.0.1:${boundPort}`;
    return {
      rpID: "localhost",
      expectedOrigins: [localhostOrigin, loopbackOrigin],
      primaryOrigin: localhostOrigin,
      allowedHosts: new Set([`127.0.0.1:${boundPort}`, `localhost:${boundPort}`]),
      allowedRequestOrigins: new Set([localhostOrigin, loopbackOrigin]),
      secureCookie: false,
    };
  }
  let parsed: URL;
  try {
    parsed = new URL(publicOrigin);
  } catch {
    throw new AuthError(400, "invalid_public_origin", `Invalid --public-origin URL: ${publicOrigin}`);
  }
  if (parsed.pathname !== "/" || parsed.search !== "" || parsed.hash !== "" || parsed.username || parsed.password) {
    throw new AuthError(400, "invalid_public_origin", `--public-origin must be a bare origin without path, query, hash, or credentials: ${publicOrigin}`);
  }
  const bareHost = parsed.hostname.replace(/^\[|\]$/g, "");
  if (net.isIP(bareHost) !== 0) {
    throw new AuthError(400, "invalid_public_origin", `--public-origin hostname must be a domain name (not an IP address) for WebAuthn RP ID: ${publicOrigin}`);
  }
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && parsed.hostname === "localhost")) {
    throw new AuthError(400, "invalid_public_origin", `--public-origin must use https:// (or http://localhost for local runs): ${publicOrigin}`);
  }
  return {
    rpID: parsed.hostname,
    expectedOrigins: [parsed.origin],
    primaryOrigin: parsed.origin,
    allowedHosts: new Set([parsed.host, `127.0.0.1:${boundPort}`, `localhost:${boundPort}`]),
    allowedRequestOrigins: new Set([parsed.origin]),
    secureCookie: parsed.protocol === "https:",
  };
}

export interface PasskeyRecord {
  readonly id: string;
  readonly label: string;
  readonly publicKey: string;
  counter: number;
  readonly deviceType: "singleDevice" | "multiDevice";
  readonly backedUp: boolean;
  readonly transports?: readonly string[];
  readonly rpId: string;
  readonly createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

export interface PasskeySummary {
  readonly id: string;
  readonly label: string;
  readonly deviceType: "singleDevice" | "multiDevice";
  readonly backedUp: boolean;
  readonly rpId: string;
  readonly createdAt: string;
  readonly lastUsedAt: string | null;
  readonly current: boolean;
  readonly activeSessionCount: number;
}

export interface AuthManagerOptions {
  readonly ledger: Ledger;
  readonly configDir: string;
  readonly rpName?: string;
  readonly idleTimeoutMs?: number;
  readonly maxLifetimeMs?: number;
  readonly reauthWindowMs?: number;
  readonly enrollmentTtlMs?: number;
  readonly challengeTtlMs?: number;
  readonly now?: () => number;
  readonly onSessionsRevoked?: (sessionIds: readonly string[]) => void;
}

interface PasskeyStoreFile {
  readonly version: 1;
  readonly passkeys: PasskeyRecord[];
}

function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

function fsyncDirectory(dir: string): void {
  let fd: number | undefined;
  try {
    fd = fs.openSync(dir, "r");
    fs.fsyncSync(fd);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EINVAL" && code !== "EPERM" && code !== "EISDIR") throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function writeJsonAtomic(filePath: string, value: unknown): void {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tempPath = path.join(dir, `.${base}.${crypto.randomBytes(6).toString("hex")}.tmp`);
  const content = `${JSON.stringify(value, null, 2)}\n`;
  const fd = fs.openSync(tempPath, "wx", 0o600);
  try {
    fs.writeFileSync(fd, content, "utf8");
    fs.fsyncSync(fd);
  } catch (error) {
    fs.closeSync(fd);
    fs.rmSync(tempPath, { force: true });
    throw error;
  }
  fs.closeSync(fd);
  try {
    fs.chmodSync(tempPath, 0o600);
    fs.renameSync(tempPath, filePath);
    fsyncDirectory(dir);
  } catch (error) {
    fs.rmSync(tempPath, { force: true });
    throw error;
  }
}

export function parseCookieHeader(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    if (!name) continue;
    try {
      out[name] = decodeURIComponent(val);
    } catch {
      out[name] = val;
    }
  }
  return out;
}

export function buildSessionCookie(rawToken: string, secure: boolean, maxAgeSeconds: number): string {
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(rawToken)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

export function buildClearSessionCookie(secure: boolean): string {
  return buildSessionCookie("", secure, 0);
}

export class AuthManager {
  readonly #ledger: Ledger;
  readonly #passkeysPath: string;
  readonly #rpName: string;
  readonly #idleTimeoutMs: number;
  readonly #maxLifetimeMs: number;
  readonly #reauthWindowMs: number;
  readonly #enrollmentTtlMs: number;
  readonly #challengeTtlMs: number;
  readonly #now: () => number;
  #onSessionsRevoked?: (sessionIds: readonly string[]) => void;

  constructor(options: AuthManagerOptions) {
    this.#ledger = options.ledger;
    this.#passkeysPath = path.join(path.resolve(options.configDir), "passkeys.json");
    this.#rpName = options.rpName ?? "Neul";
    this.#idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.#maxLifetimeMs = options.maxLifetimeMs ?? DEFAULT_MAX_LIFETIME_MS;
    this.#reauthWindowMs = options.reauthWindowMs ?? DEFAULT_REAUTH_WINDOW_MS;
    this.#enrollmentTtlMs = options.enrollmentTtlMs ?? DEFAULT_ENROLLMENT_TTL_MS;
    this.#challengeTtlMs = options.challengeTtlMs ?? DEFAULT_CHALLENGE_TTL_MS;
    this.#now = options.now ?? (() => Date.now());
    this.#onSessionsRevoked = options.onSessionsRevoked;
  }

  setOnSessionsRevoked(handler: (sessionIds: readonly string[]) => void): void {
    this.#onSessionsRevoked = handler;
  }

  #nowMs(): number {
    return this.#now();
  }

  #nowIso(): string {
    return new Date(this.#nowMs()).toISOString();
  }

  #loadPasskeys(): PasskeyRecord[] {
    let raw: string;
    try {
      raw = fs.readFileSync(this.#passkeysPath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
    const list = (parsed as Partial<PasskeyStoreFile>).passkeys;
    if (!Array.isArray(list)) return [];
    return list.filter(
      (item): item is PasskeyRecord =>
        Boolean(item && typeof item === "object" && typeof item.id === "string" && typeof item.publicKey === "string"),
    );
  }

  #savePasskeys(passkeys: readonly PasskeyRecord[]): void {
    const payload: PasskeyStoreFile = { version: 1, passkeys: [...passkeys] };
    writeJsonAtomic(this.#passkeysPath, payload);
  }

  #activePasskeys(rpId?: string): PasskeyRecord[] {
    return this.#loadPasskeys().filter((p) => p.revokedAt === null && (rpId === undefined || p.rpId === rpId));
  }

  hasEnrolledPasskeys(rpId?: string): boolean {
    return this.#activePasskeys(rpId).length > 0;
  }

  listActivePasskeys(currentCredentialId?: string, rpId?: string): PasskeySummary[] {
    const nowIso = this.#nowIso();
    return this.#activePasskeys(rpId).map((p) => ({
      id: p.id,
      label: p.label,
      deviceType: p.deviceType,
      backedUp: p.backedUp,
      rpId: p.rpId,
      createdAt: p.createdAt,
      lastUsedAt: p.lastUsedAt,
      current: currentCredentialId !== undefined && p.id === currentCredentialId,
      activeSessionCount: this.#ledger.countActiveSessionsByCredential(p.id, nowIso),
    }));
  }

  #mintEnrollmentToken(
    purpose: "initial" | "device" | "recovery",
    origin: string,
    options: { label?: string | null; createdByCredentialId?: string | null; ttlMs?: number } = {},
  ): { token: string; url: string; expiresAt: string } {
    const token = crypto.randomBytes(32).toString("base64url");
    const tokenHash = sha256Hex(token);
    const nowMs = this.#nowMs();
    const createdAt = new Date(nowMs).toISOString();
    const ttlMs = options.ttlMs ?? this.#enrollmentTtlMs;
    const expiresAt = new Date(nowMs + ttlMs).toISOString();
    this.#ledger.createEnrollmentToken({
      tokenHash,
      purpose,
      label: options.label ?? null,
      createdByCredentialId: options.createdByCredentialId ?? null,
      expiresAt,
      createdAt,
    });
    const url = `${origin}/enroll?token=${encodeURIComponent(token)}`;
    return { token, url, expiresAt };
  }

  ensureInitialEnrollmentLink(origin: string, rpId?: string): { token: string; url: string; expiresAt: string } | null {
    if (this.hasEnrolledPasskeys(rpId)) return null;
    return this.#mintEnrollmentToken("initial", origin);
  }

  mintRecoveryEnrollmentLink(origin: string): { token: string; url: string; expiresAt: string } {
    return this.#mintEnrollmentToken("recovery", origin);
  }

  createDeviceEnrollmentLink(
    session: AuthSessionRecord,
    origin: string,
    input: { label?: string; ttlMs?: number } = {},
  ): { token: string; url: string; expiresAt: string } {
    this.requireRecentReauth(session);
    const requestedTtl = input.ttlMs ?? this.#enrollmentTtlMs;
    if (typeof requestedTtl !== "number" || !Number.isFinite(requestedTtl)) {
      throw new AuthError(400, "bad_request", "Invalid enrollment link ttlMs");
    }
    const ttlMs = Math.max(MIN_ENROLLMENT_TTL_MS, Math.min(MAX_ENROLLMENT_TTL_MS, Math.floor(requestedTtl)));
    const label = input.label?.trim() ? input.label.trim() : null;
    const link = this.#mintEnrollmentToken("device", origin, {
      label,
      createdByCredentialId: session.credentialId,
      ttlMs,
    });
    this.#ledger.appendEvent({
      type: "auth.enrollment_link.created",
      ref: "owner",
      commandId: null,
      data: {
        purpose: "device",
        createdByCredentialId: session.credentialId,
        label,
        expiresAt: link.expiresAt,
      },
    });
    return link;
  }

  isValidEnrollmentToken(token: string): boolean {
    if (typeof token !== "string" || token.length < 16) return false;
    const record = this.#ledger.getEnrollmentToken(sha256Hex(token));
    if (!record || record.usedAt !== null) return false;
    return Date.parse(record.expiresAt) > this.#nowMs();
  }

  async beginEnrollment(
    token: string,
    originConfig: PublicOriginConfig,
  ): Promise<{ challengeId: string; options: PublicKeyCredentialCreationOptionsJSON }> {
    if (!this.isValidEnrollmentToken(token)) {
      throw new AuthError(401, "invalid_token", "Enrollment link is invalid or expired");
    }
    const tokenHash = sha256Hex(token);
    const active = this.#activePasskeys(originConfig.rpID);
    const options = await generateRegistrationOptions({
      rpName: this.#rpName,
      rpID: originConfig.rpID,
      userName: "owner",
      userDisplayName: "Neul Owner",
      attestationType: "none",
      excludeCredentials: active.map((p) => ({
        id: p.id,
        ...(p.transports ? { transports: [...p.transports] } : {}),
      })),
      authenticatorSelection: {
        residentKey: "preferred",
        userVerification: "preferred",
      },
    });
    const challengeId = crypto.randomUUID();
    const nowMs = this.#nowMs();
    this.#ledger.createAuthChallenge({
      id: challengeId,
      kind: "register",
      challenge: options.challenge,
      tokenHash,
      expiresAt: new Date(nowMs + this.#challengeTtlMs).toISOString(),
      createdAt: new Date(nowMs).toISOString(),
    });
    return { challengeId, options };
  }

  async finishEnrollment(
    input: {
      readonly token: string;
      readonly challengeId: string;
      readonly response: RegistrationResponseJSON;
      readonly label?: string;
    },
    originConfig: PublicOriginConfig,
  ): Promise<{ passkey: PasskeySummary; session: AuthSessionRecord; cookieHeader: string }> {
    if (typeof input.token !== "string" || !this.isValidEnrollmentToken(input.token)) {
      throw new AuthError(401, "invalid_token", "Enrollment link is invalid or expired");
    }
    const tokenHash = sha256Hex(input.token);
    const tokenRecord = this.#ledger.getEnrollmentToken(tokenHash);
    if (!tokenRecord || tokenRecord.usedAt !== null || Date.parse(tokenRecord.expiresAt) <= this.#nowMs()) {
      throw new AuthError(401, "invalid_token", "Enrollment link is invalid or expired");
    }
    const nowIso = this.#nowIso();
    const challenge = this.#ledger.consumeAuthChallenge(input.challengeId, "register", nowIso);
    if (!challenge || challenge.tokenHash !== tokenHash) {
      throw new AuthError(401, "invalid_token", "Registration challenge is invalid or expired");
    }

    let verification;
    try {
      verification = await verifyRegistrationResponse({
        response: input.response,
        expectedChallenge: challenge.challenge,
        expectedOrigin: [...originConfig.expectedOrigins],
        expectedRPID: originConfig.rpID,
        requireUserVerification: false,
      });
    } catch (error) {
      throw new AuthError(
        401,
        "verification_failed",
        error instanceof Error ? error.message : "Passkey registration verification failed",
      );
    }
    if (!verification.verified || !verification.registrationInfo) {
      throw new AuthError(401, "verification_failed", "Passkey registration verification failed");
    }

    const { credential, credentialDeviceType, credentialBackedUp } = verification.registrationInfo;
    const allPasskeys = this.#loadPasskeys();
    if (allPasskeys.some((p) => p.id === credential.id && p.revokedAt === null)) {
      throw new AuthError(409, "verification_failed", "Passkey is already enrolled");
    }

    const consumed = this.#ledger.consumeEnrollmentToken(tokenHash, nowIso);
    if (!consumed) {
      throw new AuthError(401, "invalid_token", "Enrollment link has already been used or expired");
    }

    const activeCount = allPasskeys.filter((p) => p.revokedAt === null).length;
    const label = input.label?.trim() || tokenRecord.label || `Device ${activeCount + 1}`;
    const record: PasskeyRecord = {
      id: credential.id,
      label,
      publicKey: Buffer.from(credential.publicKey).toString("base64url"),
      counter: credential.counter,
      deviceType: credentialDeviceType,
      backedUp: credentialBackedUp,
      ...(credential.transports ? { transports: [...credential.transports] } : {}),
      rpId: originConfig.rpID,
      createdAt: nowIso,
      lastUsedAt: nowIso,
      revokedAt: null,
    };
    allPasskeys.push(record);
    this.#savePasskeys(allPasskeys);

    const { session, cookieHeader } = this.#issueSession(record.id, originConfig, true);
    this.#ledger.appendEvent({
      type: "auth.passkey.enrolled",
      ref: "owner",
      commandId: null,
      data: {
        credentialId: record.id,
        label: record.label,
        rpId: record.rpId,
        purpose: tokenRecord.purpose,
      },
    });
    return {
      passkey: this.#toSummary(record, record.id),
      session,
      cookieHeader,
    };
  }

  async beginLogin(
    originConfig: PublicOriginConfig,
  ): Promise<{ challengeId: string; options: PublicKeyCredentialRequestOptionsJSON }> {
    const active = this.#activePasskeys(originConfig.rpID);
    if (active.length === 0) {
      throw new AuthError(401, "enrollment_required", "Passkey enrollment required");
    }
    const options = await generateAuthenticationOptions({
      rpID: originConfig.rpID,
      allowCredentials: active.map((p) => ({
        id: p.id,
        ...(p.transports ? { transports: [...p.transports] } : {}),
      })),
      userVerification: "preferred",
    });
    const challengeId = crypto.randomUUID();
    const nowMs = this.#nowMs();
    this.#ledger.createAuthChallenge({
      id: challengeId,
      kind: "authenticate",
      challenge: options.challenge,
      expiresAt: new Date(nowMs + this.#challengeTtlMs).toISOString(),
      createdAt: new Date(nowMs).toISOString(),
    });
    return { challengeId, options };
  }

  async finishLogin(
    input: { readonly challengeId: string; readonly response: AuthenticationResponseJSON },
    originConfig: PublicOriginConfig,
  ): Promise<{ passkey: PasskeySummary; session: AuthSessionRecord; cookieHeader: string }> {
    const nowIso = this.#nowIso();
    const challenge = this.#ledger.consumeAuthChallenge(input.challengeId, "authenticate", nowIso);
    if (!challenge) {
      throw new AuthError(401, "invalid_token", "Authentication challenge is invalid or expired");
    }
    const verified = await this.#verifyAssertion(input.response, challenge.challenge, originConfig);
    // No await between the re-load/re-check and #savePasskeys (closes revoke TOCTOU).
    const postVerifyIso = this.#nowIso();
    const { passkey, allPasskeys } = this.#recheckAndStamp(verified, postVerifyIso, originConfig);
    this.#savePasskeys(allPasskeys);

    const { session, cookieHeader } = this.#issueSession(passkey.id, originConfig, true);
    this.#ledger.appendEvent({
      type: "auth.session.created",
      ref: "owner",
      commandId: null,
      data: { sessionId: session.id, credentialId: passkey.id },
    });
    return {
      passkey: this.#toSummary(passkey, passkey.id),
      session,
      cookieHeader,
    };
  }

  async beginReauth(
    session: AuthSessionRecord,
    originConfig: PublicOriginConfig,
  ): Promise<{ challengeId: string; options: PublicKeyCredentialRequestOptionsJSON }> {
    const active = this.#activePasskeys(originConfig.rpID);
    if (active.length === 0) {
      throw new AuthError(401, "enrollment_required", "Passkey enrollment required");
    }
    const options = await generateAuthenticationOptions({
      rpID: originConfig.rpID,
      allowCredentials: active.map((p) => ({
        id: p.id,
        ...(p.transports ? { transports: [...p.transports] } : {}),
      })),
      userVerification: "preferred",
    });
    const challengeId = crypto.randomUUID();
    const nowMs = this.#nowMs();
    this.#ledger.createAuthChallenge({
      id: challengeId,
      kind: "reauth",
      challenge: options.challenge,
      sessionId: session.id,
      expiresAt: new Date(nowMs + this.#challengeTtlMs).toISOString(),
      createdAt: new Date(nowMs).toISOString(),
    });
    return { challengeId, options };
  }

  async finishReauth(
    session: AuthSessionRecord,
    input: { readonly challengeId: string; readonly response: AuthenticationResponseJSON },
    originConfig: PublicOriginConfig,
  ): Promise<{ session: AuthSessionRecord; reauthenticatedAt: string }> {
    const nowIso = this.#nowIso();
    const challenge = this.#ledger.consumeAuthChallenge(input.challengeId, "reauth", nowIso);
    if (!challenge || challenge.sessionId !== session.id) {
      throw new AuthError(401, "invalid_token", "Re-authentication challenge is invalid or expired");
    }
    const verified = await this.#verifyAssertion(input.response, challenge.challenge, originConfig);
    // No await between the re-load/re-check and persistence (closes revoke TOCTOU).
    const postVerifyIso = this.#nowIso();
    const { passkey, allPasskeys } = this.#recheckAndStamp(verified, postVerifyIso, originConfig);
    if (!this.isSessionValid(session, originConfig.rpID)) {
      throw new AuthError(401, "auth_required", "Session is no longer valid");
    }
    this.#savePasskeys(allPasskeys);

    this.#ledger.updateAuthSessionReauth(session.id, postVerifyIso);
    this.#ledger.appendEvent({
      type: "auth.session.reauthenticated",
      ref: "owner",
      commandId: null,
      data: { sessionId: session.id, credentialId: passkey.id },
    });
    const updated = this.#ledger.getAuthSessionByTokenHash(session.tokenHash) ?? {
      ...session,
      reauthenticatedAt: postVerifyIso,
    };
    return { session: updated, reauthenticatedAt: postVerifyIso };
  }

  #recheckAndStamp(
    verified: { passkey: PasskeyRecord; newCounter: number },
    nowIso: string,
    originConfig: PublicOriginConfig,
  ): { passkey: PasskeyRecord; allPasskeys: PasskeyRecord[] } {
    const { passkey: matched, newCounter } = verified;
    const allPasskeys = this.#loadPasskeys();
    const fresh = allPasskeys.find(
      (p) =>
        p.id === matched.id &&
        p.rpId === matched.rpId &&
        p.createdAt === matched.createdAt &&
        p.publicKey === matched.publicKey &&
        p.revokedAt === null,
    );
    if (!fresh || fresh.rpId !== originConfig.rpID) {
      throw new AuthError(401, "unknown_credential", "Unknown or revoked passkey");
    }
    // Counter monotonicity against the freshly loaded record (concurrent use of same passkey).
    if ((newCounter !== 0 || fresh.counter !== 0) && newCounter <= fresh.counter) {
      throw new AuthError(401, "verification_failed", `Response counter value ${newCounter} was lower than expected ${fresh.counter}`);
    }
    fresh.counter = newCounter;
    fresh.lastUsedAt = nowIso;
    return { passkey: fresh, allPasskeys };
  }

  async #verifyAssertion(
    response: AuthenticationResponseJSON,
    expectedChallenge: string,
    originConfig: PublicOriginConfig,
  ): Promise<{ passkey: PasskeyRecord; newCounter: number }> {
    const allPasskeys = this.#loadPasskeys();
    const passkey = allPasskeys.find(
      (p) => p.id === response.id && p.revokedAt === null && p.rpId === originConfig.rpID,
    );
    if (!passkey) {
      throw new AuthError(401, "unknown_credential", "Unknown or revoked passkey");
    }
    let verification;
    try {
      verification = await verifyAuthenticationResponse({
        response,
        expectedChallenge,
        expectedOrigin: [...originConfig.expectedOrigins],
        expectedRPID: originConfig.rpID,
        credential: {
          id: passkey.id,
          publicKey: new Uint8Array(Buffer.from(passkey.publicKey, "base64url")),
          counter: passkey.counter,
          ...(passkey.transports ? { transports: [...passkey.transports] } : {}),
        },
        requireUserVerification: false,
      });
    } catch (error) {
      throw new AuthError(
        401,
        "verification_failed",
        error instanceof Error ? error.message : "Passkey authentication verification failed",
      );
    }
    if (!verification.verified) {
      throw new AuthError(401, "verification_failed", "Passkey authentication verification failed");
    }
    return { passkey, newCounter: verification.authenticationInfo.newCounter };
  }

  #issueSession(
    credentialId: string,
    originConfig: PublicOriginConfig,
    isFreshAuth: boolean,
  ): { session: AuthSessionRecord; cookieHeader: string } {
    const rawToken = crypto.randomBytes(32).toString("base64url");
    const tokenHash = sha256Hex(rawToken);
    const nowMs = this.#nowMs();
    const createdAt = new Date(nowMs).toISOString();
    const absoluteExpiresAt = new Date(nowMs + this.#maxLifetimeMs).toISOString();
    const expiresAt = new Date(Math.min(nowMs + this.#idleTimeoutMs, nowMs + this.#maxLifetimeMs)).toISOString();
    const reauthenticatedAt = isFreshAuth ? createdAt : new Date(0).toISOString();
    const session = this.#ledger.createAuthSession({
      id: crypto.randomUUID(),
      tokenHash,
      credentialId,
      createdAt,
      expiresAt,
      absoluteExpiresAt,
      reauthenticatedAt,
    });
    const maxAgeSeconds = Math.floor((Date.parse(absoluteExpiresAt) - nowMs) / 1000);
    const cookieHeader = buildSessionCookie(rawToken, originConfig.secureCookie, maxAgeSeconds);
    return { session, cookieHeader };
  }

  authenticateRequest(cookieHeader: string | undefined, rpId?: string): AuthSessionRecord | undefined {
    const cookies = parseCookieHeader(cookieHeader);
    const rawToken = cookies[SESSION_COOKIE_NAME];
    if (!rawToken) return undefined;
    const session = this.#ledger.getAuthSessionByTokenHash(sha256Hex(rawToken));
    if (!session || session.revokedAt !== null) return undefined;
    const nowMs = this.#nowMs();
    const idleExpiryMs = Date.parse(session.expiresAt);
    const absExpiryMs = Date.parse(session.absoluteExpiresAt);
    if (nowMs >= idleExpiryMs || nowMs >= absExpiryMs) return undefined;
    const active = this.#activePasskeys(rpId);
    if (!active.some((p) => p.id === session.credentialId)) return undefined;

    const nextIdleMs = Math.min(nowMs + this.#idleTimeoutMs, absExpiryMs);
    const nowIso = new Date(nowMs).toISOString();
    const nextIdleIso = new Date(nextIdleMs).toISOString();
    if (nextIdleMs > idleExpiryMs || nowIso !== session.lastSeenAt) {
      this.#ledger.touchAuthSession(session.id, nowIso, nextIdleIso);
      return { ...session, lastSeenAt: nowIso, expiresAt: nextIdleIso };
    }
    return session;
  }

  /**
   * Read-only validity check: does NOT touch the idle expiry timestamp.
   * Re-reads the session from the ledger so concurrent revocation is observed.
   */
  isSessionValid(session: AuthSessionRecord, rpId?: string): boolean {
    if (session.revokedAt !== null) return false;
    const current = this.#ledger.getAuthSessionByTokenHash(session.tokenHash);
    if (!current || current.id !== session.id || current.revokedAt !== null) return false;
    const nowMs = this.#nowMs();
    const idleExpiryMs = Date.parse(current.expiresAt);
    const absExpiryMs = Date.parse(current.absoluteExpiresAt);
    if (!Number.isFinite(idleExpiryMs) || !Number.isFinite(absExpiryMs)) return false;
    if (idleExpiryMs <= nowMs || absExpiryMs <= nowMs) return false;
    return this.#activePasskeys(rpId).some((p) => p.id === current.credentialId);
  }

  requireRecentReauth(session: AuthSessionRecord): void {
    const reauthMs = Date.parse(session.reauthenticatedAt);
    const elapsed = this.#nowMs() - reauthMs;
    if (!Number.isFinite(reauthMs) || elapsed < 0 || elapsed > this.#reauthWindowMs) {
      throw new AuthError(403, "reauth_required", "Recent passkey re-authentication required");
    }
  }

  logout(session: AuthSessionRecord, originConfig: PublicOriginConfig): { cookieHeader: string } {
    const nowIso = this.#nowIso();
    const revoked = this.#ledger.revokeAuthSession(session.id, nowIso);
    if (revoked) {
      this.#onSessionsRevoked?.([session.id]);
      this.#ledger.appendEvent({
        type: "auth.session.revoked",
        ref: "owner",
        commandId: null,
        data: { sessionId: session.id, credentialId: session.credentialId, reason: "logout" },
      });
    }
    return { cookieHeader: buildClearSessionCookie(originConfig.secureCookie) };
  }

  revokePasskey(
    session: AuthSessionRecord,
    passkeyId: string,
    rpId?: string,
  ): { revokedPasskeyId: string; revokedSessions: number; selfRevoked: boolean } {
    this.requireRecentReauth(session);
    const allPasskeys = this.#loadPasskeys();
    const actor = allPasskeys.find((p) => p.id === session.credentialId && p.revokedAt === null);
    const scopeRpId = rpId ?? actor?.rpId;
    const active = allPasskeys.filter((p) => p.revokedAt === null && (scopeRpId === undefined || p.rpId === scopeRpId));
    const target = active.find((p) => p.id === passkeyId);
    if (!target) {
      throw new AuthError(404, "passkey_not_found", `Passkey not found: ${passkeyId}`);
    }
    if (active.length <= 1) {
      throw new AuthError(409, "last_passkey", "Cannot revoke the last remaining passkey");
    }
    const nowIso = this.#nowIso();
    target.revokedAt = nowIso;
    this.#savePasskeys(allPasskeys);

    const revokedSessionIds = this.#ledger.revokeAuthSessionsByCredential(passkeyId, nowIso);
    this.#ledger.revokeEnrollmentTokensByCredential(passkeyId, nowIso);
    if (revokedSessionIds.length > 0) {
      this.#onSessionsRevoked?.(revokedSessionIds);
    }
    this.#ledger.appendEvent({
      type: "auth.passkey.revoked",
      ref: "owner",
      commandId: null,
      data: {
        credentialId: passkeyId,
        label: target.label,
        revokedSessions: revokedSessionIds.length,
      },
    });
    return {
      revokedPasskeyId: passkeyId,
      revokedSessions: revokedSessionIds.length,
      selfRevoked: revokedSessionIds.includes(session.id),
    };
  }

  #toSummary(record: PasskeyRecord, currentCredentialId?: string): PasskeySummary {
    return {
      id: record.id,
      label: record.label,
      deviceType: record.deviceType,
      backedUp: record.backedUp,
      rpId: record.rpId,
      createdAt: record.createdAt,
      lastUsedAt: record.lastUsedAt,
      current: currentCredentialId !== undefined && record.id === currentCredentialId,
      activeSessionCount: this.#ledger.countActiveSessionsByCredential(record.id, this.#nowIso()),
    };
  }
}
