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
} from "./refs.ts";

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

// ---------------------------------------------------------------------------------------------------------------
// Ledger
// ---------------------------------------------------------------------------------------------------------------

/** Neul's SQLite ledger (`ledger/neul.db`): commands, events, decisions, refs, write intents and worker sessions. */
export class Ledger {
  readonly path: string;
  readonly #db: DatabaseSync;
  readonly #statements = new Map<string, StatementSync>();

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

  /** Runs `fn` inside `BEGIN IMMEDIATE ... COMMIT`, rolling back on any throw. Nested calls join the outer TX. */
  #transaction<T>(fn: () => T): T {
    if (this.#db.isTransaction) return fn();
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.#db.exec("COMMIT");
      return result;
    } catch (error) {
      if (this.#db.isTransaction) this.#db.exec("ROLLBACK");
      throw error;
    }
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
    return { seq: lastInsertRowid, ts, type: input.type, ref: input.ref, commandId, data: JSON.parse(encode(data)) };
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
