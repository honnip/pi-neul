import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  type AdoptShellProcessInput,
  type ArtifactStore,
  type JobRecord,
  type JobStatus,
  type Ledger,
  type PrivacyTier,
  type SecretStore,
  type ShellJobManagerAdapter,
  type StatePaths,
  type TrackForegroundShellInput,
  mintRef,
  tierRank,
} from "../kernel/index.ts";
import { hasLiveGroupMembers, readProcStat, terminateProcessGroup } from "../plugins/shell/process-utils.ts";

export interface BackgroundJobManagerOptions {
  readonly ledger: Ledger;
  readonly artifacts: ArtifactStore;
  readonly secretStore: SecretStore;
  readonly statePaths: StatePaths;
  /** Byte budget of `boundedOutput` and previews; default 8192. */
  readonly maxOutputBytes?: number;
  /** SIGTERM → SIGKILL grace when stopping a process group; default 1500. */
  readonly cancelGraceMs?: number;
  /**
   * Delivers a finished job to its origin conversation. Called before the job is marked delivered, so a crash in between
   * redelivers it; implementations should submit with a stable request id (`JSON.stringify([job.jobRef, "update"])`).
   */
  readonly onDeliverJobUpdate: (job: JobRecord) => Promise<void>;
  /** Fired when job rows changed and new ledger events may be pending. */
  readonly onEventsReady?: () => Promise<void>;
  /** Fired once a job this process ran has left `running` and its process is gone, before delivery. */
  readonly onJobSettled?: (job: JobRecord) => void;
  readonly onScopeSettled?: (scopeRef: string) => void;
}

const DEFAULT_MAX_OUTPUT_BYTES = 8192;
const DEFAULT_CANCEL_GRACE_MS = 1500;
/** Extra wait beyond the grace period before a cancel finalizes without the child's `close`. */
const CANCEL_COMPLETION_SLACK_MS = 5000;
/** Largest amount of a job's output kept when it is read back (head + tail); the rest is omitted. */
const MAX_CAPTURED_BYTES = 4 * 1024 * 1024;
const CAPTURED_HEAD_BYTES = 1024 * 1024;
const CAPTURED_TAIL_BYTES = MAX_CAPTURED_BYTES - CAPTURED_HEAD_BYTES;
/** Hard cap on the log file itself so a runaway job cannot fill the disk; later output is dropped. */
const MAX_LOG_FILE_BYTES = 256 * 1024 * 1024;

interface ActiveShellHandle {
  readonly jobRef: string;
  readonly input: AdoptShellProcessInput;
  readonly outputPath: string;
  fd: number | null;
  /** Bytes in the log file so far (initial output included); output past `MAX_LOG_FILE_BYTES` is dropped. */
  bytesWritten: number;
  writeError: Error | null;
  cancelled: boolean;
  cancelReason: string | null;
  timedOut: boolean;
  /** Set once `finalize` started; later `close`/`error` events are ignored. */
  finalizing: boolean;
  /** Set by `close()`: the manager let go of the process without recording a result. */
  detached: boolean;
  timeoutHandle: NodeJS.Timeout | null;
  readonly completionPromise: Promise<void>;
  readonly resolveCompletion: () => void;
  readonly detachListeners: () => void;
}

interface StoredOutput {
  readonly artifactRef: string | null;
  readonly boundedOutput: string;
}

interface OrphanStopOutcome {
  readonly pidReused: boolean;
  readonly skippedReason: string | null;
  readonly warning: string | null;
  /** The process could not be stopped and may still be running (a reused PID means the original is gone). */
  readonly mayBeLive: boolean;
}

/**
 * The isolation guard tracks an unverified orphan until its PID and process group are gone.
 */
function orphanStopMetadata(job: JobRecord, stop: OrphanStopOutcome): Record<string, unknown> {
  return {
    pidReused: stop.pidReused,
    ...(stop.skippedReason !== null ? { stopSkippedReason: stop.skippedReason } : {}),
    ...(stop.mayBeLive ? {
      unverifiedLiveOrphan: true, unverifiedLivePid: job.pid, unverifiedLivePgid: job.pgid ?? job.pid,
    } : {}),
  };
}

function liveJobGroup(job: JobRecord): number | null {
  const pgid = job.pgid ?? job.metadata?.unverifiedLivePgid ?? job.pid;
  return typeof pgid === "number" && Number.isInteger(pgid) && pgid > 0 && hasLiveGroupMembers(pgid) ? pgid : null;
}

function lingeringGroupMetadata(pgid: number | null): Record<string, unknown> {
  return pgid === null ? {} : { lingeringGroup: true, unverifiedLivePgid: pgid };
}

