import { readFileSync } from "node:fs";
import path from "node:path";
import type { ModelRef } from "@earendil-works/pi-durable";
import {
  ROLE_CAPABILITY_CEILING,
  type PrivacyTier,
  type ReasoningEffort,
  type SecretMeta,
  type SkillSummary,
  type WorkerRole,
} from "../kernel/index.ts";

const repoRolesDir = path.resolve(import.meta.dirname, "../../roles");
const fallbackRoleText: Readonly<Record<WorkerRole, string>> = {
  principal: "Help the owner directly and create tasks for requested project work.",
  lead: "Carry out the task in its worktree, delegate as needed, and report the result and evidence.",
  planner: "Read the relevant files and outline the implementation and verification steps.",
  impl: "Implement the assigned change in your worktree and report what you verified.",
  reviewer: "Review the change against the instruction and report findings with file and line references.",
  researcher: "Investigate the assigned question and report findings with sources or durable references.",
  critic: "Investigate the anomaly and return a JSON object with action, message, and rationale. Use steer, advise_lead, or pause for action.",
};

export function loadRoleMarkdown(role: WorkerRole, rolesDir = repoRolesDir): string {
  try {
    return readFileSync(path.join(rolesDir, `${role}.md`), "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
    return fallbackRoleText[role];
  }
}

export interface BuildRolePromptInput {
  readonly role: WorkerRole;
  readonly rolesDir?: string;
  readonly privacyTier: PrivacyTier;
  readonly tierFixed?: boolean;
  readonly modelRef?: ModelRef;
  readonly requestedEffort?: ReasoningEffort;
  readonly effectiveEffort?: ReasoningEffort;
  readonly allowedTools: readonly string[];
  readonly writeRoot?: string;
  readonly forbidManagedWrites?: boolean;
  readonly secretsDir: string;
  readonly scopedSecrets?: readonly SecretMeta[];
  readonly availableSkills?: readonly SkillSummary[];
  readonly extraContext?: string;
}

export function buildRoleSystemPrompt(input: BuildRolePromptInput): string {
  const grants = {
    role: input.role,
    capabilityCeiling: ROLE_CAPABILITY_CEILING[input.role],
    allowedTools: input.allowedTools,
    privacyTier: input.privacyTier,
    tierFixed: input.tierFixed ?? false,
    model: input.modelRef,
    requestedEffort: input.requestedEffort,
    effectiveEffort: input.effectiveEffort,
    writeRoot: input.writeRoot ?? null,
    forbidManagedWrites: input.forbidManagedWrites ?? false,
    scopedSecrets: (input.scopedSecrets ?? []).map(({ name, description }) => ({
      name,
      path: path.join(input.secretsDir, name),
      description,
    })),
  };
  const skills = (input.availableSkills ?? []).map(({ name, description }) => ({ name, description }));
  const sections = [
    loadRoleMarkdown(input.role, input.rolesDir).trimEnd(),
    `<effective_grants>\n${JSON.stringify(grants, null, 2)}\n</effective_grants>`,
    `<available_skills>\nCall load_skill with a skill name to load its instructions.\n${JSON.stringify(skills, null, 2)}\n</available_skills>`,
  ];
  if (input.extraContext) sections.push(input.extraContext);
  return sections.join("\n\n");
}
