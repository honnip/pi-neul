import { spawn } from 'node:child_process';
import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Only Node built-ins load before `--rollback` is handled: a broken host, server or plugin module (the reason to roll
// back) must not stop the recovery command. Everything else is imported once it is known to be needed.

async function main() {
  const { values } = parseArgs({ options: {
    'state-dir': { type: 'string' }, cwd: { type: 'string' }, port: { type: 'string' },
    'public-origin': { type: 'string' },
    'scripted-model': { type: 'string' }, 'crash-at': { type: 'string' },
    'counter-file': { type: 'string' }, 'privacy-tier': { type: 'string' },
    'mint-enrollment-link': { type: 'boolean' },
    'insecure-no-auth': { type: 'boolean' },
    'unclassified-faux': { type: 'boolean' },
    'shell-auto-background-ms': { type: 'string' },
    'skills-dir': { type: 'string' },
    rollback: { type: 'boolean' },
  } });
  const port = Number(values.port ?? 0);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid port');
  let shellAutoBackgroundMs: number | undefined;
  if (values['shell-auto-background-ms'] !== undefined) {
    const raw = values['shell-auto-background-ms'].trim();
    shellAutoBackgroundMs = /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isSafeInteger(shellAutoBackgroundMs) || shellAutoBackgroundMs <= 0) {
      throw new Error('Invalid --shell-auto-background-ms (expected a positive integer of milliseconds)');
    }
  }
  if (values['skills-dir'] !== undefined && !values['skills-dir'].trim()) throw new Error('Invalid --skills-dir');
  const skillsDir = values['skills-dir'] !== undefined ? resolve(values['skills-dir']) : undefined;

  // For when the updated code does not start: return the checkout to the last revision Neul started on, then exit.
  if (values.rollback) {
    const { emergencyRollback } = await import('./rollback.ts');
    const { from, to } = emergencyRollback(values['state-dir'], fileURLToPath(new URL('../../', import.meta.url)));
    console.log(`ROLLED_BACK ${from} -> ${to}`);
    return;
  }

  // The revision the code is about to be loaded from: only this one can become known good once the server is up.
  const { execFileSync } = await import('node:child_process');
  let loadedRevision: string | undefined;
  let loadedClean = false;
  try {
    // Without inherited repository overrides (`GIT_DIR` and friends), which `-C` does not undo.
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
      !['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY'].includes(name)));
    const root = fileURLToPath(new URL('../../', import.meta.url));
    loadedRevision = execFileSync('git', ['-C', root, 'rev-parse', '--verify', 'HEAD'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env }).trim();
    // Clean as loaded: local changes present now are in the code about to run, whatever happens to them later.
    loadedClean = execFileSync('git', ['-C', root, 'status', '--porcelain', '--untracked-files=normal'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env }).trim() === '';
  } catch {
    loadedRevision = undefined;
    loadedClean = false;
  }

  const { Ledger, ensureStateDir, isPrivacyTier } = await import('../kernel/index.ts');
  const { AuthManager, resolvePublicOrigin } = await import('./auth.ts');
  const { parseCrashPoint } = await import('./crash-points.ts');
  const { loadScriptedModelSpec } = await import('./scripted-model.ts');
  const { NeulHost } = await import('./runtime.ts');
  const { startHostServer } = await import('./server.ts');

  if (values['mint-enrollment-link']) {
    if (values['insecure-no-auth']) {
      throw new Error('--mint-enrollment-link cannot be used with --insecure-no-auth');
    }
    const statePaths = ensureStateDir(values['state-dir']);
    const ledger = Ledger.open(statePaths.ledgerDbPath);
    try {
      const hasOrigin = values['public-origin'] !== undefined || port > 0;
      const origin = hasOrigin ? resolvePublicOrigin(values['public-origin'], port).primaryOrigin : '';
      const auth = new AuthManager({ ledger, configDir: statePaths.configDir });
      const link = auth.mintRecoveryEnrollmentLink(origin);
      console.log('ENROLLMENT_LINK ' + link.url);
      if (!hasOrigin) {
        console.error(
          'NOTE: No --port or --public-origin specified; printed a relative /enroll link. Pass --port <port> or --public-origin <origin> to print an absolute URL.',
        );
      }
    } finally {
      ledger.close();
    }
    return;
  }

  const privacyTier = values['privacy-tier'] ?? 'public';
  // Settings' Apply & Restart and Rollback: close cleanly, then start the same command again in this terminal's process
  // group (so Ctrl-C still reaches it); durable recovery resumes tasks and conversations.
  let restart: () => void = () => {};
  if (!isPrivacyTier(privacyTier)) throw new Error('Invalid privacy tier');
  const scriptedModel = values['scripted-model'] ? loadScriptedModelSpec(values['scripted-model']) : undefined;
  const autoClassifyFaux = values['unclassified-faux'] ? false : undefined;
  const host = await NeulHost.open({
    stateDir: values['state-dir'],
    cwd: resolve(values.cwd ?? process.cwd()),
    scriptedModel,
    autoClassifyFaux,
    crashAt: parseCrashPoint(values['crash-at']),
    counterFile: values['counter-file'],
    privacyTier,
    ...(shellAutoBackgroundMs !== undefined ? { shellAutoBackgroundMs } : {}),
    ...(skillsDir !== undefined ? { skillsDir } : {}),
    onRestartRequested: () => restart(),
  });
  try {
    const server = await startHostServer(host, {
      port,
      publicOrigin: values['public-origin'],
      insecureNoAuth: Boolean(values['insecure-no-auth']),
    });
    if (values['insecure-no-auth']) {
      console.error('WARNING: --insecure-no-auth enabled (local loopback only; passkey auth disabled)');
    }
    // One shutdown, however many callers: a stop signal and a restart that overlap both wait for the same close.
    let closed: Promise<void> | undefined;
    let stopping = false;
    function shutdown(): Promise<void> {
      closed ??= (async () => {
        try { await server.close(); } finally { await host.close(); }
      })();
      return closed;
    }
    let firstStopAt = 0;
    const onSignal = () => {
      // A second stop more than a second after the first forces the exit when a shutdown is stuck. Copies of the same
      // Ctrl-C (the terminal and the launcher both deliver it, milliseconds apart) are not a second stop.
      if (stopping) {
        if (Date.now() - firstStopAt > 1000) {
          console.error('Forced exit: shutdown did not finish.');
          process.exit(130);
        }
        return;
      }
      // A stop wins over a pending restart.
      stopping = true;
      firstStopAt = Date.now();
      shutdown().catch(reportError);
    };
    let restarting = false;
    restart = () => {
      if (restarting) return;
      restarting = true;
      shutdown().then(() => {
        if (stopping) return;
        console.log('RESTARTING');
        // A server the launcher started hands the restart back to it; only the first one becomes that launcher, so at
        // most one extra process ever exists.
        if (process.env[LAUNCHED_ENV]) process.exit(RESTART_EXIT_CODE);
        process.removeListener('SIGINT', onSignal);
        process.removeListener('SIGTERM', onSignal);
        runLauncher(server.port);
      }).catch(reportError);
    };
    // `on`, not `once`: under the launcher a Ctrl-C can arrive twice (the terminal and the launcher both send it), and a
    // second one must not hit Node's default and kill the server mid-shutdown; `shutdown()` runs once.
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);
    if (server.enrollmentUrl) {
      console.log('ENROLLMENT_LINK ' + server.enrollmentUrl);
    }
    const { workerRef, chatRef, conversationId } = host.session;
    // The server is up: this revision becomes the last known good one a rollback returns to. A failure to record it
    // (a full disk, say) leaves it out of the rollback history but does not take the running server down.
    await host.recordStartedRevision(loadedRevision, loadedClean).catch((error: unknown) => {
      console.error('WARNING: could not record the started revision:', error instanceof Error ? error.message : error);
    });
    console.log('READY ' + JSON.stringify({
      url: server.url,
      publicOrigin: server.publicOrigin,
      enrollmentUrl: server.enrollmentUrl,
      authMode: server.authMode,
      pid: process.pid,
      workerRef,
      chatRef,
      conversationId,
    }));
  } catch (error) {
    await host.close();
    throw error;
  }
}
/** Set on servers the launcher starts; their restart exits with `RESTART_EXIT_CODE` for it to start the next one. */
const LAUNCHED_ENV = 'NEUL_LAUNCHED';
const RESTART_EXIT_CODE = 75;

