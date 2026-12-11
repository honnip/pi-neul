import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import type { ToolDiagnostic, ToolExecutionResult, ToolRegistration } from '@earendil-works/pi-durable';
import type { ArtifactStore, JobStatus, NeulPlugin, PrivacyTier, ShellJobManagerAdapter } from '../../kernel/index.ts';
import { readProcStartTicks, resolveBashExecutable, terminateProcessGroup } from './process-utils.ts';

// The secret store scans values up to 64 KiB. Percent encoding can triple their length.
const REDACTION_OVERLAP = 3 * 64 * 1024;

export interface ShellPluginOptions {
  artifacts?: ArtifactStore;
  getScope?: (conversationId: number) => { scope: string; privacyTier: PrivacyTier } | undefined;
  maxOutputBytes?: number;
  onBeforeExec?: (conversationId: number) => void;
  autoBackgroundMs?: number;
  cancelGraceMs?: number;
  backgroundJobs?: ShellJobManagerAdapter;
  redact?: (text: string) => string;
}

function utf8Tail(content: Buffer, maxBytes: number): string {
  let start = Math.max(0, content.length - Math.max(0, Math.floor(maxBytes)));
  while (start < content.length && (content[start]! & 0xc0) === 0x80) start++;
  return content.toString('utf8', start);
}

function foregroundResult(
  safeText: string,
  exitCode: number,
  options: ShellPluginOptions,
  scope: ReturnType<NonNullable<ShellPluginOptions['getScope']>>,
): ToolExecutionResult {
  const content = Buffer.from(safeText, 'utf8');
  const maxBytes = options.maxOutputBytes ?? 8192;
  const truncated = content.length > maxBytes;
  const diagnostics: ToolDiagnostic[] = [];
  if (exitCode !== 0) {
    diagnostics.push({ severity: 'error', code: 'exit_code', message: `Command exited with code ${exitCode}` });
  }

  let output = safeText;
  if (truncated) {
    const ref = options.artifacts && scope
      ? options.artifacts.write({ ...scope, content, label: 'bash', mediaType: 'text/plain; charset=utf-8' }).ref
      : undefined;
    const notice = (shown: number) =>
      `\n[output truncated: showing ${shown} of ${content.length} bytes of bash${ref ? `; full output: ${ref}` : ''}]`;
    const reserve = Buffer.byteLength(notice(content.length));
    if (reserve <= maxBytes) {
      const tail = utf8Tail(content, maxBytes - reserve);
      output = tail + notice(Buffer.byteLength(tail));
    } else {
      output = utf8Tail(content, maxBytes);
    }
    if (ref) diagnostics.push({ severity: 'info', code: 'artifact_ref', message: `Full output artifact: ${ref}` });
  }

  return {
    output: [{ type: 'text', text: output }],
    structuredOutput: { output, truncated, exitCode },
    ...(exitCode !== 0 && { isError: true }),
    ...(diagnostics.length > 0 && { diagnostics }),
  };
}

function backgroundResult(
  message: string,
  jobRef: string,
  status: JobStatus,
  preview: string,
  command: string,
  callId: string,
): ToolExecutionResult {
  return {
    output: [{ type: 'text', text: message + (preview ? `\n\nOutput so far:\n${preview}` : '') }],
    structuredOutput: { output: preview, truncated: false, backgrounded: true, jobRef, status },
    details: { backgrounded: true, jobRef, command, originToolCallId: callId },
    diagnostics: [{ severity: 'info', code: 'job_ref', message: jobRef }],
  };
}

