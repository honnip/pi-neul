import type { JsonValue } from '@earendil-works/chord/json';
import type { ToolExecutionResult, ToolRegistration } from '@earendil-works/pi-durable';
import {
  DELEGATE_ROLES,
  REASONING_EFFORTS,
  type ConversationScope,
  type DelegateUnitInput,
  type DelegationServiceV1,
  type NeulPlugin,
} from '../../kernel/index.ts';

export interface OrchestrationPluginOptions {
  readonly service: DelegationServiceV1;
  readonly getCallerScope: (conversationId: number) => ConversationScope | undefined | Promise<ConversationScope | undefined>;
}

const unitProperties = {
  role: { type: 'string', enum: [...DELEGATE_ROLES] },
  instruction: { type: 'string' },
  label: { type: 'string' },
  files: { type: 'array', items: { type: 'string' } },
  model: {
    type: 'object',
    properties: { provider: { type: 'string' }, modelId: { type: 'string' } },
    required: ['provider', 'modelId'],
    additionalProperties: false,
  },
  reasoningEffort: { type: 'string', enum: [...REASONING_EFFORTS] },
};

export function createOrchestrationPlugin(options: OrchestrationPluginOptions): NeulPlugin {
  const delegateTool: ToolRegistration = {
    name: 'delegate',
    description: 'Assign an instruction to a worker, or assign multiple units of work together.',
    replay: 'safe',
    parameters: {
      type: 'object',
      properties: {
        ...unitProperties,
        background: { type: 'boolean' },
        units: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            properties: unitProperties,
            required: ['role', 'instruction'],
            additionalProperties: false,
          },
        },
      },
      additionalProperties: false,
    },
    async execute(rawArgs, api): Promise<ToolExecutionResult> {
      const caller = await options.getCallerScope(api.conversationId);
      if (!caller?.role) {
        return { output: [{ type: 'text', text: 'Conversation has no registered caller scope and role.' }], isError: true };
      }

      const args = (rawArgs ?? {}) as Partial<DelegateUnitInput> & {
        background?: boolean;
        units?: readonly DelegateUnitInput[];
      };
      const { units: requestedUnits, background, role, instruction, ...unitOptions } = args;
      const units = requestedUnits ?? (role && typeof instruction === 'string'
        ? [{ role, instruction, ...unitOptions }]
        : []);
      if (units.length === 0) {
        return { output: [{ type: 'text', text: 'delegate requires a role and instruction, or at least one unit.' }], isError: true };
      }

      const result = await options.service.delegate({
        callerConversationId: api.conversationId,
        callerToolCallId: api.callId,
        callerScope: caller.scope,
        callerRole: caller.role,
        background: background === true,
        units,
      });
      const output = [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }];
      if (result.kind === 'backgrounded') {
        return {
          output,
          details: {
            backgrounded: true,
            jobRef: result.jobRef,
            workerRef: result.workerRef,
            role: result.role,
            originToolCallId: api.callId,
          },
          diagnostics: [{ severity: 'info', code: 'job_ref', message: result.jobRef }],
        };
      }
      return {
        output,
        isError: result.results.length > 0 && result.results.every((unit) => unit.status !== 'answered'),
        diagnostics: result.results.flatMap(({ artifactRef }) => artifactRef
          ? [{ severity: 'info', code: 'artifact_ref', message: `Full output artifact: ${artifactRef}` }]
          : []),
      };
    },
  };

  const integrateImplTool: ToolRegistration = {
    name: 'integrate_impl',
    description: 'Integrate an unintegrated impl worker commit into the task branch and worktree, or confirm an already-integrated worker.',
    replay: 'safe',
    parameters: {
      type: 'object',
      properties: {
        workerRef: { type: 'string', description: 'Canonical worker:<uuid> ref of the impl worker to integrate.' },
      },
      required: ['workerRef'],
      additionalProperties: false,
    },
    async execute(rawArgs, api): Promise<ToolExecutionResult> {
      const caller = await options.getCallerScope(api.conversationId);
      if (caller?.role !== 'lead') {
        return { output: [{ type: 'text', text: 'Only a task lead may call integrate_impl.' }], isError: true };
      }

      const { workerRef } = (rawArgs ?? {}) as { workerRef?: unknown };
      if (typeof workerRef !== 'string' || !workerRef.trim()) {
        return { output: [{ type: 'text', text: 'integrate_impl requires a non-empty workerRef.' }], isError: true };
      }

      const result = await options.service.integrateImpl({
        callerConversationId: api.conversationId,
        callerScope: caller.scope,
        callerRole: caller.role,
        workerRef,
      });
      return {
        output: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        isError: !result.ok || !result.integrated,
        details: result as unknown as JsonValue,
      };
    },
  };

  return {
    manifest: {
      name: 'neul-orchestration', contractVersion: 1, privacyTier: 'private',
      capabilities: [], provides: ['delegation@1'],
    },
    register(ctx) {
      ctx.provideService<DelegationServiceV1>('delegation@1', options.service);
      ctx.registerTool(delegateTool);
      ctx.registerTool(integrateImplTool);
    },
  };
}
