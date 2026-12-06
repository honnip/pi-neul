import type { ToolExecutionResult, ToolRegistration } from '@earendil-works/pi-durable';
import type { ArtifactStore, NeulPlugin, PrivacyTier, SkillsServiceV1, StatePaths } from '../../kernel/index.ts';
import { discoverSkills, loadSkillFile } from './loader.ts';

export interface SkillsPluginOptions {
  readonly statePaths: StatePaths;
  readonly repoSkillsDir: string;
  readonly artifacts?: ArtifactStore;
  readonly getScope?: (conversationId: number) => { scope: string; privacyTier: PrivacyTier } | undefined;
  readonly redact?: (text: string) => string;
}

const MAX_SKILL_BYTES = 32768;

export function createSkillsPlugin(options: SkillsPluginOptions): NeulPlugin {
  const directories = {
    repoSkillsDir: options.repoSkillsDir,
    xdgSkillsDir: options.statePaths.skillsDir,
    secretsDir: options.statePaths.secretsDir,
  };
  const service: SkillsServiceV1 = {
    listSkills: () => discoverSkills(directories, options.redact),
    loadSkill: (name) => loadSkillFile(name, directories),
  };
  const loadSkillTool: ToolRegistration = {
    name: 'load_skill',
    description: 'List available skills or load the instructions for a named skill.',
    replay: 'safe',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: "Skill name to load (e.g. 'debugging')." },
        list: { type: 'boolean', description: 'List available skills instead of loading one.' },
      },
      additionalProperties: false,
    },
    async execute(rawArgs, api): Promise<ToolExecutionResult> {
      const { name, list } = (rawArgs ?? {}) as { name?: string; list?: boolean };
      if (list === true || name === undefined) {
        return { output: [{ type: 'text', text: JSON.stringify({ skills: service.listSkills() }) }] };
      }

      let skill;
      try {
        skill = service.loadSkill(name);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { output: [{ type: 'text', text: options.redact?.(message) ?? message }], isError: true };
      }
      if (!skill) {
        const message = `Skill not found: ${name}`;
        return { output: [{ type: 'text', text: options.redact?.(message) ?? message }], isError: true };
      }

      const content = options.redact?.(skill.content) ?? skill.content;
      const safeName = options.redact?.(skill.name) ?? skill.name;
      const scope = options.artifacts && Buffer.byteLength(content) > MAX_SKILL_BYTES
        ? options.getScope?.(api.conversationId)
        : undefined;
      const bounded = options.artifacts && scope
        ? options.artifacts.boundToolOutput(content, { ...scope, maxBytes: MAX_SKILL_BYTES, label: `skill ${safeName}` })
        : undefined;
      return {
        output: [{ type: 'text', text: `Skill: ${safeName} (${skill.source})\n\n${bounded?.text ?? content}` }],
        ...(bounded?.truncated && bounded.artifactRef && {
          diagnostics: [{ severity: 'info', code: 'artifact_ref', message: `Full output artifact: ${bounded.artifactRef}` }],
        }),
      };
    },
  };

  return {
    manifest: {
      name: 'neul-skills', contractVersion: 1, privacyTier: 'private',
      capabilities: ['fs.read'], provides: ['skills@1'],
    },
    register(ctx) {
      ctx.provideService<SkillsServiceV1>('skills@1', service);
      ctx.registerTool(loadSkillTool);
    },
  };
}
