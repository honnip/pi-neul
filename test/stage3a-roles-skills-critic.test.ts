import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import type { Provider } from "@earendil-works/pi-ai/models";
import type { ConversationId } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { SettingsView } from "../src/host/models.ts";
import { NeulHost, type NeulHostOptions, type RoleDefaultsView, type TaskDetail } from "../src/host/runtime.ts";
import type { ScriptedModelCallContext, ScriptedModelHandler, ScriptedToolCall } from "../src/host/scripted-model.ts";
import { startHostServer } from "../src/host/server.ts";
import {
  DEFAULT_CRITIC_THRESHOLDS,
  PluginManager,
  ROLE_ALLOWED_TOOLS,
  ROLE_CAPABILITY_CEILING,
  evaluateToolCall,
  type Capability,
  type JobRecord,
  type PrivacyTier,
  type WorkerRole,
} from "../src/kernel/index.ts";
import { AnomalyTracker } from "../src/host/critic.ts";
import { discoverSkills, loadSkillFile } from "../src/plugins/skills/loader.ts";

const repoRoles = path.resolve(import.meta.dirname, "../roles");
const repoSkills = path.resolve(import.meta.dirname, "../skills");
const scripted = { provider: "faux", modelId: "scripted" };
const scriptedBasic = { provider: "faux", modelId: "scripted-basic" };
const defaultThresholds = {
  consecutiveToolFailures: 3,
  repeatedFileEditsWithoutCheck: 4,
  maxTurnsPerAssignment: 12,
};
const readOnlyTools = ["read", "grep", "find", "resolve_ref", "load_skill"];
const taskTools = [...readOnlyTools, "write", "edit", "bash"];
const policies = {
  principal: {
    capabilities: ["fs.read", "fs.write", "process.spawn", "net.egress"],
    tools: [...taskTools, "create_task", "instruct_task", "delegate"],
  },
  lead: {
    capabilities: ["fs.read", "fs.write", "process.spawn"],
    tools: [...taskTools, "ask_owner", "delegate", "integrate_impl"],
  },
  planner: { capabilities: ["fs.read"], tools: readOnlyTools },
  impl: { capabilities: ["fs.read", "fs.write", "process.spawn"], tools: taskTools },
  reviewer: { capabilities: ["fs.read"], tools: readOnlyTools },
  researcher: { capabilities: ["fs.read", "net.egress"], tools: readOnlyTools },
  critic: { capabilities: ["fs.read"], tools: readOnlyTools },
} satisfies Record<WorkerRole, { capabilities: Capability[]; tools: string[] }>;
const roles = Object.keys(policies) as WorkerRole[];

function tool(name: string, args: Record<string, unknown>): ScriptedToolCall {
  return { name, arguments: args };
}

function delegate(role: string, instruction = `Report as ${role}`): ScriptedToolCall {
  return tool("delegate", { role, instruction });
}

function oneTool(call: ScriptedToolCall) {
  return { toolCalls: [call] };
}

function promptGrants(ctx: ScriptedModelCallContext) {
  const json = [...(ctx.systemPrompt ?? "").matchAll(/<effective_grants>\n([\s\S]*?)\n<\/effective_grants>/g)].at(-1)?.[1];
  assert.ok(json, "model request includes effective grants");
  return JSON.parse(json) as {
    role: WorkerRole;
    allowedTools: string[];
    capabilityCeiling: Capability[];
    privacyTier: PrivacyTier;
    tierFixed: boolean;
    scopedSecrets: { name: string; path: string; description: string }[];
  };
}

function assertTools(ctx: ScriptedModelCallContext, role: WorkerRole) {
  const grants = promptGrants(ctx);
  assert.equal(grants.role, role);
  assert.deepEqual(grants.capabilityCeiling, policies[role].capabilities);
  assert.deepEqual([...grants.allowedTools].sort(), [...policies[role].tools].sort());
  const tools = (ctx.tools ?? []) as { name: string }[];
  assert.deepEqual(tools.map(({ name }) => name).sort(), [...policies[role].tools].sort());
}

function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return (content as { type: string; text?: string }[])
    .filter(({ type }) => type === "text")
    .map(({ text }) => text)
    .join("\n");
}

function messages(ctx: ScriptedModelCallContext) {
  return ctx.messages as readonly { role: string; toolName?: string; isError?: boolean; content?: unknown }[];
}

function toolResults(ctx: ScriptedModelCallContext) {
  return messages(ctx).filter(({ role }) => role === "toolResult").map((msg) => ({
    name: msg.toolName,
    isError: msg.isError === true,
    text: messageText(msg.content),
  }));
}

function safeText(ctx: ScriptedModelCallContext) {
  return JSON.stringify([ctx.systemPrompt, ctx.messages]);
}

async function fixture(t: TestContext, handler: ScriptedModelHandler, options: {
  http?: boolean;
  copyRoles?: boolean;
} = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "neul-stage3a-")));
  const cwd = path.join(root, "home");
  const rolesDir = path.join(root, "roles");
  const skillsDir = path.join(root, "skills");
  let host: NeulHost | undefined;
  let server: Awaited<ReturnType<typeof startHostServer>> | undefined;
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

  fs.mkdirSync(cwd);
  if (options.copyRoles) fs.cpSync(repoRoles, rolesDir, { recursive: true });
  const hostOptions: NeulHostOptions = {
    cwd,
    stateDir: path.join(root, "state"),
    scriptedHandler: handler,
    skillsDir,
    shellAutoBackgroundMs: 10_000,
    shellCancelGraceMs: 100,
    ...(options.copyRoles ? { rolesDir } : {}),
  };
  host = await NeulHost.open(hostOptions);
  if (options.http) server = await startHostServer(host, { insecureNoAuth: true });

  async function request<T>(method: string, route: string, body?: unknown, expectedStatus = 200) {
    assert.ok(server, "fixture has an HTTP server");
    const response = await fetch(server.url + route, {
      method,
      headers: {
        origin: server.url,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(5_000),
    });
    const raw = await response.text();
    assert.equal(response.status, expectedStatus, `${method} ${route}: ${raw}`);
    return { body: JSON.parse(raw) as T, headers: response.headers };
  }

  return { host, root, cwd, rolesDir, skillsDir, request };
}

