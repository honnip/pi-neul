import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync, type SQLInputValue, type SQLOutputValue, type StatementSync } from "node:sqlite";
import {
  type CallerScope,
  type CanonicalRef,
  type PrivacyTier,
  type RefExcerpt,
  type RefKind,
  type RefRecord,
  type ResolvedRef,
  RefAccessDeniedError,
  canAccessTier,
  isPrivacyTier,
  isScopeAuthorized,
  mintRef,
  parseRef,
  tierRank,
} from "./refs.ts";
import type {
  ChatRecord,
  DeliveryMode,
  GitObjectFormat,
  InstructionMode,
  InstructionRecord,
  InstructionStatus,
  NotificationRecord,
  ProjectReadiness,
  ProjectRecord,
  ProjectSourceType,
  ProjectStatus,
  QuestionOption,
  TaskActivityRecord,
  TaskOriginKind,
  TaskRecord,
  TaskStatus,
  TurnRecord,
  TurnStatus,
} from "./services.ts";

// ---------------------------------------------------------------------------------------------------------------
// Envelopes
// ---------------------------------------------------------------------------------------------------------------

export type CommandStatus = "recorded" | "dispatched" | "completed" | "uncertain" | "failed";

export interface CommandRecord {
  id: string;
  scope: string;
  type: string;
  payloadHash: string;
  expectedVersion: number | null;
  status: CommandStatus;
  result: unknown | null;
  createdAt: string;
  updatedAt: string;
}

export type StoredCommandRecord = CommandRecord & { payload: unknown };

export interface EventRecord {
  seq: number;
  ts: string;
  type: string;
  ref: string;
  commandId: string | null;
  data: unknown;
}

export type DecisionStatus = "open" | "resolved" | "cancelled";

export interface DecisionRecord {
  ref: CanonicalRef;
  kind: string;
  status: DecisionStatus;
  commandScope: string;
  commandId: string;
  /** Ref of the entity the decision is about (the command's event ref). */
  subjectRef: string;
  privacyTier: PrivacyTier;
  details: unknown;
  resolution: unknown | null;
  createdAt: string;
  updatedAt: string;
}

export interface WriteIntentRecord {
  id: number;
  commandScope: string;
  commandId: string;
  ref: string;
  path: string;
  operation: string;
  beforeHash: string | null;
  expectedAfterHash: string | null;
  details: unknown;
  createdAt: string;
}

