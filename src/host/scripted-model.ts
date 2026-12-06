import { readFileSync } from "node:fs";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
  getSystemMessageText,
  type SystemMessage,
  type ThinkingLevel,
} from "@earendil-works/pi-ai";
import { createModels, type MutableModels } from "@earendil-works/pi-ai/models";
import type { ExternalCounter } from "./counter.ts";

export type ScriptedToolCall = { id?: string; name: string; arguments: Record<string, unknown> };
export type ScriptedStep = { text?: string; toolCalls?: ScriptedToolCall[]; delayMs?: number };
export type ScriptedModelSpec = { steps: ScriptedStep[] };

export type ScriptedModelCallContext = {
  readonly messages: readonly unknown[];
  readonly systemPrompt?: string;
  readonly tools?: readonly unknown[];
  readonly callIndex: number;
  readonly reasoning?: ThinkingLevel;
  readonly modelId?: string;
};

export type ScriptedModelHandler = (
  context: ScriptedModelCallContext,
) => ScriptedStep | Promise<ScriptedStep>;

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

export function createScriptedModels(
  specOrHandler: ScriptedModelSpec | ScriptedModelHandler,
  options: { counter?: ExternalCounter; onModelCall?: () => void } = {},
): { models: MutableModels; modelRef: { provider: "faux"; modelId: "scripted" }; getInProcessCallCount(): number } {
  const faux = fauxProvider({
    provider: "faux",
    models: [
      { id: "scripted", name: "Scripted Model", reasoning: true, contextWindow: 128000, maxTokens: 8192 },
      { id: "scripted-basic", name: "Scripted Basic Model", reasoning: false, contextWindow: 128000, maxTokens: 8192 },
    ],
  });
  let inProcessCallCount = 0;
  let nextStep = 0;

  function queueResponse() {
    const index = nextStep++;
    faux.appendResponses([
      async (modelContext, streamOptions, _state, requestModel) => {
        inProcessCallCount++;
        options.counter?.record("model");
        options.onModelCall?.();
        let step: ScriptedStep | undefined;
        if (typeof specOrHandler === "function") {
          const msgs = (Array.isArray(modelContext?.messages) ? modelContext.messages : []) as readonly unknown[];
          const extracted = extractSystemAndTools(msgs);
          step = await specOrHandler({
            messages: msgs,
            ...extracted,
            callIndex: index,
            reasoning: streamOptions?.reasoning,
            modelId: requestModel?.id,
          });
        } else {
          step = specOrHandler.steps[index];
        }
        if (!step) throw new Error(`Scripted model steps exhausted at call ${index + 1}`);
        if (step.delayMs && step.delayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, step.delayMs));
        }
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

  const models = createModels();
  models.setProvider({
    ...faux.provider,
    stream(model, context, streamOptions) {
      queueResponse();
      return faux.provider.stream(model, context, streamOptions);
    },
    streamSimple(model, context, streamOptions) {
      queueResponse();
      return faux.provider.streamSimple(model, context, streamOptions);
    },
  });
  return { models, modelRef: { provider: "faux", modelId: "scripted" }, getInProcessCallCount: () => inProcessCallCount };
}