async function makeProject(fx: Awaited<ReturnType<typeof fixture>>, privacyTier: PrivacyTier = "public") {
  const source = path.join(fx.root, "project");
  fs.mkdirSync(source);
  fs.writeFileSync(path.join(source, "fixture.txt"), "initial content\n");
  const git = (...args: string[]) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd: source,
    stdio: "pipe",
    timeout: 5_000,
  });
  git("init", "--initial-branch=main");
  git("add", "fixture.txt");
  git("-c", "user.name=Stage 3A Test", "-c", "user.email=test@example.test", "commit", "-m", "Fixture");
  return fx.host.projects.registerProject({
    name: "Stage 3A project",
    sourceType: "server_path",
    sourceUri: source,
    deliveryMode: "pr",
    privacyTier,
  });
}

async function runTask(host: NeulHost, projectRef: string, prompt: string, status = "completed") {
  const result = await host.createTask({ projectRef, title: prompt, prompt, wait: true });
  assert.equal(result.kind, "created");
  await host.waitForTaskIdle(result.task.taskRef);
  assert.equal(result.task.status, status, JSON.stringify(result.task));
  return result.task;
}

async function chatTurn(host: NeulHost, content: string, chatRef = host.session.chatRef) {
  const result = await host.sendChatMessage(chatRef, { content, wait: true });
  await host.waitForChatIdle(chatRef);
  assert.equal(result.ok, true, JSON.stringify(result));
  return host.listChatEntries(chatRef);
}

async function inspectConversation(host: NeulHost, id: number | null) {
  assert.ok(id !== null);
  const storage = await openNodeSqliteStorage(host.statePaths.sessionsDbPath);
  try {
    const query = { conversationId: id as ConversationId };
    const entries = await storage.scanEntries(query, 100, undefined, BACKGROUND_CONTEXT);
    const submissions = await storage.scanSubmissions(query, 100, undefined, BACKGROUND_CONTEXT);
    assert.equal(entries.next, undefined);
    assert.equal(submissions.next, undefined);
    return { entries: entries.items, submissions: submissions.items };
  } finally {
    await storage.close(BACKGROUND_CONTEXT);
  }
}

test("all seven role policies and live delegation boundaries", { timeout: 20_000 }, async (t) => {
  const calls = new Map<WorkerRole, ScriptedModelCallContext[]>();
  const principalCalls = ["impl", "planner", "reviewer", "critic", "researcher"].map((role) => delegate(role));
  const leadCalls = [
    delegate("principal"),
    delegate("lead"),
    delegate("impl"),
    tool("delegate", { units: ["planner", "reviewer", "researcher"].map((role) => ({ role, instruction: `Check as ${role}` })) }),
  ];
  const arrivals = new Set<WorkerRole>();
  const joined = Promise.withResolvers<boolean>();
  const overlap: boolean[] = [];
  const fx = await fixture(t, async (ctx) => {
    const role = promptGrants(ctx).role;
    const seen = calls.get(role) ?? [];
    const round = seen.length;
    seen.push(ctx);
    calls.set(role, seen);
    if (role === "principal" || role === "lead") {
      const call = (role === "principal" ? principalCalls : leadCalls)[round];
      return call ? oneTool(call) : { text: `${role} finished` };
    }
    if (role === "planner" || role === "reviewer") {
      arrivals.add(role);
      if (arrivals.size === 2) joined.resolve(true);
      const timer = setTimeout(() => joined.resolve(false), 2_000);
      try {
        overlap.push(await joined.promise);
      } finally {
        clearTimeout(timer);
      }
    }
    return { text: `${role} answered` };
  });

  const pluginManager = new PluginManager();
  const registeredTools = [...new Set(Object.values(policies).flatMap(({ tools }) => tools))];
  const capabilities = policies.principal.capabilities;
  await pluginManager.activate([{
    manifest: { name: "gate-fixture", contractVersion: 1, privacyTier: "private", capabilities },
    register(ctx) {
      for (const name of registeredTools) {
        ctx.registerTool({ name, description: name, parameters: { type: "object" }, replay: "safe", execute: async () => ({}) });
      }
    },
  }], { grants: { "gate-fixture": capabilities } });

  const gateOptions = { statePaths: fx.host.statePaths, ledger: fx.host.ledger, pluginManager };
  for (const role of roles) {
    const { tools, capabilities: ceiling } = policies[role];
    assert.deepEqual(ROLE_CAPABILITY_CEILING[role], ceiling, role);
    assert.deepEqual([...ROLE_ALLOWED_TOOLS[role]].sort(), [...tools].sort(), role);
    const scope = { scope: fx.host.session.chatRef, privacyTier: "public", cwd: fx.cwd, role } as const;
    for (const name of [...registeredTools, "write_file", "edit_file"]) {
      assert.equal(evaluateToolCall(gateOptions, scope, name, { path: "fixture.txt" }).allowed, tools.includes(name),
        `${role}: ${name}`);
    }
    if (role === "principal" || role === "lead") {
      const allowedTargets = role === "principal" ? ["researcher"] : ["researcher", "planner", "reviewer", "impl", "critic"];
      for (const target of roles) {
        for (const args of [{ role: target }, { units: [{ role: "researcher" }, { role: target }] }]) {
          assert.equal(evaluateToolCall(gateOptions, scope, "delegate", args).allowed, allowedTargets.includes(target),
            `${role} delegate: ${JSON.stringify(args)}`);
        }
      }
    }
  }

  fx.host.models.updateDefaults({ criticThresholds: { ...defaultThresholds, consecutiveToolFailures: 8 } });
  const chat = await chatTurn(fx.host, "Check principal delegation");
  const principalResults = chat.messages.filter((msg) => msg.kind === "tool_result");
  assert.equal(principalResults.length, principalCalls.length);
  for (const result of principalResults.slice(0, 4)) {
    assert.equal(result.isError, true);
    assert.match(result.text, /principal may only delegate.*researcher/i);
  }
  assert.equal(principalResults.at(-1)?.isError, false);
  assert.match(principalResults.at(-1)!.text, /researcher answered/);
  assert.equal(fx.host.ledger.listEvents({ ref: chat.chat.chatRef }).filter((event) => event.type === "tool.denied").length, 4);

  const project = await makeProject(fx);
  const task = await runTask(fx.host, project.projectRef, "Check lead delegation");
  const leadResults = toolResults(calls.get("lead")!.at(-1)!);
  assert.deepEqual(leadResults.map(({ isError }) => isError), [true, true, false, false]);
  for (const [index, role] of ["principal", "lead"].entries()) {
    assert.match(leadResults[index].text, /validation failed for tool "delegate"/i);
    assert.ok(leadResults[index].text.includes(`"role": "${role}"`));
  }
  const impl = fx.host.listWorkersForTask(task.taskRef).find(({ role }) => role === "impl");
  assert.ok(impl);
  const implResult = JSON.parse(leadResults[2].text);
  assert.equal(implResult.kind, "completed");
  assert.equal(implResult.results.length, 1);
  assert.partialDeepStrictEqual(implResult.results[0], {
    workerRef: impl.workerRef, role: "impl", status: "answered", summary: "impl answered",
  });
  assert.deepEqual(overlap, [true, true], "planner and reviewer must both enter the model before either returns");
  assert.deepEqual(fx.host.listWorkersForTask(task.taskRef).map(({ role, status }) => [role, status]).sort(), [
    ["impl", "answered"], ["planner", "answered"], ["researcher", "answered"], ["reviewer", "answered"],
  ]);

  for (const role of ["principal", "lead", "impl", "planner", "reviewer", "researcher"] as const) {
    for (const ctx of calls.get(role) ?? []) assertTools(ctx, role);
    assert.ok(calls.get(role)?.length, `${role} reached the model`);
  }
});

