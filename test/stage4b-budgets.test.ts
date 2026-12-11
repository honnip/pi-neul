import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { NeulHost, type NeulHostOptions } from "../src/host/runtime.ts";
import type { ScriptedModelHandler, ScriptedProviderSpec } from "../src/host/scripted-model.ts";
import { startHostServer } from "../src/host/server.ts";
import { BUDGET_CAP_DECISION, Ledger, type BudgetPausedScopeRecord, type ReserveBudgetUsageInput } from "../src/kernel/index.ts";
import { nextUtcDayIso, utcDayKey, utcMonthKey } from "../src/plugins/budgets/periods.ts";
import { DEFAULT_RATE_LIMIT_COOLDOWN_MS, ProviderRateLimiter, parseRateLimitCooldownMs } from "../src/plugins/budgets/rate-limit.ts";
import { createVirtualAuthenticator, enrollViaHttp } from "./helpers/webauthn-sim.ts";

const TIMEOUT = { timeout: 60_000 };
const pricedModel = { provider: "fx-priced", modelId: "priced-1" };
const PRICED_PROVIDER: ScriptedProviderSpec = {
  providerId: "fx-priced",
  privacyTier: "private",
  models: [{ id: "priced-1", cost: { input: 3, output: 15 } }],
};
const OTHER_PROVIDER: ScriptedProviderSpec = {
  providerId: "fx-other",
  privacyTier: "private",
  models: [{ id: "other-1", cost: { input: 1, output: 5 } }],
};

