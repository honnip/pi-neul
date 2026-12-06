import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import nodePath from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { FileError, type ExecutionEnv } from '@earendil-works/pi-durable/env';
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';
import {
  canonicalizePathForGuard,
  isInsideManagedState,
  isProtectedPath,
  type Ledger,
  type StatePaths,
} from '../kernel/index.ts';
import type { ExternalCounter } from './counter.ts';
import type { CrashController } from './crash-points.ts';

export type ActiveCommandInfo = { scope: string; id: string; ref: string };
export type WritePolicy = { readonly writeRoot?: string; readonly forbidManagedWrites?: boolean };
interface EnvOptions {
  cwd: string;
  statePaths: StatePaths;
  conversationId: number;
  ledger: Ledger;
  getActiveCommand: (id: number) => ActiveCommandInfo | undefined;
  getActiveWriteOp: () => 'write' | 'edit' | undefined;
  getWritePolicy?: (conversationId: number) => WritePolicy | undefined;
  counter?: ExternalCounter;
  crashController?: CrashController;
}

function isSameOrWithin(candidate: string, root: string): boolean {
  if (candidate === root) return true;
  const rel = nodePath.relative(root, candidate);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${nodePath.sep}`) && !nodePath.isAbsolute(rel);
}

export function inspectFile(path: string, excerptLimit = 0) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) throw Object.assign(new Error('Expected regular file'), { code: 'EINVAL' });
    const hash = createHash('sha256');
    const buffer = Buffer.alloc(65536);
    const excerpt = Buffer.alloc(excerptLimit);
    let kept = 0;
    let count: number;
    while ((count = readSync(fd, buffer)) > 0) {
      hash.update(buffer.subarray(0, count));
      kept += buffer.copy(excerpt, kept, 0, Math.min(count, excerptLimit - kept));
    }
    return { hash: hash.digest('hex'), excerpt: excerpt.subarray(0, kept) };
  } finally { closeSync(fd); }
}

export class NeulExecutionEnv implements ExecutionEnv {
  readonly #inner: NodeExecutionEnv;
  readonly #options: EnvOptions;
  readonly id: string;
  constructor(options: EnvOptions) {
    this.#options = options;
    this.#inner = new NodeExecutionEnv({ cwd: options.cwd });
    this.id = this.#inner.id;
  }
  get cwd() { return this.#inner.cwd; }
  set cwd(value: string) { this.#inner.cwd = value; }

  async #checkedPath(path: string, mode: 'read' | 'write') {
    const absolute = await this.#inner.absolutePath(path, BACKGROUND_CONTEXT);
    if (!absolute.ok) return absolute;
    const guard = isProtectedPath(absolute.value, this.cwd, this.#options.statePaths, mode);
    if (guard.protected) return { ok: false as const, error: new FileError('permission_denied', 'Protected path: ' + path, path) };
    if (mode === 'write') {
      const policy = this.#options.getWritePolicy?.(this.#options.conversationId);
      if (policy?.forbidManagedWrites) {
        const managed = isInsideManagedState(absolute.value, this.cwd, this.#options.statePaths);
        if (managed.managed) {
          return { ok: false as const, error: new FileError('permission_denied', 'Managed XDG path write forbidden: ' + path, path) };
        }
      }
      if (policy?.writeRoot) {
        const canonicalRoot = canonicalizePathForGuard(policy.writeRoot, this.cwd);
        const lexicalRoot = nodePath.resolve(policy.writeRoot);
        const lexicalTarget = nodePath.resolve(this.cwd, absolute.value);
        if (
          !isSameOrWithin(guard.resolvedPath, canonicalRoot) ||
          (!isSameOrWithin(lexicalTarget, lexicalRoot) && !isSameOrWithin(lexicalTarget, canonicalRoot))
        ) {
          return {
            ok: false as const,
            error: new FileError('permission_denied', `Write outside allowed boundary (${policy.writeRoot}): ${path}`, path),
          };
        }
      }
    }
    return { ok: true as const, value: guard.resolvedPath };
  }

  async #guard(path: string, mode: 'read' | 'write' = 'write') {
    const checked = await this.#checkedPath(path, mode);
    if (!checked.ok) return checked;
  }

  async writeFile(...[path, content, context]: Parameters<ExecutionEnv['writeFile']>) {
    const { ledger, conversationId, getActiveCommand, getActiveWriteOp, counter, crashController } = this.#options;
    const guard = await this.#checkedPath(path, 'write');
    if (!guard.ok) return guard;
    const active = getActiveCommand(conversationId);
    const op = getActiveWriteOp() ?? 'write';
    if (!active) return { ok: false as const, error: new FileError('permission_denied', 'No active durable command for write: ' + path, path) };
    const resolved = guard.value;
    let beforeHash = null;
    try { beforeHash = inspectFile(resolved).hash; } catch { /* Missing or unreadable prior state. */ }
    ledger.recordWriteIntent({ commandScope: active.scope, commandId: active.id, ref: active.ref, path: resolved,
      operation: op, beforeHash, expectedAfterHash: createHash('sha256').update(content).digest('hex'), details: { conversationId } });
    const result = await this.#inner.writeFile(path, content, context);
    if (result.ok) {
      counter?.record('file_write');
      counter?.record(op);
      crashController?.hit('after_write_before_result');
    }
    return result;
  }
  async appendFile(...args: Parameters<ExecutionEnv['appendFile']>) {
    return await this.#guard(args[0]) ?? this.#inner.appendFile(...args);
  }
  async truncateFile(...args: Parameters<ExecutionEnv['truncateFile']>) {
    return await this.#guard(args[0]) ?? this.#inner.truncateFile(...args);
  }
  async remove(...args: Parameters<ExecutionEnv['remove']>) {
    return await this.#guard(args[0]) ?? this.#inner.remove(...args);
  }
  async renameFile(...args: Parameters<ExecutionEnv['renameFile']>) {
    return await this.#guard(args[0]) ?? await this.#guard(args[1]) ?? this.#inner.renameFile(...args);
  }
  watch(...args: Parameters<ExecutionEnv['watch']>) {
    return this.#inner.watch(...args);
  }
  absolutePath(...args: Parameters<ExecutionEnv['absolutePath']>) {
    return this.#inner.absolutePath(...args);
  }
  joinPath(...args: Parameters<ExecutionEnv['joinPath']>) {
    return this.#inner.joinPath(...args);
  }
  exec(...args: Parameters<ExecutionEnv['exec']>) {
    return this.#inner.exec(...args);
  }
  async openTextLineReader(...args: Parameters<ExecutionEnv['openTextLineReader']>) {
    return await this.#guard(args[0], 'read') ?? this.#inner.openTextLineReader(...args);
  }
  async readTextFile(...args: Parameters<ExecutionEnv['readTextFile']>) {
    return await this.#guard(args[0], 'read') ?? this.#inner.readTextFile(...args);
  }
  async readTextLines(...args: Parameters<ExecutionEnv['readTextLines']>) {
    return await this.#guard(args[0], 'read') ?? this.#inner.readTextLines(...args);
  }
  async readBinaryFile(...args: Parameters<ExecutionEnv['readBinaryFile']>) {
    return await this.#guard(args[0], 'read') ?? this.#inner.readBinaryFile(...args);
  }
  async openBinaryReader(...args: Parameters<ExecutionEnv['openBinaryReader']>) {
    return await this.#guard(args[0], 'read') ?? this.#inner.openBinaryReader(...args);
  }
  flushFile(...args: Parameters<ExecutionEnv['flushFile']>) {
    return this.#inner.flushFile(...args);
  }
  fileInfo(...args: Parameters<ExecutionEnv['fileInfo']>) {
    return this.#inner.fileInfo(...args);
  }
  listDir(...args: Parameters<ExecutionEnv['listDir']>) {
    return this.#inner.listDir(...args);
  }
  openDirReader(...args: Parameters<ExecutionEnv['openDirReader']>) {
    return this.#inner.openDirReader(...args);
  }
  canonicalPath(...args: Parameters<ExecutionEnv['canonicalPath']>) {
    return this.#inner.canonicalPath(...args);
  }
  exists(...args: Parameters<ExecutionEnv['exists']>) {
    return this.#inner.exists(...args);
  }
  async createDir(...args: Parameters<ExecutionEnv['createDir']>) {
    return await this.#guard(args[0], 'write') ?? this.#inner.createDir(...args);
  }
  createTempDir(...args: Parameters<ExecutionEnv['createTempDir']>) {
    return this.#inner.createTempDir(...args);
  }
  createTempFile(...args: Parameters<ExecutionEnv['createTempFile']>) {
    return this.#inner.createTempFile(...args);
  }
  cleanup(...args: Parameters<ExecutionEnv['cleanup']>) {
    return this.#inner.cleanup(...args);
  }
}