test("project secret metadata and fresh role Markdown reach the next delegation", { timeout: 20_000 }, async (t) => {
  const requests: ScriptedModelCallContext[] = [];
  let secretPath: string;
  let probePath: string;
  const rawSecret = "super-secret-value-xyz";
  const fx = await fixture(t, (ctx) => {
    requests.push(ctx);
    const role = promptGrants(ctx).role;
    if (toolResults(ctx).length) return { text: `${role} finished` };
    if (role === "lead") return oneTool(delegate("researcher", "Check redaction"));
    return { toolCalls: [tool("read", { path: probePath }), tool("read", { path: secretPath })] };
  }, { copyRoles: true });

  const project = await makeProject(fx, "private");
  const secret = fx.host.secrets.setSecret("deploy_token", rawSecret, {
    scope: project.projectRef,
    description: "Project deployment token",
  });
  assert.equal(secret.scope, project.projectRef);
  fx.host.secrets.setSecret("other_project_token", "unrelated-secret-value", { scope: "project:unrelated" });
  secretPath = path.join(fx.host.statePaths.secretsDir, secret.name);
  assert.equal(fs.readFileSync(secretPath, "utf8"), rawSecret);
  probePath = path.join(fx.cwd, "probe.txt");
  fs.writeFileSync(probePath, `Public marker and ${rawSecret}\n`);

  const researcherFile = path.join(fx.rolesDir, "researcher.md");
  const original = fs.readFileSync(researcherFile, "utf8").trimEnd();
  const first = await runTask(fx.host, project.projectRef, "Inspect initial researcher Markdown");
  const revised = `${original}\n\nUse the revised evidence checklist.`;
  fs.writeFileSync(researcherFile, revised + "\n");
  const second = await runTask(fx.host, project.projectRef, "Inspect refreshed researcher Markdown");
  const transcript = await chatTurn(fx.host, "Check the redaction probe outside the project");

  const researcherRequests = requests.filter((ctx) => promptGrants(ctx).role === "researcher");
  assert.equal(researcherRequests.length, 4, "two requests per researcher assignment");
  assert.ok(researcherRequests[0].systemPrompt?.includes(original + "\n\n<effective_grants>"));
  assert.ok(researcherRequests[2].systemPrompt?.includes(revised + "\n\n<effective_grants>"));
  for (const ctx of requests) {
    const { role, scopedSecrets, privacyTier, tierFixed } = promptGrants(ctx);
    assert.ok(ctx.systemPrompt?.includes("<available_skills>"));
    assert.ok(ctx.systemPrompt?.includes('"name": "debugging"'));
    assert.equal(safeText(ctx).includes(rawSecret), false, `${role} model transcript leaks the secret value`);
    assert.equal(safeText(ctx).includes("other_project_token"), false);
    assert.deepEqual(scopedSecrets, role === "principal" ? [] : [
      { name: secret.name, path: secretPath, description: secret.description },
    ]);
    if (role === "researcher") {
      assert.equal(privacyTier, "private");
      assert.equal(tierFixed, true);
    }
  }

  for (const ctx of [...researcherRequests, ...requests.filter((ctx) => promptGrants(ctx).role === "principal")]) {
    const results = toolResults(ctx);
    if (results.length === 0) continue;
    assert.equal(results.length, 2);
    assert.equal(results[0].isError, false);
    assert.match(results[0].text, /Public marker and \[REDACTED_SECRET\]/);
    assert.equal(results[1].isError, true);
    assert.match(results[1].text, /protected Neul state \(secrets\/\)/i);
  }
  assert.equal(JSON.stringify(transcript).includes(rawSecret), false);
  assert.ok(transcript.messages.some((msg) => msg.kind === "tool_result" && msg.text.includes("[REDACTED_SECRET]")));
  for (const task of [first, second]) {
    const workers = fx.host.ledger.listWorkerSessions({ scope: task.taskRef });
    assert.deepEqual(workers.map(({ role }) => role).sort(), ["lead", "researcher"]);
    for (const worker of workers) {
      const { entries } = await inspectConversation(fx.host, worker.conversationId);
      assert.ok(entries.some(({ model }) => model?.some(({ role }) => role === "toolResult")));
      assert.equal(JSON.stringify(entries).includes(rawSecret), false, `${worker.role} durable transcript leaks the secret value`);
    }
  }
});