export function isPidPresent(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function firstLine(command: string): string {
  const line = command.trim().split(/\r?\n/)[0]?.trim() ?? "";
  return line.length > 120 ? `${line.slice(0, 117)}...` : line;
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
  const seconds = ms / 1000;
  if (seconds < 60) {
    const rounded = Math.round(seconds * 10) / 10;
    return `${Number.isInteger(rounded) ? rounded.toFixed(0) : rounded.toFixed(1)}s`;
  }
  const totalSeconds = Math.round(seconds);
  const minutes = Math.floor(totalSeconds / 60);
  const rest = totalSeconds % 60;
  return rest === 0 ? `${minutes}m` : `${minutes}m ${rest}s`;
}

/**
 * Keep the tail of `buffer` within `maxBytes`, starting at a UTF-8 character boundary, and append a notice naming
 * `fullRef` when anything was dropped.
 */
function tailBound(buffer: Buffer, maxBytes: number, fullRef: string): string {
  if (buffer.length <= maxBytes) return buffer.toString("utf8");
  const notice = (shown: number): string =>
    `\n[output truncated: showing ${shown} of ${buffer.length} bytes of bash; full output: ${fullRef}]`;
  // `shown` never has more digits than the total, so this bounds the notice's length.
  const budget = Math.max(0, maxBytes - Buffer.byteLength(notice(buffer.length), "utf8"));
  let start = buffer.length - budget;
  while (start < buffer.length && (buffer[start]! & 0xc0) === 0x80) start++;
  const tail = buffer.subarray(start);
  return tail.toString("utf8") + notice(tail.length);
}

function trimIncompleteUtf8Tail(buffer: Buffer): Buffer {
  if (buffer.length === 0) return buffer;
  let i = buffer.length - 1;
  const minIndex = Math.max(0, buffer.length - 4);
  while (i >= minIndex && (buffer[i]! & 0xc0) === 0x80) i--;
  if (i < minIndex) return buffer.subarray(0, minIndex);
  const lead = buffer[i]!;
  if (lead < 0x80) return buffer;
  const expected = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
  return buffer.length - i < expected ? buffer.subarray(0, i) : buffer;
}

function boundBuffer(buffer: Buffer): Buffer {
  if (buffer.length <= MAX_CAPTURED_BYTES) return buffer;
  const head = trimIncompleteUtf8Tail(buffer.subarray(0, CAPTURED_HEAD_BYTES));
  let tail = buffer.subarray(buffer.length - CAPTURED_TAIL_BYTES);
  let skip = 0;
  while (skip < tail.length && (tail[skip]! & 0xc0) === 0x80) skip++;
  tail = tail.subarray(skip);
  const omitted = buffer.length - head.length - tail.length;
  return Buffer.concat([
    head,
    Buffer.from(`\n[... ${omitted} bytes omitted from the middle of the captured output ...]\n`, "utf8"),
    tail,
  ]);
}

function readRange(fd: number, position: number, length: number): Buffer {
  const buffer = Buffer.alloc(length);
  let filled = 0;
  while (filled < length) {
    const n = fs.readSync(fd, buffer, filled, length - filled, position + filled);
    if (n === 0) break;
    filled += n;
  }
  return filled === length ? buffer : buffer.subarray(0, filled);
}

/**
 * Read a job log without ever materializing more than `MAX_CAPTURED_BYTES`: a larger log keeps its head and tail with a
 * marker for the omitted middle. Returns null when the file does not exist.
 */
function readBoundedLog(file: string): Buffer | null {
  let fd: number;
  try {
    fd = fs.openSync(file, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw Object.assign(new Error(`Job log is not a regular file`), { code: "EISDIR" });
    }
    const size = stat.size;
    if (size <= MAX_CAPTURED_BYTES) return readRange(fd, 0, size);
    const head = trimIncompleteUtf8Tail(readRange(fd, 0, CAPTURED_HEAD_BYTES));
    let tail = readRange(fd, size - CAPTURED_TAIL_BYTES, CAPTURED_TAIL_BYTES);
    let skip = 0;
    while (skip < tail.length && (tail[skip]! & 0xc0) === 0x80) skip++;
    tail = tail.subarray(skip);
    const omitted = size - head.length - tail.length;
    return Buffer.concat([
      head,
      Buffer.from(`\n[... ${omitted} bytes omitted from the middle of the captured output ...]\n`, "utf8"),
      tail,
    ]);
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // Nothing to release.
    }
  }
}

function streamsClosed(child: ChildProcess): boolean {
  return [child.stdout, child.stderr].every((stream) => stream === null || stream.destroyed || stream.readableEnded);
}

function warn(message: string, error: unknown): void {
  const detail = error instanceof Error ? error.message : String(error);
  process.emitWarning(`${message}: ${detail}`, { code: "NEUL_JOBS" });
}

/** Owns background shell processes: captures their output, records results in the ledger, and delivers them once. */
export class BackgroundJobManager implements ShellJobManagerAdapter {
  readonly #ledger: Ledger;
  readonly #artifacts: ArtifactStore;
  readonly #secretStore: SecretStore;
  readonly #statePaths: StatePaths;
  readonly #maxOutputBytes: number;
  readonly #cancelGraceMs: number;
  readonly #onDeliverJobUpdate: (job: JobRecord) => Promise<void>;
  readonly #onEventsReady: (() => Promise<void>) | undefined;
  readonly #onJobSettled: ((job: JobRecord) => void) | undefined;
  readonly #onScopeSettled: ((scopeRef: string) => void) | undefined;
  readonly #active = new Map<string, ActiveShellHandle>();
  readonly #lingeringGroups = new Map<string, { readonly scopeRef: string; readonly pgid: number }>();
  /** Foreground shells of this host by writer-guard ref. */
  readonly #foreground = new Map<string, { readonly detach: () => void }>();
  readonly #groupWatchers = new Map<string, ReturnType<typeof setInterval>>();
  readonly #delivering = new Map<string, Promise<boolean>>();
  #closed = false;
  /** Restart stop outcomes of orphaned shell jobs, recorded once `reconcileShellJobsOnRestart` settles them. */
  readonly #orphanStops = new Map<string, OrphanStopOutcome>();

  constructor(options: BackgroundJobManagerOptions) {
    this.#ledger = options.ledger;
    this.#artifacts = options.artifacts;
    this.#secretStore = options.secretStore;
    this.#statePaths = options.statePaths;
    this.#maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    this.#cancelGraceMs = options.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS;
    this.#onDeliverJobUpdate = options.onDeliverJobUpdate;
    this.#onEventsReady = options.onEventsReady;
    this.#onJobSettled = options.onJobSettled;
    this.#onScopeSettled = options.onScopeSettled;
  }

  /** Whether a shell process this host adopted for `scopeRef` is still running. */
  hasActiveJobsForScope(scopeRef: string): boolean {
    for (const [jobRef, { pgid }] of this.#lingeringGroups) {
      this.#pruneLingeringGroup(jobRef, pgid);
    }
    for (const entry of this.#lingeringGroups.values()) {
      if (entry.scopeRef === scopeRef) return true;
    }
    for (const handle of this.#active.values()) {
      if (handle.input.scopeRef === scopeRef) return true;
    }
    return false;
  }