async function fixture(t: TestContext, handler: ScriptedModelHandler, options: Partial<NeulHostOptions> = {}, http = false) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "neul-stage4b-")));
  const cwd = path.join(root, "home");
  fs.mkdirSync(cwd);
  const hostOptions: NeulHostOptions = {
    cwd,
    stateDir: path.join(root, "state"),
    autoClassifyFaux: false,
    extraProviders: [PRICED_PROVIDER, OTHER_PROVIDER],
    ...options,
    scriptedHandler: handler,
  };
  let host: NeulHost | undefined;
  let server: Awaited<ReturnType<typeof startHostServer>> | undefined;
  let cookie: string | undefined;
  t.after(async () => {
    try {
      await server?.close();
    } finally {
      try {
        await host?.close();
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    }
  });
  host = await NeulHost.open(hostOptions);
  if (http) {
    server = await startHostServer(host);
    assert.ok(server.enrollmentUrl);
    ({ cookie } = await enrollViaHttp(server.url, server.enrollmentUrl, createVirtualAuthenticator("Stage 4B owner")));
  }
  async function request<T = Record<string, unknown>>(
    method: string, route: string, body?: unknown, expectedStatus = 200, authenticated = true,
  ) {
    assert.ok(server);
    const response = await fetch(server.url + route, {
      method,
      headers: {
        origin: server.publicOrigin,
        ...(authenticated && cookie ? { cookie } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(20_000),
    });
    const raw = await response.text();
    assert.equal(response.status, expectedStatus, `${method} ${route}: ${raw}`);
    return JSON.parse(raw) as T;
  }
  return {
    root,
    get host() {
      assert.ok(host);
      return host;
    },
    request,
    async restart() {
      await server?.close();
      await host?.close();
      host = await NeulHost.open(hostOptions);
      if (http) server = await startHostServer(host);
    },
  };
}

async function until<T>(check: () => T | undefined | false | Promise<T | undefined | false>, label: string, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${label}`);
    await delay(20);
  }
}

const budgetDecisions = (host: NeulHost) => host.ledger.listDecisions({}).filter((d) => d.kind === BUDGET_CAP_DECISION);

/** The upper-bound estimate one chat turn reserves on the priced model, measured with no cap set. */
async function measureReserve(host: NeulHost): Promise<number> {
  const probe = await host.createChat({ title: "Probe", privacyTier: "private", model: pricedModel });
  const turn = await host.sendChatMessage(probe.chatRef, { content: "probe", wait: true });
  assert.equal(turn.ok, true, turn.error);
  const [row] = host.ledger.listBudgetUsage({ chatRef: probe.chatRef });
  assert.ok(row?.reservedUsd && row.reservedUsd > 0);
  return row.reservedUsd;
}

// -- units ----------------------------------------------------------------------------------------------------------

test("rate-limit errors set a cooldown from Retry-After, with a bounded default", () => {
  assert.equal(parseRateLimitCooldownMs("429 Too Many Requests (Retry-After: 2)"), 2000);
  assert.equal(parseRateLimitCooldownMs("rate limit exceeded, retry after 1500ms"), 1500);
  assert.equal(parseRateLimitCooldownMs("Too many requests"), DEFAULT_RATE_LIMIT_COOLDOWN_MS);
  assert.equal(parseRateLimitCooldownMs("Request id 4291 failed: invalid key"), undefined);
  assert.equal(parseRateLimitCooldownMs("[budget_cap_reached] Out of budget"), undefined);
});

test("per-minute limits count a running call's estimate, and a call never sent counts against neither", async () => {
  const limits = { maxConcurrent: null, maxRpm: 1, maxTpm: 1000 };
  const limiter = new ProviderRateLimiter({ now: () => Date.now(), limits: () => limits });
  // Refused before sending (e.g. over a spend cap): the request and its tokens are not counted.
  (await limiter.acquire("p", 5000))(null);
  assert.equal(limiter.check("p").allowed, true);

  // A running call already counts its estimated tokens against the tokens-per-minute limit.
  limits.maxRpm = 10;
  const release = await limiter.acquire("p", 1200);
  assert.partialDeepStrictEqual(limiter.check("p"), { allowed: false, code: "rate_limited" });
  release(200);
  assert.equal(limiter.check("p").allowed, true, "the actual usage replaces the estimate");
});

test("a call waits when its own estimate would push the minute over the token limit", async () => {
  const limiter = new ProviderRateLimiter({ now: () => Date.now(), limits: () => ({ maxConcurrent: null, maxRpm: null, maxTpm: 1000 }) });
  (await limiter.acquire("p", 800))(800);
  // 800 + 500 > 1000: it waits for the minute to free up rather than starting now.
  await assert.rejects(limiter.acquire("p", 500, AbortSignal.timeout(100)));
  // 800 + 150 fits.
  (await limiter.acquire("p", 150, AbortSignal.timeout(100)))(150);
  // A call larger than the whole limit is not stuck forever: it starts alone in an empty minute.
  const fresh = new ProviderRateLimiter({ now: () => Date.now(), limits: () => ({ maxConcurrent: null, maxRpm: null, maxTpm: 1000 }) });
  (await fresh.acquire("p", 5000, AbortSignal.timeout(100)))(5000);
});

test("periods follow UTC days and months", () => {
  const late = Date.parse("2026-12-31T23:59:30Z");
  assert.equal(utcDayKey(late), "2026-12-31");
  assert.equal(utcMonthKey(late), "2026-12");
  assert.equal(nextUtcDayIso(late), "2027-01-01T00:00:00.000Z");
});

test("ledger: reservations are atomic against every cap, settle to actual cost once, and unpriced calls are never capped", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "neul-budget-ledger-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ledger = Ledger.open(path.join(dir, "neul.db"));
  t.after(() => ledger.close());
  ledger.updateBudgetSettings({ dailyCapUsd: 1, monthlyCapUsd: 10 });
  let n = 0;
  const call = (overrides: Partial<ReserveBudgetUsageInput> = {}): ReserveBudgetUsageInput => ({
    callKey: `call:${++n}`, scopeRef: "task:t1", taskRef: "task:t1", chatRef: null, workerRef: `worker:${n % 2}`,
    role: "impl", provider: "p", modelId: "m", dayKey: "2026-12-11", monthKey: "2026-12", reservedUsd: 0.4, ...overrides,
  });

  // Concurrent workers: two 0.4 reservations fit a $1 daily cap, a third does not.
  const first = call();
  const second = call();
  assert.equal(ledger.reserveBudgetUsage(first).ok, true);
  assert.equal(ledger.reserveBudgetUsage(second).ok, true);
  const denied = ledger.reserveBudgetUsage(call());
  assert.equal(denied.ok, false);
  assert.ok(!denied.ok);
  assert.deepEqual(denied.hit, { capKind: "daily", periodKey: "2026-12-11", capUsd: 1, spentUsd: 0.8, reserveUsd: 0.4 });

  // Settling to the actual (much smaller) cost frees the headroom; settling again charges nothing more.
  const usage = { actualCostUsd: 0.01, inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0 };
  ledger.settleBudgetUsage(first.callKey, usage);
  ledger.settleBudgetUsage(first.callKey, { ...usage, actualCostUsd: 0.5 });
  ledger.releaseBudgetUsage(second.callKey);
  ledger.releaseBudgetUsage(first.callKey);
  assert.equal(ledger.reserveBudgetUsage(call()).ok, true);
  // A one-time raise lifts this day only.
  ledger.addBudgetOverride("daily", "2026-12-11", 5, null);
  assert.equal(ledger.effectiveBudgetCap("daily", "2026-12-11"), 6);
  assert.equal(ledger.effectiveBudgetCap("daily", "2026-12-12"), 1);

  // An unpriced call is recorded with an unknown cost and is never blocked, even by a zero cap.
  ledger.updateBudgetSettings({ dailyCapUsd: 0 });
  const unpriced = call({ reservedUsd: null, taskRef: null, scopeRef: "chat:c1", chatRef: "chat:c1" });
  assert.equal(ledger.reserveBudgetUsage(unpriced).ok, true);
  ledger.settleBudgetUsage(unpriced.callKey, { ...usage, actualCostUsd: null });
  const chatSpend = ledger.summarizeBudgetSpend({ chatRef: "chat:c1" });
  assert.equal(chatSpend.costUsd, null);
  assert.equal(chatSpend.hasUnpriced, true);
  assert.equal(chatSpend.unpricedTokens, 150);

  // Each call counts once: per task, per day and per worker.
  const taskSpend = ledger.summarizeBudgetSpend({ taskRef: "task:t1" });
  assert.equal(taskSpend.costUsd, 0.01);
  assert.equal(taskSpend.calls, 1);
  assert.equal(taskSpend.reservedUsd, 0.4);
  assert.equal(ledger.summarizeBudgetSpend({ dayKey: "2026-12-11" }).calls, 2);

  // A restart releases reservations whose calls can no longer settle; settled charges stay.
  assert.equal(ledger.releaseOrphanedBudgetReservations(), 1);
  assert.equal(ledger.summarizeBudgetSpend({ taskRef: "task:t1" }).reservedUsd, 0);
  assert.equal(ledger.summarizeBudgetSpend({ taskRef: "task:t1" }).costUsd, 0.01);
});

// -- host ----------------------------------------------------------------------------------------------------------

test("concurrent chats share one cap: an oversubscribing call is refused, one decision lists both chats, and Raise cap resumes", TIMEOUT, async (t) => {
  const gate = Promise.withResolvers<void>();
  // Registered before the fixture's cleanup, so a failed assertion never leaves a turn waiting on the gate.
  t.after(() => gate.resolve());
  let holdFirst = false;
  const fx = await fixture(t, async (ctx) => {
    if (holdFirst && ctx.provider === pricedModel.provider) {
      holdFirst = false;
      await gate.promise;
    }
    return { text: "Answer" };
  });
  const reserve = await measureReserve(fx.host);
  // Room for one call in flight, not two.
  await fx.host.updateBudgetSettings({ dailyCapUsd: reserve * 1.5 + fx.host.getBudgetStatus().daily.spend.costUsd! });
  const chatA = await fx.host.createChat({ title: "A", privacyTier: "private", model: pricedModel });
  const chatB = await fx.host.createChat({ title: "B", privacyTier: "private", model: pricedModel });

  holdFirst = true;
  const turnA = fx.host.sendChatMessage(chatA.chatRef, { content: "first", wait: true });
  await until(() => fx.host.ledger.listBudgetUsage({ chatRef: chatA.chatRef }).some((row) => row.status === "reserved"), "A's reservation");
  const turnB = await fx.host.sendChatMessage(chatB.chatRef, { content: "second", wait: true });
  assert.equal(turnB.ok, false);
  assert.match(turnB.error ?? "", /Out of budget/);
  gate.resolve();
  assert.equal((await turnA).ok, true, "the call holding the reservation completes");

  // One decision for the cap; B is held, and its next message waits instead of failing.
  const [decision] = budgetDecisions(fx.host);
  assert.ok(decision);
  assert.equal(budgetDecisions(fx.host).length, 1);
  assert.deepEqual((decision.details as { scopes: string[] }).scopes, [chatB.chatRef]);
  assert.ok(fx.host.ledger.getBudgetPausedScope(chatB.chatRef));
  const held = await fx.host.sendChatMessage(chatB.chatRef, { content: "held", wait: false });
  await delay(100);
  assert.equal(fx.host.ledger.getInstruction(held.instruction!.instructionRef)?.status, "queued");

  // A second chat over the cap joins the same decision rather than opening another.
  const chatC = await fx.host.createChat({ title: "C", privacyTier: "private", model: pricedModel });
  await fx.host.updateBudgetSettings({ dailyCapUsd: fx.host.getBudgetStatus().daily.spend.costUsd! });
  assert.equal((await fx.host.sendChatMessage(chatC.chatRef, { content: "third", wait: true })).ok, false);
  assert.equal(budgetDecisions(fx.host).length, 1);
  assert.deepEqual((budgetDecisions(fx.host)[0]!.details as { scopes: string[] }).scopes, [chatB.chatRef, chatC.chatRef]);

  // Raise cap: a one-time raise for today; the held message runs and the recurring cap is unchanged.
  const recurring = fx.host.getBudgetStatus().settings.dailyCapUsd;
  await fx.host.resolveDecision(decision.ref, { action: "raise_cap", raiseUsd: 5 });
  await until(() => fx.host.ledger.getInstruction(held.instruction!.instructionRef)?.status === "completed", "the held message");
  assert.equal(fx.host.getBudgetStatus().settings.dailyCapUsd, recurring);
  assert.equal(fx.host.getBudgetStatus().daily.capUsd, recurring! + 5);
  assert.deepEqual(fx.host.ledger.listBudgetPausedScopes(), []);
  await assert.rejects(fx.host.resolveDecision(decision.ref, { action: "stop" }));
});

test("a task over its cap pauses instead of failing, and Wait resumes it when the day resets", TIMEOUT, async (t) => {
  let clock = Date.parse("2026-12-11T23:00:00Z");
  let leadCalls = 0;
  const fx = await fixture(t, () => {
    leadCalls += 1;
    return { text: "Done" };
  }, { now: () => clock });
  fx.host.models.updateDefaults({ defaultModel: pricedModel });
  await fx.host.updateBudgetSettings({ dailyCapUsd: 0.000001 });
  const project = await fx.host.registerProject({ name: "Budget project", sourceType: "empty", privacyTier: "private" });
  const created = await fx.host.createTask({ projectRef: project.projectRef, title: "Capped", prompt: "Work", autoStart: false });
  assert.equal(created.kind, "created");
  const { taskRef } = created.task;
  await fx.host.startTask(taskRef);
  await until(() => fx.host.getTask(taskRef)?.status === "paused", "the task to pause at its cap");
  await fx.host.waitForTaskIdle(taskRef);
  assert.equal(fx.host.getTask(taskRef)?.status, "paused", "paused, not failed");
  assert.equal(leadCalls, 0, "no request was sent over the cap");
  const [decision] = budgetDecisions(fx.host);
  assert.ok(decision);
  assert.partialDeepStrictEqual(decision.details, { capKind: "daily", periodKey: "2026-12-11", scopes: [taskRef] });

  // A task cap does not reset; the daily cap does.
  await fx.host.resolveDecision(decision.ref, { action: "wait" });
  assert.partialDeepStrictEqual(fx.host.ledger.getBudgetPausedScope(taskRef), { waitUntil: "2026-12-12T00:00:00.000Z" });
  await fx.host.checkBudgetResets();
  assert.equal(fx.host.getTask(taskRef)?.status, "paused", "nothing resumes before the reset");

  // The day turns over with room to spare: the task resumes on its own.
  clock = Date.parse("2026-12-12T00:00:05Z");
  await fx.host.updateBudgetSettings({ dailyCapUsd: 50 });
  await fx.host.checkBudgetResets();
  await until(() => fx.host.getTask(taskRef)?.status === "completed", "the resumed task to finish");
  assert.ok(leadCalls > 0);
  assert.equal(fx.host.ledger.getBudgetPausedScope(taskRef), undefined);
  const spend = fx.host.getTaskSpend(taskRef);
  assert.ok(spend.costUsd !== null && spend.costUsd > 0);
  assert.equal(spend.workers.length, 1);
  assert.equal(spend.workers[0]!.role, "lead");
});

test("Stop keeps a capped task paused and cancels a held chat message, even after the period resets", TIMEOUT, async (t) => {
  let clock = Date.parse("2026-12-11T12:00:00Z");
  const fx = await fixture(t, () => ({ text: "Done" }), { now: () => clock });
  fx.host.models.updateDefaults({ defaultModel: pricedModel });
  await fx.host.updateBudgetSettings({ dailyCapUsd: 0.000001 });
  const chat = await fx.host.createChat({ title: "Held", privacyTier: "private", model: pricedModel });
  assert.equal((await fx.host.sendChatMessage(chat.chatRef, { content: "over", wait: true })).ok, false);
  const held = await fx.host.sendChatMessage(chat.chatRef, { content: "waiting", wait: false });
  const project = await fx.host.registerProject({ name: "Stop project", sourceType: "empty", privacyTier: "private" });
  const created = await fx.host.createTask({ projectRef: project.projectRef, title: "Stopped", prompt: "Work", autoStart: false });
  assert.equal(created.kind, "created");
  await fx.host.startTask(created.task.taskRef);
  await until(() => fx.host.getTask(created.task.taskRef)?.status === "paused", "the task to pause");
  const [decision] = budgetDecisions(fx.host);
  assert.ok(decision);
  assert.deepEqual((decision.details as { scopes: string[] }).scopes, [chat.chatRef, created.task.taskRef]);

  await fx.host.resolveDecision(decision.ref, { action: "stop" });
  assert.equal(fx.host.ledger.getInstruction(held.instruction!.instructionRef)?.status, "cancelled");
  clock = Date.parse("2026-12-12T00:00:05Z");
  await fx.host.checkBudgetResets();
  await delay(100);
  assert.equal(fx.host.getTask(created.task.taskRef)?.status, "paused");
  assert.deepEqual(fx.host.ledger.listBudgetPausedScopes(), [] as BudgetPausedScopeRecord[]);
});

test("a task's own cap applies alongside the global caps, and cannot Wait", TIMEOUT, async (t) => {
  const fx = await fixture(t, () => ({ text: "Done" }));
  fx.host.models.updateDefaults({ defaultModel: pricedModel });
  const project = await fx.host.registerProject({ name: "Task cap", sourceType: "empty", privacyTier: "private" });
  const created = await fx.host.createTask({ projectRef: project.projectRef, title: "Own cap", prompt: "Work", autoStart: false });
  assert.equal(created.kind, "created");
  const { taskRef } = created.task;
  await fx.host.setTaskBudgetCap(taskRef, 0.000001);
  await fx.host.startTask(taskRef);
  await until(() => fx.host.getTask(taskRef)?.status === "paused", "the task to pause");
  const [decision] = budgetDecisions(fx.host);
  assert.ok(decision);
  assert.partialDeepStrictEqual(decision.details, { capKind: "task", periodKey: taskRef });
  await assert.rejects(fx.host.resolveDecision(decision.ref, { action: "wait" }), /does not reset/);
  await fx.host.resolveDecision(decision.ref, { action: "raise_cap", raiseUsd: 10 });
  await until(() => fx.host.getTask(taskRef)?.status === "completed", "the task to finish after the raise");
  assert.equal(fx.host.getTaskSpend(taskRef).capUsd, 10.000001);
});

test("unpriced models are recorded with an unknown cost and never blocked by a cap", TIMEOUT, async (t) => {
  const fx = await fixture(t, () => ({ text: "Free" }), { autoClassifyFaux: true });
  await fx.host.updateBudgetSettings({ dailyCapUsd: 0 });
  const chat = await fx.host.createChat({ title: "Unpriced", privacyTier: "private", model: { provider: "faux", modelId: "scripted" } });
  const turn = await fx.host.sendChatMessage(chat.chatRef, { content: "hello", wait: true });
  assert.equal(turn.ok, true, turn.error);
  const spend = fx.host.getChatSpend(chat.chatRef);
  assert.equal(spend.costUsd, null);
  assert.equal(spend.hasUnpriced, true);
  assert.ok(spend.unpricedTokens > 0);
  assert.equal(budgetDecisions(fx.host).length, 0);
});

test("a 429 cools the provider down: the retried call waits out Retry-After and only the answered call is charged", TIMEOUT, async (t) => {
  const calls: { provider: string; at: number }[] = [];
  let throttle = true;
  const fx = await fixture(t, (ctx) => {
    calls.push({ provider: ctx.provider!, at: Date.now() });
    if (throttle && ctx.provider === pricedModel.provider) {
      throttle = false;
      return { error: "429 Too Many Requests (retry-after 400ms)" };
    }
    return { text: "OK" };
  });
  const chat = await fx.host.createChat({ title: "Throttled", privacyTier: "private", model: pricedModel });
  const turn = await fx.host.sendChatMessage(chat.chatRef, { content: "go", wait: true });
  assert.equal(turn.ok, true, turn.error);
  const priced = calls.filter((call) => call.provider === pricedModel.provider);
  assert.ok(priced.length >= 2);
  assert.ok(priced[1]!.at - priced[0]!.at >= 350, "the retry waited for the cooldown");
  // The failed attempt released its reservation; only the answered call is charged.
  assert.deepEqual(fx.host.ledger.listBudgetUsage({ chatRef: chat.chatRef }).map((row) => row.status).sort(), ["released", "settled"]);

  assert.deepEqual(fx.host.getBudgetStatus().cooldowns, [], "the cooldown is over");
});

test("a provider at its per-minute limit is skipped by Automatic routing and refused when chosen explicitly", TIMEOUT, async (t) => {
  const fx = await fixture(t, () => ({ text: "OK" }));
  await fx.host.updateBudgetSettings({ providerLimits: { [pricedModel.provider]: { maxConcurrent: null, maxRpm: 1, maxTpm: null } } });
  const chat = await fx.host.createChat({ title: "One call", privacyTier: "private", model: pricedModel });
  assert.equal((await fx.host.sendChatMessage(chat.chatRef, { content: "go", wait: true })).ok, true);

  const automatic = await fx.host.models.resolveModelForRole("principal", "private", { model: null, mode: "automatic", source: "test" });
  assert.ok(automatic.ok);
  assert.notEqual(automatic.modelRef.provider, pricedModel.provider);
  const explicit = await fx.host.models.resolveModelForRole("principal", "private", { model: pricedModel, source: "test" });
  assert.ok(!explicit.ok);
  assert.equal(explicit.code, "rate_limited");
});

test("a provider's concurrency limit keeps calls from overlapping", TIMEOUT, async (t) => {
  let inFlight = 0;
  let peak = 0;
  const fx = await fixture(t, async (ctx) => {
    if (ctx.provider === pricedModel.provider) {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await delay(150);
      inFlight -= 1;
    }
    return { text: "OK" };
  });
  await fx.host.updateBudgetSettings({ providerLimits: { [pricedModel.provider]: { maxConcurrent: 1, maxRpm: null, maxTpm: null } } });
  const chats = await Promise.all([1, 2, 3].map((i) =>
    fx.host.createChat({ title: `Chat ${i}`, privacyTier: "private", model: pricedModel })));
  const turns = await Promise.all(chats.map((chat) => fx.host.sendChatMessage(chat.chatRef, { content: "go", wait: true })));
  assert.ok(turns.every((turn) => turn.ok));
  assert.equal(peak, 1);
});

test("budget routes need an owner session, validate input and report spend", TIMEOUT, async (t) => {
  const fx = await fixture(t, () => ({ text: "Done" }), {}, true);
  await fx.request("GET", "/api/settings/budgets", undefined, 401, false);
  await fx.request("PATCH", "/api/settings/budgets", { dailyCapUsd: 1 }, 401, false);
  await fx.request("PATCH", "/api/settings/budgets", { dailyCapUsd: -1 }, 400);
  await fx.request("PATCH", "/api/settings/budgets", { weeklyCapUsd: 1 }, 400);
  const updated = await fx.request<{ budgets: { settings: { dailyCapUsd: number; providerLimits: Record<string, unknown> } } }>(
    "PATCH", "/api/settings/budgets",
    { dailyCapUsd: 2.5, providerLimits: { "fx-priced": { maxConcurrent: 2, maxRpm: 0, maxTpm: null } } },
  );
  assert.equal(updated.budgets.settings.dailyCapUsd, 2.5);
  assert.deepEqual(updated.budgets.settings.providerLimits, { "fx-priced": { maxConcurrent: 2, maxRpm: null, maxTpm: null } });

  const chat = await fx.host.createChat({ title: "Spend", privacyTier: "private", model: pricedModel });
  assert.equal((await fx.host.sendChatMessage(chat.chatRef, { content: "hi", wait: true })).ok, true);
  const chatSpend = await fx.request<{ spend: { costUsd: number; calls: number } }>("GET", `/api/chats/${chat.chatRef}/spend`);
  assert.equal(chatSpend.spend.calls, 1);
  assert.ok(chatSpend.spend.costUsd > 0);
  await fx.request("GET", `/api/chats/${chat.chatRef}/spend`, undefined, 401, false);

  const project = await fx.host.registerProject({ name: "Routes", sourceType: "empty", privacyTier: "private" });
  const created = await fx.host.createTask({ projectRef: project.projectRef, title: "Spend", prompt: "x", autoStart: false });
  assert.equal(created.kind, "created");
  const route = `/api/tasks/${created.task.taskRef}`;
  await fx.request("PATCH", `${route}/budget`, { budgetCapUsd: "5" }, 400);
  const capped = await fx.request<{ spend: { capUsd: number } }>("PATCH", `${route}/budget`, { budgetCapUsd: 5 });
  assert.equal(capped.spend.capUsd, 5);
  assert.equal((await fx.request<{ spend: { capUsd: number | null } }>("GET", `${route}/spend`)).spend.capUsd, 5);
  await fx.request("PATCH", `${route}/budget`, { budgetCapUsd: null });
  await fx.request("POST", `${route}/budget`, {}, 405);
});

test("raising a cap in Settings instead of the Inbox resolves its decision and resumes held work", TIMEOUT, async (t) => {
  const fx = await fixture(t, () => ({ text: "Done" }));
  await fx.host.updateBudgetSettings({ dailyCapUsd: 0.000001 });
  const chat = await fx.host.createChat({ title: "Held", privacyTier: "private", model: pricedModel });
  assert.equal((await fx.host.sendChatMessage(chat.chatRef, { content: "over", wait: true })).ok, false);
  const held = await fx.host.sendChatMessage(chat.chatRef, { content: "waiting", wait: false });
  const [decision] = budgetDecisions(fx.host);
  assert.equal(decision?.status, "open");

  // A change that still leaves no room keeps everything held.
  await fx.host.updateBudgetSettings({ monthlyCapUsd: 100 });
  assert.equal(fx.host.ledger.getDecision(decision!.ref)?.status, "open");

  await fx.host.updateBudgetSettings({ dailyCapUsd: 50 });
  assert.partialDeepStrictEqual(fx.host.ledger.getDecision(decision!.ref), { status: "resolved", resolution: { action: "settings_changed" } });
  await until(() => fx.host.ledger.getInstruction(held.instruction!.instructionRef)?.status === "completed", "the held message");
  assert.deepEqual(fx.host.ledger.listBudgetPausedScopes(), []);
});

test("Wait on a decision answered after its period reset resumes right away", TIMEOUT, async (t) => {
  let clock = Date.parse("2026-12-11T22:00:00Z");
  const fx = await fixture(t, () => ({ text: "Done" }), { now: () => clock });
  await fx.host.updateBudgetSettings({ dailyCapUsd: 0.000001 });
  const chat = await fx.host.createChat({ title: "Late answer", privacyTier: "private", model: pricedModel });
  assert.equal((await fx.host.sendChatMessage(chat.chatRef, { content: "over", wait: true })).ok, false);
  const held = await fx.host.sendChatMessage(chat.chatRef, { content: "waiting", wait: false });
  const [decision] = budgetDecisions(fx.host);
  assert.ok(decision);

  // The owner answers the next morning: the capped day is already over, so nothing waits for another reset.
  clock = Date.parse("2026-12-12T08:00:00Z");
  await fx.host.updateBudgetSettings({ dailyCapUsd: 0.000001 });
  await fx.host.resolveDecision(decision.ref, { action: "wait" });
  assert.partialDeepStrictEqual(fx.host.ledger.getDecision(decision.ref)?.resolution, { action: "wait", resetAt: "2026-12-12T00:00:00.000Z" });
  await until(() => fx.host.ledger.getInstruction(held.instruction!.instructionRef)?.status !== "queued", "the held message to run");
  assert.equal(fx.host.ledger.getBudgetPausedScope(chat.chatRef)?.periodKey ?? "2026-12-12", "2026-12-12",
    "only today's cap can hold it again");
});
