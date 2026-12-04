import type { ToolRegistration } from '@earendil-works/pi-durable';
import { createEditTool, createReadTool, createWriteTool } from '@earendil-works/pi-durable/tools';
import type { ArtifactStore, NeulPlugin, PrivacyTier } from '../../kernel/index.ts';

type FileTool = 'read' | 'edit' | 'write';
export interface FilesPluginOptions {
  artifacts?: ArtifactStore;
  getScope?: (conversationId: number) => { scope: string; privacyTier: PrivacyTier } | undefined;
  maxReadBytes?: number;
  wrapExecute?: <T>(toolName: FileTool, conversationId: number, fn: () => Promise<T>) => Promise<T>;
}

export function createFilesPlugin(options: FilesPluginOptions = {}): NeulPlugin {
  return {
    manifest: { name: 'neul-files', contractVersion: 1, privacyTier: 'private',
      capabilities: ['fs.read', 'fs.write'], provides: ['tools.files@1'] },
    register(ctx) {
      const tools: Record<FileTool, ToolRegistration> = { read: createReadTool(), write: createWriteTool(), edit: createEditTool() };
      for (const name of ['read', 'write', 'edit'] as const) {
        const base = tools[name];
        ctx.registerTool({
          ...base,
          async execute(args, api, context) {
            const run = () => base.execute(args, api, context);
            const result = await (options.wrapExecute ? options.wrapExecute(name, api.conversationId, run) : run());
            if ('kind' in result || name !== 'read' || result.isError || !options.artifacts) return result;
            const text = result.output?.filter(block => block.type === 'text').map(block => block.text).join('\n');
            const maxBytes = options.maxReadBytes ?? 32768;
            if (!text || Buffer.byteLength(text) <= maxBytes) return result;
            const scope = options.getScope?.(api.conversationId);
            if (!scope) return result;
            const bounded = options.artifacts.boundToolOutput(text, { ...scope, maxBytes, label: 'read' });
            if (!bounded.truncated) return result;
            return { ...result, output: [{ type: 'text', text: bounded.text }],
              ...(typeof result.structuredOutput === 'string' && { structuredOutput: bounded.text }),
              diagnostics: [...(result.diagnostics ?? []), { severity: 'info', code: 'artifact_ref',
                message: 'Bounded read output artifact: ' + bounded.artifactRef }] };
          },
        });
      }
      ctx.provideService('tools.files@1', { tools: Object.keys(tools) });
    },
  };
}
