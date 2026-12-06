import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync, rmdirSync, unlinkSync } from 'node:fs';
import { basename, dirname, join, relative, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { ExecutionError } from '@earendil-works/pi-durable/env';
import type { ToolRegistration } from '@earendil-works/pi-durable';
import { createBashTool } from '@earendil-works/pi-durable/tools';
import type { ArtifactStore, NeulPlugin, PrivacyTier } from '../../kernel/index.ts';

export interface ShellPluginOptions {
  artifacts?: ArtifactStore;
  getScope?: (conversationId: number) => { scope: string; privacyTier: PrivacyTier } | undefined;
  maxOutputBytes?: number;
  onBeforeExec?: (conversationId: number) => void;
}

function validateSpill(path: string) {
  try {
    const root = realpathSync(tmpdir());
    const file = join(realpathSync(dirname(path)), basename(path));
    const rel = relative(root, file);
    if (rel && rel !== '..' && !rel.startsWith('..' + sep) && realpathSync(file) === file) return file;
  } catch { /* Report a path-free error. */ }
  throw new Error('Invalid bash spill file');
}

function readSpill(file: string) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) throw new Error('Expected regular spill file');
    return readFileSync(fd);
  } finally { closeSync(fd); }
}

export function createShellPlugin(options: ShellPluginOptions = {}): NeulPlugin {
  return {
    manifest: { name: 'neul-shell', contractVersion: 1, privacyTier: 'private',
      capabilities: ['process.spawn'], provides: ['tools.shell@1'] },
    register(ctx) {
      const base: ToolRegistration = createBashTool();
      ctx.registerTool({
        ...base,
        async execute(args, api, context) {
          options.onBeforeExec?.(api.conversationId);
          let spill: string | undefined;
          const scope = options.getScope?.(api.conversationId);
          const wrapped = { ...api, diagnostic(d: Parameters<typeof api.diagnostic>[0]) {
            if (d.code === 'full_output') spill = validateSpill(d.message.slice('Full output: '.length));
            else api.diagnostic(d);
          } };
          try {
            let result;
            try { result = await base.execute(args, wrapped, context); }
            catch (error) {
              if (error instanceof ExecutionError && error.spillPath) spill = validateSpill(error.spillPath);
              if (!spill) throw error;
              const reason = error instanceof Error ? error.message.split(spill).join('[bash output]') : 'Bash execution failed';
              result = { isError: true, diagnostics: [{ severity: 'error' as const, code: 'execution_error', message: reason }],
                structuredOutput: { output: api.retainedOutput().text } };
            }
            if ('kind' in result) return result;
            const value = result.structuredOutput;
            const object = value && typeof value === 'object' && !Array.isArray(value) ? { ...value } : undefined;
            if (object && 'fullOutputPath' in object) {
              if (typeof object.fullOutputPath === 'string') spill = validateSpill(object.fullOutputPath);
              delete object.fullOutputPath;
            }
            const text = typeof object?.output === 'string' ? object.output : api.retainedOutput().text;
            const maxBytes = options.maxOutputBytes ?? 8192;
            if (!options.artifacts || !scope || (!spill && Buffer.byteLength(text) <= maxBytes)) {
              return { ...result, ...(object && { structuredOutput: object }) };
            }
            const content = spill ? readSpill(spill) : Buffer.from(text);
            const ref = options.artifacts.write({
              ...scope,
              content,
              label: 'bash',
              mediaType: 'text/plain; charset=utf-8',
            }).ref;
            const notice = (shown: number) => `\n[output truncated: showing ${shown} of ${content.length} bytes of bash; full output: ${ref}]`;
            const budget = Math.max(0, maxBytes - Buffer.byteLength(notice(content.length)));
            let start = Math.max(0, content.length - budget);
            while (start < content.length && (content[start]! & 0xc0) === 0x80) start++;
            const bounded = content.toString('utf8', start) + notice(content.length - start);
            return { ...result, output: [{ type: 'text', text: bounded }],
              ...(object && { structuredOutput: { ...object, output: bounded, truncated: true } }),
              diagnostics: [...(result.diagnostics ?? []), { severity: 'info', code: 'artifact_ref', message: 'Full output artifact: ' + ref }] };
          } catch (error) {
            if (spill && error instanceof Error && error.message.includes(spill)) throw new Error('Failed to process bash spill file');
            throw error;
          } finally {
            if (spill) {
              try {
                unlinkSync(spill);
                const parent = dirname(spill);
                if (parent !== realpathSync(tmpdir()) && basename(parent).startsWith('tmp-')) rmdirSync(parent);
              } catch { throw new Error('Failed to clean up bash spill file'); }
            }
          }
        },
      });
      ctx.provideService('tools.shell@1', { tools: ['bash'] });
    },
  };
}
