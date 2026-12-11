import { readFileSync } from "node:fs";
import {
  type FauxModelDefinition,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
  getSystemMessageText,
  type SystemMessage,
  type ThinkingLevel,
} from "@earendil-works/pi-ai";
import { createModels, type MutableModels } from "@earendil-works/pi-ai/models";
import type { PrivacyTier } from "../kernel/index.ts";
import type { ExternalCounter } from "./counter.ts";

export type ScriptedToolCall = { id?: string; name: string; arguments: Record<string, unknown> };
export type ScriptedStep = {
  text?: string;
  toolCalls?: ScriptedToolCall[];
  delayMs?: number;
  /** Replies with a provider error (e.g. a 429) instead of a message. */
  error?: string;
};
export type ScriptedModelSpec = { steps: ScriptedStep[] };

export type ScriptedModelCallContext = {
  readonly messages: readonly unknown[];
  readonly systemPrompt?: string;
  readonly tools?: readonly unknown[];
  readonly callIndex: number;
  readonly reasoning?: ThinkingLevel;
  readonly modelId?: string;
  readonly provider?: string;
};

export type ScriptedModelHandler = (
  context: ScriptedModelCallContext,
) => ScriptedStep | Promise<ScriptedStep>;

export interface ScriptedModelDefinition {
  readonly id: string;
  readonly name?: string;
  readonly reasoning?: boolean;
  /** USD per million tokens; omitted or all-zero means the price is unknown. */
  readonly cost?: { readonly input: number; readonly output: number; readonly cacheRead?: number; readonly cacheWrite?: number };
  readonly contextWindow?: number;
  readonly maxTokens?: number;
}

/** An additional scripted provider for multi-provider fixtures (tiers, prices, reasoning and fallback chains). */
export interface ScriptedProviderSpec {
  readonly providerId: string;
  readonly name?: string;
  readonly models: readonly ScriptedModelDefinition[];
  /** Its own script; defaults to the main scripted handler or spec. */
  readonly handler?: ScriptedModelHandler;
  readonly spec?: ScriptedModelSpec;
  /** Classification applied until the owner configures the provider; default unclassified (`null`). */
  readonly privacyTier?: PrivacyTier | null;
  /** When true the provider needs an API key in the secret store like a real provider; default false. */
  readonly requiresApiKey?: boolean;
}

export const SCRIPTED_PROVIDER_ID = "faux";

const DEFAULT_SCRIPTED_MODELS: readonly ScriptedModelDefinition[] = [
  { id: "scripted", name: "Scripted Model", reasoning: true, contextWindow: 128000, maxTokens: 8192 },
  { id: "scripted-basic", name: "Scripted Basic Model", reasoning: false, contextWindow: 128000, maxTokens: 8192 },
];

export function loadScriptedModelSpec(filePath: string): ScriptedModelSpec {
  const spec = JSON.parse(readFileSync(filePath, "utf8"));
  if (!Array.isArray(spec?.steps)) throw new Error(`Expected a steps array in ${filePath}`);
  return spec;
}

function extractSystemAndTools(messages: readonly unknown[]): { systemPrompt?: string; tools?: readonly unknown[] } {
  const systemParts: string[] = [];
  const tools = new Map<string, unknown>();

  for (const msg of messages) {
    if (!msg || typeof msg !== "object") continue;
    const sys = msg as Partial<SystemMessage>;
    if (sys.role !== "system") continue;
    const text = getSystemMessageText(sys as SystemMessage);
    if (text) systemParts.push(text);
    if (Array.isArray(sys.toolsAdded)) {
      for (const t of sys.toolsAdded) {
        if (t && typeof t === "object" && "name" in t && typeof t.name === "string") {
          tools.set(t.name, t);
        }
      }
    }
    if (Array.isArray(sys.toolsRemoved)) {
      for (const r of sys.toolsRemoved) {
        if (r && typeof r === "object" && "name" in r && typeof r.name === "string") {
          tools.delete(r.name);
        }
      }
    }
  }

  return {
    ...(systemParts.length > 0 ? { systemPrompt: systemParts.join("\n\n") } : {}),
    ...(tools.size > 0 ? { tools: [...tools.values()] } : {}),
  };
}