test("per-role HTTP settings reach the model and persist requested and effective effort", { timeout: 20_000 }, async (t) => {
  const workerCalls = new Map<WorkerRole, ScriptedModelCallContext[]>();
  const fx = await fixture(t, (ctx) => {
    const role = promptGrants(ctx).role;
    const seen = workerCalls.get(role) ?? [];
    seen.push(ctx);
    workerCalls.set(role, seen);
    if (role === "lead" && seen.length === 1) {
      return oneTool(tool("delegate", { units: [
        { role: "planner", instruction: "Plan the test" },
        { role: "reviewer", instruction: "Review the test" },
      ] }));
    }
    return { text: `${role} finished` };
  }, { http: true });

  const { request, host } = fx;
  const initial = (await request<RoleDefaultsView>("GET", "/api/settings/roles")).body;
  assert.deepEqual([...initial.workerRoles].sort(), [...roles].sort());
  assert.deepEqual(Object.keys(initial.roles).sort(), [...roles].sort());
  const faux = initial.catalog.find(({ id }) => id === "faux");
  assert.equal(faux?.models.find(({ id }) => id === "scripted")?.reasoning, true);
  assert.equal(faux?.models.find(({ id }) => id === "scripted-basic")?.reasoning, false);
  const planner = { model: scripted, reasoningEffort: "xhigh" } as const;
  const reviewer = { model: scriptedBasic, reasoningEffort: "high" } as const;
  const bulk = await request<{ ok: boolean; roles: RoleDefaultsView["roles"] }>(
    "PUT", "/api/settings/roles", { roles: { planner } },
  );
  assert.equal(bulk.body.ok, true);
  assert.deepEqual(bulk.body.roles.planner, planner);
  const single = await request<{ ok: boolean; role: string; settings: unknown }>(
    "PUT", "/api/settings/roles/reviewer", reviewer,
  );
  assert.deepEqual({ ok: single.body.ok, role: single.body.role, settings: single.body.settings },
    { ok: true, role: "reviewer", settings: reviewer });
  const defaults = (await request<SettingsView>("GET", "/api/settings")).body;
  assert.deepEqual(defaults.criticThresholds, defaultThresholds);
  const custom = { ...defaultThresholds, maxTurnsPerAssignment: 15 };
  await request("PUT", "/api/settings/defaults", {
    defaultModel: scripted,
    roles: { lead: { reasoningEffort: "low" } },
    criticThresholds: custom,
    maxConcurrentImplPerTask: 2,
  });
  const saved = (await request<SettingsView>("GET", "/api/settings")).body;
  assert.deepEqual(saved.criticThresholds, custom);
  assert.equal(saved.maxConcurrentImplPerTask, 2);
  assert.equal(saved.roles.lead.reasoningEffort, "low");
  assert.deepEqual(saved.defaultModel, scripted);
  const roleView = (await request<RoleDefaultsView>("GET", "/api/settings/roles")).body;
  assert.deepEqual(roleView.roles.planner, planner);
  assert.deepEqual(roleView.roles.reviewer, reviewer);

  const unknownRole = await request<{ error: string }>("PUT", "/api/settings/roles/unknown", planner, 400);
  assert.match(unknownRole.body.error, /unknown worker role/i);
  const invalidEffort = await request<{ error: string }>(
    "PUT", "/api/settings/roles/planner", { reasoningEffort: "extreme" }, 400,
  );
  assert.match(invalidEffort.body.error, /reasoning effort/i);
  assert.deepEqual((await host.getRoleDefaults()).roles.planner, planner);

  const project = await makeProject(fx);
  const task = await runTask(host, project.projectRef, "Check model and reasoning selection");
  const planCall = workerCalls.get("planner")?.[0];
  const reviewCall = workerCalls.get("reviewer")?.[0];
  assert.equal(planCall?.modelId, "scripted");
  assert.equal(planCall?.reasoning, "xhigh");
  assert.equal(reviewCall?.modelId, "scripted-basic");
  assert.equal(reviewCall.reasoning, undefined);
  const workers = host.ledger.listWorkerSessions({ scope: task.taskRef });
  const efforts = workers.filter(({ role }) => role === "planner" || role === "reviewer")
    .map(({ role, modelProvider, modelId, requestedEffort, effectiveEffort, status }) =>
      ({ role, modelProvider, modelId, requestedEffort, effectiveEffort, status }))
    .sort((a, b) => a.role.localeCompare(b.role));
  assert.deepEqual(efforts, [
    { role: "planner", modelProvider: "faux", modelId: "scripted", requestedEffort: "xhigh", effectiveEffort: "xhigh", status: "answered" },
    { role: "reviewer", modelProvider: "faux", modelId: "scripted-basic", requestedEffort: "high", effectiveEffort: "off", status: "answered" },
  ]);
});

test("a private researcher delegation never dispatches its public cloud model", { timeout: 20_000 }, async (t) => {
  let leadCalls = 0;
  let calls = 0;
  let delegateResult: ReturnType<typeof toolResults>[number] | undefined;
  const fx = await fixture(t, async (ctx) => {
    assert.equal(promptGrants(ctx).role, "lead");
    if (++leadCalls === 1) {
      // The private lead is already running. Remove its provider from the private catalog before delegation.
      await fx.host.models.configureProvider("faux", { privacyTier: "public" });
      return oneTool(delegate("researcher", "Handle private task context"));
    }
    delegateResult = toolResults(ctx).at(-1);
    return { text: "Lead handled the denied delegation" };
  }, { http: true });

  const openai = fx.host.models.models.getProvider("openai");
  assert.ok(openai);
  const cloudModel = { provider: "openai", modelId: "public-cloud-fixture" };
  const cloud = fauxProvider({ provider: cloudModel.provider, models: [{ id: cloudModel.modelId, name: "Public Cloud Fixture" }] });
  cloud.setResponses([() => {
    calls++;
    return fauxAssistantMessage("Cloud model was called");
  }]);
  const provider: Provider = { ...cloud.provider, auth: openai.auth };
  fx.host.models.models.setProvider(provider);
  await fx.request("PUT", "/api/settings/providers/openai", { apiKey: "fixture-key", privacyTier: "public" });
  await fx.request("PUT", "/api/settings/roles/researcher", { model: cloudModel });
  const publicResolution = await fx.host.models.resolveModelForRole("researcher", "public");
  assert.ok(publicResolution.ok);
  assert.deepEqual(publicResolution.modelRef, cloudModel);

  const project = await makeProject(fx, "private");
  const task = await runTask(fx.host, project.projectRef, "Delegate private research");
  assert.equal(leadCalls, 2);
  assert.equal(calls, 0);
  assert.deepEqual((await fx.host.models.getSettingsView()).eligibleModels.private, []);
  assert.equal(delegateResult?.isError, true);
  assert.match(delegateResult.text, /under_tier_model.*classified as public and cannot handle private/i);
  const [worker, ...others] = fx.host.ledger.listWorkerSessions({ scope: task.taskRef, role: "researcher" });
  assert.deepEqual(others, []);
  assert.equal(worker.status, "failed");
  assert.equal(worker.privacyTier, "private");
  assert.equal(worker.conversationId, null);
  const [event, ...extraEvents] = fx.host.ledger.listEvents({ ref: worker.workerRef, type: "model.denied" });
  assert.deepEqual(extraEvents, []);
  assert.partialDeepStrictEqual(event.data, { code: "under_tier_model", requiredTier: "private", role: "researcher" });
});