export interface WorkerSessionRecord {
  workerRef: CanonicalRef;
  scope: string;
  role: string;
  sessionKey: string;
  privacyTier: PrivacyTier;
  /** Pi Durable `ConversationId` (a number); `null` until the host attaches a conversation. */
  conversationId: number | null;
  primary: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface LedgerPragmas {
  journalMode: string;
  synchronous: number;
  foreignKeys: boolean;
  busyTimeout: number;
}

export interface RecordCommandInput {
  id: string;
  scope: string;
  type: string;
  payload: unknown;
  expectedVersion: number | null;
  /** Canonical ref of the affected entity, used for the `command.recorded` event. */
  ref: string;
}

export type RecordCommandResult =
  | { outcome: "recorded"; command: CommandRecord; version: number }
  | { outcome: "deduplicated"; command: CommandRecord };

export interface MarkUncertainInput {
  scope: string;
  id: string;
  ref: string;
  decisionKind: string;
  details: unknown;
  privacyTier: PrivacyTier;
}

export interface MarkUncertainResult {
  outcome: "opened" | "existing";
  decision: DecisionRecord;
  command: CommandRecord;
}

export interface AppendEventInput {
  type: string;
  ref: string;
  commandId?: string | null;
  data?: unknown;
}

export interface ListEventsQuery {
  afterSeq?: number;
  ref?: string;
  type?: string;
  limit?: number;
}

export interface ListDecisionsQuery {
  status?: DecisionStatus;
  commandScope?: string;
  kind?: string;
}

export interface RecordWriteIntentInput {
  commandScope: string;
  commandId: string;
  ref: string;
  path: string;
  operation: string;
  beforeHash?: string | null;
  expectedAfterHash?: string | null;
  details?: unknown;
}

export interface ListWriteIntentsQuery {
  commandScope?: string;
  commandId?: string;
}

export interface RegisterRefInput {
  ref: CanonicalRef;
  scope: string;
  privacyTier: PrivacyTier;
  metadata?: unknown;
}

export interface GetOrCreateWorkerSessionInput {
  scope: string;
  role: string;
  privacyTier: PrivacyTier;
  /** Distinguishes several workers of one role in one scope (e.g. `impl` workers); default `""`. */
  sessionKey?: string;
  primary?: boolean;
  conversationId?: number | null;
}

export interface AuthSessionRecord {
  id: string;
  tokenHash: string;
  credentialId: string;
  createdAt: string;
  lastSeenAt: string;
  expiresAt: string;
  absoluteExpiresAt: string;
  reauthenticatedAt: string;
  revokedAt: string | null;
}

export type EnrollmentPurpose = "initial" | "device" | "recovery";

export interface EnrollmentTokenRecord {
  tokenHash: string;
  purpose: EnrollmentPurpose;
  label: string | null;
  createdByCredentialId: string | null;
  expiresAt: string;
  usedAt: string | null;
  createdAt: string;
}

export type AuthChallengeKind = "register" | "authenticate" | "reauth";

export interface AuthChallengeRecord {
  id: string;
  kind: AuthChallengeKind;
  challenge: string;
  tokenHash: string | null;
  sessionId: string | null;
  expiresAt: string;
  usedAt: string | null;
  createdAt: string;
}

export interface CreateEnrollmentTokenInput {
  tokenHash: string;
  purpose: EnrollmentPurpose;
  label?: string | null;
  createdByCredentialId?: string | null;
  expiresAt: string;
  createdAt?: string;
}

export interface CreateAuthChallengeInput {
  id: string;
  kind: AuthChallengeKind;
  challenge: string;
  tokenHash?: string | null;
  sessionId?: string | null;
  expiresAt: string;
  createdAt?: string;
}

export interface CreateAuthSessionInput {
  id: string;
  tokenHash: string;
  credentialId: string;
  createdAt: string;
  expiresAt: string;
  absoluteExpiresAt: string;
  reauthenticatedAt: string;
}

export interface OpenQuestionDecisionInput {
  scopeRef: string;
  subjectRef: string;
  privacyTier: PrivacyTier;
  question: string;
  title?: string;
  options?: readonly QuestionOption[];
  allowFreeform?: boolean;
  toolCallId?: string;
  piTaskId?: number;
  commandId?: string;
}

export interface UpsertProjectInput {
  projectRef: string;
  slug: string;
  name: string;
  sourceType: ProjectSourceType;
  sourceUri?: string | null;
  credentialSecretName?: string | null;
  privacyTier: PrivacyTier;
  deliveryMode: DeliveryMode;
  defaultBranch: string;
  objectFormat: GitObjectFormat;
  repoPath: string;
  headCommit?: string | null;
  status: ProjectStatus;
  readiness: ProjectReadiness;
  lastSyncedAt?: string | null;
  lastError?: string | null;
}

export interface CreateChatInput {
  chatRef: string;
  title: string;
  privacyTier: PrivacyTier;
  cwd: string;
  conversationId: number;
  workerSessionRef: string;
  activeTurnRef?: string | null;
}

export interface UpdateChatInput {
  title?: string;
  cwd?: string;
  activeTurnRef?: string | null;
  archivedAt?: string | null;
}

export interface CreateTaskInput {
  taskRef: string;
  projectRef: string;
  originKind: TaskOriginKind;
  originChatRef?: string | null;
  title: string;
  prompt: string;
  status?: TaskStatus;
  privacyTier: PrivacyTier;
  deliveryMode: DeliveryMode;
  branch?: string | null;
  baseCommit?: string | null;
  headCommit?: string | null;
  worktreePath?: string | null;
  worktreeDirty?: boolean;
  workerSessionRef?: string | null;
  conversationId?: number | null;
  summary?: string | null;
  error?: string | null;
}

export interface UpdateTaskInput {
  status?: TaskStatus;
  branch?: string | null;
  baseCommit?: string | null;
  headCommit?: string | null;
  worktreePath?: string | null;
  worktreeDirty?: boolean;
  workerSessionRef?: string | null;
  conversationId?: number | null;
  summary?: string | null;
  error?: string | null;
  completedAt?: string | null;
}

export interface CreateTurnInput {
  turnRef: string;
  chatRef: string;
  scopeRef: string;
  conversationId: number;
  prompt: string;
  submissionId?: number | null;
}

export interface UpdateTurnInput {
  status?: TurnStatus;
  submissionId?: number | null;
  error?: string | null;
  completedAt?: string | null;
}

export interface CreateInstructionInput {
  instructionRef?: string;
  scopeRef: string;
  targetTurnRef?: string | null;
  mode: InstructionMode;
  content: string;
  clientRequestId?: string | null;
  status?: InstructionStatus;
  submissionId?: number | null;
  reason?: string | null;
}

export interface UpdateInstructionInput {
  status?: InstructionStatus;
  submissionId?: number | null;
  reason?: string | null;
}

export interface UpsertNotificationInput {
  notificationRef?: string;
  kind: string;
  ref: string;
  scopeRef: string;
  title: string;
  body: string;
  status?: "unread" | "read" | "resolved";
  data?: Record<string, unknown> | null;
}

export type ExcerptReader = (ref: CanonicalRef) => RefExcerpt | undefined;

// ---------------------------------------------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------------------------------------------

export class CommandConflictError extends Error {
  readonly scope: string;
  readonly id: string;
  readonly existingPayloadHash: string;
  readonly payloadHash: string;
  constructor(scope: string, id: string, existingPayloadHash: string, payloadHash: string) {
    super(`command ${scope}/${id} already recorded with a different type or payload`);
    this.name = "CommandConflictError";
    this.scope = scope;
    this.id = id;
    this.existingPayloadHash = existingPayloadHash;
    this.payloadHash = payloadHash;
  }
}

export class VersionConflictError extends Error {
  readonly scope: string;
  readonly expectedVersion: number;
  readonly actualVersion: number;
  constructor(scope: string, expectedVersion: number, actualVersion: number) {
    super(`scope ${scope} is at version ${actualVersion}, expected ${expectedVersion}`);
    this.name = "VersionConflictError";
    this.scope = scope;
    this.expectedVersion = expectedVersion;
    this.actualVersion = actualVersion;
  }
}

export class DecisionConflictError extends Error {
  readonly decisionRef: string;
  readonly status: DecisionStatus | "missing";
  constructor(decisionRef: string, status: DecisionStatus | "missing") {
    super(`decision ${decisionRef} is ${status}, not open`);
    this.name = "DecisionConflictError";
    this.decisionRef = decisionRef;
    this.status = status;
  }
}

/** A ref is already registered with a different owning scope or privacy tier. */
export class RefConflictError extends Error {
  readonly ref: string;
  constructor(ref: string, field: "scope" | "privacyTier", existing: string, requested: string) {
    super(`ref ${ref} is already registered with ${field} ${existing}, not ${requested}`);
    this.name = "RefConflictError";
    this.ref = ref;
  }
}

/** A worker session exists for `(scope, role, sessionKey)` but with a different tier or conversation binding. */
export class WorkerSessionConflictError extends Error {
  readonly workerRef: string;
  constructor(workerRef: string, message: string) {
    super(`worker session ${workerRef}: ${message}`);
    this.name = "WorkerSessionConflictError";
    this.workerRef = workerRef;
  }
}

/** A command transition was requested from a state that does not allow it (or the command does not exist). */
export class CommandStateError extends Error {
  readonly scope: string;
  readonly id: string;
  readonly status: CommandStatus | "missing";
  constructor(scope: string, id: string, status: CommandStatus | "missing", action: string) {
    super(`cannot ${action} command ${scope}/${id} in status ${status}`);
    this.name = "CommandStateError";
    this.scope = scope;
    this.id = id;
    this.status = status;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Canonical JSON
// ---------------------------------------------------------------------------------------------------------------

function canonicalize(value: unknown, inArray: boolean): string | undefined {
  if (value !== null && typeof value === "object" && typeof (value as { toJSON?: unknown }).toJSON === "function") {
    value = (value as { toJSON: () => unknown }).toJSON();
  }
  if (value === null) return "null";
  switch (typeof value) {
    case "string":
    case "boolean":
      return JSON.stringify(value);
    case "number":
      return Number.isFinite(value) ? JSON.stringify(value) : "null";
    case "bigint":
      throw new TypeError("canonicalJson cannot encode bigint");
    case "undefined":
    case "function":
    case "symbol":
      return inArray ? "null" : undefined;
    case "object":
      break;
  }
  if (Array.isArray(value)) {
    // Index loop (not map/forEach) so sparse holes encode as null instead of producing invalid "[,]".
    const items: string[] = [];
    for (let i = 0; i < value.length; i++) items.push(canonicalize(value[i], true) ?? "null");
    return `[${items.join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const parts: string[] = [];
  for (const key of Object.keys(obj).sort()) {
    const encoded = canonicalize(obj[key], false);
    if (encoded !== undefined) parts.push(`${JSON.stringify(key)}:${encoded}`);
  }
  return `{${parts.join(",")}}`;
}

/** JSON with recursively sorted object keys; `undefined` properties are omitted (as `JSON.stringify` does). */
export function canonicalJson(value: unknown): string {
  return canonicalize(value, false) ?? "null";
}

/** SHA-256 hex digest of the canonical JSON of `payload`. */
export function hashPayload(payload: unknown): string {
  return sha256Hex(canonicalJson(payload));
}

function sha256Hex(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

// ---------------------------------------------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------------------------------------------

const SCHEMA = `
CREATE TABLE IF NOT EXISTS commands (
  scope TEXT NOT NULL,
  id TEXT NOT NULL,
  type TEXT NOT NULL,
  payload TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  expected_version INTEGER,
  status TEXT NOT NULL CHECK (status IN ('recorded','dispatched','completed','uncertain','failed')),
  result TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (scope, id)
);
CREATE INDEX IF NOT EXISTS commands_status ON commands(status);

CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  type TEXT NOT NULL,
  ref TEXT NOT NULL,
  command_id TEXT,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS events_ref ON events(ref, seq);

CREATE TABLE IF NOT EXISTS scope_versions (
  scope TEXT PRIMARY KEY,
  version INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS refs (
  ref TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  scope TEXT NOT NULL,
  privacy_tier TEXT NOT NULL CHECK (privacy_tier IN ('public','private')),
  metadata TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS decisions (
  ref TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('open','resolved','cancelled')),
  command_scope TEXT NOT NULL,
  command_id TEXT NOT NULL,
  subject_ref TEXT NOT NULL,
  privacy_tier TEXT NOT NULL CHECK (privacy_tier IN ('public','private')),
  details TEXT NOT NULL,
  resolution TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (command_scope, command_id, kind),
  FOREIGN KEY (command_scope, command_id) REFERENCES commands(scope, id)
);
CREATE INDEX IF NOT EXISTS decisions_open ON decisions(command_scope, kind, status);

CREATE TABLE IF NOT EXISTS write_intents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  command_scope TEXT NOT NULL,
  command_id TEXT NOT NULL,
  ref TEXT NOT NULL,
  path TEXT NOT NULL,
  operation TEXT NOT NULL,
  before_hash TEXT,
  expected_after_hash TEXT,
  details TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (command_scope, command_id) REFERENCES commands(scope, id)
);
CREATE INDEX IF NOT EXISTS write_intents_command ON write_intents(command_scope, command_id);

CREATE TABLE IF NOT EXISTS worker_sessions (
  worker_ref TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  role TEXT NOT NULL,
  session_key TEXT NOT NULL,
  privacy_tier TEXT NOT NULL CHECK (privacy_tier IN ('public','private')),
  conversation_id INTEGER UNIQUE,
  is_primary INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (scope, role, session_key)
);
CREATE UNIQUE INDEX IF NOT EXISTS worker_sessions_primary ON worker_sessions(scope) WHERE is_primary = 1;

CREATE TABLE IF NOT EXISTS auth_enrollment_tokens (
  token_hash TEXT PRIMARY KEY,
  purpose TEXT NOT NULL CHECK (purpose IN ('initial','device','recovery')),
  label TEXT,
  created_by_credential_id TEXT,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS auth_challenges (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('register','authenticate','reauth')),
  challenge TEXT NOT NULL,
  token_hash TEXT,
  session_id TEXT,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS auth_sessions (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  credential_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  absolute_expires_at TEXT NOT NULL,
  reauthenticated_at TEXT NOT NULL,
  revoked_at TEXT
);
CREATE INDEX IF NOT EXISTS auth_sessions_credential ON auth_sessions(credential_id);

CREATE TABLE IF NOT EXISTS projects (
  ref TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  source_type TEXT NOT NULL CHECK (source_type IN ('empty','git_url','server_path')),
  source_uri TEXT,
  credential_secret_name TEXT,
  privacy_tier TEXT NOT NULL CHECK (privacy_tier IN ('public','private')),
  delivery_mode TEXT NOT NULL CHECK (delivery_mode IN ('local_merge','pr')),
  default_branch TEXT NOT NULL,
  object_format TEXT NOT NULL CHECK (object_format IN ('sha1','sha256')),
  repo_path TEXT NOT NULL,
  head_commit TEXT,
  status TEXT NOT NULL CHECK (status IN ('ready','error')),
  readiness TEXT NOT NULL,
  last_synced_at TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS chats (
  ref TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  privacy_tier TEXT NOT NULL CHECK (privacy_tier IN ('public','private')),
  cwd TEXT NOT NULL,
  conversation_id INTEGER NOT NULL UNIQUE,
  worker_session_ref TEXT NOT NULL UNIQUE,
  active_turn_ref TEXT,
  archived_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
  ref TEXT PRIMARY KEY,
  project_ref TEXT NOT NULL,
  origin_kind TEXT NOT NULL CHECK (origin_kind IN ('board','chat')),
  origin_chat_ref TEXT,
  title TEXT NOT NULL,
  prompt TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued','running','waiting_owner','paused','completed','failed','cancelled')),
  privacy_tier TEXT NOT NULL CHECK (privacy_tier IN ('public','private')),
  delivery_mode TEXT NOT NULL CHECK (delivery_mode IN ('local_merge','pr')),
  branch TEXT,
  base_commit TEXT,
  head_commit TEXT,
  worktree_path TEXT,
  worktree_dirty INTEGER NOT NULL DEFAULT 0,
  worker_session_ref TEXT,
  conversation_id INTEGER,
  summary TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT,
  FOREIGN KEY (project_ref) REFERENCES projects(ref)
);
CREATE INDEX IF NOT EXISTS tasks_project_status ON tasks(project_ref, status);
CREATE INDEX IF NOT EXISTS tasks_origin_chat ON tasks(origin_chat_ref);

CREATE TABLE IF NOT EXISTS task_activity (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_ref TEXT NOT NULL,
  kind TEXT NOT NULL,
  message TEXT NOT NULL,
  data TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY (task_ref) REFERENCES tasks(ref)
);
CREATE INDEX IF NOT EXISTS task_activity_task ON task_activity(task_ref, id);

CREATE TABLE IF NOT EXISTS turns (
  ref TEXT PRIMARY KEY,
  chat_ref TEXT NOT NULL,
  scope_ref TEXT NOT NULL,
  conversation_id INTEGER NOT NULL,
  prompt TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running','completed','failed','cancelled')),
  submission_id INTEGER,
  error TEXT,
  started_at TEXT NOT NULL,
  completed_at TEXT
);
CREATE INDEX IF NOT EXISTS turns_scope ON turns(scope_ref, started_at);

CREATE TABLE IF NOT EXISTS instructions (
  ref TEXT PRIMARY KEY,
  scope_ref TEXT NOT NULL,
  target_turn_ref TEXT,
  mode TEXT NOT NULL CHECK (mode IN ('queue','steer')),
  content TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued','dispatched','cancelled','missed','completed','failed')),
  client_request_id TEXT,
  submission_id INTEGER,
  reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS instructions_scope_status ON instructions(scope_ref, status, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS instructions_client_req ON instructions(scope_ref, client_request_id) WHERE client_request_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS notifications (
  ref TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  entity_ref TEXT NOT NULL,
  scope_ref TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('unread','read','resolved')),
  data TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  resolved_at TEXT,
  UNIQUE (kind, entity_ref)
);
CREATE INDEX IF NOT EXISTS notifications_status ON notifications(status, created_at);
`;

// ---------------------------------------------------------------------------------------------------------------
// Row helpers
// ---------------------------------------------------------------------------------------------------------------

type Row = Record<string, SQLOutputValue>;

function text(row: Row, key: string): string {
  const value = row[key];
  if (typeof value !== "string") throw new TypeError(`ledger column ${key} is not text`);
  return value;
}

function textOrNull(row: Row, key: string): string | null {
  const value = row[key];
  return value === null || value === undefined ? null : String(value);
}

function int(row: Row, key: string): number {
  const value = row[key];
  if (typeof value === "number") return value;
  if (typeof value === "bigint") return Number(value);
  throw new TypeError(`ledger column ${key} is not an integer`);
}

function intOrNull(row: Row, key: string): number | null {
  const value = row[key];
  return value === null || value === undefined ? null : int(row, key);
}

function json(row: Row, key: string): unknown {
  const value = textOrNull(row, key);
  return value === null ? null : (JSON.parse(value) as unknown);
}

function encode(value: unknown): string {
  return canonicalJson(value === undefined ? null : value);
}

function tier(row: Row, key: string): PrivacyTier {
  const value = text(row, key);
  if (!isPrivacyTier(value)) throw new TypeError(`ledger column ${key} holds an unknown tier: ${value}`);
  return value;
}

function nowIso(): string {
  return new Date().toISOString();
}

function toCommand(row: Row): CommandRecord {
  return {
    id: text(row, "id"),
    scope: text(row, "scope"),
    type: text(row, "type"),
    payloadHash: text(row, "payload_hash"),
    expectedVersion: intOrNull(row, "expected_version"),
    status: text(row, "status") as CommandStatus,
    result: json(row, "result"),
    createdAt: text(row, "created_at"),
    updatedAt: text(row, "updated_at"),
  };
}

function toEvent(row: Row): EventRecord {
  return {
    seq: int(row, "seq"),
    ts: text(row, "ts"),
    type: text(row, "type"),
    ref: text(row, "ref"),
    commandId: textOrNull(row, "command_id"),
    data: json(row, "data"),
  };
}

function toDecision(row: Row): DecisionRecord {
  return {
    ref: text(row, "ref") as CanonicalRef,
    kind: text(row, "kind"),
    status: text(row, "status") as DecisionStatus,
    commandScope: text(row, "command_scope"),
    commandId: text(row, "command_id"),
    subjectRef: text(row, "subject_ref"),
    privacyTier: tier(row, "privacy_tier"),
    details: json(row, "details"),
    resolution: json(row, "resolution"),
    createdAt: text(row, "created_at"),
    updatedAt: text(row, "updated_at"),
  };
}

function toRefRecord(row: Row): RefRecord {
  return {
    ref: text(row, "ref") as CanonicalRef,
    kind: text(row, "kind") as RefKind,
    scope: text(row, "scope"),
    privacyTier: tier(row, "privacy_tier"),
    metadata: json(row, "metadata"),
    createdAt: text(row, "created_at"),
  };
}

function toWriteIntent(row: Row): WriteIntentRecord {
  return {
    id: int(row, "id"),
    commandScope: text(row, "command_scope"),
    commandId: text(row, "command_id"),
    ref: text(row, "ref"),
    path: text(row, "path"),
    operation: text(row, "operation"),
    beforeHash: textOrNull(row, "before_hash"),
    expectedAfterHash: textOrNull(row, "expected_after_hash"),
    details: json(row, "details"),
    createdAt: text(row, "created_at"),
  };
}

function toWorkerSession(row: Row): WorkerSessionRecord {
  return {
    workerRef: text(row, "worker_ref") as CanonicalRef,
    scope: text(row, "scope"),
    role: text(row, "role"),
    sessionKey: text(row, "session_key"),
    privacyTier: tier(row, "privacy_tier"),
    conversationId: intOrNull(row, "conversation_id"),
    primary: int(row, "is_primary") === 1,
    createdAt: text(row, "created_at"),
    updatedAt: text(row, "updated_at"),
  };
}

function toEnrollmentToken(row: Row): EnrollmentTokenRecord {
  return {
    tokenHash: text(row, "token_hash"),
    purpose: text(row, "purpose") as EnrollmentPurpose,
    label: textOrNull(row, "label"),
    createdByCredentialId: textOrNull(row, "created_by_credential_id"),
    expiresAt: text(row, "expires_at"),
    usedAt: textOrNull(row, "used_at"),
    createdAt: text(row, "created_at"),
  };
}

function toAuthChallenge(row: Row): AuthChallengeRecord {
  return {
    id: text(row, "id"),
    kind: text(row, "kind") as AuthChallengeKind,
    challenge: text(row, "challenge"),
    tokenHash: textOrNull(row, "token_hash"),
    sessionId: textOrNull(row, "session_id"),
    expiresAt: text(row, "expires_at"),
    usedAt: textOrNull(row, "used_at"),
    createdAt: text(row, "created_at"),
  };
}

function toAuthSession(row: Row): AuthSessionRecord {
  return {
    id: text(row, "id"),
    tokenHash: text(row, "token_hash"),
    credentialId: text(row, "credential_id"),
    createdAt: text(row, "created_at"),
    lastSeenAt: text(row, "last_seen_at"),
    expiresAt: text(row, "expires_at"),
    absoluteExpiresAt: text(row, "absolute_expires_at"),
    reauthenticatedAt: text(row, "reauthenticated_at"),
    revokedAt: textOrNull(row, "revoked_at"),
  };
}

function asNullableObject(value: unknown): Record<string, unknown> | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  return { value };
}

function toProject(row: Row): ProjectRecord {
  return {
    projectRef: text(row, "ref"),
    slug: text(row, "slug"),
    name: text(row, "name"),
    sourceType: text(row, "source_type") as ProjectSourceType,
    sourceUri: textOrNull(row, "source_uri"),
    credentialSecretName: textOrNull(row, "credential_secret_name"),
    privacyTier: tier(row, "privacy_tier"),
    deliveryMode: text(row, "delivery_mode") as DeliveryMode,
    defaultBranch: text(row, "default_branch"),
    objectFormat: text(row, "object_format") as GitObjectFormat,
    repoPath: text(row, "repo_path"),
    headCommit: textOrNull(row, "head_commit"),
    status: text(row, "status") as ProjectStatus,
    readiness: json(row, "readiness") as ProjectReadiness,
    lastSyncedAt: textOrNull(row, "last_synced_at"),
    lastError: textOrNull(row, "last_error"),
    createdAt: text(row, "created_at"),
    updatedAt: text(row, "updated_at"),
  };
}

function toChat(row: Row): ChatRecord {
  return {
    chatRef: text(row, "ref"),
    title: text(row, "title"),
    privacyTier: tier(row, "privacy_tier"),
    cwd: text(row, "cwd"),
    conversationId: int(row, "conversation_id"),
    workerSessionRef: text(row, "worker_session_ref"),
    activeTurnRef: textOrNull(row, "active_turn_ref"),
    archivedAt: textOrNull(row, "archived_at"),
    createdAt: text(row, "created_at"),
    updatedAt: text(row, "updated_at"),
  };
}

function toTask(row: Row): TaskRecord {
  return {
    taskRef: text(row, "ref"),
    projectRef: text(row, "project_ref"),
    originKind: text(row, "origin_kind") as TaskOriginKind,
    originChatRef: textOrNull(row, "origin_chat_ref"),
    title: text(row, "title"),
    prompt: text(row, "prompt"),
    status: text(row, "status") as TaskStatus,
    privacyTier: tier(row, "privacy_tier"),
    deliveryMode: text(row, "delivery_mode") as DeliveryMode,
    branch: textOrNull(row, "branch"),
    baseCommit: textOrNull(row, "base_commit"),
    headCommit: textOrNull(row, "head_commit"),
    worktreePath: textOrNull(row, "worktree_path"),
    worktreeDirty: int(row, "worktree_dirty") === 1,
    workerSessionRef: textOrNull(row, "worker_session_ref"),
    conversationId: intOrNull(row, "conversation_id"),
    summary: textOrNull(row, "summary"),
    error: textOrNull(row, "error"),
    createdAt: text(row, "created_at"),
    updatedAt: text(row, "updated_at"),
    completedAt: textOrNull(row, "completed_at"),
  };
}

function toTaskActivity(row: Row): TaskActivityRecord {
  return {
    activityId: int(row, "id"),
    taskRef: text(row, "task_ref"),
    kind: text(row, "kind"),
    message: text(row, "message"),
    data: asNullableObject(json(row, "data")),
    createdAt: text(row, "created_at"),
  };
}

function toTurn(row: Row): TurnRecord {
  return {
    turnRef: text(row, "ref"),
    chatRef: text(row, "chat_ref"),
    scopeRef: text(row, "scope_ref"),
    conversationId: int(row, "conversation_id"),
    prompt: text(row, "prompt"),
    status: text(row, "status") as TurnStatus,
    submissionId: intOrNull(row, "submission_id"),
    error: textOrNull(row, "error"),
    startedAt: text(row, "started_at"),
    completedAt: textOrNull(row, "completed_at"),
  };
}

function toInstruction(row: Row): InstructionRecord {
  return {
    instructionRef: text(row, "ref"),
    scopeRef: text(row, "scope_ref"),
    targetTurnRef: textOrNull(row, "target_turn_ref"),
    mode: text(row, "mode") as InstructionMode,
    content: text(row, "content"),
    status: text(row, "status") as InstructionStatus,
    clientRequestId: textOrNull(row, "client_request_id"),
    submissionId: intOrNull(row, "submission_id"),
    reason: textOrNull(row, "reason"),
    createdAt: text(row, "created_at"),
    updatedAt: text(row, "updated_at"),
  };
}

function toNotification(row: Row): NotificationRecord {
  return {
    notificationRef: text(row, "ref"),
    kind: text(row, "kind"),
    ref: text(row, "entity_ref"),
    scopeRef: text(row, "scope_ref"),
    title: text(row, "title"),
    body: text(row, "body"),
    status: text(row, "status") as "unread" | "read" | "resolved",
    data: asNullableObject(json(row, "data")),
    createdAt: text(row, "created_at"),
    updatedAt: text(row, "updated_at"),
    resolvedAt: textOrNull(row, "resolved_at"),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Ledger
// ---------------------------------------------------------------------------------------------------------------

/** Neul's SQLite ledger (`ledger/neul.db`): commands, events, decisions, refs, write intents and worker sessions. */
export class Ledger {
  readonly path: string;
  readonly #db: DatabaseSync;
  readonly #statements = new Map<string, StatementSync>();
  readonly #eventListeners = new Set<(event: EventRecord) => void>();
  #txEvents: EventRecord[] = [];

  constructor(dbPath: string) {
    this.path = dbPath;
    if (dbPath !== ":memory:") fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.#db = new DatabaseSync(dbPath);
    this.#db.exec("PRAGMA journal_mode = WAL");
    this.#db.exec("PRAGMA synchronous = FULL");
    this.#db.exec("PRAGMA foreign_keys = ON");
    this.#db.exec("PRAGMA busy_timeout = 5000");
    this.#db.exec(SCHEMA);
  }

  static open(dbPath: string): Ledger {
    return new Ledger(dbPath);
  }

  // -- infrastructure -------------------------------------------------------------------------------------------

  #stmt(sql: string): StatementSync {
    let statement = this.#statements.get(sql);
    if (!statement) {
      statement = this.#db.prepare(sql);
      this.#statements.set(sql, statement);
    }
    return statement;
  }

  #get(sql: string, ...params: SQLInputValue[]): Row | undefined {
    return this.#stmt(sql).get(...params);
  }

  #all(sql: string, ...params: SQLInputValue[]): Row[] {
    return this.#stmt(sql).all(...params);
  }

  #run(sql: string, ...params: SQLInputValue[]): { changes: number; lastInsertRowid: number } {
    const result = this.#stmt(sql).run(...params);
    return { changes: Number(result.changes), lastInsertRowid: Number(result.lastInsertRowid) };
  }

  #notifyEvents(events: readonly EventRecord[]): void {
    if (this.#eventListeners.size === 0) return;
    for (const event of events) {
      for (const listener of [...this.#eventListeners]) {
        try {
          listener(event);
        } catch {
          // Isolate listener failures from ledger commits.
        }
      }
    }
  }

  /** Runs `fn` inside `BEGIN IMMEDIATE ... COMMIT`, rolling back on any throw. Nested calls join the outer TX. */
  #transaction<T>(fn: () => T): T {
    if (this.#db.isTransaction) return fn();
    this.#db.exec("BEGIN IMMEDIATE");
    let result: T;
    let committedEvents: EventRecord[] = [];
    try {
      result = fn();
      this.#db.exec("COMMIT");
      committedEvents = this.#txEvents;
      this.#txEvents = [];
    } catch (error) {
      this.#txEvents = [];
      if (this.#db.isTransaction) this.#db.exec("ROLLBACK");
      throw error;
    }
    if (committedEvents.length > 0) this.#notifyEvents(committedEvents);
    return result;
  }

  #insertEvent(input: AppendEventInput, ts: string = nowIso()): EventRecord {
    const commandId = input.commandId ?? null;
    const data = input.data === undefined ? null : input.data;
    const { lastInsertRowid } = this.#run(
      "INSERT INTO events (ts, type, ref, command_id, data) VALUES (?, ?, ?, ?, ?)",
      ts,
      input.type,
      input.ref,
      commandId,
      encode(data),
    );
    const event: EventRecord = {
      seq: lastInsertRowid,
      ts,
      type: input.type,
      ref: input.ref,
      commandId,
      data: JSON.parse(encode(data)),
    };
    if (this.#db.isTransaction) {
      this.#txEvents.push(event);
    } else {
      this.#notifyEvents([event]);
    }
    return event;
  }

  #requireCommand(scope: string, id: string, action: string): CommandRecord {
    const command = this.getCommand(scope, id);
    if (!command) throw new CommandStateError(scope, id, "missing", action);
    return command;
  }

  #scopeVersion(scope: string): number {
    const row = this.#get("SELECT version FROM scope_versions WHERE scope = ?", scope);
    return row ? int(row, "version") : 0;
  }

  #insertRef(input: RegisterRefInput, ts: string): RefRecord {
    const parsed = parseRef(input.ref);
    if (!parsed) throw new RefAccessDeniedError("invalid_ref", input.ref);
    if (!isPrivacyTier(input.privacyTier)) throw new TypeError(`invalid privacy tier: ${String(input.privacyTier)}`);
    this.#run(
      "INSERT INTO refs (ref, kind, scope, privacy_tier, metadata, created_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(ref) DO NOTHING",
      parsed.ref,
      parsed.kind,
      input.scope,
      input.privacyTier,
      encode(input.metadata ?? null),
      ts,
    );
    const record = this.getRefRecord(parsed.ref);
    if (!record) throw new Error(`failed to register ref ${parsed.ref}`);
    if (record.scope !== input.scope) throw new RefConflictError(parsed.ref, "scope", record.scope, input.scope);
    if (record.privacyTier !== input.privacyTier) {
      throw new RefConflictError(parsed.ref, "privacyTier", record.privacyTier, input.privacyTier);
    }
    return record;
  }

  // -- commands -------------------------------------------------------------------------------------------------

  recordCommand(input: RecordCommandInput): RecordCommandResult {
    // Serialize once: the stored payload text is exactly what was hashed.
    const payloadJson = canonicalJson(input.payload);
    const payloadHash = sha256Hex(payloadJson);
    return this.#transaction(() => {
      const existingRow = this.#get("SELECT * FROM commands WHERE scope = ? AND id = ?", input.scope, input.id);
      if (existingRow) {
        const existing = toCommand(existingRow);
        if (existing.payloadHash !== payloadHash || existing.type !== input.type) {
          throw new CommandConflictError(input.scope, input.id, existing.payloadHash, payloadHash);
        }
        return { outcome: "deduplicated", command: existing };
      }
      const current = this.#scopeVersion(input.scope);
      if (input.expectedVersion !== null && input.expectedVersion !== current) {
        throw new VersionConflictError(input.scope, input.expectedVersion, current);
      }
      const ts = nowIso();
      this.#run(
        `INSERT INTO commands (scope, id, type, payload, payload_hash, expected_version, status, result, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'recorded', NULL, ?, ?)`,
        input.scope,
        input.id,
        input.type,
        payloadJson,
        payloadHash,
        input.expectedVersion,
        ts,
        ts,
      );
      const version = current + 1;
      this.#run(
        "INSERT INTO scope_versions (scope, version) VALUES (?, ?) ON CONFLICT(scope) DO UPDATE SET version = excluded.version",
        input.scope,
        version,
      );
      this.#insertEvent(
        {
          type: "command.recorded",
          ref: input.ref,
          commandId: input.id,
          data: { scope: input.scope, type: input.type, payloadHash, expectedVersion: input.expectedVersion, version },
        },
        ts,
      );
      return { outcome: "recorded", command: this.#requireCommand(input.scope, input.id, "record"), version };
    });
  }

  /** `recorded -> dispatched` plus a `command.dispatched` event. Idempotent when already dispatched. */
  markDispatched(scope: string, id: string, ref: string, data?: unknown): CommandRecord {
    return this.#transaction(() => {
      const command = this.#requireCommand(scope, id, "dispatch");
      if (command.status === "dispatched") return command;
      if (command.status !== "recorded") throw new CommandStateError(scope, id, command.status, "dispatch");
      const ts = nowIso();
      this.#run("UPDATE commands SET status = 'dispatched', updated_at = ? WHERE scope = ? AND id = ?", ts, scope, id);
      this.#insertEvent({ type: "command.dispatched", ref, commandId: id, data: { ...asObject(data), scope } }, ts);
      return this.#requireCommand(scope, id, "dispatch");
    });
  }

  /** Stores the result and a `command.completed` event. Idempotent (returns the stored record) once completed. */
  completeCommand(scope: string, id: string, ref: string, result: unknown): CommandRecord {
    return this.#transaction(() => {
      const command = this.#requireCommand(scope, id, "complete");
      if (command.status === "completed") return command;
      if (command.status !== "recorded" && command.status !== "dispatched") {
        throw new CommandStateError(scope, id, command.status, "complete");
      }
      const ts = nowIso();
      this.#run(
        "UPDATE commands SET status = 'completed', result = ?, updated_at = ? WHERE scope = ? AND id = ?",
        encode(result),
        ts,
        scope,
        id,
      );
      this.#insertEvent({ type: "command.completed", ref, commandId: id, data: { scope, result: result ?? null } }, ts);
      return this.#requireCommand(scope, id, "complete");
    });
  }

  /** Stores the error as the result and a `command.failed` event. Idempotent once failed. */
  failCommand(scope: string, id: string, ref: string, errorInfo: unknown): CommandRecord {
    return this.#transaction(() => {
      const command = this.#requireCommand(scope, id, "fail");
      if (command.status === "failed") return command;
      if (command.status !== "recorded" && command.status !== "dispatched") {
        throw new CommandStateError(scope, id, command.status, "fail");
      }
      const ts = nowIso();
      this.#run(
        "UPDATE commands SET status = 'failed', result = ?, updated_at = ? WHERE scope = ? AND id = ?",
        encode(errorInfo),
        ts,
        scope,
        id,
      );
      this.#insertEvent({ type: "command.failed", ref, commandId: id, data: { scope, error: errorInfo ?? null } }, ts);
      return this.#requireCommand(scope, id, "fail");
    });
  }

  /**
   * Marks the command `uncertain` and opens exactly one decision of `decisionKind` for it. A repeat call returns the
   * decision already recorded for `(scope, id, decisionKind)`, open or resolved, without new events.
   */
  markUncertainAndOpenDecision(input: MarkUncertainInput): MarkUncertainResult {
    return this.#transaction(() => {
      const command = this.#requireCommand(input.scope, input.id, "mark uncertain");
      const existingRow = this.#get(
        "SELECT * FROM decisions WHERE command_scope = ? AND command_id = ? AND kind = ?",
        input.scope,
        input.id,
        input.decisionKind,
      );
      if (existingRow) return { outcome: "existing", decision: toDecision(existingRow), command };
      if (command.status !== "recorded" && command.status !== "dispatched" && command.status !== "uncertain") {
        throw new CommandStateError(input.scope, input.id, command.status, "mark uncertain");
      }
      const ts = nowIso();
      this.#run(
        "UPDATE commands SET status = 'uncertain', updated_at = ? WHERE scope = ? AND id = ?",
        ts,
        input.scope,
        input.id,
      );
      const decisionRef = mintRef("decision");
      this.#run(
        `INSERT INTO decisions (ref, kind, status, command_scope, command_id, subject_ref, privacy_tier, details, resolution, created_at, updated_at)
         VALUES (?, ?, 'open', ?, ?, ?, ?, ?, NULL, ?, ?)`,
        decisionRef,
        input.decisionKind,
        input.scope,
        input.id,
        input.ref,
        input.privacyTier,
        encode(input.details),
        ts,
        ts,
      );
      this.#insertRef(
        {
          ref: decisionRef,
          scope: input.scope,
          privacyTier: input.privacyTier,
          metadata: { kind: input.decisionKind, commandScope: input.scope, commandId: input.id, subjectRef: input.ref },
        },
        ts,
      );
      this.#run(
        `INSERT INTO notifications (ref, kind, entity_ref, scope_ref, title, body, status, data, created_at, updated_at, resolved_at)
         VALUES (?, ?, ?, ?, ?, ?, 'unread', ?, ?, ?, NULL)
         ON CONFLICT(kind, entity_ref) DO NOTHING`,
        `notif:${crypto.randomUUID()}`,
        input.decisionKind,
        decisionRef,
        input.scope,
        input.decisionKind === "uncertain_write" ? "Uncertain write needs confirmation" : `Decision: ${input.decisionKind}`,
        `Confirm decision ${decisionRef} in ${input.scope}`,
        encode({ decisionRef, kind: input.decisionKind, scope: input.scope, subjectRef: input.ref, details: input.details ?? null }),
        ts,
        ts,
      );
      this.#insertEvent(
        { type: "command.uncertain", ref: input.ref, commandId: input.id, data: { scope: input.scope, decisionRef } },
        ts,
      );
      this.#insertEvent(
        {
          type: "decision.opened",
          ref: decisionRef,
          commandId: input.id,
          data: { kind: input.decisionKind, scope: input.scope, subjectRef: input.ref, details: input.details ?? null },
        },
        ts,
      );
      const decision = this.getDecision(decisionRef);
      if (!decision) throw new Error(`failed to open decision ${decisionRef}`);
      return { outcome: "opened", decision, command: this.#requireCommand(input.scope, input.id, "mark uncertain") };
    });
  }

  openQuestionDecision(input: OpenQuestionDecisionInput): {
    decision: DecisionRecord;
    notification: NotificationRecord;
  } {
    return this.#transaction(() => {
      const commandId = input.commandId ?? `question:${crypto.randomUUID()}`;
      const existingRow = this.#get(
        "SELECT * FROM decisions WHERE command_scope = ? AND command_id = ? AND kind = 'question'",
        input.scopeRef,
        commandId,
      );
      if (existingRow) {
        const existingDecision = toDecision(existingRow);
        const existingNotif = this.getNotificationByEntity("question", existingDecision.ref);
        if (!existingNotif) throw new Error(`missing notification for question ${existingDecision.ref}`);
        return { decision: existingDecision, notification: existingNotif };
      }
      const ts = nowIso();
      const existingCommand = this.getCommand(input.scopeRef, commandId);
      if (!existingCommand) {
        const version = this.#scopeVersion(input.scopeRef) + 1;
        const payloadJson = encode({
          scopeRef: input.scopeRef,
          subjectRef: input.subjectRef,
          question: input.question,
          options: input.options ?? [],
          allowFreeform: input.allowFreeform ?? true,
        });
        this.#run(
          `INSERT INTO commands (scope, id, type, payload, payload_hash, expected_version, status, result, created_at, updated_at)
           VALUES (?, ?, 'board.ask_owner', ?, ?, NULL, 'uncertain', NULL, ?, ?)`,
          input.scopeRef,
          commandId,
          payloadJson,
          sha256Hex(payloadJson),
          ts,
          ts,
        );
        this.#run(
          "INSERT INTO scope_versions (scope, version) VALUES (?, ?) ON CONFLICT(scope) DO UPDATE SET version = excluded.version",
          input.scopeRef,
          version,
        );
      } else {
        this.#run(
          "UPDATE commands SET status = 'uncertain', updated_at = ? WHERE scope = ? AND id = ?",
          ts,
          input.scopeRef,
          commandId,
        );
      }
      const decisionRef = mintRef("decision");
      const details = {
        question: input.question,
        options: input.options ?? [],
        allowFreeform: input.allowFreeform ?? true,
        toolCallId: input.toolCallId ?? null,
        piTaskId: input.piTaskId ?? null,
        subjectRef: input.subjectRef,
      };
      this.#run(
        `INSERT INTO decisions (ref, kind, status, command_scope, command_id, subject_ref, privacy_tier, details, resolution, created_at, updated_at)
         VALUES (?, 'question', 'open', ?, ?, ?, ?, ?, NULL, ?, ?)`,
        decisionRef,
        input.scopeRef,
        commandId,
        input.subjectRef,
        input.privacyTier,
        encode(details),
        ts,
        ts,
      );
      this.#insertRef(
        {
          ref: decisionRef,
          scope: input.scopeRef,
          privacyTier: input.privacyTier,
          metadata: { kind: "question", commandScope: input.scopeRef, commandId, subjectRef: input.subjectRef },
        },
        ts,
      );
      const notificationRef = `notif:${crypto.randomUUID()}`;
      this.#run(
        `INSERT INTO notifications (ref, kind, entity_ref, scope_ref, title, body, status, data, created_at, updated_at, resolved_at)
         VALUES (?, 'question', ?, ?, ?, ?, 'unread', ?, ?, ?, NULL)
         ON CONFLICT(kind, entity_ref) DO NOTHING`,
        notificationRef,
        decisionRef,
        input.scopeRef,
        input.title ?? "Owner input needed",
        input.question,
        encode({
          decisionRef,
          scopeRef: input.scopeRef,
          subjectRef: input.subjectRef,
          options: input.options ?? [],
          allowFreeform: input.allowFreeform ?? true,
        }),
        ts,
        ts,
      );
      if (input.subjectRef.startsWith("task:")) {
        this.#run(
          "UPDATE tasks SET status = 'waiting_owner', updated_at = ? WHERE ref = ? AND status IN ('queued','running')",
          ts,
          input.subjectRef,
        );
      }
      this.#insertEvent(
        {
          type: "decision.opened",
          ref: decisionRef,
          commandId,
          data: {
            kind: "question",
            scope: input.scopeRef,
            subjectRef: input.subjectRef,
            notificationRef,
            details,
          },
        },
        ts,
      );
      const decision = this.getDecision(decisionRef);
      const notification = this.getNotificationByEntity("question", decisionRef);
      if (!decision || !notification) throw new Error(`failed to open question decision ${decisionRef}`);
      return { decision, notification };
    });
  }

  cancelOpenDecisionsForScope(scope: string, reason = "scope_cancelled"): DecisionRecord[] {
    return this.#transaction(() => {
      const openRows = this.#all(
        "SELECT * FROM decisions WHERE command_scope = ? AND status = 'open' ORDER BY created_at, ref",
        scope,
      );
      if (openRows.length === 0) return [];
      const ts = nowIso();
      const cancelled: DecisionRecord[] = [];
      const resolutionJson = encode({ cancelled: true, reason });
      for (const row of openRows) {
        const dec = toDecision(row);
        const res = this.#run(
          "UPDATE decisions SET status = 'cancelled', resolution = ?, updated_at = ? WHERE ref = ? AND status = 'open'",
          resolutionJson,
          ts,
          dec.ref,
        );
        if (res.changes !== 1) continue;
        this.#run(
          "UPDATE commands SET status = 'failed', result = ?, updated_at = ? WHERE scope = ? AND id = ? AND status = 'uncertain'",
          resolutionJson,
          ts,
          dec.commandScope,
          dec.commandId,
        );
        this.#run(
          "UPDATE notifications SET status = 'resolved', resolved_at = ?, updated_at = ? WHERE entity_ref = ? AND status != 'resolved'",
          ts,
          ts,
          dec.ref,
        );
        this.#insertEvent(
          {
            type: "decision.cancelled",
            ref: dec.ref,
            commandId: dec.commandId,
            data: { kind: dec.kind, scope: dec.commandScope, subjectRef: dec.subjectRef, reason },
          },
          ts,
        );
        const updated = this.getDecision(dec.ref);
        if (updated) cancelled.push(updated);
      }
      return cancelled;
    });
  }

  /**
   * Resolves an open decision and, when it was the command's last open decision and the command is still `uncertain`,
   * completes the command with `commandResult` (plus a `command.completed` event), in one transaction. A late or
   * repeated answer throws `DecisionConflictError` and never replaces the recorded one.
   */
  resolveDecision(decisionRef: string, resolution: unknown, commandResult: unknown = null): DecisionRecord {
    return this.#transaction(() => {
      const decision = this.getDecision(decisionRef);
      if (!decision) throw new DecisionConflictError(decisionRef, "missing");
      if (decision.status !== "open") throw new DecisionConflictError(decisionRef, decision.status);
      const ts = nowIso();
      const updated = this.#run(
        "UPDATE decisions SET status = 'resolved', resolution = ?, updated_at = ? WHERE ref = ? AND status = 'open'",
        encode(resolution),
        ts,
        decisionRef,
      );
      if (updated.changes !== 1) throw new DecisionConflictError(decisionRef, "resolved");
      this.#run(
        "UPDATE notifications SET status = 'resolved', resolved_at = ?, updated_at = ? WHERE entity_ref = ? AND status != 'resolved'",
        ts,
        ts,
        decisionRef,
      );
      const otherOpen = this.#get(
        "SELECT 1 AS found FROM decisions WHERE command_scope = ? AND command_id = ? AND status = 'open' AND ref != ? LIMIT 1",
        decision.commandScope,
        decision.commandId,
        decisionRef,
      );
      const command = this.getCommand(decision.commandScope, decision.commandId);
      const completeCommand = otherOpen === undefined && command?.status === "uncertain";
      if (completeCommand) {
        this.#run(
          "UPDATE commands SET status = 'completed', result = ?, updated_at = ? WHERE scope = ? AND id = ? AND status = 'uncertain'",
          encode(commandResult),
          ts,
          decision.commandScope,
          decision.commandId,
        );
      }
      this.#insertEvent(
        {
          type: "decision.resolved",
          ref: decisionRef,
          commandId: decision.commandId,
          data: { kind: decision.kind, scope: decision.commandScope, resolution: resolution ?? null },
        },
        ts,
      );
      if (completeCommand) {
        this.#insertEvent(
          {
            type: "command.completed",
            ref: decision.subjectRef,
            commandId: decision.commandId,
            data: { scope: decision.commandScope, result: commandResult ?? null, decisionRef },
          },
          ts,
        );
      }
      const resolved = this.getDecision(decisionRef);
      if (!resolved) throw new Error(`decision ${decisionRef} vanished`);
      return resolved;
    });
  }

  getCommand(scope: string, id: string): StoredCommandRecord | undefined {
    const row = this.#get("SELECT * FROM commands WHERE scope = ? AND id = ?", scope, id);
    return row ? { ...toCommand(row), payload: json(row, "payload") } : undefined;
  }

  listCommandsByStatus(status: CommandStatus | readonly CommandStatus[]): StoredCommandRecord[] {
    const statuses = typeof status === "string" ? [status] : [...status];
    if (statuses.length === 0) return [];
    const placeholders = statuses.map(() => "?").join(", ");
    return this.#all(
      // rowid order is durable recording order, even for commands recorded within the same millisecond.
      `SELECT * FROM commands WHERE status IN (${placeholders}) ORDER BY rowid ASC`,
      ...statuses,
    ).map((row) => ({ ...toCommand(row), payload: json(row, "payload") }));
  }

  getScopeVersion(scope: string): number {
    return this.#scopeVersion(scope);
  }

  // -- decisions ------------------------------------------------------------------------------------------------

  getDecision(decisionRef: string): DecisionRecord | undefined {
    const row = this.#get("SELECT * FROM decisions WHERE ref = ?", decisionRef);
    return row ? toDecision(row) : undefined;
  }

  listDecisions(query: ListDecisionsQuery = {}): DecisionRecord[] {
    const where: string[] = [];
    const params: SQLInputValue[] = [];
    if (query.status !== undefined) {
      where.push("status = ?");
      params.push(query.status);
    }
    if (query.commandScope !== undefined) {
      where.push("command_scope = ?");
      params.push(query.commandScope);
    }
    if (query.kind !== undefined) {
      where.push("kind = ?");
      params.push(query.kind);
    }
    const clause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    return this.#all(`SELECT * FROM decisions ${clause} ORDER BY created_at, ref`, ...params).map(toDecision);
  }

  hasOpenDecisionForScope(scope: string, kind?: string): boolean {
    const row =
      kind === undefined
        ? this.#get("SELECT 1 AS found FROM decisions WHERE command_scope = ? AND status = 'open' LIMIT 1", scope)
        : this.#get(
            "SELECT 1 AS found FROM decisions WHERE command_scope = ? AND kind = ? AND status = 'open' LIMIT 1",
            scope,
            kind,
          );
    return row !== undefined;
  }

  // -- events ---------------------------------------------------------------------------------------------------

  appendEvent(input: AppendEventInput): EventRecord {
    return this.#transaction(() => this.#insertEvent(input));
  }

  onEvent(listener: (event: EventRecord) => void): () => void {
    this.#eventListeners.add(listener);
    return () => {
      this.#eventListeners.delete(listener);
    };
  }

  getEventSequenceBounds(): { earliestSeq: number | null; latestSeq: number } {
    const row = this.#get("SELECT MIN(seq) AS min_seq, MAX(seq) AS max_seq FROM events");
    const earliestSeq = row ? intOrNull(row, "min_seq") : null;
    const latestSeq = row ? (intOrNull(row, "max_seq") ?? 0) : 0;
    return { earliestSeq, latestSeq };
  }

  listEvents(query: ListEventsQuery = {}): EventRecord[] {
    const where: string[] = ["seq > ?"];
    const params: SQLInputValue[] = [query.afterSeq ?? 0];
    if (query.ref !== undefined) {
      where.push("ref = ?");
      params.push(query.ref);
    }
    if (query.type !== undefined) {
      where.push("type = ?");
      params.push(query.type);
    }
    const limit = Math.max(1, Math.min(query.limit ?? 1000, 10_000));
    params.push(limit);
    return this.#all(`SELECT * FROM events WHERE ${where.join(" AND ")} ORDER BY seq LIMIT ?`, ...params).map(toEvent);
  }

  // -- write intents --------------------------------------------------------------------------------------------

  recordWriteIntent(input: RecordWriteIntentInput): WriteIntentRecord {
    return this.#transaction(() => {
      const ts = nowIso();
      const { lastInsertRowid } = this.#run(
        `INSERT INTO write_intents (command_scope, command_id, ref, path, operation, before_hash, expected_after_hash, details, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        input.commandScope,
        input.commandId,
        input.ref,
        input.path,
        input.operation,
        input.beforeHash ?? null,
        input.expectedAfterHash ?? null,
        encode(input.details ?? null),
        ts,
      );
      const row = this.#get("SELECT * FROM write_intents WHERE id = ?", lastInsertRowid);
      if (!row) throw new Error("failed to record write intent");
      return toWriteIntent(row);
    });
  }

  listWriteIntents(query: ListWriteIntentsQuery = {}): WriteIntentRecord[] {
    const where: string[] = [];
    const params: SQLInputValue[] = [];
    if (query.commandScope !== undefined) {
      where.push("command_scope = ?");
      params.push(query.commandScope);
    }
    if (query.commandId !== undefined) {
      where.push("command_id = ?");
      params.push(query.commandId);
    }
    const clause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    return this.#all(`SELECT * FROM write_intents ${clause} ORDER BY id`, ...params).map(toWriteIntent);
  }

  // -- refs -----------------------------------------------------------------------------------------------------

  /**
   * Registers a ref's owning scope and tier. Idempotent for the same scope and tier (the original record, metadata
   * included, is kept); a different scope or tier throws `RefConflictError`.
   */
  registerRef(input: RegisterRefInput): RefRecord {
    return this.#transaction(() => this.#insertRef(input, nowIso()));
  }

  getRefRecord(ref: string): RefRecord | undefined {
    const row = this.#get("SELECT * FROM refs WHERE ref = ?", ref);
    return row ? toRefRecord(row) : undefined;
  }

  /**
   * Resolves `rawRef` for `caller`: the ref must be canonical, registered, owned by a scope the caller is authorized
   * for, and at a tier the caller may receive. Only then is metadata (and an optional bounded excerpt) returned.
   */
  resolveRef(rawRef: string, caller: CallerScope, excerptReader?: ExcerptReader): ResolvedRef {
    const parsed = parseRef(rawRef);
    if (!parsed) throw new RefAccessDeniedError("invalid_ref", rawRef);
    const record = this.getRefRecord(parsed.ref);
    if (!record) throw new RefAccessDeniedError("not_found", rawRef);
    if (!isScopeAuthorized(caller, record.scope)) throw new RefAccessDeniedError("scope_unauthorized", rawRef);
    if (!canAccessTier(caller.privacyTier, record.privacyTier)) throw new RefAccessDeniedError("privacy_tier", rawRef);
    const excerpt = excerptReader?.(parsed.ref);
    return excerpt ? { ...record, id: parsed.id, excerpt } : { ...record, id: parsed.id };
  }

  // -- worker sessions ------------------------------------------------------------------------------------------

  /**
   * Returns the worker session for `(scope, role, sessionKey)`, creating it (with a new `worker:<uuid>` ref) if absent. A
   * `conversationId` given for an existing session without one is attached. An existing session with a different
   * privacy tier or a different bound conversation throws `WorkerSessionConflictError`.
   */
  getOrCreateWorkerSession(input: GetOrCreateWorkerSessionInput): WorkerSessionRecord {
    const sessionKey = input.sessionKey ?? "";
    return this.#transaction(() => {
      const existing = this.#get(
        "SELECT * FROM worker_sessions WHERE scope = ? AND role = ? AND session_key = ?",
        input.scope,
        input.role,
        sessionKey,
      );
      if (existing) {
        const record = toWorkerSession(existing);
        if (record.privacyTier !== input.privacyTier) {
          throw new WorkerSessionConflictError(
            record.workerRef,
            `privacy tier is ${record.privacyTier}, not ${input.privacyTier}`,
          );
        }
        if (input.conversationId != null && record.conversationId !== null && record.conversationId !== input.conversationId) {
          throw new WorkerSessionConflictError(
            record.workerRef,
            `already bound to conversation ${record.conversationId}, not ${input.conversationId}`,
          );
        }
        if (record.conversationId === null && input.conversationId != null) {
          return this.setWorkerSessionConversation(record.workerRef, input.conversationId);
        }
        return record;
      }
      const ts = nowIso();
      const workerRef = mintRef("worker");
      this.#run(
        `INSERT INTO worker_sessions (worker_ref, scope, role, session_key, privacy_tier, conversation_id, is_primary, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        workerRef,
        input.scope,
        input.role,
        sessionKey,
        input.privacyTier,
        input.conversationId ?? null,
        input.primary ? 1 : 0,
        ts,
        ts,
      );
      this.#insertRef(
        { ref: workerRef, scope: input.scope, privacyTier: input.privacyTier, metadata: { role: input.role, sessionKey } },
        ts,
      );
      const row = this.#get("SELECT * FROM worker_sessions WHERE worker_ref = ?", workerRef);
      if (!row) throw new Error(`failed to create worker session ${workerRef}`);
      return toWorkerSession(row);
    });
  }

  /** Attaches a Pi Durable conversation to a worker session; a different existing conversation is a conflict. */
  setWorkerSessionConversation(workerRef: string, conversationId: number): WorkerSessionRecord {
    return this.#transaction(() => {
      const row = this.#get("SELECT * FROM worker_sessions WHERE worker_ref = ?", workerRef);
      if (!row) throw new Error(`unknown worker session ${workerRef}`);
      const record = toWorkerSession(row);
      if (record.conversationId === conversationId) return record;
      if (record.conversationId !== null) {
        throw new Error(`worker session ${workerRef} is already bound to conversation ${record.conversationId}`);
      }
      this.#run(
        "UPDATE worker_sessions SET conversation_id = ?, updated_at = ? WHERE worker_ref = ?",
        conversationId,
        nowIso(),
        workerRef,
      );
      const updated = this.#get("SELECT * FROM worker_sessions WHERE worker_ref = ?", workerRef);
      if (!updated) throw new Error(`worker session ${workerRef} vanished`);
      return toWorkerSession(updated);
    });
  }

  getWorkerSessionByConversationId(conversationId: number): WorkerSessionRecord | undefined {
    const row = this.#get("SELECT * FROM worker_sessions WHERE conversation_id = ?", conversationId);
    return row ? toWorkerSession(row) : undefined;
  }

  /** The primary worker session of `scope`, or the earliest primary session of any scope when `scope` is omitted. */
  getPrimaryWorkerSession(scope?: string): WorkerSessionRecord | undefined {
    const row =
      scope === undefined
        ? this.#get("SELECT * FROM worker_sessions WHERE is_primary = 1 ORDER BY created_at, worker_ref LIMIT 1")
        : this.#get("SELECT * FROM worker_sessions WHERE is_primary = 1 AND scope = ? LIMIT 1", scope);
    return row ? toWorkerSession(row) : undefined;
  }

  // -- auth -----------------------------------------------------------------------------------------------------

  createEnrollmentToken(input: CreateEnrollmentTokenInput): EnrollmentTokenRecord {
    return this.#transaction(() => {
      const createdAt = input.createdAt ?? nowIso();
      this.#run(
        `INSERT INTO auth_enrollment_tokens (token_hash, purpose, label, created_by_credential_id, expires_at, used_at, created_at)
         VALUES (?, ?, ?, ?, ?, NULL, ?)`,
        input.tokenHash,
        input.purpose,
        input.label ?? null,
        input.createdByCredentialId ?? null,
        input.expiresAt,
        createdAt,
      );
      const row = this.#get("SELECT * FROM auth_enrollment_tokens WHERE token_hash = ?", input.tokenHash);
      if (!row) throw new Error("failed to create enrollment token");
      return toEnrollmentToken(row);
    });
  }

  getEnrollmentToken(tokenHash: string): EnrollmentTokenRecord | undefined {
    const row = this.#get("SELECT * FROM auth_enrollment_tokens WHERE token_hash = ?", tokenHash);
    return row ? toEnrollmentToken(row) : undefined;
  }

  consumeEnrollmentToken(tokenHash: string, usedAt: string): boolean {
    return this.#transaction(() => {
      const res = this.#run(
        "UPDATE auth_enrollment_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?",
        usedAt,
        tokenHash,
        usedAt,
      );
      return res.changes === 1;
    });
  }

  revokeEnrollmentTokensByCredential(credentialId: string, revokedAt: string): number {
    return this.#transaction(() => {
      const res = this.#run(
        "UPDATE auth_enrollment_tokens SET used_at = ? WHERE created_by_credential_id = ? AND used_at IS NULL",
        revokedAt,
        credentialId,
      );
      return res.changes;
    });
  }

  createAuthChallenge(input: CreateAuthChallengeInput): AuthChallengeRecord {
    return this.#transaction(() => {
      const createdAt = input.createdAt ?? nowIso();
      this.#run(
        `INSERT INTO auth_challenges (id, kind, challenge, token_hash, session_id, expires_at, used_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL, ?)`,
        input.id,
        input.kind,
        input.challenge,
        input.tokenHash ?? null,
        input.sessionId ?? null,
        input.expiresAt,
        createdAt,
      );
      const row = this.#get("SELECT * FROM auth_challenges WHERE id = ?", input.id);
      if (!row) throw new Error("failed to create auth challenge");
      return toAuthChallenge(row);
    });
  }

  consumeAuthChallenge(id: string, kind: AuthChallengeKind, usedAt: string): AuthChallengeRecord | undefined {
    return this.#transaction(() => {
      const res = this.#run(
        "UPDATE auth_challenges SET used_at = ? WHERE id = ? AND kind = ? AND used_at IS NULL AND expires_at > ?",
        usedAt,
        id,
        kind,
        usedAt,
      );
      if (res.changes !== 1) return undefined;
      const row = this.#get("SELECT * FROM auth_challenges WHERE id = ?", id);
      return row ? toAuthChallenge(row) : undefined;
    });
  }

  createAuthSession(input: CreateAuthSessionInput): AuthSessionRecord {
    return this.#transaction(() => {
      this.#run(
        `INSERT INTO auth_sessions (id, token_hash, credential_id, created_at, last_seen_at, expires_at, absolute_expires_at, reauthenticated_at, revoked_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
        input.id,
        input.tokenHash,
        input.credentialId,
        input.createdAt,
        input.createdAt,
        input.expiresAt,
        input.absoluteExpiresAt,
        input.reauthenticatedAt,
      );
      const row = this.#get("SELECT * FROM auth_sessions WHERE id = ?", input.id);
      if (!row) throw new Error("failed to create auth session");
      return toAuthSession(row);
    });
  }

