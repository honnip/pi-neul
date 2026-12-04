import { closeSync, fsyncSync, openSync, readFileSync, writeSync } from 'node:fs';

export type CounterEvent = 'edit' | 'write' | 'bash' | 'model' | 'file_write';

function emptyCounts(): Record<CounterEvent, number> {
  return { edit: 0, write: 0, bash: 0, model: 0, file_write: 0 };
}

export class ExternalCounter {
  readonly counts = emptyCounts();
  private readonly filePath?: string;

  constructor(filePath?: string) {
    this.filePath = filePath;
  }

  record(event: CounterEvent): void {
    if (this.filePath !== undefined) {
      const fd = openSync(this.filePath, 'a');
      try {
        writeSync(fd, event + '\n');
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    }
    this.counts[event]++;
  }
}

export function readCounterFile(filePath: string) {
  const counts = emptyCounts();
  let content = '';
  try {
    content = readFileSync(filePath, 'utf8');
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
  }
  let total = 0;
  for (const line of content.split('\n')) {
    if (Object.hasOwn(counts, line)) {
      counts[line as CounterEvent]++;
      total++;
    }
  }
  return { ...counts, total, counts };
}
