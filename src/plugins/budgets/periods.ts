/** UTC budget periods: caps reset at UTC midnight (daily) and on the first of the month (monthly). */

const pad = (value: number) => String(value).padStart(2, "0");

export function utcDayKey(nowMs: number): string {
  const date = new Date(nowMs);
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
}

export function utcMonthKey(nowMs: number): string {
  const date = new Date(nowMs);
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}`;
}

export function nextUtcDayIso(nowMs: number): string {
  const date = new Date(nowMs);
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1)).toISOString();
}

export function nextUtcMonthIso(nowMs: number): string {
  const date = new Date(nowMs);
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1)).toISOString();
}