  getAuthSessionByTokenHash(tokenHash: string): AuthSessionRecord | undefined {
    const row = this.#get("SELECT * FROM auth_sessions WHERE token_hash = ?", tokenHash);
    return row ? toAuthSession(row) : undefined;
  }

  touchAuthSession(id: string, lastSeenAt: string, expiresAt: string): void {
    this.#transaction(() => {
      this.#run(
        "UPDATE auth_sessions SET last_seen_at = ?, expires_at = ? WHERE id = ? AND revoked_at IS NULL",
        lastSeenAt,
        expiresAt,
        id,
      );
    });
  }

  updateAuthSessionReauth(id: string, reauthenticatedAt: string): void {
    this.#transaction(() => {
      this.#run(
        "UPDATE auth_sessions SET reauthenticated_at = ? WHERE id = ? AND revoked_at IS NULL",
        reauthenticatedAt,
        id,
      );
    });
  }

  revokeAuthSession(id: string, revokedAt: string): boolean {
    return this.#transaction(() => {
      const res = this.#run(
        "UPDATE auth_sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL",
        revokedAt,
        id,
      );
      return res.changes === 1;
    });
  }

  revokeAuthSessionsByCredential(credentialId: string, revokedAt: string): string[] {
    return this.#transaction(() => {
      const rows = this.#all(
        "SELECT id FROM auth_sessions WHERE credential_id = ? AND revoked_at IS NULL",
        credentialId,
      );
      const ids = rows.map((row) => text(row, "id"));
      if (ids.length > 0) {
        this.#run(
          "UPDATE auth_sessions SET revoked_at = ? WHERE credential_id = ? AND revoked_at IS NULL",
          revokedAt,
          credentialId,
        );
      }
      return ids;
    });
  }

  countActiveSessionsByCredential(credentialId: string, currentIso: string): number {
    const row = this.#get(
      "SELECT COUNT(*) AS cnt FROM auth_sessions WHERE credential_id = ? AND revoked_at IS NULL AND expires_at > ? AND absolute_expires_at > ?",
      credentialId,
      currentIso,
      currentIso,
    );
    return row ? int(row, "cnt") : 0;
  }

  // -- privacy tier upgrades -----------------------------------------------------------------------------------

  raiseRefPrivacyTier(ref: string, targetTier: PrivacyTier): RefRecord | undefined {
    return this.#transaction(() => {
      const record = this.getRefRecord(ref);
      if (!record) return undefined;
      if (tierRank(targetTier) < tierRank(record.privacyTier)) {
        throw new Error(`privacy tier for ${ref} cannot be lowered from ${record.privacyTier} to ${targetTier}`);
      }
      if (record.privacyTier === targetTier) return record;
      this.#run("UPDATE refs SET privacy_tier = ? WHERE ref = ?", targetTier, ref);
      return this.getRefRecord(ref);
    });
  }

  raiseWorkerSessionPrivacyTier(scope: string, targetTier: PrivacyTier): WorkerSessionRecord[] {
    return this.#transaction(() => {
      const rows = this.#all("SELECT * FROM worker_sessions WHERE scope = ?", scope);
      const ts = nowIso();
      const updated: WorkerSessionRecord[] = [];
      for (const row of rows) {
        const ws = toWorkerSession(row);
        if (tierRank(targetTier) < tierRank(ws.privacyTier)) {
          throw new Error(`worker session ${ws.workerRef} tier cannot be lowered from ${ws.privacyTier} to ${targetTier}`);
        }
        if (ws.privacyTier !== targetTier) {
          this.#run("UPDATE worker_sessions SET privacy_tier = ?, updated_at = ? WHERE worker_ref = ?", targetTier, ts, ws.workerRef);
          this.#run("UPDATE refs SET privacy_tier = ? WHERE ref = ?", targetTier, ws.workerRef);
          this.#insertEvent({ type: "worker.tier_raised", ref: ws.workerRef, data: { scope, privacyTier: targetTier } }, ts);
        }
        const refreshed = this.#get("SELECT * FROM worker_sessions WHERE worker_ref = ?", ws.workerRef);
        if (refreshed) updated.push(toWorkerSession(refreshed));
      }
      return updated;
    });
  }

  // -- projects -------------------------------------------------------------------------------------------------

  upsertProject(input: UpsertProjectInput): ProjectRecord {
    return this.#transaction(() => {
      const ts = nowIso();
      const existing = this.getProject(input.projectRef);
      if (existing) {
        if (tierRank(input.privacyTier) < tierRank(existing.privacyTier)) {
          throw new Error(`project ${input.projectRef} privacy tier cannot be lowered from ${existing.privacyTier} to ${input.privacyTier}`);
        }
        this.#run(
          `UPDATE projects SET slug = ?, name = ?, source_type = ?, source_uri = ?, credential_secret_name = ?,
             privacy_tier = ?, delivery_mode = ?, default_branch = ?, object_format = ?, repo_path = ?,
             head_commit = ?, status = ?, readiness = ?, last_synced_at = ?, last_error = ?, updated_at = ?
           WHERE ref = ?`,
          input.slug,
          input.name,
          input.sourceType,
          input.sourceUri ?? null,
          input.credentialSecretName ?? null,
          input.privacyTier,
          input.deliveryMode,
          input.defaultBranch,
          input.objectFormat,
          input.repoPath,
          input.headCommit ?? null,
          input.status,
          encode(input.readiness),
          input.lastSyncedAt ?? null,
          input.lastError ?? null,
          ts,
          input.projectRef,
        );
        if (input.privacyTier !== existing.privacyTier) {
          this.raiseRefPrivacyTier(input.projectRef, input.privacyTier);
        }
        this.#insertEvent(
          { type: "project.updated", ref: input.projectRef, data: { status: input.status, headCommit: input.headCommit ?? null } },
          ts,
        );
      } else {
        this.#run(
          `INSERT INTO projects (ref, slug, name, source_type, source_uri, credential_secret_name, privacy_tier,
             delivery_mode, default_branch, object_format, repo_path, head_commit, status, readiness, last_synced_at,
             last_error, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          input.projectRef,
          input.slug,
          input.name,
          input.sourceType,
          input.sourceUri ?? null,
          input.credentialSecretName ?? null,
          input.privacyTier,
          input.deliveryMode,
          input.defaultBranch,
          input.objectFormat,
          input.repoPath,
          input.headCommit ?? null,
          input.status,
          encode(input.readiness),
          input.lastSyncedAt ?? null,
          input.lastError ?? null,
          ts,
          ts,
        );
        this.#insertRef(
          {
            ref: input.projectRef as CanonicalRef,
            scope: input.projectRef,
            privacyTier: input.privacyTier,
            metadata: { slug: input.slug, name: input.name, sourceType: input.sourceType },
          },
          ts,
        );
        this.#insertEvent(
          {
            type: "project.created",
            ref: input.projectRef,
            data: { slug: input.slug, name: input.name, sourceType: input.sourceType, privacyTier: input.privacyTier },
          },
          ts,
        );
      }
      const record = this.getProject(input.projectRef);
      if (!record) throw new Error(`failed to upsert project ${input.projectRef}`);
      return record;
    });
  }

  getProject(projectRef: string): ProjectRecord | undefined {
    const row = this.#get("SELECT * FROM projects WHERE ref = ?", projectRef);
    return row ? toProject(row) : undefined;
  }

  getProjectBySlug(slug: string): ProjectRecord | undefined {
    const row = this.#get("SELECT * FROM projects WHERE slug = ?", slug);
    return row ? toProject(row) : undefined;
  }

  listProjects(): ProjectRecord[] {
    return this.#all("SELECT * FROM projects ORDER BY created_at ASC, ref ASC").map(toProject);
  }

  // -- chats ----------------------------------------------------------------------------------------------------

  upsertChat(input: CreateChatInput): ChatRecord {
    return this.#transaction(() => {
      const existing = this.getChat(input.chatRef);
      if (existing) return existing;
      const ts = nowIso();
      this.#run(
        `INSERT INTO chats (ref, title, privacy_tier, cwd, conversation_id, worker_session_ref, active_turn_ref, archived_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
        input.chatRef,
        input.title,
        input.privacyTier,
        input.cwd,
        input.conversationId,
        input.workerSessionRef,
        input.activeTurnRef ?? null,
        ts,
        ts,
      );
      this.#insertRef(
        {
          ref: input.chatRef as CanonicalRef,
          scope: input.chatRef,
          privacyTier: input.privacyTier,
          metadata: { title: input.title, cwd: input.cwd },
        },
        ts,
      );
      this.#insertEvent(
        { type: "chat.created", ref: input.chatRef, data: { title: input.title, privacyTier: input.privacyTier } },
        ts,
      );
      const record = this.getChat(input.chatRef);
      if (!record) throw new Error(`failed to create chat ${input.chatRef}`);
      return record;
    });
  }

  getChat(chatRef: string): ChatRecord | undefined {
    const row = this.#get("SELECT * FROM chats WHERE ref = ?", chatRef);
    return row ? toChat(row) : undefined;
  }

  getChatByConversationId(conversationId: number): ChatRecord | undefined {
    const row = this.#get("SELECT * FROM chats WHERE conversation_id = ?", conversationId);
    return row ? toChat(row) : undefined;
  }

  listChats(options: { includeArchived?: boolean } = {}): ChatRecord[] {
    const sql = options.includeArchived
      ? "SELECT * FROM chats ORDER BY created_at ASC, ref ASC"
      : "SELECT * FROM chats WHERE archived_at IS NULL ORDER BY created_at ASC, ref ASC";
    return this.#all(sql).map(toChat);
  }

  updateChat(chatRef: string, patch: UpdateChatInput): ChatRecord {
    return this.#transaction(() => {
      const current = this.getChat(chatRef);
      if (!current) throw new Error(`unknown chat ${chatRef}`);
      const ts = nowIso();
      this.#run(
        "UPDATE chats SET title = ?, cwd = ?, active_turn_ref = ?, archived_at = ?, updated_at = ? WHERE ref = ?",
        patch.title ?? current.title,
        patch.cwd ?? current.cwd,
        patch.activeTurnRef !== undefined ? patch.activeTurnRef : current.activeTurnRef,
        patch.archivedAt !== undefined ? patch.archivedAt : current.archivedAt,
        ts,
        chatRef,
      );
      const updated = this.getChat(chatRef);
      if (!updated) throw new Error(`chat ${chatRef} vanished`);
      this.#insertEvent(
        {
          type: "chat.updated",
          ref: chatRef,
          data: { title: updated.title, activeTurnRef: updated.activeTurnRef, archivedAt: updated.archivedAt },
        },
        ts,
      );
      return updated;
    });
  }

  raiseChatPrivacyTier(chatRef: string, targetTier: PrivacyTier): ChatRecord {
    return this.#transaction(() => {
      const current = this.getChat(chatRef);
      if (!current) throw new Error(`unknown chat ${chatRef}`);
      if (tierRank(targetTier) < tierRank(current.privacyTier)) {
        throw new Error(`chat ${chatRef} privacy tier cannot be lowered from ${current.privacyTier} to ${targetTier}`);
      }
      if (current.privacyTier === targetTier) return current;
      const ts = nowIso();
      this.#run("UPDATE chats SET privacy_tier = ?, updated_at = ? WHERE ref = ?", targetTier, ts, chatRef);
      this.raiseRefPrivacyTier(chatRef, targetTier);
      this.raiseWorkerSessionPrivacyTier(chatRef, targetTier);
      this.#insertEvent({ type: "chat.tier_raised", ref: chatRef, data: { privacyTier: targetTier } }, ts);
      const updated = this.getChat(chatRef);
      if (!updated) throw new Error(`chat ${chatRef} vanished`);
      return updated;
    });
  }

  // -- tasks ----------------------------------------------------------------------------------------------------

  createTask(input: CreateTaskInput): TaskRecord {
    return this.#transaction(() => {
      const ts = nowIso();
      this.#run(
        `INSERT INTO tasks (ref, project_ref, origin_kind, origin_chat_ref, title, prompt, status, privacy_tier,
           delivery_mode, branch, base_commit, head_commit, worktree_path, worktree_dirty, worker_session_ref,
           conversation_id, summary, error, created_at, updated_at, completed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
        input.taskRef,
        input.projectRef,
        input.originKind,
        input.originChatRef ?? null,
        input.title,
        input.prompt,
        input.status ?? "queued",
        input.privacyTier,
        input.deliveryMode,
        input.branch ?? null,
        input.baseCommit ?? null,
        input.headCommit ?? null,
        input.worktreePath ?? null,
        input.worktreeDirty ? 1 : 0,
        input.workerSessionRef ?? null,
        input.conversationId ?? null,
        input.summary ?? null,
        input.error ?? null,
        ts,
        ts,
      );
      this.#insertRef(
        {
          ref: input.taskRef as CanonicalRef,
          scope: input.taskRef,
          privacyTier: input.privacyTier,
          metadata: {
            projectRef: input.projectRef,
            title: input.title,
            originKind: input.originKind,
            originChatRef: input.originChatRef ?? null,
          },
        },
        ts,
      );
      this.#insertEvent(
        {
          type: "task.created",
          ref: input.taskRef,
          data: {
            projectRef: input.projectRef,
            originKind: input.originKind,
            originChatRef: input.originChatRef ?? null,
            title: input.title,
            status: input.status ?? "queued",
            privacyTier: input.privacyTier,
          },
        },
        ts,
      );
      const task = this.getTask(input.taskRef);
      if (!task) throw new Error(`failed to create task ${input.taskRef}`);
      return task;
    });
  }

  getTask(taskRef: string): TaskRecord | undefined {
    const row = this.#get("SELECT * FROM tasks WHERE ref = ?", taskRef);
    return row ? toTask(row) : undefined;
  }

  getTaskByConversationId(conversationId: number): TaskRecord | undefined {
    const row = this.#get("SELECT * FROM tasks WHERE conversation_id = ?", conversationId);
    return row ? toTask(row) : undefined;
  }

  listTasks(filter: { projectRef?: string; status?: TaskStatus; originChatRef?: string } = {}): TaskRecord[] {
    const where: string[] = [];
    const params: SQLInputValue[] = [];
    if (filter.projectRef !== undefined) {
      where.push("project_ref = ?");
      params.push(filter.projectRef);
    }
    if (filter.status !== undefined) {
      where.push("status = ?");
      params.push(filter.status);
    }
    if (filter.originChatRef !== undefined) {
      where.push("origin_chat_ref = ?");
      params.push(filter.originChatRef);
    }
    const clause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    return this.#all(`SELECT * FROM tasks ${clause} ORDER BY created_at DESC, rowid DESC`, ...params).map(toTask);
  }

  findSimilarTasks(projectRef: string, title: string, prompt: string): TaskRecord[] {
    const candidates = this.#all(
      "SELECT * FROM tasks WHERE project_ref = ? AND status NOT IN ('cancelled') ORDER BY created_at DESC, rowid DESC LIMIT 50",
      projectRef,
    ).map(toTask);
    const normTitle = title.trim().toLowerCase();
    const tokenize = (s: string): Set<string> =>
      new Set(
        s
          .toLowerCase()
          .split(/[^a-z0-9가-힣_-]+/u)
          .filter((w) => w.length >= 3),
      );
    const queryTokens = tokenize(`${title} ${prompt}`);
    const matches: TaskRecord[] = [];
    for (const candidate of candidates) {
      const cTitle = candidate.title.trim().toLowerCase();
      if (normTitle.length > 0 && (cTitle === normTitle || cTitle.includes(normTitle) || normTitle.includes(cTitle))) {
        matches.push(candidate);
        continue;
      }
      if (queryTokens.size === 0) continue;
      const candTokens = tokenize(`${candidate.title} ${candidate.prompt}`);
      let overlap = 0;
      for (const tok of queryTokens) {
        if (candTokens.has(tok)) overlap += 1;
      }
      if (overlap >= 2) matches.push(candidate);
    }
    return matches;
  }

  updateTask(taskRef: string, patch: UpdateTaskInput): TaskRecord {
    return this.#transaction(() => {
      const current = this.getTask(taskRef);
      if (!current) throw new Error(`unknown task ${taskRef}`);
      const ts = nowIso();
      this.#run(
        `UPDATE tasks SET status = ?, branch = ?, base_commit = ?, head_commit = ?, worktree_path = ?,
           worktree_dirty = ?, worker_session_ref = ?, conversation_id = ?, summary = ?, error = ?,
           updated_at = ?, completed_at = ?
         WHERE ref = ?`,
        patch.status ?? current.status,
        patch.branch !== undefined ? patch.branch : current.branch,
        patch.baseCommit !== undefined ? patch.baseCommit : current.baseCommit,
        patch.headCommit !== undefined ? patch.headCommit : current.headCommit,
        patch.worktreePath !== undefined ? patch.worktreePath : current.worktreePath,
        patch.worktreeDirty !== undefined ? (patch.worktreeDirty ? 1 : 0) : current.worktreeDirty ? 1 : 0,
        patch.workerSessionRef !== undefined ? patch.workerSessionRef : current.workerSessionRef,
        patch.conversationId !== undefined ? patch.conversationId : current.conversationId,
        patch.summary !== undefined ? patch.summary : current.summary,
        patch.error !== undefined ? patch.error : current.error,
        ts,
        patch.completedAt !== undefined ? patch.completedAt : current.completedAt,
        taskRef,
      );
      const updated = this.getTask(taskRef);
      if (!updated) throw new Error(`task ${taskRef} vanished`);
      this.#insertEvent(
        {
          type: "task.updated",
          ref: taskRef,
          data: {
            projectRef: updated.projectRef,
            status: updated.status,
            headCommit: updated.headCommit,
            worktreeDirty: updated.worktreeDirty,
            summary: updated.summary,
            error: updated.error,
          },
        },
        ts,
      );
      return updated;
    });
  }

  appendTaskActivity(taskRef: string, kind: string, message: string, data?: Record<string, unknown> | null): TaskActivityRecord {
    return this.#transaction(() => {
      const ts = nowIso();
      const { lastInsertRowid } = this.#run(
        "INSERT INTO task_activity (task_ref, kind, message, data, created_at) VALUES (?, ?, ?, ?, ?)",
        taskRef,
        kind,
        message,
        data ? encode(data) : null,
        ts,
      );
      const row = this.#get("SELECT * FROM task_activity WHERE id = ?", lastInsertRowid);
      if (!row) throw new Error(`failed to record activity for ${taskRef}`);
      this.#insertEvent({ type: "task.activity", ref: taskRef, data: { kind, message, data: data ?? null } }, ts);
      return toTaskActivity(row);
    });
  }

  listTaskActivity(taskRef: string): TaskActivityRecord[] {
    return this.#all("SELECT * FROM task_activity WHERE task_ref = ? ORDER BY id ASC", taskRef).map(toTaskActivity);
  }

  // -- turns ----------------------------------------------------------------------------------------------------

  createTurn(input: CreateTurnInput): TurnRecord {
    return this.#transaction(() => {
      const ts = nowIso();
      this.#run(
        `INSERT INTO turns (ref, chat_ref, scope_ref, conversation_id, prompt, status, submission_id, error, started_at, completed_at)
         VALUES (?, ?, ?, ?, ?, 'running', ?, NULL, ?, NULL)`,
        input.turnRef,
        input.chatRef,
        input.scopeRef,
        input.conversationId,
        input.prompt,
        input.submissionId ?? null,
        ts,
      );
      const row = this.#get("SELECT * FROM turns WHERE ref = ?", input.turnRef);
      if (!row) throw new Error(`failed to create turn ${input.turnRef}`);
      this.#insertEvent(
        { type: "turn.started", ref: input.scopeRef, data: { turnRef: input.turnRef, chatRef: input.chatRef, prompt: input.prompt } },
        ts,
      );
      return toTurn(row);
    });
  }

  getTurn(turnRef: string): TurnRecord | undefined {
    const row = this.#get("SELECT * FROM turns WHERE ref = ?", turnRef);
    return row ? toTurn(row) : undefined;
  }

  listTurns(scopeRef: string): TurnRecord[] {
    return this.#all("SELECT * FROM turns WHERE scope_ref = ? ORDER BY started_at ASC, rowid ASC", scopeRef).map(toTurn);
  }

  updateTurn(turnRef: string, patch: UpdateTurnInput): TurnRecord {
    return this.#transaction(() => {
      const current = this.getTurn(turnRef);
      if (!current) throw new Error(`unknown turn ${turnRef}`);
      const ts = nowIso();
      this.#run(
        "UPDATE turns SET status = ?, submission_id = ?, error = ?, completed_at = ? WHERE ref = ?",
        patch.status ?? current.status,
        patch.submissionId !== undefined ? patch.submissionId : current.submissionId,
        patch.error !== undefined ? patch.error : current.error,
        patch.completedAt !== undefined ? patch.completedAt : current.completedAt,
        turnRef,
      );
      const updated = this.getTurn(turnRef);
      if (!updated) throw new Error(`turn ${turnRef} vanished`);
      if (patch.status && patch.status !== current.status) {
        this.#insertEvent(
          {
            type: `turn.${patch.status}`,
            ref: updated.scopeRef,
            data: { turnRef: updated.turnRef, chatRef: updated.chatRef, status: updated.status, error: updated.error },
          },
          ts,
        );
      }
      return updated;
    });
  }

  // -- instructions ---------------------------------------------------------------------------------------------

  createInstruction(input: CreateInstructionInput): InstructionRecord {
    return this.#transaction(() => {
      if (input.clientRequestId) {
        const existing = this.#get(
          "SELECT * FROM instructions WHERE scope_ref = ? AND client_request_id = ?",
          input.scopeRef,
          input.clientRequestId,
        );
        if (existing) return toInstruction(existing);
      }
      const ts = nowIso();
      const ref = input.instructionRef ?? `inst:${crypto.randomUUID()}`;
      const status = input.status ?? "queued";
      this.#run(
        `INSERT INTO instructions (ref, scope_ref, target_turn_ref, mode, content, status, client_request_id, submission_id, reason, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ref,
        input.scopeRef,
        input.targetTurnRef ?? null,
        input.mode,
        input.content,
        status,
        input.clientRequestId ?? null,
        input.submissionId ?? null,
        input.reason ?? null,
        ts,
        ts,
      );
      const row = this.#get("SELECT * FROM instructions WHERE ref = ?", ref);
      if (!row) throw new Error(`failed to create instruction ${ref}`);
      this.#insertEvent(
        {
          type: "instruction.created",
          ref: input.scopeRef,
          data: {
            instructionRef: ref,
            mode: input.mode,
            status,
            targetTurnRef: input.targetTurnRef ?? null,
            clientRequestId: input.clientRequestId ?? null,
          },
        },
        ts,
      );
      return toInstruction(row);
    });
  }

  getInstruction(instructionRef: string): InstructionRecord | undefined {
    const row = this.#get("SELECT * FROM instructions WHERE ref = ?", instructionRef);
    return row ? toInstruction(row) : undefined;
  }

  listInstructions(scopeRef: string): InstructionRecord[] {
    return this.#all("SELECT * FROM instructions WHERE scope_ref = ? ORDER BY created_at ASC, rowid ASC", scopeRef).map(toInstruction);
  }

  listQueuedInstructions(scopeRef: string): InstructionRecord[] {
    return this.#all(
      "SELECT * FROM instructions WHERE scope_ref = ? AND status = 'queued' ORDER BY created_at ASC, rowid ASC",
      scopeRef,
    ).map(toInstruction);
  }

  updateInstruction(instructionRef: string, patch: UpdateInstructionInput): InstructionRecord {
    return this.#transaction(() => {
      const current = this.getInstruction(instructionRef);
      if (!current) throw new Error(`unknown instruction ${instructionRef}`);
      const ts = nowIso();
      const nextStatus = patch.status ?? current.status;
      this.#run(
        "UPDATE instructions SET status = ?, submission_id = ?, reason = ?, updated_at = ? WHERE ref = ?",
        nextStatus,
        patch.submissionId !== undefined ? patch.submissionId : current.submissionId,
        patch.reason !== undefined ? patch.reason : current.reason,
        ts,
        instructionRef,
      );
      const updated = this.getInstruction(instructionRef);
      if (!updated) throw new Error(`instruction ${instructionRef} vanished`);
      this.#insertEvent(
        {
          type: `instruction.${nextStatus}`,
          ref: updated.scopeRef,
          data: {
            instructionRef: updated.instructionRef,
            mode: updated.mode,
            status: updated.status,
            reason: updated.reason,
            targetTurnRef: updated.targetTurnRef,
          },
        },
        ts,
      );
      return updated;
    });
  }

  cancelQueuedInstruction(instructionRef: string, reason = "owner_cancelled"): InstructionRecord | undefined {
    return this.#transaction(() => {
      const current = this.getInstruction(instructionRef);
      if (!current || current.status !== "queued") return undefined;
      return this.updateInstruction(instructionRef, { status: "cancelled", reason });
    });
  }

  // -- notifications --------------------------------------------------------------------------------------------

  upsertNotification(input: UpsertNotificationInput): NotificationRecord {
    return this.#transaction(() => {
      const existing = this.getNotificationByEntity(input.kind, input.ref);
      const ts = nowIso();
      if (existing) {
        return existing;
      }
      const notificationRef = input.notificationRef ?? `notif:${crypto.randomUUID()}`;
      const status = input.status ?? "unread";
      this.#run(
        `INSERT INTO notifications (ref, kind, entity_ref, scope_ref, title, body, status, data, created_at, updated_at, resolved_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        notificationRef,
        input.kind,
        input.ref,
        input.scopeRef,
        input.title,
        input.body,
        status,
        input.data ? encode(input.data) : null,
        ts,
        ts,
        status === "resolved" ? ts : null,
      );
      const created = this.getNotification(notificationRef);
      if (!created) throw new Error(`failed to create notification ${notificationRef}`);
      this.#insertEvent(
        { type: "notification.created", ref: input.scopeRef, data: { notificationRef, kind: input.kind, entityRef: input.ref } },
        ts,
      );
      return created;
    });
  }

  getNotification(notificationRef: string): NotificationRecord | undefined {
    const row = this.#get("SELECT * FROM notifications WHERE ref = ?", notificationRef);
    return row ? toNotification(row) : undefined;
  }

  getNotificationByEntity(kind: string, entityRef: string): NotificationRecord | undefined {
    const row = this.#get("SELECT * FROM notifications WHERE kind = ? AND entity_ref = ?", kind, entityRef);
    return row ? toNotification(row) : undefined;
  }

  listNotifications(filter: { status?: "unread" | "read" | "resolved"; kind?: string; scopeRef?: string } = {}): NotificationRecord[] {
    const where: string[] = [];
    const params: SQLInputValue[] = [];
    if (filter.status !== undefined) {
      where.push("status = ?");
      params.push(filter.status);
    }
    if (filter.kind !== undefined) {
      where.push("kind = ?");
      params.push(filter.kind);
    }
    if (filter.scopeRef !== undefined) {
      where.push("scope_ref = ?");
      params.push(filter.scopeRef);
    }
    const clause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    return this.#all(`SELECT * FROM notifications ${clause} ORDER BY created_at DESC, rowid DESC`, ...params).map(toNotification);
  }

  markNotificationRead(notificationRef: string): NotificationRecord | undefined {
    return this.#transaction(() => {
      const current = this.getNotification(notificationRef);
      if (!current) return undefined;
      if (current.status !== "unread") return current;
      const ts = nowIso();
      this.#run("UPDATE notifications SET status = 'read', updated_at = ? WHERE ref = ? AND status = 'unread'", ts, notificationRef);
      const updated = this.getNotification(notificationRef);
      if (updated) {
        this.#insertEvent({ type: "notification.read", ref: updated.scopeRef, data: { notificationRef } }, ts);
      }
      return updated;
    });
  }

  // -- misc -----------------------------------------------------------------------------------------------------

  getPragmas(): LedgerPragmas {
    const journal = this.#db.prepare("PRAGMA journal_mode").get();
    const synchronous = this.#db.prepare("PRAGMA synchronous").get();
    const foreignKeys = this.#db.prepare("PRAGMA foreign_keys").get();
    const busyTimeout = this.#db.prepare("PRAGMA busy_timeout").get();
    return {
      journalMode: String(journal?.["journal_mode"] ?? ""),
      synchronous: Number(synchronous?.["synchronous"] ?? -1),
      foreignKeys: Number(foreignKeys?.["foreign_keys"] ?? 0) === 1,
      busyTimeout: Number(busyTimeout?.["timeout"] ?? busyTimeout?.["busy_timeout"] ?? -1),
    };
  }

  close(): void {
    this.#statements.clear();
    if (this.#db.isOpen) this.#db.close();
  }
}

function asObject(data: unknown): Record<string, unknown> {
  if (data === undefined || data === null) return {};
  if (typeof data === "object" && !Array.isArray(data)) return data as Record<string, unknown>;
  return { data };
}
