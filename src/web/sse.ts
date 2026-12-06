import { signal } from '@preact/signals';
import type { EventRecord } from './api.ts';

export const sseStatus = signal<'connecting' | 'connected' | 'reconnecting' | 'disconnected'>('disconnected');
export const lastEventSeq = signal<number>(0);

interface ReadyInfo {
  readonly latestSeq: number;
  readonly replayed: number;
}

interface StreamHandlers {
  readonly onEvent: (ev: EventRecord) => void;
  readonly onSnapshotRequired: () => void;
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

let stopActiveStream: (() => void) | undefined;
const retryDelays = [1_000, 2_000, 5_000, 10_000, 30_000] as const;

export function startSseStream(handlers: StreamHandlers): () => void {
  stopActiveStream?.();
  let source: EventSource | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let retryAttempt = 0;
  let connectionCheck: AbortController | undefined;
  let closed = false;

  function closeSource() {
    const stream = source;
    source = undefined;
    stream?.close();
  }

  function cancelConnectionCheck() {
    connectionCheck?.abort();
    connectionCheck = undefined;
  }

  async function checkConnection() {
    if (closed || !handlers.onConnectionIssue || connectionCheck) return;
    const check = new AbortController();
    connectionCheck = check;
    try {
      const shouldRetry = await handlers.onConnectionIssue(check.signal);
      if (!shouldRetry && !check.signal.aborted) stop();
    } catch {
      // The status endpoint can also be unavailable during a connection outage.
    } finally {
      if (connectionCheck === check) connectionCheck = undefined;
    }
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
      retryAttempt = 0;
      cancelConnectionCheck();
      sseStatus.value = 'connected';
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
        sseStatus.value = 'reconnecting';
      }
      handlers.onSnapshotRequired();
      if (futureCursor) connect();
    });
    stream.addEventListener('ready', (event: MessageEvent<string>) => {
      if (!isCurrent()) return;
      const { latestSeq, replayed } = parseEvent(event) ?? {};
      if (typeof latestSeq !== 'number' || typeof replayed !== 'number') return;
      sseStatus.value = 'connected';
      handlers.onReady?.({ latestSeq, replayed });
    });
  }

  function reconnectNow() {
    if (closed) return;
    cancelConnectionCheck();
    sseStatus.value = 'reconnecting';
    connect();
  }

  function reconnectWhenVisible() {
    if (document.visibilityState === 'visible') reconnectNow();
  }

  function stop() {
    if (closed) return;
    closed = true;
    clearTimeout(retryTimer);
    cancelConnectionCheck();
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
