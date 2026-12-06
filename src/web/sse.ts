import { signal } from '@preact/signals';
import type { EventRecord } from './api.ts';

export const sseStatus = signal<'connecting' | 'connected' | 'reconnecting' | 'disconnected'>('disconnected');
export const lastEventSeq = signal<number>(0);

export type SnapshotReloadOutcome = 'ok' | 'retryable_error' | 'auth_error';

interface ReadyInfo {
  readonly latestSeq: number;
  readonly replayed: number;
}

interface StreamHandlers {
  readonly onEvent: (ev: EventRecord) => void;
  readonly onSnapshotRequired: (
    signal: AbortSignal,
  ) => Promise<SnapshotReloadOutcome | boolean | void> | SnapshotReloadOutcome | boolean | void;
  readonly onSnapshotFailed?: (attempts: number, exhausted: boolean) => void;
  readonly onSnapshotRecovered?: () => void;
  readonly maxSnapshotRetries?: number;
  readonly onReady?: (info: ReadyInfo) => void;
  readonly onConnectionIssue?: (signal: AbortSignal) => Promise<boolean>;
}

function parseEvent(event: MessageEvent<string>): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(event.data);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Ignore malformed messages and continue receiving events.
  }
}

function isAuthStatusError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const status = (error as { status?: unknown }).status;
  return status === 401 || status === 403;
}

function normalizeSnapshotOutcome(value: SnapshotReloadOutcome | boolean | void): SnapshotReloadOutcome {
  if (value === 'auth_error') return 'auth_error';
  if (value === false || value === 'retryable_error') return 'retryable_error';
  return 'ok';
}

let stopActiveStream: (() => void) | undefined;
const retryDelays = [1_000, 2_000, 5_000, 10_000, 30_000] as const;

