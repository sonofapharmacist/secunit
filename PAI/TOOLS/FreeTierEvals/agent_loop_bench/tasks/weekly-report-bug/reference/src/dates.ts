export interface Range { start: Date; end: Date }
export function monthRange(year: number, month: number): Range {
  return { start: new Date(Date.UTC(year, month - 1, 1)), end: new Date(Date.UTC(year, month, 1)) };
}
export function weekRange(d: Date): Range {
  const back = (d.getUTCDay() + 6) % 7;
  const start = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - back));
  return { start, end: new Date(start.getTime() + 7 * 86_400_000) };
}
