export interface Range { start: Date; end: Date } // end is exclusive

/** Calendar month in UTC. month is 1-12. */
export function monthRange(year: number, month: number): Range {
  const start = new Date(Date.UTC(year, month - 1, 1));
  const end = new Date(Date.UTC(year, month, 0));
  return { start, end };
}

/** The week containing `d`, in UTC. */
export function weekRange(d: Date): Range {
  const day = d.getUTCDay();
  const start = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - day));
  const end = new Date(start.getTime() + 7 * 86_400_000);
  return { start, end };
}
