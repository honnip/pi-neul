import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { checkPluginBoundaries, checkPluginFile } from '../scripts/check-plugins.ts';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const tempDirs: string[] = [];

function makeTempRoot(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'neul-plugin-boundary-')));
  tempDirs.push(dir);
  fs.mkdirSync(path.join(dir, 'src', 'kernel'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'src', 'host'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'src', 'plugins', 'alpha'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'src', 'plugins', 'beta'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'kernel', 'index.ts'), 'export const CONTRACT = 1;\n');
  fs.writeFileSync(path.join(dir, 'src', 'kernel', 'ledger.ts'), 'export class Ledger {}\n');
  fs.writeFileSync(path.join(dir, 'src', 'host', 'server.ts'), 'export const secret = 1;\n');
  fs.writeFileSync(path.join(dir, 'src', 'plugins', 'beta', 'plugin.ts'), 'export const beta = 1;\n');
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('plugin import boundaries (scripts/check-plugins.ts)', () => {
  test('actual workspace passes checkPluginBoundaries', () => {
    const result = checkPluginBoundaries(REPO_ROOT);
    assert.deepEqual(result, { ok: true, errors: [] });
  });

  test('allows self-relative, kernel index contract, node builtins, and external packages', () => {
    const pluginsDir = path.join(REPO_ROOT, 'src', 'plugins');
    const kernelContractPath = path.join(REPO_ROOT, 'src', 'kernel', 'index.ts');
    const filePath = path.join(pluginsDir, 'files', 'plugin.ts');
    const source = `
      import fs from 'node:fs';
      import type { ToolRegistration } from '@earendil-works/pi-durable';
      import { createReadTool } from '@earendil-works/pi-durable/tools';
      import { type NeulPlugin } from '../../kernel/index.ts';
      import { helper } from './helper.ts';
      export { helper } from './sub/helper.ts';
    `;
    const errors = checkPluginFile(filePath, source, { pluginsDir, pluginName: 'files', kernelContractPath });
    assert.deepEqual(errors, []);
  });

  test('rejects cross-plugin static, type, re-export, dynamic import(), import type, and require()', () => {
    const pluginsDir = path.join(REPO_ROOT, 'src', 'plugins');
    const kernelContractPath = path.join(REPO_ROOT, 'src', 'kernel', 'index.ts');
    const filePath = path.join(pluginsDir, 'files', 'plugin.ts');

    const badCases: [string, string][] = [
      ['static import', `import { x } from '../shell/plugin.ts';`],
      ['side-effect import', `import '../shell/plugin.ts';`],
      ['import type', `import type { ShellPluginOptions } from '../shell/plugin.ts';`],
      ['export from', `export { createShellPlugin } from '../shell/plugin.ts';`],
      ['export star', `export * from '../shell/plugin.ts';`],
      ['dynamic import literal', `export async function load() { return await import('../shell/plugin.ts'); }`],
      ['dynamic import non-literal', `export async function load(name: string) { return await import(name); }`],
      ['import type query', `export type Opts = import('../shell/plugin.ts').ShellPluginOptions;`],
      ['require literal', `const s = require('../shell/plugin.ts');`],
      ['require non-literal', `const s = require(mod);`],
      ['host internal import', `import { startHostServer } from '../../host/server.ts';`],
      ['non-contract kernel internal import', `import { Ledger } from '../../kernel/ledger.ts';`],
      ['subpath # import', `import { secret } from '#host/server';`],
      ['src/ prefixed import', `import { beta } from 'src/plugins/beta/plugin.ts';`],
      ['file URL outside plugin', `import 'file://${path.join(REPO_ROOT, 'src', 'host', 'runtime.ts')}';`],
    ];

    for (const [label, source] of badCases) {
      const errors = checkPluginFile(filePath, source, { pluginsDir, pluginName: 'files', kernelContractPath });
      assert.ok(errors.length >= 1, `expected rejection for ${label}`);
    }
  });

  test('checkPluginBoundaries rejects top-level files and symlink escapes under src/plugins', () => {
    const root = makeTempRoot();
    fs.writeFileSync(path.join(root, 'src', 'plugins', 'alpha', 'plugin.ts'), `import { beta } from '../beta/plugin.ts';\n`);
    let res = checkPluginBoundaries(root);
    assert.equal(res.ok, false);
    assert.ok(res.errors.some(e => e.includes('cross-plugin import')), res.errors.join('\n'));

    // Replace with clean file + top-level file under src/plugins/
    fs.writeFileSync(path.join(root, 'src', 'plugins', 'alpha', 'plugin.ts'), `import { CONTRACT } from '../../kernel/index.ts'; export { CONTRACT };\n`);
    fs.writeFileSync(path.join(root, 'src', 'plugins', 'stray.ts'), 'export const x = 1;\n');
    res = checkPluginBoundaries(root);
    assert.equal(res.ok, false);
    assert.ok(res.errors.some(e => e.includes('src/plugins/<name>/')), res.errors.join('\n'));
    fs.unlinkSync(path.join(root, 'src', 'plugins', 'stray.ts'));

    // Symlink inside alpha pointing outside alpha
    fs.symlinkSync(path.join(root, 'src', 'plugins', 'beta', 'plugin.ts'), path.join(root, 'src', 'plugins', 'alpha', 'escape.ts'));
    res = checkPluginBoundaries(root);
    assert.equal(res.ok, false);
    assert.ok(res.errors.some(e => e.includes('symlink target escapes plugin boundary')), res.errors.join('\n'));
  });

  test('rejects alternate module loaders even with otherwise allowed imports', () => {
    const pluginsDir = path.join(REPO_ROOT, 'src', 'plugins');
    const kernelContractPath = path.join(REPO_ROOT, 'src', 'kernel', 'index.ts');
    const filePath = path.join(pluginsDir, 'files', 'plugin.ts');
    const cases = [
      ['createRequire', `import { createRequire as loader } from 'node:module'; loader(import.meta.url);`],
      ['createRequire', `import * as mod from 'node:module'; mod.createRequire(import.meta.url);`],
      ['getBuiltinModule', `process.getBuiltinModule('module');`],
      ['getBuiltinModule', `const { getBuiltinModule: loader } = process; loader('module');`],
      ['getBuiltinModule', `process['getBuiltinModule']('module');`],
    ] as const;
    for (const [loader, source] of cases) {
      const errors = checkPluginFile(filePath, source, { pluginsDir, pluginName: 'files', kernelContractPath });
      assert.ok(errors.some(error => error.includes(`${loader} is disallowed in plugins`)), source);
    }
  });
});