test("skills load on demand, refresh from XDG, and guard names and symlinks", { timeout: 20_000 }, async (t) => {
  const requests: ScriptedModelCallContext[] = [];
  const fx = await fixture(t, (ctx) => {
    requests.push(ctx);
    const last = messages(ctx).findLast(({ role }) => role === "user" || role === "toolResult");
    if (last?.role === "toolResult") return { text: "Skill request finished" };
    const name = messageText(last?.content).replace(/^Load skill: /, "");
    return oneTool(tool("load_skill", { name: name === "<empty>" ? "" : name }));
  }, { http: true });

  const repoContent = fs.readFileSync(path.join(repoSkills, "debugging", "SKILL.md"), "utf8");
  const dirs = { repoSkillsDir: repoSkills, xdgSkillsDir: fx.skillsDir, secretsDir: fx.host.statePaths.secretsDir };
  type SkillSummary = ReturnType<typeof discoverSkills>[number];
  type Skill = NonNullable<ReturnType<typeof loadSkillFile>>;
  const discover = () => fx.request<{ skills: SkillSummary[] }>("GET", "/api/skills");
  const get = (name: string, status = 200) =>
    fx.request<{ skill: Skill; error?: string }>("GET", `/api/skills/${encodeURIComponent(name)}`, undefined, status);
  async function load(name: string) {
    const transcript = await chatTurn(fx.host, `Load skill: ${name || "<empty>"}`);
    const result = transcript.messages.findLast((msg) => msg.kind === "tool_result");
    assert.ok(result);
    assert.equal(result.toolName, "load_skill");
    return result;
  }

  const listed = (await discover()).body.skills;
  assert.deepEqual(listed, discoverSkills(dirs));
  assert.deepEqual(listed.map(({ name }) => name).sort(), ["code-review", "debugging"]);
  for (const entry of listed) {
    assert.deepEqual(Object.keys(entry).sort(), ["description", "name", "path", "source"]);
    assert.equal(entry.source, "repo");
    assert.ok(entry.description);
    assert.equal(entry.path, path.join(repoSkills, entry.name, "SKILL.md"));
  }
  const repoResult = await load("debugging");
  assert.equal(repoResult.isError, false);
  assert.equal(repoResult.text, `Skill: debugging (repo)\n\n${repoContent}`);
  assert.deepEqual((await get("debugging")).body.skill, { ...listed.find(({ name }) => name === "debugging"), content: repoContent });
  const overridePath = path.join(fx.skillsDir, "debugging", "SKILL.md");
  const override = "---\nname: debugging\ndescription: Local debugging steps\n---\n\nUse the XDG evidence log.\n";
  fs.mkdirSync(path.dirname(overridePath), { recursive: true });
  fs.writeFileSync(overridePath, override);
  const xdgResult = await load("debugging");
  assert.equal(xdgResult.isError, false);
  assert.equal(xdgResult.text, `Skill: debugging (xdg)\n\n${override}`);
  const summary = { name: "debugging", description: "Local debugging steps", path: overridePath, source: "xdg" };
  assert.deepEqual((await get("debugging")).body.skill, { ...summary, content: override });
  assert.deepEqual((await discover()).body.skills.find(({ name }) => name === "debugging"), summary);

  for (const ctx of requests) {
    assert.ok(ctx.systemPrompt?.includes("<available_skills>"));
    assert.ok(ctx.systemPrompt?.includes('"name": "code-review"'));
    assert.ok(ctx.systemPrompt?.includes('"name": "debugging"'));
    assert.equal(ctx.systemPrompt?.includes("Reproduce the failure with the exact command"), false);
    assert.equal(ctx.systemPrompt?.includes("Use the XDG evidence log."), false);
  }

  for (const unsafe of ["../secrets", "foo/bar"]) {
    assert.throws(() => loadSkillFile(unsafe, dirs), /invalid skill name/i);
    const result = await load(unsafe);
    assert.equal(result.isError, true);
    assert.match(result.text, /invalid skill name/i);
    assert.match((await get(unsafe, 400)).body.error ?? "", /invalid skill name/i);
  }
  assert.throws(() => loadSkillFile("", dirs), /invalid skill name/i);
  assert.match((await get("", 400)).body.error ?? "", /invalid skill name/i);
  await t.test("load_skill rejects an explicit empty name", async () => {
    const result = await load("");
    assert.equal(result.isError, true);
    assert.match(result.text, /invalid skill name/i);
  });

  const escapeValue = "symlink-target-private-content";
  const secret = fx.host.secrets.setSecret("escape_target", escapeValue);
  const escapedSkillDir = path.join(fx.skillsDir, "secret-link");
  fs.mkdirSync(escapedSkillDir);
  fs.symlinkSync(path.join(fx.host.statePaths.secretsDir, secret.name), path.join(escapedSkillDir, "SKILL.md"));
  const outside = path.join(fx.root, "outside-skill");
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "SKILL.md"), "Outside the skills root");
  fs.symlinkSync(outside, path.join(fx.skillsDir, "outside-link"), "dir");
  for (const name of ["secret-link", "outside-link", "missing-skill"]) {
    assert.equal(loadSkillFile(name, dirs), null);
    const result = await load(name);
    assert.equal(result.isError, true);
    assert.match(result.text, /skill not found/i);
    const response = await get(name, 404);
    assert.match(response.body.error ?? "", /skill not found/i);
    assert.equal(JSON.stringify([result, response.body]).includes(escapeValue), false);
    assert.equal(JSON.stringify([result, response.body]).includes("Outside the skills root"), false);
  }
  assert.deepEqual((await discover()).body.skills.map(({ name }) => name).sort(), ["code-review", "debugging"]);
});

const check = tool("bash", { command: "test -s fixture.txt", timeout: 2 });
const read = tool("read", { path: "fixture.txt" });
const failCheck = tool("bash", { command: "printf 'same failed check\\n'; exit 7", timeout: 2 });

function editFixture(from: string, to: string) {
  return tool("edit", { path: "fixture.txt", edits: [{ oldText: from, newText: to }] });
}

function writeFixture(value: number) {
  return tool("write", { path: "./fixture.txt", content: `iteration ${value}\n` });
}

