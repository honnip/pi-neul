import { readFileSync } from 'node:fs';
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from '@earendil-works/pi-ai';
import { createModels, type MutableModels } from '@earendil-works/pi-ai/models';
import type { ExternalCounter } from './counter.ts';

export type ScriptedToolCall = { id?: string; name: string; arguments: Record<string, unknown> };
export type ScriptedStep = { text?: string; toolCalls?: ScriptedToolCall[] };
export type ScriptedModelSpec = { steps: ScriptedStep[] };

export function loadScriptedModelSpec(filePath: string): ScriptedModelSpec {
  const spec = JSON.parse(readFileSync(filePath, 'utf8'));
  if (!Array.isArray(spec?.steps)) throw new Error(`Expected a steps array in ${filePath}`);
  return spec;
}

export function createScriptedModels(
  spec: ScriptedModelSpec,
  options: { counter?: ExternalCounter; onModelCall?: () => void } = {},
): { models: MutableModels; modelRef: { provider: 'faux'; modelId: 'scripted' }; getInProcessCallCount(): number } {
  const faux = fauxProvider({
    provider: 'faux',
    models: [{ id: 'scripted', name: 'Scripted Model', contextWindow: 128000, maxTokens: 8192 }],
  });
  let inProcessCallCount = 0;
  let nextStep = 0;
  // Faux dequeues one factory synchronously on dispatch and resolves it asynchronously.
  function queueResponse() {
    const index = nextStep++;
    faux.setResponses([() => {
      inProcessCallCount++;
      options.counter?.record('model');
      options.onModelCall?.();
      const step = spec.steps[index];
      if (!step) throw new Error(`Scripted model steps exhausted at call ${index + 1}`);
      const blocks = (step.toolCalls ?? []).map(call => fauxToolCall(call.name, JSON.parse(JSON.stringify(call.arguments)), { id: call.id }));
      return fauxAssistantMessage(
        step.text === undefined ? blocks : [fauxText(step.text), ...blocks],
        { stopReason: step.toolCalls?.length ? 'toolUse' : 'stop' },
      );
    }]);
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
  return { models, modelRef: { provider: 'faux', modelId: 'scripted' }, getInProcessCallCount: () => inProcessCallCount };
}
