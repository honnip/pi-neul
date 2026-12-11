import type { ProviderAvailability, ProviderRateLimits } from "../../kernel/index.ts";

/** Cooldown after a 429 that names no Retry-After. */
export const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 30_000;
/** Upper bound on a cooldown taken from a provider's hint. */
const MAX_COOLDOWN_MS = 10 * 60_000;
const WINDOW_MS = 60_000;

const RATE_LIMIT_PATTERN = /(?<![a-z0-9])429(?![a-z0-9])|too many requests|rate.?limit/i;

/**
 * The cooldown a provider's rate-limit error asks for, or `undefined` when the error is not a rate limit. A
 * `Retry-After` hint is read in seconds (or milliseconds when marked `ms`).
 */
export function parseRateLimitCooldownMs(errorMessage: string): number | undefined {
  if (!RATE_LIMIT_PATTERN.test(errorMessage)) return undefined;
  const hint = /retry.?after\D{0,4}(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|sec|seconds?)?/i.exec(errorMessage);
  if (!hint) return DEFAULT_RATE_LIMIT_COOLDOWN_MS;
  const value = Number(hint[1]);
  const ms = /^m/i.test(hint[2] ?? "") ? value : value * 1000;
  return Math.min(MAX_COOLDOWN_MS, Math.max(0, Math.ceil(ms)));
}

interface ProviderState {
  inFlight: number;
  readonly waiters: (() => void)[];
  cooldownUntilMs: number;
  /** Calls started in the last minute, with their tokens once they finished. */
  window: { atMs: number; tokens: number }[];
}

/**
 * Per-provider limits within this process: a reactive cooldown after a 429, owner-set requests and tokens per minute
 * (a rolling minute), and a cap on calls in flight. Calls wait their turn rather than fail.
 */
export class ProviderRateLimiter {
  readonly #now: () => number;
  readonly #limits: (provider: string) => ProviderRateLimits | undefined;
  readonly #states = new Map<string, ProviderState>();

  constructor(options: { now: () => number; limits: (provider: string) => ProviderRateLimits | undefined }) {
    this.#now = options.now;
    this.#limits = options.limits;
  }

  #state(provider: string): ProviderState {
    let state = this.#states.get(provider);
    if (!state) {
      state = { inFlight: 0, waiters: [], cooldownUntilMs: 0, window: [] };
      this.#states.set(provider, state);
    }
    return state;
  }

  /**
   * How long until the cooldown and per-minute limits let a new call of `incomingTokens` start (0 when it may start
   * now). A call larger than the whole tokens-per-minute limit starts once the minute is otherwise empty.
   */
  #waitMs(provider: string, incomingTokens = 0): { ms: number; reason?: string } {
    const now = this.#now();
    const state = this.#state(provider);
    state.window = state.window.filter((entry) => entry.atMs > now - WINDOW_MS);
    if (state.cooldownUntilMs > now) {
      return { ms: state.cooldownUntilMs - now, reason: "the provider asked to slow down (429)" };
    }
    const limits = this.#limits(provider);
    if (limits?.maxRpm && state.window.length >= limits.maxRpm) {
      return { ms: state.window[0]!.atMs + WINDOW_MS - now, reason: `${limits.maxRpm} requests per minute reached` };
    }
    if (limits?.maxTpm) {
      const incoming = Math.min(Math.max(0, incomingTokens), limits.maxTpm);
      let tokens = state.window.reduce((sum, entry) => sum + entry.tokens, 0);
      if (tokens > 0 && tokens + incoming > limits.maxTpm) {
        // The window frees up as its oldest calls age out.
        for (const entry of state.window) {
          tokens -= entry.tokens;
          if (tokens + incoming <= limits.maxTpm || tokens === 0) {
            return { ms: Math.max(1, entry.atMs + WINDOW_MS - now), reason: `${limits.maxTpm} tokens per minute reached` };
          }
        }
      }
    }
    return { ms: 0 };
  }

  check(provider: string): ProviderAvailability {
    const wait = this.#waitMs(provider);
    if (wait.ms <= 0) return { allowed: true };
    return { allowed: false, code: "rate_limited", retryAfterMs: Math.ceil(wait.ms), ...(wait.reason ? { reason: wait.reason } : {}) };
  }

  recordRateLimit(provider: string, errorMessage: string): number | undefined {
    const cooldownMs = parseRateLimitCooldownMs(errorMessage);
    if (cooldownMs === undefined) return undefined;
    const state = this.#state(provider);
    state.cooldownUntilMs = Math.max(state.cooldownUntilMs, this.#now() + cooldownMs);
    return cooldownMs;
  }

  cooldowns(): { provider: string; untilMs: number }[] {
    const now = this.#now();
    return [...this.#states].filter(([, state]) => state.cooldownUntilMs > now)
      .map(([provider, state]) => ({ provider, untilMs: state.cooldownUntilMs }));
  }

  async acquire(provider: string, estimatedTokens: number, signal?: AbortSignal): Promise<(totalTokens: number | null) => void> {
    const state = this.#state(provider);
    for (;;) {
      signal?.throwIfAborted();
      const wait = this.#waitMs(provider, estimatedTokens);
      if (wait.ms > 0) {
        await sleep(wait.ms, signal);
        continue;
      }
      const maxConcurrent = this.#limits(provider)?.maxConcurrent;
      if (maxConcurrent && state.inFlight >= maxConcurrent) {
        await new Promise<void>((resolve, reject) => {
          const wake = () => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
          };
          const onAbort = () => {
            const index = state.waiters.indexOf(wake);
            if (index >= 0) state.waiters.splice(index, 1);
            reject(signal!.reason);
          };
          state.waiters.push(wake);
          signal?.addEventListener("abort", onAbort, { once: true });
        });
        continue;
      }
      state.inFlight += 1;
      // A running call counts its estimate, so a burst cannot pass the tokens-per-minute limit before any call ends.
      const entry = { atMs: this.#now(), tokens: Math.max(0, Number.isFinite(estimatedTokens) ? estimatedTokens : 0) };
      state.window.push(entry);
      let released = false;
      return (totalTokens: number | null) => {
        if (released) return;
        released = true;
        if (totalTokens === null) {
          // Never sent: it counts against neither per-minute limit.
          const index = state.window.indexOf(entry);
          if (index >= 0) state.window.splice(index, 1);
        } else {
          entry.tokens = Math.max(0, Number.isFinite(totalTokens) ? totalTokens : 0);
        }
        state.inFlight -= 1;
        state.waiters.shift()?.();
      };
    }
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, Math.max(1, ms));
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