const watchdogCases = [
  {
    title: "spends zero model calls on ordinary progress",
    steps: [read, check, editFixture("initial content", "first edit"), check,
      editFixture("first edit", "second edit"), check, editFixture("second edit", "third edit"), check],
    verdict: null,
    signal: null,
  },
  {
    title: "steers after three identical failures",
    steps: [failCheck, failCheck, failCheck],
    verdict: { action: "steer", message: "Inspect the check input before retrying", rationale: "Same exit code three times" },
    signal: { kind: "consecutive_tool_failures", key: `bash:${failCheck.arguments.command}`, count: 3, threshold: 3 },
  },
  {
    title: "reports four edits to the same file without a check",
    steps: [1, 2, 3, 4].map(writeFixture),
    verdict: { action: "advise_lead", message: "Run the check against fixture.txt", rationale: "Four unchecked changes" },
    signal: { kind: "repeated_file_edits_without_check", key: "fixture.txt", count: 4, threshold: 4 },
  },
  {
    title: "clears the same-file edit counter after a passing check",
    steps: [...[1, 2, 3].map(writeFixture), check, ...[4, 5, 6].map(writeFixture)],
    verdict: null,
    signal: null,
  },
  {
    title: "pauses at round thirteen without another critic or a queued steer",
    steps: Array.from({ length: 13 }, () => read),
    verdict: { action: "pause", message: "Loop exceeded 12 rounds", rationale: "No convergence" },
    signal: { kind: "assignment_turn_limit", key: "turns", count: 13, threshold: 12 },
  },
] as const;

test("mechanical anomaly detection and the read-only critic watchdog", async (t) => {
  for (const scenario of watchdogCases) {
    await t.test(scenario.title, { timeout: 20_000 }, async (t) => {
      const lead: ScriptedModelCallContext[] = [];
      const critic: ScriptedModelCallContext[] = [];
      const { verdict, signal, steps } = scenario;
      const paused = verdict?.action === "pause";
      const criticReadRounds = paused ? 13 : 1;
      const fx = await fixture(t, (ctx) => {
        const role = promptGrants(ctx).role;
        if (role === "critic") {
          critic.push(ctx);
          assert.ok(verdict);
          // Give the critic its own 13 tool rounds in the pause case to exercise the recursion guard.
          const recursive = ctx.systemPrompt?.includes("(critic)\nScope:");
          if (!recursive && toolResults(ctx).length < criticReadRounds) return oneTool(read);
          return { text: JSON.stringify(verdict) };
        }
        assert.equal(role, "lead");
        const next = steps[lead.length];
        lead.push(ctx);
        return next ? oneTool(next) : { text: "Lead finished" };
      });

      assert.deepEqual(fx.host.models.getSettings().criticThresholds, defaultThresholds);
      await fx.host.updateRoleDefaults({ critic: { model: scripted, reasoningEffort: "low" } });
      const project = await makeProject(fx);
      const writesFiles = steps.some(({ name }) => name === "write" || name === "edit");
      const status = paused ? "paused" : writesFiles ? "waiting_owner" : "completed";
      const task = await runTask(fx.host, project.projectRef, scenario.title, status);
      if (writesFiles) {
        const decision = fx.host.ledger.listDecisions({ commandScope: task.taskRef, status: "open" })
          .find(({ kind, subjectRef }) => kind === "unchecked_merge" && subjectRef === task.taskRef);
        assert.ok(decision);
      }
      const triggered = fx.host.ledger.listEvents({ ref: task.taskRef, type: "critic.triggered" });
      const completed = fx.host.ledger.listEvents({ ref: task.taskRef, type: "critic.completed" });
      const critics = fx.host.ledger.listWorkerSessions({ scope: task.taskRef, role: "critic" });
      const leadResults = toolResults(lead.at(-1)!);

      assert.equal(lead.length, steps.length + (paused ? 0 : 1));
      assert.deepEqual(leadResults.map(({ name }) => name), steps.slice(0, lead.length - 1).map(({ name }) => name));
      const failures = leadResults.filter(({ isError }) => isError);
      if (signal?.kind === "consecutive_tool_failures") {
        assert.equal(failures.length, 3);
        assert.match(failures[0].text, /same failed check[\s\S]*exited with code 7/i);
        assert.ok(failures.every(({ text }) => text === failures[0].text));
      } else {
        assert.deepEqual(failures, []);
      }
      if (!verdict || !signal) {
        assert.equal(critic.length, 0);
        assert.deepEqual(triggered, []);
        assert.deepEqual(completed, []);
        assert.deepEqual(critics, []);
        return;
      }

      assert.equal(triggered.length, 1);
      assert.equal(completed.length, 1);
      assert.equal(critics.length, 1);
      assert.equal(critic.length, criticReadRounds + 1);
      const [row] = critics;
      assert.partialDeepStrictEqual(row, {
        parentWorkerRef: task.workerSessionRef,
        role: "critic",
        status: "answered",
        tierFixed: true,
        modelProvider: "faux",
        modelId: "scripted",
        worktreePath: null,
      });
      assert.partialDeepStrictEqual(triggered[0].data, { targetWorkerRef: task.workerSessionRef, role: "lead", signal });
      assert.partialDeepStrictEqual(completed[0].data, { criticWorkerRef: row.workerRef, verdict });
      assert.match(safeText(critic[0]), new RegExp(signal.kind));
      for (const ctx of critic) assertTools(ctx, "critic");
      assert.deepEqual(toolResults(critic.at(-1)!).map(({ name, isError }) => [name, isError]),
        Array.from({ length: criticReadRounds }, () => ["read", false]));
      assert.ok(row.summary?.includes(verdict.message));

      const detail = fx.host.getTaskDetail(task.taskRef);
      assert.ok(detail);
      if (paused) {
        assert.ok(detail.activity.some(({ kind, data, message }) =>
          kind === "paused" && data?.by === "critic" && message.includes(verdict.message)));
        const notifications = fx.host.listNotifications({ scopeRef: task.taskRef, kind: "critic_pause" });
        assert.equal(notifications.length, 1);
        assert.match(notifications[0].body, /Loop exceeded 12 rounds\n\nNo convergence/);
        assert.deepEqual(detail.instructions, []);
        assert.ok(lead.every((ctx) => !safeText(ctx).includes("[Critic Watchdog")));
        const { submissions } = await inspectConversation(fx.host, task.conversationId);
        const inputs = submissions.filter(({ type }) => type === "input");
        assert.equal(inputs.length, 1, "the lead's only input is the original assignment");
        assert.ok(inputs[0].status === "done" || inputs[0].status === "unanswered");
      } else {
        const next = lead[steps.length];
        const steering = messages(next)
          .filter(({ role }) => role === "user")
          .map(({ content }) => messageText(content))
          .filter((text) => text.includes("[Critic Watchdog"));
        assert.equal(steering.length, 1);
        assert.ok(steering[0].includes(verdict.message));
      }
    });
  }
});