export function startSseStream(handlers: StreamHandlers): () => void {
  stopActiveStream?.();
  let source: EventSource | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let retryAttempt = 0;
  let connectionCheck: AbortController | undefined;
  let snapshotCheck: AbortController | undefined;
  let snapshotRetryTimer: ReturnType<typeof setTimeout> | undefined;
  let snapshotHydrating = false;
  let snapshotFailed = false;
  let snapshotRetryAttempt = 0;
  let pendingReconnectAfterSnapshot = false;
  let streamOpen = false;
  let streamReady = false;
  let closed = false;
  const maxSnapshotRetries = Math.max(1, handlers.maxSnapshotRetries ?? 3);

  function closeSource() {
    streamOpen = false;
    streamReady = false;
    const stream = source;
    source = undefined;
    stream?.close();
  }

  function cancelConnectionCheck() {
    connectionCheck?.abort();
    connectionCheck = undefined;
  }

  function cancelSnapshotHydration() {
    clearTimeout(snapshotRetryTimer);
    snapshotRetryTimer = undefined;
    snapshotCheck?.abort();
    snapshotCheck = undefined;
    snapshotHydrating = false;
  }

  async function checkConnection() {
    if (closed || !handlers.onConnectionIssue || connectionCheck) return;
    const check = new AbortController();
    connectionCheck = check;
    try {
      const shouldRetry = await handlers.onConnectionIssue(check.signal);
      if (!shouldRetry && !check.signal.aborted) stop();
    } catch (error) {
      if (!check.signal.aborted && isAuthStatusError(error)) stop();
      // Other status errors can occur during a connection outage; keep retrying.
    } finally {
      if (connectionCheck === check) connectionCheck = undefined;
    }
  }

  async function runSnapshotHydration() {
    if (closed) return;
    clearTimeout(snapshotRetryTimer);
    snapshotRetryTimer = undefined;
    snapshotCheck?.abort();
    const controller = new AbortController();
    snapshotCheck = controller;
    snapshotHydrating = true;
    sseStatus.value = 'reconnecting';

    let outcome: SnapshotReloadOutcome;
    try {
      const result = await handlers.onSnapshotRequired(controller.signal);
      outcome = normalizeSnapshotOutcome(result);
    } catch (error) {
      outcome = isAuthStatusError(error) ? 'auth_error' : 'retryable_error';
    }

    if (closed || snapshotCheck !== controller || controller.signal.aborted) return;
    snapshotCheck = undefined;
    snapshotHydrating = false;

    if (outcome === 'auth_error') {
      stop();
      return;
    }

    if (outcome === 'ok') {
      snapshotFailed = false;
      snapshotRetryAttempt = 0;
      handlers.onSnapshotRecovered?.();
      if (pendingReconnectAfterSnapshot) {
        pendingReconnectAfterSnapshot = false;
        connect();
      } else if (source && (streamReady || streamOpen)) {
        sseStatus.value = 'connected';
      }
      return;
    }

    snapshotFailed = true;
    snapshotRetryAttempt += 1;
    const exhausted = snapshotRetryAttempt >= maxSnapshotRetries;
    handlers.onSnapshotFailed?.(snapshotRetryAttempt, exhausted);
    if (exhausted) {
      stop();
      return;
    }
    sseStatus.value = 'reconnecting';
    const delay = retryDelays[Math.min(snapshotRetryAttempt - 1, retryDelays.length - 1)];
    snapshotRetryTimer = setTimeout(() => {
      void runSnapshotHydration();
    }, delay);
  }

  function connect() {
    if (closed) return;
    clearTimeout(retryTimer);
    retryTimer = undefined;
    closeSource();
    const stream = new EventSource('/events/stream?afterSeq=' + lastEventSeq.value);
    source = stream;
    const isCurrent = () => !closed && source === stream;

    stream.onopen = () => {
      if (!isCurrent()) return;
      streamOpen = true;
      retryAttempt = 0;
      cancelConnectionCheck();
      if (!snapshotHydrating && !snapshotFailed) {
        sseStatus.value = 'connected';
      }
    };
    stream.onerror = () => {
      if (!isCurrent()) return;
      closeSource();
      const delay = retryDelays[retryAttempt];
      retryAttempt = Math.min(retryAttempt + 1, retryDelays.length - 1);
      retryTimer = setTimeout(connect, delay);
      sseStatus.value = 'reconnecting';
      void checkConnection();
    };
    stream.onmessage = (event: MessageEvent<string>) => {
      if (!isCurrent()) return;
      const parsed = parseEvent(event);
      if (!parsed) return;
      const seq = Number(event.lastEventId || parsed.seq);
      if (!Number.isSafeInteger(seq) || seq <= lastEventSeq.value) return;
      const { ts, type, ref, commandId, data } = parsed;
      if (typeof ts !== 'string' || typeof type !== 'string' || typeof ref !== 'string') return;
      if (commandId !== null && typeof commandId !== 'string') return;
      lastEventSeq.value = seq;
      handlers.onEvent({ seq, ts, type, ref, commandId, data });
    };
    stream.addEventListener('snapshot_required', (event: MessageEvent<string>) => {
      if (!isCurrent()) return;
      const latestSeq = parseEvent(event)?.latestSeq;
      const futureCursor = typeof latestSeq === 'number' && Number.isSafeInteger(latestSeq) &&
        latestSeq >= 0 && latestSeq < lastEventSeq.value;
      if (futureCursor) {
        closeSource();
        lastEventSeq.value = latestSeq;
        pendingReconnectAfterSnapshot = true;
      }
      snapshotRetryAttempt = 0;
      void runSnapshotHydration();
    });
    stream.addEventListener('ready', (event: MessageEvent<string>) => {
      if (!isCurrent()) return;
      const { latestSeq, replayed } = parseEvent(event) ?? {};
      if (typeof latestSeq !== 'number' || typeof replayed !== 'number') return;
      streamReady = true;
      if (!snapshotHydrating && !snapshotFailed) {
        sseStatus.value = 'connected';
      }
      handlers.onReady?.({ latestSeq, replayed });
    });
  }

  function reconnectNow() {
    if (closed) return;
    cancelConnectionCheck();
    sseStatus.value = 'reconnecting';
    if (snapshotFailed && !snapshotHydrating) {
      snapshotRetryAttempt = 0;
      void runSnapshotHydration();
      return;
    }
    connect();
  }

  function reconnectWhenVisible() {
    if (document.visibilityState === 'visible') reconnectNow();
  }

  function stop() {
    if (closed) return;
    closed = true;
    clearTimeout(retryTimer);
    retryTimer = undefined;
    cancelConnectionCheck();
    cancelSnapshotHydration();
    closeSource();
    if (typeof window !== 'undefined') window.removeEventListener('online', reconnectNow);
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', reconnectWhenVisible);
    if (stopActiveStream === stop) {
      stopActiveStream = undefined;
      sseStatus.value = 'disconnected';
    }
  }

  stopActiveStream = stop;
  if (typeof window !== 'undefined') window.addEventListener('online', reconnectNow);
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', reconnectWhenVisible);
  sseStatus.value = 'connecting';
  connect();
  return stop;
}
