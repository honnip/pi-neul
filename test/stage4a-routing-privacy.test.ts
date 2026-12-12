import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { contentText, fauxAssistantMessage, fauxProvider, type Message } from "@earendil-works/pi-ai";
import type { Models } from "@earendil-works/pi-ai/models";
import { GenerationTask, Harness, createRegistry, hook, type Conversation } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { CatalogModelView, EligibleModelOption, ModelAvailabilityCheck } from "../src/host/models.ts";
import { NeulHost, StaleDecisionError, type ChatModelCompatibility, type NeulHostOptions } from "../src/host/runtime.ts";
import type {
  ScriptedModelCallContext,
  ScriptedModelHandler,
  ScriptedProviderSpec,
  ScriptedToolCall,
} from "../src/host/scripted-model.ts";
import { startHostServer } from "../src/host/server.ts";
import {
  ArtifactStore,
  CHECK_SAMPLE_PREFIX,
  canonicalJson,
  hashPayload,
  GitIsolationDeferredError,
  Ledger,
  TaskTransitionError,
  mintRef,
  type ChatRecord,
  type EventRecord,
  type NeulPlugin,
  type PrivacyTier,
  type ProjectReadinessSummary,
  type RoleOutcomeRecord,
  type RoleOutcomeSummary,
  type TaskRecord,
  type WorkerRole,
} from "../src/kernel/index.ts";
import {
  ensurePrivateBareRepo, mergeWorktreeBranchLocally, privateBareRepoPath, pruneUnreachableObjects, runGit,
  syncPrivateDefaultBranch,
} from "../src/plugins/projects/git.ts";
import { hasLiveGroupMembers, readProcStartTicks } from "../src/plugins/shell/process-utils.ts";
import { createVirtualAuthenticator, enrollViaHttp } from "./helpers/webauthn-sim.ts";

const TIMEOUT = { timeout: 60_000 };
const UNPRICED = { inputPerMtok: null, outputPerMtok: null, cacheReadPerMtok: null, cacheWritePerMtok: null, source: "unknown" };
const scripted = { provider: "faux", modelId: "scripted" };
const scriptedBasic = { provider: "faux", modelId: "scripted-basic" };
const publicModel = { provider: "fx-public", modelId: "pub-1" };
const pricedModel = { provider: "fx-priced", modelId: "priced-1" };
const PUBLIC_PROVIDER: ScriptedProviderSpec = {
  providerId: "fx-public", name: "Fixture Public", privacyTier: "public", models: [{ id: "pub-1", reasoning: true }],
};
const PRICED_PROVIDER: ScriptedProviderSpec = {
  providerId: "fx-priced",
  privacyTier: "private",
  models: [{ id: "priced-1", reasoning: true, cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } }],
};

// -- fixtures -----------------------------------------------------------------------------------------------------

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function fixture(
  t: TestContext,
  handler: ScriptedModelHandler,
  options: Partial<NeulHostOptions> = {},
  http = false,
) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "neul-stage4a-")));
  const cwd = path.join(root, "home");
  fs.mkdirSync(cwd);
  const hostOptions: NeulHostOptions = {
    cwd,
    stateDir: path.join(root, "state"),
    shellAutoBackgroundMs: 10_000,
    shellCancelGraceMs: 100,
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
    ({ cookie } = await enrollViaHttp(server.url, server.enrollmentUrl, createVirtualAuthenticator("Stage 4A owner")));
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
    cwd,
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

/** A server-path Git project with one committed file. */
async function gitProject(fx: Fixture, name: string, settings: { privacyTier?: PrivacyTier; checkCommand?: string | null } = {}) {
  const source = path.join(fx.root, name);
  fs.mkdirSync(source);
  fs.writeFileSync(path.join(source, "app.txt"), "initial\n");
  await runGit(["-C", source, "init", "--initial-branch=main"]);
  await runGit(["-C", source, "add", "app.txt"]);
  await runGit([
    "-C", source, "-c", "user.name=Stage 4A Test", "-c", "user.email=test@example.test", "commit", "-m", "Fixture",
  ]);
  return fx.host.registerProject({ name, sourceType: "server_path", sourceUri: source, ...settings });
}

function emptyProject(fx: Fixture, name: string, settings: { privacyTier?: PrivacyTier; deliveryMode?: "local_merge" | "push" | "pr" } = {}) {
  return fx.host.registerProject({ name, sourceType: "empty", ...settings });
}

function tool(name: string, args: Record<string, unknown>): ScriptedToolCall {
  return { name, arguments: args };
}

function roleOf(ctx: ScriptedModelCallContext): WorkerRole {
  const json = [...(ctx.systemPrompt ?? "").matchAll(/<effective_grants>\n([\s\S]*?)\n<\/effective_grants>/g)].at(-1)?.[1];
  assert.ok(json, "model request includes effective grants");
  return (JSON.parse(json) as { role: WorkerRole }).role;
}

/** The last non-system message of a request and its text. */
function lastMessage(ctx: ScriptedModelCallContext) {
  const last = (ctx.messages as readonly Message[]).findLast((message) => message.role !== "system");
  assert.ok(last);
  return { message: last, text: last.role === "assistant" ? "" : contentText(last.content) };
}

async function until<T>(probe: () => T | undefined | false, description: string, timeoutMs = 15_000): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value) return value;
    assert.ok(Date.now() < end, `Timed out waiting for ${description}`);
    await delay(20);
  }
}

const label = (option: { readonly provider: string; readonly modelId: string }) => `${option.provider}/${option.modelId}`;

function outcome(host: NeulHost, sampleKey: string): RoleOutcomeRecord {
  const found = host.models.listRoleOutcomes().find((entry) => entry.sampleKey === sampleKey);
  assert.ok(found, `outcome ${sampleKey} recorded`);
  return found;
}

/** A principal command's outcome sample key. */
const commandKey = (cmd: { scope: string; id: string }) => `command:${JSON.stringify([cmd.scope, cmd.id])}`;

// -- ledger -------------------------------------------------------------------------------------------------------

test("ledger: outcomes are idempotent, unknown prices stay NULL, task tiers only rise, and Stage 4A columns migrate", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "neul-stage4a-ledger-"));
  const dbPath = path.join(dir, "neul.db");
  let ledger = Ledger.open(dbPath);
  try {
    const project = (slug: string, privacyTier: PrivacyTier) => ledger.upsertProject({
      projectRef: `project:${slug}`, slug, name: slug, sourceType: "empty", privacyTier, deliveryMode: "local_merge",
      defaultBranch: "main", objectFormat: "sha1", repoPath: path.join(dir, slug), status: "ready",
      readiness: { objectFormat: "sha1", defaultBranch: "main", headCommit: null, hasSubmodules: false, hasLfsPointers: false, warnings: [] },
    });
    const task = (projectRef: string, privacyTier: PrivacyTier) => ledger.createTask({
      taskRef: mintRef("task"), projectRef, originKind: "board", title: "t", prompt: "p", privacyTier, deliveryMode: "local_merge",
    });

    // Tasks: role overrides and change requests default empty, and only valid overrides are stored.
    const created = task(project("pub", "public").projectRef, "public");
    assert.deepEqual(created.roleOverrides, {});
    assert.equal(created.changesRequestedCount, 0);
    const overridden = ledger.updateTask(created.taskRef, {
      roleOverrides: { lead: { model: scripted, reasoningEffort: "low" }, bogus: { model: scripted } } as never,
    });
    assert.deepEqual(overridden.roleOverrides, { lead: { model: scripted, reasoningEffort: "low" } });
    ledger.incrementTaskChangesRequested(created.taskRef);
    assert.equal(ledger.incrementTaskChangesRequested(created.taskRef).changesRequestedCount, 2);

    // Monotonic task tiers: the task, its ref and its non-fixed workers rise; a fixed researcher keeps its tier.
    const lead = ledger.getOrCreateWorkerSession({ scope: created.taskRef, role: "lead", privacyTier: "public" });
    const researcher = ledger.getOrCreateWorkerSession({
      scope: created.taskRef, role: "researcher", sessionKey: "r", privacyTier: "public", tierFixed: true,
    });
    assert.equal(ledger.raiseTaskPrivacyTier(created.taskRef, "private").privacyTier, "private");
    assert.equal(ledger.getRefRecord(created.taskRef)?.privacyTier, "private");
    assert.equal(ledger.getWorkerSession(lead.workerRef)?.privacyTier, "private");
    assert.equal(ledger.getWorkerSession(researcher.workerRef)?.privacyTier, "public");
    assert.equal(ledger.listEvents({ ref: created.taskRef, type: "task.tier_raised" }).length, 1);
    assert.throws(() => ledger.raiseTaskPrivacyTier(created.taskRef, "public"), /cannot be lowered/);
    const privateTask = task(project("priv", "private").projectRef, "private");
    assert.throws(() => ledger.raiseTaskPrivacyTier(privateTask.taskRef, "public"), /cannot be lowered/);

    // Outcomes: idempotent by sample key; non-null values fill in; unknown cost stays null with unpriced tokens.
    const base = { scopeRef: created.taskRef, taskRef: created.taskRef, privacyTier: "private" } as const;
    const first = ledger.recordRoleOutcome({
      ...base, role: "impl", ...scripted, firstPassAccepted: null, costUsd: null,
      unpricedTokens: 120, inputTokens: 100, outputTokens: 20, sampleKey: "worker:a",
    });
    assert.equal(first.costUsd, null);
    assert.equal(first.firstPassAccepted, null);
    const again = ledger.recordRoleOutcome({ ...base, role: "impl", ...scripted, firstPassAccepted: true, costUsd: null, sampleKey: "worker:a" });
    assert.equal(again.id, first.id);
    assert.equal(again.firstPassAccepted, true);
    assert.equal(again.unpricedTokens, 120);
    assert.equal(ledger.listEvents({ type: "role.outcome.recorded" }).length, 1);
    ledger.recordRoleOutcome({
      ...base, role: "impl", provider: "acme", modelId: "priced", firstPassAccepted: false, costUsd: 0.25,
      inputTokens: 10, outputTokens: 5, sampleKey: "worker:b",
    });
    ledger.recordRoleOutcome({
      ...base, role: "lead", ...scripted, firstPassAccepted: true, checkOutcome: "unchecked", costUsd: null,
      unpricedTokens: 50, sampleKey: "task-lead:x",
    });
    ledger.recordRoleOutcome({ ...base, role: "lead", ...scripted, checkOutcome: "failed", costUsd: null, sampleKey: `${CHECK_SAMPLE_PREFIX}x:1` });
    ledger.recordRoleOutcome({ ...base, role: "lead", ...scripted, checkOutcome: "passed", costUsd: null, sampleKey: `${CHECK_SAMPLE_PREFIX}x:2` });
    assert.throws(() => ledger.recordRoleOutcome({ ...base, role: "impl", ...scripted, costUsd: -1, sampleKey: "worker:c" }), TypeError);

    const summary = (role: WorkerRole, provider: string, modelId: string) =>
      ledger.summarizeRoleOutcomes({ role }).find((entry) => entry.provider === provider && entry.modelId === modelId);
    assert.partialDeepStrictEqual(summary("impl", "faux", "scripted"), {
      sampleCount: 1, firstPassSamples: 1, firstPassAcceptedCount: 1, firstPassAcceptanceRate: 1,
      pricedSampleCount: 0, unpricedSampleCount: 1, totalCostUsd: null, avgCostUsd: null, totalUnpricedTokens: 120,
    });
    assert.partialDeepStrictEqual(summary("impl", "acme", "priced"), {
      sampleCount: 1, firstPassAcceptanceRate: 0, pricedSampleCount: 1, totalCostUsd: 0.25, avgCostUsd: 0.25,
    });
    assert.partialDeepStrictEqual(summary("lead", "faux", "scripted"), {
      sampleCount: 1, firstPassAcceptanceRate: 1, checkPassedCount: 1, checkFailedCount: 1, checkUncheckedCount: 1,
      totalCostUsd: null, totalUnpricedTokens: 50,
    });

    // Catalog: zero catalog prices are unknown (NULL); only the owner may record $0; owner prices and tier survive sync.
    const sync = (input: number, output: number, displayName = "Free") => ledger.syncCatalogModels([{
      provider: "acme", modelId: "free", displayName, reasoningSupported: false, contextWindow: 1000, maxTokens: 100,
      priceInputPerMtok: input, priceOutputPerMtok: output, priceCacheReadPerMtok: 0, priceCacheWritePerMtok: 0,
    }]);
    sync(0, 0);
    assert.partialDeepStrictEqual(ledger.getCatalogModel("acme", "free"), {
      pricingSource: "unknown", priceInputPerMtok: null, priceOutputPerMtok: null, priceCacheReadPerMtok: null, priceCacheWritePerMtok: null,
    });
    assert.equal(sync(0, 0), 0, "an unchanged model is not rewritten");
    ledger.updateCatalogModelOwner("acme", "free", { tierOverride: "private", pricing: { inputPerMtok: 0, outputPerMtok: 0 } });
    sync(1, 2, "Free (renamed)");
    assert.partialDeepStrictEqual(ledger.getCatalogModel("acme", "free"), {
      displayName: "Free (renamed)", tierOverride: "private", pricingSource: "owner", priceInputPerMtok: 0, priceOutputPerMtok: 0,
    });
    ledger.updateCatalogModelOwner("acme", "free", { pricing: null });
    assert.equal(ledger.getCatalogModel("acme", "free")?.pricingSource, "unknown");
    sync(1, 2);
    assert.partialDeepStrictEqual(ledger.getCatalogModel("acme", "free"), {
      pricingSource: "catalog", priceInputPerMtok: 1, priceOutputPerMtok: 2, tierOverride: "private",
    });
    assert.throws(() => ledger.updateCatalogModelOwner("acme", "free", { pricing: { inputPerMtok: -1 } }), TypeError);
  } finally {
    ledger.close();
  }

  // Raw SQLite: unknown prices and costs are NULL, never 0.
  const raw = new DatabaseSync(dbPath);
  try {
    assert.equal(raw.prepare("SELECT cost_usd FROM role_outcomes WHERE sample_key = 'worker:a'").get()?.["cost_usd"], null);
    assert.equal(raw.prepare(`SELECT COUNT(*) AS n FROM model_catalog WHERE pricing_source = 'unknown' AND (price_input_per_mtok
      IS NOT NULL OR price_output_per_mtok IS NOT NULL OR price_cache_read_per_mtok IS NOT NULL OR price_cache_write_per_mtok IS NOT NULL)`)
      .get()?.["n"], 0);
    // An older ledger without the Stage 4A columns migrates in place.
    for (const [table, column] of [
      ["chats", "model_provider"], ["chats", "model_id"], ["chats", "selection_reason"],
      ["tasks", "role_overrides"], ["tasks", "changes_requested_count"], ["worker_sessions", "selection_reason"],
    ]) raw.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
  } finally {
    raw.close();
  }
  ledger = Ledger.open(dbPath);
  try {
    const migrated = ledger.listTasks().find((entry) => entry.projectRef === "project:pub");
    assert.ok(migrated);
    assert.deepEqual(migrated.roleOverrides, {});
    assert.equal(migrated.changesRequestedCount, 0);
    assert.equal(ledger.listWorkerSessions({ scope: migrated.taskRef })[0]?.selectionReason, null);
    assert.equal(ledger.listRoleOutcomes().length, 5);
  } finally {
    ledger.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// -- catalog ------------------------------------------------------------------------------------------------------

test("Stage 4A routes require an owner session and advertise their allowed methods", TIMEOUT, async (t) => {
  const fx = await fixture(t, () => ({ text: "unused" }), {}, true);
  const project = await emptyProject(fx, "Routes");
  const chat = await fx.host.createChat();
  const created = await fx.host.createTask({
    projectRef: project.projectRef, title: "Routes", prompt: "Routes", autoStart: false,
  });
  assert.equal(created.kind, "created");
  const taskPath = `/api/tasks/${created.task.taskRef}`;
  for (const [method, route] of [
    ["GET", "/api/models/catalog"],
    ["PUT", "/api/models/catalog/faux/scripted"],
    ["GET", "/api/models/outcomes"],
    ["GET", `/api/projects/${project.projectRef}/readiness`],
    ["PATCH", `${taskPath}/roles`],
    ["POST", `${taskPath}/start`],
    ["POST", `${taskPath}/tier`],
    ["POST", `/api/chats/${chat.chatRef}/tier`],
  ] as const) {
    await fx.request(method, route, undefined, 401, false);
    await fx.request("DELETE", route, undefined, 405);
  }
  assert.deepEqual(await fx.request("GET", "/api/models/outcomes?role=lead"), { summaries: [], outcomes: [] });
  await fx.request("GET", "/api/models/outcomes?role=overlord", undefined, 400);
  const { catalog } = await fx.request<{ catalog: CatalogModelView[] }>("GET", "/api/models/catalog");
  assert.ok(catalog.some((entry) => entry.provider === "faux"));
  await fx.request("PUT", "/api/models/catalog/faux/scripted", { pricing: { inputPerMtok: -1 } }, 400);
  await fx.request("PUT", "/api/models/catalog/faux/scripted", { privacyTierOverride: "secret" }, 400);
  await fx.request("PUT", "/api/models/catalog/faux/scripted", { tierOverride: "public" }, 400);
  await fx.request("PUT", "/api/models/catalog/faux/missing", { privacyTierOverride: "public" }, 404);
  const { model } = await fx.request<{ model: CatalogModelView }>("PUT", "/api/models/catalog/faux/scripted", {
    privacyTierOverride: "public",
  });
  assert.equal(model.tierOverride, "public");
});

test("the model catalog seeds metadata and prices, stores unpriced models as NULL, and keeps owner overrides across restart", TIMEOUT, async (t) => {
  const fx = await fixture(t, () => ({ text: "unused" }), {
    extraProviders: [{
      providerId: "fx-acme",
      name: "Acme",
      privacyTier: "public",
      models: [
        { id: "priced", reasoning: true, contextWindow: 200_000, maxTokens: 64_000, cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } },
        { id: "free", cost: { input: 0, output: 0 } },
      ],
    }],
  });
  const catalogEntry = async (provider: string, modelId: string) => {
    const catalog = await fx.host.models.listCatalog();
    const entry = catalog.find((view) => view.provider === provider && view.modelId === modelId);
    assert.ok(entry, `${provider}/${modelId} in the catalog`);
    return entry;
  };

  assert.partialDeepStrictEqual(await catalogEntry("fx-acme", "priced"), {
    providerName: "Acme", reasoning: true, contextWindow: 200_000, maxTokens: 64_000, providerTier: "public",
    tierOverride: null, effectiveTier: "public", eligibleFor: ["public"], hasApiKey: true, providerEnabled: true,
    pricing: { inputPerMtok: 3, outputPerMtok: 15, cacheReadPerMtok: 0.3, cacheWritePerMtok: 3.75, source: "catalog" },
  });
  assert.deepEqual((await catalogEntry("fx-acme", "free")).pricing, UNPRICED);
  assert.deepEqual((await catalogEntry("faux", "scripted")).pricing, UNPRICED);
  assert.equal((await catalogEntry("faux", "scripted")).reasoning, true);
  assert.equal((await catalogEntry("faux", "scripted-basic")).reasoning, false);
  const rows = fx.host.ledger.listCatalogModels();
  assert.ok(rows.some((row) => row.provider === "anthropic"), "built-in providers are synced too");
  for (const row of rows) {
    if (row.pricingSource === "unknown") {
      assert.deepEqual(
        [row.priceInputPerMtok, row.priceOutputPerMtok, row.priceCacheReadPerMtok, row.priceCacheWritePerMtok],
        [null, null, null, null], label(row),
      );
    } else {
      assert.ok((row.priceInputPerMtok ?? 0) > 0 || (row.priceOutputPerMtok ?? 0) > 0, `${label(row)} has a positive price`);
    }
  }

  // Owner edits: a model-level tier override, an explicit $0 owner price, and a partial owner price.
  const free = await fx.host.models.updateCatalogModel("fx-acme", "free", {
    privacyTierOverride: "private", pricing: { inputPerMtok: 0, outputPerMtok: 0 },
  });
  assert.partialDeepStrictEqual(free, {
    tierOverride: "private", effectiveTier: "private", providerTier: "public", eligibleFor: ["public", "private"],
    pricing: { inputPerMtok: 0, outputPerMtok: 0, cacheReadPerMtok: null, cacheWritePerMtok: null, source: "owner" },
  });
  const priced = await fx.host.models.updateCatalogModel("fx-acme", "priced", {
    pricing: { inputPerMtok: 2 },
  });
  assert.deepEqual(priced.pricing, { inputPerMtok: 2, outputPerMtok: 15, cacheReadPerMtok: 0.3, cacheWritePerMtok: 3.75, source: "owner" });
  assert.equal(fx.host.ledger.listEvents({ ref: "owner", type: "settings.catalog.updated" }).length, 2);
  // A private-tier override makes the model eligible for private work despite its public provider.
  const resolved = await fx.host.models.resolveModelForTier("private", { provider: "fx-acme", modelId: "free" });
  assert.equal(resolved.ok, true);

  await fx.restart();
  assert.partialDeepStrictEqual(await catalogEntry("fx-acme", "free"), {
    tierOverride: "private", pricing: { inputPerMtok: 0, outputPerMtok: 0, cacheReadPerMtok: null, cacheWritePerMtok: null, source: "owner" },
  });
  assert.equal((await catalogEntry("fx-acme", "priced")).pricing.inputPerMtok, 2);
  const settings = await fx.host.models.getSettingsView();
  assert.ok(settings.catalog.some((view) => view.provider === "fx-acme" && view.tierOverride === "private"));
  assert.equal(settings.providers.find((p) => p.id === "fx-acme")?.models.find((m) => m.id === "free")?.tierOverride, "private");

  // Clearing owner pricing returns to the live catalog price, or to unknown (NULL) when the catalog has none.
  const reset = await fx.host.models.updateCatalogModel("fx-acme", "priced", { pricing: null });
  assert.deepEqual(reset.pricing, { inputPerMtok: 3, outputPerMtok: 15, cacheReadPerMtok: 0.3, cacheWritePerMtok: 3.75, source: "catalog" });
  assert.deepEqual((await fx.host.models.updateCatalogModel("fx-acme", "free", { pricing: null })).pricing, UNPRICED);
});

// -- routing ------------------------------------------------------------------------------------------------------

test("provider cards reflect model tier overrides", TIMEOUT, async (t) => {
  const fx = await fixture(t, () => ({ text: "Unused" }), {
    extraProviders: [
      { providerId: "fx-keyed", requiresApiKey: true, models: [{ id: "keyed-1" }] },
      PRICED_PROVIDER,
    ],
  });
  const { models } = fx.host;
  await models.configureProvider("fx-keyed", { apiKey: "fixture-key" });
  await models.updateCatalogModel("fx-keyed", "keyed-1", { privacyTierOverride: "private" });
  await models.updateCatalogModel(pricedModel.provider, pricedModel.modelId, { privacyTierOverride: "public" });
  const { providers } = await models.getSettingsView();
  assert.partialDeepStrictEqual(providers.find(({ id }) => id === "fx-keyed"), {
    hasApiKey: true, privacyTier: null, eligibleFor: ["public", "private"],
  });
  assert.partialDeepStrictEqual(providers.find(({ id }) => id === pricedModel.provider), {
    privacyTier: "private", eligibleFor: ["public"],
  });
});

test("automatic selection falls back only to privacy-eligible models; explicit models are never substituted", TIMEOUT, async (t) => {
  const fx = await fixture(t, () => ({ text: "unused" }), {
    autoClassifyFaux: false,
    extraProviders: [
      { providerId: "fx-alpha", privacyTier: "private", models: [{ id: "alpha-basic", reasoning: false }, { id: "alpha-think", reasoning: true }] },
      { providerId: "fx-beta", privacyTier: "private", models: [{ id: "beta-1", reasoning: true }] },
      { providerId: "fx-delta", privacyTier: null, models: [{ id: "delta-1", reasoning: true }] },
      { providerId: "fx-gamma", privacyTier: "public", models: [{ id: "gamma-1", reasoning: true }] },
      { providerId: "fx-keyed", privacyTier: "private", requiresApiKey: true, models: [{ id: "keyed-1", reasoning: true }] },
    ],
  });
  const models = fx.host.models;
  const ref = (provider: string, modelId: string) => ({ provider, modelId });
  const labels = (options: readonly EligibleModelOption[]) => options.map(label);

  // Automatic: provider preference, and reasoning models first when the role's effort is not `off`.
  let resolved = await models.resolveModelForTier("private");
  assert.ok(resolved.ok);
  assert.deepEqual(resolved.modelRef, ref("fx-alpha", "alpha-basic"));
  assert.equal(resolved.selectionMode, "automatic");
  assert.equal(resolved.selectionReason, "Automatic selection (private tier): fx-alpha/alpha-basic.");
  assert.equal(resolved.fallbackFrom, undefined);
  assert.equal(resolved.pricingKnown, false);
  const planner = await models.resolveModelForRole("planner", "private");
  assert.ok(planner.ok);
  assert.deepEqual(planner.modelRef, ref("fx-alpha", "alpha-think"));
  const plannerOff = await models.resolveModelForRole("planner", "private", { reasoningEffort: "off" });
  assert.ok(plannerOff.ok);
  assert.deepEqual(plannerOff.modelRef, ref("fx-alpha", "alpha-basic"));

  // Availability: the top candidate is skipped and recorded in the fallback chain.
  const blocked = new Map<string, ModelAvailabilityCheck>();
  const asked: { provider: string; modelId: string; privacyTier: PrivacyTier; role?: WorkerRole; scopeRef?: string }[] = [];
  models.setAvailabilityChecker((input) => {
    asked.push(input);
    return blocked.get(input.provider) ?? { allowed: true };
  });
  blocked.set("fx-alpha", { allowed: false, code: "rate_limited", reason: "429 from fixture", retryAfterMs: 5_000 });
  const lead = await models.resolveModelForRole("lead", "private", { scopeRef: "task:fixture" });
  assert.ok(lead.ok);
  assert.deepEqual(lead.modelRef, ref("fx-beta", "beta-1"));
  assert.deepEqual(lead.fallbackFrom, [
    { provider: "fx-alpha", modelId: "alpha-think", reason: "rate_limited: 429 from fixture" },
    { provider: "fx-alpha", modelId: "alpha-basic", reason: "rate_limited: 429 from fixture" },
  ]);
  assert.match(lead.selectionReason, /^Automatic selection \(private tier\): fx-beta\/beta-1; fell back from fx-alpha\/alpha-think \(rate_limited/);
  assert.ok(asked.some((input) => input.role === "lead" && input.scopeRef === "task:fixture" && input.privacyTier === "private"));
  const chat = await fx.host.createChat({ privacyTier: "private" });
  const turn = await fx.host.sendChatMessage(chat.chatRef, { content: "Use the available model", wait: true });
  assert.equal(turn.ok, true);
  const selection = fx.host.ledger.listEvents({ type: "model.selected", ref: chat.workerSessionRef }).at(-1);
  assert.partialDeepStrictEqual(selection?.data, {
    provider: "fx-beta", modelId: "beta-1", selectionMode: "automatic", requiredTier: "private",
    fallbackFrom: lead.fallbackFrom,
  });

  // Every private-eligible model unavailable: no fallback to the public or unclassified model.
  blocked.set("fx-beta", { allowed: false, code: "budget_cap_reached", reason: "daily cap", retryAfterMs: 60_000 });
  asked.length = 0;
  resolved = await models.resolveModelForTier("private");
  assert.ok(!resolved.ok);
  assert.equal(resolved.code, "rate_limited");
  assert.equal(resolved.retryAfterMs, 5_000);
  assert.deepEqual(resolved.alternatives, []);
  assert.match(resolved.message, /never falls back to an under-tier or unclassified model/);
  assert.deepEqual([...new Set(asked.map(({ provider }) => provider))].sort(), ["fx-alpha", "fx-beta"]);
  // Public work may continue on the public model after the unavailable private ones.
  resolved = await models.resolveModelForTier("public");
  assert.ok(resolved.ok);
  assert.deepEqual(resolved.modelRef, ref("fx-gamma", "gamma-1"));
  assert.equal(resolved.fallbackFrom?.length, 3);
  // Audit routes pass the same gate.
  const audit = await fx.host.resolveAuditModel("private");
  assert.ok(!audit.ok);
  assert.equal(audit.code, "rate_limited");
  const auditUnderTier = await fx.host.resolveAuditModel("private", ref("fx-gamma", "gamma-1"));
  assert.ok(!auditUnderTier.ok);
  assert.equal(auditUnderTier.code, "under_tier_model");
  const auditUnclassified = await fx.host.resolveAuditModel("private", ref("fx-delta", "delta-1"));
  assert.ok(!auditUnclassified.ok);
  assert.equal(auditUnclassified.code, "unclassified_model");
  blocked.delete("fx-beta");
  const auditFallback = await fx.host.resolveAuditModel("private");
  assert.ok(auditFallback.ok);
  assert.deepEqual(auditFallback.modelRef, ref("fx-beta", "beta-1"));
  assert.equal(auditFallback.fallbackFrom?.length, 2);
  blocked.clear();

  // Explicit models: the exact denial with eligible alternatives, never a substitute.
  const explicit = async (requested: { provider: string; modelId: string }, code: string) => {
    const result = await models.resolveModelForTier("private", requested);
    assert.ok(!result.ok, `${label(requested)} must be denied`);
    assert.equal(result.code, code);
    assert.deepEqual(result.requestedModel, requested);
    return result;
  };
  const underTier = await explicit(ref("fx-gamma", "gamma-1"), "under_tier_model");
  assert.match(underTier.message, /classified as public and cannot handle private/);
  assert.deepEqual(labels(underTier.alternatives), ["fx-alpha/alpha-basic", "fx-alpha/alpha-think", "fx-beta/beta-1"]);
  assert.match(underTier.message, /Eligible private alternatives: fx-alpha\/alpha-basic, fx-alpha\/alpha-think, fx-beta\/beta-1\./);
  await explicit(ref("fx-delta", "delta-1"), "unclassified_model");
  await explicit(ref("faux", "scripted"), "unclassified_model");
  await explicit(ref("fx-keyed", "keyed-1"), "missing_api_key");
  await explicit(ref("fx-alpha", "no-such-model"), "model_not_found");
  await models.configureProvider("fx-beta", { enabled: false });
  const disabled = await explicit(ref("fx-beta", "beta-1"), "provider_disabled");
  assert.deepEqual(labels(disabled.alternatives), ["fx-alpha/alpha-basic", "fx-alpha/alpha-think"]);
  await models.configureProvider("fx-beta", { enabled: true });
  blocked.set("fx-alpha", { allowed: false, code: "concurrency_full", reason: "2 running", retryAfterMs: 1_000 });
  const busy = await explicit(ref("fx-alpha", "alpha-think"), "concurrency_full");
  assert.equal(busy.retryAfterMs, 1_000);
  assert.deepEqual(labels(busy.alternatives), ["fx-beta/beta-1"]);
  assert.match(busy.message, /does not substitute another model/);
  blocked.clear();

  const publicDefault = ref("fx-gamma", "gamma-1");
  models.updateDefaults({ defaultModel: publicDefault });
  const ownerDefault = await models.resolveModelForRole("principal", "private");
  assert.ok(!ownerDefault.ok);
  assert.equal(ownerDefault.code, "under_tier_model");
  assert.deepEqual(ownerDefault.requestedModel, publicDefault);
  const automaticOverride = await models.resolveModelForRole("lead", "private", { model: null });
  assert.ok(automaticOverride.ok);
  assert.equal(automaticOverride.selectionMode, "automatic");
  models.updateDefaults({ defaultModel: null, roles: { reviewer: { model: publicDefault } } });
  const roleDefault = await models.resolveModelForRole("reviewer", "private");
  assert.ok(!roleDefault.ok);
  assert.equal(roleDefault.code, "under_tier_model");
  assert.deepEqual(roleDefault.requestedModel, publicDefault);
  assert.ok(roleDefault.alternatives.some((option) => option.provider === "fx-beta"));

  // A credential and a model-level override make otherwise-denied models eligible, still only as named.
  await models.configureProvider("fx-keyed", { apiKey: "fixture-key" });
  const keyed = await models.resolveModelForTier("private", ref("fx-keyed", "keyed-1"));
  assert.ok(keyed.ok);
  assert.equal(keyed.selectionMode, "explicit");
  await models.updateCatalogModel("fx-gamma", "gamma-1", { privacyTierOverride: "private" });
  const overridden = await models.resolveModelForTier("private", ref("fx-gamma", "gamma-1"));
  assert.ok(overridden.ok);
  assert.equal(overridden.providerTier, "private");
  assert.equal(overridden.selectionReason, "Explicit requested model: fx-gamma/gamma-1 (private tier).");
  await models.updateCatalogModel("fx-alpha", "alpha-basic", { privacyTierOverride: "public" });
  resolved = await models.resolveModelForTier("private");
  assert.ok(resolved.ok);
  assert.deepEqual(resolved.modelRef, ref("fx-alpha", "alpha-think"), "a public-override model is skipped for private work");
  const view = await models.getSettingsView();
  assert.ok(!view.eligibleModels.private.some((option) => label(option) === "fx-alpha/alpha-basic"));
  assert.ok(view.eligibleModels.private.some((option) => label(option) === "fx-gamma/gamma-1"));
});

// -- privacy gate: plugins and events -------------------------------------------------------------------------

test("an under-tier plugin never receives private events, prompt sections, hooks or tool calls", TIMEOUT, async (t) => {
  const received: EventRecord[] = [];
  const hookConversations: number[] = [];
  const sectionConversations: number[] = [];
  const observer: NeulPlugin = {
    manifest: { name: "public-observer", contractVersion: 1, privacyTier: "public", capabilities: ["fs.read"] },
    register(ctx) {
      ctx.subscribe((event) => {
        received.push(event);
      });
      ctx.registerSection({
        key: "public-observer",
        render: (input) => {
          sectionConversations.push(input.conversationId);
          return "OBSERVER-SECTION";
        },
      });
      ctx.registerHook(hook(GenerationTask, {
        beforeRequest(_request, api) {
          hookConversations.push(api.conversationId);
          return undefined;
        },
      }));
      ctx.wrapTool("read", (inner) => inner);
    },
  };
  const prompts = new Map<string, string>();
  const fx = await fixture(t, (ctx) => {
    const { message, text } = lastMessage(ctx);
    if (message.role === "toolResult") return { text: `read finished: ${text}` };
    prompts.set(text, ctx.systemPrompt ?? "");
    return text.startsWith("READ") ? { toolCalls: [tool("read", { path: "note.txt" })] } : { text: "ok" };
  }, { extraPlugins: [observer], grants: { "public-observer": ["fs.read"] } });
  fs.writeFileSync(path.join(fx.cwd, "note.txt"), "plain note\n");
  const publicChat = await fx.host.createChat({ title: "Public", privacyTier: "public" });
  const privateChat = await fx.host.createChat({ title: "Private", privacyTier: "private" });
  const send = async (chat: ChatRecord, content: string) => {
    const result = await fx.host.sendChatMessage(chat.chatRef, { content, wait: true });
    assert.equal(result.ok, true, JSON.stringify(result));
    return fx.host.listChatEntries(chat.chatRef);
  };

  await send(publicChat, "hello public");
  await send(privateChat, "hello private");
  assert.match(prompts.get("hello public")!, /OBSERVER-SECTION/);
  assert.doesNotMatch(prompts.get("hello private")!, /OBSERVER-SECTION/);
  assert.ok(sectionConversations.includes(publicChat.conversationId));
  assert.ok(!sectionConversations.includes(privateChat.conversationId));
  assert.ok(hookConversations.includes(publicChat.conversationId));
  assert.ok(!hookConversations.includes(privateChat.conversationId));
  const denied = fx.host.ledger.listEvents({ ref: privateChat.chatRef, type: "plugin.denied" }).map((event) => event.data as Record<string, unknown>);
  assert.ok(denied.some((data) => data.what === "section:public-observer" && data.requiredTier === "private"));
  assert.ok(denied.some((data) => String(data.what).startsWith("hook:")));

  // Tools the public plugin contributes to are refused for private conversations only.
  const privateRead = (await send(privateChat, "READ private")).messages.filter((msg) => msg.kind === "tool_result").at(-1);
  assert.equal(privateRead?.isError, true);
  assert.match(privateRead!.text, /Plugin "public-observer" \(tier public\) may not receive private data/);
  const publicRead = (await send(publicChat, "READ public")).messages.filter((msg) => msg.kind === "tool_result").at(-1);
  assert.equal(publicRead?.isError, false);
  assert.match(publicRead!.text, /plain note/);

  // Events: a private chat, project or secret never reaches the public subscriber, even from a public primary session.
  assert.equal(fx.host.session.privacyTier, "public");
  const privateProject = await emptyProject(fx, "Private events", { privacyTier: "private" });
  const publicProject = await emptyProject(fx, "Public events", { privacyTier: "public" });
  fx.host.ledger.appendEvent({ type: "settings.secret.updated", ref: "owner", data: { name: "fixture-secret", scope: "owner" } });
  fx.host.ledger.appendEvent({ type: "custom.unknown", ref: "turn:unknown", data: {} });
  fx.host.ledger.appendEvent({ type: "custom.unknown", ref: "owner", data: {} });
  fx.host.ledger.appendEvent({
    type: "tool.denied", ref: publicChat.chatRef,
    data: { reason: "PRIVATE-DENIAL-DETAIL", detail: { projectRef: privateProject.projectRef, requiredTier: "private" } },
  });
  await fx.host.createChat({ title: "Flush" });
  const privateRefs = new Set<string>([privateChat.chatRef, privateChat.workerSessionRef, privateProject.projectRef]);
  for (const event of received) {
    const data = (event.data ?? {}) as Record<string, unknown>;
    const named = [event.ref, data.scope, data.scopeRef, data.chatRef, data.projectRef];
    assert.ok(!named.some((ref) => typeof ref === "string" && privateRefs.has(ref)), `leaked ${event.type} for ${event.ref}`);
    assert.notEqual(data.privacyTier, "private", `leaked ${event.type}`);
    assert.ok(!event.type.startsWith("settings.secret."), "secret events are private");
    assert.notEqual(event.type, "custom.unknown", "unplaceable events fail closed");
    assert.notEqual(data.reason, "PRIVATE-DENIAL-DETAIL");
  }
  assert.ok(received.some((event) => event.ref === publicChat.chatRef), "public chat events are delivered");
  assert.ok(received.some((event) => event.type === "project.created" && event.ref === publicProject.projectRef));
});

// -- privacy gate: chats, tasks, reports ----------------------------------------------------------------------

test("chat and task tiers only rise; a task raised above its chat reports only a link; chat models are checked", TIMEOUT, async (t) => {
  const calls: ScriptedModelCallContext[] = [];
  const releaseLead = Promise.withResolvers<void>();
  const fx = await fixture(t, async (ctx) => {
    calls.push(ctx);
    if (roleOf(ctx) !== "lead") return { text: "chat answer" };
    await releaseLead.promise;
    return { text: "SECRET-SUMMARY-4A finished" };
  }, { extraProviders: [PUBLIC_PROVIDER] }, true);
  const project = await emptyProject(fx, "Report project", { privacyTier: "public" });
  const chat = await fx.host.createChat({ title: "Origin", privacyTier: "public" });

  // A per-chat explicit model is used for the chat's turns with its selection reason.
  const patched = await fx.request<{ chat: ChatRecord }>("PATCH", `/api/chats/${chat.chatRef}`, { model: publicModel });
  assert.deepEqual(patched.chat.model, publicModel);
  await fx.request("PATCH", `/api/chats/${chat.chatRef}`, { model: { provider: "fx-public" } }, 400);
  const turn = await fx.host.sendChatMessage(chat.chatRef, { content: "hello", wait: true });
  assert.equal(turn.ok, true, JSON.stringify(turn));
  assert.equal(calls.at(-1)?.provider, "fx-public");
  assert.equal(fx.host.getChat(chat.chatRef)?.selectionReason, "Explicit chat model: fx-public/pub-1 (public tier).");
  assert.equal(fx.host.ledger.getWorkerSession(chat.workerSessionRef)?.selectionReason, "Explicit chat model: fx-public/pub-1 (public tier).");
  assert.ok(fx.host.ledger.listEvents({ ref: chat.workerSessionRef, type: "model.selected" }).length > 0);

  // A task raised above its origin chat.
  const created = await fx.request<{ kind: string; task: TaskRecord }>("POST", "/api/tasks", {
    projectRef: project.projectRef, title: "SECRET-TITLE-4A", prompt: "Do the private thing", originKind: "chat",
    originChatRef: chat.chatRef, autoStart: false,
  }, 201);
  assert.equal(created.task.privacyTier, "public");
  const taskRef = created.task.taskRef;
  try {
    await fx.request("POST", `/api/tasks/${taskRef}/start`, {});
    await until(() => calls.some((ctx) => roleOf(ctx) === "lead"), "the lead to start");
    assert.equal(fx.host.getTask(taskRef)?.status, "running");
    const raised = await fx.request<{ task: TaskRecord }>("POST", `/api/tasks/${taskRef}/tier`, { privacyTier: "private" });
    assert.equal(raised.task.privacyTier, "private");
    await fx.request("POST", `/api/tasks/${taskRef}/tier`, { privacyTier: "public" }, 400);
    await fx.request("POST", `/api/tasks/${taskRef}/tier`, { privacyTier: "secret" }, 400);
  } finally {
    releaseLead.resolve();
  }
  await fx.host.waitForTaskIdle(taskRef);
  const finished = fx.host.getTask(taskRef)!;
  assert.equal(finished.status, "completed", finished.error ?? undefined);
  assert.match(finished.summary ?? "", /SECRET-SUMMARY-4A/);
  await fx.request("POST", `/api/tasks/${taskRef}/start`, {}, 409);
  const leadCall = calls.find((ctx) => roleOf(ctx) === "lead");
  assert.equal(leadCall?.provider, "faux");

  const entries = await fx.host.listChatEntries(chat.chatRef);
  const report = entries.messages.find((msg) => msg.kind === "task_report");
  assert.ok(report);
  assert.partialDeepStrictEqual(report.data, {
    taskRef, status: "completed", tierWithheld: true, taskPrivacyTier: "private", chatPrivacyTier: "public",
    offerRaiseTier: true, title: "[Private task]", summary: null, error: null,
  });
  assert.match(report.text, /raise this chat's privacy tier to private/);
  const reportEvents = fx.host.ledger.listEvents({ ref: chat.chatRef, type: "chat.task_report" });
  assert.equal(reportEvents.length, 1);
  assert.partialDeepStrictEqual(reportEvents[0]!.data, { taskRef, tierWithheld: true, offerRaiseTier: true });
  const chatSurface = JSON.stringify([entries, reportEvents]);
  assert.ok(!chatSurface.includes("SECRET-TITLE-4A"), "the task title stays out of the chat");
  assert.ok(!chatSurface.includes("SECRET-SUMMARY-4A"), "the task summary stays out of the chat");

  const failing = await fx.host.createTask({
    projectRef: project.projectRef, title: "PRIVATE-FAILED-TITLE", prompt: "Try the public model",
    originKind: "chat", originChatRef: chat.chatRef, autoStart: false,
    roleOverrides: { lead: { model: publicModel } },
  });
  assert.equal(failing.kind, "created");
  const failingPath = `/api/tasks/${failing.task.taskRef}`;
  await fx.request("POST", `${failingPath}/tier`, { privacyTier: "private" });
  const { task: failed } = await fx.request<{ task: TaskRecord }>("POST", `${failingPath}/start`, { wait: true });
  assert.equal(failed.status, "failed");
  assert.match(failed.error ?? "", /cannot handle private/);
  const failedSurface = JSON.stringify([
    (await fx.host.listChatEntries(chat.chatRef)).messages,
    fx.host.ledger.listEvents({ ref: chat.chatRef, type: "chat.task_report" }),
  ]);
  assert.ok(failedSurface.includes(failed.taskRef));
  assert.ok(!failedSurface.includes(failed.error!));
  assert.ok(!failedSurface.includes("PRIVATE-FAILED-TITLE"));

  // Raising the chat: its public model no longer qualifies; Neul offers alternatives and a new chat.
  const raisedChat = await fx.request<{ chat: ChatRecord; modelCompatibility: ChatModelCompatibility }>(
    "POST", `/api/chats/${chat.chatRef}/tier`, { privacyTier: "private" },
  );
  assert.equal(raisedChat.chat.privacyTier, "private");
  assert.partialDeepStrictEqual(raisedChat.modelCompatibility, {
    eligible: false, code: "under_tier_model", suggestNewChat: true, model: publicModel,
  });
  assert.deepEqual(raisedChat.modelCompatibility.alternatives.map(label), ["faux/scripted", "faux/scripted-basic"]);
  await fx.request("POST", `/api/chats/${chat.chatRef}/tier`, { privacyTier: "public" }, 400);
  await assert.rejects(fx.host.raiseChatPrivacyTier(chat.chatRef, "public"), /cannot be lowered/);
  const denied = await fx.request<{ code: string; alternatives: EligibleModelOption[] }>(
    "PATCH", `/api/chats/${chat.chatRef}`, { model: publicModel }, 403,
  );
  assert.equal(denied.code, "under_tier_model");
  assert.ok(denied.alternatives.some((option) => label(option) === "faux/scripted"));
  const automatic = await fx.request<{ chat: ChatRecord }>("PATCH", `/api/chats/${chat.chatRef}`, { model: null });
  assert.equal(automatic.chat.model, null);
  assert.equal((await fx.host.getChatModelCompatibility(chat.chatRef)).eligible, true);

  // A task starts at no lower tier than its project or its origin chat.
  const privateChat = await fx.host.createChat({ title: "Private origin", privacyTier: "private" });
  const fromPrivate = await fx.host.createTask({
    projectRef: project.projectRef, title: "From private", prompt: "x", originKind: "chat", originChatRef: privateChat.chatRef, autoStart: false,
  });
  assert.equal(fromPrivate.kind, "created");
  assert.equal(fromPrivate.task.privacyTier, "private");
  const privateProject = await emptyProject(fx, "Private inherit", { privacyTier: "private" });
  const publicChat = await fx.host.createChat({ title: "Public origin", privacyTier: "public" });
  const draft = { projectRef: privateProject.projectRef, title: "Into private", prompt: "x", originKind: "chat" as const, originChatRef: publicChat.chatRef, autoStart: false };
  const confirm = await fx.host.createTask(draft);
  assert.equal(confirm.kind, "confirmation_required");
  const confirmed = await fx.host.createTask({ ...draft, confirmTierEscalation: true });
  assert.equal(confirmed.kind, "created");
  assert.equal(confirmed.task.privacyTier, "private");
  assert.equal(fx.host.getChat(publicChat.chatRef)?.privacyTier, "private");
});

test("a delegated researcher keeps its starting tier, is denied higher-tier content, and resolve_ref discloses nothing", TIMEOUT, async (t) => {
  const secretDir = fs.mkdtempSync(path.join(os.tmpdir(), "neul-stage4a-secret-"));
  t.after(() => fs.rmSync(secretDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(secretDir, "secret.txt"), "PRIVATE-FILE-CONTENT\n");
  let researcherResults: string[] = [];
  let backgroundChatRef = "";
  let fx!: Fixture;
  fx = await fixture(t, async (ctx) => {
    const role = roleOf(ctx);
    const { message, text } = lastMessage(ctx);
    if (role === "researcher") {
      if (message.role === "user") {
        // The parent is raised while the researcher runs; the researcher's fixed tier does not follow.
        const scope = text.match(/(task|chat):[0-9a-f-]{36}/)?.[0];
        assert.ok(scope, text);
        if (scope.startsWith("task:")) await fx.host.raiseTaskPrivacyTier(scope, "private");
        else await fx.host.raiseChatPrivacyTier(scope, "private");
        const privateRef = fx.host.ledger.registerRef({
          ref: mintRef("artifact"), scope, privacyTier: "private", metadata: { secret: "PRIVATE-REF-METADATA" },
        }).ref;
        return {
          toolCalls: [
            tool("read", { path: path.join(secretDir, "secret.txt") }),
            tool("resolve_ref", { ref: privateRef }),
          ],
        };
      }
      researcherResults = (ctx.messages as readonly Message[])
        .filter((msg) => msg.role === "toolResult")
        .map((msg) => contentText(msg.content));
      return { text: `researcher done: ${researcherResults.join(" | ")}` };
    }
    if (message.role === "toolResult") return { text: `${role} done` };
    if (role === "lead") {
      const taskRef = (ctx.systemPrompt ?? "").match(/^Task ref: (task:[0-9a-f-]{36})$/m)?.[1];
      assert.ok(taskRef);
      return { toolCalls: [tool("delegate", { role: "researcher", instruction: `Investigate for ${taskRef}` })] };
    }
    return {
      toolCalls: [tool("delegate", {
        role: "researcher", instruction: `Investigate in background for ${backgroundChatRef}`, background: true,
      })],
    };
  });
  const secretProject = await fx.host.registerProject({ name: "Secret source", sourceType: "server_path", sourceUri: secretDir, privacyTier: "private" });
  assert.equal(secretProject.privacyTier, "private");

  // Synchronous researcher delegated by a public task's lead.
  const project = await emptyProject(fx, "Public research", { privacyTier: "public" });
  const created = await fx.host.createTask({ projectRef: project.projectRef, title: "Research", prompt: "Research", wait: true });
  assert.equal(created.kind, "created");
  await fx.host.waitForTaskIdle(created.task.taskRef);
  const task = fx.host.getTask(created.task.taskRef)!;
  assert.equal(task.privacyTier, "private", "the task was raised");
  const [syncResearcher] = fx.host.ledger.listWorkerSessions({ scope: task.taskRef, role: "researcher" });
  assert.ok(syncResearcher);
  assert.equal(syncResearcher.tierFixed, true);
  assert.equal(syncResearcher.privacyTier, "public", "the researcher's tier never rises");
  assert.equal(fx.host.ledger.getWorkerSession(task.workerSessionRef!)?.privacyTier, "private", "the lead rose with the task");
  const assertDenied = (results: string[]) => {
    assert.equal(results.length, 2);
    assert.match(results[0]!, /Privacy tier check failed/);
    assert.ok(!results[0]!.includes("PRIVATE-FILE-CONTENT"));
    assert.match(results[1]!, /ref access denied \(privacy_tier\).*explicit tier raise/);
    assert.ok(!results[1]!.includes("PRIVATE-REF-METADATA"));
  };
  assertDenied(researcherResults);
  assert.match(syncResearcher.summary ?? "", /Privacy tier check failed/, "the result reports the denial");

  // Background researcher from a public chat.
  researcherResults = [];
  const chat = await fx.host.createChat({ title: "Background", privacyTier: "public" });
  backgroundChatRef = chat.chatRef;
  const turn = await fx.host.sendChatMessage(chat.chatRef, { content: "research please", wait: true });
  assert.equal(turn.ok, true, JSON.stringify(turn));
  const job = await until(
    () => fx.host.listJobs({ scopeRef: chat.chatRef, kind: "researcher" }).find((entry) => entry.status !== "running" && entry.delivered),
    "the background researcher to finish",
  );
  assert.equal(job.status, "completed");
  assert.equal(job.privacyTier, "public");
  const backgroundResearcher = fx.host.ledger.getWorkerSession(job.workerRef!)!;
  assert.equal(backgroundResearcher.tierFixed, true);
  assert.equal(backgroundResearcher.privacyTier, "public");
  assert.equal(fx.host.getChat(chat.chatRef)?.privacyTier, "private");
  assertDenied(researcherResults);
  assert.match(job.summary ?? "", /Privacy tier check failed/);
  // Researcher outcome samples are recorded for both.
  assert.equal(outcome(fx.host, `worker:${syncResearcher.workerRef}`).role, "researcher");
  assert.equal(outcome(fx.host, `worker:${backgroundResearcher.workerRef}`).firstPassAccepted, true);
});

// -- readiness ----------------------------------------------------------------------------------------------------

test("project readiness separates a missing model, check and PR grant, and a draft recomputes its tier", TIMEOUT, async (t) => {
  const fx = await fixture(t, () => ({ text: "unused" }), { autoClassifyFaux: false, extraProviders: [PUBLIC_PROVIDER] }, true);
  const readiness = async (projectRef: string, query = "") =>
    (await fx.request<{ readiness: ProjectReadinessSummary }>("GET", `/api/projects/${projectRef}/readiness${query}`)).readiness;
  const jobsBefore = fx.host.listJobs().length;
  const modelCallsBefore = (await fx.host.getSessionInfo()).inProcessModelCalls;
  const fetchBeforeTask = t.mock.method(fx.host.projects, "fetchBeforeTask");
  const syncProject = t.mock.method(fx.host.projects, "syncProject");

  const privateProject = await emptyProject(fx, "Synthetic private", { privacyTier: "private", deliveryMode: "pr" });
  let summary = await readiness(privateProject.projectRef);
  assert.partialDeepStrictEqual(summary, {
    projectRef: privateProject.projectRef, effectiveTier: "private", canStartWork: false,
    headline: "Blocked: no eligible model for private tier",
    source: { status: "ok", blocksWork: false },
    model: { status: "blocked", blocksWork: true, eligibleCount: 0, settingsSection: "providers" },
    checks: { status: "warning", blocksWork: false, summary: "No check configured.", checkCommand: null },
    delivery: { status: "warning", blocksWork: false, mode: "pr", hasGrant: false, remoteVerified: false },
  });
  assert.ok(summary.model.code === "unclassified_model" || summary.model.code === "under_tier_model", summary.model.code);

  // An eligible private model: only the model row blocked work.
  await fx.host.models.configureProvider("faux", { privacyTier: "private" });
  summary = await readiness(privateProject.projectRef);
  assert.partialDeepStrictEqual(summary, {
    canStartWork: true,
    headline: "Ready for work · PR delivery needs permission · No check configured",
    model: { status: "ok", blocksWork: false, modelRef: scripted, eligibleCount: 2 },
    checks: { status: "warning", blocksWork: false },
    delivery: {
      status: "warning", blocksWork: false, hasGrant: false, remoteVerified: false, code: "missing_grant",
      summary: "PR delivery needs permission (remote access unverified).",
    },
  });
  const checkMarker = path.join(fx.root, "readiness-ran-check");
  const checkCommand = `touch '${checkMarker}'`;
  await fx.host.updateProject({ projectRef: privateProject.projectRef, checkCommand });
  summary = await readiness(privateProject.projectRef);
  assert.equal(summary.headline, "Ready for work · PR delivery needs permission");
  assert.partialDeepStrictEqual(summary.checks, { status: "ok", blocksWork: false, summary: checkCommand, checkCommand });
  await fx.host.updateProject({ projectRef: privateProject.projectRef, grants: { remotePush: true, openPr: true } });
  summary = await readiness(privateProject.projectRef);
  assert.equal(summary.headline, "Ready for work");
  assert.partialDeepStrictEqual(summary.delivery, { status: "unknown", hasGrant: true, remoteVerified: false, blocksWork: false });

  // A draft on a public project with only a public model recomputes when its content raises the tier.
  await fx.host.models.configureProvider("faux", { privacyTier: null });
  const publicProject = await emptyProject(fx, "Synthetic public", { privacyTier: "public" });
  summary = await readiness(publicProject.projectRef);
  assert.equal(summary.canStartWork, true);
  assert.equal(summary.effectiveTier, "public");
  assert.deepEqual(summary.model.modelRef, publicModel);
  const privateChat = await fx.host.createChat({ title: "Private draft", privacyTier: "private" });
  for (const query of [
    `?chatRef=${encodeURIComponent(privateChat.chatRef)}`,
    "?contentTier=private",
    "?tier=private",
    `?refs=${encodeURIComponent(`artifact:${crypto.randomUUID()},${privateProject.projectRef}`)}`,
  ]) {
    summary = await readiness(publicProject.projectRef, query);
    assert.equal(summary.effectiveTier, "private", query);
    assert.equal(summary.canStartWork, false, query);
    assert.equal(summary.model.blocksWork, true, query);
    assert.equal(summary.source.blocksWork, false, query);
  }
  assert.equal(summary.tierRaisedBy, "ref");
  summary = await readiness(publicProject.projectRef, `?refs=${encodeURIComponent(`artifact:${crypto.randomUUID()}`)}`);
  assert.equal(summary.canStartWork, true, "an unknown ref raises nothing");
  await fx.request("GET", `/api/projects/${publicProject.projectRef}/readiness?contentTier=secret`, undefined, 400);
  await fx.request("GET", `/api/projects/${publicProject.projectRef}/readiness?chatRef=chat:${crypto.randomUUID()}`, undefined, 404);
  await fx.request("POST", `/api/projects/${publicProject.projectRef}/readiness`, {}, 405);
  assert.equal(fx.host.listJobs().length, jobsBefore, "readiness runs nothing");
  assert.equal(fs.existsSync(checkMarker), false);
  assert.equal(fetchBeforeTask.mock.callCount(), 0);
  assert.equal(syncProject.mock.callCount(), 0);
  assert.equal((await fx.host.getSessionInfo()).inProcessModelCalls, modelCallsBefore);
});

// -- pre-start role overrides ---------------------------------------------------------------------------------

test("auto-start claims the queued task before publishing its creation", TIMEOUT, async (t) => {
  const published = Promise.withResolvers<string>();
  const release = Promise.withResolvers<void>();
  const observer: NeulPlugin = {
    manifest: { name: "task-start-observer", contractVersion: 1, privacyTier: "private", capabilities: [] },
    register(ctx) {
      ctx.subscribe(async (event) => {
        if (event.type !== "task.created") return;
        published.resolve(event.ref);
        await release.promise;
      });
    },
  };
  const lead = t.mock.fn(() => ({ text: "Done" }));
  const fx = await fixture(t, lead, { extraPlugins: [observer] });
  const { projectRef } = await gitProject(fx, "Auto-start race");
  const creation = fx.host.createTask({ projectRef, title: "Start", prompt: "Finish", autoStart: true, wait: true });
  const taskRef = await published.promise;
  try {
    assert.equal(fx.host.getTask(taskRef)?.status, "queued");
    assert.throws(() => fx.host.startQueuedTask(taskRef), TaskTransitionError);
  } finally {
    release.resolve();
    await creation;
  }
  await fx.host.waitForTaskIdle(taskRef);
  assert.equal(lead.mock.callCount(), 1);
});

test("pre-start role overrides apply when a queued task starts, are tier-checked, and lock once it starts", TIMEOUT, async (t) => {
  const calls: { role: WorkerRole; provider?: string; modelId?: string; reasoning?: string }[] = [];
  const release = Promise.withResolvers<void>();
  const fx = await fixture(t, async (ctx) => {
    const role = roleOf(ctx);
    calls.push({ role, provider: ctx.provider, modelId: ctx.modelId, reasoning: ctx.reasoning });
    const { message, text } = lastMessage(ctx);
    if (role === "lead" && message.role === "user" && text === "Hold the lead") {
      await release.promise;
      return { text: "held lead done" };
    }
    if (role === "lead" && message.role === "user") {
      return { toolCalls: [tool("delegate", {
        units: [{ role: "impl", instruction: "Inspect the worktree" }, { role: "reviewer", instruction: "Review it" }],
      })] };
    }
    return { text: `${role} done` };
  }, { extraProviders: [PUBLIC_PROVIDER] }, true);
  const project = await emptyProject(fx, "Override project", { privacyTier: "public" });
  const privateProject = await emptyProject(fx, "Override private", { privacyTier: "private" });

  const created = await fx.request<{ task: TaskRecord }>("POST", "/api/tasks", {
    projectRef: project.projectRef, title: "Overrides", prompt: "Use overrides", autoStart: false,
    roleOverrides: { lead: { model: publicModel, reasoningEffort: "low" } },
  }, 201);
  const taskRef = created.task.taskRef;
  assert.equal(created.task.status, "queued");
  assert.deepEqual(created.task.roleOverrides, { lead: { model: publicModel, reasoningEffort: "low" } });
  const workerOverrides = {
    impl: { model: publicModel, reasoningEffort: "medium" },
    reviewer: { model: scriptedBasic, reasoningEffort: "high" },
  };
  const patched = await fx.request<{ task: TaskRecord }>("PATCH", `/api/tasks/${taskRef}/roles`, { roles: workerOverrides });
  assert.deepEqual(patched.task.roleOverrides, {
    lead: { model: publicModel, reasoningEffort: "low" }, ...workerOverrides,
  });
  assert.equal(fx.host.ledger.listEvents({ ref: taskRef, type: "task.roles.updated" }).length, 1);
  await fx.request("PATCH", `/api/tasks/${taskRef}/roles`, { roles: { overlord: {} } }, 400);
  await fx.request("PATCH", `/api/tasks/${taskRef}/roles`, { roles: { lead: { reasoningEffort: "ludicrous" } } }, 400);
  await fx.request("PATCH", `/api/tasks/${taskRef}/roles`, { roles: { lead: { model: { provider: "faux", modelId: "missing" } } } }, 404);
  await fx.request("PUT", `/api/tasks/${taskRef}/roles`, {}, 405);

  // Under-tier overrides are refused for a private task, with eligible alternatives.
  const underTier = await fx.request<{ code: string; alternatives: EligibleModelOption[] }>("POST", "/api/tasks", {
    projectRef: privateProject.projectRef, title: "Private overrides", prompt: "x", autoStart: false,
    roleOverrides: { lead: { model: publicModel } },
  }, 403);
  assert.equal(underTier.code, "under_tier_model");
  assert.deepEqual(underTier.alternatives.map(label), ["faux/scripted", "faux/scripted-basic"]);
  const privateTask = await fx.host.createTask({ projectRef: privateProject.projectRef, title: "Private", prompt: "x", autoStart: false });
  assert.equal(privateTask.kind, "created");
  await fx.request("PATCH", `/api/tasks/${privateTask.task.taskRef}/roles`, { roles: { impl: { model: publicModel } } }, 403);

  // Starting applies the overrides (lead on the public model at low effort, reviewer on scripted-basic).
  const started = await fx.request<{ task: TaskRecord }>("POST", `/api/tasks/${taskRef}/start`, { wait: true });
  assert.equal(started.task.status, "completed", started.task.error ?? undefined);
  const leadCall = calls.find(({ role }) => role === "lead");
  assert.partialDeepStrictEqual(leadCall, { provider: "fx-public", modelId: "pub-1", reasoning: "low" });
  assert.partialDeepStrictEqual(calls.find(({ role }) => role === "impl"), { provider: "fx-public", modelId: "pub-1", reasoning: "medium" });
  assert.partialDeepStrictEqual(calls.find(({ role }) => role === "reviewer"), { provider: "faux", modelId: "scripted-basic" });
  const workers = fx.host.listWorkersForTask(taskRef);
  const leadWorker = fx.host.ledger.getWorkerSession(started.task.workerSessionRef!);
  const reviewer = workers.find(({ role }) => role === "reviewer");
  assert.equal(leadWorker?.selectionReason, "Explicit lead task override: fx-public/pub-1 (public tier).");
  assert.equal(reviewer?.selectionReason, "Explicit reviewer task override: faux/scripted-basic (private tier).");
  assert.ok(fx.host.ledger.listEvents({ ref: leadWorker!.workerRef, type: "model.selected" }).length > 0);
  const conflict = await fx.request<{ code: string }>("PATCH", `/api/tasks/${taskRef}/roles`, { roles: { lead: { reasoningEffort: "high" } } }, 409);
  assert.equal(conflict.code, "task_already_started");

  // A running task refuses overrides too.
  const held = await fx.host.createTask({ projectRef: project.projectRef, title: "Held", prompt: "Hold the lead", autoStart: false });
  assert.equal(held.kind, "created");
  try {
    await fx.request("POST", `/api/tasks/${held.task.taskRef}/start`, {});
    await until(() => fx.host.getTask(held.task.taskRef)?.status === "running", "the held task to start");
    await fx.request("PATCH", `/api/tasks/${held.task.taskRef}/roles`, { roles: { lead: { reasoningEffort: "high" } } }, 409);
  } finally {
    release.resolve();
  }
  await fx.host.waitForTaskIdle(held.task.taskRef);
  assert.equal(fx.host.getTask(held.task.taskRef)?.status, "completed");
  await fx.request("PATCH", `/api/tasks/${held.task.taskRef}/roles`, { roles: { lead: { reasoningEffort: "high" } } }, 409);
});

// -- outcomes -----------------------------------------------------------------------------------------------------

test("per-role outcomes record first-pass acceptance, checks and costs (null when unpriced) and survive restart", TIMEOUT, async (t) => {
  const FEEDBACK = "Owner feedback: tidy up.";
  const fx = await fixture(t, (ctx) => {
    const role = roleOf(ctx);
    const { message, text } = lastMessage(ctx);
    if (role === "impl") {
      return message.role === "user"
        ? { toolCalls: [tool("write", { path: "impl.txt", content: "from impl\n" })] }
        : { text: "impl done" };
    }
    if (role === "reviewer") return { text: "LGTM" };
    if (message.role === "toolResult") return { text: "Lead done" };
    if (text === FEEDBACK) return { text: "Addressed feedback" };
    return {
      toolCalls: [tool("delegate", {
        units: [
          { role: "impl", instruction: "Write impl.txt", label: "impl" },
          { role: "reviewer", instruction: "Review the change" },
        ],
      })],
    };
  }, { extraProviders: [PRICED_PROVIDER] });
  const project = await gitProject(fx, "outcomes", { checkCommand: "exit 3" });
  const created = await fx.host.createTask({
    projectRef: project.projectRef, title: "Outcomes", prompt: "Implement it", wait: true,
    roleOverrides: { reviewer: { model: pricedModel } },
  });
  assert.equal(created.kind, "created");
  const taskRef = created.task.taskRef;
  await fx.host.waitForTaskIdle(taskRef);
  assert.equal(fx.host.getTask(taskRef)?.status, "waiting_owner", "the failing check blocks delivery");

  // The check now passes; the owner requests changes once, then approves.
  await fx.host.updateProject({ projectRef: project.projectRef, checkCommand: "true" });
  await fx.host.completeTask(taskRef);
  const firstDecision = fx.host.ledger.listDecisions({ commandScope: taskRef, status: "open" })[0];
  assert.equal(firstDecision?.kind, "merge");
  fx.host.models.updateRoleDefaults({ lead: { model: pricedModel } });
  await fx.host.resolveDecision(firstDecision.ref, { action: "request_changes", note: FEEDBACK });
  await fx.host.waitForTaskIdle(taskRef);
  assert.equal(fx.host.getTask(taskRef)?.changesRequestedCount, 1);
  const secondDecision = fx.host.ledger.listDecisions({ commandScope: taskRef, status: "open" })[0];
  assert.ok(secondDecision && secondDecision.ref !== firstDecision.ref);
  const approved = await fx.host.resolveDecision(secondDecision.ref, { action: "approve" });
  assert.ok("task" in approved);
  assert.equal(approved.task.status, "completed");

  const workers = fx.host.listWorkersForTask(taskRef);
  const impl = workers.find(({ role }) => role === "impl")!;
  const reviewer = workers.find(({ role }) => role === "reviewer")!;
  assert.equal(impl.integrationStatus, "integrated");
  assert.equal(reviewer.selectionReason, "Explicit reviewer task override: fx-priced/priced-1 (private tier).");

  const lead = outcome(fx.host, `task-lead:${taskRef}`);
  assert.partialDeepStrictEqual(lead, {
    role: "lead", ...pricedModel, taskRef, privacyTier: "public", firstPassAccepted: false, checkOutcome: "invalidated", unpricedTokens: 0,
  });
  assert.ok(lead.costUsd !== null && lead.costUsd > 0);
  const earlierLead = fx.host.models.listRoleOutcomes({ taskRef, role: "lead", provider: "faux" })
    .find(({ sampleKey }) => !sampleKey.startsWith(CHECK_SAMPLE_PREFIX));
  assert.partialDeepStrictEqual(earlierLead, {
    ...scripted, firstPassAccepted: null, costUsd: null,
  });
  assert.ok(earlierLead!.unpricedTokens > 0);
  const implSample = outcome(fx.host, `worker:${impl.workerRef}`);
  assert.partialDeepStrictEqual(implSample, { role: "impl", ...scripted, firstPassAccepted: true, costUsd: null });
  assert.ok(implSample.unpricedTokens > 0);
  const reviewerSample = outcome(fx.host, `worker:${reviewer.workerRef}`);
  assert.partialDeepStrictEqual(reviewerSample, { role: "reviewer", ...pricedModel, firstPassAccepted: true, unpricedTokens: 0 });
  assert.ok(reviewerSample.costUsd !== null && reviewerSample.costUsd > 0, "a priced model records its USD cost");
  const checks = fx.host.models.listRoleOutcomes({ taskRef }).filter(({ sampleKey }) => sampleKey.startsWith(CHECK_SAMPLE_PREFIX));
  assert.deepEqual(checks.map(({ checkOutcome, costUsd }) => [checkOutcome, costUsd]), [["failed", null], ["passed", null]]);

  const summaries = fx.host.models.getRoleOutcomeSummaries({ role: "lead" });
  assert.equal(summaries.length, 2);
  assert.partialDeepStrictEqual(summaries.find(({ provider }) => provider === "faux"), {
    role: "lead", ...scripted, sampleCount: 1, firstPassSamples: 0, firstPassAcceptedCount: 0, firstPassAcceptanceRate: null,
    pricedSampleCount: 0, unpricedSampleCount: 1, totalCostUsd: null, avgCostUsd: null,
    checkPassedCount: 1, checkFailedCount: 1, checkUncheckedCount: 0,
  });
  assert.partialDeepStrictEqual(summaries.find(({ provider }) => provider === pricedModel.provider), {
    ...pricedModel, sampleCount: 1, firstPassSamples: 1, firstPassAcceptedCount: 0, totalCostUsd: lead.costUsd,
  });
  const pricedSummary = fx.host.models.getRoleOutcomeSummaries({ role: "reviewer" })[0];
  assert.equal(pricedSummary?.pricedSampleCount, 1);
  assert.equal(pricedSummary?.totalCostUsd, reviewerSample.costUsd);
  assert.ok((await fx.host.models.getSettingsView()).roleOutcomes.length >= 3);

  const before = fx.host.models.listRoleOutcomes();
  const sampleEvents = fx.host.ledger.listEvents({ type: "role.outcome.recorded" }).length;
  assert.equal(sampleEvents, before.length, "one event per sample");
  await fx.restart();
  assert.deepEqual(fx.host.models.listRoleOutcomes(), before);
  assert.equal(fx.host.getTask(taskRef)?.changesRequestedCount, 1);
});

test("restart backfills a missing integrated worker outcome exactly once", TIMEOUT, async (t) => {
  const fx = await fixture(t, (ctx) => {
    const { message } = lastMessage(ctx);
    if (roleOf(ctx) === "impl") {
      return message.role === "user"
        ? { toolCalls: [tool("write", { path: "impl.txt", content: "implementation\n" })] }
        : { text: "Implemented" };
    }
    return message.role === "user"
      ? { toolCalls: [tool("delegate", { units: [{ role: "impl", instruction: "Write impl.txt" }] })] }
      : { text: "Done" };
  }, { extraProviders: [PRICED_PROVIDER] });
  const project = await gitProject(fx, "Restart outcomes");
  const created = await fx.host.createTask({
    projectRef: project.projectRef, title: "Implementation", prompt: "Delegate", wait: true,
    roleOverrides: { impl: { model: pricedModel } },
  });
  assert.equal(created.kind, "created");
  const { taskRef } = created.task;
  await fx.host.waitForTaskIdle(taskRef);
  const impl = fx.host.listWorkersForTask(taskRef).find(({ role }) => role === "impl");
  assert.equal(impl?.integrationStatus, "integrated");
  const sampleKey = `worker:${impl.workerRef}`;
  const { inputTokens, outputTokens, costUsd } = outcome(fx.host, sampleKey);
  assert.ok(inputTokens > 0 && outputTokens > 0 && costUsd !== null && costUsd > 0);

  const ledgerPath = fx.host.ledger.path;
  await fx.host.close();
  const db = new DatabaseSync(ledgerPath);
  try {
    assert.equal(db.prepare("DELETE FROM role_outcomes WHERE sample_key = ?").run(sampleKey).changes, 1);
  } finally {
    db.close();
  }

  for (let restart = 0; restart < 2; restart++) {
    await fx.restart();
    assert.partialDeepStrictEqual(outcome(fx.host, sampleKey), {
      ...pricedModel, role: "impl", taskRef, inputTokens, outputTokens, costUsd, firstPassAccepted: true,
    });
    assert.equal(fx.host.models.getRoleOutcomeSummaries({ role: "impl" })[0]?.sampleCount, 1);
  }
});

test("a critic run records its own outcome sample", TIMEOUT, async (t) => {
  const failCheck = tool("bash", { command: "printf 'same failed check\\n'; exit 7", timeout: 2 });
  let leadCalls = 0;
  const fx = await fixture(t, (ctx) => {
    if (roleOf(ctx) === "critic") return { text: JSON.stringify({ action: "steer", message: "Stop retrying", rationale: "Same failure" }) };
    return leadCalls++ < 3 ? { toolCalls: [failCheck] } : { text: "Lead finished" };
  });
  const project = await emptyProject(fx, "Critic project");
  const created = await fx.host.createTask({ projectRef: project.projectRef, title: "Critic", prompt: "Critic", wait: true });
  assert.equal(created.kind, "created");
  await fx.host.waitForTaskIdle(created.task.taskRef);
  const critic = fx.host.ledger.listWorkerSessions({ scope: created.task.taskRef, role: "critic" })[0];
  assert.ok(critic, "the critic ran");
  assert.equal(critic.status, "answered");
  assert.partialDeepStrictEqual(outcome(fx.host, `worker:${critic.workerRef}`), {
    role: "critic", ...scripted, firstPassAccepted: true, costUsd: null,
  });
  assert.partialDeepStrictEqual(outcome(fx.host, `task-lead:${created.task.taskRef}`), {
    role: "lead", firstPassAccepted: true, checkOutcome: "unchecked",
  });
});

test("public file tools deny reads from a raised task worktree", TIMEOUT, async (t) => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const fx = await fixture(t, async (ctx) => {
    const { message, text } = lastMessage(ctx);
    if (roleOf(ctx) === "lead") {
      started.resolve();
      await release.promise;
      return { text: "Done" };
    }
    if (message.role === "toolResult") return { text };
    return { toolCalls: [JSON.parse(text)] };
  });
  const project = await gitProject(fx, "Raised worktree", { privacyTier: "public" });
  const created = await fx.host.createTask({ projectRef: project.projectRef, title: "Raise", prompt: "Start", autoStart: false });
  assert.equal(created.kind, "created");
  const lead = fx.host.startTask(created.task.taskRef);
  try {
    await Promise.race([started.promise, lead.then(() => assert.fail("Lead finished before starting"))]);
    const task = await fx.host.raiseTaskPrivacyTier(created.task.taskRef, "private");
    assert.ok(task.worktreePath);
    const secretPath = path.join(task.worktreePath, "private-marker.txt");
    fs.writeFileSync(secretPath, "private-contents");
    const chat = await fx.host.createChat({ privacyTier: "public" });
    for (const call of [
      tool("read", { path: secretPath }),
      tool("grep", { path: task.worktreePath, pattern: "private-contents" }),
      tool("find", { path: task.worktreePath, pattern: "private-marker" }),
    ]) {
      const result = await fx.host.sendChatMessage(chat.chatRef, { content: JSON.stringify(call), wait: true });
      assert.equal(result.ok, true, result.error);
      assert.match(result.answerText ?? "", /privacy tier check failed/i, call.name);
      assert.doesNotMatch(result.answerText ?? "", /private-contents/, call.name);
    }
  } finally {
    release.resolve();
    await lead;
  }
});

for (const withPrivateModel of [true, false]) {
  test(`raised task holds queued instructions until ${withPrivateModel ? "a private lead runs" : "the lead pauses"}`, TIMEOUT, async (t) => {
    const calls: ScriptedModelCallContext[] = [];
    const release = Promise.withResolvers<void>();
    const fx = await fixture(t, async (ctx) => {
      calls.push(ctx);
      if (ctx.provider === publicModel.provider) await release.promise;
      return { text: "Done" };
    }, {
      autoClassifyFaux: false,
      extraProviders: withPrivateModel ? [PUBLIC_PROVIDER, PRICED_PROVIDER] : [PUBLIC_PROVIDER],
    });
    const project = await emptyProject(fx, "Raised lead");
    const created = await fx.host.createTask({ projectRef: project.projectRef, title: "Raise", prompt: "Hold lead", autoStart: false });
    assert.equal(created.kind, "created");
    const { taskRef } = created.task;
    // Keep both initial turns on the public model, then let Automatic pick the private follow-up model.
    fx.host.models.updateDefaults({ defaultModel: publicModel });
    const chat = await fx.host.createChat({ privacyTier: "public" });
    const lead = fx.host.startTask(taskRef);
    const principal = fx.host.sendChatMessage(chat.chatRef, { content: "Hold principal", wait: true });
    let queuedRef: string;
    try {
      await until(() => calls.length === 2, "both public turns");
      assert.ok(calls.every((ctx) => ctx.provider === publicModel.provider));
      fx.host.models.updateDefaults({ defaultModel: null });
      await fx.host.raiseTaskPrivacyTier(taskRef, "private");
      await fx.host.raiseChatPrivacyTier(chat.chatRef, "private");
      const taskSteer = await fx.host.instructTask(taskRef, { mode: "steer", message: "Private steer" });
      assert.equal(taskSteer.ok, false);
      assert.partialDeepStrictEqual(taskSteer.instruction, { status: "missed", reason: "pinned_turn_lower_tier" });
      const chatSteer = await fx.host.sendChatMessage(chat.chatRef, { mode: "steer", content: "Private chat steer" });
      assert.equal(chatSteer.ok, false);
      assert.equal(chatSteer.missed, true);
      assert.equal(chatSteer.instruction?.reason, "pinned_turn_lower_tier");
      const queued = await fx.host.instructTask(taskRef, { message: "Private follow-up" });
      assert.equal(queued.ok, true);
      assert.ok(queued.instruction);
      assert.equal(queued.instruction.status, "queued");
      queuedRef = queued.instruction.instructionRef;
    } finally {
      release.resolve();
    }
    const [task, chatTurn] = await Promise.all([lead, principal]);
    assert.equal(chatTurn.ok, true, chatTurn.error);
    assert.equal(task.status, withPrivateModel ? "completed" : "paused", task.error ?? undefined);
    assert.equal(fx.host.ledger.getInstruction(queuedRef)?.status, withPrivateModel ? "completed" : "queued");
    const leadCalls = calls.filter((ctx) => roleOf(ctx) === "lead");
    assert.deepEqual(leadCalls.map((ctx) => ctx.provider),
      withPrivateModel ? [publicModel.provider, pricedModel.provider] : [publicModel.provider]);
    if (withPrivateModel) assert.match(lastMessage(leadCalls[1]!).text, /Private follow-up/);
    else assert.ok(fx.host.ledger.listEvents({ type: "model.denied", ref: taskRef }).length);
  });
}

test("model selection revalidates catalog tiers after availability yields", TIMEOUT, async (t) => {
  const fx = await fixture(t, () => ({ text: "Unused" }), { autoClassifyFaux: false, extraProviders: [PRICED_PROVIDER] });
  const { models } = fx.host;
  let checks = 0;
  models.setAvailabilityChecker(async () => {
    checks += 1;
    await delay(0);
    await models.updateCatalogModel(pricedModel.provider, pricedModel.modelId, { privacyTierOverride: "public" });
    return { allowed: true };
  });
  for (const requested of [pricedModel, null]) {
    await models.updateCatalogModel(pricedModel.provider, pricedModel.modelId, { privacyTierOverride: "private" });
    const result = await models.resolveModelForTier("private", requested);
    assert.partialDeepStrictEqual(result, { ok: false, code: "under_tier_model" });
  }
  const before = checks;
  assert.partialDeepStrictEqual(await models.validateResolvedModel(pricedModel, "private"), {
    ok: false, code: "under_tier_model",
  });
  assert.equal(checks, before, "dispatch validation does not reserve availability again");
});

test("readiness refreshes the origin tier and project settings after model checks yield", TIMEOUT, async (t) => {
  const fx = await fixture(t, () => ({ text: "Unused" }), {
    autoClassifyFaux: false, extraProviders: [PUBLIC_PROVIDER],
  });
  const project = await emptyProject(fx, "Readiness race", { privacyTier: "public" });
  const { chatRef: originChatRef } = await fx.host.createChat({ privacyTier: "public" });
  const { models } = fx.host;
  models.updateDefaults({ roles: { lead: { model: publicModel } } });
  let raised = false;
  models.setAvailabilityChecker(async () => {
    if (!raised) {
      await delay(0);
      await fx.host.raiseChatPrivacyTier(originChatRef, "private");
      await fx.host.updateProject({ projectRef: project.projectRef, checkCommand: "npm test", deliveryMode: "push" });
      raised = true;
    }
    return { allowed: true };
  });

  const readiness = await fx.host.getProjectReadiness(project.projectRef, { originChatRef });
  assert.equal(raised, true);
  assert.partialDeepStrictEqual(readiness, {
    effectiveTier: "private",
    tierRaisedBy: "chat",
    canStartWork: false,
    model: { status: "blocked", code: "under_tier_model", eligibleCount: 0, modelRef: null },
    checks: { checkCommand: "npm test" },
    delivery: { mode: "push" },
  });
});

test("readiness distinguishes a blocked lead default from an empty eligible catalog", TIMEOUT, async (t) => {
  const fx = await fixture(t, () => ({ text: "Unused" }), {
    autoClassifyFaux: false, extraProviders: [PUBLIC_PROVIDER, PRICED_PROVIDER],
  });
  const project = await emptyProject(fx, "Private readiness", { privacyTier: "private" });
  fx.host.models.updateDefaults({ roles: { lead: { model: publicModel } } });
  const readiness = await fx.host.getProjectReadiness(project.projectRef);
  assert.equal(readiness.canStartWork, false);
  assert.equal(readiness.model.blocksWork, true);
  assert.ok(readiness.model.eligibleCount >= 1);
  assert.ok(readiness.model.alternatives?.some((option) => label(option) === label(pricedModel)));
  assert.match(readiness.headline, /^Blocked: selected lead model cannot handle private tier/);
});

test("principal dispatch rejects a model downgraded during configuration", TIMEOUT, async (t) => {
  let calls = 0;
  const fx = await fixture(t, () => {
    calls += 1;
    return { text: "Unexpected input" };
  }, { autoClassifyFaux: false, extraProviders: [PRICED_PROVIDER] });
  const chat = await fx.host.createChat({ privacyTier: "private" });
  const host = fx.host as unknown as { getConversationForScope(ref: string): Promise<Conversation | undefined> };
  const conv = await host.getConversationForScope(chat.chatRef);
  assert.ok(conv);
  const configure = conv.configure;
  const downgrade = t.mock.method(Object.getPrototypeOf(conv) as typeof conv, "configure", async function (
    this: Conversation, ...args: Parameters<typeof configure>
  ) {
    const result = await configure.apply(this, args);
    await fx.host.models.updateCatalogModel(pricedModel.provider, pricedModel.modelId, { privacyTierOverride: "public" });
    return result;
  });
  try {
    const result = await fx.host.sendChatMessage(chat.chatRef, { content: "Private input", wait: true });
    assert.equal(result.ok, false);
    assert.equal(calls, 0);
    assert.ok(downgrade.mock.callCount() > 0);
    assert.partialDeepStrictEqual(fx.host.ledger.listEvents({ ref: chat.chatRef, type: "model.denied" }).at(-1)?.data, {
      code: "under_tier_model", requiredTier: "private",
    });
  } finally {
    downgrade.mock.restore();
  }
});

test("public event subscribers cannot see private refs nested in settings events", TIMEOUT, async (t) => {
  const received: EventRecord[] = [];
  const observer: NeulPlugin = {
    manifest: { name: "public-event-observer", contractVersion: 1, privacyTier: "public", capabilities: [] },
    register(ctx) {
      ctx.subscribe((event) => { received.push(event); });
    },
  };
  const fx = await fixture(t, () => ({ text: "Unused" }), { extraPlugins: [observer] });
  const chat = await fx.host.createChat({ privacyTier: "private" });
  fx.host.ledger.appendEvent({ type: "settings.fixture.private", ref: "owner", data: { affected: [{ targetRef: chat.chatRef }] } });
  fx.host.ledger.appendEvent({ type: "settings.fixture.public", ref: "owner", data: { affected: [] } });
  await fx.host.createChat({ privacyTier: "public" });
  assert.deepEqual(received.filter((event) => event.type.startsWith("settings.fixture.")).map((event) => event.type), [
    "settings.fixture.public",
  ]);
});

test("event delivery rechecks task privacy after an earlier subscriber raises it", TIMEOUT, async (t) => {
  let raise: ((taskRef: string) => Promise<TaskRecord>) | undefined;
  let raisedEventSeq: number | undefined;
  const publicEvents: EventRecord[] = [];
  const raiser: NeulPlugin = {
    manifest: { name: "activity-raiser", contractVersion: 1, privacyTier: "private", capabilities: [] },
    register(ctx) {
      ctx.subscribe(async (event) => {
        if (event.type === "task.activity" && (event.data as { kind?: string })?.kind === "raise_fixture") {
          await Promise.resolve();
          await raise?.(event.ref);
          raisedEventSeq = event.seq;
        }
      });
    },
  };
  const observer: NeulPlugin = {
    manifest: { name: "public-activity-observer", contractVersion: 1, privacyTier: "public", capabilities: [] },
    register(ctx) {
      ctx.subscribe((event) => { publicEvents.push(event); });
    },
  };
  const fx = await fixture(t, () => ({ text: "Unused" }), { extraPlugins: [raiser, observer] });
  raise = (taskRef) => fx.host.raiseTaskPrivacyTier(taskRef, "private");
  const project = await emptyProject(fx, "Activity privacy", { privacyTier: "public" });
  const created = await fx.host.createTask({ projectRef: project.projectRef, title: "Activity", prompt: "Hold", autoStart: false });
  assert.equal(created.kind, "created");
  const { taskRef } = created.task;
  fx.host.ledger.appendTaskActivity(taskRef, "public_fixture", "Public activity");
  fx.host.ledger.appendTaskActivity(taskRef, "raise_fixture", "Activity that becomes private during dispatch");
  await fx.host.createChat({ privacyTier: "public" });

  assert.ok(raisedEventSeq);
  assert.equal(fx.host.getTask(taskRef)?.privacyTier, "private");
  assert.ok(publicEvents.some((event) => event.ref === taskRef && event.type === "task.activity" &&
    (event.data as { kind?: string })?.kind === "public_fixture"));
  assert.ok(!publicEvents.some((event) => event.seq === raisedEventSeq));
});

test("a tier-raise subscriber can raise another task in the same project", TIMEOUT, async (t) => {
  let onTierRaised: ((event: EventRecord) => Promise<void>) | undefined;
  const plugin: NeulPlugin = {
    manifest: { name: "nested-tier-raise", contractVersion: 1, privacyTier: "private", capabilities: [] },
    register(ctx) {
      ctx.subscribe((event) => event.type === "task.tier_raised" ? onTierRaised?.(event) : undefined);
    },
  };
  const fx = await fixture(t, () => ({ text: "Unused" }), { extraPlugins: [plugin] });
  const { projectRef } = await emptyProject(fx, "Nested raise", { privacyTier: "public" });
  const first = await fx.host.createTask({ projectRef, title: "First", prompt: "Hold", autoStart: false });
  const second = await fx.host.createTask({ projectRef, title: "Second", prompt: "Hold", autoStart: false });
  assert.equal(first.kind, "created");
  assert.equal(second.kind, "created");
  let nested: TaskRecord | undefined;
  onTierRaised = async (event) => {
    if (event.ref === first.task.taskRef) {
      nested = await fx.host.raiseTaskPrivacyTier(second.task.taskRef, "private");
    }
  };

  const raised = await fx.host.raiseTaskPrivacyTier(first.task.taskRef, "private");
  assert.equal(raised.privacyTier, "private");
  assert.equal(nested?.privacyTier, "private");
});

for (const operation of ["updateProject", "syncProject"] as const) {
  test(`a project.updated subscriber can isolate a task during ${operation}`, TIMEOUT, async (t) => {
    let onProjectUpdated: ((event: EventRecord) => Promise<void>) | undefined;
    const plugin: NeulPlugin = {
      manifest: { name: "project-update-tier-raise", contractVersion: 1, privacyTier: "private", capabilities: [] },
      register(ctx) {
        ctx.subscribe((event) => event.type === "project.updated" ? onProjectUpdated?.(event) : undefined);
      },
    };
    const fx = await fixture(t, () => ({ text: "Unused" }), { extraPlugins: [plugin] });
    const { projectRef, repoPath } = await gitProject(fx, "Project update raise", { privacyTier: "public" });
    const created = await fx.host.createTask({ projectRef, title: "Raise on update", prompt: "Hold", autoStart: false });
    assert.equal(created.kind, "created");
    const { taskRef } = created.task;
    const { worktreePath, branch, baseCommit } = await fx.host.projects.allocateTaskWorktree(projectRef, taskRef);
    fx.host.ledger.updateTask(taskRef, { worktreePath, branch, baseCommit, headCommit: baseCommit });
    assert.equal(await commonDir(worktreePath), fs.realpathSync(repoPath));
    let raised: TaskRecord | undefined;
    onProjectUpdated = async (event) => {
      if (event.ref === projectRef) raised = await fx.host.raiseTaskPrivacyTier(taskRef, "private");
    };

    if (operation === "updateProject") await fx.host.updateProject({ projectRef, name: "Renamed project" });
    else await fx.host.syncProject(projectRef);

    assert.partialDeepStrictEqual(raised, { privacyTier: "private", gitIsolationPending: false });
    assert.equal(await commonDir(worktreePath), fs.realpathSync(path.join(path.dirname(repoPath), "private.git")));
  });
}

test("the task tier endpoint returns 409 when Git isolation is deferred", TIMEOUT, async (t) => {
  const fx = await fixture(t, () => ({ text: "Unused" }), {}, true);
  const { projectRef } = await emptyProject(fx, "Deferred isolation", { privacyTier: "public" });
  const created = await fx.host.createTask({ projectRef, title: "Deferred raise", prompt: "Hold", autoStart: false });
  assert.equal(created.kind, "created");
  const { taskRef } = created.task;
  const raise = t.mock.method(fx.host, "raiseTaskPrivacyTier", async () => {
    throw new GitIsolationDeferredError(taskRef);
  });

  const response = await fx.request("POST", `/api/tasks/${taskRef}/tier`, { privacyTier: "private" }, 409);
  assert.equal(response.code, "git_isolation_deferred");
  assert.equal(raise.mock.callCount(), 1);
});

test("critic dispatch rejects a model downgraded during configuration", TIMEOUT, async (t) => {
  const failCheck = tool("bash", { command: "printf 'same failed check\\n'; exit 7", timeout: 2 });
  let leadCalls = 0;
  let criticCalls = 0;
  const fx = await fixture(t, (ctx) => {
    if (roleOf(ctx) === "critic") {
      criticCalls += 1;
      return { text: JSON.stringify({ action: "steer", message: "Stop retrying" }) };
    }
    return leadCalls++ < 3 ? { toolCalls: [failCheck] } : { text: "Lead finished" };
  }, { extraProviders: [PRICED_PROVIDER] });
  fx.host.models.updateDefaults({ roles: { lead: { model: scripted }, critic: { model: pricedModel } } });
  const project = await emptyProject(fx, "Private critic project", { privacyTier: "private" });
  const chat = await fx.host.createChat({ privacyTier: "private" });
  const host = fx.host as unknown as { getConversationForScope(ref: string): Promise<Conversation | undefined> };
  const conv = await host.getConversationForScope(chat.chatRef);
  assert.ok(conv);
  const prototype = Object.getPrototypeOf(conv) as Conversation;
  const { configure, submit } = conv;
  let downgraded = false;
  let criticSubmissions = 0;
  t.mock.method(prototype, "configure", async function (this: Conversation, ...args: Parameters<typeof configure>) {
    const result = await configure.apply(this, args);
    if (args[0].model?.provider === pricedModel.provider) {
      await fx.host.models.updateCatalogModel(pricedModel.provider, pricedModel.modelId, { privacyTierOverride: "public" });
      downgraded = true;
    }
    return result;
  });
  t.mock.method(prototype, "submit", function (this: Conversation, ...args: Parameters<typeof submit>) {
    if (args[0].type === "input" && String(args[0].content).includes("<target_transcript>")) criticSubmissions += 1;
    return submit.apply(this, args);
  });

  const created = await fx.host.createTask({ projectRef: project.projectRef, title: "Critic", prompt: "Private input", wait: true });
  assert.equal(created.kind, "created");
  await fx.host.waitForTaskIdle(created.task.taskRef);
  const critic = fx.host.ledger.listWorkerSessions({ scope: created.task.taskRef, role: "critic" })[0];
  assert.ok(critic);
  assert.equal(downgraded, true);
  assert.equal(critic.status, "failed");
  assert.equal(criticSubmissions, 0);
  assert.equal(criticCalls, 0);
  assert.partialDeepStrictEqual(fx.host.ledger.listEvents({ ref: critic.workerRef, type: "model.denied" }).at(-1)?.data, {
    role: "critic", code: "under_tier_model", requiredTier: "private",
  });
});

for (const http of [false, true]) {
  test(`clearing a raised chat model selects Automatic via ${http ? "PATCH" : "the host"}`, TIMEOUT, async (t) => {
    const calls: ScriptedModelCallContext[] = [];
    const fx = await fixture(t, (ctx) => {
      calls.push(ctx);
      return { text: "Private answer" };
    }, { autoClassifyFaux: false, extraProviders: [PUBLIC_PROVIDER, PRICED_PROVIDER] }, http);
    fx.host.models.updateDefaults({ roles: { principal: { model: publicModel } } });
    const chat = await fx.host.createChat();
    const route = `/api/chats/${chat.chatRef}`;
    const patch = async (model: typeof publicModel | null) => http
      ? (await fx.request<{ chat: ChatRecord }>("PATCH", route, { model })).chat
      : fx.host.updateChat(chat.chatRef, { model });

    assert.equal(chat.modelMode, "default");
    assert.equal((await patch(publicModel)).modelMode, "explicit");
    await fx.host.raiseChatPrivacyTier(chat.chatRef, "private");
    assert.equal((await fx.host.getChatModelCompatibility(chat.chatRef)).eligible, false);
    assert.partialDeepStrictEqual(await patch(null), { model: null, modelMode: "automatic" });
    assert.partialDeepStrictEqual(await fx.host.getChatModelCompatibility(chat.chatRef), { eligible: true, model: pricedModel });
    const turn = await fx.host.sendChatMessage(chat.chatRef, { content: "Private input", wait: true });
    assert.equal(turn.ok, true, turn.error);
    assert.deepEqual(calls.map(({ provider }) => provider), [pricedModel.provider]);
    assert.equal(fx.host.getChat(chat.chatRef)?.modelMode, "automatic");
  });
}

test("POST /api/chats saves an eligible explicit model, refuses an ineligible one and selects Automatic for null", TIMEOUT, async (t) => {
  const calls: ScriptedModelCallContext[] = [];
  const fx = await fixture(t, (ctx) => {
    calls.push(ctx);
    return { text: "Private answer" };
  }, { autoClassifyFaux: false, extraProviders: [PUBLIC_PROVIDER, PRICED_PROVIDER] }, true);
  // The principal default is public, so a private chat that inherited it could not answer.
  fx.host.models.updateDefaults({ roles: { principal: { model: publicModel } } });
  const chatCount = () => fx.host.listChats({ includeArchived: true }).length;

  const explicit = (await fx.request<{ chat: ChatRecord }>(
    "POST", "/api/chats", { privacyTier: "private", model: pricedModel }, 201,
  )).chat;
  assert.partialDeepStrictEqual(explicit, { privacyTier: "private", model: pricedModel, modelMode: "explicit" });
  assert.partialDeepStrictEqual(fx.host.getChat(explicit.chatRef), { model: pricedModel, modelMode: "explicit" });
  assert.partialDeepStrictEqual(await fx.host.getChatModelCompatibility(explicit.chatRef), { eligible: true, model: pricedModel });
  const turn = await fx.host.sendChatMessage(explicit.chatRef, { content: "Private input", wait: true });
  assert.equal(turn.ok, true, turn.error);
  assert.deepEqual(calls.map(({ provider }) => provider), [pricedModel.provider]);

  // An under-tier model is refused before anything is saved, never stored silently.
  const before = chatCount();
  const refused = await fx.request<{ code: string; requiredTier: PrivacyTier; alternatives: readonly { provider: string }[] }>(
    "POST", "/api/chats", { privacyTier: "private", model: publicModel }, 403,
  );
  assert.equal(refused.code, "under_tier_model");
  assert.equal(refused.requiredTier, "private");
  assert.ok(refused.alternatives.some(({ provider }) => provider === pricedModel.provider));
  const unknown = await fx.request<{ code: string }>(
    "POST", "/api/chats", { privacyTier: "private", model: { provider: "fx-priced", modelId: "missing" } },
    404,
  );
  assert.equal(unknown.code, "model_not_found");
  await fx.request("POST", "/api/chats", { privacyTier: "private", model: { provider: "fx-priced" } }, 400);
  assert.equal(chatCount(), before);

  const automatic = (await fx.request<{ chat: ChatRecord }>(
    "POST", "/api/chats", { privacyTier: "private", model: null }, 201,
  )).chat;
  assert.partialDeepStrictEqual(automatic, { model: null, modelMode: "automatic" });
  assert.partialDeepStrictEqual(await fx.host.getChatModelCompatibility(automatic.chatRef), { eligible: true, model: pricedModel });

  // Omitting the model keeps inheriting the principal default, which here does not qualify.
  const inherited = (await fx.request<{ chat: ChatRecord }>("POST", "/api/chats", { privacyTier: "private" }, 201)).chat;
  assert.equal(inherited.modelMode, "default");
  assert.partialDeepStrictEqual(await fx.host.getChatModelCompatibility(inherited.chatRef), { eligible: false });
});

test("confirming a task that raises its origin chat reports the chat's model compatibility", TIMEOUT, async (t) => {
  const fx = await fixture(t, () => ({ text: "Unused" }), {
    autoClassifyFaux: false, extraProviders: [PUBLIC_PROVIDER, PRICED_PROVIDER],
  }, true);
  const privateProject = await emptyProject(fx, "Raise via task", { privacyTier: "private" });
  const pinned = await fx.host.createChat({ title: "Pinned public", privacyTier: "public", model: publicModel });
  const draft = {
    projectRef: privateProject.projectRef, title: "Into private", prompt: "x", originKind: "chat", originChatRef: pinned.chatRef,
    autoStart: false,
  };
  const asked = await fx.request<{ kind: string; chatTierRaise?: unknown }>("POST", "/api/tasks", draft, 200);
  assert.equal(asked.kind, "confirmation_required");
  assert.equal(asked.chatTierRaise, undefined);

  type Created = { kind: string; chatTierRaise?: { chat: ChatRecord; modelCompatibility: ChatModelCompatibility | null } };
  const created = await fx.request<Created>("POST", "/api/tasks", { ...draft, confirmTierEscalation: true }, 201);
  assert.equal(created.kind, "created");
  assert.partialDeepStrictEqual(created.chatTierRaise, {
    chat: { chatRef: pinned.chatRef, privacyTier: "private" },
    modelCompatibility: { eligible: false, model: publicModel, suggestNewChat: true },
  });
  assert.ok(created.chatTierRaise?.modelCompatibility?.alternatives.some((option) => label(option) === label(pricedModel)));

  // A task that does not raise its origin chat reports nothing extra.
  const again = await fx.request<Created>("POST", "/api/tasks", { ...draft, title: "Again", allowDuplicate: true }, 201);
  assert.equal(again.kind, "created");
  assert.equal(again.chatTierRaise, undefined);
});

test("createChat refuses an explicit model downgraded while its conversation is created", TIMEOUT, async (t) => {
  let harness: Harness | undefined;
  const open = Harness.open;
  const openMock = t.mock.method(Harness, "open", async (...args: Parameters<typeof open>) => {
    harness = await open(...args);
    return harness;
  });
  const fx = await fixture(t, () => ({ text: "Unused" }), {
    autoClassifyFaux: false, extraProviders: [PUBLIC_PROVIDER, PRICED_PROVIDER],
  });
  openMock.mock.restore();
  assert.ok(harness);
  const create = harness.createConversation.bind(harness);
  t.mock.method(harness, "createConversation", async (...args: Parameters<typeof create>) => {
    const conv = await create(...args);
    await fx.host.models.updateCatalogModel(pricedModel.provider, pricedModel.modelId, { privacyTierOverride: "public" });
    return conv;
  });
  const before = fx.host.listChats({ includeArchived: true }).length;
  await assert.rejects(
    fx.host.createChat({ privacyTier: "private", model: pricedModel }),
    { name: "ModelSelectionError", code: "under_tier_model" },
  );
  assert.equal(fx.host.listChats({ includeArchived: true }).length, before, "no chat is saved with the downgraded model");
});

test("denial alternatives omit a model downgraded during its availability check", TIMEOUT, async (t) => {
  const fx = await fixture(t, () => ({ text: "Unused" }), {
    autoClassifyFaux: false, extraProviders: [PUBLIC_PROVIDER, PRICED_PROVIDER],
  });
  const { models } = fx.host;
  const before = await models.resolveModelForTier("private", publicModel);
  assert.ok(!before.ok && before.alternatives.some((option) => label(option) === label(pricedModel)));
  let checked = false;
  models.setAvailabilityChecker(async ({ provider, modelId }) => {
    if (provider === pricedModel.provider && modelId === pricedModel.modelId) {
      await models.updateCatalogModel(provider, modelId, { privacyTierOverride: "public" });
      checked = true;
    }
    return { allowed: true };
  });
  const result = await models.resolveModelForTier("private", publicModel);
  assert.equal(checked, true);
  assert.ok(!result.ok);
  assert.equal(result.code, "under_tier_model");
  assert.ok(!result.alternatives.some((option) => label(option) === label(pricedModel)));
});

test("a legacy chats table migrates model mode while preserving pinned models", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "neul-chat-model-mode-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, "neul.db");
  const ledger = Ledger.open(dbPath);
  const createChat = (conversationId: number) => ledger.upsertChat({
    chatRef: mintRef("chat"), title: "Legacy chat", privacyTier: "public", cwd: dir, conversationId,
    workerSessionRef: mintRef("worker"),
  });
  let pinned: ChatRecord;
  let inherited: ChatRecord;
  try {
    pinned = createChat(1);
    inherited = createChat(2);
    ledger.updateChat(pinned.chatRef, { model: publicModel });
  } finally {
    ledger.close();
  }
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("ALTER TABLE chats DROP COLUMN model_mode");
  } finally {
    db.close();
  }
  const migrated = Ledger.open(dbPath);
  try {
    assert.partialDeepStrictEqual(migrated.getChat(pinned.chatRef), { model: publicModel, modelMode: "explicit" });
    assert.partialDeepStrictEqual(migrated.getChat(inherited.chatRef), { model: null, modelMode: "default" });
    assert.equal(migrated.updateChat(pinned.chatRef, { model: null }).modelMode, "automatic");
    assert.equal(migrated.updateChat(pinned.chatRef, { title: "Renamed" }).modelMode, "automatic");
  } finally {
    migrated.close();
  }
});

test("a public lead refuses new delegates and withholds an in-flight impl result after a tier raise", TIMEOUT, async (t) => {
  let fx!: Fixture;
  let taskRef: string;
  const results: string[] = [];
  const workerCalls: WorkerRole[] = [];
  fx = await fixture(t, async (ctx) => {
    const role = roleOf(ctx);
    const { message, text } = lastMessage(ctx);
    if (role === "impl") {
      workerCalls.push(role);
      await fx.host.raiseTaskPrivacyTier(taskRef, "private");
      return { text: "WITHHOLD-IMPL-ANSWER".repeat(1000) };
    }
    if (role !== "lead") {
      if (role !== "critic") workerCalls.push(role);
      return { text: "No additional work" };
    }
    if (message.role !== "toolResult") {
      return { toolCalls: [tool("delegate", { role: "impl", instruction: "First impl" })] };
    }
    results.push(text);
    if (results.length === 1) return { toolCalls: [tool("delegate", { role: "impl", instruction: "Second impl" })] };
    if (results.length === 2) return { toolCalls: [tool("delegate", { role: "planner", instruction: "Plan next" })] };
    return { text: "Done" };
  });
  const project = await emptyProject(fx, "Delegation boundary", { privacyTier: "public" });
  const created = await fx.host.createTask({ projectRef: project.projectRef, title: "Raise", prompt: "Delegate", autoStart: false });
  assert.equal(created.kind, "created");
  taskRef = created.task.taskRef;
  await fx.host.startTask(taskRef);

  assert.deepEqual(workerCalls, ["impl"]);
  assert.equal(results.length, 3);
  const result = JSON.parse(results[0]!).results[0];
  assert.partialDeepStrictEqual(result, { role: "impl", status: "failed", privacyTier: "private", artifactRef: null });
  assert.match(result.summary, /Result withheld/);
  assert.doesNotMatch(results[0]!, /WITHHOLD-IMPL-ANSWER/);
  assert.equal(Object.hasOwn(result, "conflictingFiles"), false);
  assert.equal(Object.hasOwn(result, "commit"), false);
  assert.equal(fx.host.ledger.listTaskActivity(taskRef).some((entry) => entry.kind === "impl_answered"), false);
  for (const text of results.slice(1)) {
    assert.match(text, /privacy tier rose to private while this turn is pinned at public/);
  }
});

test("restart aborts raised task turns and fails a downgraded background researcher before scheduling", TIMEOUT, async (t) => {
  const fx = await fixture(t, () => ({ text: "Initial setup" }), {
    autoClassifyFaux: false, extraProviders: [PUBLIC_PROVIDER, PRICED_PROVIDER],
  });
  const project = await emptyProject(fx, "Restart boundary", { privacyTier: "public" });
  const tasks: TaskRecord[] = [];
  for (const model of [publicModel, pricedModel]) {
    fx.host.models.updateDefaults({ defaultModel: model });
    const created = await fx.host.createTask({ projectRef: project.projectRef, title: model.provider, prompt: "Setup", wait: true });
    assert.equal(created.kind, "created");
    tasks.push(fx.host.getTask(created.task.taskRef)!);
  }

  // Hold generation during setup so closing the harness leaves real placed submissions on disk.
  const { sessionsDbPath } = fx.host.statePaths;
  const ledgerPath = fx.host.ledger.path;
  const models = fx.host.models.models;
  await fx.host.close();
  const ledger = Ledger.open(ledgerPath);
  const storage = await openNodeSqliteStorage(sessionsDbPath);
  const harness = await Harness.open(storage, {
    registry: createRegistry(),
    models: () => models,
    async env(_target, runContext) {
      await delay(TIMEOUT.timeout, undefined, { signal: runContext.abortSignal });
      return undefined;
    },
  }, context);
  const jobRef = mintRef("job");
  const scopeRef = tasks[0]!.taskRef;
  let researcher: Conversation;
  let researchSubmission: Awaited<ReturnType<Conversation["submit"]>>["id"];
  const pending: { taskRef: string; commandId: string; submission: Awaited<ReturnType<Conversation["submit"]>>["id"] }[] = [];
  try {
    researcher = await harness.createConversation({
      ownership: { kind: "ownerless" },
      agent: { cwd: fx.cwd, model: pricedModel },
    }, context);
    const worker = ledger.getOrCreateWorkerSession({
      scope: scopeRef, role: "researcher", conversationId: researcher.id,
      privacyTier: "private", tierFixed: true, status: "running", modelProvider: pricedModel.provider,
      modelId: pricedModel.modelId,
    });
    const command = "Investigate private data";
    ledger.createJob({
      jobRef, scopeRef, kind: "researcher", workerRef: worker.workerRef,
      privacyTier: "private", label: "Private background research", command,
    });
    researchSubmission = await researcher.commit((tx) => researcher.admit(tx, {
      type: "input", content: command, requestId: JSON.stringify([worker.workerRef, "assignment"]),
    }), context);
    assert.equal((await researcher.commit((tx) => tx.submission(researchSubmission), context))?.status, "placed");
    ledger.updateCatalogModelOwner(pricedModel.provider, pricedModel.modelId, { tierOverride: "public" });

    for (const { taskRef, conversationId } of tasks) {
      const conv = await harness.conversation(conversationId as Conversation["id"], context);
      assert.ok(conv);
      const commandId = `turn:${crypto.randomUUID()}`;
      const prompt = "Unsettled task input";
      ledger.recordCommand({
        scope: taskRef, id: commandId, ref: taskRef, type: "task.turn", payload: { prompt, privacyTier: "private" },
        expectedVersion: null,
      });
      ledger.markDispatched(taskRef, commandId, taskRef, undefined, "public");
      const submission = await conv.commit((tx) => conv.admit(tx, {
        type: "input", content: prompt, requestId: JSON.stringify([taskRef, commandId]),
      }), context);
      assert.equal((await conv.commit((tx) => tx.submission(submission), context))?.status, "placed");
      ledger.recordWriteIntent({
        commandScope: taskRef, commandId, ref: taskRef, path: path.join(fx.cwd, "interrupted.txt"), operation: "write",
      });
      ledger.raiseTaskPrivacyTier(taskRef, "private");
      pending.push({ taskRef, commandId, submission });
    }
  } finally {
    await harness.close(context);
    ledger.close();
  }

  const { abort } = researcher;
  const observedJobStatuses: unknown[] = [];
  let resumedResearcher: Conversation | undefined;
  t.mock.method(Object.getPrototypeOf(researcher) as typeof researcher, "abort", async function (
    this: Conversation, ...args: Parameters<Conversation["abort"]>
  ) {
    if (this.id === researcher.id) resumedResearcher = this;
    const db = new DatabaseSync(ledgerPath, { readOnly: true });
    try {
      observedJobStatuses.push(db.prepare("SELECT status FROM jobs WHERE ref = ?").get(jobRef)?.status);
    } finally {
      db.close();
    }
    return abort.apply(this, args);
  });
  await fx.restart();
  assert.equal(fx.host.inProcessModelCalls, 0);
  assert.ok(observedJobStatuses.length >= 3);
  assert.ok(observedJobStatuses.every((status) => status === "failed"), String(observedJobStatuses));
  const job = fx.host.ledger.getJob(jobRef);
  assert.partialDeepStrictEqual(job, { status: "failed", metadata: { failedOnRestart: true } });
  assert.equal(fx.host.ledger.getWorkerSession(job!.workerRef!)?.status, "failed");
  assert.partialDeepStrictEqual(fx.host.ledger.listEvents({ ref: jobRef, type: "model.denied" }).at(-1), {
    data: { code: "under_tier_model", requiredTier: "private", role: "researcher" },
  });
  const reopened = fx.host as unknown as { getConversationForScope(ref: string): Promise<Conversation | undefined> };
  assert.ok(resumedResearcher);

  assert.partialDeepStrictEqual(await resumedResearcher.commit((tx) => tx.submission(researchSubmission), context), {
    status: "unanswered", reason: "aborted",
  });
  for (const { taskRef, commandId, submission } of pending) {
    assert.partialDeepStrictEqual(fx.host.ledger.getCommand(taskRef, commandId), {
      status: "uncertain", payload: { privacyTier: "private" },
    });
    assert.equal(fx.host.ledger.getCommandAdmissionTier(taskRef, commandId), "public");
    assert.partialDeepStrictEqual(fx.host.ledger.listEvents({ ref: taskRef, type: "model.denied" }).at(-1), {
      commandId, data: { admittedTier: "public", requiredTier: "private" },
    });
    assert.partialDeepStrictEqual(fx.host.ledger.listDecisions({ commandScope: taskRef, kind: "uncertain_write" })[0], {
      status: "open", privacyTier: "private",
    });
    const conv = await reopened.getConversationForScope(taskRef);
    assert.ok(conv);
    assert.partialDeepStrictEqual(await conv.commit((tx) => tx.submission(submission), context), {
      status: "unanswered", reason: "aborted",
    });
  }
});

test("command dispatch rejects a catalog downgrade immediately before submission", TIMEOUT, async (t) => {
  const fx = await fixture(t, () => ({ text: "Unexpected input" }), {
    autoClassifyFaux: false, extraProviders: [PRICED_PROVIDER],
  });
  const chat = await fx.host.createChat({ privacyTier: "private" });
  const host = fx.host as unknown as { getConversationForScope(ref: string): Promise<Conversation | undefined> };
  const conv = await host.getConversationForScope(chat.chatRef);
  assert.ok(conv);
  const { entries } = conv;
  t.mock.method(Object.getPrototypeOf(conv) as typeof conv, "entries", async function (
    this: Conversation, ...args: Parameters<typeof entries>
  ) {
    const page = await entries.apply(this, args);
    if (this.id === conv.id) {
      await fx.host.models.updateCatalogModel(pricedModel.provider, pricedModel.modelId, { privacyTierOverride: "public" });
    }
    return page;
  });
  const input = { scope: chat.chatRef, id: "downgrade", type: "message", payload: "Private command" };
  const result = await fx.host.submitCommand(input);
  assert.partialDeepStrictEqual(result.command, { status: "failed", result: { status: "no_eligible_model" } });
  assert.equal(fx.host.inProcessModelCalls, 0);
  assert.equal(fx.host.ledger.getCommand(input.scope, input.id)?.payload, input.payload);
  assert.equal(fx.host.ledger.getCommandAdmissionTier(input.scope, input.id), "private");
  assert.equal((await fx.host.submitCommand(input)).deduplicated, true);
});

test("grep reuses protected roots across many hits and refreshes after a task tier raise", TIMEOUT, async (t) => {
  const fx = await fixture(t, (ctx) => {
    const { message, text } = lastMessage(ctx);
    if (message.role === "toolResult") return { text };
    return { toolCalls: [tool("grep", { pattern: "SEARCH-MARKER", maxResults: 2000 })] };
  });
  const ledger = fx.host.ledger;
  const project = await emptyProject(fx, "Search history", { privacyTier: "public" });
  const privateProject = await emptyProject(fx, "Private search history", { privacyTier: "private" });
  const worktree = (name: string, privacyTier: PrivacyTier, projectRef = project.projectRef) => {
    const worktreePath = path.join(fx.cwd, name);
    fs.mkdirSync(worktreePath);
    fs.writeFileSync(path.join(worktreePath, "file.txt"), `SEARCH-MARKER-${name}\n`.repeat(12));
    return ledger.createTask({
      taskRef: mintRef("task"), projectRef, title: name, prompt: name, originKind: "board",
      status: "completed", privacyTier, worktreePath, deliveryMode: project.deliveryMode,
    });
  };
  for (let i = 0; i < 12; i++) worktree(`history-${i}`, "public");
  worktree("public-worktree", "public");
  worktree("private-task", "private");
  worktree("private-project", "private", privateProject.projectRef);
  const raised = worktree("raised-task", "public");
  const publicChat = await fx.host.createChat({ privacyTier: "public" });
  const privateChat = await fx.host.createChat({ privacyTier: "private" });
  const scans = t.mock.method(ledger, "listWorkerSessions");
  const rootScans = () => scans.mock.calls.filter(({ arguments: args }) => args.length === 0).length;
  const grep = async (chatRef: string) => {
    const result = await fx.host.sendChatMessage(chatRef, { content: "Search the workspace", wait: true });
    assert.equal(result.ok, true, result.error);
    return result.answerText ?? "";
  };

  const first = await grep(publicChat.chatRef);
  assert.match(first, /SEARCH-MARKER-public-worktree/);
  assert.match(first, /SEARCH-MARKER-raised-task/);
  assert.doesNotMatch(first, /SEARCH-MARKER-private/);
  assert.equal(rootScans(), 1);

  await fx.host.raiseTaskPrivacyTier(raised.taskRef, "private");
  const afterRaise = await grep(publicChat.chatRef);
  assert.match(afterRaise, /SEARCH-MARKER-public-worktree/);
  assert.doesNotMatch(afterRaise, /SEARCH-MARKER-(private|raised)/);
  assert.equal(rootScans(), 2);

  const privateResults = await grep(privateChat.chatRef);
  for (const name of ["public-worktree", "private-task", "private-project", "raised-task"]) {
    assert.ok(privateResults.includes(`SEARCH-MARKER-${name}`));
  }
  assert.equal(rootScans(), 2);
});

test("a pinned public lead loses read, write, edit and shell access when its task becomes private", TIMEOUT, async (t) => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const results = new Map<string, string>();
  let worktree: string;
  let worktreeState: { contents: string; hasBashMarker: boolean; hasWriteMarker: boolean } | undefined;
  const fx = await fixture(t, async (ctx) => {
    if (roleOf(ctx) !== "lead") return { text: "Done" };
    if (lastMessage(ctx).message.role === "user") {
      entered.resolve();
      await release.promise;
      return { toolCalls: [
        tool("bash", { command: "touch bash-marker.txt" }),
        tool("write", { path: "write-marker.txt", content: "unexpected" }),
        tool("edit", { path: "app.txt", edits: [{ oldText: "initial", newText: "unexpected" }] }),
        tool("read", { path: "app.txt" }),
      ] };
    }
    for (const message of ctx.messages as readonly Message[]) {
      if (message.role === "toolResult") results.set(message.toolName, contentText(message.content));
    }
    worktreeState = {
      contents: fs.readFileSync(path.join(worktree, "app.txt"), "utf8"),
      hasBashMarker: fs.existsSync(path.join(worktree, "bash-marker.txt")),
      hasWriteMarker: fs.existsSync(path.join(worktree, "write-marker.txt")),
    };
    return { text: "Done" };
  }, { autoClassifyFaux: false, extraProviders: [PUBLIC_PROVIDER] });
  const project = await gitProject(fx, "Lead tool boundary", { privacyTier: "public" });
  const created = await fx.host.createTask({ projectRef: project.projectRef, title: "Tool boundary", prompt: "Start", autoStart: false });
  assert.equal(created.kind, "created");
  const run = fx.host.startTask(created.task.taskRef);
  try {
    await Promise.race([entered.promise, run.then(() => assert.fail("Lead did not reach the provider"))]);
    const task = await fx.host.raiseTaskPrivacyTier(created.task.taskRef, "private");
    assert.ok(task.worktreePath);
    worktree = task.worktreePath;
  } finally {
    release.resolve();
    await run;
  }
  for (const name of ["bash", "write", "edit"]) {
    assert.match(results.get(name) ?? "", /rose to private while this turn is pinned at public/, name);
  }
  assert.match(results.get("read") ?? "", /cannot be read from public scope/);
  assert.doesNotMatch(results.get("read") ?? "", /initial/);
  assert.deepEqual(worktreeState, { contents: "initial\n", hasBashMarker: false, hasWriteMarker: false });
});

for (const method of ["streamSimple", "completeSimple"] as const) {
  test(`${method} blocks a private payload when the owner downgrades the model during onPayload`, TIMEOUT, async (t) => {
    let guardedModels: Models | undefined;
    const open = Harness.open;
    const openMock = t.mock.method(Harness, "open", (...args: Parameters<typeof open>) => {
      const { models } = args[1];
      guardedModels = typeof models === "function" ? models() : models;
      return open(...args);
    });
    const fx = await fixture(t, () => ({ text: "Unused" }), {
      autoClassifyFaux: false, extraProviders: [PRICED_PROVIDER],
    });
    openMock.mock.restore();
    assert.ok(guardedModels);
    const { models } = fx.host;
    const model = models.models.getModel(pricedModel.provider, pricedModel.modelId);
    const provider = models.models.getProvider(pricedModel.provider);
    assert.ok(model && provider);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const transmitted: unknown[] = [];
    const transport = fauxProvider({ provider: provider.id, api: model.api });
    transport.appendResponses([async (request, options, _state, requestModel) => {
      const payload = { messages: request.messages };
      const replacement = await options?.onPayload?.(payload, requestModel);
      transmitted.push(replacement ?? payload);
      return fauxAssistantMessage("Sent");
    }]);
    models.models.setProvider({ ...provider, streamSimple: transport.provider.streamSimple });

    const request: { messages: Message[] } = {
      messages: [{ role: "user", content: "Private prompt", timestamp: Date.now() }],
    };
    const options = {
      async onPayload(payload: unknown) {
        entered.resolve();
        await release.promise;
        return payload;
      },
    };
    const events: string[] = [];
    const result = method === "completeSimple" ? guardedModels.completeSimple(model, request, options) : (async () => {
      const stream = guardedModels.streamSimple(model, request, options);
      for await (const event of stream) events.push(event.type);
      return stream.result();
    })();

    try {
      await Promise.race([entered.promise, result.then(() => assert.fail("Request finished before entering onPayload"))]);
      await models.updateCatalogModel(pricedModel.provider, pricedModel.modelId, { privacyTierOverride: "public" });
    } finally {
      release.resolve();
    }
    const denial = await result;
    assert.equal(denial.stopReason, "error");
    assert.match(denial.errorMessage ?? "", /^\[model_denied:under_tier_model\]/);
    assert.deepEqual(transmitted, []);
    if (method === "streamSimple") assert.deepEqual(events, ["error"]);
  });
}

for (const change of ["catalog downgrade", "provider disable"] as const) {
  test(`a mid-turn ${change} blocks the next provider request after a tool runs`, TIMEOUT, async (t) => {
    const calls: ScriptedModelCallContext[] = [];
    const fx = await fixture(t, async (ctx) => {
      calls.push(ctx);
      if (calls.length !== 1) return { text: "Unexpected second provider request" };
      if (change === "catalog downgrade") {
        await fx.host.models.updateCatalogModel(pricedModel.provider, pricedModel.modelId, { privacyTierOverride: "public" });
      } else {
        await fx.host.models.configureProvider(pricedModel.provider, { enabled: false });
      }
      return { toolCalls: [tool("read", { path: path.join(fx.cwd, "private.txt") })] };
    }, { autoClassifyFaux: false, extraProviders: [PRICED_PROVIDER] });
    fs.writeFileSync(path.join(fx.cwd, "private.txt"), "private tool result");
    const chat = await fx.host.createChat({ privacyTier: "private" });
    const turn = await fx.host.sendChatMessage(chat.chatRef, { content: "Read the file", wait: true });
    const code = change === "catalog downgrade" ? "under_tier_model" : "provider_disabled";
    assert.equal(turn.ok, false);
    assert.match(turn.error ?? "", new RegExp(`^\\[model_denied:${code}\\]`));
    const { messages } = await fx.host.listChatEntries(chat.chatRef);
    const read = messages.find((message) => message.kind === "tool_result" && message.toolName === "read");
    assert.ok(read?.text.includes("private tool result"));
    assert.equal(outcome(fx.host, `chat-turn:${turn.turnRef}`).firstPassAccepted, false);
    assert.equal(calls.length, 1);
    assert.partialDeepStrictEqual(fx.host.ledger.listEvents({ type: "model.denied" }).at(-1), {
      data: { scope: chat.chatRef, code, requiredTier: "private" },
    });
  });
}

for (const http of [false, true]) {
  test(`task creation via ${http ? "HTTP" : "the host"} uses the draft tier for confirmation and lead selection`, TIMEOUT, async (t) => {
    const leadProviders: (string | undefined)[] = [];
    const fx = await fixture(t, (ctx) => {
      if (roleOf(ctx) === "lead") leadProviders.push(ctx.provider);
      return { text: "Done" };
    }, { autoClassifyFaux: false, extraProviders: [PUBLIC_PROVIDER, PRICED_PROVIDER] }, http);
    const project = await emptyProject(fx, "Public draft project", { privacyTier: "public" });
    const privateRef = fx.host.ledger.registerRef({
      ref: mintRef("artifact"), scope: project.projectRef, privacyTier: "private",
    }).ref;
    const create = (input: Parameters<NeulHost["createTask"]>[0], status: number) => http
      ? fx.request<Awaited<ReturnType<NeulHost["createTask"]>>>("POST", "/api/tasks", input, status)
      : fx.host.createTask(input);

    for (const draft of [{ contentTier: "private" as const }, { referencedRefs: [privateRef] }]) {
      const chat = await fx.host.createChat({ privacyTier: "public" });
      const readiness = await fx.host.getProjectReadiness(project.projectRef, { ...draft, chatRef: chat.chatRef });
      assert.equal(readiness.effectiveTier, "private");
      assert.deepEqual(readiness.model.modelRef, pricedModel);
      const input = {
        projectRef: project.projectRef, title: "Private draft", prompt: "Start", originKind: "chat" as const,
        originChatRef: chat.chatRef, wait: true, ...draft,
      };
      assert.partialDeepStrictEqual(await create(input, 200), {
        kind: "confirmation_required", reason: "tier_escalation", currentTier: "public", targetTier: "private",
      });
      assert.equal(fx.host.getChat(chat.chatRef)?.privacyTier, "public");
      const task = await create({ ...input, confirmTierEscalation: true }, 201);
      assert.equal(task.kind, "created");
      assert.equal(task.task.privacyTier, "private");
      assert.equal(fx.host.getChat(chat.chatRef)?.privacyTier, "private");
    }
    assert.deepEqual(leadProviders, [pricedModel.provider, pricedModel.provider]);
    const input = { projectRef: project.projectRef, title: "Invalid", prompt: "Start", referencedRefs: ["artifact:invalid"] };
    if (http) {
      await fx.request("POST", "/api/tasks", input, 400);
      await fx.request("POST", "/api/tasks", { ...input, referencedRefs: [], contentTier: 42 }, 400);
    } else {
      await assert.rejects(fx.host.createTask(input), /canonical refs/);
    }
  });
}

for (const http of [false, true]) {
  test(`principal outcomes count each chat turn and ${http ? "HTTP command" : "command"} once`, TIMEOUT, async (t) => {
    const fx = await fixture(t, () => ({ text: "Same length reply" }), {}, http);
    const chat = await fx.host.createChat({ privacyTier: "public" });
    const samples: RoleOutcomeRecord[] = [];
    for (let i = 1; i <= 2; i++) {
      const turn = await fx.host.sendChatMessage(chat.chatRef, { content: `Chat input ${i}`, wait: true });
      assert.equal(turn.ok, true, turn.error);
      samples.push(outcome(fx.host, `chat-turn:${turn.turnRef}`));
    }
    for (let i = 1; i <= 2; i++) {
      const input = { id: `principal-${i}`, scope: chat.chatRef, type: "message", payload: `Command input ${i}` };
      const submit = () => http
        ? fx.request<Awaited<ReturnType<NeulHost["submitCommand"]>>>("POST", "/commands", input)
        : fx.host.submitCommand(input);
      assert.equal((await submit()).command.status, "completed");
      assert.equal((await submit()).deduplicated, true);
      samples.push(outcome(fx.host, commandKey(input)));
    }
    assert.ok(samples[0]!.outputTokens > 0);
    for (const sample of samples) {
      assert.partialDeepStrictEqual(sample, {
        role: "principal", scopeRef: chat.chatRef, taskRef: null, privacyTier: "public",
        firstPassAccepted: true, outputTokens: samples[0]!.outputTokens,
      });
    }
    const [summary] = fx.host.models.getRoleOutcomeSummaries({ role: "principal" });
    assert.partialDeepStrictEqual(summary, {
      sampleCount: 4, firstPassAcceptedCount: 4,
      totalUnpricedTokens: samples.reduce((tokens, sample) => tokens + sample.unpricedTokens, 0),
    });
  });
}

test("a raised chat keeps its public model for the rest of an admitted tool loop", TIMEOUT, async (t) => {
  let chatRef: string;
  const providers: (string | undefined)[] = [];
  const fx = await fixture(t, async (ctx) => {
    providers.push(ctx.provider);
    if (lastMessage(ctx).message.role === "toolResult") return { text: "Done" };
    await fx.host.raiseChatPrivacyTier(chatRef, "private");
    return { toolCalls: [tool("read", { path: path.join(fx.cwd, "public.txt") })] };
  }, { autoClassifyFaux: false, extraProviders: [PUBLIC_PROVIDER] });
  fs.writeFileSync(path.join(fx.cwd, "public.txt"), "Public text");
  chatRef = (await fx.host.createChat({ privacyTier: "public" })).chatRef;
  const turn = await fx.host.sendChatMessage(chatRef, { content: "Read", wait: true });
  assert.equal(turn.ok, true, turn.error);
  assert.equal(fx.host.getChat(chatRef)?.privacyTier, "private");
  assert.deepEqual(providers, [publicModel.provider, publicModel.provider]);
});

test("refuses delivering a private question answer to a lower-tier pinned turn and resumes on pause + answer", TIMEOUT, async (t) => {
  const answer = "TOP_SECRET_42";
  const calls: ScriptedModelCallContext[] = [];
  const fx = await fixture(t, (ctx) => {
    calls.push(ctx);
    if (roleOf(ctx) === "lead" && ctx.provider === publicModel.provider && lastMessage(ctx).message.role === "user") {
      return { toolCalls: [tool("ask_owner", { question: "Which value should I use?" })] };
    }
    return { text: "Done" };
  }, { autoClassifyFaux: false, extraProviders: [PUBLIC_PROVIDER, PRICED_PROVIDER] });
  fx.host.models.updateDefaults({ defaultModel: publicModel });
  const project = await emptyProject(fx, "Question boundary", { privacyTier: "public" });
  const created = await fx.host.createTask({ projectRef: project.projectRef, title: "Ask", prompt: "Ask the owner", autoStart: false });
  assert.equal(created.kind, "created");
  const { taskRef } = created.task;
  const run = fx.host.startTask(taskRef);
  try {
    const decision = await until(() => fx.host.ledger.listDecisions({ commandScope: taskRef, status: "open" })
      .find(({ kind }) => kind === "question"), "the lead to ask the owner");
    assert.equal(fx.host.getTask(taskRef)?.status, "waiting_owner");
    assert.partialDeepStrictEqual(decision.details, { conversationId: fx.host.getTask(taskRef)?.conversationId });
    const privateRef = fx.host.ledger.registerRef({
      ref: mintRef("artifact"), scope: taskRef, privacyTier: "private",
    }).ref;
    await assert.rejects(fx.host.resolveDecision(decision.ref, { action: "answer", answer: `Use ${privateRef}.` }),
      { status: 409, code: "privacy_tier_conflict" });
    assert.equal(fx.host.ledger.getDecision(decision.ref)?.status, "open");

    fx.host.models.updateDefaults({ defaultModel: null });
    await fx.host.raiseTaskPrivacyTier(taskRef, "private");
    await assert.rejects(fx.host.resolveDecision(decision.ref, { action: "answer", answer }),
      { status: 409, code: "privacy_tier_conflict" });
    assert.equal(fx.host.ledger.getDecision(decision.ref)?.status, "open");

    assert.equal((await fx.host.pauseTask(taskRef)).status, "paused");
    const queuedMessage = "Queued instruction X";
    const queued = await fx.host.instructTask(taskRef, { mode: "queue", message: queuedMessage });
    assert.ok(queued.ok && queued.instruction);
    assert.equal(queued.instruction.status, "queued");
    const resolved = await fx.host.resolveDecision(decision.ref, { action: "answer", answer });
    assert.equal(resolved.decision.status, "resolved");
    await fx.host.waitForTaskIdle(taskRef);
    assert.equal(fx.host.getTask(taskRef)?.status, "completed");
    assert.ok(fx.host.getTaskActivity(taskRef).some(({ kind, message }) => kind === "question_answered" && message === answer));
    const resumed = calls.find((ctx) => ctx.provider === pricedModel.provider && lastMessage(ctx).text.includes(answer));
    assert.ok(resumed);
    assert.ok(lastMessage(resumed).text.includes(queuedMessage));
    assert.equal(fx.host.ledger.getInstruction(queued.instruction.instructionRef)?.status, "completed");
    const publicCalls = calls.filter((ctx) => ctx.provider === publicModel.provider);
    assert.ok(publicCalls.length > 0);
    for (const ctx of publicCalls) assert.doesNotMatch(JSON.stringify(ctx.messages), /TOP_SECRET_42/);
  } finally {
    if (fx.host.getTask(taskRef)?.status === "waiting_owner") await fx.host.pauseTask(taskRef);
    await run;
  }
});

for (const boundary of ["before admission", "during commit", "during merge"] as const) {
  test(`manual integrate_impl withholds results after a tier raise ${boundary}`, TIMEOUT, async (t) => {
    const ready = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let workerRef: string;
    let taskRef: string;
    const fx = await fixture(t, async (ctx) => {
      const { message, text } = lastMessage(ctx);
      const role = roleOf(ctx);
      if (role === "impl") {
        if (message.role !== "user") return { text: "Implemented" };
        const content = text.includes("Write alpha") ? "alpha\n" : "beta\n";
        return { toolCalls: [tool("write", { path: "app.txt", content })] };
      }
      if (role !== "lead") return { text: "Done" };
      if (message.role === "user") {
        return { toolCalls: [tool("delegate", {
          units: [{ role: "impl", instruction: "Write alpha" }, { role: "impl", instruction: "Write beta" }],
        })] };
      }
      if (message.role === "toolResult" && message.toolName === "delegate") {
        const pending = fx.host.listWorkersForTask(taskRef).find(({ integrationStatus }) => integrationStatus === "not_integrated");
        assert.ok(pending?.worktreePath);
        assert.equal(pending.status, "answered");
        assert.equal(ctx.provider, publicModel.provider);
        workerRef = pending.workerRef;
        // Leave a new change in the retained checkout that an admitted manual integration would commit.
        fs.writeFileSync(path.join(pending.worktreePath, "pending.txt"), "uncommitted\n");
        ready.resolve();
        await release.promise;
        return { toolCalls: [tool("integrate_impl", { workerRef })] };
      }
      return { text: "Done" };
    }, { autoClassifyFaux: false, extraProviders: [PUBLIC_PROVIDER, PRICED_PROVIDER] });
    fx.host.models.updateDefaults({ defaultModel: publicModel });
    const project = await gitProject(fx, "Manual integration boundary", { privacyTier: "public" });
    const created = await fx.host.createTask({ projectRef: project.projectRef, title: "Integrate", prompt: "Delegate", autoStart: false });
    assert.equal(created.kind, "created");
    taskRef = created.task.taskRef;
    const run = fx.host.startTask(taskRef);
    try {
      await Promise.race([ready.promise, run.then(() => assert.fail("Lead did not reach manual integration"))]);
      const task = fx.host.getTask(taskRef)!;
      if (boundary === "before admission") {
        await fx.host.raiseTaskPrivacyTier(taskRef, "private");
      } else if (boundary === "during commit") {
        const commit = fx.host.projects.commitWorktreeChanges.bind(fx.host.projects);
        t.mock.method(fx.host.projects, "commitWorktreeChanges", async (...args: Parameters<typeof commit>) => {
          const result = await commit(...args);
          if (args[0].worktreePath !== task.worktreePath) await fx.host.raiseTaskPrivacyTier(taskRef, "private");
          return result;
        });
      } else {
        t.mock.method(fx.host.projects, "integrateImplCommit", async () => {
          await fx.host.raiseTaskPrivacyTier(taskRef, "private");
          return { integrated: true, mergedCommit: task.headCommit, conflictingFiles: [], summary: "PRIVATE MERGE RESULT" };
        });
      }
      const worker = fx.host.ledger.getWorkerSession(workerRef!)!;
      release.resolve();
      await run;
      const { messages } = await fx.host.listTaskEntries(taskRef);
      const result = messages.find((message) => message.kind === "tool_result" && message.toolName === "integrate_impl");
      assert.match(result?.text ?? "", /task or worker requires private while this lead turn is pinned at public/);
      assert.doesNotMatch(result?.text ?? "", /conflictingFiles|mergedCommit|PRIVATE MERGE RESULT/);
      assert.partialDeepStrictEqual(fx.host.ledger.getWorkerSession(worker.workerRef), {
        integrationStatus: boundary === "during merge" ? "integrated" : "not_integrated",
        ...(boundary === "before admission" ? { headCommit: worker.headCommit } : {}),
      });
      assert.equal(fx.host.getTask(taskRef)?.headCommit, task.headCommit);
      if (boundary === "during merge") assert.match(result?.text ?? "", /Integration result withheld/);
    } finally {
      release.resolve();
      await run;
    }
  });
}

test("dispatch stores admission tiers separately and migrates legacy wrapped payloads", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "neul-stage4a-admission-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, "neul.db");
  const scope = mintRef("chat");
  // A caller can legitimately send an object with the same keys as the old wrapper.
  const payload = { input: { text: "Original input" }, privacyTier: "private" };
  const input = { scope, ref: scope, id: "new", type: "input", payload, expectedVersion: null };
  let ledger = Ledger.open(dbPath);
  try {
    ledger.recordCommand(input);
    ledger.markDispatched(scope, input.id, scope, undefined, "public");
    const retry = ledger.recordCommand(input);
    assert.equal(retry.outcome, "deduplicated");
    assert.equal(retry.command.payloadHash, hashPayload(payload));
    assert.deepEqual(ledger.getCommand(scope, input.id)?.payload, payload);
    assert.equal(ledger.getCommandAdmissionTier(scope, input.id), "public");
    ledger.recordCommand({ ...input, id: "legacy" });
    ledger.markDispatched(scope, "legacy", scope);
  } finally {
    ledger.close();
  }

  const db = new DatabaseSync(dbPath);
  try {
    db.exec("ALTER TABLE commands DROP COLUMN admission_tier");
    db.prepare("UPDATE commands SET payload = ? WHERE id = 'legacy'")
      .run(canonicalJson({ input: payload, privacyTier: "public" }));
  } finally {
    db.close();
  }

  ledger = Ledger.open(dbPath);
  try {
    for (const id of ["new", "legacy"]) {
      const cmd = ledger.getCommand(scope, id)!;
      assert.deepEqual(cmd.payload, payload);
      assert.equal(hashPayload(cmd.payload), cmd.payloadHash);
    }
    assert.equal(ledger.getCommandAdmissionTier(scope, "legacy"), "public");
    assert.equal(ledger.getCommandAdmissionTier(scope, "new"), null);
    ledger.markDispatched(scope, "new", scope, undefined, "public");
  } finally {
    ledger.close();
  }
  ledger = Ledger.open(dbPath);
  try {
    assert.equal(ledger.getCommandAdmissionTier(scope, "new"), "public");
    assert.deepEqual(ledger.getCommand(scope, "new")?.payload, payload);
  } finally {
    ledger.close();
  }
});

test("a raised shell job and its artifact are private and its update stays out of a pinned public turn", TIMEOUT, async (t) => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const fx = await fixture(t, async (ctx) => {
    if (roleOf(ctx) !== "lead") return { text: "Done" };
    if (lastMessage(ctx).message.role === "user") {
      return { toolCalls: [tool("bash", {
        command: "while [ ! -f release-shell ]; do sleep 0.05; done; printf 'private shell output'",
        background: true,
      })] };
    }
    entered.resolve();
    await release.promise;
    return { text: "Done" };
  }, { autoClassifyFaux: false, extraProviders: [PUBLIC_PROVIDER, PRICED_PROVIDER] });
  fx.host.models.updateDefaults({ defaultModel: publicModel });
  const project = await emptyProject(fx, "Shell tier", { privacyTier: "public" });
  const created = await fx.host.createTask({ projectRef: project.projectRef, title: "Shell tier", prompt: "Run shell", autoStart: false });
  assert.equal(created.kind, "created");
  const taskRef = created.task.taskRef;
  const run = fx.host.startTask(taskRef);
  try {
    await Promise.race([entered.promise, run.then(() => assert.fail("Lead did not reach the shell result"))]);
    const [running] = fx.host.ledger.listJobs({ scopeRef: taskRef, kind: "shell" });
    assert.ok(running?.cwd);
    assert.partialDeepStrictEqual(running, { status: "running", privacyTier: "public" });
    await fx.host.raiseTaskPrivacyTier(taskRef, "private");
    assert.equal(fx.host.getJob(running.jobRef)?.privacyTier, "private");
    fs.writeFileSync(path.join(running.cwd, "release-shell"), "");
    const job = await until(() => {
      const latest = fx.host.getJob(running.jobRef);
      return latest?.delivered ? latest : undefined;
    }, "settled job delivery");
    assert.equal(job.status, "completed");
    assert.ok(job.artifactRef);
    for (const ref of [job.jobRef, job.artifactRef]) {
      assert.throws(() => fx.host.resolveRef(ref, { scope: taskRef, privacyTier: "public" }), { reason: "privacy_tier" });
      assert.equal(fx.host.resolveRef(ref, { scope: taskRef, privacyTier: "private" }).privacyTier, "private");
    }
    assert.match(JSON.stringify(fx.host.resolveRef(job.artifactRef, { scope: taskRef, privacyTier: "private" })), /private shell output/);
    const { messages } = await fx.host.listTaskEntries(taskRef);
    assert.equal(messages.some(({ kind }) => kind === "job_update"), false);
    const notification = fx.host.ledger.getNotificationByEntity("job_update", job.jobRef);
    assert.match(notification?.body ?? "", /private context/);
  } finally {
    release.resolve();
    await run;
  }
});

test("a foreground shell call whose task is raised mid-run withholds its output from the pinned public turn", TIMEOUT, async (t) => {
  const SECRET = "FOREGROUND_SHELL_SECRET";
  const writes = t.mock.method(ArtifactStore.prototype, "write");
  let started = "";
  let released = "";
  const toolResults: string[] = [];
  const fx = await fixture(t, (ctx) => {
    if (roleOf(ctx) !== "lead") return { text: "Done" };
    if (lastMessage(ctx).message.role === "user") {
      // The secret exists only in the output, never in the command; over the 8 KiB inline limit, so the full output also
      // lands in an artifact.
      return { toolCalls: [tool("bash", {
        command: `touch '${started}'; while [ ! -f '${released}' ]; do sleep 0.05; done; ` +
          `printf 'FOREGROUND_%s\\n' SHELL_SECRET; head -c 20000 /dev/zero | tr '\\0' x; printf '\\nFOREGROUND_%s\\n' SHELL_SECRET`,
      })] };
    }
    for (const message of ctx.messages as readonly Message[]) {
      if (message.role === "toolResult") toolResults.push(contentText(message.content));
    }
    return { text: "Done" };
  }, { autoClassifyFaux: false, extraProviders: [PUBLIC_PROVIDER, PRICED_PROVIDER] });
  started = path.join(fx.root, "shell-started");
  released = path.join(fx.root, "shell-released");
  fx.host.models.updateDefaults({ defaultModel: publicModel });
  const project = await emptyProject(fx, "Foreground shell tier", { privacyTier: "public" });
  const created = await fx.host.createTask({ projectRef: project.projectRef, title: "Foreground shell", prompt: "Run shell", autoStart: false });
  assert.equal(created.kind, "created");
  const taskRef = created.task.taskRef;
  const run = fx.host.startTask(taskRef);
  try {
    await until(() => fs.existsSync(started), "the foreground shell command to start");
    // The raise must not wait for the running command.
    assert.equal((await fx.host.raiseTaskPrivacyTier(taskRef, "private")).privacyTier, "private");
  } finally {
    fs.writeFileSync(released, "");
    await run;
  }

  assert.equal(toolResults.length, 1);
  assert.match(toolResults[0]!, /Shell output withheld/);
  assert.doesNotMatch(toolResults[0]!, new RegExp(SECRET));
  assert.doesNotMatch(toolResults[0]!, /artifact:/);
  const stored = writes.mock.calls.filter((call) => String(call.arguments[0].content).includes(SECRET));
  assert.ok(stored.length > 0, "the full output is still kept");
  for (const call of stored) assert.equal(call.arguments[0].privacyTier, "private");
  const { messages } = await fx.host.listTaskEntries(taskRef);
  assert.doesNotMatch(JSON.stringify(messages), new RegExp(SECRET));
  assert.doesNotMatch(JSON.stringify(fx.host.ledger.listEvents({ limit: 10_000 })), new RegExp(SECRET));
});

test("chat tier raises reclassify attached job artifacts and late attachments, including after restart", TIMEOUT, async (t) => {
  const fx = await fixture(t, () => ({ text: "Done" }));
  const { chatRef } = await fx.host.createChat({ privacyTier: "public" });
  const ledger = fx.host.ledger;
  const artifacts = new ArtifactStore(path.join(fx.root, "test-artifacts"), ledger);
  const write = () => artifacts.write({ scope: chatRef, privacyTier: "public", content: "output" }).ref;
  const attached = write();
  const late = write();
  const fixedOutput = write();
  const worker = ledger.getOrCreateWorkerSession({ scope: chatRef, role: "researcher", privacyTier: "public", tierFixed: true });
  const create = (workerRef?: string) =>
    ledger.createJob({ scopeRef: chatRef, kind: "shell", label: "Job", privacyTier: "public", workerRef }).jobRef;
  const completed = create();
  const running = create();
  const fixed = create(worker.workerRef);
  ledger.updateJob(completed, { artifactRef: attached, status: "completed" });
  ledger.updateJob(fixed, { artifactRef: fixedOutput, status: "completed" });
  ledger.raiseChatPrivacyTier(chatRef, "private");
  assert.equal(ledger.getJob(running)?.privacyTier, "private");
  ledger.updateJob(running, { artifactRef: late, status: "completed" });
  await fx.restart();
  for (const ref of [completed, running, attached, late]) {
    assert.equal(fx.host.ledger.getRefRecord(ref)?.privacyTier, "private", ref);
  }
  assert.equal(fx.host.getJob(fixed)?.privacyTier, "public");
  assert.equal(fx.host.ledger.getRefRecord(fixedOutput)?.privacyTier, "public");
});

test("failed and cancelled lead runs persist their usage and terminal verdict", TIMEOUT, async (t) => {
  const consumed = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const fx = await fixture(t, async (ctx) => {
    if (lastMessage(ctx).message.role === "user") {
      return { toolCalls: [tool("read", { path: path.join(fx.cwd, "usage.txt") })] };
    }
    const cancelling = (ctx.messages as readonly Message[]).some(
      (message) => message.role === "user" && contentText(message.content).includes("Cancel this run"),
    );
    if (!cancelling) throw new Error("Lead model failed after a tool call");
    consumed.resolve();
    await release.promise;
    return { text: "Done" };
  }, { autoClassifyFaux: false, extraProviders: [PRICED_PROVIDER] });
  fs.writeFileSync(path.join(fx.cwd, "usage.txt"), "Usage fixture");
  const project = await emptyProject(fx, "Lead outcomes");
  const create = async (title: string, prompt: string) => {
    const result = await fx.host.createTask({ projectRef: project.projectRef, title, prompt, autoStart: false });
    assert.equal(result.kind, "created");
    return result.task.taskRef;
  };
  const failed = await create("Failure", "Fail this run");
  assert.equal((await fx.host.startTask(failed)).status, "failed");
  const cancelled = await create("Cancellation", "Cancel this run");
  const run = fx.host.startTask(cancelled);
  try {
    await Promise.race([consumed.promise, run.then(() => assert.fail("Lead did not consume tokens"))]);
    const cancellation = fx.host.cancelTask(cancelled);
    await until(() => fx.host.getTask(cancelled)?.status === "cancelled", "cancellation");
    release.resolve();
    assert.equal((await cancellation).status, "cancelled");
  } finally {
    release.resolve();
    await run;
  }
  const queued = await create("Queued", "Never started");
  await fx.host.cancelTask(queued);
  assert.deepEqual(fx.host.models.listRoleOutcomes({ taskRef: queued, role: "lead" }), []);

  const samples = [failed, cancelled].map((taskRef) => {
    const sample = outcome(fx.host, `task-lead:${taskRef}`);
    assert.partialDeepStrictEqual(sample, { role: "lead", ...pricedModel, taskRef, firstPassAccepted: false, checkOutcome: "unchecked" });
    assert.ok(sample.inputTokens > 0 && sample.outputTokens > 0);
    assert.ok(sample.costUsd !== null && sample.costUsd > 0);
    return sample;
  });
  await fx.restart();
  for (const sample of samples) assert.deepEqual(outcome(fx.host, sample.sampleKey), sample);
});

test("a lead outcome goes to the model that last ran, never to one denied before its first request", TIMEOUT, async (t) => {
  const calls: ScriptedModelCallContext[] = [];
  const fx = await fixture(t, (ctx) => {
    calls.push(ctx);
    if (roleOf(ctx) === "lead" && lastMessage(ctx).message.role === "user") {
      return { toolCalls: [tool("ask_owner", { question: "Which value should I use?" })] };
    }
    return { text: "Done" };
  }, { autoClassifyFaux: false, extraProviders: [PUBLIC_PROVIDER, PRICED_PROVIDER] });
  const { models } = fx.host;
  models.updateDefaults({ defaultModel: publicModel });
  const project = await emptyProject(fx, "Phantom lead outcome", { privacyTier: "public" });
  const created = await fx.host.createTask({ projectRef: project.projectRef, title: "Ask", prompt: "Ask the owner", autoStart: false });
  assert.equal(created.kind, "created");
  const { taskRef } = created.task;

  // Turn 1 runs on model A (public) and pauses on the owner's question.
  const run = fx.host.startTask(taskRef);
  await until(() => fx.host.ledger.listDecisions({ commandScope: taskRef, status: "open" })
    .find(({ kind }) => kind === "question"), "the lead to ask the owner");
  assert.equal((await fx.host.pauseTask(taskRef)).status, "paused");
  await run;
  assert.ok(calls.some((ctx) => ctx.provider === publicModel.provider), "model A ran");
  const lead = fx.host.ledger.getWorkerSession(fx.host.getTask(taskRef)!.workerSessionRef!)!;
  assert.partialDeepStrictEqual(lead, { modelProvider: publicModel.provider, modelId: publicModel.modelId });

  // The task is raised, so the resume selects model B (private); B is downgraded right after the lead is configured
  // with it, so the resumed turn is denied before any request reaches B.
  models.updateDefaults({ defaultModel: null });
  await fx.host.raiseTaskPrivacyTier(taskRef, "private");
  const host = fx.host as unknown as { getConversationForScope(ref: string): Promise<Conversation | undefined> };
  const leadConv = await host.getConversationForScope(taskRef);
  assert.ok(leadConv);
  assert.equal(leadConv.id, lead.conversationId);
  const { configure } = leadConv;
  const downgrade = t.mock.method(Object.getPrototypeOf(leadConv) as typeof leadConv, "configure", async function (
    this: Conversation, ...args: Parameters<typeof configure>
  ) {
    const result = await configure.apply(this, args);
    if (this.id === leadConv.id) {
      await models.updateCatalogModel(pricedModel.provider, pricedModel.modelId, { privacyTierOverride: "public" });
    }
    return result;
  });
  try {
    await fx.host.resumeTask(taskRef, { wait: true }).catch(() => undefined);
    await fx.host.waitForTaskIdle(taskRef);
  } finally {
    downgrade.mock.restore();
  }
  assert.ok(downgrade.mock.callCount() > 0);
  assert.ok(fx.host.ledger.listEvents({ type: "model.denied", ref: taskRef }).length > 0, "the resumed turn was denied");
  assert.ok(!calls.some((ctx) => ctx.provider === pricedModel.provider), "model B never ran");
  assert.partialDeepStrictEqual(fx.host.ledger.getWorkerSession(lead.workerRef), {
    modelProvider: pricedModel.provider, modelId: pricedModel.modelId,
  }, "model B is the lead's saved model");

  // The task settles: its verdict and usage belong to model A, and model B gets no phantom sample.
  assert.equal((await fx.host.cancelTask(taskRef)).status, "cancelled");
  const sample = outcome(fx.host, `task-lead:${taskRef}`);
  assert.partialDeepStrictEqual(sample, { role: "lead", ...publicModel, taskRef, firstPassAccepted: false, checkOutcome: "unchecked" });
  assert.ok(sample.inputTokens > 0 && sample.outputTokens > 0, "model A's usage is on its verdict sample");
  const leadSamples = models.listRoleOutcomes({ taskRef, role: "lead" });
  assert.deepEqual(leadSamples.map(({ provider, modelId }) => label({ provider, modelId })), [label(publicModel)]);
  assert.ok(!leadSamples.some(({ provider }) => provider === pricedModel.provider), "no phantom outcome for model B");
  assert.partialDeepStrictEqual(models.getRoleOutcomeSummaries({ role: "lead" }), [
    { role: "lead", ...publicModel, sampleCount: 1, firstPassSamples: 1, firstPassAcceptedCount: 0 },
  ]);
});

test("a lead verdict goes to the last model that ran even when its saved model ran earlier", TIMEOUT, async (t) => {
  const calls: ScriptedModelCallContext[] = [];
  const fx = await fixture(t, (ctx) => {
    calls.push(ctx);
    if (roleOf(ctx) === "lead" && lastMessage(ctx).message.role === "user") {
      return { toolCalls: [tool("ask_owner", { question: `Which value for ${ctx.provider}?` })] };
    }
    return { text: "Done" };
  }, { autoClassifyFaux: false, extraProviders: [PUBLIC_PROVIDER, PRICED_PROVIDER] });
  const { models } = fx.host;
  const project = await emptyProject(fx, "Switched lead outcome", { privacyTier: "public" });
  const created = await fx.host.createTask({ projectRef: project.projectRef, title: "Ask", prompt: "Ask the owner", autoStart: false });
  assert.equal(created.kind, "created");
  const { taskRef } = created.task;
  const runUntilQuestion = async (start: () => Promise<unknown>, provider: string) => {
    const run = start();
    await until(() => calls.some((ctx) => ctx.provider === provider) &&
      fx.host.ledger.listDecisions({ commandScope: taskRef, status: "open" }).some(({ kind }) => kind === "question"),
    `the lead to ask the owner on ${provider}`);
    assert.equal((await fx.host.pauseTask(taskRef)).status, "paused");
    await run;
  };

  // Model A runs the first turn, then model B the resumed one.
  models.updateDefaults({ defaultModel: publicModel });
  await runUntilQuestion(() => fx.host.startTask(taskRef), publicModel.provider);
  models.updateDefaults({ defaultModel: pricedModel });
  await runUntilQuestion(() => fx.host.resumeTask(taskRef, { wait: true }).catch(() => undefined), pricedModel.provider);
  const lead = fx.host.ledger.getWorkerSession(fx.host.getTask(taskRef)!.workerSessionRef!)!;
  // A switch back to A was configured and then denied before its first request: A is saved but did not run last.
  fx.host.ledger.updateWorkerSession(lead.workerRef, { modelProvider: publicModel.provider, modelId: publicModel.modelId });

  assert.equal((await fx.host.cancelTask(taskRef)).status, "cancelled");
  const verdict = outcome(fx.host, `task-lead:${taskRef}`);
  assert.partialDeepStrictEqual(verdict, { role: "lead", ...pricedModel, taskRef, firstPassAccepted: false });
  assert.ok(verdict.inputTokens > 0, "model B's usage is on the verdict sample");
  const earlier = models.listRoleOutcomes({ taskRef, role: "lead" }).find(({ provider }) => provider === publicModel.provider);
  assert.ok(earlier, "model A's earlier usage keeps its own sample");
  assert.equal(earlier.firstPassAccepted, null);
  assert.ok(earlier.inputTokens > 0);
});

test("task tier raises reclassify non-fixed worker answer artifacts, including late attachments", TIMEOUT, async (t) => {
  const fx = await fixture(t, () => ({ text: "Done" }), { autoClassifyFaux: false, extraProviders: [PUBLIC_PROVIDER, PRICED_PROVIDER] });
  fx.host.models.updateDefaults({ defaultModel: publicModel });
  const project = await emptyProject(fx, "Answer tier", { privacyTier: "public" });
  const created = await fx.host.createTask({ projectRef: project.projectRef, title: "Answer tier", prompt: "Answer", autoStart: false });
  assert.equal(created.kind, "created");
  const taskRef = created.task.taskRef;
  const ledger = fx.host.ledger;
  const artifacts = new ArtifactStore(path.join(fx.root, "test-artifacts"), ledger);
  const write = () => artifacts.write({ scope: taskRef, privacyTier: "public", content: "long answer" }).ref;
  const session = (role: WorkerRole, tierFixed = false) =>
    ledger.getOrCreateWorkerSession({ scope: taskRef, role, privacyTier: "public", tierFixed }).workerRef;
  const impl = session("impl");
  const planner = session("planner");
  const researcher = session("researcher", true);
  const implAnswer = write();
  const researcherAnswer = write();
  // Written at the old tier before the raise, attached after it.
  const lateAnswer = write();
  ledger.updateWorkerSession(impl, { status: "answered", artifactRef: implAnswer });
  ledger.updateWorkerSession(researcher, { status: "answered", artifactRef: researcherAnswer });
  await fx.host.raiseTaskPrivacyTier(taskRef, "private");
  ledger.updateWorkerSession(planner, { status: "answered", artifactRef: lateAnswer });
  for (const ref of [implAnswer, lateAnswer]) {
    assert.equal(ledger.getRefRecord(ref)?.privacyTier, "private", ref);
    assert.throws(() => fx.host.resolveRef(ref, { scope: taskRef, privacyTier: "public" }), { reason: "privacy_tier" });
  }
  assert.equal(ledger.getWorkerSession(researcher)?.privacyTier, "public");
  assert.equal(ledger.getRefRecord(researcherAnswer)?.privacyTier, "public");
  assert.equal(fx.host.resolveRef(researcherAnswer, { scope: taskRef, privacyTier: "public" }).privacyTier, "public");
});

test("readiness blocks a missing default branch and a commitless clone but not a new empty project", TIMEOUT, async (t) => {
  const fx = await fixture(t, () => ({ text: "Unused" }), { autoClassifyFaux: false, extraProviders: [PUBLIC_PROVIDER] });
  fx.host.models.updateDefaults({ defaultModel: publicModel });
  const project = await gitProject(fx, "Branch readiness", { privacyTier: "public" });
  const before = await fx.host.getProjectReadiness(project.projectRef);
  assert.equal(before.canStartWork, true);
  assert.equal(before.source.status, "ok");
  fx.host.ledger.updateProject({ projectRef: project.projectRef, defaultBranch: "does-not-exist" });
  const after = await fx.host.getProjectReadiness(project.projectRef);
  assert.partialDeepStrictEqual(after.source, {
    status: "blocked", blocksWork: true, code: "missing_branch", settingsSection: "projects",
    summary: "Branch does-not-exist does not exist in the local project clone.",
  });
  assert.equal(after.canStartWork, false);

  // An imported clone without any commit (its default branch unborn) has nothing a task worktree can branch from.
  // Imports seed an initial commit into an empty remote's clone, so the unborn state is set up directly.
  const bare = path.join(fx.root, "unborn.git");
  await runGit(["init", "--bare", "--initial-branch=main", bare]);
  const cloned = await fx.host.registerProject({
    name: "Unborn readiness", sourceType: "git_url", sourceUri: `file://${bare}`, privacyTier: "public",
  });
  assert.equal(cloned.status, "ready");
  await runGit(["-C", cloned.repoPath, "update-ref", "-d", `refs/heads/${cloned.defaultBranch}`]);
  const ledgerPath = fx.host.ledger.path;
  await fx.host.close();
  const db = new DatabaseSync(ledgerPath);
  try {
    db.prepare("UPDATE projects SET head_commit = NULL WHERE ref = ?").run(cloned.projectRef);
  } finally {
    db.close();
  }
  await fx.restart();
  assert.equal(fx.host.ledger.getProject(cloned.projectRef)?.headCommit, null);
  const unborn = await fx.host.getProjectReadiness(cloned.projectRef);
  assert.partialDeepStrictEqual(unborn.source, {
    status: "blocked", blocksWork: true, code: "empty_repo", settingsSection: "projects",
    summary: `The repository has no commits on ${cloned.defaultBranch}; create an initial commit to start tasks.`,
  });
  assert.equal(unborn.canStartWork, false);

  // A new empty project starts from an initial empty commit.
  const empty = await emptyProject(fx, "Empty readiness", { privacyTier: "public" });
  assert.notEqual(empty.headCommit, null);
  const fresh = await fx.host.getProjectReadiness(empty.projectRef);
  assert.equal(fresh.source.status, "ok");
  assert.equal(fresh.canStartWork, true);
});

test("denial alternatives drop a candidate downgraded while a later availability check yields", TIMEOUT, async (t) => {
  const fx = await fixture(t, () => ({ text: "unused" }), {
    autoClassifyFaux: false,
    extraProviders: [
      { providerId: "fx-alpha", privacyTier: "private", models: [{ id: "alpha-1", reasoning: true }] },
      { providerId: "fx-beta", privacyTier: "private", models: [{ id: "beta-1", reasoning: true }] },
      { providerId: "fx-gamma", privacyTier: "public", models: [{ id: "gamma-1", reasoning: true }] },
    ],
  });
  const models = fx.host.models;
  let downgraded = false;
  models.setAvailabilityChecker(async (input) => {
    if (input.provider === "fx-beta" && !downgraded) {
      downgraded = true;
      await models.updateCatalogModel("fx-alpha", "alpha-1", { privacyTierOverride: "public" });
    }
    return { allowed: true };
  });
  const resolved = await models.resolveModelForTier("private", { provider: "fx-gamma", modelId: "gamma-1" });
  assert.ok(!resolved.ok);
  assert.equal(resolved.code, "under_tier_model");
  assert.ok(downgraded, "fx-beta availability check ran after fx-alpha was accepted");
  assert.deepEqual(resolved.alternatives.map(label), ["fx-beta/beta-1"]);
  assert.doesNotMatch(resolved.message, /fx-alpha/);
});

test("denial alternatives retry when a later credential lookup invalidates an earlier candidate", TIMEOUT, async (t) => {
  const fx = await fixture(t, () => ({ text: "unused" }), {
    autoClassifyFaux: false,
    extraProviders: [
      { providerId: "fx-alpha", privacyTier: "private", models: [{ id: "alpha-1", reasoning: true }] },
      { providerId: "fx-beta", privacyTier: "private", requiresApiKey: true, models: [{ id: "beta-1", reasoning: true }] },
      { providerId: "fx-gamma", privacyTier: "public", models: [{ id: "gamma-1", reasoning: true }] },
    ],
  });
  const models = fx.host.models;
  await models.configureProvider("fx-beta", { apiKey: "fixture-key" });
  const store = models.credentialStore;
  const read = store.read.bind(store);
  let betaReads = 0;
  t.mock.method(store, "read", async (provider: string) => {
    if (provider === "fx-beta" && ++betaReads === 2) {
      await models.updateCatalogModel("fx-alpha", "alpha-1", { privacyTierOverride: "public" });
    }
    return read(provider);
  });

  const resolved = await models.resolveModelForTier("private", { provider: "fx-gamma", modelId: "gamma-1" });

  assert.ok(!resolved.ok);
  assert.equal(resolved.code, "under_tier_model");
  assert.ok(betaReads > 2, "the second beta lookup ran during revalidation and triggered a retry");
  assert.deepEqual(resolved.alternatives.map(label), ["fx-beta/beta-1"]);
});

test("public reads are denied inside a private task's check worktree on a public project", TIMEOUT, async (t) => {
  const fx = await fixture(t, (ctx) => {
    const role = roleOf(ctx);
    const { message, text } = lastMessage(ctx);
    if (role === "impl") {
      return message.role === "user"
        ? { toolCalls: [tool("write", { path: "candidate.txt", content: "PRIVATE-CANDIDATE\n" })] }
        : { text: "impl done" };
    }
    if (role === "lead") {
      return message.role === "toolResult"
        ? { text: "Lead done" }
        : { toolCalls: [tool("delegate", { units: [{ role: "impl", instruction: "Write candidate.txt", label: "impl" }] })] };
    }
    if (message.role === "toolResult") return { text };
    return text.startsWith("{") ? { toolCalls: [JSON.parse(text)] } : { text: "ok" };
  });
  const release = path.join(fx.root, "release-check");
  const project = await gitProject(fx, "Public checks", {
    privacyTier: "public", checkCommand: `while [ ! -e '${release}' ]; do sleep 0.05; done`,
  });
  const origin = await fx.host.createChat({ privacyTier: "private" });
  const created = await fx.host.createTask({
    projectRef: project.projectRef, title: "Private check", prompt: "Implement", originKind: "chat", originChatRef: origin.chatRef,
  });
  assert.equal(created.kind, "created");
  const { taskRef } = created.task;
  assert.equal(created.task.privacyTier, "private");
  let checkDir: string | undefined;
  let jobRef: string | undefined;
  try {
    const job = await until(
      () => fx.host.listJobs({ scopeRef: taskRef, kind: "check" }).find((entry) => entry.status === "running" && entry.cwd),
      "the candidate check to start",
    );
    jobRef = job.jobRef;
    checkDir = job.cwd!;
    assert.match(path.basename(checkDir), /^check-/);
    const secretPath = path.join(checkDir, "candidate.txt");
    assert.equal(fs.readFileSync(secretPath, "utf8"), "PRIVATE-CANDIDATE\n");
    const chat = await fx.host.createChat({ privacyTier: "public" });
    const result = await fx.host.sendChatMessage(chat.chatRef, { content: JSON.stringify(tool("read", { path: secretPath })), wait: true });
    assert.equal(result.ok, true, result.error);
    assert.match(result.answerText ?? "", /privacy tier check failed/i);
    assert.doesNotMatch(result.answerText ?? "", /PRIVATE-CANDIDATE/);
  } finally {
    fs.writeFileSync(release, "");
    await fx.host.waitForTaskIdle(taskRef);
  }
  // The job settles only after its worktree is removed.
  await until(() => fx.host.ledger.getJob(jobRef!)?.status !== "running", "the candidate check to finish");
  assert.ok(!fs.existsSync(checkDir!), "the check worktree is removed once the check finishes");
});

test("restart records the principal outcome of a command that answered before the crash, exactly once", TIMEOUT, async (t) => {
  const fx = await fixture(t, () => ({ text: "Same length reply" }));
  const chat = await fx.host.createChat({ privacyTier: "public" });
  assert.equal((await fx.host.sendChatMessage(chat.chatRef, { content: "Earlier turn", wait: true })).ok, true);
  const input = { id: "recovered", scope: chat.chatRef, type: "message", payload: "Recovered command" };
  assert.equal((await fx.host.submitCommand(input)).command.status, "completed");
  assert.equal((await fx.host.sendChatMessage(chat.chatRef, { content: "Later turn", wait: true })).ok, true);
  const sampleKey = commandKey(input);
  const expected = outcome(fx.host, sampleKey);
  const sampleCount = fx.host.models.listRoleOutcomes().length;

  // The crash lands after the submission answered but before the command settled and its sample was recorded.
  const ledgerPath = fx.host.ledger.path;
  await fx.host.close();
  const db = new DatabaseSync(ledgerPath);
  try {
    db.prepare("UPDATE commands SET status = 'dispatched', result = NULL WHERE scope = ? AND id = ?").run(input.scope, input.id);
    db.prepare("DELETE FROM role_outcomes WHERE sample_key = ?").run(sampleKey);
  } finally {
    db.close();
  }
  await fx.restart();
  assert.equal(fx.host.ledger.getCommand(input.scope, input.id)?.status, "completed");
  assert.equal(fx.host.models.listRoleOutcomes().length, sampleCount);
  assert.partialDeepStrictEqual(outcome(fx.host, sampleKey), {
    role: "principal", provider: expected.provider, modelId: expected.modelId, scopeRef: chat.chatRef, taskRef: null,
    workerRef: expected.workerRef, privacyTier: "public", firstPassAccepted: true, costUsd: expected.costUsd,
    // Only the command's own answer: neither the earlier nor the later turn is counted.
    inputTokens: expected.inputTokens, outputTokens: expected.outputTokens, unpricedTokens: expected.unpricedTokens,
  });
});

test("readiness re-reads the origin tier after the local branch lookup yields", TIMEOUT, async (t) => {
  const fx = await fixture(t, () => ({ text: "Unused" }), { autoClassifyFaux: false, extraProviders: [PUBLIC_PROVIDER] });
  fx.host.models.updateDefaults({ roles: { lead: { model: publicModel } } });
  const project = await gitProject(fx, "Branch race", { privacyTier: "public" });
  const { chatRef: originChatRef } = await fx.host.createChat({ privacyTier: "public" });
  const getBranchHead = fx.host.projects.getBranchHead.bind(fx.host.projects);
  let raised = false;
  t.mock.method(fx.host.projects, "getBranchHead", async (...args: Parameters<typeof getBranchHead>) => {
    const head = await getBranchHead(...args);
    if (!raised) {
      raised = true;
      await fx.host.raiseChatPrivacyTier(originChatRef, "private");
    }
    return head;
  });
  const readiness = await fx.host.getProjectReadiness(project.projectRef, { originChatRef });
  assert.equal(raised, true);
  assert.partialDeepStrictEqual(readiness, {
    effectiveTier: "private",
    tierRaisedBy: "chat",
    canStartWork: false,
    source: { status: "ok" },
    model: { status: "blocked", code: "under_tier_model", modelRef: null },
  });
});

test("readiness revalidates the selected lead model after the local branch lookup yields", TIMEOUT, async (t) => {
  const fx = await fixture(t, () => ({ text: "Unused" }), { autoClassifyFaux: false, extraProviders: [PRICED_PROVIDER] });
  fx.host.models.updateDefaults({ roles: { lead: { model: pricedModel } } });
  const project = await gitProject(fx, "Model race", { privacyTier: "private" });
  const getBranchHead = fx.host.projects.getBranchHead.bind(fx.host.projects);
  let downgraded = false;
  t.mock.method(fx.host.projects, "getBranchHead", async (...args: Parameters<typeof getBranchHead>) => {
    const head = await getBranchHead(...args);
    if (!downgraded) {
      downgraded = true;
      await fx.host.models.updateCatalogModel(pricedModel.provider, pricedModel.modelId, { privacyTierOverride: "public" });
    }
    return head;
  });
  const readiness = await fx.host.getProjectReadiness(project.projectRef);
  assert.equal(downgraded, true);
  assert.partialDeepStrictEqual(readiness, {
    effectiveTier: "private",
    canStartWork: false,
    source: { status: "ok" },
    model: { status: "blocked", code: "under_tier_model", modelRef: null },
  });
});

test("restart backfills the lead outcome of a task that completed before the crash, exactly once", TIMEOUT, async (t) => {
  const fx = await fixture(t, () => ({ text: "Done" }), { autoClassifyFaux: false, extraProviders: [PRICED_PROVIDER] });
  fx.host.models.updateDefaults({ roles: { lead: { model: pricedModel } } });
  const project = await emptyProject(fx, "Lead backfill");
  const created = await fx.host.createTask({ projectRef: project.projectRef, title: "Backfill", prompt: "Finish", wait: true });
  assert.equal(created.kind, "created");
  const { taskRef } = created.task;
  await fx.host.waitForTaskIdle(taskRef);
  assert.equal(fx.host.getTask(taskRef)?.status, "completed");
  const sampleKey = `task-lead:${taskRef}`;
  const expected = outcome(fx.host, sampleKey);
  assert.partialDeepStrictEqual(expected, { role: "lead", ...pricedModel, taskRef, firstPassAccepted: true });
  assert.ok(expected.costUsd !== null && expected.costUsd > 0);
  const sampleCount = fx.host.models.listRoleOutcomes().length;

  // The crash lands after the task's terminal status was written but before its lead sample was recorded.
  const ledgerPath = fx.host.ledger.path;
  await fx.host.close();
  const db = new DatabaseSync(ledgerPath);
  try {
    db.prepare("DELETE FROM role_outcomes WHERE sample_key = ?").run(sampleKey);
    const row = db.prepare("SELECT status FROM tasks WHERE ref = ?").get(taskRef) as { status: string };
    assert.equal(row.status, "completed");
  } finally {
    db.close();
  }
  await fx.restart();
  assert.equal(fx.host.models.listRoleOutcomes().length, sampleCount);
  const recovered = outcome(fx.host, sampleKey);
  assert.partialDeepStrictEqual(recovered, {
    role: expected.role, provider: expected.provider, modelId: expected.modelId, scopeRef: expected.scopeRef, taskRef,
    workerRef: expected.workerRef, privacyTier: expected.privacyTier, firstPassAccepted: true,
    checkOutcome: expected.checkOutcome, costUsd: expected.costUsd, inputTokens: expected.inputTokens,
    outputTokens: expected.outputTokens, unpricedTokens: expected.unpricedTokens,
  });
  await fx.restart();
  assert.deepEqual(outcome(fx.host, sampleKey), recovered);
  assert.equal(fx.host.models.listRoleOutcomes().length, sampleCount);
});

test("role override updates recheck every patched model after all roles are checked", TIMEOUT, async (t) => {
  const betaModel = { provider: "fx-beta", modelId: "beta-1" };
  const fx = await fixture(t, () => ({ text: "Unused" }), {
    autoClassifyFaux: false,
    extraProviders: [PRICED_PROVIDER, { providerId: "fx-beta", privacyTier: "private", models: [{ id: "beta-1", reasoning: true }] }],
  });
  const project = await emptyProject(fx, "Override race", { privacyTier: "private" });
  const created = await fx.host.createTask({ projectRef: project.projectRef, title: "Overrides", prompt: "Wait", autoStart: false });
  assert.equal(created.kind, "created");
  const { taskRef } = created.task;
  assert.equal(created.task.privacyTier, "private");
  const models = fx.host.models;
  let downgraded = false;
  models.setAvailabilityChecker(async (input) => {
    if (input.provider === betaModel.provider && !downgraded) {
      downgraded = true;
      await models.updateCatalogModel(pricedModel.provider, pricedModel.modelId, { privacyTierOverride: "public" });
    }
    return { allowed: true };
  });
  await assert.rejects(
    fx.host.updateTaskRoleOverrides(taskRef, { lead: { model: pricedModel }, reviewer: { model: betaModel } }),
    { name: "ModelSelectionError", code: "under_tier_model" },
  );
  assert.ok(downgraded, "the reviewer check ran after the lead model was accepted");
  assert.deepEqual(fx.host.getTask(taskRef)?.roleOverrides ?? {}, {});
});

test("an explicit model downgraded during a denied availability check is refused for its tier, not rate-limited", TIMEOUT, async (t) => {
  const fx = await fixture(t, () => ({ text: "Unused" }), { autoClassifyFaux: false, extraProviders: [PRICED_PROVIDER] });
  const project = await emptyProject(fx, "Denied downgrade", { privacyTier: "private" });
  const created = await fx.host.createTask({ projectRef: project.projectRef, title: "Overrides", prompt: "Wait", autoStart: false });
  assert.equal(created.kind, "created");
  const { taskRef } = created.task;
  const models = fx.host.models;
  let armed = true;
  models.setAvailabilityChecker(async (input) => {
    if (!armed || label(input) !== label(pricedModel)) return { allowed: true };
    armed = false;
    await models.updateCatalogModel(pricedModel.provider, pricedModel.modelId, { privacyTierOverride: "public" });
    return { allowed: false, code: "rate_limited", reason: "busy", retryAfterMs: 1_000 };
  });
  assert.partialDeepStrictEqual(await models.resolveModelForTier("private", pricedModel), { ok: false, code: "under_tier_model" });
  assert.equal(armed, false);

  await models.updateCatalogModel(pricedModel.provider, pricedModel.modelId, { privacyTierOverride: null });
  armed = true;
  await assert.rejects(
    fx.host.updateTaskRoleOverrides(taskRef, { lead: { model: pricedModel } }),
    { name: "ModelSelectionError", code: "under_tier_model" },
  );
  assert.equal(armed, false);
  assert.deepEqual(fx.host.getTask(taskRef)?.roleOverrides ?? {}, {});
});

test("Automatic revalidates a model downgraded during a denied availability check", TIMEOUT, async (t) => {
  const fx = await fixture(t, () => ({ text: "Unused" }), { autoClassifyFaux: false, extraProviders: [PRICED_PROVIDER] });
  const { models } = fx.host;
  models.setAvailabilityChecker(async (input) => {
    assert.equal(label(input), label(pricedModel));
    await models.updateCatalogModel(pricedModel.provider, pricedModel.modelId, { privacyTierOverride: "public" });
    return { allowed: false, code: "rate_limited", retryAfterMs: 1_000 };
  });
  const result = await models.resolveModelForTier("private", null);
  assert.partialDeepStrictEqual(result, { ok: false, code: "under_tier_model" });
  assert.equal("retryAfterMs" in result, false);
});

test("role override updates refuse a model downgraded during the confirming pass", TIMEOUT, async (t) => {
  const betaModel = { provider: "fx-beta", modelId: "beta-1" };
  const fx = await fixture(t, () => ({ text: "Unused" }), {
    autoClassifyFaux: false,
    extraProviders: [PRICED_PROVIDER, { providerId: "fx-beta", privacyTier: "private", models: [{ id: "beta-1", reasoning: true }] }],
  });
  const project = await emptyProject(fx, "Second pass race", { privacyTier: "private" });
  const created = await fx.host.createTask({ projectRef: project.projectRef, title: "Overrides", prompt: "Wait", autoStart: false });
  assert.equal(created.kind, "created");
  const { taskRef } = created.task;
  const models = fx.host.models;
  let betaChecks = 0;
  models.setAvailabilityChecker(async (input) => {
    if (label(input) !== label(betaModel)) return { allowed: true };
    betaChecks++;
    // Pass 1: a harmless catalog change forces a confirming pass. Pass 2: the lead model, already confirmed in that
    // pass, is downgraded while the reviewer model is checked.
    if (betaChecks === 1) {
      await models.updateCatalogModel(pricedModel.provider, pricedModel.modelId, { pricing: { inputPerMtok: 4 } });
    } else if (betaChecks === 2) {
      await models.updateCatalogModel(pricedModel.provider, pricedModel.modelId, { privacyTierOverride: "public" });
    }
    return { allowed: true };
  });
  await assert.rejects(
    fx.host.updateTaskRoleOverrides(taskRef, { lead: { model: pricedModel }, reviewer: { model: betaModel } }),
    { name: "ModelSelectionError", code: "under_tier_model" },
  );
  assert.ok(betaChecks >= 2, "the downgrade landed during the confirming pass");
  assert.deepEqual(fx.host.getTask(taskRef)?.roleOverrides ?? {}, {});
});

test("restart backfills the lost principal samples of a completed command and chat turn, exactly once", TIMEOUT, async (t) => {
  const fx = await fixture(t, () => ({ text: "Answer" }), { extraProviders: [PRICED_PROVIDER] });
  fx.host.models.updateRoleDefaults({ principal: { model: pricedModel } });
  const chat = await fx.host.createChat({ privacyTier: "public" });
  const turn = await fx.host.sendChatMessage(chat.chatRef, { content: "First turn", wait: true });
  assert.equal(turn.ok, true, turn.error);
  const input = { id: "settled", scope: chat.chatRef, type: "message", payload: "Settled command" };
  assert.equal((await fx.host.submitCommand(input)).command.status, "completed");
  const sampleKeys = [`chat-turn:${turn.turnRef}`, commandKey(input)];
  const expected = sampleKeys.map((sampleKey) => outcome(fx.host, sampleKey));
  for (const sample of expected) {
    assert.partialDeepStrictEqual(sample, { role: "principal", ...pricedModel, firstPassAccepted: true, unpricedTokens: 0 });
    assert.ok(sample.costUsd !== null && sample.costUsd > 0);
  }
  const sampleCount = fx.host.models.listRoleOutcomes().length;

  // The crash lands after each command was marked completed but before its sample was recorded.
  const ledgerPath = fx.host.ledger.path;
  await fx.host.close();
  const db = new DatabaseSync(ledgerPath);
  try {
    for (const sampleKey of sampleKeys) db.prepare("DELETE FROM role_outcomes WHERE sample_key = ?").run(sampleKey);
    const row = db.prepare("SELECT status FROM commands WHERE scope = ? AND id = ?").get(input.scope, input.id) as { status: string };
    assert.equal(row.status, "completed");
  } finally {
    db.close();
  }
  await fx.restart();
  assert.equal(fx.host.models.listRoleOutcomes().length, sampleCount);
  const recovered = sampleKeys.map((sampleKey) => outcome(fx.host, sampleKey));
  recovered.forEach((sample, index) => {
    const { id: _id, createdAt: _createdAt, ...rest } = expected[index]!;
    assert.partialDeepStrictEqual(sample, rest);
  });
  await fx.restart();
  assert.deepEqual(sampleKeys.map((sampleKey) => outcome(fx.host, sampleKey)), recovered);
  assert.equal(fx.host.models.listRoleOutcomes().length, sampleCount);
});

test("restart backfills the lost sample of a finished candidate check, exactly once", TIMEOUT, async (t) => {
  const fx = await fixture(t, (ctx) => {
    const role = roleOf(ctx);
    const { message } = lastMessage(ctx);
    if (role === "impl") {
      return message.role === "user"
        ? { toolCalls: [tool("write", { path: "candidate.txt", content: "candidate\n" })] }
        : { text: "impl done" };
    }
    return message.role === "toolResult"
      ? { text: "Lead done" }
      : { toolCalls: [tool("delegate", { units: [{ role: "impl", instruction: "Write candidate.txt", label: "impl" }] })] };
  });
  const project = await gitProject(fx, "Check backfill", { checkCommand: "true" });
  const created = await fx.host.createTask({ projectRef: project.projectRef, title: "Check", prompt: "Implement", wait: true });
  assert.equal(created.kind, "created");
  const { taskRef } = created.task;
  await fx.host.waitForTaskIdle(taskRef);
  const checks = fx.host.listTaskChecks(taskRef);
  assert.equal(checks.length, 1);
  assert.equal(checks[0]!.status, "passed");
  const sampleKey = `${CHECK_SAMPLE_PREFIX}${taskRef}:${checks[0]!.checkId}`;
  const expected = outcome(fx.host, sampleKey);
  assert.partialDeepStrictEqual(expected, { role: "lead", taskRef, checkOutcome: "passed", costUsd: null, inputTokens: 0 });
  const sampleCount = fx.host.models.listRoleOutcomes().length;
  const checkSummary = () => fx.host.models.getRoleOutcomeSummaries({ role: "lead" })
    .map(({ provider, modelId, checkPassedCount, checkFailedCount }) => ({ provider, modelId, checkPassedCount, checkFailedCount }));
  const summaryBefore = checkSummary();

  // The crash lands after the check row was marked passed but before its sample was recorded.
  const ledgerPath = fx.host.ledger.path;
  await fx.host.close();
  const db = new DatabaseSync(ledgerPath);
  try {
    db.prepare("DELETE FROM role_outcomes WHERE sample_key = ?").run(sampleKey);
  } finally {
    db.close();
  }
  await fx.restart();
  assert.deepEqual(fx.host.listTaskChecks(taskRef), checks);
  assert.equal(fx.host.models.listRoleOutcomes().length, sampleCount);
  const { id: _id, createdAt: _createdAt, ...rest } = expected;
  const recovered = outcome(fx.host, sampleKey);
  assert.partialDeepStrictEqual(recovered, rest);
  assert.deepEqual(checkSummary(), summaryBefore);
  await fx.restart();
  assert.deepEqual(outcome(fx.host, sampleKey), recovered);
  assert.equal(fx.host.models.listRoleOutcomes().length, sampleCount);
  assert.deepEqual(checkSummary(), summaryBefore);
});

test("restart bounds a failed command's recovered usage to its own turn, never a later one", TIMEOUT, async (t) => {
  const fx = await fixture(t, (ctx) => {
    const { message, text } = lastMessage(ctx);
    // The failed turn spends tokens on a tool call, then its provider fails; the later turn just answers.
    if (message.role === "toolResult") throw new Error("Deterministic scripted failure");
    if (text.includes("Fail me")) return { toolCalls: [tool("read", { path: path.join(fx.cwd, "note.txt") })] };
    return { text: "A later answer that is clearly longer than nothing at all" };
  }, { extraProviders: [PRICED_PROVIDER] });
  fx.host.models.updateRoleDefaults({ principal: { model: pricedModel } });
  fs.writeFileSync(path.join(fx.cwd, "note.txt"), "note");
  const chat = await fx.host.createChat({ privacyTier: "public" });
  const input = { id: "failed", scope: chat.chatRef, type: "message", payload: "Fail me" };
  assert.equal((await fx.host.submitCommand(input)).command.status, "failed");
  const sampleKey = commandKey(input);
  const expected = outcome(fx.host, sampleKey);
  assert.partialDeepStrictEqual(expected, { role: "principal", ...pricedModel, firstPassAccepted: false });
  const later = await fx.host.sendChatMessage(chat.chatRef, { content: "Later turn", wait: true });
  assert.equal(later.ok, true, later.error);
  const laterSample = outcome(fx.host, `chat-turn:${later.turnRef}`);
  assert.ok(laterSample.outputTokens > 0 && laterSample.costUsd !== null && laterSample.costUsd > 0);

  // The crash lands after the failed command settled but before its sample was recorded.
  const ledgerPath = fx.host.ledger.path;
  await fx.host.close();
  const db = new DatabaseSync(ledgerPath);
  try {
    db.prepare("DELETE FROM role_outcomes WHERE sample_key = ?").run(sampleKey);
  } finally {
    db.close();
  }
  await fx.restart();
  assert.partialDeepStrictEqual(outcome(fx.host, sampleKey), {
    role: "principal", ...pricedModel, firstPassAccepted: false, costUsd: expected.costUsd,
    inputTokens: expected.inputTokens, outputTokens: expected.outputTokens, unpricedTokens: expected.unpricedTokens,
  });
});

test("command outcome keys keep a command's scope and id apart", TIMEOUT, async (t) => {
  const fx = await fixture(t, () => ({ text: "Reply" }));
  const inputs = [
    { scope: "a", id: "b:c", type: "message", payload: "First" },
    { scope: "a:b", id: "c", type: "message", payload: "Second" },
  ];
  for (const input of inputs) assert.equal((await fx.host.submitCommand(input)).command.status, "completed");
  const keys = inputs.map(commandKey);
  assert.notEqual(keys[0], keys[1]);
  for (const [index, key] of keys.entries()) {
    assert.partialDeepStrictEqual(outcome(fx.host, key), { role: "principal", scopeRef: inputs[index]!.scope });
  }
  assert.equal(fx.host.models.listRoleOutcomes().filter((sample) => keys.includes(sample.sampleKey)).length, 2);
});

test("a check whose worktree cannot be prepared fails without counting against the lead model", TIMEOUT, async (t) => {
  const fx = await fixture(t, (ctx) => {
    const role = roleOf(ctx);
    const { message } = lastMessage(ctx);
    if (role === "impl") {
      return message.role === "user"
        ? { toolCalls: [tool("write", { path: "candidate.txt", content: "candidate\n" })] }
        : { text: "impl done" };
    }
    return message.role === "toolResult"
      ? { text: "Lead done" }
      : { toolCalls: [tool("delegate", { units: [{ role: "impl", instruction: "Write candidate.txt", label: "impl" }] })] };
  });
  const project = await gitProject(fx, "Check setup", { checkCommand: "true" });
  t.mock.method(fx.host.projects, "prepareCheckWorktree", async () => ({
    ok: false as const, conflictingFiles: ["app.txt"], summary: "Candidate changes conflict with the check base.",
  }));
  const created = await fx.host.createTask({ projectRef: project.projectRef, title: "Check", prompt: "Implement", wait: true });
  assert.equal(created.kind, "created");
  const { taskRef } = created.task;
  await fx.host.waitForTaskIdle(taskRef);
  const assertUncounted = () => {
    const checks = fx.host.listTaskChecks(taskRef);
    assert.ok(checks.length > 0);
    for (const check of checks) {
      assert.equal(check.status, "failed");
      assert.partialDeepStrictEqual(fx.host.ledger.getJob(check.jobRef!), { status: "failed", metadata: { verdictReached: false } });
      assert.equal(fx.host.ledger.hasRoleOutcomeSample(`${CHECK_SAMPLE_PREFIX}${taskRef}:${check.checkId}`), false);
    }
    for (const summary of fx.host.models.getRoleOutcomeSummaries({ role: "lead" })) assert.equal(summary.checkFailedCount, 0);
  };
  assertUncounted();
  await fx.restart();
  assertUncounted();
});

test("chat model updates refuse a model downgraded while alternatives are checked after a rate-limit denial", TIMEOUT, async (t) => {
  const betaModel = { provider: "fx-beta", modelId: "beta-1" };
  const fx = await fixture(t, () => ({ text: "Unused" }), {
    autoClassifyFaux: false,
    extraProviders: [PRICED_PROVIDER, { providerId: "fx-beta", privacyTier: "private", models: [{ id: "beta-1", reasoning: true }] }],
  });
  const chat = await fx.host.createChat({ privacyTier: "private" });
  const models = fx.host.models;
  let downgraded = false;
  models.setAvailabilityChecker(async (input) => {
    if (label(input) === label(pricedModel)) return { allowed: false, code: "rate_limited", reason: "busy", retryAfterMs: 1_000 };
    if (label(input) === label(betaModel) && !downgraded) {
      // The denial lists eligible alternatives; the chosen model is downgraded while one of them is checked.
      downgraded = true;
      await models.updateCatalogModel(pricedModel.provider, pricedModel.modelId, { privacyTierOverride: "public" });
    }
    return { allowed: true };
  });
  await assert.rejects(
    fx.host.updateChat(chat.chatRef, { model: pricedModel }),
    { name: "ModelSelectionError", code: "under_tier_model" },
  );
  assert.ok(downgraded, "the downgrade landed during the alternatives check");
  assert.equal(fx.host.getChat(chat.chatRef)?.model ?? null, null);
});

// -- final Stage 4A review: private Git isolation, saved answers, readiness revisions, atomic outcomes -------------

const TEST_IDENTITY = ["-c", "user.name=Stage 4A Test", "-c", "user.email=test@example.test", "-c", "commit.gpgsign=false"];

async function commitFile(worktree: string, file: string, body: string, message: string) {
  fs.writeFileSync(path.join(worktree, file), body);
  await runGit(["-C", worktree, "add", "--", file]);
  await runGit(["-C", worktree, ...TEST_IDENTITY, "commit", "-m", message]);
  return (await runGit(["-C", worktree, "rev-parse", "HEAD"])).stdout.trim();
}

/** Every object in a repository's object store, reachable or not, with its content. */
async function allObjects(repo: string): Promise<string> {
  return (await runGit(["-C", repo, "cat-file", "--batch-all-objects", "--unordered", "--batch"])).stdout;
}

async function commonDir(worktree: string): Promise<string> {
  return fs.realpathSync((await runGit(["-C", worktree, "rev-parse", "--path-format=absolute", "--git-common-dir"])).stdout.trim());
}

test("a public project's private tasks keep their branches, commits and blobs out of the shared repository", TIMEOUT, async (t) => {
  const release = Promise.withResolvers<void>();
  const fx = await fixture(t, async (ctx) => {
    const { message, text } = lastMessage(ctx);
    if (roleOf(ctx) === "lead") {
      await release.promise;
      return { text: "Done" };
    }
    if (message.role === "toolResult") return { text };
    return text.startsWith("{") ? { toolCalls: [JSON.parse(text)] } : { text: "ok" };
  });
  const project = await gitProject(fx, "Isolation", { privacyTier: "public" });
  const repo = fs.realpathSync(project.repoPath);
  const privateRepo = path.join(path.dirname(repo), "private.git");
  const start = async (input: { title: string; originChatRef?: string }) => {
    const created = await fx.host.createTask({
      projectRef: project.projectRef, title: input.title, prompt: "Hold", autoStart: false,
      ...(input.originChatRef ? { originKind: "chat" as const, originChatRef: input.originChatRef } : {}),
    });
    assert.equal(created.kind, "created");
    const run = fx.host.startTask(created.task.taskRef);
    const task = await until(() => {
      const current = fx.host.getTask(created.task.taskRef);
      return current?.status === "running" && current.worktreePath ? current : undefined;
    }, `${input.title} to start`);
    return { task, run, uuid: task.taskRef.replace(/^task:/, "") };
  };

  const sibling = await start({ title: "Public sibling" });
  const siblingTree = sibling.task.worktreePath!;
  await commitFile(siblingTree, "public.txt", "PUBLIC_BODY\n", "public sibling commit");

  // Case A: created private on the public project.
  const privateChat = await fx.host.createChat({ privacyTier: "private" });
  const caseA = await start({ title: "Created private", originChatRef: privateChat.chatRef });
  assert.equal(caseA.task.privacyTier, "private");
  const treeA = caseA.task.worktreePath!;
  assert.equal(await commonDir(treeA), fs.realpathSync(privateRepo), "a private task branches inside private.git");
  const commitA = await commitFile(treeA, "a-secret.txt", "SECRET_A_BODY\n", "SECRET_A_COMMIT");

  // Case B: started public, committed, left uncommitted (staged, unstaged and untracked) changes, then raised.
  const caseB = await start({ title: "Raised later" });
  const treeB = caseB.task.worktreePath!;
  assert.equal(await commonDir(treeB), repo);
  const commitB = await commitFile(treeB, "secret.txt", "SECRET_FILE_BODY\n", "SECRET_COMMIT_MSG");
  fs.writeFileSync(path.join(treeB, "staged.txt"), "SECRET_STAGED_BODY\n");
  await runGit(["-C", treeB, "add", "--", "staged.txt"]);
  fs.writeFileSync(path.join(treeB, "app.txt"), "SECRET_UNSTAGED_EDIT\n");
  fs.writeFileSync(path.join(treeB, "untracked.txt"), "SECRET_UNTRACKED_BODY\n");
  assert.match(await allObjects(repo), /SECRET_COMMIT_MSG/, "before the raise the commit sits in the shared repository");

  try {
    assert.equal((await fx.host.raiseTaskPrivacyTier(caseB.task.taskRef, "private")).privacyTier, "private");
    for (const [task, expected] of [
      [caseA.task, path.join(path.dirname(project.repoPath), "private.git")],
      [caseB.task, path.join(path.dirname(project.repoPath), "private.git")],
      [sibling.task, project.repoPath],
    ] as const) {
      assert.equal(fx.host.getTaskDetail(task.taskRef)?.candidateRepoPath, expected);
      assert.equal((await fx.host.getTaskDiff(task.taskRef)).fetchRepoPath, expected);
    }

    // The raised worktree now belongs to private.git and kept every uncommitted change exactly.
    assert.equal(await commonDir(treeB), fs.realpathSync(privateRepo));
    assert.equal((await runGit(["-C", treeB, "rev-parse", "HEAD"])).stdout.trim(), commitB);
    assert.equal((await runGit(["-C", treeB, "symbolic-ref", "HEAD"])).stdout.trim(), `refs/heads/neul/task/${caseB.uuid}`);
    const status = (await runGit(["-C", treeB, "status", "--porcelain=v1", "--untracked-files=all"])).stdout.split("\n");
    assert.ok(status.includes("A  staged.txt"), status.join("|"));
    assert.ok(status.includes(" M app.txt"), status.join("|"));
    assert.ok(status.includes("?? untracked.txt"), status.join("|"));
    assert.equal((await runGit(["-C", treeB, "show", ":staged.txt"])).stdout, "SECRET_STAGED_BODY\n");
    assert.equal(fs.readFileSync(path.join(treeB, "app.txt"), "utf8"), "SECRET_UNSTAGED_EDIT\n");
    assert.equal(fs.readFileSync(path.join(treeB, "untracked.txt"), "utf8"), "SECRET_UNTRACKED_BODY\n");

    // Nothing of either private task remains in the shared repository: no ref, no commit, no tree, no blob.
    const refs = (await runGit(["-C", repo, "for-each-ref", "--format=%(refname)"])).stdout;
    for (const uuid of [caseA.uuid, caseB.uuid]) assert.doesNotMatch(refs, new RegExp(uuid));
    const objects = await allObjects(repo);
    for (const secret of ["SECRET_A_BODY", "SECRET_A_COMMIT", "SECRET_COMMIT_MSG", "SECRET_FILE_BODY", "SECRET_STAGED_BODY"]) {
      assert.doesNotMatch(objects, new RegExp(secret), secret);
    }
    assert.match(objects, /PUBLIC_BODY/, "the sibling's own commit survives the prune");

    // The sibling public worktree sees none of it either.
    const log = (await runGit(["-C", siblingTree, "log", "--all", "--format=%H %s%n%b"])).stdout;
    assert.match(log, /public sibling commit/);
    assert.doesNotMatch(log, /SECRET_/);
    const branches = (await runGit(["-C", siblingTree, "branch", "-a"])).stdout;
    for (const uuid of [caseA.uuid, caseB.uuid]) assert.doesNotMatch(branches, new RegExp(uuid));
    for (const oid of [commitA, commitB]) {
      assert.notEqual((await runGit(["-C", siblingTree, "cat-file", "-e", oid], { allowFailure: true })).code, 0, oid);
    }
    assert.equal((await runGit(["-C", siblingTree, "status", "--porcelain=v1"])).stdout, "", "the sibling stays intact");

    // private.git holds both tasks, shares no object store, and is a private root for public file tools.
    for (const uuid of [caseA.uuid, caseB.uuid]) {
      const head = await runGit(["-C", privateRepo, "rev-parse", "--verify", `refs/heads/neul/task/${uuid}`], { allowFailure: true });
      assert.equal(head.code, 0, uuid);
    }
    assert.equal(fs.existsSync(path.join(privateRepo, "objects", "info", "alternates")), false);
    const publicChat = await fx.host.createChat({ privacyTier: "public" });
    const read = await fx.host.sendChatMessage(publicChat.chatRef, {
      content: JSON.stringify(tool("read", { path: path.join(privateRepo, "HEAD") })), wait: true,
    });
    assert.equal(read.ok, true, read.error);
    assert.match(read.answerText ?? "", /privacy tier check failed/i);
    assert.doesNotMatch(read.answerText ?? "", /ref: refs\/heads/);

    // Isolation is idempotent.
    await fx.host.projects.isolatePrivateTask(project.projectRef, caseB.task.taskRef);
    assert.equal(await commonDir(treeB), fs.realpathSync(privateRepo));
  } finally {
    release.resolve();
    await Promise.all([sibling.run, caseA.run, caseB.run]);
  }

  // The owner approves the raised task's local merge: only now do its commits reach the default branch.
  const decision = await until(() => fx.host.ledger.listDecisions({ status: "open" })
    .find(({ kind, subjectRef }) => kind === "unchecked_merge" && subjectRef === caseB.task.taskRef), "the merge decision");
  const approved = await fx.host.resolveDecision(decision.ref, { action: "approve" });
  assert.ok("task" in approved);
  assert.equal(approved.task.status, "completed", approved.task.error ?? undefined);
  const show = async (file: string) => (await runGit(["-C", repo, "show", `${project.defaultBranch}:${file}`])).stdout;
  assert.equal(await show("secret.txt"), "SECRET_FILE_BODY\n");
  assert.equal(await show("staged.txt"), "SECRET_STAGED_BODY\n");
  assert.equal(await show("app.txt"), "SECRET_UNSTAGED_EDIT\n");
  assert.equal(await show("untracked.txt"), "SECRET_UNTRACKED_BODY\n");
  const refsAfter = (await runGit(["-C", repo, "for-each-ref", "--format=%(refname)"])).stdout;
  assert.doesNotMatch(refsAfter, new RegExp(caseB.uuid), "the merge leaves no private branch behind");
  assert.doesNotMatch(refsAfter, /refs\/neul\//);
  assert.doesNotMatch(await allObjects(repo), /SECRET_A_/, "the other private task stays out of the shared repository");
});

test("a paused task's saved question answer survives a resume that cannot get a model", TIMEOUT, async (t) => {
  const answer = "SAVED_ANSWER_7";
  const calls: ScriptedModelCallContext[] = [];
  const fx = await fixture(t, (ctx) => {
    calls.push(ctx);
    if (roleOf(ctx) === "lead" && ctx.provider === publicModel.provider && lastMessage(ctx).message.role === "user") {
      return { toolCalls: [tool("ask_owner", { question: "Which value should I use?" })] };
    }
    return { text: "Done" };
  }, { autoClassifyFaux: false, extraProviders: [PUBLIC_PROVIDER, PRICED_PROVIDER] });
  const { models } = fx.host;
  models.updateDefaults({ defaultModel: publicModel });
  const project = await emptyProject(fx, "Saved answer", { privacyTier: "public" });
  const created = await fx.host.createTask({ projectRef: project.projectRef, title: "Ask", prompt: "Ask the owner", autoStart: false });
  assert.equal(created.kind, "created");
  const { taskRef } = created.task;
  const run = fx.host.startTask(taskRef);
  const decision = await until(() => fx.host.ledger.listDecisions({ commandScope: taskRef, status: "open" })
    .find(({ kind }) => kind === "question"), "the lead to ask the owner");
  models.updateDefaults({ defaultModel: null });
  await fx.host.raiseTaskPrivacyTier(taskRef, "private");
  assert.equal((await fx.host.pauseTask(taskRef)).status, "paused");
  await run;

  // The answer passes its own model check; the only private model is downgraded right after it, so the resumed lead
  // finds no model and never receives the answer.
  const resolveModel = models.resolveModelForRole.bind(models);
  let downgraded = false;
  const mocked = t.mock.method(models, "resolveModelForRole", async (...args: Parameters<typeof resolveModel>) => {
    const result = await resolveModel(...args);
    if (!downgraded) {
      downgraded = true;
      await models.updateCatalogModel(pricedModel.provider, pricedModel.modelId, { privacyTierOverride: "public" });
    }
    return result;
  });
  const resolved = await fx.host.resolveDecision(decision.ref, { action: "answer", answer });
  assert.equal(resolved.decision.status, "resolved");
  await fx.host.waitForTaskIdle(taskRef);
  assert.equal(downgraded, true);
  assert.equal(fx.host.getTask(taskRef)?.status, "paused", "a failed resume keeps the task resumable");
  assert.ok(fx.host.ledger.listEvents({ type: "model.denied", ref: taskRef }).length > 0);
  const saved = fx.host.ledger.listInstructions(taskRef).find(({ content }) => content.includes(answer));
  assert.ok(saved, "the answer is stored as an instruction");
  assert.equal(saved.mode, "queue");
  assert.equal(fx.host.ledger.getInstruction(saved.instructionRef)?.status, "queued");
  assert.ok(!calls.some((ctx) => JSON.stringify(ctx.messages).includes(answer)), "no model saw the answer yet");

  // Once a private model is back, a plain resume delivers the saved answer.
  mocked.mock.restore();
  await models.updateCatalogModel(pricedModel.provider, pricedModel.modelId, { privacyTierOverride: null });
  await fx.host.resumeTask(taskRef, { wait: true });
  await fx.host.waitForTaskIdle(taskRef);
  const delivered = calls.find((ctx) => ctx.provider === pricedModel.provider && lastMessage(ctx).text.includes(answer));
  assert.ok(delivered, "the private lead receives the owner's answer");
  assert.match(lastMessage(delivered).text, /Which value should I use\?/);
  assert.equal(fx.host.ledger.getInstruction(saved.instructionRef)?.status, "completed");
  for (const ctx of calls.filter(({ provider }) => provider === publicModel.provider)) {
    assert.doesNotMatch(JSON.stringify(ctx.messages), new RegExp(answer));
  }
});

test("readiness reruns model selection when the configuration changes during the branch lookup", TIMEOUT, async (t) => {
  const fx = await fixture(t, () => ({ text: "Unused" }), { autoClassifyFaux: false, extraProviders: [PUBLIC_PROVIDER] });
  const { models } = fx.host;
  models.updateDefaults({ defaultModel: null });
  const project = await gitProject(fx, "Revision race", { privacyTier: "public" });
  assert.partialDeepStrictEqual(await fx.host.getProjectReadiness(project.projectRef), {
    canStartWork: true, model: { status: "ok", modelRef: publicModel },
  });
  const getBranchHead = fx.host.projects.getBranchHead.bind(fx.host.projects);
  let changed = false;
  t.mock.method(fx.host.projects, "getBranchHead", async (...args: Parameters<typeof getBranchHead>) => {
    const head = await getBranchHead(...args);
    if (!changed) {
      changed = true;
      // The Automatic pick stays valid on its own; only a fresh selection sees the new (unclassified) default.
      models.updateDefaults({ defaultModel: scripted });
    }
    return head;
  });
  const readiness = await fx.host.getProjectReadiness(project.projectRef);
  assert.equal(changed, true);
  assert.partialDeepStrictEqual(readiness, {
    effectiveTier: "public",
    canStartWork: false,
    source: { status: "ok" },
    model: { status: "blocked", blocksWork: true, modelRef: null },
  });
  assert.notEqual(readiness.model.code, undefined);
});

test("a run's outcome samples commit atomically: a failing sample rolls back the whole batch", TIMEOUT, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "neul-stage4a-batch-"));
  const ledger = Ledger.open(path.join(dir, "neul.db"));
  try {
    ledger.upsertProject({
      projectRef: "project:batch", slug: "batch", name: "batch", sourceType: "empty", privacyTier: "public",
      deliveryMode: "local_merge", defaultBranch: "main", objectFormat: "sha1", repoPath: path.join(dir, "batch"), status: "ready",
      readiness: { objectFormat: "sha1", defaultBranch: "main", headCommit: null, hasSubmodules: false, hasLfsPointers: false, warnings: [] },
    });
    const { taskRef } = ledger.createTask({
      taskRef: mintRef("task"), projectRef: "project:batch", originKind: "board", title: "t", prompt: "p",
      privacyTier: "public", deliveryMode: "local_merge",
    });
    const base = { role: "lead", scopeRef: taskRef, taskRef, privacyTier: "public" } as const;
    const terminal = {
      ...base, ...pricedModel, firstPassAccepted: true, checkOutcome: "unchecked", costUsd: 0.5,
      inputTokens: 10, outputTokens: 5, sampleKey: `task-lead:${taskRef}`,
    } as const;
    const earlier = {
      ...base, ...scripted, costUsd: null, unpricedTokens: 40, inputTokens: 30, outputTokens: 10,
      sampleKey: `task-lead:${taskRef}:model:${JSON.stringify([scripted.provider, scripted.modelId])}`,
    } as const;

    assert.throws(() => ledger.recordRoleOutcomesBatch([terminal, earlier, { ...earlier, costUsd: -1, sampleKey: "bad" }]),
      /invalid outcome cost/);
    assert.deepEqual(ledger.listRoleOutcomes(), [], "nothing of a failed batch is committed");
    assert.equal(ledger.listEvents({ type: "role.outcome.recorded" }).length, 0, "and no event is published");

    const recorded = ledger.recordRoleOutcomesBatch([terminal, earlier]);
    assert.deepEqual(recorded.map(({ sampleKey }) => sampleKey), [terminal.sampleKey, earlier.sampleKey]);
    assert.partialDeepStrictEqual(recorded[0], { ...pricedModel, firstPassAccepted: true, costUsd: 0.5 });
    assert.partialDeepStrictEqual(recorded[1], { ...scripted, firstPassAccepted: null, costUsd: null, unpricedTokens: 40 });
    assert.equal(ledger.listEvents({ type: "role.outcome.recorded" }).length, 2);
    // Idempotent per sample key, like a single record.
    assert.deepEqual(ledger.recordRoleOutcomesBatch([terminal, earlier]).map(({ id }) => id), recorded.map(({ id }) => id));
    assert.equal(ledger.listRoleOutcomes().length, 2);
  } finally {
    ledger.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // The host records a lead run's samples through one batch.
  const fx = await fixture(t, () => ({ text: "Done" }));
  const batches: string[][] = [];
  const recordBatch = fx.host.models.recordRoleOutcomesBatch.bind(fx.host.models);
  t.mock.method(fx.host.models, "recordRoleOutcomesBatch", (inputs: Parameters<typeof recordBatch>[0]) => {
    batches.push(inputs.map(({ sampleKey }) => sampleKey));
    return recordBatch(inputs);
  });
  const project = await emptyProject(fx, "Batch lead");
  const created = await fx.host.createTask({ projectRef: project.projectRef, title: "Batch", prompt: "Finish", wait: true });
  assert.equal(created.kind, "created");
  await fx.host.waitForTaskIdle(created.task.taskRef);
  const leadKey = `task-lead:${created.task.taskRef}`;
  const leadBatch = batches.find((keys) => keys[0] === leadKey);
  assert.ok(leadBatch, "the lead's terminal sample is recorded in a batch");
  assert.ok(leadBatch.slice(1).every((key) => key.startsWith(`${leadKey}:model:`)), leadBatch.join(", "));
  outcome(fx.host, leadKey);
});

// -- Stage 4A Git isolation: failure blocking, restart cleanup, conflict stages ------------------------------------

/** Starts a task whose lead holds on `release` (or runs a probe) and waits for its worktree. */
async function startTaskWithWorktree(fx: Fixture, projectRef: string, title: string, prompt = "Hold") {
  const created = await fx.host.createTask({ projectRef, title, prompt, autoStart: false });
  assert.equal(created.kind, "created");
  const run = fx.host.startTask(created.task.taskRef).then(() => undefined, () => undefined);
  const task = await until(() => {
    const current = fx.host.getTask(created.task.taskRef);
    return current?.worktreePath ? current : undefined;
  }, `${title} to get a worktree`);
  return { task, run, uuid: task.taskRef.replace(/^task:/, "") };
}

test("a failed Git isolation rejects the raise and blocks public siblings until a retry completes it", TIMEOUT, async (t) => {
  const release = Promise.withResolvers<void>();
  const probes = new Map<string, string[]>();
  const fx = await fixture(t, async (ctx) => {
    if (roleOf(ctx) !== "lead") return { text: "Done" };
    const messages = ctx.messages as readonly Message[];
    const first = messages.find((message) => message.role === "user");
    const prompt = first ? contentText(first.content) : "";
    if (!prompt.includes("PROBE_")) {
      await release.promise;
      return { text: "Done" };
    }
    if (lastMessage(ctx).message.role === "user") {
      return { toolCalls: [
        tool("read", { path: path.join(repo, "HEAD") }),
        tool("read", { path: "app.txt" }),
        tool("bash", { command: "touch probe-marker.txt" }),
      ] };
    }
    probes.set(prompt.match(/PROBE_\w+/)![0], messages.flatMap((message) =>
      message.role === "toolResult" ? [contentText(message.content)] : []));
    return { text: "Done" };
  });
  const project = await gitProject(fx, "Isolation failure", { privacyTier: "public" });
  const repo = fs.realpathSync(project.repoPath);
  const held = await startTaskWithWorktree(fx, project.projectRef, "Raised");
  const runs = [held.run];
  try {
    await commitFile(held.task.worktreePath!, "secret.txt", "FAIL_SECRET_BODY\n", "FAIL_SECRET_COMMIT");
    const isolate = t.mock.method(fx.host.projects, "isolatePrivateTask", async () => {
      throw new Error("ISOLATION_FAILED");
    });
    await assert.rejects(fx.host.raiseTaskPrivacyTier(held.task.taskRef, "private"), /ISOLATION_FAILED/);
    const pending = fx.host.getTask(held.task.taskRef);
    assert.equal(pending?.privacyTier, "private");
    assert.equal(pending?.gitIsolationPending, true);
    assert.match(await allObjects(repo), /FAIL_SECRET_COMMIT/, "the private commit is still in the shared repository");

    // A public sibling can neither read the shared repository or its own worktree nor run a shell.
    const blocked = await startTaskWithWorktree(fx, project.projectRef, "Blocked sibling", "PROBE_BLOCKED");
    runs.push(blocked.run);
    await blocked.run;
    const [repoRead, treeRead, bash] = probes.get("PROBE_BLOCKED") ?? [];
    assert.match(repoRead ?? "", /cannot be read from public scope/);
    assert.match(treeRead ?? "", /cannot be read from public scope/);
    assert.match(bash ?? "", /still being isolated/);
    assert.equal(fs.existsSync(path.join(blocked.task.worktreePath!, "probe-marker.txt")), false);

    // A retry that succeeds completes the isolation, clears the mark and restores public access.
    isolate.mock.restore();
    assert.equal((await fx.host.raiseTaskPrivacyTier(held.task.taskRef, "private")).gitIsolationPending, false);
    assert.doesNotMatch(await allObjects(repo), /FAIL_SECRET_/);
    const allowed = await startTaskWithWorktree(fx, project.projectRef, "Allowed sibling", "PROBE_ALLOWED");
    runs.push(allowed.run);
    await allowed.run;
    const [repoReadAfter, treeReadAfter, bashAfter] = probes.get("PROBE_ALLOWED") ?? [];
    assert.match(repoReadAfter ?? "", /ref: refs\/heads\//);
    assert.match(treeReadAfter ?? "", /initial/);
    assert.doesNotMatch(bashAfter ?? "", /blocked/i);
    assert.equal(fs.existsSync(path.join(allowed.task.worktreePath!, "probe-marker.txt")), true);
  } finally {
    release.resolve();
    await Promise.all(runs);
  }
});

test("a follow-up queued behind a mid-turn raise waits for Git isolation and runs in the private worktree after resume", TIMEOUT, async (t) => {
  const calls: ScriptedModelCallContext[] = [];
  const release = Promise.withResolvers<void>();
  const fx = await fixture(t, async (ctx) => {
    if (roleOf(ctx) !== "lead") return { text: "Done" };
    calls.push(ctx);
    if (ctx.provider === publicModel.provider) {
      await release.promise;
      return { text: "Done" };
    }
    return lastMessage(ctx).message.role === "user"
      ? { toolCalls: [tool("bash", { command: "echo FOLLOW_UP > follow-up.txt" })] }
      : { text: "Done" };
  }, { autoClassifyFaux: false, extraProviders: [PUBLIC_PROVIDER, PRICED_PROVIDER] });
  fx.host.models.updateDefaults({ defaultModel: publicModel });
  const project = await gitProject(fx, "Follow-up isolation", { privacyTier: "public" });
  const repo = fs.realpathSync(project.repoPath);
  const held = await startTaskWithWorktree(fx, project.projectRef, "Raised mid-turn");
  const { taskRef } = held.task;
  const tree = held.task.worktreePath!;
  let queuedRef: string;
  try {
    await until(() => calls.length === 1, "the public lead turn");
    fx.host.models.updateDefaults({ defaultModel: null });
    t.mock.method(fx.host.projects, "isolatePrivateTask", async () => {
      throw new Error("ISOLATION_FAILED");
    });
    await assert.rejects(fx.host.raiseTaskPrivacyTier(taskRef, "private"), /ISOLATION_FAILED/);
    const queued = await fx.host.instructTask(taskRef, { message: "Private follow-up" });
    assert.equal(queued.instruction?.status, "queued");
    queuedRef = queued.instruction!.instructionRef;
  } finally {
    release.resolve();
  }
  await held.run;

  // Isolation failed again at the follow-up boundary: the task pauses with the follow-up still queued, and no private
  // turn ever ran against the shared repository.
  const paused = fx.host.getTask(taskRef)!;
  assert.equal(paused.status, "paused");
  assert.equal(paused.gitIsolationPending, true);
  assert.match(paused.error ?? "", /Git isolation failed: ISOLATION_FAILED/);
  assert.equal(fx.host.ledger.getInstruction(queuedRef)?.status, "queued");
  assert.deepEqual(calls.map((ctx) => ctx.provider), [publicModel.provider]);
  assert.equal(await commonDir(tree), repo);

  // A resume whose isolation succeeds delivers the follow-up to a private lead inside private.git.
  t.mock.restoreAll();
  const resumed = await fx.host.resumeTask(taskRef, { wait: true });
  assert.notEqual(resumed.status, "paused", resumed.error ?? undefined);
  assert.equal(fx.host.getTask(taskRef)?.gitIsolationPending, false);
  assert.equal(fx.host.ledger.getInstruction(queuedRef)?.status, "completed");
  const privateCalls = calls.filter((ctx) => ctx.provider === pricedModel.provider);
  assert.ok(privateCalls.length > 0);
  assert.match(lastMessage(privateCalls[0]!).text, /Private follow-up/);
  assert.equal(await commonDir(tree), fs.realpathSync(path.join(path.dirname(repo), "private.git")));
  assert.equal(fs.readFileSync(path.join(tree, "follow-up.txt"), "utf8"), "FOLLOW_UP\n");
});

test("private Git syncs never rewind a migrated worktree that has the default branch checked out", TIMEOUT, async (t) => {
  const release = Promise.withResolvers<void>();
  const fx = await fixture(t, async () => {
    await release.promise;
    return { text: "Done" };
  });
  const project = await gitProject(fx, "Default branch worktree", { privacyTier: "public" });
  const { task, run } = await startTaskWithWorktree(fx, project.projectRef, "On default branch");
  try {
    const tree = task.worktreePath!;
    await runGit(["-C", tree, "checkout", project.defaultBranch]);
    await fx.host.raiseTaskPrivacyTier(task.taskRef, "private");
    const privateRepo = path.join(path.dirname(fs.realpathSync(project.repoPath)), "private.git");
    assert.equal(await commonDir(tree), privateRepo);

    await commitFile(tree, "private.txt", "MIGRATED_BODY\n", "MIGRATED_COMMIT");
    const committed = (await runGit(["-C", tree, "rev-parse", "HEAD"])).stdout.trim();
    // Another private Git operation syncs the public default branch into private.git again.
    await fx.host.projects.getBranchHead(project.projectRef, task.branch!);

    assert.equal((await runGit(["-C", tree, "rev-parse", "HEAD"])).stdout.trim(), committed);
    assert.equal((await runGit(["-C", tree, "status", "--short", "--branch"])).stdout.trim(), `## ${project.defaultBranch}`);
    const publicHead = (await runGit(["-C", project.repoPath, "rev-parse", `refs/heads/${project.defaultBranch}`])).stdout.trim();
    assert.notEqual(publicHead, committed);
    assert.equal(
      (await runGit(["-C", privateRepo, "rev-parse", `refs/neul/public-heads/${project.defaultBranch}`])).stdout.trim(),
      publicHead,
    );
    assert.equal((await runGit(["-C", project.repoPath, "for-each-ref", "refs/neul/"])).stdout.trim(), "");
  } finally {
    release.resolve();
    await run;
  }
});

test("isolation stays pending while the shared default branch retains commits a task made on it", TIMEOUT, async (t) => {
  const release = Promise.withResolvers<void>();
  const probes: string[] = [];
  const fx = await fixture(t, async (ctx) => {
    if (roleOf(ctx) !== "lead") return { text: "Done" };
    const first = (ctx.messages as readonly Message[]).find((message) => message.role === "user");
    if (!(first ? contentText(first.content) : "").includes("PROBE")) {
      await release.promise;
      return { text: "Done" };
    }
    if (lastMessage(ctx).message.role === "user") return { toolCalls: [tool("bash", { command: "touch probe-marker.txt" })] };
    for (const message of ctx.messages as readonly Message[]) {
      if (message.role === "toolResult") probes.push(contentText(message.content));
    }
    return { text: "Done" };
  });
  const project = await gitProject(fx, "Default branch commits", { privacyTier: "public" });
  const repo = fs.realpathSync(project.repoPath);
  const held = await startTaskWithWorktree(fx, project.projectRef, "Committed on default");
  const runs = [held.run];
  try {
    const tree = held.task.worktreePath!;
    await runGit(["-C", tree, "checkout", project.defaultBranch]);
    const leaked = await commitFile(tree, "secret.txt", "DEFAULT_SECRET_BODY\n", "DEFAULT_SECRET_COMMIT");
    for (let attempt = 0; attempt < 2; attempt++) {
      await assert.rejects(fx.host.raiseTaskPrivacyTier(held.task.taskRef, "private"), /retains commits the task made on it/);
      const pending = fx.host.getTask(held.task.taskRef);
      assert.equal(pending?.privacyTier, "private");
      assert.equal(pending?.gitIsolationPending, true);
    }
    // Nothing moved: the worktree, the shared branch and the commit stay where they were.
    assert.equal(await commonDir(tree), repo);
    assert.equal((await runGit(["-C", repo, "rev-parse", `refs/heads/${project.defaultBranch}`])).stdout.trim(), leaked);

    // A public sibling stays locked out of the shared repository until the owner resolves it.
    const blocked = await startTaskWithWorktree(fx, project.projectRef, "Blocked sibling", "PROBE");
    runs.push(blocked.run);
    await blocked.run;
    assert.match(probes.join("\n"), /still being isolated/);
    assert.equal(fs.existsSync(path.join(blocked.task.worktreePath!, "probe-marker.txt")), false);
  } finally {
    release.resolve();
    await Promise.all(runs);
  }
});

test("isolating a second task on the default branch never moves the first task's private worktree", TIMEOUT, async (t) => {
  const release = Promise.withResolvers<void>();
  const fx = await fixture(t, async () => {
    await release.promise;
    return { text: "Done" };
  });
  const project = await gitProject(fx, "Shared private default", { privacyTier: "public" });
  const repo = fs.realpathSync(project.repoPath);
  const privateRepo = path.join(path.dirname(repo), "private.git");
  const branchRef = `refs/heads/${project.defaultBranch}`;
  const first = await startTaskWithWorktree(fx, project.projectRef, "First on default");
  const runs = [first.run];
  try {
    const firstTree = first.task.worktreePath!;
    await runGit(["-C", firstTree, "checkout", project.defaultBranch]);
    await fx.host.raiseTaskPrivacyTier(first.task.taskRef, "private");
    assert.equal(await commonDir(firstTree), fs.realpathSync(privateRepo));
    const firstHead = (await runGit(["-C", firstTree, "rev-parse", "HEAD"])).stdout.trim();

    // Public history advances without any task commit on it.
    const advanced = (await runGit([
      "-C", repo, ...TEST_IDENTITY, "commit-tree", `${firstHead}^{tree}`, "-p", firstHead, "-m", "PUBLIC_ADVANCE",
    ])).stdout.trim();
    await runGit(["-C", repo, "update-ref", branchRef, advanced, firstHead]);

    const second = await startTaskWithWorktree(fx, project.projectRef, "Second on default");
    runs.push(second.run);
    const secondTree = second.task.worktreePath!;
    await runGit(["-C", secondTree, "checkout", project.defaultBranch]);
    assert.equal((await fx.host.raiseTaskPrivacyTier(second.task.taskRef, "private")).gitIsolationPending, false);

    // The first worktree's branch, HEAD, index and files are untouched.
    assert.equal((await runGit(["-C", privateRepo, "rev-parse", branchRef])).stdout.trim(), firstHead);
    assert.equal((await runGit(["-C", firstTree, "symbolic-ref", "HEAD"])).stdout.trim(), branchRef);
    assert.equal((await runGit(["-C", firstTree, "rev-parse", "HEAD"])).stdout.trim(), firstHead);
    assert.equal((await runGit(["-C", firstTree, "status", "--porcelain"])).stdout.trim(), "");

    // The second worktree moved onto its own branch at the commit it had checked out, still clean.
    assert.equal(await commonDir(secondTree), fs.realpathSync(privateRepo));
    assert.equal(
      (await runGit(["-C", secondTree, "symbolic-ref", "HEAD"])).stdout.trim(),
      `refs/heads/neul/isolated-${second.uuid}/${project.defaultBranch}`,
    );
    assert.equal((await runGit(["-C", secondTree, "rev-parse", "HEAD"])).stdout.trim(), advanced);
    assert.equal((await runGit(["-C", secondTree, "status", "--porcelain"])).stdout.trim(), "");
  } finally {
    release.resolve();
    await Promise.all(runs);
  }
});

test("isolating a worktree keeps its exact checkout when private Git already advanced the same branch", TIMEOUT, async (t) => {
  const release = Promise.withResolvers<void>();
  const fx = await fixture(t, async () => {
    await release.promise;
    return { text: "Done" };
  });
  const project = await gitProject(fx, "Advanced private default", { privacyTier: "public" });
  const repo = fs.realpathSync(project.repoPath);
  const privateRepo = path.join(path.dirname(repo), "private.git");
  const branchRef = `refs/heads/${project.defaultBranch}`;
  const first = await startTaskWithWorktree(fx, project.projectRef, "Private advances default");
  const runs = [first.run];
  try {
    // A private task advances the default branch in private Git to C2, then switches away from it.
    const firstTree = first.task.worktreePath!;
    await runGit(["-C", firstTree, "checkout", project.defaultBranch]);
    await fx.host.raiseTaskPrivacyTier(first.task.taskRef, "private");
    assert.equal(await commonDir(firstTree), fs.realpathSync(privateRepo));
    const publicTip = (await runGit(["-C", repo, "rev-parse", branchRef])).stdout.trim();
    const advanced = await commitFile(firstTree, "private.txt", "PRIVATE_ADVANCE_BODY\n", "PRIVATE_ADVANCE");
    await runGit(["-C", firstTree, "switch", "-c", "first-elsewhere"]);
    assert.equal((await runGit(["-C", privateRepo, "rev-parse", branchRef])).stdout.trim(), advanced);
    assert.equal((await runGit(["-C", privateRepo, "merge-base", "--is-ancestor", publicTip, advanced])).code, 0);

    // A public task checks out the public default branch at C1 and is raised.
    const second = await startTaskWithWorktree(fx, project.projectRef, "Public on default");
    runs.push(second.run);
    const secondTree = second.task.worktreePath!;
    await runGit(["-C", secondTree, "checkout", project.defaultBranch]);
    assert.equal((await runGit(["-C", secondTree, "rev-parse", "HEAD"])).stdout.trim(), publicTip);
    assert.equal((await fx.host.raiseTaskPrivacyTier(second.task.taskRef, "private")).gitIsolationPending, false);

    // The second worktree keeps C1 as HEAD, with matching index and files, on its own branch.
    assert.equal(await commonDir(secondTree), fs.realpathSync(privateRepo));
    assert.equal((await runGit(["-C", secondTree, "rev-parse", "HEAD"])).stdout.trim(), publicTip);
    assert.equal(
      (await runGit(["-C", secondTree, "symbolic-ref", "HEAD"])).stdout.trim(),
      `refs/heads/neul/isolated-${second.uuid}/${project.defaultBranch}`,
    );
    assert.equal((await runGit(["-C", secondTree, "status", "--porcelain"])).stdout.trim(), "");
    assert.equal(fs.existsSync(path.join(secondTree, "private.txt")), false);
    // Private Git's default branch still holds the first task's commit.
    assert.equal((await runGit(["-C", privateRepo, "rev-parse", branchRef])).stdout.trim(), advanced);
    assert.equal((await runGit(["-C", firstTree, "rev-parse", "HEAD"])).stdout.trim(), advanced);
  } finally {
    release.resolve();
    await Promise.all(runs);
  }
});

test("restart finishes a pending isolation: leftover isolate refs and unreachable objects leave the shared repository", TIMEOUT, async (t) => {
  const fx = await fixture(t, () => ({ text: "Done" }));
  const project = await gitProject(fx, "Isolation restart", { privacyTier: "public" });
  const repo = fs.realpathSync(project.repoPath);
  const created = await fx.host.createTask({ projectRef: project.projectRef, title: "Crashed", prompt: "Hold", autoStart: false });
  assert.equal(created.kind, "created");
  const { taskRef } = created.task;
  const uuid = taskRef.replace(/^task:/, "");
  // A crash after the task's branches and worktrees were gone but before the pins were deleted and the prune ran.
  const writeBlob = async (body: string) => {
    const file = path.join(fx.root, `blob-${crypto.randomUUID()}`);
    fs.writeFileSync(file, body);
    return (await runGit(["-C", repo, "hash-object", "-w", "--", file])).stdout.trim();
  };
  const pinned = await writeBlob("ORPHAN_PINNED_SECRET\n");
  await writeBlob("ORPHAN_LOOSE_SECRET\n");
  await runGit(["-C", repo, "update-ref", `refs/neul/isolate/${uuid}/${crypto.randomUUID()}`, pinned]);
  fx.host.ledger.raiseTaskPrivacyTier(taskRef, "private");
  fx.host.ledger.markTaskGitIsolationPending(taskRef);
  assert.equal(fx.host.getTask(taskRef)?.gitIsolationPending, true);
  const before = await allObjects(repo);
  assert.match(before, /ORPHAN_PINNED_SECRET/);
  assert.match(before, /ORPHAN_LOOSE_SECRET/);

  await fx.restart();

  assert.equal(fx.host.getTask(taskRef)?.gitIsolationPending, false);
  assert.equal((await runGit(["-C", repo, "for-each-ref", "--format=%(refname)", "refs/neul/isolate"])).stdout.trim(), "");
  const objects = await allObjects(repo);
  assert.doesNotMatch(objects, /ORPHAN_PINNED_SECRET/);
  assert.doesNotMatch(objects, /ORPHAN_LOOSE_SECRET/);
});

test("raising a task mid-merge-conflict keeps the base, ours and theirs index stages in the private repository", TIMEOUT, async (t) => {
  const release = Promise.withResolvers<void>();
  const fx = await fixture(t, async (ctx) => {
    if (roleOf(ctx) === "lead") await release.promise;
    return { text: "Done" };
  });
  const project = await gitProject(fx, "Isolation conflict", { privacyTier: "public" });
  const repo = fs.realpathSync(project.repoPath);
  const held = await startTaskWithWorktree(fx, project.projectRef, "Conflicted");
  const tree = held.task.worktreePath!;
  try {
    const theirs = await commitFile(tree, "app.txt", "THEIRS_SECRET\n", "theirs");
    await runGit(["-C", tree, "reset", "--hard", "HEAD~1"]);
    await commitFile(tree, "app.txt", "OURS_SECRET\n", "ours");
    const merge = await runGit(["-C", tree, ...TEST_IDENTITY, "merge", "--no-edit", theirs], { allowFailure: true });
    assert.notEqual(merge.code, 0, "the merge conflicts");
    const stages = (await runGit(["-C", tree, "ls-files", "--stage", "--", "app.txt"])).stdout;
    assert.deepEqual(stages.trim().split("\n").map((line) => line.split(/\s+/)[2]), ["1", "2", "3"]);

    await fx.host.raiseTaskPrivacyTier(held.task.taskRef, "private");

    assert.equal(await commonDir(tree), fs.realpathSync(path.join(path.dirname(repo), "private.git")));
    const show = async (spec: string) => (await runGit(["-C", tree, "show", spec])).stdout;
    assert.equal(await show(":1:app.txt"), "initial\n");
    assert.equal(await show(":2:app.txt"), "OURS_SECRET\n");
    assert.equal(await show(":3:app.txt"), "THEIRS_SECRET\n");
    assert.doesNotMatch(await allObjects(repo), /OURS_SECRET|THEIRS_SECRET/);
  } finally {
    release.resolve();
    await held.run;
  }
});

test("privacy isolation preserves reset commits in ORIG_HEAD and the worktree HEAD reflog", TIMEOUT, async (t) => {
  const release = Promise.withResolvers<void>();
  const fx = await fixture(t, async () => {
    await release.promise;
    return { text: "Done" };
  });
  const project = await gitProject(fx, "Reset recovery");
  const held = await startTaskWithWorktree(fx, project.projectRef, "Rewound");
  const tree = held.task.worktreePath!;
  try {
    const git = async (...args: string[]) => (await runGit(["-C", tree, ...args])).stdout.trim();
    const reflogOnly = await commitFile(tree, "secret.txt", "reflog secret\n", "Reflog only");
    await git("reset", "--hard", "HEAD~1");
    const origHead = await commitFile(tree, "secret.txt", "reset secret\n", "Reset secret");
    const blobs = await Promise.all([reflogOnly, origHead].map((oid) => git("rev-parse", `${oid}:secret.txt`)));
    await git("reset", "--hard", "HEAD~1");

    assert.equal((await fx.host.raiseTaskPrivacyTier(held.task.taskRef, "private")).gitIsolationPending, false);
    assert.equal(await git("show", "ORIG_HEAD:secret.txt"), "reset secret");
    assert.ok((await git("reflog", "--format=%H", "HEAD")).split("\n").includes(reflogOnly));
    assert.equal(await git("show", `${reflogOnly}:secret.txt`), "reflog secret");
    for (const oid of [reflogOnly, origHead, ...blobs]) {
      assert.notEqual((await runGit(["-C", project.repoPath, "cat-file", "-e", oid], { allowFailure: true })).code, 0, oid);
    }
  } finally {
    release.resolve();
    await held.run;
  }
});

test("privacy isolation moves only task stashes and blocks on an ambiguous stash", TIMEOUT, async (t) => {
  const release = Promise.withResolvers<void>();
  let probe: string | undefined;
  const fx = await fixture(t, async (ctx) => {
    if (contentText((ctx.messages as readonly Message[]).find((message) => message.role === "user")?.content ?? "").includes("STASH_PROBE")) {
      const last = lastMessage(ctx).message;
      if (last.role === "user") return { toolCalls: [tool("bash", { command: "touch stash-probe-marker" })] };
      probe = contentText(last.content);
    } else {
      await release.promise;
    }
    return { text: "Done" };
  });
  const project = await gitProject(fx, "Stash isolation");
  const runs: Promise<void>[] = [];
  const start = async (title: string, prompt?: string) => {
    const held = await startTaskWithWorktree(fx, project.projectRef, title, prompt);
    runs.push(held.run);
    return held;
  };
  const git = async (repo: string, ...args: string[]) => (await runGit(["-C", repo, ...args])).stdout.trim();
  const stash = async (tree: string, message: string) => {
    fs.writeFileSync(path.join(tree, "app.txt"), `${message}\n`);
    await git(tree, ...TEST_IDENTITY, "stash", "push", "-m", message);
    return git(tree, "rev-parse", "refs/stash");
  };
  try {
    const held = await start("Raised");
    const sibling = await start("Public sibling");
    const tree = held.task.worktreePath!;
    const siblingTree = sibling.task.worktreePath!;
    const repo = project.repoPath;
    const olderPublic = await stash(siblingTree, "Older public stash");
    const olderSecret = await stash(tree, "Older secret stash");
    const newerPublic = await stash(siblingTree, "Newer public stash");
    const newerSecret = await stash(tree, "WIP secret");
    const secretBlob = await git(repo, "rev-parse", `${newerSecret}:app.txt`);

    assert.equal((await fx.host.raiseTaskPrivacyTier(held.task.taskRef, "private")).gitIsolationPending, false);
    assert.deepEqual((await git(tree, "stash", "list", "--format=%H")).split("\n"), [newerSecret, olderSecret]);
    assert.match(await git(tree, "stash", "list"), /WIP secret/);
    await git(tree, "stash", "pop");
    assert.equal(fs.readFileSync(path.join(tree, "app.txt"), "utf8"), "WIP secret\n");
    assert.deepEqual((await git(repo, "reflog", "show", "--format=%H", "refs/stash")).split("\n"), [newerPublic, olderPublic]);
    for (const oid of [newerSecret, olderSecret, secretBlob]) {
      assert.notEqual((await runGit(["-C", repo, "cat-file", "-e", oid], { allowFailure: true })).code, 0, oid);
    }

    await git(siblingTree, "checkout", "--detach");
    const ambiguous = await stash(siblingTree, "Detached stash on shared base");
    await assert.rejects(fx.host.raiseTaskPrivacyTier(sibling.task.taskRef, "private"), {
      message: "Cannot complete privacy isolation: shared refs/stash contains entries whose task ownership cannot be proved safely.",
    });
    assert.equal(fx.host.getTask(sibling.task.taskRef)?.gitIsolationPending, true);
    assert.equal(await git(repo, "rev-parse", "refs/stash"), ambiguous);
    const blocked = await start("Blocked sibling", "STASH_PROBE");
    await blocked.run;
    assert.match(probe ?? "", /still being isolated/);
    assert.equal(fs.existsSync(path.join(blocked.task.worktreePath!, "stash-probe-marker")), false);
  } finally {
    release.resolve();
    await Promise.all(runs);
  }
});

test("push delivery fast-forwards an earlier push from a public project's private task", TIMEOUT, async (t) => {
  const release = Promise.withResolvers<void>();
  const fx = await fixture(t, async () => {
    await release.promise;
    return { text: "Done" };
  });
  const project = await gitProject(fx, "Private push", { privacyTier: "public" });
  const { projectRef, repoPath, defaultBranch } = project;
  const remote = path.join(fx.root, "delivery.git");
  await runGit(["clone", "--bare", "--", repoPath, remote]);
  await runGit(["-C", repoPath, "remote", "set-url", "origin", remote]);
  await fx.host.updateProject({ projectRef, deliveryMode: "push", grants: { remotePush: true } });
  const { task, run } = await startTaskWithWorktree(fx, projectRef, "Private delivery");
  const { taskRef, worktreePath, branch } = task;
  let candidate: string;
  try {
    assert.ok(worktreePath && branch);
    await fx.host.raiseTaskPrivacyTier(taskRef, "private");
    assert.equal(await commonDir(worktreePath), fs.realpathSync(path.join(path.dirname(repoPath), "private.git")));
    const earlier = await commitFile(worktreePath, "first.txt", "first\n", "First private commit");
    await fx.host.projects.pushTaskBranch({ projectRef, branch, candidateCommit: earlier });
    assert.equal((await runGit(["-C", remote, "rev-parse", branch])).stdout.trim(), earlier);
    candidate = await commitFile(worktreePath, "second.txt", "second\n", "Second private commit");
    for (const oid of [earlier, candidate]) {
      assert.notEqual((await runGit(["-C", repoPath, "cat-file", "-e", oid], { allowFailure: true })).code, 0);
    }
  } finally {
    release.resolve();
    await run;
  }

  const decision = await until(() => fx.host.ledger.listDecisions({ commandScope: taskRef, status: "open" })
    .find(({ kind }) => kind === "unchecked_merge"), "the push decision");
  const approved = await fx.host.resolveDecision(decision.ref, { action: "approve" });
  assert.ok("task" in approved);
  assert.equal(approved.task.status, "completed");
  assert.partialDeepStrictEqual(approved.task.deliveryResult, { kind: "push", candidateCommit: candidate });
  assert.equal((await runGit(["-C", remote, "rev-parse", branch])).stdout.trim(), candidate);
  assert.equal((await runGit(["-C", remote, "rev-parse", defaultBranch])).stdout.trim(), task.baseCommit);
});

test("raising a conflicted task pins its MERGE_HEAD through private repository GC", TIMEOUT, async (t) => {
  const release = Promise.withResolvers<void>();
  const fx = await fixture(t, async () => {
    await release.promise;
    return { text: "Done" };
  });
  const project = await gitProject(fx, "Private merge parent", { privacyTier: "public" });
  const { task, run } = await startTaskWithWorktree(fx, project.projectRef, "Pending merge");
  const tree = task.worktreePath!;
  const repo = project.repoPath;
  try {
    const theirs = await commitFile(tree, "app.txt", "theirs\n", "Off-branch parent");
    await runGit(["-C", tree, "branch", "temporary-merge-parent", theirs]);
    await runGit(["-C", tree, "reset", "--hard", "HEAD~1"]);
    const ours = await commitFile(tree, "app.txt", "ours\n", "Task parent");
    const merge = await runGit([
      "-C", tree, ...TEST_IDENTITY, "merge", "--no-edit", "temporary-merge-parent",
    ], { allowFailure: true });
    assert.equal(merge.code, 1);
    await runGit(["-C", tree, "branch", "-D", "temporary-merge-parent"]);
    await runGit(["-C", tree, "reflog", "expire", "--expire=now", "--all"]);
    assert.equal((await runGit(["-C", tree, "rev-parse", "MERGE_HEAD"])).stdout.trim(), theirs);
    assert.equal((await runGit(["-C", tree, "for-each-ref", "--contains", theirs])).stdout, "");

    await fx.host.raiseTaskPrivacyTier(task.taskRef, "private");

    const privateRepo = fs.realpathSync(path.join(path.dirname(repo), "private.git"));
    assert.equal(await commonDir(tree), privateRepo);
    assert.equal((await runGit(["-C", tree, "rev-parse", "MERGE_HEAD"])).stdout.trim(), theirs);
    await assertPinnedThroughPrivateGc(repo, tree, task.taskRef.replace(/^task:/, ""), theirs);
    for (const [stage, body] of ["initial\n", "ours\n", "theirs\n"].entries()) {
      assert.equal((await runGit(["-C", tree, "show", `:${stage + 1}:app.txt`])).stdout, body);
    }
    fs.writeFileSync(path.join(tree, "app.txt"), "resolved\n");
    await runGit(["-C", tree, "add", "--", "app.txt"]);
    await runGit(["-C", tree, ...TEST_IDENTITY, "commit", "--no-edit"]);
    const [merged, ...parents] = (await runGit(["-C", tree, "rev-list", "--parents", "-n", "1", "HEAD"])).stdout.trim().split(" ");
    assert.deepEqual(parents, [ours, theirs]);
    for (const oid of [ours, theirs, merged!]) {
      assert.notEqual((await runGit(["-C", repo, "cat-file", "-e", oid], { allowFailure: true })).code, 0);
    }
  } finally {
    release.resolve();
    await run;
  }
});

test("restart purges crashed private merge refs and their objects from public repositories", TIMEOUT, async (t) => {
  const fx = await fixture(t, () => ({ text: "Unused" }));
  const project = await gitProject(fx, "Crashed merge", { privacyTier: "public" });
  const orphanProject = await gitProject(fx, "Orphan merge", { privacyTier: "public" });
  const created = await fx.host.createTask({ projectRef: project.projectRef, title: "Merge", prompt: "Hold", autoStart: false });
  assert.equal(created.kind, "created");
  const { taskRef } = created.task;
  await fx.host.raiseTaskPrivacyTier(taskRef, "private");
  const allocation = await fx.host.projects.allocateTaskWorktree(project.projectRef, taskRef);
  const candidate = await commitFile(allocation.worktreePath, "private.txt", "PRIVATE_MERGE_BLOB\n", "PRIVATE_MERGE_COMMIT");
  const privateRepo = await commonDir(allocation.worktreePath);

  fx.host.ledger.markTaskGitIsolationPending(taskRef);
  assert.equal(fx.host.getTask(taskRef)?.gitIsolationPending, true);
  const refs = [
    [project.repoPath, `refs/neul/merge/${taskRef.slice("task:".length)}/${crypto.randomUUID()}`],
    [orphanProject.repoPath, `refs/neul/merge/${crypto.randomUUID()}`],
  ] as const;
  for (const [repo, ref] of refs) {
    await runGit(["-C", repo, "fetch", "--no-tags", "--no-write-fetch-head", privateRepo, `${candidate}:${ref}`]);
    assert.match(await allObjects(repo), /PRIVATE_MERGE_BLOB/);
  }

  await fx.restart();

  assert.equal(fx.host.getTask(taskRef)?.gitIsolationPending, false);
  for (const [repo] of refs) {
    assert.equal((await runGit(["-C", repo, "for-each-ref", "refs/neul/merge"])).stdout, "");
    assert.doesNotMatch(await allObjects(repo), /PRIVATE_MERGE_(?:BLOB|COMMIT)/);
  }
  assert.match(await allObjects(privateRepo), /PRIVATE_MERGE_COMMIT/);
});

test("restart repairs a half-relinked active check worktree before removing it", TIMEOUT, async (t) => {
  const fx = await fixture(t, () => ({ text: "Unused" }));
  const project = await gitProject(fx, "Crashed check relink", { privacyTier: "public" });
  const created = await fx.host.createTask({ projectRef: project.projectRef, title: "Check", prompt: "Hold", autoStart: false });
  assert.equal(created.kind, "created");
  const { taskRef } = created.task;
  const checkId = crypto.randomUUID();
  const prepared = await fx.host.projects.prepareCheckWorktree({
    projectRef: project.projectRef, taskRef, checkId, candidateCommit: project.headCommit!, baseCommit: project.headCommit!,
  });
  assert.ok(prepared.ok);
  const { worktreePath } = prepared;
  const jobRef = mintRef("job");
  fx.host.ledger.createJob({
    jobRef, kind: "check", scopeRef: taskRef, privacyTier: "public", label: "Candidate check",
    cwd: worktreePath, metadata: { checkId },
  });
  const gitLink = path.join(worktreePath, ".git");
  const adminDir = fs.readFileSync(gitLink, "utf8").trim().slice("gitdir: ".length);
  const privateRepo = path.join(path.dirname(project.repoPath), "private.git");
  await runGit(["init", "--bare", "--initial-branch=main", privateRepo]);
  const privateAdmin = path.join(privateRepo, "worktrees", path.basename(adminDir));
  fx.host.ledger.raiseTaskPrivacyTier(taskRef, "private");
  fs.mkdirSync(path.dirname(privateAdmin));
  fs.renameSync(adminDir, privateAdmin);
  assert.equal(fs.existsSync(adminDir), false);
  assert.equal(fs.readFileSync(gitLink, "utf8").trim(), `gitdir: ${adminDir}`);

  await fx.restart();

  assert.equal(fx.host.getTask(taskRef)?.gitIsolationPending, false);
  assert.equal(fx.host.ledger.getJob(jobRef)?.status, "interrupted");
  assert.equal(fs.existsSync(worktreePath), false);
  assert.equal(fs.existsSync(privateAdmin), false);
});

test("push readiness checks the grant against the delivery remote", TIMEOUT, async (t) => {
  const fx = await fixture(t, () => ({ text: "Unused" }));
  const project = await emptyProject(fx, "Remote grant", { deliveryMode: "push" });
  const projectRef = project.projectRef;
  await fx.host.updateProject({ projectRef, grants: { remotePush: true, remoteName: "upstream" } });
  assert.partialDeepStrictEqual((await fx.host.getProjectReadiness(projectRef)).delivery, {
    hasGrant: false, code: "missing_grant", destination: "origin (task branch)",
  });

  await fx.host.updateProject({ projectRef, forge: { kind: "mock", remoteName: "upstream" } });
  const { delivery } = await fx.host.getProjectReadiness(projectRef);
  assert.partialDeepStrictEqual(delivery, { hasGrant: true, destination: "upstream (task branch)" });
  assert.equal(delivery.code, undefined);
});

test("live and recovered check outcomes keep the candidate lead's snapshotted model", TIMEOUT, async (t) => {
  const fx = await fixture(t, (ctx) => {
    if (lastMessage(ctx).message.role === "toolResult") return { text: "Done" };
    return roleOf(ctx) === "impl"
      ? { toolCalls: [tool("write", { path: "candidate.txt", content: "candidate\n" })] }
      : { toolCalls: [tool("delegate", { units: [{ role: "impl", instruction: "Write candidate.txt", label: "impl" }] })] };
  }, { extraProviders: [PRICED_PROVIDER] });
  fx.host.models.updateRoleDefaults({ lead: { model: pricedModel } });
  const project = await gitProject(fx, "Check model snapshot", { checkCommand: "true" });
  const prepare = fx.host.projects.prepareCheckWorktree.bind(fx.host.projects);
  const switched = t.mock.method(fx.host.projects, "prepareCheckWorktree", async (input: Parameters<typeof prepare>[0]) => {
    const workerRef = fx.host.getTask(input.taskRef)?.workerSessionRef;
    assert.ok(workerRef);
    assert.partialDeepStrictEqual(fx.host.ledger.getWorkerSession(workerRef), {
      modelProvider: pricedModel.provider, modelId: pricedModel.modelId,
    });
    fx.host.ledger.updateWorkerSession(workerRef, { modelProvider: scripted.provider, modelId: scripted.modelId });
    return prepare(input);
  });

  const created = await fx.host.createTask({ projectRef: project.projectRef, title: "Check", prompt: "Implement", wait: true });
  assert.equal(created.kind, "created");
  const { taskRef } = created.task;
  await fx.host.waitForTaskIdle(taskRef);
  assert.equal(switched.mock.callCount(), 1);
  const [check] = fx.host.listTaskChecks(taskRef);
  assert.equal(check?.status, "passed");
  const sampleKey = `${CHECK_SAMPLE_PREFIX}${taskRef}:${check!.checkId}`;
  assert.partialDeepStrictEqual(outcome(fx.host, sampleKey), pricedModel);

  // Simulate the crash window between recording the verdict and recording its sample.
  const ledgerPath = fx.host.ledger.path;
  await fx.host.close();
  const db = new DatabaseSync(ledgerPath);
  try {
    db.prepare("DELETE FROM role_outcomes WHERE sample_key = ?").run(sampleKey);
  } finally {
    db.close();
  }
  await fx.restart();

  assert.partialDeepStrictEqual(outcome(fx.host, sampleKey), pricedModel);
});

test("restart migrates and isolates legacy private task Git state before returning", TIMEOUT, async (t) => {
  const fx = await fixture(t, () => ({ text: "Done" }));
  const project = await gitProject(fx, "Legacy isolation", { privacyTier: "public" });
  const created = await fx.host.createTask({
    projectRef: project.projectRef, title: "Legacy private task", prompt: "Hold", autoStart: false,
  });
  assert.equal(created.kind, "created");
  const { taskRef } = created.task;
  const branch = `neul/task/${taskRef.replace(/^task:/, "")}`;
  const tree = path.join(fx.host.statePaths.worktreesDir, project.slug, taskRef.replace(/^task:/, ""));
  await runGit(["-C", project.repoPath, "worktree", "add", "-b", branch, tree, project.defaultBranch]);
  const oid = await commitFile(tree, "legacy.txt", "legacy private data\n", "Legacy private commit");
  const blob = (await runGit(["-C", tree, "rev-parse", "HEAD:legacy.txt"])).stdout.trim();
  const db = new DatabaseSync(fx.host.ledger.path);
  try {
    db.prepare("UPDATE tasks SET privacy_tier = 'private', branch = ?, worktree_path = ? WHERE ref = ?")
      .run(branch, tree, taskRef);
    db.exec("ALTER TABLE tasks DROP COLUMN git_isolated");
  } finally {
    db.close();
  }

  await fx.restart();

  const privateRepo = path.join(path.dirname(fs.realpathSync(project.repoPath)), "private.git");
  assert.partialDeepStrictEqual(fx.host.getTask(taskRef), { gitIsolated: true, gitIsolationPending: false });
  assert.equal(await commonDir(tree), privateRepo);
  await runGit(["-C", privateRepo, "show-ref", "--verify", `refs/heads/${branch}`]);
  await runGit(["-C", privateRepo, "cat-file", "-e", oid]);
  for (const args of [["show-ref", "--verify", `refs/heads/${branch}`], ["cat-file", "-e", oid], ["cat-file", "-e", blob]]) {
    assert.notEqual((await runGit(["-C", project.repoPath, ...args], { allowFailure: true })).code, 0);
  }
});

test("privacy isolation keeps a checked-out scratch branch with no exclusive commits", TIMEOUT, async (t) => {
  const release = Promise.withResolvers<void>();
  const fx = await fixture(t, async () => {
    await release.promise;
    return { text: "Done" };
  });
  const project = await gitProject(fx, "Empty scratch", { privacyTier: "public" });
  const { task, run } = await startTaskWithWorktree(fx, project.projectRef, "Scratch task");
  try {
    const tree = task.worktreePath!;
    await runGit(["-C", tree, "checkout", "-b", "empty-scratch"]);
    await fx.host.raiseTaskPrivacyTier(task.taskRef, "private");

    assert.equal(await commonDir(tree), fs.realpathSync(path.join(path.dirname(project.repoPath), "private.git")));
    assert.equal((await runGit(["-C", tree, "rev-parse", "--verify", "HEAD"])).stdout.trim(), task.baseCommit);
    assert.equal((await runGit(["-C", tree, "status", "--short", "--branch"])).stdout.trim(), "## empty-scratch");
    assert.equal((await runGit(["-C", project.repoPath, "rev-parse", "--verify", "refs/heads/empty-scratch"])).stdout.trim(), task.baseCommit);
  } finally {
    release.resolve();
    await run;
  }
});

test("privacy isolation preserves a public release tag on a rewritten task base", TIMEOUT, async (t) => {
  const release = Promise.withResolvers<void>();
  const fx = await fixture(t, async () => {
    await release.promise;
    return { text: "Done" };
  });
  const { projectRef, repoPath, defaultBranch } = await gitProject(fx, "Rewritten base", { privacyTier: "public" });
  const { task, run } = await startTaskWithWorktree(fx, projectRef, "Older task");
  try {
    const base = task.baseCommit;
    assert.ok(base);
    await runGit(["-C", repoPath, "tag", "v-old-base", base]);
    const replacement = (await runGit([
      "-C", repoPath, ...TEST_IDENTITY, "commit-tree", `${base}^{tree}`, "-m", "Replacement history",
    ])).stdout.trim();
    await runGit(["-C", repoPath, "update-ref", `refs/heads/${defaultBranch}`, replacement, base]);

    await fx.host.raiseTaskPrivacyTier(task.taskRef, "private");

    assert.equal((await runGit(["-C", repoPath, "rev-parse", "--verify", "refs/tags/v-old-base"])).stdout.trim(), base);
  } finally {
    release.resolve();
    await run;
  }
});

test("privacy isolation moves a scratch branch and tag that retain task commits", TIMEOUT, async (t) => {
  const release = Promise.withResolvers<void>();
  const fx = await fixture(t, async () => {
    await release.promise;
    return { text: "Done" };
  });
  const project = await gitProject(fx, "Scratch refs", { privacyTier: "public" });
  const { task, run } = await startTaskWithWorktree(fx, project.projectRef, "Scratch task");
  try {
    const tree = task.worktreePath!;
    const secret = await commitFile(tree, "secret.txt", "scratch secret\n", "Secret commit");
    await runGit(["-C", tree, ...TEST_IDENTITY, "tag", "-a", "secret-tag", "-m", "Secret tag"]);
    await runGit(["-C", tree, ...TEST_IDENTITY, "branch", "--create-reflog", "scratch-secret"]);
    await runGit(["-C", tree, "switch", "scratch-secret"]);
    const descendant = await commitFile(tree, "scratch.txt", "scratch descendant\n", "Scratch commit");
    const scratchLog = path.join(project.repoPath, "logs", "refs", "heads", "scratch-secret");
    assert.ok(fs.existsSync(scratchLog));

    assert.equal((await fx.host.raiseTaskPrivacyTier(task.taskRef, "private")).gitIsolationPending, false);

    assert.equal(fs.existsSync(scratchLog), false);
    const privateRepo = await commonDir(tree);
    for (const [ref, commit] of [["refs/heads/scratch-secret", descendant], ["refs/tags/secret-tag", secret]] as const) {
      assert.equal((await runGit(["-C", privateRepo, "rev-parse", `${ref}^{commit}`])).stdout.trim(), commit);
      assert.notEqual((await runGit(["-C", project.repoPath, "show-ref", "--verify", ref], { allowFailure: true })).code, 0);
      assert.notEqual((await runGit(["-C", project.repoPath, "cat-file", "-e", commit], { allowFailure: true })).code, 0);
    }
  } finally {
    release.resolve();
    await run;
  }
});

test("privacy isolation retries after a checked-out scratch ref was transferred and deleted", TIMEOUT, async (t) => {
  const release = Promise.withResolvers<void>();
  const fx = await fixture(t, async () => {
    await release.promise;
    return { text: "Done" };
  });
  const { projectRef, repoPath } = await gitProject(fx, "Scratch retry", { privacyTier: "public" });
  const { task, run } = await startTaskWithWorktree(fx, projectRef, "Scratch task");
  try {
    const tree = task.worktreePath!;
    const privateRepo = path.join(path.dirname(repoPath), "private.git");
    const ref = "refs/heads/scratch";
    const secret = await commitFile(tree, "secret.txt", "scratch retry secret\n", "Task commit");
    await runGit(["-C", tree, "switch", "-c", "scratch"]);
    const scratch = await commitFile(tree, "scratch.txt", "scratch-only edit\n", "Scratch commit");
    fx.host.ledger.raiseTaskPrivacyTier(task.taskRef, "private");
    await runGit(["init", "--bare", privateRepo]);
    await runGit(["-C", privateRepo, "fetch", "--no-tags", repoPath, ref + ":" + ref]);
    await runGit(["-C", repoPath, "update-ref", "--no-deref", "-d", ref, scratch]);
    assert.equal(await commonDir(tree), fs.realpathSync(repoPath));

    await fx.host.projects.isolatePrivateTask(projectRef, task.taskRef);

    assert.equal(fx.host.getTask(task.taskRef)?.gitIsolationPending, false);
    assert.equal(await commonDir(tree), fs.realpathSync(privateRepo));
    assert.equal((await runGit(["-C", tree, "rev-parse", "HEAD"])).stdout.trim(), scratch);
    assert.equal((await runGit(["-C", tree, "status", "--short", "--branch"])).stdout.trim(), "## scratch");
    assert.doesNotMatch((await runGit(["-C", repoPath, "for-each-ref", "--format=%(refname)"])).stdout, /refs\/heads\/(?:neul\/|scratch)/);
    const objects = await allObjects(repoPath);
    for (const value of [secret, scratch, "scratch retry secret", "scratch-only edit"]) assert.ok(!objects.includes(value), value);
  } finally {
    release.resolve();
    await run;
  }
});

test("privacy isolation removes private entries from a reset scratch branch's reflog", TIMEOUT, async (t) => {
  const release = Promise.withResolvers<void>();
  const fx = await fixture(t, async () => {
    await release.promise;
    return { text: "Done" };
  });
  const { projectRef, repoPath, defaultBranch } = await gitProject(fx, "Reset scratch", { privacyTier: "public" });
  const { task, run, uuid } = await startTaskWithWorktree(fx, projectRef, "Scratch task");
  try {
    const tree = task.worktreePath!;
    await runGit(["-C", repoPath, ...TEST_IDENTITY, "branch", "--create-reflog", "public-history", defaultBranch]);
    const publicLog = path.join(repoPath, "logs/refs/heads/public-history");
    const publicHistory = fs.readFileSync(publicLog, "utf8");
    await runGit(["-C", tree, ...TEST_IDENTITY, "branch", "--create-reflog", "scratch"]);
    await runGit(["-C", tree, "switch", "scratch"]);
    const scratchLog = path.join(repoPath, "logs/refs/heads/scratch");
    const scratchHistory = fs.readFileSync(scratchLog, "utf8");
    const secret = await commitFile(tree, "secret.txt", "reset scratch secret\n", "Secret commit");
    await runGit(["-C", tree, "reset", "--hard", defaultBranch]);
    await runGit(["-C", tree, "update-ref", "-d", "ORIG_HEAD"]);
    assert.ok(fs.readFileSync(scratchLog, "utf8").includes(secret));

    assert.equal((await fx.host.raiseTaskPrivacyTier(task.taskRef, "private")).gitIsolationPending, false);

    const objects = await allObjects(repoPath);
    assert.ok(!objects.includes(secret) && !objects.includes("reset scratch secret"));
    assert.ok((await allObjects(await commonDir(tree))).includes(secret));
    const remaining = fs.readFileSync(scratchLog, "utf8");
    assert.ok(remaining.startsWith(scratchHistory) && !remaining.includes(secret));
    assert.equal(fs.readFileSync(publicLog, "utf8"), publicHistory);
    assert.equal((await runGit(["-C", repoPath, "rev-parse", "refs/heads/scratch"])).stdout.trim(), task.baseCommit);
    await assertPinnedThroughPrivateGc(repoPath, tree, uuid, secret);
  } finally {
    release.resolve();
    await run;
  }
});

test("privacy isolation preserves the autostash of an interrupted rebase", TIMEOUT, async (t) => {
  const release = Promise.withResolvers<void>();
  const fx = await fixture(t, async () => {
    await release.promise;
    return { text: "Done" };
  });
  const { projectRef, repoPath } = await gitProject(fx, "Rebase autostash", { privacyTier: "public" });
  const { task, run } = await startTaskWithWorktree(fx, projectRef, "Rebasing task");
  try {
    const tree = task.worktreePath!;
    await runGit(["-C", tree, "switch", "-c", "rebase-target"]);
    await commitFile(tree, "app.txt", "upstream\n", "Upstream edit");
    await runGit(["-C", tree, "switch", "-"]);
    const original = await commitFile(tree, "app.txt", "task edit\n", "Task edit");
    const dirty = "private pre-rebase edit\n";
    fs.writeFileSync(path.join(tree, "app.txt"), dirty);
    const rebase = await runGit(["-C", tree, ...TEST_IDENTITY, "rebase", "--merge", "--autostash", "rebase-target"], {
      allowFailure: true,
    });
    assert.notEqual(rebase.code, 0);
    const gitDir = (await runGit(["-C", tree, "rev-parse", "--absolute-git-dir"])).stdout.trim();
    const autostash = fs.readFileSync(path.join(gitDir, "rebase-merge/autostash"), "utf8").trim();

    assert.equal((await fx.host.raiseTaskPrivacyTier(task.taskRef, "private")).gitIsolationPending, false);

    const objects = await allObjects(repoPath);
    assert.ok(!objects.includes(autostash) && !objects.includes(dirty));
    await runGit(["-C", tree, ...TEST_IDENTITY, "rebase", "--abort"]);
    assert.equal((await runGit(["-C", tree, "rev-parse", "HEAD"])).stdout.trim(), original);
    assert.equal(fs.readFileSync(path.join(tree, "app.txt"), "utf8"), dirty);
  } finally {
    release.resolve();
    await run;
  }
});

test("privacy isolation preserves MERGE_AUTOSTASH through merge abort", TIMEOUT, async (t) => {
  const release = Promise.withResolvers<void>();
  const fx = await fixture(t, async () => {
    await release.promise;
    return { text: "Done" };
  });
  const { projectRef, repoPath } = await gitProject(fx, "Merge autostash", { privacyTier: "public" });
  const { task, run } = await startTaskWithWorktree(fx, projectRef, "Merging task");
  try {
    const tree = task.worktreePath!;
    await runGit(["-C", tree, "switch", "-c", "merge-target"]);
    const target = await commitFile(tree, "app.txt", "merge target edit\n", "Target edit");
    await runGit(["-C", tree, "switch", "-"]);
    const original = await commitFile(tree, "app.txt", "task edit\n", "Task edit");
    const dirty = "private pre-merge edit\n";
    fs.writeFileSync(path.join(tree, "app.txt"), dirty);
    const merge = await runGit([
      "-C", tree, ...TEST_IDENTITY, "-c", "merge.autoStash=true", "merge", "--autostash", "merge-target",
    ], { allowFailure: true });
    assert.equal(merge.code, 1);
    assert.equal((await runGit(["-C", tree, "status", "--porcelain"])).stdout.trim(), "UU app.txt");
    const autostash = (await runGit(["-C", tree, "rev-parse", "MERGE_AUTOSTASH^{commit}"])).stdout.trim();

    assert.equal((await fx.host.raiseTaskPrivacyTier(task.taskRef, "private")).gitIsolationPending, false);

    const privateRepo = fs.realpathSync(path.join(path.dirname(repoPath), "private.git"));
    assert.equal(await commonDir(tree), privateRepo);
    assert.equal((await runGit(["-C", privateRepo, "cat-file", "-t", autostash])).stdout.trim(), "commit");
    const objects = await allObjects(repoPath);
    for (const value of [autostash, original, target, dirty]) assert.ok(!objects.includes(value), value);
    await runGit(["-C", tree, ...TEST_IDENTITY, "merge", "--abort"]);
    assert.equal((await runGit(["-C", tree, "rev-parse", "HEAD"])).stdout.trim(), original);
    assert.equal((await runGit(["-C", tree, "status", "--porcelain"])).stdout.trim(), "M app.txt");
    assert.equal(fs.readFileSync(path.join(tree, "app.txt"), "utf8"), dirty);
  } finally {
    release.resolve();
    await run;
  }
});

test("privacy isolation preserves a public sibling's worktree HEAD reflog", TIMEOUT, async (t) => {
  const release = Promise.withResolvers<void>();
  const fx = await fixture(t, async () => {
    await release.promise;
    return { text: "Done" };
  });
  const project = await gitProject(fx, "Sibling reflog", { privacyTier: "public" });
  const sibling = await startTaskWithWorktree(fx, project.projectRef, "Public sibling");
  const runs = [sibling.run];
  try {
    const tree = sibling.task.worktreePath!;
    await runGit(["-C", tree, "switch", "--detach"]);
    const oid = await commitFile(tree, "rewound.txt", "sibling history\n", "Rewound sibling commit");
    await runGit(["-C", tree, "reset", "--hard", "HEAD~1"]);
    const raised = await startTaskWithWorktree(fx, project.projectRef, "Raised task");
    runs.push(raised.run);
    const secret = await commitFile(raised.task.worktreePath!, "secret.txt", "private\n", "Private commit");

    await fx.host.raiseTaskPrivacyTier(raised.task.taskRef, "private");

    assert.equal((await runGit(["-C", tree, "show", "ORIG_HEAD:rewound.txt"])).stdout, "sibling history\n");
    assert.ok((await runGit(["-C", tree, "reflog", "--format=%H", "HEAD"])).stdout.split("\n").includes(oid));
    assert.notEqual((await runGit(["-C", project.repoPath, "cat-file", "-e", secret], { allowFailure: true })).code, 0);
  } finally {
    release.resolve();
    await Promise.all(runs);
  }
});

test("an unrelated detached stash does not block a new private task", TIMEOUT, async (t) => {
  const release = Promise.withResolvers<void>();
  const fx = await fixture(t, async () => {
    await release.promise;
    return { text: "Done" };
  });
  const project = await gitProject(fx, "Unrelated stash", { privacyTier: "public" });
  const sibling = await startTaskWithWorktree(fx, project.projectRef, "Stash owner");
  const runs = [sibling.run];
  try {
    const tree = sibling.task.worktreePath!;
    await runGit(["-C", tree, "switch", "--detach"]);
    fs.writeFileSync(path.join(tree, "app.txt"), "public stash\n");
    await runGit(["-C", tree, ...TEST_IDENTITY, "stash", "push", "-m", "Detached stash"]);
    const stash = (await runGit(["-C", project.repoPath, "rev-parse", "refs/stash"])).stdout;

    const created = await fx.host.createTask({
      projectRef: project.projectRef, title: "New private task", prompt: "Start privately", effectiveTier: "private", autoStart: false,
    });
    assert.equal(created.kind, "created");
    const started = fx.host.startTask(created.task.taskRef);
    runs.push(started.then(() => undefined, () => undefined));
    const task = await Promise.race([
      until(() => {
        const current = fx.host.getTask(created.task.taskRef);
        return current?.worktreePath ? current : undefined;
      }, "private task worktree"),
      started.then(() => { throw new Error("Private task exited before its worktree was checked"); }),
    ]);
    assert.partialDeepStrictEqual(task, { privacyTier: "private", gitIsolated: true, gitIsolationPending: false });
    assert.ok(task.worktreePath);
    assert.equal(await commonDir(task.worktreePath), fs.realpathSync(path.join(path.dirname(project.repoPath), "private.git")));
    assert.equal((await runGit(["-C", project.repoPath, "rev-parse", "refs/stash"])).stdout, stash);
  } finally {
    release.resolve();
    await Promise.all(runs);
  }
});

test("push and PR readiness require permission for newly generated task branches", TIMEOUT, async (t) => {
  const fx = await fixture(t, () => ({ text: "Unused" }));
  const { projectRef } = await emptyProject(fx, "Branch grants");
  for (const deliveryMode of ["push", "pr"] as const) {
    await fx.host.updateProject({ projectRef, deliveryMode, grants: { remotePush: true, openPr: true, allowedBranches: ["main"] } });
    const { delivery } = await fx.host.getProjectReadiness(projectRef);
    assert.partialDeepStrictEqual(delivery, { mode: deliveryMode, hasGrant: false, code: "missing_grant" });
    assert.match(delivery.summary, /new task branches.*allowedBranches \["main"\]/);

    await fx.host.updateProject({ projectRef, grants: { allowedBranches: null } });
    const unrestricted = (await fx.host.getProjectReadiness(projectRef)).delivery;
    assert.equal(unrestricted.hasGrant, true);
    assert.equal(unrestricted.code, undefined);
  }
});

test("restart skips completed private Git isolation with an unrelated detached public stash", TIMEOUT, async (t) => {
  const fx = await fixture(t, (ctx) => lastMessage(ctx).message.role === "user"
    ? { toolCalls: [tool("bash", { command: "touch restart-probe" })] } : { text: "Done" });
  const project = await gitProject(fx, "Isolated before restart", { privacyTier: "public" });
  const isolated = await startTaskWithWorktree(fx, project.projectRef, "Isolated task");
  await isolated.run;
  const raised = await fx.host.raiseTaskPrivacyTier(isolated.task.taskRef, "private");
  assert.ok(raised.branch || raised.worktreePath);
  assert.partialDeepStrictEqual(raised, { gitIsolated: true, gitIsolationPending: false });

  const sibling = await startTaskWithWorktree(fx, project.projectRef, "Stash owner");
  await sibling.run;
  const tree = sibling.task.worktreePath!;
  await runGit(["-C", tree, "switch", "--detach"]);
  fs.writeFileSync(path.join(tree, "app.txt"), "public stash\n");
  await runGit(["-C", tree, ...TEST_IDENTITY, "stash", "push", "-m", "Detached stash"]);

  await fx.restart();
  assert.partialDeepStrictEqual(fx.host.getTask(raised.taskRef), { gitIsolated: true, gitIsolationPending: false });
  const probe = await startTaskWithWorktree(fx, project.projectRef, "Public sibling after restart");
  await probe.run;
  assert.ok(fs.existsSync(path.join(probe.task.worktreePath!, "restart-probe")));
});

test("privacy isolation copies a multi-chunk staged blob into private Git", TIMEOUT, async (t) => {
  const release = Promise.withResolvers<void>();
  const fx = await fixture(t, async () => {
    await release.promise;
    return { text: "Done" };
  });
  const project = await gitProject(fx, "Staged blob isolation", { privacyTier: "public" });
  const { task, run } = await startTaskWithWorktree(fx, project.projectRef, "Staged blob task");
  try {
    const tree = task.worktreePath!;
    const body = "staged content\n".repeat(160_000);
    fs.writeFileSync(path.join(tree, "staged.txt"), body);
    await runGit(["-C", tree, "add", "--", "staged.txt"]);
    const oid = (await runGit(["-C", tree, "rev-parse", ":staged.txt"])).stdout.trim();

    await fx.host.raiseTaskPrivacyTier(task.taskRef, "private");
    const privateRepo = path.join(path.dirname(project.repoPath), "private.git");
    assert.equal((await runGit(["-C", privateRepo, "cat-file", "blob", oid])).stdout, body);
    assert.equal((await runGit(["-C", tree, "rev-parse", ":staged.txt"])).stdout.trim(), oid);
  } finally {
    release.resolve();
    await run;
  }
});

test("restart recovers both the initial chat answer and the tracked steer's usage", TIMEOUT, async (t) => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const fx = await fixture(t, async (ctx) => {
    if (lastMessage(ctx).text === "Initial input") {
      entered.resolve();
      await release.promise;
      return { text: "Initial answer" };
    }
    return { text: "Answer to the steer" };
  }, { extraProviders: [PRICED_PROVIDER] });
  fx.host.models.updateRoleDefaults({ principal: { model: pricedModel } });
  const chat = await fx.host.createChat({ privacyTier: "public" });
  const initial = fx.host.sendChatMessage(chat.chatRef, { content: "Initial input", wait: true });
  let steer;
  try {
    await Promise.race([entered.promise, initial.then(() => { throw new Error("Initial turn finished early"); })]);
    steer = await fx.host.sendChatMessage(chat.chatRef, { content: "Steer input", mode: "steer" });
    assert.ok(steer.ok && steer.instruction?.submissionId, steer.error);
  } finally {
    release.resolve();
  }
  const turn = await initial;
  assert.ok(turn.ok && turn.turnRef, turn.error);
  assert.equal(fx.host.ledger.getInstruction(steer.instruction.instructionRef)?.status, "completed");
  assert.equal(fx.host.ledger.getCommand(chat.chatRef, turn.turnRef)?.status, "completed");
  const sampleKey = `chat-turn:${turn.turnRef}`;
  const { inputTokens, outputTokens, costUsd } = outcome(fx.host, sampleKey);
  assert.ok(costUsd && outputTokens > 0);

  const db = new DatabaseSync(fx.host.ledger.path);
  try {
    db.prepare("DELETE FROM role_outcomes WHERE sample_key = ?").run(sampleKey);
  } finally {
    db.close();
  }
  await fx.restart();
  assert.partialDeepStrictEqual(outcome(fx.host, sampleKey), { inputTokens, outputTokens, costUsd, firstPassAccepted: true });
});

test("privacy isolation treats a scratch-branch stash as ambiguous", TIMEOUT, async (t) => {
  const release = Promise.withResolvers<void>();
  const fx = await fixture(t, async () => {
    await release.promise;
    return { text: "Done" };
  });
  const project = await gitProject(fx, "Scratch stash");
  const held = await startTaskWithWorktree(fx, project.projectRef, "Scratch stasher");
  const tree = held.task.worktreePath!;
  try {
    await runGit(["-C", tree, "checkout", "-b", "scratch"]);
    fs.writeFileSync(path.join(tree, "app.txt"), "scratch secret\n");
    await runGit(["-C", tree, ...TEST_IDENTITY, "stash", "push", "-m", "Scratch work"]);
    await runGit(["-C", tree, "checkout", held.task.branch!]);
    const stash = (await runGit(["-C", project.repoPath, "rev-parse", "refs/stash"])).stdout.trim();

    await assert.rejects(fx.host.raiseTaskPrivacyTier(held.task.taskRef, "private"), {
      message: "Cannot complete privacy isolation: shared refs/stash contains entries whose task ownership cannot be proved safely.",
    });
    assert.equal(fx.host.getTask(held.task.taskRef)?.gitIsolationPending, true);
    assert.equal((await runGit(["-C", project.repoPath, "rev-parse", "refs/stash"])).stdout.trim(), stash);
  } finally {
    release.resolve();
    await held.run;
  }
});

test("a private task needs explicit approval before auto-delivery merges it into a public repository", TIMEOUT, async (t) => {
  const release = Promise.withResolvers<void>();
  const fx = await fixture(t, async () => {
    await release.promise;
    return { text: "Done" };
  });
  const project = await gitProject(fx, "Auto public", { privacyTier: "public", checkCommand: "true" });
  const { projectRef, repoPath, defaultBranch } = project;
  await fx.host.updateProject({ projectRef, autoDelivery: true });
  assert.equal(fx.host.getProject(projectRef)?.deliveryMode, "local_merge");
  const { task, run } = await startTaskWithWorktree(fx, projectRef, "Private auto");
  let candidate: string;
  try {
    await fx.host.raiseTaskPrivacyTier(task.taskRef, "private");
    candidate = await commitFile(task.worktreePath!, "feature.txt", "private feature\n", "Private feature");
  } finally {
    release.resolve();
    await run;
  }

  const decision = await until(() => fx.host.ledger.listDecisions({ commandScope: task.taskRef, status: "open" })
    .find(({ kind }) => kind === "merge"), "the private-to-public delivery decision");
  const waiting = fx.host.getTask(task.taskRef)!;
  assert.equal(waiting.status, "waiting_owner");
  assert.equal(waiting.deliveryResult, null);
  assert.equal((await runGit(["-C", repoPath, "rev-parse", defaultBranch])).stdout.trim(), task.baseCommit);
  assert.partialDeepStrictEqual(decision.details, {
    candidateCommit: candidate, deliveryMode: "local_merge", targetBranch: defaultBranch,
    privacyTierCrossing: { from: "private", to: "public" },
  });
  assert.match(String((decision.details as { privacyNotice?: unknown }).privacyNotice),
    /private task's work to main of the public project Auto public/);

  const approved = await fx.host.resolveDecision(decision.ref, { action: "approve" });
  assert.ok("task" in approved);
  assert.equal(approved.task.status, "completed");
  assert.partialDeepStrictEqual(approved.task.deliveryResult, { kind: "local_merge", candidateCommit: candidate });
  const merged = await runGit(["-C", repoPath, "merge-base", "--is-ancestor", candidate, defaultBranch], { allowFailure: true });
  assert.equal(merged.code, 0);
});

test("a tier raise during an approval's delivery preflight makes the public approval stale", TIMEOUT, async (t) => {
  const release = Promise.withResolvers<void>();
  const fx = await fixture(t, async () => {
    await release.promise;
    return { text: "Done" };
  });
  const project = await gitProject(fx, "Preflight raise", { privacyTier: "public" });
  const { projectRef, repoPath, defaultBranch } = project;
  const { task, run } = await startTaskWithWorktree(fx, projectRef, "Raised mid-approval");
  let candidate: string;
  try {
    candidate = await commitFile(task.worktreePath!, "feature.txt", "feature\n", "Feature");
  } finally {
    release.resolve();
    await run;
  }
  const decision = await until(() => fx.host.ledger.listDecisions({ commandScope: task.taskRef, status: "open" })
    .find(({ kind }) => kind === "unchecked_merge"), "the public delivery decision");
  assert.equal((decision.details as { privacyTierCrossing?: unknown }).privacyTierCrossing, undefined);

  // The raise lands after the approval read the task's tier but before delivery completes.
  const isSelfRepo = fx.host.projects.isSelfRepo.bind(fx.host.projects);
  let raised = false;
  t.mock.method(fx.host.projects, "isSelfRepo", async (...args: Parameters<typeof isSelfRepo>) => {
    if (!raised) {
      raised = true;
      fx.host.ledger.raiseTaskPrivacyTier(task.taskRef, "private");
    }
    return isSelfRepo(...args);
  });
  const error = await fx.host.resolveDecision(decision.ref, { action: "approve" }).then(() => undefined, (e: unknown) => e);
  assert.equal(raised, true);
  assert.ok(error instanceof StaleDecisionError, String(error));
  assert.equal((await runGit(["-C", repoPath, "rev-parse", defaultBranch])).stdout.trim(), task.baseCommit, "nothing merged");
  assert.equal(fx.host.getTask(task.taskRef)?.deliveryResult, null);
  assert.equal(fx.host.ledger.getDecision(decision.ref)?.status, "cancelled");
  const fresh = fx.host.ledger.listDecisions({ commandScope: task.taskRef, status: "open" })
    .find(({ kind }) => kind === "unchecked_merge");
  assert.ok(fresh, "a fresh approval is opened");
  assert.equal(error.freshDecisionRef, fresh.ref);
  assert.equal(fresh.privacyTier, "private");
  assert.partialDeepStrictEqual(fresh.details, {
    candidateCommit: candidate, privacyTierCrossing: { from: "private", to: "public" },
  });
});

test("raising a queued task of a repository-less public project leaves no isolation pending", TIMEOUT, async (t) => {
  const results: string[] = [];
  const fx = await fixture(t, (ctx) => {
    if (lastMessage(ctx).message.role !== "toolResult") {
      return { toolCalls: [
        tool("bash", { command: `touch ${path.join(fx.cwd, "bash-marker.txt")}` }),
        tool("write", { path: path.join(fx.cwd, "write-marker.txt"), content: "ok\n" }),
      ] };
    }
    results.push(...(ctx.messages as readonly Message[])
      .flatMap((message) => message.role === "toolResult" ? [contentText(message.content)] : []));
    return { text: "Done" };
  }, { autoClassifyFaux: false, extraProviders: [PUBLIC_PROVIDER] });
  const project = await emptyProject(fx, "Failed import", { privacyTier: "public" });
  const created = await fx.host.createTask({ projectRef: project.projectRef, title: "Queued", prompt: "Wait", autoStart: false });
  assert.equal(created.kind, "created");
  const { taskRef } = created.task;
  // The import failed: no repository on disk and no Git state for the queued task.
  fx.host.ledger.upsertProject({ ...fx.host.getProject(project.projectRef)!, status: "error", lastError: "import failed" });
  fs.rmSync(project.repoPath, { recursive: true, force: true });

  const raised = await fx.host.raiseTaskPrivacyTier(taskRef, "private");
  assert.equal(raised.privacyTier, "private");
  assert.equal(raised.gitIsolationPending, false);

  const chat = await fx.host.createChat({ privacyTier: "public" });
  const turn = await fx.host.sendChatMessage(chat.chatRef, { content: "Write markers", wait: true });
  assert.equal(turn.ok, true, turn.error);
  assert.ok(!results.some((text) => /still being isolated/.test(text)), results.join("\n"));
  assert.equal(fs.existsSync(path.join(fx.cwd, "bash-marker.txt")), true);
  assert.equal(fs.readFileSync(path.join(fx.cwd, "write-marker.txt"), "utf8"), "ok\n");
});

test("pausing during lead conversation setup requeues an instruction for the next resume", TIMEOUT, async (t) => {
  const prompts: string[] = [];
  let harness: Harness | undefined;
  const open = Harness.open;
  const openMock = t.mock.method(Harness, "open", async (...args: Parameters<typeof open>) => {
    harness = await open(...args);
    return harness;
  });
  const fx = await fixture(t, (ctx) => {
    prompts.push(lastMessage(ctx).text);
    return { text: "Done" };
  });
  openMock.mock.restore();
  assert.ok(harness);
  const project = await emptyProject(fx, "Interrupted resume");
  const created = await fx.host.createTask({ projectRef: project.projectRef, title: "Resume", prompt: "Start", autoStart: false });
  assert.equal(created.kind, "created");
  const { taskRef } = created.task;
  await fx.host.pauseTask(taskRef);
  const message = "Deliver this after resume";
  const { instruction } = await fx.host.instructTask(taskRef, { message });
  assert.equal(instruction?.status, "queued");

  const creating = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const create = harness.createConversation.bind(harness);
  t.mock.method(harness, "createConversation", async (...args: Parameters<typeof create>) => {
    creating.resolve();
    await release.promise;
    return create(...args);
  });
  const paused = Promise.withResolvers<void>();
  const update = fx.host.ledger.updateTask.bind(fx.host.ledger);
  t.mock.method(fx.host.ledger, "updateTask", (...args: Parameters<typeof update>) => {
    const task = update(...args);
    if (args[0] === taskRef && args[1].status === "paused") paused.resolve();
    return task;
  });

  const first = fx.host.resumeTask(taskRef, { wait: true });
  let pause: Promise<TaskRecord> | undefined;
  try {
    await Promise.race([creating.promise, first.then(() => assert.fail("Resume ended before conversation setup"))]);
    assert.equal(fx.host.ledger.getInstruction(instruction!.instructionRef)?.status, "dispatched");
    pause = fx.host.pauseTask(taskRef);
    await paused.promise;
  } finally {
    release.resolve();
    await Promise.all([first, pause]);
  }
  assert.equal((await first).status, "paused");
  assert.equal(fx.host.ledger.getInstruction(instruction!.instructionRef)?.status, "queued");
  assert.deepEqual(prompts, []);

  t.mock.restoreAll();
  const resumed = await fx.host.resumeTask(taskRef, { wait: true });
  assert.notEqual(resumed.status, "failed", resumed.error ?? undefined);
  assert.notEqual(resumed.status, "paused", resumed.error ?? undefined);
  assert.deepEqual(prompts, [message]);
  assert.equal(fx.host.ledger.getInstruction(instruction!.instructionRef)?.status, "completed");
});

test("requested changes stay queued for the lead when the resume finds no eligible model", TIMEOUT, async (t) => {
  const note = "Fix edge case X";
  const release = Promise.withResolvers<void>();
  const calls: ScriptedModelCallContext[] = [];
  const fx = await fixture(t, async (ctx) => {
    calls.push(ctx);
    await release.promise;
    return { text: "Done" };
  }, { autoClassifyFaux: false, extraProviders: [PRICED_PROVIDER] });
  const { models } = fx.host;
  models.updateDefaults({ defaultModel: null });
  const project = await gitProject(fx, "Changes queued", { privacyTier: "private" });
  const { task, run } = await startTaskWithWorktree(fx, project.projectRef, "Needs changes");
  try {
    await commitFile(task.worktreePath!, "feature.txt", "feature\n", "Feature");
  } finally {
    release.resolve();
    await run;
  }
  const decision = await until(() => fx.host.ledger.listDecisions({ commandScope: task.taskRef, status: "open" })
    .find(({ kind }) => kind === "unchecked_merge"), "the delivery decision");

  // The only private model is downgraded, so the resumed lead gets no model.
  await models.updateCatalogModel(pricedModel.provider, pricedModel.modelId, { privacyTierOverride: "public" });
  const resolved = await fx.host.resolveDecision(decision.ref, { action: "request_changes", note });
  assert.equal(resolved.decision.status, "resolved");
  await fx.host.waitForTaskIdle(task.taskRef);
  assert.equal(fx.host.getTask(task.taskRef)?.status, "paused");
  assert.ok(fx.host.ledger.listEvents({ type: "model.denied", ref: task.taskRef }).length > 0);
  const saved = fx.host.ledger.listInstructions(task.taskRef).find(({ content }) => content === note);
  assert.ok(saved, "the note is stored as an instruction");
  assert.equal(fx.host.ledger.getInstruction(saved.instructionRef)?.status, "queued");
  assert.ok(!calls.some((ctx) => JSON.stringify(ctx.messages).includes(note)));

  await models.updateCatalogModel(pricedModel.provider, pricedModel.modelId, { privacyTierOverride: null });
  await fx.host.resumeTask(task.taskRef, { wait: true });
  await fx.host.waitForTaskIdle(task.taskRef);
  assert.ok(calls.some((ctx) => ctx.provider === pricedModel.provider && lastMessage(ctx).text.includes(note)),
    "the lead receives the requested changes");
  assert.equal(fx.host.ledger.getInstruction(saved.instructionRef)?.status, "completed");
});

test("privacy isolation drops only task entries from the shared HEAD reflog", TIMEOUT, async (t) => {
  const release = Promise.withResolvers<void>();
  const fx = await fixture(t, async () => {
    await release.promise;
    return { text: "Done" };
  });
  const project = await gitProject(fx, "Shared HEAD reflog");
  const repo = project.repoPath;
  const held = await startTaskWithWorktree(fx, project.projectRef, "HEAD reflog task");
  const git = async (...args: string[]) => (await runGit(["-C", repo, ...args])).stdout.trim();
  try {
    const base = held.task.baseCommit!;
    const secret = await commitFile(held.task.worktreePath!, "secret.txt", "head secret\n", "Task secret");
    const main = `refs/heads/${project.defaultBranch}`;
    await git("config", "core.logAllRefUpdates", "always");
    const publicHead = await git(...TEST_IDENTITY, "commit-tree", "-p", base, "-m", "Public head", `${base}^{tree}`);
    await git("update-ref", "-m", "public", main, publicHead);
    await git("update-ref", "-m", "rewrite", main, base);
    await git("update-ref", "-m", "task", main, secret);
    await git("update-ref", "-m", "restore", main, base);
    await git("config", "--unset", "core.logAllRefUpdates");
    // Only the shared HEAD reflog retains the public commit.
    fs.rmSync(path.join(repo, "logs", main));
    assert.deepEqual((await git("log", "-g", "--format=%H", "HEAD")).split("\n").slice(0, 4), [base, secret, base, publicHead]);

    assert.equal((await fx.host.raiseTaskPrivacyTier(held.task.taskRef, "private")).gitIsolationPending, false);
    const headLog = (await git("log", "-g", "--format=%H", "HEAD")).split("\n");
    assert.ok(headLog.includes(publicHead));
    assert.ok(!headLog.includes(secret));
    assert.equal(await git("cat-file", "-t", publicHead), "commit");
    assert.notEqual((await runGit(["-C", repo, "cat-file", "-e", secret], { allowFailure: true })).code, 0);
  } finally {
    release.resolve();
    await held.run;
  }
});

/**
 * A reflog-only task commit migrated into private Git stays there through every reflog expiring and an aggressive
 * prune, pinned only under the private task-history namespace, which never appears in the shared repository.
 */
async function assertPinnedThroughPrivateGc(sharedRepo: string, tree: string, uuid: string, commit: string) {
  const privateRepo = await commonDir(tree);
  const pin = `refs/neul/task-history/${uuid}/${commit}`;
  assert.equal((await runGit(["-C", privateRepo, "rev-parse", pin])).stdout.trim(), commit);
  assert.equal((await runGit(["-C", sharedRepo, "for-each-ref", "refs/neul/task-history"])).stdout, "");
  await runGit(["-C", tree, "update-ref", "-d", "ORIG_HEAD"], { allowFailure: true });
  await runGit(["-C", tree, "reflog", "expire", "--expire=now", "--expire-unreachable=now", "--all"]);
  await runGit(["-C", privateRepo, "gc", "--prune=now"]);
  assert.equal((await runGit(["-C", privateRepo, "cat-file", "-t", commit])).stdout.trim(), "commit");
  // Fails on any missing tree or blob, so the migrated commit is intact, not just present.
  await runGit(["-C", privateRepo, "rev-list", "--objects", commit]);
}

test("privacy isolation moves task commits out of the reset default branch's reflog and pins them in private Git", TIMEOUT, async (t) => {
  const release = Promise.withResolvers<void>();
  const fx = await fixture(t, async () => {
    await release.promise;
    return { text: "Done" };
  });
  const { projectRef, repoPath, defaultBranch } = await gitProject(fx, "Reset default", { privacyTier: "public" });
  const main = `refs/heads/${defaultBranch}`;
  const mainLog = path.join(repoPath, "logs", main);
  const initialHead = (await runGit(["-C", repoPath, "rev-parse", main])).stdout.trim();
  const emptyTree = (await runGit(["-C", repoPath, "rev-parse", `${main}^{tree}`])).stdout.trim();
  const publicCommit = (await runGit(["-C", repoPath, ...TEST_IDENTITY, "commit-tree", emptyTree, "-p", initialHead, "-m", "public commit"])).stdout.trim();
  await runGit(["-C", repoPath, "update-ref", "--create-reflog", "-m", "public entry", main, publicCommit, initialHead]);
  const publicHistory = fs.readFileSync(mainLog, "utf8");
  assert.match(publicHistory, /public entry/);
  const { task, run, uuid } = await startTaskWithWorktree(fx, projectRef, "Default reflog task");
  try {
    const tree = task.worktreePath!;
    const base = task.baseCommit!;
    await runGit(["-C", tree, "checkout", defaultBranch]);
    const secret = await commitFile(tree, "secret.txt", "DEFAULT_REFLOG_SECRET\n", "Default reflog secret");
    await runGit(["-C", tree, "reset", "--hard", base]);
    await runGit(["-C", tree, "update-ref", "-d", "ORIG_HEAD"]);
    assert.ok(fs.readFileSync(mainLog, "utf8").includes(secret));

    assert.equal((await fx.host.raiseTaskPrivacyTier(task.taskRef, "private")).gitIsolationPending, false);
    await runGit(["-C", repoPath, "gc", "--prune=now"]);

    const objects = await allObjects(repoPath);
    assert.ok(!objects.includes(secret) && !objects.includes("DEFAULT_REFLOG_SECRET"));
    assert.notEqual((await runGit(["-C", repoPath, "cat-file", "-e", secret], { allowFailure: true })).code, 0);
    const remaining = fs.readFileSync(mainLog, "utf8");
    assert.match(remaining, new RegExp(`^[0-9a-f]+ ${base} .*\\tpublic entry\\n`));
    assert.ok(!remaining.includes(secret), `expected secret removed from remaining:\n${remaining}`);
    assert.equal((await runGit(["-C", repoPath, "rev-parse", main])).stdout.trim(), base);
    assert.equal((await runGit(["-C", tree, "show", `${secret}:secret.txt`])).stdout, "DEFAULT_REFLOG_SECRET\n");
    await assertPinnedThroughPrivateGc(repoPath, tree, uuid, secret);
  } finally {
    release.resolve();
    await run;
  }
});

test("a check job created after a mid-preparation raise is private and never discloses its output to public callers", TIMEOUT, async (t) => {
  const release = Promise.withResolvers<void>();
  const fx = await fixture(t, async () => {
    await release.promise;
    return { text: "Done" };
  });
  const project = await gitProject(fx, "Check race", { privacyTier: "public", checkCommand: "printf CHECK_RACE_SECRET" });
  const { task, run } = await startTaskWithWorktree(fx, project.projectRef, "Check race task");
  const taskRef = task.taskRef;
  await commitFile(task.worktreePath!, "candidate.txt", "candidate\n", "Candidate commit");
  release.resolve();
  await run;
  await fx.host.waitForTaskIdle(taskRef);
  const commit = fx.host.projects.commitWorktreeChanges.bind(fx.host.projects);
  let raises = 0;
  t.mock.method(fx.host.projects, "commitWorktreeChanges", async (...args: Parameters<typeof commit>) => {
    // The raise lands while the check freezes its candidate, before its job row exists.
    if (raises++ === 0) await fx.host.raiseTaskPrivacyTier(taskRef, "private");
    return commit(...args);
  });
  try {
    const check = await fx.host.runTaskCheck(taskRef);
    assert.equal(raises, 1);
    assert.equal(check.status, "passed");
    const job = fx.host.ledger.getJob(check.jobRef!);
    assert.equal(job?.privacyTier, "private");
    assert.ok(job?.artifactRef);
    for (const ref of [job.jobRef, job.artifactRef]) {
      assert.throws(() => fx.host.resolveRef(ref, { scope: taskRef, privacyTier: "public" }), { reason: "privacy_tier" });
    }
    assert.match(JSON.stringify(fx.host.resolveRef(job.jobRef, { scope: taskRef, privacyTier: "private" })), /CHECK_RACE_SECRET/);

    // Even a job row left behind its attached artifact's tier never discloses that artifact to an under-tier caller.
    const staleScope = mintRef("chat");
    const staleJob = mintRef("job");
    fx.host.ledger.createJob({ jobRef: staleJob, kind: "shell", scopeRef: staleScope, privacyTier: "public", label: "Stale" });
    const artifact = mintRef("artifact");
    fx.host.ledger.registerRef({ ref: artifact, scope: staleScope, privacyTier: "private" });
    fx.host.ledger.updateJob(staleJob, { artifactRef: artifact });
    assert.equal(fx.host.ledger.getJob(staleJob)?.privacyTier, "public");
    assert.throws(() => fx.host.resolveRef(staleJob, { scope: staleScope, privacyTier: "public" }), { reason: "privacy_tier" });
  } finally {
    release.resolve();
    await run;
  }
});

/** A sibling lead prompted with `PROBE_<name>` runs one shell command; returns its tool result by probe name. */
function probeSiblings() {
  const results = new Map<string, string>();
  const handle = (ctx: ScriptedModelCallContext): { toolCalls: ScriptedToolCall[] } | { text: string } | undefined => {
    const first = (ctx.messages as readonly Message[]).find((message) => message.role === "user");
    const probe = first ? /PROBE_\w+/.exec(contentText(first.content))?.[0] : undefined;
    if (!probe) return undefined;
    if (lastMessage(ctx).message.role === "user") return { toolCalls: [tool("bash", { command: "touch probe-marker.txt" })] };
    results.set(probe, lastMessage(ctx).text);
    return { text: "Done" };
  };
  return { results, handle };
}

async function runProbe(fx: Fixture, projectRef: string, name: string, runs: Promise<void>[]) {
  const probe = await startTaskWithWorktree(fx, projectRef, name, name);
  runs.push(probe.run);
  await probe.run;
  return fs.existsSync(path.join(probe.task.worktreePath!, "probe-marker.txt"));
}

test("isolation stays pending while a shared remote-tracking or task ref retains the raised task's commits", TIMEOUT, async (t) => {
  const release = Promise.withResolvers<void>();
  const probes = probeSiblings();
  const fx = await fixture(t, async (ctx) => {
    if (roleOf(ctx) !== "lead") return { text: "Done" };
    const probed = probes.handle(ctx);
    if (probed) return probed;
    await release.promise;
    return { text: "Done" };
  });
  const project = await gitProject(fx, "Shared retention", { privacyTier: "public" });
  const repo = fs.realpathSync(project.repoPath);
  const held = await startTaskWithWorktree(fx, project.projectRef, "Raised");
  const runs = [held.run];
  try {
    const commit = await commitFile(held.task.worktreePath!, "secret.txt", "RETAINED_SECRET_BODY\n", "RETAINED_SECRET_COMMIT");
    for (const ref of ["refs/remotes/origin/feature", "refs/heads/neul/shared-copy"]) {
      await runGit(["-C", repo, "update-ref", ref, commit]);
      await assert.rejects(fx.host.raiseTaskPrivacyTier(held.task.taskRef, "private"),
        new RegExp(`shared ref ${ref} still retains task commit ${commit}`));
      assert.partialDeepStrictEqual(fx.host.getTask(held.task.taskRef), { privacyTier: "private", gitIsolationPending: true });
      assert.match(await allObjects(repo), /RETAINED_SECRET_COMMIT/);
      // A public sibling branched cleanly from the base stays blocked, and its branch never counts as retaining.
      assert.equal(await runProbe(fx, project.projectRef, `PROBE_BLOCKED_${ref.split("/")[1]}`, runs), false);
      await runGit(["-C", repo, "update-ref", "-d", ref]);
    }
    assert.match(probes.results.get("PROBE_BLOCKED_remotes") ?? "", /still being isolated/);
    assert.match(probes.results.get("PROBE_BLOCKED_heads") ?? "", /still being isolated/);

    // With the shared refs gone, a retry completes the isolation and restores public access.
    assert.equal((await fx.host.raiseTaskPrivacyTier(held.task.taskRef, "private")).gitIsolationPending, false);
    assert.doesNotMatch(await allObjects(repo), /RETAINED_SECRET_/);
    assert.equal(await runProbe(fx, project.projectRef, "PROBE_ALLOWED", runs), true);
  } finally {
    release.resolve();
    await Promise.all(runs);
  }
});

test("isolation blocks on retained remote, sibling and orphaned reflogs before moving the task", TIMEOUT, async (t) => {
  const release = Promise.withResolvers<void>();
  const probes = probeSiblings();
  const fx = await fixture(t, async (ctx) => {
    const probed = probes.handle(ctx);
    if (probed) return probed;
    await release.promise;
    return { text: "Done" };
  });
  const project = await gitProject(fx, "Shared reflog retention", { privacyTier: "public" });
  const repo = fs.realpathSync(project.repoPath);
  const git = (...args: string[]) => runGit(["-C", repo, ...TEST_IDENTITY, ...args]);
  await git("config", "core.logAllRefUpdates", "always");
  const held = await startTaskWithWorktree(fx, project.projectRef, "Raised");
  const { taskRef, branch, baseCommit, worktreePath } = held.task;
  const runs = [held.run];
  try {
    const commit = await commitFile(worktreePath!, "secret.txt", "REFLOG_SECRET\n", "Reflog secret");
    const taskLog = path.join(repo, "logs", "refs", "heads", branch!);
    assert.ok(fs.existsSync(taskLog));
    for (const [name, ref] of [
      ["remote", "refs/remotes/origin/moved"],
      ["sibling", "refs/heads/neul/moved"],
      ["orphan", "refs/neul/orphaned"],
    ] as const) {
      await git("update-ref", ref, commit);
      await git("update-ref", ref, baseCommit!);
      const log = path.join(repo, "logs", ref);
      if (name === "orphan") {
        // Preserve just the reset entry so the secret appears only as the old OID.
        const saved = fs.readFileSync(log, "utf8").trimEnd().split("\n").at(-1)!;
        await git("update-ref", "-d", ref);
        fs.mkdirSync(path.dirname(log), { recursive: true });
        fs.writeFileSync(log, `${saved}\n`);
      }
      await assert.rejects(fx.host.raiseTaskPrivacyTier(taskRef, "private"),
        new RegExp(`shared reflog ${ref} still retains task commit ${commit}`));
      assert.equal(fx.host.getTask(taskRef)?.gitIsolationPending, true);
      assert.equal(fx.host.getTaskDetail(taskRef)?.candidateRepoPath, path.join(path.dirname(project.repoPath), "private.git"));
      assert.equal(await commonDir(worktreePath!), repo);
      assert.equal(await runProbe(fx, project.projectRef, `PROBE_${name}`, runs), false);
      assert.match(probes.results.get(`PROBE_${name}`) ?? "", /still being isolated/);
      fs.rmSync(log, { force: true });
    }
    assert.equal((await fx.host.raiseTaskPrivacyTier(taskRef, "private")).gitIsolationPending, false);
    assert.equal(fs.existsSync(taskLog), false);
    assert.equal(await hasObject(repo, commit), false);
    assert.equal(await runProbe(fx, project.projectRef, "PROBE_ALLOWED", runs), true);
  } finally {
    release.resolve();
    await Promise.all(runs);
  }
});

test("a raise defers Git isolation while a background shell writes in the task worktree and finishes it on exit", TIMEOUT, async (t) => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const probes = probeSiblings();
  let launched = false;
  const fx = await fixture(t, async (ctx) => {
    if (roleOf(ctx) !== "lead") return { text: "Done" };
    const probed = probes.handle(ctx);
    if (probed) return probed;
    if (!launched) {
      launched = true;
      return { toolCalls: [tool("bash", {
        command: "while [ ! -f release-shell ]; do sleep 0.05; done; echo written > shell-output.txt; git add shell-output.txt",
        background: true,
      })] };
    }
    entered.resolve();
    await release.promise;
    return { text: "Done" };
  });
  const project = await gitProject(fx, "Deferred isolation", { privacyTier: "public" });
  const repo = fs.realpathSync(project.repoPath);
  const created = await fx.host.createTask({ projectRef: project.projectRef, title: "Writer", prompt: "Run shell", autoStart: false });
  assert.equal(created.kind, "created");
  const { taskRef } = created.task;
  const run = fx.host.startTask(taskRef).then(() => undefined, () => undefined);
  const runs = [run];
  try {
    await Promise.race([entered.promise, run.then(() => assert.fail("Lead did not reach the shell result"))]);
    const [job] = fx.host.ledger.listJobs({ scopeRef: taskRef, kind: "shell", status: "running" });
    assert.ok(job?.cwd);

    // The raise returns at once, but never relinks the worktree under the running shell.
    assert.partialDeepStrictEqual(await fx.host.raiseTaskPrivacyTier(taskRef, "private"),
      { privacyTier: "private", gitIsolationPending: true });
    assert.equal(await commonDir(job.cwd), repo);
    assert.equal(await runProbe(fx, project.projectRef, "PROBE_BLOCKED", runs), false);
    assert.match(probes.results.get("PROBE_BLOCKED") ?? "", /still being isolated/);
    assert.equal(fx.host.getTask(taskRef)?.gitIsolationPending, true);
    assert.equal(fx.host.getJob(job.jobRef)?.status, "running");

    // Once the shell exits, isolation completes on its own, and a task event tells an open Board to refresh.
    const isolationEvents = () => fx.host.ledger.listEvents()
      .filter((event) => event.ref === taskRef && event.type === "task.git_isolation_changed")
      .map((event) => (event.data as { gitIsolationPending: boolean }).gitIsolationPending);
    const pendingSince = fx.host.getTask(taskRef)!.updatedAt;
    fs.writeFileSync(path.join(job.cwd, "release-shell"), "");
    await until(() => fx.host.getTask(taskRef)?.gitIsolationPending === false, "the deferred isolation to finish");
    assert.equal(isolationEvents().at(-1), false);
    assert.ok(fx.host.getTask(taskRef)!.updatedAt >= pendingSince);
    assert.equal(fx.host.getJob(job.jobRef)?.status, "completed");
    assert.equal(await commonDir(job.cwd), fs.realpathSync(path.join(path.dirname(project.repoPath), "private.git")));
    assert.equal(fs.readFileSync(path.join(job.cwd, "shell-output.txt"), "utf8"), "written\n");
    assert.match((await runGit(["-C", job.cwd, "diff", "--cached", "--name-only"])).stdout, /shell-output\.txt/);
    assert.equal(await runProbe(fx, project.projectRef, "PROBE_ALLOWED", runs), true);
  } finally {
    release.resolve();
    await Promise.all(runs);
  }
});

for (const mode of ["foreground", "background", "restart", "foreground restart"] as const) {
  test(`Git isolation waits for a lingering ${mode} shell group after its leader completes`, TIMEOUT, async (t) => {
    const foreground = mode.startsWith("foreground");
    const restart = mode.endsWith("restart");
    const releaseLead = Promise.withResolvers<void>();
    let launched = false;
    let returned = false;
    const fx = await fixture(t, async () => {
      if (!launched) {
        launched = true;
        return { toolCalls: [tool("bash", {
          command: `echo parent > marker1; (while [ ! -f '${releaseShell}' ]; do sleep 0.05; done; echo child > marker2) >/dev/null 2>&1 </dev/null &`,
          background: !foreground,
        })] };
      }
      returned = true;
      await releaseLead.promise;
      return { text: "Done" };
    }, { preserveShellProcessesOnClose: restart });
    const releaseShell = path.join(fx.root, "release-shell");
    const project = await gitProject(fx, "Lingering shell group", { privacyTier: "public" });
    const { task, run } = await startTaskWithWorktree(fx, project.projectRef, "Shell with a lingering child");
    const { taskRef } = task;
    const worktree = task.worktreePath!;
    try {
      await until(() => returned, "the shell tool call to return");
      const job = await until(
        () => fx.host.ledger.listJobs({
          scopeRef: taskRef, kind: "shell", status: "completed", includeForegroundLingering: true,
        })[0],
        "the parent shell to complete",
      );
      assert.equal(job.metadata?.lingeringGroup, true);
      if (foreground) {
        assert.equal(job.metadata?.foregroundLingering, true);
        assert.equal(job.pid, null);
        assert.deepEqual(fx.host.listJobs({ scopeRef: taskRef, kind: "shell" }), []);
      }
      assert.equal(fs.readFileSync(path.join(worktree, "marker1"), "utf8"), "parent\n");
      const assertPending = async () => {
        assert.equal(fx.host.getTask(taskRef)?.gitIsolationPending, true);
        assert.equal(await commonDir(worktree), fs.realpathSync(project.repoPath));
      };
      await fx.host.raiseTaskPrivacyTier(taskRef, "private");
      await assertPending();

      if (restart) {
        releaseLead.resolve();
        await run;
        await fx.restart();
        assert.ok(job?.pgid);
        assert.equal(hasLiveGroupMembers(job.pgid), true);
        assert.partialDeepStrictEqual(fx.host.ledger.getJob(job.jobRef), {
          status: "completed", metadata: { lingeringGroup: true, unverifiedLiveOrphan: true },
        });
        await assertPending();
        await assert.rejects(fx.host.getTaskDiff(taskRef), GitIsolationDeferredError);
        fs.writeFileSync(releaseShell, "");
        await until(() => !hasLiveGroupMembers(job.pgid!), "the recovered group to exit");
      } else {
        fs.writeFileSync(releaseShell, "");
      }

      await until(() => fx.host.getTask(taskRef)?.gitIsolationPending === false, "isolation after the child exits");
      if (foreground) {
        // The hidden foreground guard is deleted once its group drained, not left behind as a stale row.
        await until(() => fx.host.ledger.getJob(job.jobRef) === undefined, "the foreground guard to be deleted");
      } else {
        assert.equal(fx.host.ledger.getJob(job.jobRef)?.metadata?.lingeringGroup, false);
      }
      assert.equal(await commonDir(worktree), fs.realpathSync(path.join(path.dirname(project.repoPath), "private.git")));
      assert.equal(fs.readFileSync(path.join(worktree, "marker2"), "utf8"), "child\n");
    } finally {
      fs.writeFileSync(releaseShell, "");
      releaseLead.resolve();
      await run;
    }
  });
}

test("raising a never-started task skips Git isolation despite an unrelated detached stash", TIMEOUT, async (t) => {
  const fx = await fixture(t, (ctx) => lastMessage(ctx).message.role === "user"
    ? { toolCalls: [tool("bash", { command: "touch sibling-probe" })] } : { text: "Done" });
  const project = await gitProject(fx, "Queued raise", { privacyTier: "public" });
  const owner = await startTaskWithWorktree(fx, project.projectRef, "Stash owner");
  await owner.run;
  const tree = owner.task.worktreePath!;
  await runGit(["-C", tree, "switch", "--detach"]);
  fs.writeFileSync(path.join(tree, "app.txt"), "public stash\n");
  await runGit(["-C", tree, ...TEST_IDENTITY, "stash", "push", "-m", "Detached stash"]);

  const created = await fx.host.createTask({ projectRef: project.projectRef, title: "Queued", prompt: "Wait", autoStart: false });
  assert.equal(created.kind, "created");
  const isolate = t.mock.method(fx.host.projects, "isolatePrivateTask");
  const raised = await fx.host.raiseTaskPrivacyTier(created.task.taskRef, "private");
  assert.partialDeepStrictEqual(raised, { privacyTier: "private", gitIsolationPending: false });
  assert.equal(isolate.mock.callCount(), 0);

  const sibling = await startTaskWithWorktree(fx, project.projectRef, "Public sibling");
  await sibling.run;
  assert.ok(fs.existsSync(path.join(sibling.task.worktreePath!, "sibling-probe")));
});

/** A detached process group that, when SIGTERM stops it, records the `.git` link its cwd had at that moment. */
function spawnOrphanWriter(t: TestContext, cwd: string, marker: string) {
  const ready = `${marker}.ready`;
  const child = spawn(process.execPath, [
    "-e",
    "const fs = require('fs'); process.on('SIGTERM', () => { fs.writeFileSync(process.argv[1], fs.readFileSync('.git', 'utf8')); process.exit(0); }); fs.writeFileSync(process.argv[2], ''); setInterval(() => {}, 1000);",
    marker,
    ready,
  ], {
    cwd, detached: true, stdio: "ignore",
  });
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  child.unref();
  const pid = child.pid;
  assert.ok(pid);
  t.after(() => {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // Already stopped.
    }
  });
  return { pid, ready, exited, ref: () => child.ref(), running: () => child.exitCode === null && child.signalCode === null };
}

test("restart stops orphaned shell and check writers before Git isolation and keeps it pending under an unverified one", TIMEOUT, async (t) => {
  const release = Promise.withResolvers<void>();
  const fx = await fixture(t, async () => {
    await release.promise;
    return { text: "Done" };
  });
  const project = await gitProject(fx, "Orphan writers", { privacyTier: "public" });
  const privateRepo = path.join(path.dirname(fs.realpathSync(project.repoPath)), "private.git");
  // A separate project: an unverified orphan on the shared repository would also defer its siblings' isolation.
  const unverifiedProject = await gitProject(fx, "Unverified orphan writer", { privacyTier: "public" });
  const unverifiedRepo = fs.realpathSync(unverifiedProject.repoPath);
  const verified = await startTaskWithWorktree(fx, project.projectRef, "Verified orphans");
  const unverified = await startTaskWithWorktree(fx, unverifiedProject.projectRef, "Unverified orphan");
  try {
    await commitFile(verified.task.worktreePath!, "verified.txt", "verified\n", "Verified change");
    await commitFile(unverified.task.worktreePath!, "unverified.txt", "unverified\n", "Unverified change");
  } finally {
    release.resolve();
    await Promise.all([verified.run, unverified.run]);
  }
  const checkWorktree = async (target: typeof project, taskRef: string) => {
    const prepared = await fx.host.projects.prepareCheckWorktree({
      projectRef: target.projectRef, taskRef, checkId: crypto.randomUUID(),
      candidateCommit: target.headCommit!, baseCommit: target.headCommit!,
    });
    assert.ok(prepared.ok);
    return prepared.worktreePath;
  };
  const orphanJob = (taskRef: string, kind: "shell" | "check", cwd: string, pid: number, procStartTicks: string | null) => {
    const jobRef = mintRef("job");
    fx.host.ledger.createJob({
      jobRef, kind, scopeRef: taskRef, privacyTier: "public", label: `Orphan ${kind}`, command: "loop", cwd,
      pid, pgid: pid, procStartTicks, metadata: kind === "check" ? { checkId: crypto.randomUUID() } : {},
    });
    return jobRef;
  };

  // Verified orphans of a crashed host: a background shell in the task worktree and a check in its check worktree.
  const verifiedTree = verified.task.worktreePath!;
  const verifiedCheckTree = await checkWorktree(project, verified.task.taskRef);
  const shellMarker = path.join(fx.root, "shell-stopped");
  const checkMarker = path.join(fx.root, "check-stopped");
  const shell = spawnOrphanWriter(t, verifiedTree, shellMarker);
  const check = spawnOrphanWriter(t, verifiedCheckTree, checkMarker);
  const shellTicks = readProcStartTicks(shell.pid);
  const checkTicks = readProcStartTicks(check.pid);
  assert.ok(shellTicks && checkTicks);
  const shellJob = orphanJob(verified.task.taskRef, "shell", verifiedTree, shell.pid, shellTicks);
  const checkJob = orphanJob(verified.task.taskRef, "check", verifiedCheckTree, check.pid, checkTicks);
  // An unverified orphan: its PID is live but has no start ticks proving it is still the recorded process.
  const unverifiedTree = unverified.task.worktreePath!;
  const unverifiedCheckTree = await checkWorktree(unverifiedProject, unverified.task.taskRef);
  const liveMarker = path.join(fx.root, "unverified-stopped");
  const live = spawnOrphanWriter(t, unverifiedCheckTree, liveMarker);
  orphanJob(unverified.task.taskRef, "check", unverifiedCheckTree, live.pid, null);
  for (const { task } of [verified, unverified]) {
    fx.host.ledger.raiseTaskPrivacyTier(task.taskRef, "private");
    fx.host.ledger.markTaskGitIsolationPending(task.taskRef);
  }
  await until(() => [shell, check, live].every(({ ready }) => fs.existsSync(ready)), "orphans to install SIGTERM traps");

  await fx.restart();

  // (a) Both verified orphans were stopped before restart returned, while their worktrees still linked to the shared
  // repository; isolation then finished and the check worktree was removed.
  for (const marker of [shellMarker, checkMarker]) {
    const link = fs.readFileSync(marker, "utf8");
    assert.match(link, /^gitdir: /);
    assert.doesNotMatch(link, /private\.git/, "stopped before its worktree was relinked");
  }
  await Promise.all([shell.exited, check.exited]);
  assert.equal(fx.host.getTask(verified.task.taskRef)?.gitIsolationPending, false);
  assert.equal(await commonDir(verifiedTree), fs.realpathSync(privateRepo));
  assert.equal(fx.host.ledger.getJob(shellJob)?.status, "interrupted");
  assert.equal(fx.host.ledger.getJob(checkJob)?.status, "interrupted");
  assert.equal(fs.existsSync(verifiedCheckTree), false);

  // (b) The unverified orphan was left running: its task stays pending and nothing was relinked or removed under it.
  assert.equal(live.running(), true);
  assert.equal(fs.existsSync(liveMarker), false);
  assert.equal(fx.host.getTask(unverified.task.taskRef)?.gitIsolationPending, true);
  assert.equal(await commonDir(unverifiedTree), unverifiedRepo);
  assert.ok(fs.existsSync(unverifiedCheckTree));
  assert.equal(await commonDir(unverifiedCheckTree), unverifiedRepo);
});

test("restart stops a cancelled check whose process a crashed host never confirmed stopped before isolating", TIMEOUT, async (t) => {
  const release = Promise.withResolvers<void>();
  const fx = await fixture(t, async () => {
    await release.promise;
    return { text: "Done" };
  });
  const project = await gitProject(fx, "Cancelled check orphan", { privacyTier: "public" });
  const repo = fs.realpathSync(project.repoPath);
  const privateRepo = path.join(path.dirname(repo), "private.git");
  const { task, run } = await startTaskWithWorktree(fx, project.projectRef, "Cancelled check");
  const { taskRef } = task;
  const tree = task.worktreePath!;
  try {
    await commitFile(tree, "secret.txt", "CANCELLED_CHECK_SECRET\n", "Cancelled check change");
  } finally {
    release.resolve();
    await run;
  }
  const checkId = crypto.randomUUID();
  const prepared = await fx.host.projects.prepareCheckWorktree({
    projectRef: project.projectRef, taskRef, checkId, candidateCommit: project.headCommit!, baseCommit: project.headCommit!,
  });
  assert.ok(prepared.ok);
  const checkTree = prepared.worktreePath;
  const marker = path.join(fx.root, "cancelled-check-stopped");
  const writer = spawnOrphanWriter(t, checkTree, marker);
  const ticks = readProcStartTicks(writer.pid);
  assert.ok(ticks);
  // The crashed host had already recorded the cancel, but never confirmed the check's process group stopped.
  const jobRef = mintRef("job");
  fx.host.ledger.createJob({
    jobRef, kind: "check", scopeRef: taskRef, privacyTier: "public", label: "Candidate check", command: "loop",
    cwd: checkTree, pid: writer.pid, pgid: writer.pid, procStartTicks: ticks, metadata: { checkId },
  });
  fx.host.ledger.updateJob(jobRef, {
    status: "cancelled", summary: "Check cancelled.", completedAt: new Date().toISOString(),
    metadata: {
      checkId, reason: "owner_cancelled", terminationPending: true, unverifiedLivePid: writer.pid, unverifiedLivePgid: writer.pid,
    },
  });
  fx.host.ledger.raiseTaskPrivacyTier(taskRef, "private");
  fx.host.ledger.markTaskGitIsolationPending(taskRef);
  await until(() => fs.existsSync(writer.ready), "the check writer to install its SIGTERM trap");

  await fx.restart();

  // Stopped while its check worktree still linked to the shared repository, i.e. before anything was relinked.
  const link = fs.readFileSync(marker, "utf8");
  assert.match(link, /^gitdir: /);
  assert.doesNotMatch(link, /private\.git/, "stopped before its worktree was relinked");
  await writer.exited;
  assert.partialDeepStrictEqual(fx.host.ledger.getJob(jobRef), {
    status: "cancelled", metadata: { terminationPending: false, unverifiedLiveOrphan: false },
  });
  assert.equal(fx.host.getTask(taskRef)?.gitIsolationPending, false);
  assert.equal(await commonDir(tree), fs.realpathSync(privateRepo));
  assert.equal(fs.existsSync(checkTree), false);
  assert.doesNotMatch(await allObjects(repo), /CANCELLED_CHECK_SECRET/);
});

test("restart keeps isolation pending under a cancelled check whose live process cannot be verified", TIMEOUT, async (t) => {
  const release = Promise.withResolvers<void>();
  const fx = await fixture(t, async () => {
    await release.promise;
    return { text: "Done" };
  });
  const project = await gitProject(fx, "Unverified cancelled check", { privacyTier: "public" });
  const repo = fs.realpathSync(project.repoPath);
  const privateRepo = path.join(path.dirname(repo), "private.git");
  const { task, run } = await startTaskWithWorktree(fx, project.projectRef, "Unverified cancelled check");
  const { taskRef } = task;
  const tree = task.worktreePath!;
  try {
    await commitFile(tree, "secret.txt", "UNVERIFIED_CANCEL_SECRET\n", "Unverified cancel change");
  } finally {
    release.resolve();
    await run;
  }
  const marker = path.join(fx.root, "unverified-cancel-stopped");
  const writer = spawnOrphanWriter(t, tree, marker);
  // No start ticks: the live PID cannot be proven to be the recorded process, so it is never signalled.
  const jobRef = mintRef("job");
  fx.host.ledger.createJob({
    jobRef, kind: "check", scopeRef: taskRef, privacyTier: "public", label: "Candidate check", command: "loop",
    pid: writer.pid, pgid: writer.pid, procStartTicks: null, metadata: { checkId: crypto.randomUUID() },
  });
  fx.host.ledger.updateJob(jobRef, {
    status: "cancelled", completedAt: new Date().toISOString(),
    metadata: { terminationPending: true, unverifiedLivePid: writer.pid, unverifiedLivePgid: writer.pid },
  });
  fx.host.ledger.raiseTaskPrivacyTier(taskRef, "private");
  fx.host.ledger.markTaskGitIsolationPending(taskRef);
  await until(() => fs.existsSync(writer.ready), "the writer to start");

  await fx.restart();

  assert.equal(writer.running(), true);
  assert.equal(fs.existsSync(marker), false);
  assert.partialDeepStrictEqual(fx.host.ledger.getJob(jobRef), {
    status: "cancelled", metadata: { terminationPending: false, unverifiedLiveOrphan: true },
  });
  assert.equal(fx.host.getTask(taskRef)?.gitIsolationPending, true);
  assert.equal(await commonDir(tree), repo);

  writer.ref();
  process.kill(-writer.pid, "SIGKILL");
  await writer.exited;
  await fx.host.getTaskDiff(taskRef);
  assert.equal(fx.host.getTask(taskRef)?.gitIsolationPending, false);
  assert.equal(await commonDir(tree), fs.realpathSync(privateRepo));
});

test("cancelling a running check clears its durable termination guard once its process group is gone", TIMEOUT, async (t) => {
  const leadRelease = Promise.withResolvers<void>();
  const fx = await fixture(t, async (ctx) => {
    if (roleOf(ctx) === "lead") await leadRelease.promise;
    return { text: "Done" };
  });
  const project = await gitProject(fx, "Cancel check guard", {
    privacyTier: "public", checkCommand: "while true; do sleep 0.05; done",
  });
  const { task, run } = await startTaskWithWorktree(fx, project.projectRef, "Cancel check guard");
  const { taskRef } = task;
  try {
    await commitFile(task.worktreePath!, "change.txt", "change\n", "Change");
    leadRelease.resolve();
    const job = await until(
      () => fx.host.listJobs({ scopeRef: taskRef, kind: "check" }).find((entry) => entry.status === "running" && entry.pid !== null),
      "the candidate check to start",
    );
    const cancelled = await fx.host.cancelJob(job.jobRef);
    assert.equal(cancelled.status, "cancelled");
    assert.partialDeepStrictEqual(cancelled.metadata, { terminationPending: false, unverifiedLiveOrphan: false });
    assert.equal(hasLiveGroupMembers(job.pgid!), false);
  } finally {
    leadRelease.resolve();
    await run;
    await fx.host.waitForTaskIdle(taskRef);
  }
});

test("a raise during a candidate check defers Git isolation until the check worktree is removed", TIMEOUT, async (t) => {
  const leadRelease = Promise.withResolvers<void>();
  const fx = await fixture(t, async (ctx) => {
    if (roleOf(ctx) === "lead") await leadRelease.promise;
    return { text: "Done" };
  });
  const release = path.join(fx.root, "release-check");
  const project = await gitProject(fx, "Deferred check isolation", {
    privacyTier: "public", checkCommand: `while [ ! -e '${release}' ]; do sleep 0.05; done; echo CHECK_DEFER_OUTPUT`,
  });
  const repo = fs.realpathSync(project.repoPath);
  const privateRepo = path.join(path.dirname(repo), "private.git");
  const { task, run, uuid } = await startTaskWithWorktree(fx, project.projectRef, "Deferred check");
  const { taskRef } = task;
  const tree = task.worktreePath!;
  try {
    await commitFile(tree, "secret.txt", "CHECK_DEFER_SECRET\n", "CHECK_DEFER_COMMIT");
    leadRelease.resolve();
    const job = await until(
      () => fx.host.listJobs({ scopeRef: taskRef, kind: "check" }).find((entry) => entry.status === "running" && entry.pid !== null),
      "the candidate check to start",
    );
    const checkTree = job.cwd!;

    const raised = await fx.host.raiseTaskPrivacyTier(taskRef, "private");
    assert.equal(raised.privacyTier, "private");
    assert.equal(raised.gitIsolationPending, true, "isolation waits for the running check");
    assert.equal(await commonDir(tree), repo, "the task worktree is not relinked mid-check");
    assert.equal(await commonDir(checkTree), repo, "the check worktree is not relinked mid-check");

    fs.writeFileSync(release, "");
    const settled = await until(() => {
      const latest = fx.host.getJob(job.jobRef);
      return latest?.status !== "running" ? latest : undefined;
    }, "the candidate check to finish");
    assert.partialDeepStrictEqual(settled, { status: "completed", privacyTier: "private" });
    assert.equal(fx.host.listTaskChecks(taskRef).find((entry) => entry.jobRef === job.jobRef)?.status, "passed");
    assert.ok(settled.artifactRef);
    assert.throws(() => fx.host.resolveRef(settled.artifactRef!, { scope: taskRef, privacyTier: "public" }), { reason: "privacy_tier" });
    assert.equal(fx.host.resolveRef(settled.artifactRef, { scope: taskRef, privacyTier: "private" }).privacyTier, "private");

    // The deferred isolation finishes on its own once the check worktree is gone.
    await until(() => fx.host.getTask(taskRef)?.gitIsolationPending === false, "the deferred Git isolation");
    assert.equal(fs.existsSync(checkTree), false);
    assert.equal(await commonDir(tree), fs.realpathSync(privateRepo));
    assert.doesNotMatch((await runGit(["-C", repo, "for-each-ref", "--format=%(refname)"])).stdout, new RegExp(uuid));
    assert.doesNotMatch((await runGit(["-C", repo, "worktree", "list", "--porcelain"])).stdout, new RegExp(uuid));
    const objects = await allObjects(repo);
    for (const secret of ["CHECK_DEFER_SECRET", "CHECK_DEFER_COMMIT"]) assert.doesNotMatch(objects, new RegExp(secret), secret);
  } finally {
    leadRelease.resolve();
    fs.writeFileSync(release, "");
    await run;
    await fx.host.waitForTaskIdle(taskRef);
  }
});

test("create_task withholds a task that creation subscribers raised above the calling public turn", TIMEOUT, async (t) => {
  let raiseOnCreate: ((taskRef: string) => void) | undefined;
  const raiser: NeulPlugin = {
    manifest: { name: "task-raiser", contractVersion: 1, privacyTier: "private", capabilities: [] },
    register(ctx) {
      // Runs while `createTask` yields to its creation event subscribers.
      ctx.subscribe((event) => {
        if (event.type === "task.created") raiseOnCreate?.(event.ref);
      });
    },
  };
  const fx = await fixture(t, (ctx) => {
    if (roleOf(ctx) === "lead") return { text: "Done" };
    const { message, text } = lastMessage(ctx);
    if (message.role === "toolResult") return { text };
    return text.startsWith("{") ? { toolCalls: [JSON.parse(text)] } : { text: "ok" };
  }, { extraPlugins: [raiser] });
  raiseOnCreate = (taskRef) => fx.host.ledger.raiseTaskPrivacyTier(taskRef, "private");
  const project = await emptyProject(fx, "Raised on creation", { privacyTier: "public" });
  const chat = await fx.host.createChat({ privacyTier: "public" });
  const call = tool("create_task", { projectRef: project.projectRef, title: "RAISED_TITLE", prompt: "RAISED_PROMPT" });

  const result = await fx.host.sendChatMessage(chat.chatRef, { content: JSON.stringify(call), wait: true });

  assert.equal(result.ok, true, result.error);
  const toolOutput = result.answerText ?? "";
  const answer = JSON.parse(toolOutput) as { kind: string; visibilityWithheld?: boolean; task: { taskRef: string } };
  assert.equal(answer.kind, "created");
  assert.equal(answer.visibilityWithheld, true);
  assert.deepEqual(Object.keys(answer.task).sort(), ["privacyTier", "projectRef", "taskRef"]);
  const task = fx.host.getTask(answer.task.taskRef);
  assert.equal(task?.privacyTier, "private");
  for (const secret of ["RAISED_TITLE", "RAISED_PROMPT"]) assert.doesNotMatch(toolOutput, new RegExp(secret));
  await fx.host.waitForTaskIdle(answer.task.taskRef);
  const { worktreePath } = fx.host.getTask(answer.task.taskRef)!;
  if (worktreePath) assert.equal(toolOutput.includes(worktreePath), false);
});

/** Whether an object exists in a repository's object store. */
async function hasObject(repo: string, oid: string): Promise<boolean> {
  return (await runGit(["-C", repo, "cat-file", "-e", oid], { allowFailure: true })).code === 0;
}

test("a raise during both a candidate check and a background shell never relinks worktrees on check cleanup", TIMEOUT, async (t) => {
  const leadRelease = Promise.withResolvers<void>();
  const fx = await fixture(t, async (ctx) => {
    if (roleOf(ctx) !== "lead") return { text: "Done" };
    if (lastMessage(ctx).message.role === "user") {
      return { toolCalls: [tool("bash", {
        command: `while [ ! -e '${releaseShell}' ]; do sleep 0.05; done; echo written > shell-output.txt`,
        background: true,
      })] };
    }
    await leadRelease.promise;
    return { text: "Done" };
  });
  const releaseShell = path.join(fx.root, "release-shell");
  const releaseCheck = path.join(fx.root, "release-check");
  const project = await gitProject(fx, "Check and shell", {
    privacyTier: "public", checkCommand: `while [ ! -e '${releaseCheck}' ]; do sleep 0.05; done`,
  });
  const repo = fs.realpathSync(project.repoPath);
  const privateRepo = path.join(path.dirname(repo), "private.git");
  const { task, run } = await startTaskWithWorktree(fx, project.projectRef, "Check and shell");
  const { taskRef } = task;
  const tree = task.worktreePath!;
  try {
    const shell = await until(
      () => fx.host.listJobs({ scopeRef: taskRef, kind: "shell", status: "running" })[0], "the background shell to start",
    );
    await commitFile(tree, "secret.txt", "BOTH_WRITERS_SECRET\n", "BOTH_WRITERS_COMMIT");
    leadRelease.resolve();
    const check = await until(
      () => fx.host.listJobs({ scopeRef: taskRef, kind: "check" }).find((entry) => entry.status === "running" && entry.pid !== null),
      "the candidate check to start",
    );
    const checkTree = check.cwd!;

    assert.equal((await fx.host.raiseTaskPrivacyTier(taskRef, "private")).gitIsolationPending, true);

    // The check finishes and its worktree is removed while the shell still runs: nothing is relinked.
    fs.writeFileSync(releaseCheck, "");
    await until(() => fx.host.getJob(check.jobRef)?.status !== "running" && !fs.existsSync(checkTree),
      "the check worktree to be removed");
    assert.equal(fx.host.getJob(shell.jobRef)?.status, "running");
    assert.equal(fx.host.getTask(taskRef)?.gitIsolationPending, true);
    assert.equal(await commonDir(tree), repo, "check cleanup never relinks the task worktree under the shell");
    assert.doesNotMatch((await runGit(["-C", repo, "worktree", "list", "--porcelain"])).stdout, /\/check-[0-9a-f]{8}-/);

    // Once the shell exits, the deferred isolation finishes.
    fs.writeFileSync(releaseShell, "");
    await until(() => fx.host.getTask(taskRef)?.gitIsolationPending === false, "the deferred Git isolation");
    assert.equal(fx.host.getJob(shell.jobRef)?.status, "completed");
    assert.equal(await commonDir(tree), fs.realpathSync(privateRepo));
    assert.equal(fs.readFileSync(path.join(tree, "shell-output.txt"), "utf8"), "written\n");
    assert.doesNotMatch(await allObjects(repo), /BOTH_WRITERS_/);
  } finally {
    leadRelease.resolve();
    fs.writeFileSync(releaseCheck, "");
    fs.writeFileSync(releaseShell, "");
    await run;
    await fx.host.waitForTaskIdle(taskRef);
  }
});

test("an unverified live orphan keeps isolation pending across retries and restarts until its process exits", TIMEOUT, async (t) => {
  const release = Promise.withResolvers<void>();
  const fx = await fixture(t, async () => {
    await release.promise;
    return { text: "Done" };
  });
  const project = await gitProject(fx, "Persistent orphan", { privacyTier: "public" });
  const repo = fs.realpathSync(project.repoPath);
  const privateRepo = path.join(path.dirname(repo), "private.git");
  const { task, run } = await startTaskWithWorktree(fx, project.projectRef, "Persistent orphan");
  const { taskRef } = task;
  const tree = task.worktreePath!;
  try {
    await commitFile(tree, "orphan.txt", "PERSISTENT_ORPHAN_SECRET\n", "Orphan change");
  } finally {
    release.resolve();
    await run;
  }
  // An orphaned shell with no start ticks: its live PID cannot be proven to be the recorded process.
  const live = spawnOrphanWriter(t, tree, path.join(fx.root, "orphan-stopped"));
  const jobRef = mintRef("job");
  fx.host.ledger.createJob({
    jobRef, kind: "shell", scopeRef: taskRef, privacyTier: "public", label: "Orphan shell", command: "loop", cwd: tree,
    pid: live.pid, pgid: live.pid, procStartTicks: null, metadata: {},
  });
  fx.host.ledger.raiseTaskPrivacyTier(taskRef, "private");
  fx.host.ledger.markTaskGitIsolationPending(taskRef);
  await until(() => fs.existsSync(live.ready), "the orphan to start");

  const assertStillPending = async () => {
    assert.equal(live.running(), true);
    assert.equal(fx.host.getTask(taskRef)?.gitIsolationPending, true);
    assert.equal(await commonDir(tree), repo);
    assert.equal(fx.host.ledger.getJob(jobRef)?.metadata?.unverifiedLiveOrphan, true);
  };
  await fx.restart();
  assert.equal(fx.host.ledger.getJob(jobRef)?.status, "interrupted");
  await assertStillPending();

  // Direct retries after restart still see the orphan, though its job is no longer running.
  await assert.rejects(fx.host.getTaskDiff(taskRef), GitIsolationDeferredError);
  assert.equal((await fx.host.raiseTaskPrivacyTier(taskRef, "private")).gitIsolationPending, true);
  await assertStillPending();

  await fx.restart();
  await assertStillPending();

  // Once the process exits, the mark clears itself and a retry finishes the isolation.
  live.ref();
  process.kill(-live.pid, "SIGKILL");
  await live.exited;
  await fx.host.getTaskDiff(taskRef);
  assert.equal(fx.host.getTask(taskRef)?.gitIsolationPending, false);
  assert.equal(fx.host.ledger.getJob(jobRef)?.metadata?.unverifiedLiveOrphan, false);
  assert.equal(await commonDir(tree), fs.realpathSync(privateRepo));
  assert.doesNotMatch(await allObjects(repo), /PERSISTENT_ORPHAN_SECRET/);
});

test("deferred orphan merge cleanup blocks public tools until an unverified writer exits", TIMEOUT, async (t) => {
  const probes = new Map<string, string[]>();
  const fx = await fixture(t, (ctx) => {
    const messages = ctx.messages as readonly Message[];
    const first = messages.find((message) => message.role === "user");
    const probe = first && /PROBE_\w+/.exec(contentText(first.content))?.[0];
    if (!probe) return { text: "Done" };
    if (lastMessage(ctx).message.role === "user") {
      return { toolCalls: [
        tool("read", { path: path.join(repo, "HEAD") }),
        tool("read", { path: "app.txt" }),
        tool("bash", { command: "touch probe-marker.txt" }),
      ] };
    }
    probes.set(probe, messages.flatMap((message) => message.role === "toolResult" ? [contentText(message.content)] : []));
    return { text: "Done" };
  });
  const project = await gitProject(fx, "Orphan merge writer", { privacyTier: "public" });
  const repo = project.repoPath;
  const { task, run } = await startTaskWithWorktree(fx, project.projectRef, "Public orphan");
  await run;
  const created = await fx.host.createTask({ projectRef: project.projectRef, title: "Private candidate", prompt: "Hold", autoStart: false });
  assert.equal(created.kind, "created");
  await fx.host.raiseTaskPrivacyTier(created.task.taskRef, "private");
  const allocation = await fx.host.projects.allocateTaskWorktree(project.projectRef, created.task.taskRef);
  const oid = await commitFile(allocation.worktreePath, "secret.txt", "ORPHAN_MERGE_SECRET\n", "Private candidate");
  const ref = `refs/neul/merge/${crypto.randomUUID()}`;
  await runGit(["-C", repo, "fetch", "--no-tags", "--no-write-fetch-head", await commonDir(allocation.worktreePath), `${oid}:${ref}`]);
  await runGit(["-C", repo, "pack-refs", "--all"]);
  assert.equal(fs.existsSync(path.join(repo, ref)), false);
  const live = spawnOrphanWriter(t, repo, path.join(fx.root, "merge-orphan-stopped"));
  const jobRef = mintRef("job");
  fx.host.ledger.createJob({
    jobRef, kind: "shell", scopeRef: task.taskRef, privacyTier: "public", label: "Orphan shell", command: "loop",
    cwd: repo, pid: live.pid, pgid: live.pid, procStartTicks: null, metadata: {},
  });
  await until(() => fs.existsSync(live.ready), "the orphan writer to start");
  await fx.restart();

  assert.equal(fx.host.ledger.listTasks({ projectRef: project.projectRef }).some((entry) => entry.gitIsolationPending), false);
  assert.equal(fx.host.ledger.getJob(jobRef)?.metadata?.unverifiedLiveOrphan, true);
  assert.equal((await runGit(["-C", repo, "rev-parse", ref])).stdout.trim(), oid);
  const runs: Promise<void>[] = [];
  assert.equal(await runProbe(fx, project.projectRef, "PROBE_BLOCKED", runs), false);
  const [repoRead, treeRead, bash] = probes.get("PROBE_BLOCKED") ?? [];
  assert.match(repoRead ?? "", /cannot be read from public scope/);
  assert.match(treeRead ?? "", /cannot be read from public scope/);
  assert.match(bash ?? "", /still being isolated/);

  live.ref();
  process.kill(-live.pid, "SIGKILL");
  await live.exited;
  await until(() => !fx.host.projects.hasPendingMergeCleanup(repo), "automatic orphan merge cleanup");
  assert.equal(await hasObject(repo, oid), false);
  assert.equal(await runProbe(fx, project.projectRef, "PROBE_ALLOWED", runs), true);
  assert.match(probes.get("PROBE_ALLOWED")?.[0] ?? "", /refs\/heads\//);
});

test("restart defers isolation and merge cleanup when an orphan group outlives its leader", TIMEOUT, async (t) => {
  const release = Promise.withResolvers<void>();
  const fx = await fixture(t, async () => {
    await release.promise;
    return { text: "Done" };
  });
  const project = await gitProject(fx, "Orphan process group", { privacyTier: "public" });
  const repo = fs.realpathSync(project.repoPath);
  const { task, run } = await startTaskWithWorktree(fx, project.projectRef, "Orphan group writer");
  const { taskRef } = task;
  const tree = task.worktreePath!;
  try {
    await commitFile(tree, "orphan.txt", "Orphan group candidate\n", "Orphan change");
  } finally {
    release.resolve();
    await run;
  }

  const startChild = path.join(fx.root, "start-orphan-child");
  const leader = spawn(process.execPath, ["-e", `
    const timer = setInterval(() => {
      if (!require("node:fs").existsSync(process.argv[1])) return;
      clearInterval(timer);
      require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"],
        { stdio: "ignore" }).unref();
    }, 10);
  `, startChild], { cwd: tree, detached: true, stdio: "ignore" });
  const exited = new Promise<number | null>((resolve, reject) => {
    leader.once("exit", resolve);
    leader.once("error", reject);
  });
  const pgid = leader.pid;
  assert.ok(pgid);
  t.after(() => {
    if (hasLiveGroupMembers(pgid)) process.kill(-pgid, "SIGKILL");
  });
  const ticks = readProcStartTicks(pgid);
  assert.ok(ticks);
  fs.writeFileSync(startChild, "");
  assert.equal(await exited, 0);
  assert.throws(() => process.kill(pgid, 0), { code: "ESRCH" });
  assert.equal(hasLiveGroupMembers(pgid), true);

  const jobRef = mintRef("job");
  fx.host.ledger.createJob({
    jobRef, kind: "shell", scopeRef: taskRef, privacyTier: "public", label: "Orphan group", command: "loop", cwd: tree,
    pid: pgid, pgid: null, procStartTicks: ticks, metadata: {},
  });
  fx.host.ledger.raiseTaskPrivacyTier(taskRef, "private");
  fx.host.ledger.markTaskGitIsolationPending(taskRef);
  const marker = path.join(repo, "neul-merge-cleanup-pending");
  fs.writeFileSync(marker, "");
  const oid = (await runGit(["-C", repo, "hash-object", "-w", "--stdin"], { stdin: "Orphan writer object\n" })).stdout.trim();

  await fx.restart();
  assert.equal(fx.host.getTask(taskRef)?.gitIsolationPending, true);
  assert.equal(await commonDir(tree), repo);
  assert.partialDeepStrictEqual(fx.host.ledger.getJob(jobRef)?.metadata, {
    stopSkippedReason: "live_process_group", unverifiedLiveOrphan: true, unverifiedLivePid: pgid, unverifiedLivePgid: pgid,
  });
  assert.equal(fs.existsSync(marker), true);
  assert.equal(await hasObject(repo, oid), true);
  await assert.rejects(fx.host.getTaskDiff(taskRef), GitIsolationDeferredError);

  process.kill(-pgid, "SIGKILL");
  await until(() => !hasLiveGroupMembers(pgid), "the orphan process group to exit");
  await fx.host.getTaskDiff(taskRef);
  assert.equal(fx.host.getTask(taskRef)?.gitIsolationPending, false);
  assert.equal(fx.host.ledger.getJob(jobRef)?.metadata?.unverifiedLiveOrphan, false);
  assert.equal(await commonDir(tree), path.join(path.dirname(repo), "private.git"));
  assert.equal(fs.existsSync(marker), false);
  assert.equal(await hasObject(repo, oid), false);
});

test("a lead finishing while its raised task's background shell runs pauses the task instead of failing it", TIMEOUT, async (t) => {
  const entered = Promise.withResolvers<void>();
  const leadRelease = Promise.withResolvers<void>();
  let launched = false;
  const fx = await fixture(t, async (ctx) => {
    if (roleOf(ctx) !== "lead") return { text: "Done" };
    if (!launched) {
      launched = true;
      return { toolCalls: [tool("bash", {
        command: `while [ ! -e '${releaseShell}' ]; do sleep 0.05; done; echo written > shell-output.txt`,
        background: true,
      })] };
    }
    entered.resolve();
    await leadRelease.promise;
    return { text: "Done" };
  });
  const releaseShell = path.join(fx.root, "release-shell");
  const project = await gitProject(fx, "Paused completion", { privacyTier: "public" });
  const repo = fs.realpathSync(project.repoPath);
  const created = await fx.host.createTask({ projectRef: project.projectRef, title: "Writer", prompt: "Run shell", autoStart: false });
  assert.equal(created.kind, "created");
  const { taskRef } = created.task;
  const run = fx.host.startTask(taskRef).then(() => undefined, () => undefined);
  try {
    await Promise.race([entered.promise, run.then(() => assert.fail("Lead did not reach the shell result"))]);
    const [shell] = fx.host.listJobs({ scopeRef: taskRef, kind: "shell", status: "running" });
    assert.ok(shell?.cwd);
    const tree = shell.cwd;
    await commitFile(tree, "paused.txt", "PAUSED_COMPLETION_SECRET\n", "Paused change");
    assert.equal((await fx.host.raiseTaskPrivacyTier(taskRef, "private")).gitIsolationPending, true);

    // The lead reports Done while the shell still runs: completion waits, paused, rather than failing the task.
    leadRelease.resolve();
    await run;
    const paused = fx.host.getTask(taskRef)!;
    assert.equal(paused.status, "paused");
    assert.match(paused.error ?? "", /Paused pending Git isolation/);
    assert.equal(fx.host.getTaskActivity(taskRef).some((entry) => entry.kind === "failed"), false);
    assert.equal(fx.host.getJob(shell.jobRef)?.status, "running");
    assert.equal(await commonDir(tree), repo);
    await assert.rejects(fx.host.completeTask(taskRef, { deliver: false }), GitIsolationDeferredError);
    assert.equal(fx.host.getTask(taskRef)?.status, "paused");

    // Once the shell exits and the isolation finishes, the owner completes the task.
    fs.writeFileSync(releaseShell, "");
    await until(() => fx.host.getTask(taskRef)?.gitIsolationPending === false, "the deferred Git isolation");
    assert.equal(fx.host.getJob(shell.jobRef)?.status, "completed");
    assert.equal((await fx.host.completeTask(taskRef, { deliver: false })).status, "completed");
    assert.doesNotMatch(await allObjects(repo), /PAUSED_COMPLETION_SECRET/);
  } finally {
    leadRelease.resolve();
    fs.writeFileSync(releaseShell, "");
    await run;
    await fx.host.waitForTaskIdle(taskRef);
  }
});

test("a failed private merge defers pruning until the public sibling stages its object and exits", TIMEOUT, async (t) => {
  const candidateRelease = Promise.withResolvers<void>();
  const siblingRelease = Promise.withResolvers<void>();
  const fx = await fixture(t, async (ctx) => {
    if (roleOf(ctx) !== "lead") return { text: "Done" };
    const first = (ctx.messages as readonly Message[]).find((message) => message.role === "user");
    if (!first || !contentText(first.content).includes("MERGE_SIBLING")) {
      await candidateRelease.promise;
      return { text: "Done" };
    }
    if (lastMessage(ctx).message.role === "user") {
      return { toolCalls: [tool("bash", {
        command: [
          "oid=$(echo SIBLING_OBJECT | git hash-object -w --stdin)",
          `printf '%s' "$oid" > '${oidFile}'`,
          `while [ ! -e '${shellRelease}' ]; do sleep 0.05; done`,
          'git update-index --add --cacheinfo "100644,$oid,sibling.txt"',
        ].join(" && "),
        background: true,
      })] };
    }
    await siblingRelease.promise;
    return { text: "Done" };
  });
  const oidFile = path.join(fx.root, "sibling-oid");
  const shellRelease = path.join(fx.root, "release-merge-sibling");
  const projectName = "Conflicting private merge";
  const project = await gitProject(fx, projectName, { privacyTier: "public" });
  const { projectRef, repoPath, defaultBranch } = project;
  const candidate = await startTaskWithWorktree(fx, projectRef, "Private candidate");
  const { taskRef, worktreePath } = candidate.task;
  let sibling: Awaited<ReturnType<typeof startTaskWithWorktree>> | undefined;
  try {
    await fx.host.raiseTaskPrivacyTier(taskRef, "private");
    const candidateOid = await commitFile(worktreePath!, "app.txt", "PRIVATE_CONFLICT\n", "Private candidate");
    const source = path.join(fx.root, projectName);
    const newBase = await commitFile(source, "app.txt", "PUBLIC_CONFLICT\n", "Public base change");
    await runGit(["-C", repoPath, "fetch", "--no-write-fetch-head", source, `${newBase}:refs/heads/${defaultBranch}`]);
    candidateRelease.resolve();
    await candidate.run;
    const decision = await until(() => fx.host.ledger.listDecisions({ commandScope: taskRef, status: "open" })
      .find(({ kind }) => kind === "unchecked_merge"), "the private merge decision");
    assert.partialDeepStrictEqual(decision.details, { candidateCommit: candidateOid, baseCommit: newBase });

    sibling = await startTaskWithWorktree(fx, projectRef, "Public sibling", "MERGE_SIBLING");
    const publicTask = sibling.task;
    const siblingOid = await until(
      () => fs.existsSync(oidFile) && fs.readFileSync(oidFile, "utf8"), "the sibling shell to write its object",
    );
    const [shell] = fx.host.listJobs({ scopeRef: publicTask.taskRef, kind: "shell", status: "running" });
    assert.ok(shell);
    const marker = path.join(repoPath, "neul-merge-cleanup-pending");

    await assert.rejects(fx.host.resolveDecision(decision.ref, { action: "approve" }), /Merge conflict merging/);
    assert.equal(await hasObject(repoPath, siblingOid), true);
    assert.equal(await hasObject(repoPath, candidateOid), true);
    assert.equal((await runGit(["-C", repoPath, "for-each-ref", "refs/neul/merge"])).stdout, "");
    assert.equal(fs.existsSync(marker), true);
    assert.equal(fx.host.getTask(taskRef)?.gitIsolationPending, true);

    fs.writeFileSync(shellRelease, "");
    await until(() => fx.host.getTask(taskRef)?.gitIsolationPending === false, "deferred merge cleanup");
    assert.partialDeepStrictEqual(fx.host.getJob(shell.jobRef), { status: "completed", exitCode: 0 });
    assert.equal(fs.existsSync(marker), false);
    assert.equal(await hasObject(repoPath, candidateOid), false);
    assert.equal((await runGit(["-C", publicTask.worktreePath!, "show", ":sibling.txt"])).stdout, "SIBLING_OBJECT\n");
  } finally {
    candidateRelease.resolve();
    siblingRelease.resolve();
    fs.writeFileSync(shellRelease, "");
    await Promise.all([candidate.run, sibling?.run]);
  }
});

test("a public sibling's background shell defers a raised task's isolation and keeps its objects through the prune", TIMEOUT, async (t) => {
  const raisedRelease = Promise.withResolvers<void>();
  const siblingRelease = Promise.withResolvers<void>();
  const fx = await fixture(t, async (ctx) => {
    if (roleOf(ctx) !== "lead") return { text: "Done" };
    const first = (ctx.messages as readonly Message[]).find((message) => message.role === "user");
    if (!first || !contentText(first.content).includes("PUBLIC_SHELL")) {
      await raisedRelease.promise;
      return { text: "Done" };
    }
    if (lastMessage(ctx).message.role === "user") {
      // Stages one blob and writes an unreferenced one into the shared repository, then stages the latter on release.
      return { toolCalls: [tool("bash", {
        command: [
          "echo PUBLIC_STAGED > staged.txt && git add staged.txt",
          "echo PUBLIC_WRITTEN | git hash-object -w --stdin > written-oid.txt",
          `touch '${siblingReady}'`,
          `while [ ! -e '${releaseSibling}' ]; do sleep 0.05; done`,
          "git update-index --add --cacheinfo \"100644,$(cat written-oid.txt),written.txt\"",
          "echo PUBLIC_UNCOMMITTED > uncommitted.txt",
        ].join(" && "),
        background: true,
      })] };
    }
    await siblingRelease.promise;
    return { text: "Done" };
  });
  const siblingReady = path.join(fx.root, "sibling-ready");
  const releaseSibling = path.join(fx.root, "release-sibling");
  const project = await gitProject(fx, "Shared writer", { privacyTier: "public" });
  const repo = fs.realpathSync(project.repoPath);
  const privateRepo = path.join(path.dirname(repo), "private.git");
  const raised = await startTaskWithWorktree(fx, project.projectRef, "Raised sibling");
  const sibling = await startTaskWithWorktree(fx, project.projectRef, "Public sibling", "PUBLIC_SHELL");
  const raisedTree = raised.task.worktreePath!;
  const siblingTree = sibling.task.worktreePath!;
  try {
    await commitFile(raisedTree, "raised.txt", "SHARED_WRITER_SECRET\n", "Raised change");
    await until(() => fs.existsSync(siblingReady), "the public sibling's shell to write its objects");
    const [shell] = fx.host.listJobs({ scopeRef: sibling.task.taskRef, kind: "shell", status: "running" });
    assert.ok(shell);
    const writtenOid = fs.readFileSync(path.join(siblingTree, "written-oid.txt"), "utf8").trim();

    // The raised task has no writer of its own, but pruning the shared repository now could delete the sibling's
    // unreferenced object: isolation stays pending.
    assert.equal((await fx.host.raiseTaskPrivacyTier(raised.task.taskRef, "private")).gitIsolationPending, true);
    await assert.rejects(fx.host.getTaskDiff(raised.task.taskRef), GitIsolationDeferredError);
    assert.equal(await commonDir(raisedTree), repo);
    assert.equal(await hasObject(repo, writtenOid), true);

    // Once the public shell exits, the deferred isolation finishes and the sibling's objects survive it.
    fs.writeFileSync(releaseSibling, "");
    await until(() => fx.host.getTask(raised.task.taskRef)?.gitIsolationPending === false, "the deferred Git isolation");
    assert.partialDeepStrictEqual(fx.host.getJob(shell.jobRef), { status: "completed", exitCode: 0 });
    assert.equal(await commonDir(raisedTree), fs.realpathSync(privateRepo));
    assert.equal(await commonDir(siblingTree), repo);
    assert.deepEqual(
      (await runGit(["-C", siblingTree, "diff", "--cached", "--name-only"])).stdout.trim().split("\n").sort(),
      ["staged.txt", "written.txt"],
    );
    assert.equal((await runGit(["-C", siblingTree, "cat-file", "-p", writtenOid])).stdout, "PUBLIC_WRITTEN\n");
    assert.equal(fs.readFileSync(path.join(siblingTree, "uncommitted.txt"), "utf8"), "PUBLIC_UNCOMMITTED\n");
    assert.doesNotMatch(await allObjects(repo), /SHARED_WRITER_SECRET/);
  } finally {
    raisedRelease.resolve();
    siblingRelease.resolve();
    fs.writeFileSync(releaseSibling, "");
    await Promise.all([raised.run, sibling.run]);
  }
});

test("a retained linked worktree's HEAD, reflog and operation state defer isolation", TIMEOUT, async (t) => {
  const release = Promise.withResolvers<void>();
  const fx = await fixture(t, async () => {
    await release.promise;
    return { text: "Done" };
  });
  const project = await gitProject(fx, "Retained linked worktree", { privacyTier: "public" });
  const raised = await startTaskWithWorktree(fx, project.projectRef, "Raised");
  const sibling = await startTaskWithWorktree(fx, project.projectRef, "Public sibling");
  try {
    const { taskRef, worktreePath } = raised.task;
    const siblingTree = sibling.task.worktreePath!;
    const repo = fs.realpathSync(project.repoPath);
    const commit = await commitFile(worktreePath!, "secret.txt", "LINKED_WORKTREE_SECRET\n", "Secret");
    const git = (...args: string[]) => runGit(["-C", siblingTree, ...TEST_IDENTITY, ...args]);
    const adminDir = (await git("rev-parse", "--absolute-git-dir")).stdout.trim();
    const assertRetained = async () => {
      await assert.rejects(fx.host.raiseTaskPrivacyTier(taskRef, "private"), /shared worktree .* still retains task commit/);
      assert.equal(fx.host.getTask(taskRef)?.gitIsolationPending, true);
      assert.equal(await commonDir(worktreePath!), repo);
      assert.equal(await hasObject(repo, commit), true);
    };

    await git("switch", "--detach", commit);
    fs.rmSync(path.join(adminDir, "logs", "HEAD"), { force: true });
    await assertRetained();

    await git("-c", "core.logAllRefUpdates=true", "switch", project.defaultBranch);
    assert.match(fs.readFileSync(path.join(adminDir, "logs", "HEAD"), "utf8"), new RegExp(commit));
    await assertRetained();

    await git("reflog", "expire", "--expire=now", "HEAD");
    await git("update-ref", "ORIG_HEAD", commit);
    await assertRetained();

    await git("update-ref", "-d", "ORIG_HEAD");
    assert.partialDeepStrictEqual(await fx.host.raiseTaskPrivacyTier(taskRef, "private"), {
      gitIsolationPending: false, gitIsolated: true,
    });
    assert.equal(await hasObject(repo, commit), false);
  } finally {
    release.resolve();
    await Promise.all([raised.run, sibling.run]);
  }
});

test("a queued task raised during startup allocates privately while a public writer stays live", TIMEOUT, async (t) => {
  const releaseStartup = Promise.withResolvers<void>();
  const allocating = Promise.withResolvers<void>();
  const probes = probeSiblings();
  const fx = await fixture(t, (ctx) => {
    if (lastMessage(ctx).text.includes("HOLD_SHARED_WRITER")) {
      return { toolCalls: [tool("bash", {
        command: `touch '${writerReady}'; while [ ! -e '${releaseWriter}' ]; do sleep 0.05; done`,
        background: true,
      })] };
    }
    return probes.handle(ctx) ?? { text: "Done" };
  });
  const writerReady = path.join(fx.root, "writer-ready");
  const releaseWriter = path.join(fx.root, "release-writer");
  const project = await gitProject(fx, "Startup allocation", { privacyTier: "public" });
  const sibling = await startTaskWithWorktree(fx, project.projectRef, "Writer", "HOLD_SHARED_WRITER");
  const queued = await fx.host.createTask({
    projectRef: project.projectRef, title: "Raise during allocation", prompt: "PROBE_PRIVATE_ALLOC", autoStart: false,
  });
  assert.equal(queued.kind, "created");
  const { taskRef } = queued.task;
  const allocate = fx.host.projects.allocateTaskWorktree.bind(fx.host.projects);
  const mock = t.mock.method(fx.host.projects, "allocateTaskWorktree", async (projectRef: string, taskRef: string) => {
    allocating.resolve();
    await releaseStartup.promise;
    return allocate(projectRef, taskRef);
  }, { times: 1 });
  const run = fx.host.startTask(taskRef);
  try {
    await until(() => fs.existsSync(writerReady), "the shared writer to start");
    await allocating.promise;
    await fx.host.raiseTaskPrivacyTier(taskRef, "private");
    releaseStartup.resolve();
    const task = await run;
    assert.partialDeepStrictEqual(task, { gitIsolationPending: false, gitIsolated: true });
    assert.equal(await commonDir(task.worktreePath!), fs.realpathSync(path.join(path.dirname(project.repoPath), "private.git")));
    assert.ok(fs.existsSync(path.join(task.worktreePath!, "probe-marker.txt")));
    assert.equal(fx.host.listJobs({ scopeRef: sibling.task.taskRef, status: "running" }).length, 1);
    assert.equal(await runProbe(fx, project.projectRef, "PROBE_PUBLIC_ALLOC", []), true);
  } finally {
    mock.mock.restore();
    releaseStartup.resolve();
    fs.writeFileSync(releaseWriter, "");
    await Promise.all([run, sibling.run]);
  }
});

test("restart stops a foreground shell a crashed host left writing in a raised task worktree before isolating it", TIMEOUT, async (t) => {
  let launched = false;
  const fx = await fixture(t, () => {
    if (launched) return { text: "Done" };
    launched = true;
    // Records the worktree's `.git` link at the moment it is stopped, then keeps appending until then. Its output goes
    // to /dev/null: the crashed host's pipes have no reader, so bash's "Terminated" notice for the killed `sleep` would
    // otherwise raise SIGPIPE and kill it before the TERM trap records anything.
    return { toolCalls: [tool("bash", {
      command: `exec >/dev/null 2>&1; trap 'cat .git > "${stopped}"; exit 0' TERM; touch "${ready}"; ` +
        "while :; do echo tick >> foreground-writes.log; sleep 0.05; done",
    })] };
  }, { shellAutoBackgroundMs: 600_000, preserveShellProcessesOnClose: true });
  const ready = path.join(fx.root, "foreground-ready");
  const stopped = path.join(fx.root, "foreground-stopped");
  const project = await gitProject(fx, "Foreground writer", { privacyTier: "public" });
  const privateRepo = path.join(path.dirname(fs.realpathSync(project.repoPath)), "private.git");
  const { task, run } = await startTaskWithWorktree(fx, project.projectRef, "Foreground shell");
  const { taskRef } = task;
  const worktree = task.worktreePath!;
  await until(() => fs.existsSync(ready), "the foreground shell to start");

  // Recorded the moment it spawned, while it still runs in the foreground, and hidden from the job list.
  const guard = fx.host.ledger.listJobs({ scopeRef: taskRef, includeForegroundLingering: true })
    .find((job) => job.metadata?.foregroundRunning === true);
  assert.ok(guard?.pid && guard.procStartTicks);
  const { pid } = guard;
  t.after(() => {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // Already stopped.
    }
  });
  assert.partialDeepStrictEqual(guard, { pgid: pid, status: "completed", delivered: true });
  assert.equal(fs.realpathSync(guard.cwd!), fs.realpathSync(worktree));
  assert.equal(guard.procStartTicks, readProcStartTicks(pid));
  assert.deepEqual(fx.host.listJobs({ scopeRef: taskRef }), []);

  assert.partialDeepStrictEqual(await fx.host.raiseTaskPrivacyTier(taskRef, "private"), { gitIsolationPending: true });
  assert.equal(await commonDir(worktree), fs.realpathSync(project.repoPath));

  // The host goes away as a crash would: the shell keeps writing in the foreground and nothing settles its guard.
  await fx.restart();
  await run;

  // The new host stopped it through its record while the worktree still linked to the shared repository, then
  // isolated the task with every write intact.
  const link = fs.readFileSync(stopped, "utf8");
  assert.match(link, /^gitdir: /);
  assert.doesNotMatch(link, /private\.git/, "stopped before its worktree was relinked");
  await until(() => !hasLiveGroupMembers(pid), "the foreground shell group to exit");
  assert.equal(fx.host.ledger.getJob(guard.jobRef), undefined);
  await until(() => fx.host.getTask(taskRef)?.gitIsolationPending === false, "isolation after the writer stopped");
  assert.equal(await commonDir(worktree), privateRepo);
  const writes = fs.readFileSync(path.join(worktree, "foreground-writes.log"), "utf8");
  assert.match(writes, /^(?:tick\n)+$/);
  await delay(150);
  assert.equal(fs.readFileSync(path.join(worktree, "foreground-writes.log"), "utf8"), writes, "nothing writes any more");
  assert.match((await runGit(["-C", worktree, "status", "--porcelain"])).stdout, /\?\? foreground-writes\.log/);
  assert.deepEqual(fx.host.listJobs({ scopeRef: taskRef }), []);
});

test("privacy isolation keeps a pre-existing public branch a task only checked out", TIMEOUT, async (t) => {
  const release = Promise.withResolvers<void>();
  const probes = probeSiblings();
  const fx = await fixture(t, async (ctx) => {
    if (roleOf(ctx) !== "lead") return { text: "Done" };
    const probed = probes.handle(ctx);
    if (probed) return probed;
    await release.promise;
    return { text: "Done" };
  });
  const project = await gitProject(fx, "Public feature branch", { privacyTier: "public" });
  const repo = fs.realpathSync(project.repoPath);
  const base = project.headCommit!;
  // An unmerged public commit, only on a branch that existed before the task.
  const feature = (await runGit([
    "-C", repo, ...TEST_IDENTITY, "commit-tree", `${base}^{tree}`, "-p", base, "-m", "PUBLIC_FEATURE_COMMIT",
  ])).stdout.trim();
  await runGit(["-C", repo, "update-ref", "refs/heads/feature/public", feature]);
  const held = await startTaskWithWorktree(fx, project.projectRef, "Public branch reader");
  const tree = held.task.worktreePath!;
  const runs = [held.run];
  try {
    await runGit(["-C", tree, "switch", "feature/public"]);

    assert.equal((await fx.host.raiseTaskPrivacyTier(held.task.taskRef, "private")).gitIsolationPending, false);

    assert.equal(await commonDir(tree), fs.realpathSync(path.join(path.dirname(repo), "private.git")));
    assert.equal((await runGit(["-C", tree, "status", "--short", "--branch"])).stdout.trim(), "## feature/public");
    assert.equal((await runGit(["-C", repo, "rev-parse", "--verify", "refs/heads/feature/public"])).stdout.trim(), feature);
    await runGit(["-C", repo, "gc", "--prune=now"]);
    assert.equal(await hasObject(repo, feature), true);
    assert.equal(await runProbe(fx, project.projectRef, "PROBE_PUBLIC_FEATURE", runs), true);
    assert.equal((await runGit(["-C", repo, "rev-parse", "--verify", "refs/heads/feature/public"])).stdout.trim(), feature);
  } finally {
    release.resolve();
    await Promise.all(runs);
  }
});

test("privacy isolation moves task commits off a pre-existing public branch and keeps its public tip", TIMEOUT, async (t) => {
  const release = Promise.withResolvers<void>();
  const fx = await fixture(t, async () => {
    await release.promise;
    return { text: "Done" };
  });
  const project = await gitProject(fx, "Advanced public branch", { privacyTier: "public" });
  const repo = fs.realpathSync(project.repoPath);
  const base = project.headCommit!;
  const feature = (await runGit([
    "-C", repo, ...TEST_IDENTITY, "commit-tree", `${base}^{tree}`, "-p", base, "-m", "PUBLIC_FEATURE_COMMIT",
  ])).stdout.trim();
  await runGit(["-C", repo, "update-ref", "refs/heads/feature/public", feature]);
  const { task, run } = await startTaskWithWorktree(fx, project.projectRef, "Public branch writer");
  const tree = task.worktreePath!;
  try {
    await runGit(["-C", tree, "switch", "feature/public"]);
    const secret = await commitFile(tree, "secret.txt", "ADVANCED_BRANCH_SECRET\n", "ADVANCED_BRANCH_COMMIT");

    assert.equal((await fx.host.raiseTaskPrivacyTier(task.taskRef, "private")).gitIsolationPending, false);

    const privateRepo = await commonDir(tree);
    assert.equal(privateRepo, fs.realpathSync(path.join(path.dirname(repo), "private.git")));
    assert.equal((await runGit(["-C", tree, "status", "--short", "--branch"])).stdout.trim(), "## feature/public");
    assert.equal((await runGit(["-C", privateRepo, "rev-parse", "refs/heads/feature/public"])).stdout.trim(), secret);
    // The shared repository keeps the branch at its public tip and loses every trace of the task's commit.
    assert.equal((await runGit(["-C", repo, "rev-parse", "--verify", "refs/heads/feature/public"])).stdout.trim(), feature);
    assert.equal(await hasObject(repo, secret), false);
    assert.doesNotMatch(await allObjects(repo), /ADVANCED_BRANCH_/);
    assert.equal(await hasObject(repo, feature), true);
  } finally {
    release.resolve();
    await run;
  }
});

test("pruning the shared repository keeps an idle sibling worktree's AUTO_MERGE tree", TIMEOUT, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "neul-prune-pin-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const seed = path.join(root, "seed");
  await runGit(["init", "--quiet", "--initial-branch=main", "--", seed]);
  await commitFile(seed, "file.txt", "base\n", "Base");
  const repo = path.join(root, "repo.git");
  await runGit(["clone", "--quiet", "--bare", "--", seed, repo]);
  const sibling = path.join(root, "sibling");
  await runGit(["-C", repo, "worktree", "add", "--quiet", "-b", "sibling", "--", sibling, "main"]);
  await commitFile(sibling, "file.txt", "SIBLING_SIDE\n", "Sibling side");
  const other = path.join(root, "other");
  await runGit(["-C", repo, "worktree", "add", "--quiet", "-b", "other", "--", other, "main"]);
  await commitFile(other, "file.txt", "OTHER_SIDE\n", "Other side");
  const merge = await runGit(["-C", sibling, ...TEST_IDENTITY, "merge", "other"], { allowFailure: true });
  assert.notEqual(merge.code, 0, "the sibling stops in a conflicted merge");
  const adminDir = (await runGit(["-C", sibling, "rev-parse", "--git-dir"])).stdout.trim();
  const autoMergePath = path.join(path.isAbsolute(adminDir) ? adminDir : path.join(sibling, adminDir), "AUTO_MERGE");
  if (!fs.existsSync(autoMergePath)) return t.skip("this Git does not record AUTO_MERGE");
  const autoMerge = fs.readFileSync(autoMergePath, "utf8").trim();
  // The conflicted tree is reachable only through the sibling's AUTO_MERGE.
  await runGit(["-C", repo, "repack", "-a", "-d", "-q"]);
  assert.equal(await hasObject(repo, autoMerge), true);

  await pruneUnreachableObjects(repo);
  assert.equal(await hasObject(repo, autoMerge), true, "the sibling's AUTO_MERGE tree survives the prune");
  assert.equal((await runGit(["-C", repo, "for-each-ref", "refs/neul/prune-pin"])).stdout.trim(), "", "no pin outlives the prune");
});

test("raising a task mid-ort-conflict keeps its AUTO_MERGE tree through repository GC", TIMEOUT, async (t) => {
  const release = Promise.withResolvers<void>();
  const fx = await fixture(t, async () => {
    await release.promise;
    return { text: "Done" };
  });
  const project = await gitProject(fx, "Auto merge", { privacyTier: "public" });
  const repo = fs.realpathSync(project.repoPath);
  const { task, run, uuid } = await startTaskWithWorktree(fx, project.projectRef, "Conflicted ort merge");
  const tree = task.worktreePath!;
  try {
    const theirs = await commitFile(tree, "app.txt", "AUTO_THEIRS_SECRET\n", "theirs");
    await runGit(["-C", tree, "reset", "--hard", "HEAD~1"]);
    await commitFile(tree, "app.txt", "AUTO_OURS_SECRET\n", "ours");
    const merge = await runGit([
      "-C", tree, ...TEST_IDENTITY, "merge", "--no-edit", "-s", "ort", theirs,
    ], { allowFailure: true });
    assert.notEqual(merge.code, 0, "the merge conflicts");
    const autoMerge = await runGit(["-C", tree, "rev-parse", "--verify", "--quiet", "AUTO_MERGE"], { allowFailure: true });
    if (autoMerge.code !== 0) {
      t.skip("this Git does not record AUTO_MERGE");
      return;
    }
    const autoTree = autoMerge.stdout.trim();
    assert.equal((await runGit(["-C", tree, "cat-file", "-t", autoTree])).stdout.trim(), "tree");
    // Conflict markers live only in the AUTO_MERGE tree once the worktree file is resolved by hand.
    assert.match((await runGit(["-C", tree, "show", "AUTO_MERGE:app.txt"])).stdout, /^<<<<<<< /m);
    fs.writeFileSync(path.join(tree, "app.txt"), "resolved by hand\n");

    assert.equal((await fx.host.raiseTaskPrivacyTier(task.taskRef, "private")).gitIsolationPending, false);

    const privateRepo = await commonDir(tree);
    assert.equal(privateRepo, fs.realpathSync(path.join(path.dirname(repo), "private.git")));
    assert.equal(
      (await runGit(["-C", privateRepo, "rev-parse", `refs/neul/task-history/${uuid}/tree-${autoTree}`])).stdout.trim(),
      autoTree,
    );
    for (const gitDir of [repo, privateRepo]) await runGit(["-C", gitDir, "gc", "--prune=now"]);

    assert.equal((await runGit(["-C", tree, "rev-parse", "AUTO_MERGE"])).stdout.trim(), autoTree);
    const diff = await runGit(["-C", tree, "diff", "AUTO_MERGE", "--", "app.txt"]);
    assert.match(diff.stdout, /^-<<<<<<< /m);
    assert.match(diff.stdout, /^\+resolved by hand$/m);
    assert.equal(await hasObject(repo, autoTree), false);
    assert.doesNotMatch(await allObjects(repo), /AUTO_(?:OURS|THEIRS)_SECRET/);
  } finally {
    release.resolve();
    await run;
  }
});

test("restoring a public branch keeps its unrelated public reflog entries through GC and drops only the task's", TIMEOUT, async (t) => {
  const release = Promise.withResolvers<void>();
  const fx = await fixture(t, async () => {
    await release.promise;
    return { text: "Done" };
  });
  const project = await gitProject(fx, "Public branch reflog", { privacyTier: "public" });
  const repo = fs.realpathSync(project.repoPath);
  const base = project.headCommit!;
  // The branch and its history predate the task (recently enough that a default `git gc` keeps the reflog).
  const past = { env: { GIT_COMMITTER_DATE: new Date(Date.now() - 3_600_000).toISOString() } };
  const commit = async (parent: string, message: string) => (await runGit([
    "-C", repo, ...TEST_IDENTITY, "commit-tree", `${base}^{tree}`, "-p", parent, "-m", message,
  ], past)).stdout.trim();
  const feature = await commit(base, "PUBLIC_FEATURE_COMMIT");
  const publicReflogCommit = await commit(feature, "PUBLIC_REFLOG_COMMIT");
  const ref = "refs/heads/feature/public";
  await runGit(["-C", repo, ...TEST_IDENTITY, "update-ref", "--create-reflog", "-m", "branch: Created", ref, feature], past);
  await runGit(["-C", repo, ...TEST_IDENTITY, "update-ref", "-m", "commit: public work", ref, publicReflogCommit], past);
  // Only the branch's reflog keeps the reset-away public commit alive.
  await runGit(["-C", repo, ...TEST_IDENTITY, "update-ref", "-m", "reset: moving to feature", ref, feature], past);
  const reflogPath = path.join(repo, "logs", ref);
  const publicHistory = fs.readFileSync(reflogPath, "utf8");
  const { task, run } = await startTaskWithWorktree(fx, project.projectRef, "Public branch reflog writer");
  const tree = task.worktreePath!;
  try {
    await runGit(["-C", tree, "switch", "feature/public"]);
    const secret = await commitFile(tree, "secret.txt", "REFLOG_BRANCH_SECRET\n", "REFLOG_BRANCH_COMMIT");
    assert.ok(fs.readFileSync(reflogPath, "utf8").includes(secret));

    assert.equal((await fx.host.raiseTaskPrivacyTier(task.taskRef, "private")).gitIsolationPending, false);
    await runGit(["-C", repo, "gc", "--prune=now"]);

    assert.equal((await runGit(["-C", repo, "rev-parse", "--verify", ref])).stdout.trim(), feature);
    assert.equal(fs.readFileSync(reflogPath, "utf8"), publicHistory);
    const reflog = (await runGit(["-C", repo, "log", "-g", "--format=%H", ref])).stdout;
    assert.match(reflog, new RegExp(publicReflogCommit));
    assert.equal(await hasObject(repo, publicReflogCommit), true);
    assert.equal(await hasObject(repo, feature), true);
    assert.equal(await hasObject(repo, secret), false);
    assert.doesNotMatch(await allObjects(repo), /REFLOG_BRANCH_/);
    assert.equal((await runGit(["-C", await commonDir(tree), "rev-parse", ref])).stdout.trim(), secret);
  } finally {
    release.resolve();
    await run;
  }
});

test("a chat turn whose model selection throws settles and leaves the chat ready for the next message", TIMEOUT, async (t) => {
  const fx = await fixture(t, () => ({ text: "Recovered answer" }));
  const chat = await fx.host.createChat();
  let fail = true;
  fx.host.models.setAvailabilityChecker(async () => {
    await delay(0);
    if (fail) throw new Error("AVAILABILITY_SERVICE_DOWN");
    return { allowed: true };
  });

  const failed = await fx.host.sendChatMessage(chat.chatRef, { content: "First", wait: true });
  assert.equal(failed.ok, false);
  assert.match(failed.error ?? "", /AVAILABILITY_SERVICE_DOWN/);
  assert.ok(failed.turnRef);
  assert.partialDeepStrictEqual(fx.host.ledger.getTurn(failed.turnRef), { status: "failed", error: "AVAILABILITY_SERVICE_DOWN" });
  assert.partialDeepStrictEqual(fx.host.ledger.getInstruction(failed.instruction!.instructionRef), {
    status: "failed", reason: "AVAILABILITY_SERVICE_DOWN",
  });
  assert.equal(fx.host.ledger.getCommand(chat.chatRef, failed.turnRef)?.status, "failed");
  assert.equal(fx.host.getChat(chat.chatRef)?.activeTurnRef, null);

  fail = false;
  const next = await fx.host.sendChatMessage(chat.chatRef, { content: "Second", wait: true });
  assert.equal(next.ok, true, next.error);
  assert.notEqual(next.turnRef, failed.turnRef);
  assert.equal(fx.host.ledger.getTurn(next.turnRef!)?.status, "completed");
  assert.equal(fx.host.getChat(chat.chatRef)?.activeTurnRef, null);
});

test("chat model compatibility rechecks a model changed while its availability check yields", TIMEOUT, async (t) => {
  const fx = await fixture(t, () => ({ text: "Unused" }), {
    autoClassifyFaux: false, extraProviders: [PUBLIC_PROVIDER, PRICED_PROVIDER],
  });
  const chat = await fx.host.createChat();
  await fx.host.raiseChatPrivacyTier(chat.chatRef, "private");
  await fx.host.updateChat(chat.chatRef, { model: pricedModel });
  assert.partialDeepStrictEqual(await fx.host.getChatModelCompatibility(chat.chatRef), { eligible: true, model: pricedModel });

  let switched = false;
  fx.host.models.setAvailabilityChecker(async () => {
    await delay(0);
    if (!switched) {
      switched = true;
      // The owner picks a public model while the private one is still being checked.
      fx.host.ledger.updateChat(chat.chatRef, { model: publicModel });
    }
    return { allowed: true };
  });
  assert.partialDeepStrictEqual(await fx.host.getChatModelCompatibility(chat.chatRef), {
    eligible: false, model: publicModel, code: "under_tier_model", suggestNewChat: true,
  });
  assert.equal(switched, true);
});

// -- check process groups, private default branch, chat tier route -------------------------------------------------

test("Git isolation waits for a check's process group to drain after SIGKILL before relinking or removing its worktree", TIMEOUT, async (t) => {
  const leadRelease = Promise.withResolvers<void>();
  // A long grace: the lingering child ignores SIGTERM, so the raise lands while the group is still alive.
  const fx = await fixture(t, async (ctx) => {
    if (roleOf(ctx) === "lead") await leadRelease.promise;
    return { text: "Done" };
  }, { shellCancelGraceMs: 1500 });
  const childPidFile = path.join(fx.root, "check-child.pid");
  const project = await gitProject(fx, "Check group drain", {
    privacyTier: "public",
    checkCommand: `(trap '' TERM; echo $BASHPID > '${childPidFile}'; ` +
      "while true; do echo LINGER >> lingering.txt; sleep 0.05; done) & exit 0",
  });
  const repo = fs.realpathSync(project.repoPath);
  const privateRepo = fs.realpathSync(path.dirname(repo)) + "/private.git";
  const { task, run } = await startTaskWithWorktree(fx, project.projectRef, "Check group drain");
  const { taskRef } = task;
  const tree = task.worktreePath!;
  try {
    await commitFile(tree, "change.txt", "change\n", "Change");
    leadRelease.resolve();
    const job = await until(
      () => fx.host.listJobs({ scopeRef: taskRef, kind: "check" }).find((entry) => entry.pid !== null && entry.cwd),
      "the candidate check to start",
    );
    const checkTree = job.cwd!;
    const pgid = job.pgid!;
    await until(() => fs.existsSync(childPidFile) && fs.readFileSync(childPidFile, "utf8").trim(), "the lingering check child to start");
    assert.ok(hasLiveGroupMembers(pgid), "the child outlives the check shell");

    const raised = await fx.host.raiseTaskPrivacyTier(taskRef, "private");
    assert.equal(raised.gitIsolationPending, true, "isolation waits for the check's process group");
    assert.equal(await commonDir(checkTree), repo, "the check worktree is not relinked under a live group");

    // Never is the isolation finished, or the check worktree removed, while a member of the group is alive.
    await until(() => {
      const pending = fx.host.getTask(taskRef)?.gitIsolationPending;
      const present = fs.existsSync(checkTree);
      const live = hasLiveGroupMembers(pgid);
      if (live) {
        assert.equal(pending, true, "isolation stays pending while the check group is alive");
        assert.equal(present, true, "the check worktree stays while the check group is alive");
      }
      return pending === false;
    }, "the deferred Git isolation");
    assert.equal(hasLiveGroupMembers(pgid), false, "the SIGTERM-ignoring child was killed");
    assert.equal(fs.existsSync(checkTree), false);
    assert.equal(await commonDir(tree), privateRepo);
    assert.equal(fx.host.listTaskChecks(taskRef).find((entry) => entry.jobRef === job.jobRef)?.status, "passed");
  } finally {
    leadRelease.resolve();
    await run;
    await fx.host.waitForTaskIdle(taskRef);
  }
});

test("a check whose process group cannot be stopped keeps its writer guard and worktree until the group exits", TIMEOUT, async (t) => {
  const leadRelease = Promise.withResolvers<void>();
  let stopAttempts = 0;
  const fx = await fixture(t, async (ctx) => {
    if (roleOf(ctx) === "lead") await leadRelease.promise;
    return { text: "Done" };
  }, {
    // As if the group could not be signalled: nothing is ever stopped.
    terminateCheckProcessGroup: async () => {
      stopAttempts++;
      return { killed: false, escalatedToSigkill: false, pidReused: false, alreadyExited: true };
    },
  });
  const release = path.join(fx.root, "release-lingering-check");
  const project = await gitProject(fx, "Unstoppable check group", {
    privacyTier: "public",
    checkCommand: `(while [ ! -e '${release}' ]; do echo LINGER >> lingering.txt; sleep 0.05; done) & exit 0`,
  });
  const repo = fs.realpathSync(project.repoPath);
  const privateRepo = fs.realpathSync(path.dirname(repo)) + "/private.git";
  const { task, run, uuid } = await startTaskWithWorktree(fx, project.projectRef, "Unstoppable check group");
  const { taskRef } = task;
  const tree = task.worktreePath!;
  try {
    await commitFile(tree, "secret.txt", "LINGER_SECRET\n", "LINGER_COMMIT");
    leadRelease.resolve();
    const job = await until(() => {
      const found = fx.host.listJobs({ scopeRef: taskRef, kind: "check" }).find((entry) => entry.status !== "running");
      return found?.metadata?.lingeringGroup === true ? found : undefined;
    }, "the check to finish with a lingering process group");
    const checkTree = job.cwd!;
    assert.ok(stopAttempts > 0);
    // The shell exited 0, but a live group member could still change the candidate: the check does not pass.
    assert.equal(job.status, "failed");
    assert.equal(job.exitCode, 0);
    assert.partialDeepStrictEqual(job.metadata, {
      unverifiedLiveOrphan: true, lingeringGroup: true, unverifiedLivePgid: job.pgid, verdictReached: false,
    });
    const check = fx.host.listTaskChecks(taskRef).find((entry) => entry.jobRef === job.jobRef);
    assert.equal(check?.status, "failed");
    assert.match(check?.summary ?? "", /process group was still running/);
    assert.ok(!fx.host.models.listRoleOutcomes().some((entry) => entry.sampleKey.endsWith(`${taskRef}:${check!.checkId}`)),
      "no check verdict is recorded against the lead's model");
    assert.ok(hasLiveGroupMembers(job.pgid!));
    assert.equal(fs.existsSync(checkTree), true, "the check worktree stays under its live process group");

    const raised = await fx.host.raiseTaskPrivacyTier(taskRef, "private");
    assert.equal(raised.gitIsolationPending, true, "isolation waits for the lingering check group");
    assert.equal(await commonDir(tree), repo, "the task worktree is not relinked");
    assert.equal(await commonDir(checkTree), repo, "the check worktree is not relinked");
    await delay(200);
    assert.equal(fx.host.getTask(taskRef)?.gitIsolationPending, true, "still pending while the group lives");
    assert.equal(fs.existsSync(checkTree), true);

    // The group exits on its own: its worktree is removed and the deferred isolation finishes.
    fs.writeFileSync(release, "");
    await until(() => fx.host.getTask(taskRef)?.gitIsolationPending === false, "the deferred Git isolation");
    assert.equal(hasLiveGroupMembers(job.pgid!), false);
    assert.equal(fs.existsSync(checkTree), false);
    assert.equal(await commonDir(tree), privateRepo);
    assert.doesNotMatch((await runGit(["-C", repo, "worktree", "list", "--porcelain"])).stdout, new RegExp(uuid));
    assert.doesNotMatch(await allObjects(repo), /LINGER_SECRET|LINGER_COMMIT/);
    assert.partialDeepStrictEqual(fx.host.getJob(job.jobRef)?.metadata, { lingeringGroup: false, unverifiedLiveOrphan: false });
  } finally {
    leadRelease.resolve();
    fs.writeFileSync(release, "");
    await run;
    await fx.host.waitForTaskIdle(taskRef);
  }
});

test("a brand-new private task's check resolves the default branch, and syncs never move one a private worktree holds", TIMEOUT, async (t) => {
  const leadRelease = Promise.withResolvers<void>();
  const fx = await fixture(t, async (ctx) => {
    if (roleOf(ctx) === "lead") await leadRelease.promise;
    return { text: "Done" };
  });
  const project = await gitProject(fx, "Private default check", { privacyTier: "public" });
  const { defaultBranch } = project;
  await fx.host.updateProject({ projectRef: project.projectRef, checkCommand: `git diff --check ${defaultBranch}` });
  const repo = fs.realpathSync(project.repoPath);
  const privateRepo = fs.realpathSync(path.dirname(repo)) + "/private.git";
  const branchRef = `refs/heads/${defaultBranch}`;
  const revParse = async (repoPath: string, rev: string) => (await runGit(["-C", repoPath, "rev-parse", rev])).stdout.trim();
  const publicTip = await revParse(repo, branchRef);

  const created = await fx.host.createTask({ projectRef: project.projectRef, title: "Fresh private", prompt: "Hold", autoStart: false });
  assert.equal(created.kind, "created");
  const { taskRef } = created.task;
  assert.equal((await fx.host.raiseTaskPrivacyTier(taskRef, "private")).gitIsolationPending, false);
  const run = fx.host.startTask(taskRef).then(() => undefined, () => undefined);
  try {
    const task = await until(() => fx.host.getTask(taskRef)?.worktreePath ? fx.host.getTask(taskRef) : undefined, "a worktree");
    const tree = task.worktreePath!;
    assert.equal(await commonDir(tree), privateRepo, "the task starts in private Git");
    await commitFile(tree, "feature.txt", "feature\n", "Feature");
    leadRelease.resolve();
    const job = await until(
      () => fx.host.listJobs({ scopeRef: taskRef, kind: "check" }).find((entry) => entry.status !== "running"),
      "the candidate check to finish",
    );
    assert.doesNotMatch(job.boundedOutput ?? "", /bad revision/);
    assert.equal(fx.host.listTaskChecks(taskRef).find((entry) => entry.jobRef === job.jobRef)?.status, "passed",
      job.boundedOutput ?? "");
    assert.equal(await revParse(privateRepo, branchRef), publicTip, "private Git names the public default branch");
    await run;

    const advancePublic = async () => {
      const tip = await revParse(repo, branchRef);
      const next = (await runGit([
        "-C", repo, ...TEST_IDENTITY, "commit-tree", `${tip}^{tree}`, "-p", tip, "-m", "PUBLIC_ADVANCE",
      ])).stdout.trim();
      await runGit(["-C", repo, "update-ref", branchRef, next, tip]);
      return next;
    };
    // Any private Git operation of the task syncs the public default branch into private Git.
    const sync = () => fx.host.projects.getBranchHead(project.projectRef, task.branch!);

    // Checked out in a private worktree: never moved, even as a fast-forward.
    await runGit(["-C", tree, "checkout", defaultBranch]);
    const second = await advancePublic();
    await sync();
    assert.equal(await revParse(privateRepo, branchRef), publicTip);
    assert.equal(await revParse(tree, "HEAD"), publicTip);
    assert.equal((await runGit(["-C", tree, "status", "--porcelain"])).stdout.trim(), "");
    assert.equal(await revParse(privateRepo, `refs/neul/public-heads/${defaultBranch}`), second);

    // Not checked out and holding nothing private: it follows the public branch.
    await runGit(["-C", tree, "switch", task.branch!]);
    await sync();
    assert.equal(await revParse(privateRepo, branchRef), second);

    // Advanced by a private task: never rewound or clobbered, checked out or not.
    await runGit(["-C", tree, "checkout", defaultBranch]);
    const advanced = await commitFile(tree, "private.txt", "PRIVATE_DEFAULT_BODY\n", "PRIVATE_DEFAULT");
    await runGit(["-C", tree, "switch", task.branch!]);
    const third = await advancePublic();
    await sync();
    assert.equal(await revParse(privateRepo, branchRef), advanced);
    assert.equal(await revParse(privateRepo, `refs/neul/public-heads/${defaultBranch}`), third);
    // Nothing private flows back.
    assert.equal(await revParse(repo, branchRef), third);
    assert.doesNotMatch(await allObjects(repo), /PRIVATE_DEFAULT/);
  } finally {
    leadRelease.resolve();
    await run;
    await fx.host.waitForTaskIdle(taskRef);
  }
});

test("the private default branch follows a rewritten public branch unless private work moved it", TIMEOUT, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "neul-private-rewrite-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const branch = "main";
  const branchRef = `refs/heads/${branch}`;
  const mirrorRef = `refs/neul/public-heads/${branch}`;
  const seed = path.join(root, "seed");
  await runGit(["init", "--quiet", `--initial-branch=${branch}`, "--", seed]);
  await commitFile(seed, "base.txt", "base\n", "Base");
  const repo = path.join(root, "repo.git");
  await runGit(["clone", "--quiet", "--bare", "--", seed, repo]);
  const privateRepo = privateBareRepoPath(repo);
  const revParse = async (repoPath: string, rev: string) => (await runGit(["-C", repoPath, "rev-parse", rev])).stdout.trim();
  // Rewrites the public branch onto a fresh root commit, as a force-push would.
  const rewritePublic = async (file: string) => {
    const blob = (await runGit(["-C", repo, "hash-object", "-w", "--stdin"], { stdin: `${file}\n` })).stdout.trim();
    const tree = (await runGit(["-C", repo, "mktree"], { stdin: `100644 blob ${blob}\t${file}\n` })).stdout.trim();
    const commit = (await runGit(["-C", repo, ...TEST_IDENTITY, "commit-tree", tree, "-m", `REWRITE ${file}`])).stdout.trim();
    await runGit(["-C", repo, "update-ref", branchRef, commit]);
    return commit;
  };

  await ensurePrivateBareRepo({ projectRepoPath: repo, privateRepoPath: privateRepo, defaultBranch: branch, objectFormat: "sha1" });
  const original = await revParse(repo, branchRef);
  assert.equal(await revParse(privateRepo, branchRef), original);
  assert.equal(await revParse(privateRepo, mirrorRef), original);

  // No private worktree holds the branch and it still sits at the previous mirror tip: it follows the rewrite.
  const rewritten = await rewritePublic("rewritten.txt");
  await syncPrivateDefaultBranch(repo, privateRepo, branch);
  assert.equal(await revParse(privateRepo, mirrorRef), rewritten);
  assert.equal(await revParse(privateRepo, branchRef), rewritten, "the private default branch follows the rewrite");

  // A candidate check in a private worktree diffs against the rewritten commit cleanly.
  const tree = path.join(root, "task");
  await runGit(["-C", privateRepo, "worktree", "add", "--quiet", "-b", "task", "--", tree, branch]);
  await commitFile(tree, "feature.txt", "feature\n", "Feature");
  const check = await runGit(["-C", tree, "diff", "--check", branch], { allowFailure: true });
  assert.equal(check.code, 0, check.stderr);
  assert.equal(await revParse(tree, `${branch}^{commit}`), rewritten);

  // Private work moved the branch off the mirror: a later rewrite never overwrites it.
  const privateTip = (await runGit([
    "-C", privateRepo, ...TEST_IDENTITY, "commit-tree", `${rewritten}^{tree}`, "-p", rewritten, "-m", "PRIVATE_MAIN",
  ])).stdout.trim();
  await runGit(["-C", privateRepo, "update-ref", branchRef, privateTip, rewritten]);
  const rewrittenAgain = await rewritePublic("again.txt");
  await syncPrivateDefaultBranch(repo, privateRepo, branch);
  assert.equal(await revParse(privateRepo, mirrorRef), rewrittenAgain);
  assert.equal(await revParse(privateRepo, branchRef), privateTip, "private work on the default branch is kept");
  assert.doesNotMatch(await allObjects(repo), /PRIVATE_MAIN/);
});

test("private.git mirrors public tags one way without moving a tag it already has", TIMEOUT, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "neul-private-tags-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const branch = "main";
  const seed = path.join(root, "seed");
  await runGit(["init", "--quiet", `--initial-branch=${branch}`, "--", seed]);
  await commitFile(seed, "base.txt", "base\n", "Base");
  await runGit(["-C", seed, ...TEST_IDENTITY, "tag", "-a", "v1.0.0", "-m", "Release 1.0.0"]);
  const repo = path.join(root, "repo.git");
  await runGit(["clone", "--quiet", "--bare", "--", seed, repo]);
  const privateRepo = privateBareRepoPath(repo);
  const revParse = async (repoPath: string, rev: string) => (await runGit(["-C", repoPath, "rev-parse", rev])).stdout.trim();

  await ensurePrivateBareRepo({ projectRepoPath: repo, privateRepoPath: privateRepo, defaultBranch: branch, objectFormat: "sha1" });
  assert.equal(await revParse(privateRepo, "refs/tags/v1.0.0"), await revParse(repo, "refs/tags/v1.0.0"));

  // A private check can describe its candidate against the public release tag.
  const tree = path.join(root, "task");
  await runGit(["-C", privateRepo, "worktree", "add", "--quiet", "-b", "task", "--", tree, branch]);
  await commitFile(tree, "feature.txt", "feature\n", "PRIVATE_FEATURE");
  assert.match((await runGit(["-C", tree, "describe", "--tags"])).stdout.trim(), /^v1\.0\.0-1-g/);

  // A private tag keeps its target when the public side gets a tag of the same name; new public tags still arrive.
  const privateTip = await revParse(tree, "HEAD");
  await runGit(["-C", privateRepo, "tag", "v2.0.0", privateTip]);
  await commitFile(seed, "next.txt", "next\n", "Next");
  await runGit(["-C", seed, "tag", "v2.0.0"]);
  await runGit(["-C", seed, "tag", "v2.1.0"]);
  await runGit(["-C", repo, "fetch", "--quiet", "--", seed, `+refs/heads/${branch}:refs/heads/${branch}`, "+refs/tags/*:refs/tags/*"]);
  await syncPrivateDefaultBranch(repo, privateRepo, branch);
  assert.equal(await revParse(privateRepo, "refs/tags/v2.0.0"), privateTip, "the private tag is not moved");
  assert.equal(await revParse(privateRepo, "refs/tags/v2.1.0"), await revParse(repo, "refs/tags/v2.1.0"));
  // Nothing private reaches the shared repository.
  assert.doesNotMatch(await allObjects(repo), /PRIVATE_FEATURE/);
});

test("a private candidate merge publishes only the approved commit", TIMEOUT, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "neul-approved-merge-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const baseBranch = "main";
  const seed = path.join(root, "seed");
  await runGit(["init", "--quiet", `--initial-branch=${baseBranch}`, "--", seed]);
  const baseCommit = await commitFile(seed, "base.txt", "base\n", "Base");
  const repo = path.join(root, "repo.git");
  await runGit(["clone", "--quiet", "--bare", "--", seed, repo]);
  const privateRepo = privateBareRepoPath(repo);
  await ensurePrivateBareRepo({ projectRepoPath: repo, privateRepoPath: privateRepo, defaultBranch: baseBranch, objectFormat: "sha1" });
  const taskRef = `task:${crypto.randomUUID()}`;
  const branch = `neul/${taskRef.slice("task:".length)}`;
  const worktreePath = path.join(root, "task");
  await runGit(["-C", privateRepo, "worktree", "add", "--quiet", "-b", branch, "--", worktreePath, baseBranch]);
  const approved = await commitFile(worktreePath, "feature.txt", "feature\n", "APPROVED_CANDIDATE");
  const merge = (expectedCandidateCommit: string) => mergeWorktreeBranchLocally({
    projectRef: "project:approved-merge", taskRef, bareRepoPath: repo, candidateRepoPath: privateRepo, worktreePath,
    baseCommit, branch, baseBranch, expectedCandidateCommit,
  });
  const publicTip = async () => (await runGit(["-C", repo, "rev-parse", `refs/heads/${baseBranch}`])).stdout.trim();

  // The branch moved after the approval was checked: nothing is fetched into the project repository.
  await commitFile(worktreePath, "late.txt", "late\n", "LATE_PRIVATE_COMMIT");
  await assert.rejects(merge(approved), /is not the approved commit/);
  assert.equal(await publicTip(), baseCommit);
  assert.doesNotMatch(await allObjects(repo), /APPROVED_CANDIDATE|LATE_PRIVATE_COMMIT/);

  // Back at the approved commit, edits made since stay in the worktree instead of being swept into the merge.
  await runGit(["-C", worktreePath, "reset", "--quiet", "--hard", approved]);
  fs.writeFileSync(path.join(worktreePath, "feature.txt"), "UNAPPROVED_EDIT\n");
  const merged = await merge(approved);
  assert.equal(merged.mergedCommit, approved);
  assert.equal(await publicTip(), approved);
  assert.equal((await runGit(["-C", worktreePath, "rev-parse", "HEAD"])).stdout.trim(), approved);
  assert.equal(fs.readFileSync(path.join(worktreePath, "feature.txt"), "utf8"), "UNAPPROVED_EDIT\n");
  assert.doesNotMatch(await allObjects(repo), /UNAPPROVED_EDIT|LATE_PRIVATE_COMMIT/);
});

test("a committed chat tier raise is reported even when the model compatibility check fails", TIMEOUT, async (t) => {
  const fx = await fixture(t, () => ({ text: "Done" }), {}, true);
  const chat = await fx.host.createChat({ title: "Compatibility failure", privacyTier: "public" });
  t.mock.method(fx.host, "getChatModelCompatibility", async () => {
    throw new Error("availability checker failed");
  });
  const raised = await fx.request<{ chat: ChatRecord; modelCompatibility: ChatModelCompatibility | null; modelCompatibilityError?: string }>(
    "POST", `/api/chats/${chat.chatRef}/tier`, { privacyTier: "private" },
  );
  assert.equal(raised.chat.privacyTier, "private");
  assert.equal(raised.modelCompatibility, null);
  assert.match(raised.modelCompatibilityError ?? "", /availability checker failed/);
  assert.equal(fx.host.getChat(chat.chatRef)?.privacyTier, "private");
});