  /**
   * Durably record a foreground shell as a writer the moment it spawns, so a host that crashes while it runs leaves a
   * record the next host stops it by (`stopOrphanedWritersOnRestart`). Hidden from job listings and never delivered.
   */
  trackForegroundShell(input: TrackForegroundShellInput): string {
    if (this.#closed) throw new Error("BackgroundJobManager is closed");
    const jobRef = this.#ledger.recordForegroundShell({
      scopeRef: input.scopeRef,
      workerRef: this.#ledger.getWorkerSessionByConversationId(input.originConversationId)?.workerRef ?? null,
      privacyTier: input.privacyTier,
      cwd: input.cwd,
      pid: input.pid,
      pgid: input.pgid,
      procStartTicks: input.procStartTicks,
      startedAt: new Date(input.startedAtMs).toISOString(),
      metadata: {
        startedAtMs: input.startedAtMs,
        originConversationId: input.originConversationId,
        callId: input.originToolCallId,
      },
    });
    this.#foreground.set(jobRef, { detach: input.detach });
    return jobRef;
  }

  /**
   * The foreground shell's leader exited or was stopped: keep guarding its process group while members of it linger
   * (they may still write to the worktree), otherwise drop the guard and report the scope settled.
   */
  settleForegroundShell(foregroundRef: string): void {
    this.#foreground.delete(foregroundRef);
    const job = this.#ledger.getJob(foregroundRef);
    if (!job || job.metadata?.foregroundLingering !== true) return;
    const pgid = liveJobGroup(job);
    if (pgid === null) {
      this.#ledger.deleteForegroundShell(foregroundRef);
      this.#onScopeSettled?.(job.scopeRef);
      return;
    }
    // The leader is gone, so its PID may be reused: only the process group stays guarded.
    this.#ledger.updateJob(foregroundRef, {
      pid: null,
      procStartTicks: null,
      metadata: { ...job.metadata, foregroundRunning: false, ...lingeringGroupMetadata(pgid) },
    });
    this.#watchLingeringGroup(foregroundRef, job.scopeRef, pgid);
  }

  /**
   * Let go of foreground shells without stopping them or clearing their guards, as a crash would: the next host stops
   * them before isolating or pruning anything they may write to.
   */
  detachForegroundShells(): void {
    const shells = [...this.#foreground.values()];
    this.#foreground.clear();
    for (const { detach } of shells) {
      try {
        detach();
      } catch (error) {
        warn("failed to detach a foreground shell", error);
      }
    }
  }

  // -- output helpers ---------------------------------------------------------------------------------------------

  #redact(raw: Buffer | string): Buffer {
    const text = typeof raw === "string" ? raw : boundBuffer(raw).toString("utf8");
    return Buffer.from(this.#secretStore.redactText(text), "utf8");
  }

  #redactJob(job: JobRecord): JobRecord {
    const label = this.#secretStore.redactText(job.label);
    const command = job.command === null ? null : this.#secretStore.redactText(job.command);
    const summary = job.summary === null ? null : this.#secretStore.redactText(job.summary);
    const boundedOutput = job.boundedOutput === null ? null : this.#secretStore.redactText(job.boundedOutput);
    if (
      label === job.label &&
      command === job.command &&
      summary === job.summary &&
      boundedOutput === job.boundedOutput
    ) {
      return job;
    }
    return { ...job, label, command, summary, boundedOutput };
  }

  #failedCaptureNotice(error: unknown): string {
    const detail = error instanceof Error ? error.message : String(error);
    return this.#secretStore.redactText(`[job output unavailable: ${detail}]`);
  }

  #removeLog(file: string | null): void {
    if (file === null) return;
    try {
      fs.rmSync(file, { force: true });
    } catch (error) {
      warn(`failed to remove job log ${file}`, error);
    }
  }

  /** The tier a job's row and output must carry now: its own, or its scope's live tier when that rose since. */
  #livePrivacyTier(job: Pick<JobRecord, "scopeRef" | "workerRef" | "privacyTier">): PrivacyTier {
    const worker = job.workerRef === null ? undefined : this.#ledger.getWorkerSession(job.workerRef);
    if (worker?.tierFixed) return job.privacyTier;
    const scopeTier = this.#ledger.getTask(job.scopeRef)?.privacyTier ??
      this.#ledger.getChat(job.scopeRef)?.privacyTier ?? job.privacyTier;
    return tierRank(scopeTier) > tierRank(job.privacyTier) ? scopeTier : job.privacyTier;
  }

  /** The tier to store a job's output at, read at the moment of persistence; raises the job's row to it first. */
  #outputPrivacyTier(job: JobRecord): PrivacyTier {
    const tier = this.#livePrivacyTier(job);
    if (tier !== job.privacyTier) this.#ledger.raiseJobsPrivacyTier(job.scopeRef, tier);
    return tier;
  }

  /** Redact `raw`, store it as one immutable artifact, and return the artifact ref and the tail-bounded text. */
  #storeOutput(job: { readonly scopeRef: string; readonly privacyTier: PrivacyTier }, raw: Buffer | string): StoredOutput {
    const redacted = this.#redact(raw);
    const artifact = this.#artifacts.write({
      content: redacted,
      scope: job.scopeRef,
      privacyTier: job.privacyTier,
      label: "bash job",
      mediaType: "text/plain; charset=utf-8",
    });
    return { artifactRef: artifact.ref, boundedOutput: tailBound(redacted, this.#maxOutputBytes, artifact.ref) };
  }

  #notifyEventsReady(): Promise<void> {
    const notify = this.#onEventsReady;
    if (!notify) return Promise.resolve();
    return notify().catch((error: unknown) => warn("onEventsReady failed", error));
  }

  // -- adoption ---------------------------------------------------------------------------------------------------

  async adoptRunningProcess(input: AdoptShellProcessInput): Promise<{ readonly jobRef: string; readonly boundedPreview: string }> {
    if (this.#closed) throw new Error("BackgroundJobManager is closed");
    // Everything up to the listeners is synchronous, so no `data` event can slip in between.
    const jobRef = mintRef("job");
    const id = jobRef.slice("job:".length);
    const jobsDir = this.#statePaths.jobsDir;
    const outputPath = path.join(jobsDir, `${id}.log`);

    fs.mkdirSync(jobsDir, { recursive: true, mode: 0o700 });
    const redactedCommand = this.#secretStore.redactText(input.command);
    const fd = fs.openSync(outputPath, "a", 0o600);
    let initialBytes = 0;
    try {
      if (input.initialOutput.length > 0) {
        const initialSlice =
          input.initialOutput.length > MAX_LOG_FILE_BYTES
            ? input.initialOutput.subarray(0, MAX_LOG_FILE_BYTES)
            : input.initialOutput;
        initialBytes = fs.writeSync(fd, initialSlice);
      }
      // The job takes over from the foreground writer guard in one step: a crash never leaves the process unrecorded
      // or recorded twice.
      this.#ledger.atomically(() => {
        this.#ledger.createJob({
          jobRef,
          kind: "shell",
          scopeRef: input.scopeRef,
          originConversationId: input.originConversationId,
          originToolCallId: input.originToolCallId,
          // The scope may have been raised while the command ran in the foreground.
          privacyTier: this.#livePrivacyTier({ scopeRef: input.scopeRef, workerRef: null, privacyTier: input.privacyTier }),
          label: this.#secretStore.redactText(`bash: ${firstLine(redactedCommand)}`),
          command: redactedCommand,
          cwd: input.cwd,
          pid: input.pid,
          pgid: input.pgid,
          procStartTicks: input.procStartTicks,
          outputPath,
          metadata: { startedAtMs: input.startedAtMs, timeoutMs: input.timeoutMs ?? null },
        });
        if (input.foregroundRef !== undefined) this.#ledger.deleteForegroundShell(input.foregroundRef);
      });
      if (input.foregroundRef !== undefined) this.#foreground.delete(input.foregroundRef);
    } catch (error) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close failure while unwinding.
      }
      this.#removeLog(outputPath);
      throw error;
    }

    const { child } = input;
    let resolveCompletion!: () => void;
    const completionPromise = new Promise<void>((resolve) => {
      resolveCompletion = resolve;
    });

    const onData = (chunk: Buffer | string): void => {
      if (handle.fd === null || handle.writeError) return;
      try {
        const data = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
        const room = MAX_LOG_FILE_BYTES - handle.bytesWritten;
        if (room <= 0) return;
        const slice = data.length > room ? data.subarray(0, room) : data;
        fs.writeSync(handle.fd, slice);
        handle.bytesWritten += slice.length;
      } catch (error) {
        handle.writeError = error instanceof Error ? error : new Error(String(error));
      }
    };
    const onClose = (code: number | null, signal: NodeJS.Signals | null): void => {
      void this.#finalize(handle, code, signal);
    };
    const onError = (error: Error): void => {
      handle.writeError ??= error;
      void this.#finalize(handle, child.exitCode, child.signalCode);
    };

    const handle: ActiveShellHandle = {
      jobRef,
      input,
      outputPath,
      fd,
      bytesWritten: initialBytes,
      writeError: null,
      cancelled: false,
      cancelReason: null,
      timedOut: false,
      finalizing: false,
      detached: false,
      timeoutHandle: null,
      completionPromise,
      resolveCompletion,
      detachListeners: () => {
        child.stdout?.off("data", onData);
        child.stderr?.off("data", onData);
        child.off("close", onClose);
        child.off("error", onError);
      },
    };
    this.#active.set(jobRef, handle);

    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.on("close", onClose);
    child.on("error", onError);
    child.stdout?.resume();
    child.stderr?.resume();

    if (input.timeoutMs !== undefined && input.timeoutMs > 0) {
      const remainingMs = Math.max(0, input.startedAtMs + input.timeoutMs - Date.now());
      handle.timeoutHandle = setTimeout(() => {
        handle.timeoutHandle = null;
        if (handle.finalizing || handle.cancelled) return;
        handle.timedOut = true;
        void this.#stopTimedOut(handle);
      }, remainingMs);
      handle.timeoutHandle.unref();
    }

    // The child may have exited and closed its pipes before it was handed over: `close` will not fire again.
    if ((child.exitCode !== null || child.signalCode !== null) && streamsClosed(child)) {
      setImmediate(() => void this.#finalize(handle, child.exitCode, child.signalCode));
    }

    const boundedPreview = tailBound(this.#redact(input.initialOutput), this.#maxOutputBytes, jobRef);
    void this.#notifyEventsReady();
    return { jobRef, boundedPreview };
  }

  async #waitForCompletionWithSlack(handle: ActiveShellHandle): Promise<boolean> {
    const controller = new AbortController();
    try {
      return await Promise.race([
        handle.completionPromise.then(() => true),
        delay(this.#cancelGraceMs + CANCEL_COMPLETION_SLACK_MS, false, {
          ref: false,
          signal: controller.signal,
        }).catch(() => true),
      ]);
    } finally {
      controller.abort();
    }
  }

  /**
   * After the timeout fired: stop the process group, then, like `cancelJob`, record the result without waiting for
   * `close` when an escaped descendant keeps the pipes open.
   */
  async #stopTimedOut(handle: ActiveShellHandle): Promise<void> {
    const { input, jobRef } = handle;
    if (handle.finalizing || handle.cancelled || handle.detached) return;
    try {
      await terminateProcessGroup(input.pid, input.pgid, input.procStartTicks, { graceMs: this.#cancelGraceMs });
    } catch (error) {
      warn(`failed to stop timed-out job ${jobRef}`, error);
    }
    if (handle.finalizing || handle.detached) return;
    const settled = await this.#waitForCompletionWithSlack(handle);
    if (!settled && !handle.finalizing && !handle.detached) {
      await this.#finalize(handle, input.child.exitCode, input.child.signalCode);
    }
  }

  /** Record the result of an adopted process once; resolves when its row is final and delivery was attempted. */
  #finalize(handle: ActiveShellHandle, exitCode: number | null, signal: NodeJS.Signals | null): Promise<void> {
    if (handle.finalizing || handle.detached) return handle.completionPromise;
    handle.finalizing = true;
    void this.#runFinalize(handle, exitCode, signal)
      .catch((error: unknown) => warn(`failed to finalize job ${handle.jobRef}`, error))
      .finally(() => handle.resolveCompletion());
    return handle.completionPromise;
  }

  async #runFinalize(handle: ActiveShellHandle, exitCode: number | null, signal: NodeJS.Signals | null): Promise<void> {
    const { input, jobRef, outputPath } = handle;
    if (handle.timeoutHandle) clearTimeout(handle.timeoutHandle);
    handle.timeoutHandle = null;
    handle.detachListeners();
    if (handle.fd !== null) {
      try {
        fs.closeSync(handle.fd);
      } catch (error) {
        warn(`failed to close output of job ${jobRef}`, error);
      }
      handle.fd = null;
    }

    try {
      let stored: StoredOutput;
      try {
        const raw = readBoundedLog(outputPath) ?? Buffer.alloc(0);
        const liveJob = this.#ledger.getJob(jobRef);
        const privacyTier = liveJob ? this.#outputPrivacyTier(liveJob) : input.privacyTier;
        stored = this.#storeOutput({ ...input, privacyTier }, raw);
      } catch (error) {
        // Unreadable log or failed artifact write: the job must still transition cleanly out of `running`.
        warn(`failed to capture output of job ${jobRef}`, error);
        stored = { artifactRef: null, boundedOutput: this.#failedCaptureNotice(error) };
      }

      const durationMs = Math.max(0, Date.now() - input.startedAtMs);
      let status: JobStatus;
      let summary: string;
      if (handle.cancelled) {
        status = "cancelled";
        summary = "cancelled";
      } else if (handle.timedOut) {
        status = "failed";
        summary = `timed out after ${formatDuration(input.timeoutMs ?? durationMs)}`;
      } else if (exitCode === 0) {
        status = "completed";
        summary = `exited with code 0 after ${formatDuration(durationMs)}`;
      } else {
        status = "failed";
        summary =
          exitCode !== null
            ? `exited with code ${exitCode} after ${formatDuration(durationMs)}`
            : signal !== null
              ? `killed by ${signal} after ${formatDuration(durationMs)}`
              : `failed after ${formatDuration(durationMs)}${handle.writeError ? `: ${handle.writeError.message}` : ""}`;
      }

      const current = this.#ledger.getJob(jobRef);
      if (current && current.status === "running") {
        this.#ledger.updateJob(jobRef, {
          status,
          exitCode,
          signal: signal ?? null,
          durationMs,
          summary: this.#secretStore.redactText(summary),
          boundedOutput: stored.boundedOutput,
          artifactRef: stored.artifactRef,
          completedAt: new Date().toISOString(),
          metadata: {
            ...current.metadata,
            ...(handle.cancelled && handle.cancelReason !== null
              ? { reason: this.#secretStore.redactText(handle.cancelReason) } : {}),
            // A group that is still live stays guarded as a lingering group instead.
            ...(current.metadata?.terminationPending === true ? { terminationPending: false } : {}),
            ...lingeringGroupMetadata(liveJobGroup(current)),
          },
        });
      }
      // Persist the terminal row before unlinking so a crash earlier keeps the log for restart reconciliation.
      this.#removeLog(outputPath);
    } finally {
      this.#active.delete(jobRef);
    }
    const settled = this.#ledger.getJob(jobRef);
    if (settled) this.#trackJobSettlement(settled);

    try {
      await this.deliverJobUpdateOnce(jobRef);
    } catch (error) {
      // The job stays undelivered; restart reconciliation delivers it again.
      warn(`failed to deliver job ${jobRef}`, error);
    }
    await this.#notifyEventsReady();
  }

  // -- queries and delivery ---------------------------------------------------------------------------------------

  getExistingJobForCall(originConversationId: number, originToolCallId: string): JobRecord | undefined {
    const job = this.#ledger.getJobByOriginToolCall(originConversationId, originToolCallId);
    return job ? this.#redactJob(job) : undefined;
  }

  /** Deliver a finished job's update to its origin once; true only for the call that marked it delivered. */
  async deliverJobUpdateOnce(jobRef: string): Promise<boolean> {
    const previous = this.#delivering.get(jobRef);
    const run = (previous ?? Promise.resolve(false)).catch(() => false).then(() => this.#deliverNow(jobRef));
    this.#delivering.set(jobRef, run);
    try {
      return await run;
    } finally {
      if (this.#delivering.get(jobRef) === run) this.#delivering.delete(jobRef);
    }
  }

  async #deliverNow(jobRef: string): Promise<boolean> {
    const job = this.#ledger.getJob(jobRef);
    if (!job || job.status === "running" || job.delivered) return false;
    // Deliver first, then mark: a crash in between redelivers (at least once), and the delivery's stable request id
    // makes the redelivery idempotent.
    await this.#onDeliverJobUpdate(this.#redactJob(job));
    return this.#ledger.markJobDelivered(jobRef);
  }

  /** Resolve once an adopted job in this process has finished; the current row otherwise. */
  async waitForJob(jobRef: string): Promise<JobRecord | undefined> {
    const handle = this.#active.get(jobRef);
    if (handle) await handle.completionPromise;
    const job = this.#ledger.getJob(jobRef);
    return job ? this.#redactJob(job) : undefined;
  }

  // -- cancellation -----------------------------------------------------------------------------------------------

  #trackJobSettlement(settled: JobRecord): void {
    if (this.#closed) return;
    const pgid = settled.metadata?.unverifiedLivePgid;
    // The shell can close its pipes while another member of its process group still writes to the worktree.
    if (settled.metadata?.lingeringGroup === true && typeof pgid === "number") {
      this.#watchLingeringGroup(settled.jobRef, settled.scopeRef, pgid);
      return;
    }
    this.#notifyJobSettled(settled);
  }

  #watchLingeringGroup(key: string, scopeRef: string, pgid: number): void {
    if (this.#closed || this.#lingeringGroups.has(key)) return;
    this.#lingeringGroups.set(key, { scopeRef, pgid });
    this.#groupWatchers.set(key, setInterval(() => this.#pruneLingeringGroup(key, pgid), 40).unref());
  }

  #pruneLingeringGroup(key: string, pgid: number): void {
    const group = this.#lingeringGroups.get(key);
    if (!group || hasLiveGroupMembers(pgid)) return;
    const latest = this.#ledger.getJob(key);
    let settled: JobRecord | undefined;
    if (latest?.metadata?.foregroundLingering === true) {
      // A foreground shell's hidden guard: nothing is left to guard or deliver once its group is gone.
      this.#ledger.deleteForegroundShell(key);
    } else if (latest) {
      settled = this.#ledger.updateJob(key, {
        metadata: { ...latest.metadata, lingeringGroup: false, unverifiedLiveOrphan: false },
      });
    }
    this.#lingeringGroups.delete(key);
    clearInterval(this.#groupWatchers.get(key));
    this.#groupWatchers.delete(key);
    if (settled) this.#notifyJobSettled(settled);
    else this.#onScopeSettled?.(group.scopeRef);
  }

  #notifyJobSettled(job: JobRecord): void {
    try {
      this.#onJobSettled?.(job);
    } catch (error) {
      warn(`onJobSettled failed for job ${job.jobRef}`, error);
    }
  }

  async cancelJob(jobRef: string, reason = "owner_cancelled"): Promise<JobRecord> {
    const job = this.#ledger.getJob(jobRef);
    if (!job) throw new Error(`Unknown job ${jobRef}`);
    if (job.status !== "running") return this.#redactJob(job);

    const handle = this.#active.get(jobRef);
    if (handle) {
      if (handle.finalizing) {
        // It exited on its own already; its result stands.
        await handle.completionPromise;
        return this.#redactJob(this.#ledger.getJob(jobRef) ?? job);
      }
      handle.cancelled = true;
      handle.cancelReason = reason;
      if (handle.timeoutHandle) clearTimeout(handle.timeoutHandle);
      handle.timeoutHandle = null;
      const pid = job.pid ?? handle.input.pid;
      // Until the result is recorded (which keeps guarding a lingering group), a crash mid-stop leaves a durable mark.
      this.#ledger.updateJob(jobRef, {
        metadata: { ...job.metadata, terminationPending: true, unverifiedLivePid: pid, unverifiedLivePgid: job.pgid ?? pid },
      });
      try {
        await terminateProcessGroup(pid, job.pgid ?? pid, job.procStartTicks, { graceMs: this.#cancelGraceMs });
      } catch (error) {
        warn(`failed to stop job ${jobRef}`, error);
      }
      const settled = await this.#waitForCompletionWithSlack(handle);
      if (!settled) {
        // The pipes stayed open (an escaped descendant holds them): record the result without waiting for `close`.
        await this.#finalize(handle, handle.input.child.exitCode, handle.input.child.signalCode);
      }
      return this.#redactJob(this.#ledger.getJob(jobRef) ?? job);
    }

    if (job.kind !== "shell") throw new Error(`Job ${jobRef} is not a shell job`);

    // Not adopted by this process: an orphan from an earlier host. Only signal it when it is provably the same process.
    const stop = await this.#stopOrphanedProcess(job);
    const output = this.#captureOrphanOutput(job);
    const redactedReason = this.#secretStore.redactText(reason);
    const summary =
      stop.warning !== null ? this.#secretStore.redactText(`cancelled (${stop.warning})`) : "cancelled";
    const updated = this.#ledger.updateJob(jobRef, {
      status: "cancelled",
      durationMs: this.#durationSince(job),
      summary,
      boundedOutput: output.boundedOutput,
      artifactRef: output.artifactRef,
      completedAt: new Date().toISOString(),
      metadata: {
        ...(job.metadata ?? {}),
        reason: redactedReason,
        ...orphanStopMetadata(job, stop),
        ...lingeringGroupMetadata(liveJobGroup(job)),
      },
    });
    this.#removeLog(job.outputPath);
    this.#trackJobSettlement(updated);
    await this.deliverJobUpdateOnce(jobRef);
    await this.#notifyEventsReady();
    return this.#redactJob(this.#ledger.getJob(jobRef) ?? updated);
  }

  async cancelShellJobsForScope(scopeRef: string, reason = "scope_cancelled"): Promise<void> {
    const jobs = this.#ledger.listJobs({ scopeRef, kind: "shell", status: "running" });
    const results = await Promise.allSettled(jobs.map((job) => this.cancelJob(job.jobRef, reason)));
    const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason as unknown] : []));
    if (errors.length > 0) throw new AggregateError(errors, `failed to cancel ${errors.length} shell job(s) in ${scopeRef}`);
  }

  // -- restart ----------------------------------------------------------------------------------------------------

  /**
   * Stop the shell and check processes a previous host left running, before anything relinks or removes the worktrees
   * they write to. Returns the jobs whose process may still be running because it could not be verified or stopped.
   * Shell outcomes are kept for `reconcileShellJobsOnRestart`, which records them.
   */
  async stopOrphanedWritersOnRestart(): Promise<JobRecord[]> {
    const live: JobRecord[] = [];
    // Foreground shells a crashed host left running: stop them like orphaned background jobs; they have no result.
    for (const job of this.#ledger.listJobs({ includeForegroundLingering: true })) {
      if (job.metadata?.foregroundRunning !== true || this.#foreground.has(job.jobRef)) continue;
      const stop = await this.#stopOrphanedProcess(job);
      if (stop.mayBeLive) {
        // Persisted, so the isolation guard keeps counting it until its PID and process group are gone.
        live.push(this.#ledger.updateJob(job.jobRef, {
          metadata: { ...job.metadata, foregroundRunning: false, ...orphanStopMetadata(job, stop) },
        }));
      } else {
        this.#ledger.deleteForegroundShell(job.jobRef);
      }
      this.#onScopeSettled?.(job.scopeRef);
    }
    for (const job of this.#ledger.listJobs({ includeForegroundLingering: true })) {
      if (job.metadata?.lingeringGroup !== true) continue;
      // The group may still contain writers, but the group number alone cannot prove ownership.
      const pgid = liveJobGroup(job);
      if (pgid === null && job.metadata?.foregroundLingering === true) {
        this.#ledger.deleteForegroundShell(job.jobRef);
        this.#onScopeSettled?.(job.scopeRef);
        continue;
      }
      const updated = this.#ledger.updateJob(job.jobRef, {
        metadata: {
          ...job.metadata,
          lingeringGroup: pgid !== null,
          unverifiedLiveOrphan: pgid !== null,
          ...lingeringGroupMetadata(pgid),
        },
      });
      if (pgid !== null) {
        live.push(updated);
        this.#watchLingeringGroup(job.jobRef, job.scopeRef, pgid);
      }
    }
    // A shell or check already recorded as finished (cancelled) whose process a crashed host never confirmed stopped.
    for (const job of [
      ...this.#ledger.listJobs({ kind: "shell" }),
      ...this.#ledger.listJobs({ kind: "check" }),
    ]) {
      if (job.status === "running" || job.metadata?.terminationPending !== true || this.#active.has(job.jobRef)) continue;
      const stop = await this.#stopOrphanedProcess(job);
      const updated = this.#ledger.updateJob(job.jobRef, {
        metadata: {
          ...job.metadata, terminationPending: false, unverifiedLiveOrphan: stop.mayBeLive,
          ...orphanStopMetadata(job, stop),
        },
      });
      if (stop.mayBeLive) live.push(updated);
      this.#onScopeSettled?.(job.scopeRef);
    }
    for (const job of [
      ...this.#ledger.listJobs({ kind: "shell", status: "running" }),
      ...this.#ledger.listJobs({ kind: "check", status: "running" }),
    ]) {
      if (this.#active.has(job.jobRef)) continue;
      const stop = await this.#stopOrphanedProcess(job);
      if (job.kind === "shell") this.#orphanStops.set(job.jobRef, stop);
      const pending = job.metadata?.terminationPending === true ? { terminationPending: false } : null;
      if (!stop.mayBeLive) {
        if (pending) this.#ledger.updateJob(job.jobRef, { metadata: { ...job.metadata, ...pending } });
        continue;
      }
      live.push(job);
      // Persisted, so the isolation guard keeps counting it after this restart, through later retries and restarts.
      this.#ledger.updateJob(job.jobRef, { metadata: { ...job.metadata, ...pending, ...orphanStopMetadata(job, stop) } });
    }
    return live;
  }

  /**
   * Settle shell jobs a previous host left running: never rerun them, stop their process group only when the PID still
   * names the same process, keep what output they captured, and deliver every finished job not yet delivered.
   */
  async reconcileShellJobsOnRestart(): Promise<void> {
    const errors: unknown[] = [];
    for (const job of this.#ledger.listJobs({ kind: "shell", status: "running" })) {
      if (this.#active.has(job.jobRef)) continue;
      try {
        const stop = this.#orphanStops.get(job.jobRef) ?? await this.#stopOrphanedProcess(job);
        this.#orphanStops.delete(job.jobRef);
        const output = this.#captureOrphanOutput(job);
        const summary = stop.pidReused
          ? "Interrupted by host restart (PID reused; external process left untouched)"
          : stop.warning !== null
            ? this.#secretStore.redactText(`Interrupted by host restart (${stop.warning})`)
            : "Interrupted by host restart";
        this.#ledger.updateJob(job.jobRef, {
          status: "interrupted",
          durationMs: this.#durationSince(job),
          summary,
          boundedOutput: output.boundedOutput,
          artifactRef: output.artifactRef,
          completedAt: new Date().toISOString(),
          metadata: {
            ...(job.metadata ?? {}),
            interruptedOnRestart: true,
            ...orphanStopMetadata(job, stop),
          },
        });
        this.#removeLog(job.outputPath);
        await this.deliverJobUpdateOnce(job.jobRef);
      } catch (error) {
        errors.push(error);
      }
    }

    for (const job of this.#ledger.listJobs({ kind: "shell", undeliveredOnly: true })) {
      if (job.status === "running") continue;
      try {
        await this.deliverJobUpdateOnce(job.jobRef);
      } catch (error) {
        errors.push(error);
      }
    }

    await this.#notifyEventsReady();
    if (errors.length > 0) throw new AggregateError(errors, `failed to reconcile ${errors.length} shell job(s)`);
  }

  /**
   * Stop an orphaned process group only when `procStartTicks` is present and `/proc/<pid>/stat` proves the PID and
   * process group still belong to the same process; otherwise leave external processes untouched.
   */
  async #stopOrphanedProcess(job: JobRecord): Promise<OrphanStopOutcome> {
    const stop = await this.#tryStopOrphanedProcess(job);
    const { pid } = job;
    const pgid = job.pgid ?? pid;
    const mayBeLive = (pgid !== null && Number.isInteger(pgid) && pgid > 0 && hasLiveGroupMembers(pgid)) ||
      (!stop.pidReused && stop.skippedReason !== null &&
        (pid === null || !Number.isInteger(pid) || pid <= 0 || isPidPresent(pid)));
    return { ...stop, mayBeLive };
  }

  async #tryStopOrphanedProcess(job: JobRecord): Promise<Omit<OrphanStopOutcome, "mayBeLive">> {
    if (job.pid === null) return { pidReused: false, skippedReason: null, warning: null };
    const pid = job.pid;
    const pgid = job.pgid ?? job.pid;
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(pgid) || pgid <= 0) {
      return {
        pidReused: false,
        skippedReason: "invalid_pid",
        warning: "invalid PID or process group; external process left untouched",
      };
    }
    if (job.procStartTicks === null || job.procStartTicks.trim() === "") {
      return {
        pidReused: false,
        skippedReason: "missing_proc_start_ticks",
        warning: "missing /proc start ticks; external process left untouched",
      };
    }
    const stat = readProcStat(pid);
    if (stat === null) {
      if (isPidPresent(pid)) {
        return {
          pidReused: false,
          skippedReason: "unreadable_proc_stat",
          warning: "unreadable /proc start ticks; external process left untouched",
        };
      }
      if (hasLiveGroupMembers(pgid)) {
        return {
          pidReused: false,
          skippedReason: "live_process_group",
          warning: "orphan process group still has live members; external process left untouched",
        };
      }
      return { pidReused: false, skippedReason: null, warning: null };
    }
    if (stat.startTicks !== job.procStartTicks) {
      return {
        pidReused: true,
        skippedReason: "pid_reused",
        warning: "PID reused; external process left untouched",
      };
    }
    if (stat.pgrp !== pgid) {
      return {
        pidReused: false,
        skippedReason: "pgid_mismatch",
        warning: "process group mismatch; external process left untouched",
      };
    }
    try {
      const term = await terminateProcessGroup(pid, pgid, job.procStartTicks, {
        graceMs: this.#cancelGraceMs,
        strictProcCheck: true,
      });
      if (term.pidReused) {
        return {
          pidReused: true,
          skippedReason: "pid_reused",
          warning: "PID reused; external process left untouched",
        };
      }
      return { pidReused: false, skippedReason: null, warning: null };
    } catch (error) {
      warn(`failed to stop orphaned job ${job.jobRef}`, error);
      const detail = error instanceof Error ? error.message : String(error);
      return {
        pidReused: false,
        skippedReason: "signal_error",
        warning: `failed to stop process: ${detail}`,
      };
    }
  }

  /** Capture whatever an orphaned job logged (an existing empty log still yields an artifact) without unlinking it. */
  #captureOrphanOutput(job: JobRecord): { readonly artifactRef: string | null; readonly boundedOutput: string | null } {
    if (job.outputPath === null) return { artifactRef: null, boundedOutput: null };
    try {
      const raw = readBoundedLog(job.outputPath);
      if (raw === null) return { artifactRef: null, boundedOutput: null };
      const liveJob = this.#ledger.getJob(job.jobRef) ?? job;
      const stored = this.#storeOutput({ ...liveJob, privacyTier: this.#outputPrivacyTier(liveJob) }, raw);
      return { artifactRef: stored.artifactRef, boundedOutput: stored.boundedOutput };
    } catch (error) {
      warn(`failed to capture output of orphaned job ${job.jobRef}`, error);
      return { artifactRef: null, boundedOutput: this.#failedCaptureNotice(error) };
    }
  }

  #durationSince(job: JobRecord): number {
    const fromMetadata = job.metadata?.["startedAtMs"];
    const startedAtMs = typeof fromMetadata === "number" ? fromMetadata : Date.parse(job.startedAt);
    return Number.isFinite(startedAtMs) ? Math.max(0, Date.now() - startedAtMs) : 0;
  }

  // -- shutdown ---------------------------------------------------------------------------------------------------

  /**
   * Let go of every adopted process. Their rows stay `running`, so the next start reconciles them. By default the
   * process groups are stopped; `preserveShellProcesses` leaves them alive (as a crash would).
   */
  async close(options?: { readonly preserveShellProcesses?: boolean }): Promise<void> {
    this.#closed = true;
    for (const watcher of this.#groupWatchers.values()) clearInterval(watcher);
    this.#groupWatchers.clear();
    this.#lingeringGroups.clear();
    const handles = [...this.#active.values()];
    this.#active.clear();
    const stops: Promise<unknown>[] = [];
    for (const handle of handles) {
      const { child } = handle.input;
      if (handle.timeoutHandle) clearTimeout(handle.timeoutHandle);
      handle.timeoutHandle = null;
      handle.detached = true;
      handle.detachListeners();
      if (handle.fd !== null) {
        try {
          fs.closeSync(handle.fd);
        } catch {
          // Already closed.
        }
        handle.fd = null;
      }
      if (options?.preserveShellProcesses) {
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.unref();
      } else {
        stops.push(
          terminateProcessGroup(handle.input.pid, handle.input.pgid, handle.input.procStartTicks, {
            graceMs: Math.min(this.#cancelGraceMs, 300),
          }).catch((error: unknown) => warn(`failed to stop job ${handle.jobRef} on close`, error)),
        );
      }
      handle.resolveCompletion();
    }
    await Promise.all(stops);
  }
}
