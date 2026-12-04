import crypto from "node:crypto";

export type RefKind = "project" | "chat" | "task" | "worker" | "job" | "artifact" | "decision";
export type UuidRefKind = Exclude<RefKind, "project">;
export type PrivacyTier = "public" | "private";
export type CanonicalRef = `${RefKind}:${string}`;

export interface ParsedRef {
  readonly ref: CanonicalRef;
  readonly kind: RefKind;
  readonly id: string;
}

/** Who is asking. Holding a ref grants nothing: access needs a matching scope and a sufficient tier. */
export interface CallerScope {
  readonly scope: string;
  readonly privacyTier: PrivacyTier;
  /** Further scopes the caller is authorized for; `"*"` authorizes every scope. */
  readonly allowedScopes?: readonly string[];
}

export interface RefRecord {
  readonly ref: CanonicalRef;
  readonly kind: RefKind;
  readonly scope: string;
  readonly privacyTier: PrivacyTier;
  readonly metadata: unknown;
  readonly createdAt: string;
}

export interface RefExcerpt {
  readonly content: string;
  readonly truncated: boolean;
  readonly totalBytes: number;
}

export interface ResolvedRef extends RefRecord {
  readonly id: string;
  readonly excerpt?: RefExcerpt;
}

export type RefAccessDeniedReason = "invalid_ref" | "not_found" | "scope_unauthorized" | "privacy_tier";

export class RefAccessDeniedError extends Error {
  readonly reason: RefAccessDeniedReason;
  readonly ref: string;
  constructor(reason: RefAccessDeniedReason, ref: string, message?: string) {
    super(message ?? `ref access denied (${reason}): ${ref}`);
    this.name = "RefAccessDeniedError";
    this.reason = reason;
    this.ref = ref;
  }
}

export const REF_KINDS: readonly RefKind[] = ["project", "chat", "task", "worker", "job", "artifact", "decision"];
export const UUID_REF_KINDS: readonly UuidRefKind[] = ["chat", "task", "worker", "job", "artifact", "decision"];

export const PROJECT_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function isRefKind(value: string): value is RefKind {
  return (REF_KINDS as readonly string[]).includes(value);
}

export function mintRef<K extends UuidRefKind>(kind: K): `${K}:${string}` {
  if (!(UUID_REF_KINDS as readonly string[]).includes(kind)) {
    throw new TypeError(`cannot mint a ref of kind ${String(kind)}`);
  }
  return `${kind}:${crypto.randomUUID()}`;
}

export function projectRef(slug: string): `project:${string}` {
  if (!PROJECT_SLUG_PATTERN.test(slug)) throw new TypeError(`invalid project slug: ${slug}`);
  return `project:${slug}`;
}

/** Parses a canonical ref; returns `undefined` for anything that is not exactly `<kind>:<id>` under the ID rules. */
export function parseRef(raw: string): ParsedRef | undefined {
  if (typeof raw !== "string") return undefined;
  const colon = raw.indexOf(":");
  if (colon <= 0 || raw.indexOf(":", colon + 1) !== -1) return undefined;
  const kind = raw.slice(0, colon);
  const id = raw.slice(colon + 1);
  if (!isRefKind(kind)) return undefined;
  const valid = kind === "project" ? PROJECT_SLUG_PATTERN.test(id) : UUID_PATTERN.test(id);
  if (!valid) return undefined;
  return { ref: raw as CanonicalRef, kind, id };
}

export function isCanonicalRef(raw: unknown): raw is CanonicalRef {
  return typeof raw === "string" && parseRef(raw) !== undefined;
}

export interface DisplayAliasContext {
  /** Project slug, for task aliases (`#<slug>/<first-8>`). */
  readonly projectSlug?: string;
  /** Worker role, for worker aliases (`@<role>/<first-8>`). */
  readonly role?: string;
}

/** UI-only alias; always maps back to exactly one canonical ref. */
export function formatDisplayAlias(ref: CanonicalRef | string, context: DisplayAliasContext = {}): string {
  const parsed = parseRef(ref);
  if (!parsed) throw new TypeError(`not a canonical ref: ${ref}`);
  const short = parsed.id.slice(0, 8);
  switch (parsed.kind) {
    case "project":
      return `#${parsed.id}`;
    case "chat":
      return `chat:${short}`;
    case "task":
      return context.projectSlug ? `#${context.projectSlug}/${short}` : `task/${short}`;
    case "worker":
      return context.role ? `@${context.role}/${short}` : `worker/${short}`;
    case "job":
      return `job/${short}`;
    case "artifact":
      return `artifact/${short}`;
    case "decision":
      return `decision/${short}`;
  }
}

export function isPrivacyTier(value: unknown): value is PrivacyTier {
  return value === "public" || value === "private";
}

export function tierRank(tier: PrivacyTier): number {
  return tier === "private" ? 1 : 0;
}

/** A receiver (caller) may see data only when its tier is equal or higher than the data's tier. */
export function canAccessTier(callerTier: PrivacyTier, dataTier: PrivacyTier): boolean {
  if (!isPrivacyTier(callerTier) || !isPrivacyTier(dataTier)) return false;
  return tierRank(callerTier) >= tierRank(dataTier);
}

/** Whether `caller` is authorized for data owned by `scope`. */
export function isScopeAuthorized(caller: CallerScope, scope: string): boolean {
  if (caller.scope === scope) return true;
  const allowed = caller.allowedScopes ?? [];
  return allowed.includes("*") || allowed.includes(scope);
}
