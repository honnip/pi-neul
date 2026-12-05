import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Ledger, ensureStateDir, isPrivacyTier } from '../kernel/index.ts';
import { AuthManager, resolvePublicOrigin } from './auth.ts';
import { parseCrashPoint } from './crash-points.ts';
import { loadScriptedModelSpec } from './scripted-model.ts';
import { NeulHost } from './runtime.ts';
import { startHostServer } from './server.ts';

async function main() {
  const { values } = parseArgs({ options: {
    'state-dir': { type: 'string' }, cwd: { type: 'string' }, port: { type: 'string' },
    'public-origin': { type: 'string' },
    'scripted-model': { type: 'string' }, 'crash-at': { type: 'string' },
    'counter-file': { type: 'string' }, 'privacy-tier': { type: 'string' },
    'mint-enrollment-link': { type: 'boolean' },
    'insecure-no-auth': { type: 'boolean' },
    'unclassified-faux': { type: 'boolean' },
  } });
  const port = Number(values.port ?? 0);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid port');

  if (values['mint-enrollment-link']) {
    if (values['insecure-no-auth']) {
      throw new Error('--mint-enrollment-link cannot be used with --insecure-no-auth');
    }
    const statePaths = ensureStateDir(values['state-dir']);
    const ledger = Ledger.open(statePaths.ledgerDbPath);
    try {
      const originConfig = resolvePublicOrigin(values['public-origin'], port || 3000);
      const auth = new AuthManager({ ledger, configDir: statePaths.configDir });
      const link = auth.mintRecoveryEnrollmentLink(originConfig.primaryOrigin);
      console.log('ENROLLMENT_LINK ' + link.url);
    } finally {
      ledger.close();
    }
    return;
  }

  const privacyTier = values['privacy-tier'] ?? 'public';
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
    let closing = false;
    async function shutdown() {
      if (closing) return;
      closing = true;
      try { await server.close(); } finally { await host.close(); }
    }
    const onSignal = () => { shutdown().catch(reportError); };
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);
    if (server.enrollmentUrl) {
      console.log('ENROLLMENT_LINK ' + server.enrollmentUrl);
    }
    const { workerRef, chatRef, conversationId } = host.session;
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
function reportError(error: unknown) {
  console.error(error);
  process.exitCode = 1;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch(reportError);
