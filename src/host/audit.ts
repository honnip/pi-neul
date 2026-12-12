/**
 * Audits: local, deterministic evidence from finished tasks. Tool-specific code extracts structured summaries (never
 * whole transcripts or raw output), the server redacts them, and repeated evidence across tasks becomes one finding.
 */

/** A finished task as an audit sees it. Unknown values stay `null` rather than counting as zero. */
export interface TaskAuditSummary {
  readonly taskRef: string;
  readonly title: string;
  readonly status: string;
  /** Whether it failed, even if the owner cancelled it afterwards to clean up. */
  readonly failed: boolean;
  /** Whether any of its conversations ran; a task that never started had no chance to call a tool. */
  readonly ran: boolean;
  /** The failure category of a failed task (see `failureCategory`). */
  readonly errorClass: string | null;
  /** Failed tool calls per tool across the lead and its workers, with one redacted sample message. */
  readonly toolFailures: readonly { readonly tool: string; readonly count: number; readonly sample: string }[];
  /** Whether the first candidate check failed; `null` when no check ran. */
  readonly firstCheckFailed: boolean | null;
  readonly changesRequested: number;
  /** Instructions the owner sent while the task ran. */
  readonly ownerInstructions: number;
}

export interface AuditEvidence {
  readonly signal: string;
  readonly eventKey: string;
  readonly detail: Readonly<Record<string, unknown>>;
}

/** Failed calls of one tool within one task before it counts as repeated. */
export const TOOL_FAILURES_PER_TASK = 3;
/** Distinct tasks with the same signal before it becomes a finding. */
export const FINDING_MIN_TASKS = 3;

/** Variable parts (paths, ids, numbers, quoted values) blanked, so the same failure in different tasks matches. */
export function errorClass(message: string): string {
  return message
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<id>")
    .replace(/(?:\/[\w.@-]+)+/g, "<path>")
    .replace(/\b[0-9a-f]{12,}\b/gi, "<hex>")
    .replace(/\d+/g, "<n>")
    .replace(/(["'`])[^"'`]{0,200}\1/g, "<value>")
    .trim()
    .slice(0, 160);
}

/**
 * A fixed category for why a task failed. Task errors can embed a command's raw output (a failed Git fetch carries its
 * stderr), so an audit records only the category, never the text.
 */
export function failureCategory(error: string): string {
  if (/out of budget|budget_cap/i.test(error)) return "spend cap reached";
  if (/model_denied|no eligible model|cannot handle (?:private|public)/i.test(error)) return "no eligible model";
  if (/isolation/i.test(error)) return "Git isolation";
  if (/\bgit\b|fetch|merge conflict|worktree/i.test(error)) return "Git";
  if (/timed? ?out|timeout/i.test(error)) return "timeout";
  if (/rate.?limit|429|too many requests/i.test(error)) return "provider rate limit";
  return "other";
}

/** The evidence one task contributes, each item keyed so a later audit never counts it twice. */
export function taskEvidence(summary: TaskAuditSummary): AuditEvidence[] {
  const evidence: AuditEvidence[] = [];
  const key = (signal: string) => `${summary.taskRef}:${signal}`;
  for (const failure of summary.toolFailures) {
    if (failure.count < TOOL_FAILURES_PER_TASK) continue;
    const signal = `tool_failures:${failure.tool}`;
    evidence.push({ signal, eventKey: key(signal), detail: { count: failure.count, sample: failure.sample } });
  }
  if (summary.firstCheckFailed === true) {
    evidence.push({ signal: "first_check_failed", eventKey: key("first_check_failed"), detail: {} });
  }
  if (summary.changesRequested > 0) {
    evidence.push({ signal: "changes_requested", eventKey: key("changes_requested"), detail: { count: summary.changesRequested } });
  }
  if (summary.ownerInstructions > 0) {
    evidence.push({ signal: "owner_instructions", eventKey: key("owner_instructions"), detail: { count: summary.ownerInstructions } });
  }
  if (summary.failed) {
    // One signal per failure category: only the same kind of failure recurring is a finding.
    const signal = `task_failed:${summary.errorClass ?? "other"}`;
    evidence.push({ signal, eventKey: key("task_failed"), detail: { errorClass: summary.errorClass } });
  }
  return evidence;
}

/** How a finding of one signal is written up: its title, the problem, the proposed change and the measure. */
export function describeSignal(signal: string, samples: readonly string[]): {
  readonly title: string;
  readonly problem: string;
  readonly change: string;
  readonly measure: string;
} {
  const common = mostCommon(samples);
  const commonNote = common ? ` The most common error: "${common}".` : "";
  if (signal.startsWith("tool_failures:")) {
    const tool = signal.slice("tool_failures:".length);
    return {
      title: `Proposal: fewer failing \`${tool}\` calls`,
      problem: `\`${tool}\` calls failed at least ${TOOL_FAILURES_PER_TASK} times within a task.${commonNote}`,
      change: `Find why \`${tool}\` calls fail (its contract, the role guidance that leads to the call, or an unclear error message) and fix the cause so the first attempt succeeds.`,
      measure: `Tasks with repeated \`${tool}\` failures`,
    };
  }
  if (signal.startsWith("task_failed:")) {
    const category = signal.slice("task_failed:".length);
    return {
      title: `Proposal: fewer tasks failing on ${category}`,
      problem: `Tasks failed with the same kind of failure (${category}).`,
      change: "Find the common cause of these failures and fix it, or make the lead recover from it.",
      measure: `Tasks failing on ${category}`,
    };
  }
  switch (signal) {
    case "first_check_failed":
      return {
        title: "Proposal: fewer candidates failing their first check",
        problem: "The first candidate check failed.",
        change: "Have the lead run the project's check (or its fast part) before it submits a candidate, and say so in the lead role.",
        measure: "Tasks whose first check fails",
      };
    case "changes_requested":
      return {
        title: "Proposal: fewer owner change requests",
        problem: "The owner requested changes to a delivered candidate.",
        change: "Review the requested changes for a common gap and add it to the lead or reviewer guidance.",
        measure: "Tasks with an owner change request",
      };
    case "owner_instructions":
      return {
        title: "Proposal: fewer mid-task owner corrections",
        problem: "The owner had to send instructions while the task was running.",
        change: "Look at what the owner added mid-task and have the lead plan for it or ask before it starts.",
        measure: "Tasks that needed a mid-task owner instruction",
      };
    default:
      return { title: `Proposal: ${signal}`, problem: signal, change: "Investigate the evidence.", measure: signal };
  }
}

function mostCommon(values: readonly string[]): string | undefined {
  const counts = new Map<string, number>();
  for (const value of values) if (value) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0];
}