/**
 * Stays the process the shell or launcher started and runs the server in a child, restarting it whenever it asks to,
 * on the same port so an open Settings tab reconnects. Ctrl-C reaches the child directly (same process group); a
 * signal sent to this PID is passed on; when the child stops for good, this exits with its code.
 */
function runLauncher(port: number) {
  const args = process.argv.slice(1);
  const portIndex = args.findIndex((arg) => arg === '--port' || arg.startsWith('--port='));
  if (portIndex >= 0) args.splice(portIndex, args[portIndex] === '--port' ? 2 : 1);
  // Before a `--` terminator, where Node still reads it as an option.
  const terminator = args.indexOf('--');
  args.splice(terminator >= 0 ? terminator : args.length, 0, '--port', String(port));
  let child: ReturnType<typeof spawn>;
  // A stop that arrives while the child is handing off a restart still stops: no replacement starts after it.
  let stopping = false;
  const start = () => {
    child = spawn(process.execPath, [...process.execArgv, ...args], {
      stdio: 'inherit', env: { ...process.env, [LAUNCHED_ENV]: '1' },
    });
    child.on('error', reportError);
    child.on('exit', (code, signal) => {
      if (code === RESTART_EXIT_CODE && !stopping) return start();
      process.exit(code ?? (signal ? 1 : 0));
    });
  };
  // Ctrl-C reaches the child through the process group already; a signal sent only to this PID is passed on.
  process.on('SIGINT', () => {
    stopping = true;
    // Whether it is still running, not whether it was signalled: a second SIGINT forces a stuck shutdown.
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGINT');
  });
  process.on('SIGTERM', () => {
    stopping = true;
    child.kill('SIGTERM');
  });
  start();
}

function reportError(error: unknown) {
  console.error(error);
  process.exitCode = 1;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch(reportError);
