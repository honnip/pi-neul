import { accessSync, constants, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { delimiter, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout } from 'node:timers/promises';

export interface ProcStatInfo {
  readonly pid: number;
  readonly comm: string;
  readonly state: string;
  readonly ppid: number;
  readonly pgrp: number;
  readonly startTicks: string;
}

export function readProcStat(pid: number): ProcStatInfo | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;

  let content: string;
  try {
    content = readFileSync(`/proc/${pid}/stat`, 'utf8');
  } catch {
    return null;
  }

  const commStart = content.indexOf('(');
  const commEnd = content.lastIndexOf(')');
  if (
    commStart < 0
    || commEnd <= commStart
    || content.slice(0, commStart) !== `${pid} `
    || content[commEnd + 1] !== ' '
  ) return null;

  const fields = content.slice(commEnd + 2).trim().split(/\s+/);
  const [state, parentField, groupField] = fields;
  const startTicks = fields[19];
  if (
    !/^[A-Za-z]$/.test(state ?? '')
    || !/^\d+$/.test(parentField ?? '')
    || !/^\d+$/.test(groupField ?? '')
    || !/^\d+$/.test(startTicks ?? '')
  ) return null;

  const ppid = Number(parentField);
  const pgrp = Number(groupField);
  if (!Number.isSafeInteger(ppid) || !Number.isSafeInteger(pgrp)) return null;

  return { pid, comm: content.slice(commStart + 1, commEnd), state, ppid, pgrp, startTicks };
}

export function readProcStartTicks(pid: number): string | null {
  return readProcStat(pid)?.startTicks ?? null;
}

export function isLiveMatchingProcess(pid: number, expectedStartTicks: string): boolean {
  const stat = readProcStat(pid);
  return stat !== null && stat.state !== 'Z' && stat.startTicks === expectedStartTicks;
}

export function resolveBashExecutable(): { readonly command: string; readonly argsPrefix: readonly string[] } {
  if (existsSync('/bin/bash')) return { command: '/bin/bash', argsPrefix: ['-c'] };

  for (const dir of process.env.PATH?.split(delimiter) ?? []) {
    const candidate = resolve(dir, 'bash');
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, constants.X_OK);
      return { command: candidate, argsPrefix: ['-c'] };
    } catch {
      continue;
    }
  }
  return { command: '/bin/sh', argsPrefix: ['-c'] };
}

export interface TerminateProcessGroupResult {
  readonly killed: boolean;
  readonly escalatedToSigkill: boolean;
  readonly pidReused: boolean;
  readonly alreadyExited: boolean;
}

function signalProcessGroup(pgid: number, signal: 0 | 'SIGTERM' | 'SIGKILL'): boolean {
  try {
    process.kill(-pgid, signal);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return false;
    if (signal === 0 && code === 'EPERM') return true;
    throw error;
  }
}

export function hasLiveGroupMembers(pgid: number): boolean {
  if (!signalProcessGroup(pgid, 0)) return false;
  let entries: string[];
  try {
    entries = readdirSync('/proc');
  } catch {
    return true;
  }
  return entries.some((entry) => {
    if (!/^\d+$/.test(entry)) return false;
    const member = readProcStat(Number(entry));
    return member?.pgrp === pgid && member.state !== 'Z' && member.state !== 'X';
  });
}

export async function terminateProcessGroup(
  pid: number,
  pgid: number,
  expectedStartTicks: string | null,
  options?: {
    readonly graceMs?: number;
    readonly pollIntervalMs?: number;
    readonly strictProcCheck?: boolean;
    /** How long to wait for the group to drain after SIGKILL; default 1000 ms. */
    readonly killWaitMs?: number;
  },
): Promise<TerminateProcessGroupResult> {
  if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(pgid) || pgid <= 0) {
    throw new RangeError('pid and pgid must be positive integers');
  }

  const stopped = { killed: true, escalatedToSigkill: false, pidReused: false, alreadyExited: false };
  const alreadyExited = { ...stopped, killed: false, alreadyExited: true };
  const reused = { ...stopped, pidReused: true };
  const { graceMs = 1500, pollIntervalMs = 40, strictProcCheck = false, killWaitMs = 1000 } = options ?? {};

  if (strictProcCheck && expectedStartTicks === null) return alreadyExited;
  const stat = readProcStat(pid);
  if (stat && expectedStartTicks !== null && stat.startTicks !== expectedStartTicks) return { ...reused, killed: false };
  if ((strictProcCheck && !stat) || (stat && stat.pgrp !== pgid)) return alreadyExited;
  if ((!stat || stat.state === 'Z' || stat.state === 'X') && !hasLiveGroupMembers(pgid)) return alreadyExited;
  if (!signalProcessGroup(pgid, 'SIGTERM')) return alreadyExited;

  const deadline = performance.now() + graceMs;
  for (;;) {
    const currentStat = readProcStat(pid);
    if (expectedStartTicks !== null && currentStat !== null && currentStat.startTicks !== expectedStartTicks) {
      return reused;
    }
    if (currentStat && currentStat.pgrp !== pgid) return stopped;
    // Children may still hold the process group after its leader exits.
    if (currentStat && currentStat.state !== 'Z' && currentStat.state !== 'X') {
      if (!signalProcessGroup(pgid, 0)) return stopped;
    } else if (!hasLiveGroupMembers(pgid)) {
      return stopped;
    }

    const remainingMs = deadline - performance.now();
    if (!(remainingMs > 0)) break;
    await setTimeout(Math.min(pollIntervalMs, remainingMs));
  }

  if (!hasLiveGroupMembers(pgid)) return stopped;
  const finalStat = readProcStat(pid);
  if (expectedStartTicks !== null && finalStat !== null && finalStat.startTicks !== expectedStartTicks) {
    return reused;
  }
  if (finalStat && finalStat.pgrp !== pgid) return stopped;
  const escalatedToSigkill = signalProcessGroup(pgid, 'SIGKILL');
  // SIGKILL is asynchronous: callers drop writer guards once this returns, so wait for the group to drain.
  const killDeadline = performance.now() + killWaitMs;
  while (escalatedToSigkill && hasLiveGroupMembers(pgid)) {
    const remainingMs = killDeadline - performance.now();
    if (!(remainingMs > 0)) break;
    await setTimeout(Math.min(pollIntervalMs, remainingMs));
  }
  return { ...stopped, escalatedToSigkill };
}
