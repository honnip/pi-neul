export type CrashPoint =
  | 'after_intent_before_dispatch'
  | 'after_write_before_result'
  | 'after_result_before_reply';

export function parseCrashPoint(value: string | undefined): CrashPoint | undefined {
  switch (value) {
    case undefined:
    case 'after_intent_before_dispatch':
    case 'after_write_before_result':
    case 'after_result_before_reply':
      return value;
    default:
      throw new Error(`Unknown crash point: ${value}`);
  }
}

export class CrashController {
  private readonly crashAt?: CrashPoint;

  constructor(crashAt?: CrashPoint) {
    this.crashAt = crashAt;
  }

  hit(point: CrashPoint): void {
    if (this.crashAt === point) process.kill(process.pid, 'SIGKILL');
  }
}