export function createShellPlugin(options: ShellPluginOptions = {}): NeulPlugin {
  const bashTool: ToolRegistration = {
    name: 'bash',
    description: 'Execute a bash command in the current working directory. Returns combined stdout and stderr. The timeout is in seconds. Use background to start a job immediately when jobs are available.',
    replay: 'unsafe',
    outputLimits: { retain: 'tail' },
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string' },
        timeout: { type: 'number' },
        background: { type: 'boolean' },
      },
      required: ['command'],
      additionalProperties: true,
    },
    structuredOutputSchema: {
      type: 'object',
      properties: {
        output: { type: 'string' },
        truncated: { type: 'boolean' },
        exitCode: { type: 'number' },
        backgrounded: { type: 'boolean' },
        jobRef: { type: 'string' },
        status: { type: 'string' },
      },
      required: ['output', 'truncated'],
      additionalProperties: true,
    },
    async execute(rawArgs, api, context): Promise<ToolExecutionResult> {
      const { command, timeout, background } = (rawArgs ?? {}) as {
        command?: string;
        timeout?: number;
        background?: boolean;
      };
      if (typeof command !== 'string' || !command) throw new Error('bash requires a non-empty command');
      if (timeout !== undefined && (!Number.isFinite(timeout) || timeout <= 0 || timeout > 2_147_483)) {
        throw new Error('timeout must be a finite number greater than 0 and at most 2147483 seconds');
      }

      const { backgroundJobs, redact } = options;
      const existing = backgroundJobs?.getExistingJobForCall(api.conversationId, api.callId);
      if (existing) {
        const preview = existing.boundedOutput ?? '';
        const originalCommand = existing.command ?? command;
        return backgroundResult(
          `Command already recorded as background job ${existing.jobRef} (${existing.status})`,
          existing.jobRef, existing.status, redact?.(preview) ?? preview,
          redact?.(originalCommand) ?? originalCommand, api.callId,
        );
      }

      const abortSignal = context.abortSignal;
      if (abortSignal?.aborted) throw new Error('Command aborted');
      options.onBeforeExec?.(api.conversationId);
      const scope = options.getScope?.(api.conversationId);
      // Re-read when output is persisted: the scope's tier may have risen while the command ran.
      const persistenceScope = () => options.getScope?.(api.conversationId) ?? scope;
      const cwd = api.env?.cwd ?? process.cwd();
      const bash = resolveBashExecutable();
      const child = spawn(bash.command, [...bash.argsPrefix, command], {
        cwd, env: process.env, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
      });
      const { pid, stdout, stderr } = child;
      const procStartTicks = pid === undefined ? null : readProcStartTicks(pid);
      const startedAtMs = Date.now();
      const timeoutMs = timeout === undefined ? undefined : timeout * 1000;

      return new Promise<ToolExecutionResult>((resolve, reject) => {
        const chunks: Buffer[] = [];
        const progressDecoder = new StringDecoder('utf8');
        let pendingProgress = '';
        let settledOrAdopted = false;
        let backgroundTimer: NodeJS.Timeout | undefined;
        let timeoutTimer: NodeJS.Timeout | undefined;

        function clearForegroundTimers() {
          clearTimeout(backgroundTimer);
          clearTimeout(timeoutTimer);
          abortSignal?.removeEventListener('abort', onAbort);
        }

        function detachForegroundListeners() {
          stdout.off('data', onData).off('error', onError);
          stderr.off('data', onData).off('error', onError);
          child.off('error', onError).off('close', onClose);
        }

        function attachErrorAndCloseListeners() {
          stdout.on('error', onError);
          stderr.on('error', onError);
          child.on('error', onError).on('close', onClose);
        }

        // Set once the process is durably recorded as a writer of its scope (see `trackForeground` below).
        let foregroundRef: string | undefined;

        /** Hand the writer guard back: it keeps guarding a lingering process group, or is cleared. */
        function settleForeground() {
          const ref = foregroundRef;
          foregroundRef = undefined;
          if (ref !== undefined) backgroundJobs?.settleForegroundShell?.(ref);
        }

        async function rejectAfterTermination(error: unknown) {
          if (pid !== undefined) {
            try {
              await terminateProcessGroup(pid, pid, procStartTicks, { graceMs: options.cancelGraceMs });
            } catch (cause) {
              error = new Error(error instanceof Error ? error.message : String(error), { cause });
            }
          }
          try {
            settleForeground();
          } catch (cause) {
            error = new Error(error instanceof Error ? error.message : String(error), { cause });
          }
          reject(error);
        }

        /** The host is closing as a crash would: leave the process and its writer guard for the next host. */
        function detachForClose() {
          if (settledOrAdopted) return;
          settledOrAdopted = true;
          foregroundRef = undefined;
          clearForegroundTimers();
          detachForegroundListeners();
          child.on('error', () => {});
          stdout.destroy();
          stderr.destroy();
          child.unref();
          reject(new Error('Host closed while the command ran; it was left running'));
        }

        function onError(error: Error) {
          if (settledOrAdopted) return;
          settledOrAdopted = true;
          clearForegroundTimers();
          void rejectAfterTermination(error);
        }

        function onAbort() {
          onError(new Error('Command aborted'));
        }

        function onData(chunk: Buffer) {
          if (settledOrAdopted) return;
          chunks.push(chunk);
          try {
            const text = progressDecoder.write(chunk);
            if (!redact) {
              if (text) api.output(text);
              return;
            }
            pendingProgress += text;
            if (pendingProgress.length < 2 * REDACTION_OVERLAP) return;
            let cut = pendingProgress.length - REDACTION_OVERLAP;
            if (/[\uDC00-\uDFFF]/.test(pendingProgress[cut]!)) cut -= 1;
            const prefix = redact(pendingProgress.slice(0, cut));
            const tail = pendingProgress.slice(cut);
            // Wait for another chunk if a redaction straddles the split.
            if (prefix + redact(tail) === redact(pendingProgress)) {
              if (prefix) api.output(prefix);
              pendingProgress = tail;
            }
          } catch (error) {
            onError(error instanceof Error ? error : new Error(String(error)));
          }
        }

        function onClose(code: number | null, signal: NodeJS.Signals | null) {
          clearForegroundTimers();
          detachForegroundListeners();
          if (settledOrAdopted) return;
          settledOrAdopted = true;
          try {
            settleForeground();
            const rawText = Buffer.concat(chunks).toString('utf8');
            const safeText = redact?.(rawText) ?? rawText;
            const remaining = pendingProgress + progressDecoder.end();
            if (remaining) api.output(redact?.(remaining) ?? remaining);
            resolve(foregroundResult(safeText, code ?? (signal ? 1 : 0), options, persistenceScope()));
          } catch (error) {
            reject(error);
          }
        }

        const transitionToBackground = async () => {
          if (settledOrAdopted || !backgroundJobs || pid === undefined) return;
          settledOrAdopted = true;
          clearForegroundTimers();
          stdout.pause();
          stderr.pause();
          detachForegroundListeners();
          let adopted: Awaited<ReturnType<ShellJobManagerAdapter['adoptRunningProcess']>>;
          try {
            const current = persistenceScope();
            adopted = await backgroundJobs.adoptRunningProcess({
              scopeRef: current?.scope ?? `conversation:${api.conversationId}`,
              privacyTier: current?.privacyTier ?? 'private',
              originConversationId: api.conversationId,
              originToolCallId: api.callId,
              command,
              cwd,
              child,
              pid,
              pgid: pid,
              procStartTicks,
              startedAtMs,
              initialOutput: Buffer.concat(chunks),
              timeoutMs,
              ...(foregroundRef !== undefined && { foregroundRef }),
            });
            foregroundRef = undefined;
          } catch (error) {
            attachErrorAndCloseListeners();
            await rejectAfterTermination(error);
            return;
          }

          try {
            const { jobRef, boundedPreview } = adopted;
            resolve(backgroundResult(
              `Command moved to background job ${jobRef}`, jobRef, 'running',
              redact?.(boundedPreview) ?? boundedPreview, redact?.(command) ?? command, api.callId,
            ));
          } catch (error) {
            reject(error);
          }
        };

        attachErrorAndCloseListeners();
        stdout.on('data', onData);
        stderr.on('data', onData);
        // Before anything waits: a host that crashes while the command runs leaves this record for the next host to
        // stop the process by before it relinks or prunes the repository the command may write to.
        if (pid !== undefined && backgroundJobs?.trackForegroundShell) {
          try {
            const current = persistenceScope();
            foregroundRef = backgroundJobs.trackForegroundShell({
              scopeRef: current?.scope ?? `conversation:${api.conversationId}`,
              privacyTier: current?.privacyTier ?? 'private',
              originConversationId: api.conversationId,
              originToolCallId: api.callId,
              cwd,
              pid,
              pgid: pid,
              procStartTicks,
              startedAtMs,
              detach: detachForClose,
            });
          } catch (error) {
            onError(error instanceof Error ? error : new Error(String(error)));
            return;
          }
        }
        abortSignal?.addEventListener('abort', onAbort, { once: true });
        if (abortSignal?.aborted) {
          onAbort();
          return;
        }
        if (timeoutMs !== undefined) {
          timeoutTimer = setTimeout(() => onError(new Error(`Command timed out after ${timeout} seconds`)), timeoutMs);
        }
        if (backgroundJobs) {
          if (background === true && scope) {
            void transitionToBackground();
          } else {
            backgroundTimer = setTimeout(() => void transitionToBackground(), options.autoBackgroundMs ?? 5000);
          }
        }
      });
    },
  };

  return {
    manifest: { name: 'neul-shell', contractVersion: 1, privacyTier: 'private',
      capabilities: ['process.spawn'], provides: ['tools.shell@1'] },
    register(ctx) {
      ctx.registerTool(bashTool);
      ctx.provideService('tools.shell@1', { tools: ['bash'] });
    },
  };
}