function toFauxModel(model: ScriptedModelDefinition): FauxModelDefinition {
  return {
    id: model.id,
    name: model.name ?? model.id,
    reasoning: model.reasoning ?? false,
    contextWindow: model.contextWindow ?? 128000,
    maxTokens: model.maxTokens ?? 8192,
    ...(model.cost
      ? { cost: { input: model.cost.input, output: model.cost.output, cacheRead: model.cost.cacheRead ?? 0, cacheWrite: model.cost.cacheWrite ?? 0 } }
      : {}),
  };
}

export function createScriptedModels(
  specOrHandler: ScriptedModelSpec | ScriptedModelHandler,
  options: {
    counter?: ExternalCounter;
    onModelCall?: () => void;
    extraProviders?: readonly ScriptedProviderSpec[];
  } = {},
): { models: MutableModels; modelRef: { provider: "faux"; modelId: "scripted" }; getInProcessCallCount(): number } {
  let inProcessCallCount = 0;
  const models = createModels();

  /** Registers one scripted provider; providers sharing a spec share its step cursor. */
  const cursors = new Map<ScriptedModelSpec | ScriptedModelHandler, { next: number }>();
  const addProvider = (
    providerId: string,
    name: string | undefined,
    definitions: readonly ScriptedModelDefinition[],
    script: ScriptedModelSpec | ScriptedModelHandler,
  ) => {
    const faux = fauxProvider({ provider: providerId, models: definitions.map(toFauxModel) });
    const cursor = cursors.get(script) ?? { next: 0 };
    cursors.set(script, cursor);

    function queueResponse() {
      const index = cursor.next++;
      faux.appendResponses([
        async (modelContext, streamOptions, _state, requestModel) => {
          inProcessCallCount++;
          options.counter?.record("model");
          options.onModelCall?.();
          let step: ScriptedStep | undefined;
          if (typeof script === "function") {
            const msgs = (Array.isArray(modelContext?.messages) ? modelContext.messages : []) as readonly unknown[];
            step = await script({
              messages: msgs,
              ...extractSystemAndTools(msgs),
              callIndex: index,
              reasoning: streamOptions?.reasoning,
              modelId: requestModel?.id,
              provider: requestModel?.provider,
            });
          } else {
            step = script.steps[index];
          }
          if (!step) throw new Error(`Scripted model steps exhausted at call ${index + 1}`);
          if (step.delayMs && step.delayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, step.delayMs));
          }
          if (step.error !== undefined) return fauxAssistantMessage([], { stopReason: "error", errorMessage: step.error });
          const blocks = (step.toolCalls ?? []).map((call) =>
            fauxToolCall(call.name, JSON.parse(JSON.stringify(call.arguments)), { id: call.id }),
          );
          return fauxAssistantMessage(
            step.text === undefined ? blocks : [fauxText(step.text), ...blocks],
            { stopReason: step.toolCalls?.length ? "toolUse" : "stop" },
          );
        },
      ]);
    }

    models.setProvider({
      ...faux.provider,
      name: name ?? providerId,
      stream(model, context, streamOptions) {
        queueResponse();
        return faux.provider.stream(model, context, streamOptions);
      },
      streamSimple(model, context, streamOptions) {
        queueResponse();
        return faux.provider.streamSimple(model, context, streamOptions);
      },
    });
  };

  addProvider(SCRIPTED_PROVIDER_ID, undefined, DEFAULT_SCRIPTED_MODELS, specOrHandler);
  for (const extra of options.extraProviders ?? []) {
    if (extra.providerId === SCRIPTED_PROVIDER_ID) throw new Error(`Scripted provider id ${extra.providerId} is reserved`);
    addProvider(extra.providerId, extra.name, extra.models, extra.handler ?? extra.spec ?? specOrHandler);
  }
  return { models, modelRef: { provider: "faux", modelId: "scripted" }, getInProcessCallCount: () => inProcessCallCount };
}
