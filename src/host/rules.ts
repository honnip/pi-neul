import type { ErrorRecord, Ledger, OwnerRuleRecord, ProjectRecord, TaskRecord } from "../kernel/index.ts";
import { FINDING_MIN_TASKS, describeSignal, taskEvidence, type TaskAuditSummary } from "./audit.ts";

export const ERRORS_RULE = "rule:errors";
export const SYNC_REMOTES_RULE = "rule:sync-remotes";
export const AUDIT_RULE = "rule:audit";
const DEFAULT_AUDIT_INTERVAL_MINUTES = 1440;

/** At most one comment per fix task in this window; errors arriving meanwhile go into the next one. */
export const FIX_TASK_COMMENT_INTERVAL_MS = 60 * 60_000;
const DEFAULT_SYNC_INTERVAL_MINUTES = 360;
const TICK_MS = 60_000;
/** Error excerpts a fix task or comment quotes in full. */
const MAX_QUOTED_ERRORS = 5;
/** Error groups a fix task or comment refers to at most. */
const MAX_LISTED_ERRORS = 200;

/** The built-in owner rules; each starts disabled and only records what it would do. */
export const BUILTIN_RULES: readonly {
  readonly ruleRef: string;
  readonly kind: string;
  readonly title: string;
  readonly description: string;
  readonly settings: Readonly<Record<string, unknown>>;
}[] = [
  {
    ruleRef: ERRORS_RULE,
    kind: "errors",
    title: "Fix tasks for grouped errors",
    description: "Opens one fix task per error kind on Neul's own project; later errors of that kind are added to it as a comment at most once an hour.",
    settings: {},
  },
  {
    ruleRef: AUDIT_RULE,
    kind: "audit",
    title: "Audit finished tasks",
    description: "Looks at finished tasks for repeated problems (failing tools, failed first checks, owner corrections, failures) and opens one proposal task on Neul's project per problem.",
    settings: { intervalMinutes: DEFAULT_AUDIT_INTERVAL_MINUTES },
  },
  {
    ruleRef: SYNC_REMOTES_RULE,
    kind: "sync_remotes",
    title: "Sync remote projects",
    description: "Fetches every project registered from a Git URL on a fixed interval.",
    settings: { intervalMinutes: DEFAULT_SYNC_INTERVAL_MINUTES },
  },
];

const TERMINAL = new Set(["completed", "failed", "cancelled"]);

export interface OwnerRulesHost {
  readonly ledger: Ledger;
  now(): number;
  /** Opens a queued task that records the rule as its origin; it waits in To do until the owner starts it. */
  createRuleTask(input: { ruleRef: string; projectRef: string; title: string; prompt: string }): Promise<TaskRecord>;
  syncProject(projectRef: string): Promise<unknown>;
  /** The structured, redacted summary an audit reads for one finished task. */
  summarizeTaskForAudit(task: TaskRecord): Promise<TaskAuditSummary>;
  /** Removes stored secret values from text the rules record. */
  redact(text: string): string;
  emitEvents(): Promise<void>;
  warn(message: string, error: unknown): void;
}

/** Quotes the first few errors in full and lists the ids of the rest, so no group is dropped from the evidence. */
function quoteErrors(errors: readonly ErrorRecord[]): string {
  const quoted = errors.slice(0, MAX_QUOTED_ERRORS).map((error) => {
    const stack = error.stack ? `\n\n\`\`\`\n${error.stack.split("\n").slice(0, 8).join("\n")}\n\`\`\`` : "";
    return `- \`${error.errorId}\` (${error.source}, ${error.occurrences}×, last ${error.lastSeenAt}): ${error.message}${stack}`;
  });
  const rest = errors.slice(MAX_QUOTED_ERRORS);
  if (rest.length > 0) {
    quoted.push(`- ${rest.length} more: ${rest.map((error) => `\`${error.errorId}\` (${error.occurrences}×)`).join(", ")}`);
  }
  return quoted.join("\n");
}

/** Credentials embedded in a URL (`https://user:token@host`), which Git echoes in its errors. */
export function stripUrlCredentials(text: string): string {
  return text.replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, "$1[redacted]@");
}

