import {
  type BudgetCapKind,
  type BudgetsServiceV1,
  type Ledger,
  type NeulPlugin,
} from "../../kernel/index.ts";
import { nextUtcDayIso, nextUtcMonthIso, utcDayKey, utcMonthKey } from "./periods.ts";
import { ProviderRateLimiter } from "./rate-limit.ts";

export interface BudgetsPluginOptions {
  readonly ledger: Ledger;
  /** Injectable clock for period rollover and cooldowns. */
  readonly now?: () => number;
}

/**
 * Spend caps and provider rate limits. Every model call reserves its upper-bound cost against the daily, monthly and
 * task caps in one transaction (so concurrent workers cannot oversubscribe a cap), then settles to its actual usage or
 * releases the whole reservation. An unpriced call is recorded with an unknown cost and never counts against a cap.
 */
export function createBudgetsPlugin(options: BudgetsPluginOptions): NeulPlugin {
  const { ledger } = options;
  const now = options.now ?? (() => Date.now());
  const limiter = new ProviderRateLimiter({
    now,
    limits: (provider) => ledger.getBudgetSettings().providerLimits[provider],
  });
  const resetAt = (capKind: BudgetCapKind): string | null =>
    capKind === "daily" ? nextUtcDayIso(now()) : capKind === "monthly" ? nextUtcMonthIso(now()) : null;

  const service: BudgetsServiceV1 = {
    getStatus() {
      const nowMs = now();
      const dayKey = utcDayKey(nowMs);
      const monthKey = utcMonthKey(nowMs);
      return {
        settings: ledger.getBudgetSettings(),
        daily: {
          periodKey: dayKey,
          capUsd: ledger.effectiveBudgetCap("daily", dayKey),
          resetAt: nextUtcDayIso(nowMs),
          spend: ledger.summarizeBudgetSpend({ dayKey }),
        },
        monthly: {
          periodKey: monthKey,
          capUsd: ledger.effectiveBudgetCap("monthly", monthKey),
          resetAt: nextUtcMonthIso(nowMs),
          spend: ledger.summarizeBudgetSpend({ monthKey }),
        },
        cooldowns: limiter.cooldowns().map(({ provider, untilMs }) => ({ provider, until: new Date(untilMs).toISOString() })),
        pausedScopes: ledger.listBudgetPausedScopes(),
      };
    },
    updateSettings: (patch) => ledger.updateBudgetSettings(patch),
    getSpend: (filter) => ledger.summarizeBudgetSpend(filter),
    periodKeys: () => ({ dayKey: utcDayKey(now()), monthKey: utcMonthKey(now()) }),
    resetAt,

    checkProvider: (provider) => limiter.check(provider),
    acquireProvider: (provider, estimatedTokens, signal) => limiter.acquire(provider, estimatedTokens, signal),
    recordRateLimit: (provider, errorMessage) => limiter.recordRateLimit(provider, errorMessage),

    reserveCall(input) {
      const { callKey, provider, modelId, reservedUsd, ...context } = input;
      const result = ledger.reserveBudgetUsage({
        ...context, callKey, provider, modelId, reservedUsd, ...service.periodKeys(),
      });
      if (result.ok) return { ok: true };
      return { ok: false, trigger: { ...result.hit, ...context, provider, modelId, resetAt: resetAt(result.hit.capKind) } };
    },
    settleCall: (callKey, usage) => void ledger.settleBudgetUsage(callKey, usage),
    releaseCall: (callKey) => ledger.releaseBudgetUsage(callKey),
    releaseOrphanedReservations: () => ledger.releaseOrphanedBudgetReservations(),
  };

  return {
    manifest: {
      name: "neul-budgets",
      contractVersion: 1,
      privacyTier: "private",
      capabilities: [],
      provides: ["budgets@1"],
    },
    register(ctx) {
      ctx.provideService<BudgetsServiceV1>("budgets@1", service);
    },
  };
}