test("job lifecycle, task detail, and Stage 3A method guards over HTTP", { timeout: 20_000 }, async (t) => {
  const fx = await fixture(t, (ctx) => {
    const role = promptGrants(ctx).role;
    if (role === "planner") return { text: "Planner job fixture answered" };
    const results = toolResults(ctx);
    if (results.length === 0) return oneTool(delegate("planner"));
    if (results.length === 1) return oneTool(tool("bash", { command: "exec sleep 20", background: true, timeout: 20 }));
    return { text: "Started a background job" };
  }, { http: true });

  const project = await makeProject(fx);
  const task = await runTask(fx.host, project.projectRef, "Start a cancellable job");
  const taskRoute = `/api/tasks/${encodeURIComponent(task.taskRef)}`;
  const detail = (await fx.request<TaskDetail>("GET", taskRoute)).body;
  assert.equal(detail.task.taskRef, task.taskRef);
  assert.deepEqual(detail.workers.map(({ role, status }) => [role, status]), [["planner", "answered"]]);
  assert.equal(detail.jobs.length, 1);
  const [background] = detail.jobs;
  const listRoute = `/api/jobs?scopeRef=${encodeURIComponent(task.taskRef)}&kind=shell`;
  assert.deepEqual((await fx.request<{ jobs: JobRecord[] }>("GET", listRoute + "&status=running")).body.jobs, [background]);
  assert.equal(background.scopeRef, task.taskRef);
  assert.equal(background.status, "running");
  assert.equal(background.kind, "shell");
  assert.ok(background.pid);
  const jobRoute = `/api/jobs/${encodeURIComponent(background.jobRef)}`;
  assert.deepEqual((await fx.request<{ job: JobRecord }>("GET", jobRoute)).body.job, background);
  const cancelRoute = jobRoute + "/cancel";
  const { job: cancelled } = (await fx.request<{ job: JobRecord }>(
    "POST", cancelRoute, { reason: "Stage 3A cancellation test" },
  )).body;
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.metadata?.reason, "Stage 3A cancellation test");
  assert.ok(cancelled.completedAt);
  assert.deepEqual((await fx.request<{ job: JobRecord }>("GET", jobRoute)).body.job, cancelled);
  assert.deepEqual((await fx.request<{ jobs: JobRecord[] }>("GET", listRoute + "&status=running")).body.jobs, []);
  assert.deepEqual((await fx.request<{ jobs: JobRecord[] }>("GET", listRoute + "&status=cancelled")).body.jobs, [cancelled]);
  assert.deepEqual((await fx.request<TaskDetail>("GET", taskRoute)).body.jobs, [cancelled]);

  const unsupported = [
    ["DELETE", "/api/settings/roles", "GET, PUT"],
    ["GET", "/api/settings/roles/planner", "PUT"],
    ["GET", "/api/settings/defaults", "PUT"],
    ["POST", "/api/skills", "GET"],
    ["PUT", "/api/skills/debugging", "GET"],
    ["POST", "/api/jobs", "GET"],
    ["PUT", jobRoute, "GET"],
    ["GET", cancelRoute, "POST"],
    ["PUT", taskRoute, "GET"],
  ];
  for (const [method, route, allow] of unsupported) {
    const response = await fx.request(method, route, undefined, 405);
    assert.equal(response.headers.get("allow"), allow);
  }
});

// ---------------------------------------------------------------------------------------------------------------
// Review regressions: critic streaks, background bash, and skill description redaction
// ---------------------------------------------------------------------------------------------------------------

function anomalyHarness() {
  const tracker = new AnomalyTracker();
  let round = 0;
  /** Observe one tool round with a single call/result; returns the signal it raised (if any). */
  function step(name: string, args: Record<string, unknown>, result: { isError?: boolean; text?: string; details?: unknown; backgrounded?: boolean } = {}) {
    round += 1;
    const id = `call-${round}`;
    return tracker.observeRound({
      conversationId: 1,
      runKey: "run-1",
      roundKey: `round-${round}`,
      turnCount: round,
      calls: [{ id, name, arguments: args }],
      results: [{
        toolCallId: id,
        toolName: name,
        isError: result.isError ?? false,
        text: result.text ?? "ok",
        ...(result.details !== undefined ? { details: result.details } : {}),
        ...(result.backgrounded !== undefined ? { backgrounded: result.backgrounded } : {}),
      }],
      thresholds: { ...DEFAULT_CRITIC_THRESHOLDS, maxTurnsPerAssignment: 0 },
    });
  }
  return { tracker, step };
}

test("critic review regression: a failure streak survives intervening successful reads and edits", () => {
  const { step } = anomalyHarness();
  const failing = { command: "npm test" };
  const fail = () => step("bash", failing, { isError: true, text: "exit 1" });
  assert.equal(fail(), null);
  assert.equal(step("read", { path: "src/a.ts" }), null, "a successful read does not break the streak");
  assert.equal(fail(), null);
  assert.equal(step("edit", { path: "src/a.ts", edits: [] }), null, "a successful edit does not break the streak");
  assert.equal(step("bash", { command: "ls" }), null, "an unrelated passing command does not break the streak");
  const signal = fail();
  assert.ok(signal, "the third failure of the same command triggers");
  assert.equal(signal.kind, "consecutive_tool_failures");
  assert.equal(signal.key, "bash:npm test");
  assert.equal(signal.count, 3);

  // A backgrounded start of the very same command validates nothing and does not break the streak either.
  const again = anomalyHarness();
  const failAgain = () => again.step("bash", failing, { isError: true, text: "exit 1" });
  assert.equal(failAgain(), null);
  assert.equal(again.step("bash", { ...failing, background: true }, { text: "Command moved to background job job:00000000-0000-0000-0000-000000000000." }), null);
  assert.equal(failAgain(), null);
  assert.equal(failAgain()?.kind, "consecutive_tool_failures");

  // Only a foreground success of the failing signature resets it.
  const reset = anomalyHarness();
  const failReset = () => reset.step("bash", failing, { isError: true, text: "exit 1" });
  failReset();
  failReset();
  assert.equal(reset.step("bash", failing), null, "a passing run of the same command clears the streak");
  assert.equal(failReset(), null);
  assert.equal(failReset(), null);
  assert.equal(failReset()?.kind, "consecutive_tool_failures");
});

