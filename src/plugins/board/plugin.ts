import {
  defineSignal,
  type SignalToken,
  type ToolExecutionApi,
  type ToolExecutionResult,
  type ToolPark,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import {
  type BoardServiceV1,
  type CallerScope,
  type InstructionMode,
  type NeulPlugin,
  type PluginContext,
  type PrivacyTier,
  type QuestionOption,
  type TaskRecord,
  canAccessTier,
  tierRank,
} from "../../kernel/index.ts";

function lowerTier(a: PrivacyTier, b: PrivacyTier): PrivacyTier {
  return tierRank(a) <= tierRank(b) ? a : b;
}

export interface QuestionAnsweredPayload {
  readonly answer?: string;
  readonly optionId?: string;
  readonly cancelled?: boolean;
  readonly reason?: string;
}

export const QuestionAnsweredSignal = defineSignal({
  name: "neul.question_answered",
  version: 1,
  schema: {
    type: "object",
    properties: {
      answer: { type: "string" },
      optionId: { type: "string" },
      cancelled: { type: "boolean" },
      reason: { type: "string" },
    },
    additionalProperties: false,
  },
}) as unknown as SignalToken<QuestionAnsweredPayload>;

export interface BoardPluginOptions {
  readonly service: BoardServiceV1;
  readonly getCallerScope: (conversationId: number) => CallerScope | undefined | Promise<CallerScope | undefined>;
}

function errorResult(message: string): Pick<ToolExecutionResult, "output" | "isError"> {
  return { output: [{ type: "text", text: message }], isError: true };
}

export function createBoardPlugin(options: BoardPluginOptions): NeulPlugin {
  const { service, getCallerScope } = options;

  const askOwnerTool: ToolRegistration<object, Record<string, never>, { readonly decisionRef: string }> = {
    name: "ask_owner",
    description:
      "Ask the owner a Question decision and wait durably for their answer (or task cancellation). Only permitted for task leads.",
    replay: "safe",
    parameters: {
      type: "object",
      properties: {
        question: { type: "string", description: "Clear question for the owner." },
        options: {
          type: "array",
          description: "Optional structured choices.",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              label: { type: "string" },
              description: { type: "string" },
            },
            required: ["id", "label"],
            additionalProperties: false,
          },
        },
        allowFreeform: { type: "boolean", description: "Whether free-text replies are allowed (default true)." },
      },
      required: ["question"],
      additionalProperties: false,
    },
    execute: async (
      rawArgs: unknown,
      api: ToolExecutionApi<Record<string, never>, { readonly decisionRef: string }>,
      context,
    ): Promise<ToolExecutionResult<Record<string, never>> | ToolPark<{ readonly decisionRef: string }>> => {
      if (api.wake) {
        const decisionRef = api.checkpoint?.decisionRef;
        if (!decisionRef) {
          return { output: [{ type: "text", text: "ask_owner resumed without decisionRef checkpoint." }], isError: true };
        }
        const sig = await api.readSignal(QuestionAnsweredSignal, decisionRef, context);
        let payload: QuestionAnsweredPayload | undefined = sig?.kind === "value" ? sig.value : undefined;
        if (!payload) {
          const rec = await service.getQuestionResolution(decisionRef);
          if (rec) {
            if (rec.status === "cancelled") {
              payload = {
                cancelled: true,
                reason: typeof rec.resolution?.["reason"] === "string" ? rec.resolution["reason"] : "cancelled",
              };
            } else if (rec.status === "resolved" && rec.resolution) {
              payload = {
                ...(typeof rec.resolution["answer"] === "string" ? { answer: rec.resolution["answer"] } : {}),
                ...(typeof rec.resolution["optionId"] === "string" ? { optionId: rec.resolution["optionId"] } : {}),
              };
            }
          }
        }
        if (payload?.cancelled) {
          return {
            output: [
              {
                type: "text",
                text: JSON.stringify({
                  status: "cancelled",
                  decisionRef,
                  reason: payload.reason ?? "task_cancelled",
                }),
              },
            ],
            isError: true,
          };
        }
        return {
          output: [
            {
              type: "text",
              text: JSON.stringify({
                status: "answered",
                decisionRef,
                answer: payload?.answer ?? null,
                optionId: payload?.optionId ?? null,
              }),
            },
          ],
        };
      }

      const args = (rawArgs ?? {}) as Record<string, unknown>;
      const question = typeof args["question"] === "string" ? args["question"].trim() : "";
      if (!question) {
        return { output: [{ type: "text", text: "ask_owner requires a non-empty 'question'." }], isError: true };
      }
      const caller = await getCallerScope(api.conversationId);
      if (!caller) {
        return { output: [{ type: "text", text: "Conversation has no registered scope." }], isError: true };
      }

      const rawOptions = Array.isArray(args["options"]) ? (args["options"] as QuestionOption[]) : undefined;
      const allowFreeform = typeof args["allowFreeform"] === "boolean" ? args["allowFreeform"] : true;
      if (!allowFreeform) {
        if (!rawOptions?.length) return errorResult("ask_owner requires options when free-text replies are disabled.");
        const ids = new Set<string>();
        for (const option of rawOptions) {
          const id = typeof option?.id === "string" ? option.id.trim() : "";
          if (!id || typeof option.label !== "string" || !option.label.trim() || ids.has(id)
              || (option.description !== undefined && typeof option.description !== "string")) {
            return errorResult("ask_owner options require unique non-empty IDs and non-empty labels.");
          }
          ids.add(id);
        }
      }

      const opened = await service.openQuestion({
        scopeRef: caller.scope,
        ...(caller.scope.startsWith("task:") ? { taskRef: caller.scope } : {}),
        question,
        ...(rawOptions ? { options: rawOptions } : {}),
        allowFreeform,
        toolCallId: api.callId,
        piTaskId: Number(api.taskId),
        conversationId: api.conversationId,
      });

      return {
        kind: "sleep",
        checkpoint: { decisionRef: opened.decisionRef },
        signals: [QuestionAnsweredSignal.key(opened.decisionRef)],
      };
    },
  };

  const createTaskTool: ToolRegistration = {
    name: "create_task",
    description:
      "Create a project task on the board. If the target project is private and this chat is public, returns a confirmation draft instead of escalating automatically.",
    replay: "unsafe",
    parameters: {
      type: "object",
      properties: {
        projectRef: { type: "string", description: "Canonical project ref (project:<slug>)." },
        title: { type: "string", description: "Short task title." },
        prompt: { type: "string", description: "Detailed instructions for the task lead." },
        confirmTierEscalation: {
          type: "boolean",
          description: "Tier escalation requires confirmation through the owner interface.",
        },
        allowDuplicate: {
          type: "boolean",
          description: "Create even when similar tasks already exist on the project.",
        },
      },
      required: ["projectRef", "title", "prompt"],
      additionalProperties: false,
    },
    execute: async (rawArgs: unknown, api: ToolExecutionApi): Promise<ToolExecutionResult> => {
      const args = (rawArgs ?? {}) as Record<string, unknown>;
      const projectRef = typeof args["projectRef"] === "string" ? args["projectRef"].trim() : "";
      const title = typeof args["title"] === "string" ? args["title"].trim() : "";
      const prompt = typeof args["prompt"] === "string" ? args["prompt"].trim() : "";
      if (!projectRef || !title || !prompt) {
        return errorResult("create_task requires non-empty projectRef, title, and prompt.");
      }
      const caller = await getCallerScope(api.conversationId);
      const originChatRef = caller?.scope.startsWith("chat:") ? caller.scope : undefined;
      try {
        const result = await service.createTaskFromChat({
          projectRef,
          originKind: originChatRef ? "chat" : "board",
          ...(originChatRef ? { originChatRef } : {}),
          title,
          prompt,
          confirmTierEscalation: false,
          allowDuplicate: args["allowDuplicate"] === true,
        });
        // Task creation yields to event subscribers, which can raise the new task (or a match) above this turn's tier:
        // disclose only at the lower of the tier the call started at and the caller's live (pinned) tier.
        const latest = await getCallerScope(api.conversationId);
        const callerTier = caller && latest
          ? lowerTier(caller.privacyTier, latest.privacyTier)
          : (caller ?? latest)?.privacyTier;
        const visible = async (task: TaskRecord) => {
          const live = (await service.getTask(task.taskRef)) ?? task;
          return callerTier === undefined || canAccessTier(callerTier, live.privacyTier) ? live : undefined;
        };
        const duplicateMatches = (await Promise.all(result.duplicateMatches.map(visible)))
          .filter((task): task is TaskRecord => task !== undefined);
        let output: unknown = { ...result, duplicateMatches };
        if (result.kind === "created") {
          const live = (await service.getTask(result.task.taskRef)) ?? result.task;
          output = callerTier === undefined || canAccessTier(callerTier, live.privacyTier)
            ? { ...result, task: live, duplicateMatches }
            : {
                kind: "created",
                task: { taskRef: live.taskRef, projectRef: live.projectRef, privacyTier: live.privacyTier },
                visibilityWithheld: true,
                message: `Task ${live.taskRef} created (${live.status}). Details are withheld because the task is ` +
                  `${live.privacyTier} and this turn is ${callerTier}. Open the task directly or raise this chat's ` +
                  `privacy tier to ${live.privacyTier}.`,
                duplicateMatches,
              };
        }
        return { output: [{ type: "text", text: JSON.stringify(output, null, 2) }] };
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error));
      }
    },
  };

  const instructTaskTool: ToolRegistration = {
    name: "instruct_task",
    description: "Send a queued or steering instruction to an existing task on the board.",
    replay: "unsafe",
    parameters: {
      type: "object",
      properties: {
        taskRef: { type: "string", description: "Canonical task ref (task:<uuid>)." },
        mode: { type: "string", enum: ["queue", "steer"], description: "Instruction delivery mode (default 'queue')." },
        message: { type: "string", description: "Instruction message for the task lead." },
        targetTurnRef: { type: "string", description: "Optional turn ref required for strict steer targeting." },
      },
      required: ["taskRef", "message"],
      additionalProperties: false,
    },
    execute: async (rawArgs: unknown, api: ToolExecutionApi): Promise<ToolExecutionResult> => {
      const args = (rawArgs ?? {}) as Record<string, unknown>;
      const taskRef = typeof args["taskRef"] === "string" ? args["taskRef"].trim() : "";
      const message = typeof args["message"] === "string" ? args["message"].trim() : "";
      const mode: InstructionMode = args["mode"] === "steer" ? "steer" : "queue";
      const targetTurnRef = typeof args["targetTurnRef"] === "string" ? args["targetTurnRef"].trim() : undefined;
      if (!taskRef || !message) {
        return errorResult("instruct_task requires non-empty taskRef and message.");
      }
      const caller = await getCallerScope(api.conversationId);
      if (!caller) return errorResult("Conversation has no registered scope.");
      const target = await service.getTask(taskRef);
      if (!target || !canAccessTier(caller.privacyTier, target.privacyTier)) {
        return errorResult("Task is unavailable to this conversation.");
      }
      if (caller.privacyTier === "private" && target.privacyTier === "public") {
        return errorResult("Private conversations cannot send instructions to public tasks.");
      }
      if (caller.scope.startsWith("task:") && caller.scope !== taskRef) {
        return errorResult("Task conversations can only instruct their own task.");
      }
      const originChatRef = caller.scope.startsWith("chat:") ? caller.scope : undefined;
      const instructed = await service.instructTask({
        taskRef,
        mode,
        message,
        ...(targetTurnRef ? { targetTurnRef } : {}),
        ...(originChatRef ? { originChatRef } : {}),
      });
      // The task can be raised while the instruction is admitted: recheck it against the caller's lower tier.
      const latest = await getCallerScope(api.conversationId);
      const callerTier = latest ? lowerTier(caller.privacyTier, latest.privacyTier) : caller.privacyTier;
      const liveTask = instructed.task && ((await service.getTask(taskRef)) ?? instructed.task);
      const result = {
        ...instructed,
        task: liveTask && canAccessTier(callerTier, liveTask.privacyTier) ? liveTask : null,
      };
      return {
        output: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        ...(result.ok ? {} : { isError: true }),
      };
    },
  };

  return {
    manifest: {
      name: "neul-board",
      contractVersion: 1,
      privacyTier: "private",
      capabilities: [],
      requires: ["projects@1"],
      provides: ["board@1"],
    },
    register(ctx: PluginContext) {
      ctx.getService("projects@1");
      ctx.provideService<BoardServiceV1>("board@1", service);
      ctx.registerTool(askOwnerTool);
      ctx.registerTool(createTaskTool);
      ctx.registerTool(instructTaskTool);
    },
  };
}