function intervalMinutes(rule: OwnerRuleRecord, fallback: number): number {
  const value = rule.settings["intervalMinutes"];
  return typeof value === "number" && Number.isFinite(value) && value >= 5 ? value : fallback;
}

const percent = (part: number, whole: number) => whole > 0 ? `${Math.round((part / whole) * 100)}%` : "unknown";

/**
 * Evaluates the built-in owner rules. A disabled rule records the task or run it would have made; an enabled one acts
 * only on what it observes after it was enabled. Work is serialized, so a burst of errors opens one task per kind.
 */
export class OwnerRules {
  readonly #host: OwnerRulesHost;
  #queue: Promise<void> = Promise.resolve();
  #timer: ReturnType<typeof setInterval> | undefined;
  #closed = false;

  constructor(host: OwnerRulesHost) {
    this.#host = host;
    for (const rule of BUILTIN_RULES) host.ledger.ensureOwnerRule(rule.ruleRef, rule.kind, rule.settings);
  }

  start(): void {
    this.#timer = setInterval(() => void this.tick(), TICK_MS);
    this.#timer.unref?.();
  }

  async close(): Promise<void> {
    this.#closed = true;
    clearInterval(this.#timer);
    await this.#queue;
  }

  #enqueue(work: () => Promise<void>): Promise<void> {
    const run = this.#queue.then(async () => {
      if (this.#closed) return;
      try {
        await work();
      } catch (error) {
        this.#host.warn("an owner rule failed", error);
      }
    });
    this.#queue = run;
    return run;
  }

  /** An error was recorded (or one more occurrence of it). */
  onError(record: ErrorRecord): Promise<void> {
    return this.#enqueue(async () => {
      await this.#applyErrorsRule(record.kind, record);
      await this.#host.emitEvents();
    });
  }

  /** Runs due scheduled rules and flushes fix-task comments whose hour has passed. */
  tick(): Promise<void> {
    return this.#enqueue(async () => {
      const { ledger } = this.#host;
      const errorsRule = ledger.getOwnerRule(ERRORS_RULE);
      if (errorsRule?.enabled) {
        for (const activity of ledger.listRuleActivity(ERRORS_RULE, 200)) {
          const kind = activity.data["kind"];
          if (activity.dedupeKey === `task:${String(kind)}` && typeof kind === "string") await this.#applyErrorsRule(kind);
        }
      }
      await this.#runSyncRemotes();
      await this.#runAudit();
      await this.#host.emitEvents();
    });
  }

  #selfProject(): ProjectRecord | undefined {
    return this.#host.ledger.listProjects().find((project) => project.isSelfRepo);
  }

  async #applyErrorsRule(kind: string, observed?: ErrorRecord): Promise<void> {
    const { ledger } = this.#host;
    const rule = ledger.getOwnerRule(ERRORS_RULE);
    if (!rule) return;
    const now = this.#host.now();
    const recent = ledger.listErrors({ kind, limit: MAX_LISTED_ERRORS });
    if (!rule.enabled) {
      if (!observed) return;
      ledger.recordRuleActivity({
        ruleRef: ERRORS_RULE,
        action: "would_open_task",
        dedupeKey: `would:${kind}`,
        summary: `Would open "Fix: ${kind} errors" on Neul's project.`,
        data: { kind, errorIds: recent.map((error) => error.errorId) },
      });
      return;
    }
    // Enabling does not replay what was seen before it.
    if (observed && rule.enabledAt && observed.lastSeenAt < rule.enabledAt) return;

    const tracked = ledger.getRuleActivity(ERRORS_RULE, `task:${kind}`);
    const task = tracked?.taskRef ? ledger.getTask(tracked.taskRef) : undefined;
    if (task && !TERMINAL.has(task.status)) {
      const lastCommentAt = typeof tracked!.data["lastCommentAt"] === "string" ? tracked!.data["lastCommentAt"] : tracked!.createdAt;
      if (now - Date.parse(lastCommentAt) < FIX_TASK_COMMENT_INTERVAL_MS) return;
      // Errors seen while the rule was off are never replayed, even into a task opened before.
      const since = rule.enabledAt && rule.enabledAt > lastCommentAt ? rule.enabledAt : lastCommentAt;
      const fresh = ledger.listErrors({ kind, since, limit: MAX_LISTED_ERRORS });
      if (fresh.length === 0) return;
      const at = new Date(now).toISOString();
      ledger.appendTaskActivity(task.taskRef, "comment", `More ${kind} errors since the last update:\n\n${quoteErrors(fresh)}`, {
        ruleRef: ERRORS_RULE, kind, errorIds: fresh.map((error) => error.errorId),
      });
      ledger.recordRuleActivity({
        ruleRef: ERRORS_RULE, action: "commented", dedupeKey: `task:${kind}`, taskRef: task.taskRef,
        summary: `Added ${fresh.length} new ${kind} error group(s) to "${task.title}".`,
        data: { kind, lastCommentAt: at },
      });
      return;
    }
    if (!observed) return;

    // The new task's evidence starts when the rule was enabled; what was seen before it is never replayed.
    const evidence = recent.filter((error) => !rule.enabledAt || error.lastSeenAt >= rule.enabledAt);
    const project = this.#selfProject();
    if (!project) {
      ledger.recordRuleActivity({
        ruleRef: ERRORS_RULE, action: "skipped", dedupeKey: `skipped:${kind}`,
        summary: `No fix task for ${kind} errors: Neul's own repository is not registered as a project.`,
        data: { kind },
      });
      return;
    }
    const opened = await this.#host.createRuleTask({
      ruleRef: ERRORS_RULE,
      projectRef: project.projectRef,
      title: `Fix: ${kind} errors`,
      prompt: [
        `Neul logged errors of kind "${kind}". Fix their cause.`,
        "",
        "Errors (redacted):",
        quoteErrors(evidence),
        "",
        "Steps:",
        "1. Reproduce the errors from the records above.",
        "2. Add a failing test that captures the problem.",
        "3. Fix the cause.",
        `4. Run the full check${project.checkCommand ? ` (\`${project.checkCommand}\`)` : ""} and make sure it passes.`,
      ].join("\n"),
    });
    ledger.recordRuleActivity({
      ruleRef: ERRORS_RULE, action: "opened_task", dedupeKey: `task:${kind}`, taskRef: opened.taskRef,
      summary: `Opened "${opened.title}".`,
      data: { kind, lastCommentAt: new Date(now).toISOString(), errorIds: evidence.map((error) => error.errorId) },
    });
  }

  async #runSyncRemotes(): Promise<void> {
    const { ledger } = this.#host;
    const rule = ledger.getOwnerRule(SYNC_REMOTES_RULE);
    if (!rule) return;
    const now = this.#host.now();
    const due = rule.lastRunAt === null || now - Date.parse(rule.lastRunAt) >= intervalMinutes(rule, DEFAULT_SYNC_INTERVAL_MINUTES) * 60_000;
    if (!due) return;
    ledger.markOwnerRuleRun(SYNC_REMOTES_RULE, new Date(now).toISOString());
    const remotes = ledger.listProjects().filter((project) => project.sourceType === "git_url");
    if (remotes.length === 0) return;
    const names = remotes.map((project) => project.name).join(", ");
    if (!rule.enabled) {
      ledger.recordRuleActivity({
        ruleRef: SYNC_REMOTES_RULE, action: "would_run", dedupeKey: "would-run",
        summary: `Would sync ${remotes.length} remote project(s): ${names}.`, data: {},
      });
      return;
    }
    const failed: string[] = [];
    for (const project of remotes) {
      try {
        await this.#host.syncProject(project.projectRef);
      } catch (error) {
        // Git errors echo remote URLs: credentials and stored secrets are removed before anything is recorded.
        failed.push(`${project.name} (${this.#host.redact(stripUrlCredentials(error instanceof Error ? error.message : String(error)))})`);
      }
    }
    ledger.recordRuleActivity({
      ruleRef: SYNC_REMOTES_RULE, action: "ran", dedupeKey: "last-run",
      summary: failed.length === 0
        ? `Synced ${remotes.length} remote project(s): ${names}.`
        : `Synced ${remotes.length - failed.length} of ${remotes.length}; failed: ${failed.join("; ")}.`,
      data: { failed },
    });
  }

  /**
   * Audits tasks that finished since the rule was enabled: stores each task's evidence once, then turns a signal seen in
   * enough distinct tasks into one proposal task. While a proposal for a signal is open, new evidence of it is added to
   * that proposal as a comment instead. A disabled rule only records what it would have audited.
   */
  async #runAudit(): Promise<void> {
    const { ledger } = this.#host;
    const rule = ledger.getOwnerRule(AUDIT_RULE);
    if (!rule) return;
    const now = this.#host.now();
    const previousRun = rule.lastRunAt;
    const due = previousRun === null || now - Date.parse(previousRun) >= intervalMinutes(rule, DEFAULT_AUDIT_INTERVAL_MINUTES) * 60_000;
    if (!due) return;
    ledger.markOwnerRuleRun(AUDIT_RULE, new Date(now).toISOString());
    // The auditor's own proposals are never audited.
    const own = (task: TaskRecord) => task.originRuleRef === AUDIT_RULE;

    if (!rule.enabled) {
      const since = previousRun ?? new Date(now - intervalMinutes(rule, DEFAULT_AUDIT_INTERVAL_MINUTES) * 60_000).toISOString();
      const tasks = ledger.listUnauditedFinishedTasks(since).filter((task) => !own(task));
      if (tasks.length === 0) return;
      const signals = new Map<string, number>();
      for (const task of tasks) {
        let summary: TaskAuditSummary;
        try {
          summary = await this.#host.summarizeTaskForAudit(task);
        } catch (error) {
          this.#host.warn(`could not preview the audit of ${task.taskRef}`, error);
          continue;
        }
        for (const evidence of taskEvidence(summary)) signals.set(evidence.signal, (signals.get(evidence.signal) ?? 0) + 1);
      }
      const found = [...signals].map(([signal, count]) => `${signal} ×${count}`).join(", ");
      ledger.recordRuleActivity({
        ruleRef: AUDIT_RULE, action: "would_run", dedupeKey: "would-run",
        summary: `Would audit ${tasks.length} finished task(s)${found ? `; evidence: ${found}` : "; no evidence"}.`,
        data: { signals: Object.fromEntries(signals) },
      });
      return;
    }

    // Enabling does not replay old observations: only tasks finished, and evidence recorded, since then.
    const period = rule.enabledAt ?? new Date(now).toISOString();
    // A task that only just finished may still be shutting down its lead and workers; the next run audits it.
    const settledBefore = new Date(now - 60_000).toISOString();
    for (const task of ledger.listUnauditedFinishedTasks(period).filter((entry) => (entry.completedAt ?? entry.updatedAt) <= settledBefore)) {
      if (own(task)) {
        ledger.markTaskAudited(task.taskRef, { eligible: false, hasCheck: false, ran: false });
        continue;
      }
      let summary: TaskAuditSummary;
      try {
        summary = await this.#host.summarizeTaskForAudit(task);
      } catch (error) {
        // One unreadable task never blocks the others; it stays unaudited and is retried next run.
        this.#host.warn(`could not audit ${task.taskRef}`, error);
        continue;
      }
      // Reading conversations yields: a rule disabled or edited meanwhile records nothing more.
      if (!this.#auditStillEnabled(period)) return;
      for (const evidence of taskEvidence(summary)) ledger.addAuditEvidence({ ...evidence, taskRef: task.taskRef });
      ledger.markTaskAudited(task.taskRef, { eligible: true, hasCheck: summary.firstCheckFailed !== null, ran: summary.ran });
    }

    const bySignal = new Map<string, ReturnType<Ledger["listPendingAuditEvidence"]>>();
    for (const evidence of ledger.listPendingAuditEvidence(period)) {
      bySignal.set(evidence.signal, [...(bySignal.get(evidence.signal) ?? []), evidence]);
    }
    for (const [signal, evidence] of bySignal) {
      const tasks = [...new Set(evidence.map((entry) => entry.taskRef))];
      const samples = evidence.flatMap((entry) => {
        const sample = entry.detail["sample"] ?? entry.detail["errorClass"];
        return typeof sample === "string" ? [sample] : [];
      });
      const described = describeSignal(signal, samples);
      const evidenceLines = tasks.map((taskRef) => {
        const task = ledger.getTask(taskRef);
        const entry = evidence.find((item) => item.taskRef === taskRef)!;
        const count = typeof entry.detail["count"] === "number" ? ` (${entry.detail["count"]}×)` : "";
        return `- \`${taskRef}\` "${this.#host.redact(task?.title ?? "unknown task")}"${count}`;
      });
      // Opening a proposal yields: a rule disabled or edited meanwhile adds neither comments nor proposals.
      if (!this.#auditStillEnabled(period)) return;
      const tracked = ledger.getRuleActivity(AUDIT_RULE, `proposal:${signal}`);
      const open = tracked?.taskRef ? ledger.getTask(tracked.taskRef) : undefined;
      if (open && !TERMINAL.has(open.status)) {
        ledger.appendTaskActivity(open.taskRef, "comment", `New evidence since the last audit:\n\n${evidenceLines.join("\n")}`, {
          ruleRef: AUDIT_RULE, signal, taskRefs: tasks,
        });
        ledger.assignAuditEvidence(evidence.map((entry) => entry.eventKey), open.taskRef);
        ledger.recordRuleActivity({
          ruleRef: AUDIT_RULE, action: "commented", dedupeKey: `proposal:${signal}`, taskRef: open.taskRef,
          summary: `Added evidence from ${tasks.length} task(s) to "${open.title}".`, data: { signal },
        });
        continue;
      }
      if (tasks.length < FINDING_MIN_TASKS) continue;
      const project = this.#selfProject();
      if (!project) {
        ledger.recordRuleActivity({
          ruleRef: AUDIT_RULE, action: "skipped", dedupeKey: `skipped:${signal}`,
          summary: `Found "${described.title}" but Neul's own repository is not registered as a project.`, data: { signal },
        });
        continue;
      }
      // Both sides of the rate cover the same cohort: every eligible task audited in this enabled period that could show
      // the signal (one that ran a check, or for a tool failure one that ran at all), counting evidence already reported
      // to an earlier proposal too.
      const since = period;
      const seen = Math.max(ledger.countAuditEvidenceTasks(signal, since), tasks.length);
      const audited = Math.max(ledger.countAuditedTasks(since, {
        // A task that never ran could neither call a tool nor take a mid-task correction.
        requireCheck: signal === "first_check_failed",
        requireRun: signal.startsWith("tool_failures:") || signal === "owner_instructions",
      }), seen);
      const rate = `${seen} of ${audited} audited task(s) (${percent(seen, audited)})`;
      const opened = await this.#host.createRuleTask({
        ruleRef: AUDIT_RULE,
        projectRef: project.projectRef,
        title: described.title,
        prompt: [
          `Problem: ${described.problem} Seen in ${rate} since ${since}.`,
          "",
          "Evidence:",
          ...evidenceLines,
          "",
          `Proposed change: ${described.change}`,
          "",
          `How success is measured: ${described.measure} — currently ${rate}. After the change, count the same over the next ${audited} comparable task(s); success is at most half the current rate.`,
          "",
          "This proposal came from an audit. Nothing changes until the owner starts this task and accepts its result.",
        ].join("\n"),
      });
      ledger.assignAuditEvidence(evidence.map((entry) => entry.eventKey), opened.taskRef);
      ledger.recordRuleActivity({
        ruleRef: AUDIT_RULE, action: "opened_task", dedupeKey: `proposal:${signal}`, taskRef: opened.taskRef,
        summary: `Opened "${opened.title}" from ${tasks.length} task(s).`, data: { signal },
      });
    }
  }

  /** Whether the audit rule is still enabled in the same enabled period a run started in. */
  #auditStillEnabled(period: string): boolean {
    const current = this.#host.ledger.getOwnerRule(AUDIT_RULE);
    return current?.enabled === true && current.enabledAt === period;
  }
}