test("critic review regression: starting a background bash job does not clear per-file edit counts", () => {
  const backgroundShapes: { args: Record<string, unknown>; result: { text?: string; details?: unknown; backgrounded?: boolean } }[] = [
    { args: { command: "npm test", background: true }, result: { text: "Command moved to background job job:11111111-1111-1111-1111-111111111111." } },
    { args: { command: "npm test" }, result: { backgrounded: true, text: "started" } },
    { args: { command: "npm test" }, result: { details: { backgrounded: true, jobRef: "job:x" }, text: "started" } },
    { args: { command: "npm test" }, result: { text: "Command moved to background job job:22222222-2222-2222-2222-222222222222 after 10s.\nOutput so far: …" } },
    { args: { command: "npm test" }, result: { text: "Command already recorded as background job job:33333333-3333-3333-3333-333333333333." } },
  ];
  for (const shape of backgroundShapes) {
    const { step } = anomalyHarness();
    const write = (n: number) => step("write", { path: "./src/a.ts", content: `v${n}` });
    assert.equal(write(1), null);
    assert.equal(write(2), null);
    assert.equal(write(3), null);
    assert.equal(step("bash", shape.args, shape.result), null);
    const signal = write(4);
    assert.ok(signal, `a background start must not count as a check: ${JSON.stringify(shape)}`);
    assert.equal(signal.kind, "repeated_file_edits_without_check");
    assert.equal(signal.key, "src/a.ts");
    assert.equal(signal.count, 4);
  }

  // Control: a passing foreground bash run is the check that clears the counts.
  const { step } = anomalyHarness();
  const write = (n: number) => step("write", { path: "src/a.ts", content: `v${n}` });
  write(1);
  write(2);
  write(3);
  assert.equal(step("bash", { command: "npm test" }, { text: "all passed" }), null);
  assert.equal(write(4), null, "the foreground check cleared the counter");
  // A failing foreground check does not clear it.
  const failing = anomalyHarness();
  const fwrite = (_n: number) => failing.step("edit", { path: "src/b.ts", edits: [] });
  fwrite(1);
  fwrite(2);
  fwrite(3);
  failing.step("bash", { command: "npm test" }, { isError: true, text: "exit 1" });
  assert.equal(fwrite(4)?.kind, "repeated_file_edits_without_check");
});

test("critic review regression: a live lead's failure streak with interleaved reads and edits reaches the critic", { timeout: 20_000 }, async (t) => {
  const steps = [failCheck, read, failCheck, editFixture("initial content", "edited content"), failCheck];
  const verdict = { action: "steer", message: "Stop retrying the failing check", rationale: "Three identical failures" };
  const lead: ScriptedModelCallContext[] = [];
  const critic: ScriptedModelCallContext[] = [];
  const fx = await fixture(t, (ctx) => {
    const role = promptGrants(ctx).role;
    if (role === "critic") {
      critic.push(ctx);
      return { text: JSON.stringify(verdict) };
    }
    const next = steps[lead.length];
    lead.push(ctx);
    return next ? oneTool(next) : { text: "Lead finished" };
  });
  await fx.host.updateRoleDefaults({ critic: { model: scripted, reasoningEffort: "low" } });
  const project = await makeProject(fx);
  const created = await fx.host.createTask({ projectRef: project.projectRef, title: "interleaved", prompt: "interleaved", wait: true });
  assert.equal(created.kind, "created");
  await fx.host.waitForTaskIdle(created.task.taskRef);
  const taskRef = created.task.taskRef;

  const leadResults = toolResults(lead.at(-1)!);
  assert.deepEqual(leadResults.map(({ name, isError }) => [name, isError]), [
    ["bash", true], ["read", false], ["bash", true], ["edit", false], ["bash", true],
  ]);
  const triggered = fx.host.ledger.listEvents({ ref: taskRef, type: "critic.triggered" });
  assert.equal(triggered.length, 1, "the interleaved successes do not reset the failure streak");
  assert.partialDeepStrictEqual(triggered[0]!.data, {
    signal: { kind: "consecutive_tool_failures", key: `bash:${failCheck.arguments.command}`, count: 3, threshold: 3 },
  });
  assert.equal(critic.length, 1);
  const steering = messages(lead.at(-1)!)
    .filter(({ role }) => role === "user")
    .map(({ content }) => messageText(content))
    .filter((text) => text.includes("[Critic Watchdog"));
  assert.equal(steering.length, 1);
  assert.ok(steering[0]!.includes(verdict.message));
});

test("skills review regression: secret values in discovered skill descriptions are redacted before prompt injection", { timeout: 20_000 }, async (t) => {
  const prompts: string[] = [];
  const fx = await fixture(t, (ctx) => {
    prompts.push(ctx.systemPrompt ?? "");
    return { text: "ok" };
  }, { http: true });
  const secretValue = "skill-desc-secret-9f3e2a71";
  fx.host.secrets.setSecret("skill_desc_token", secretValue);
  const skillPath = path.join(fx.skillsDir, "leaky-skill", "SKILL.md");
  fs.mkdirSync(path.dirname(skillPath), { recursive: true });
  fs.writeFileSync(skillPath, `---\nname: leaky-skill\ndescription: Deploy with token ${secretValue} to staging\n---\n\nBody.\n`);

  // The raw loader sees the secret; everything the host hands out does not.
  const rawDirs = { repoSkillsDir: repoSkills, xdgSkillsDir: fx.skillsDir, secretsDir: fx.host.statePaths.secretsDir };
  assert.ok(discoverSkills(rawDirs).find(({ name }) => name === "leaky-skill")?.description.includes(secretValue),
    "fixture sanity: the skill file itself contains the secret");

  await chatTurn(fx.host, "hello");
  assert.ok(prompts.length >= 1);
  for (const prompt of prompts) {
    assert.ok(prompt.includes("<available_skills>"));
    assert.ok(prompt.includes('"name": "leaky-skill"'), "the skill is still advertised");
    assert.equal(prompt.includes(secretValue), false, "the system prompt never carries the secret");
    assert.ok(prompt.includes("Deploy with token [REDACTED_SECRET] to staging"));
  }

  const listed = await fx.request<{ skills: { name: string; description: string }[] }>("GET", "/api/skills");
  const leaky = listed.body.skills.find(({ name }) => name === "leaky-skill");
  assert.equal(leaky?.description, "Deploy with token [REDACTED_SECRET] to staging");
  const single = await fx.request<{ skill: { description: string } }>("GET", "/api/skills/leaky-skill");
  assert.equal(single.body.skill.description, "Deploy with token [REDACTED_SECRET] to staging");
  assert.equal(JSON.stringify(listed.body).includes(secretValue), false);
});
