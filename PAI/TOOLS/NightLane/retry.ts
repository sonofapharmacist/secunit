/**
 * Night lane — retry feedback. A failed task's second attempt starts from the first attempt's patch
 * and is told what was wrong with it, instead of rolling the same dice again.
 *
 * The hidden acceptance tests stay hidden: the model gets the NAMES of the ones that failed, never
 * their assertions or values, so it can't special-case them. Its own test output and type errors
 * are passed in full (capped).
 */

const MAX_LOG = 4000;
const MAX_NAMES = 15;

export interface AttemptFailure {
  timedOut: boolean;
  verifyOk: boolean;
  verifyLog: string;
  typeErrors: string[];
  acceptanceOk: boolean | null;
  acceptanceLog: string;
}

const plain = (s: string) => s.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
/** The end of a log, which is where bun prints failures and the summary. */
const tail = (s: string) => { const t = plain(s).trim(); return t.length > MAX_LOG ? `[earlier output cut]\n${t.slice(-MAX_LOG)}` : t; };
/** A fence longer than any run of backticks inside, so a log can't close it. */
const fenced = (s: string) => {
  const f = "`".repeat(Math.max(3, ...[...s.matchAll(/`+/g)].map((m) => m[0].length + 1)));
  return `${f}\n${s}\n${f}`;
};

/** Names from bun's `(fail) name [1.23ms]` lines. */
export function failedTests(log: string): string[] {
  return [...new Set(plain(log).split(/\r?\n/).map((l) => l.match(/^\(fail\) (.*?)(?: \[[\d.]+m?s\])?$/)?.[1]?.trim()).filter((n): n is string => !!n))];
}

/** What to tell the next attempt. */
export function retryFeedback(f: AttemptFailure): string {
  const parts: string[] = [];
  if (f.timedOut) parts.push("It ran out of time before finishing. Don't start over: look at what is already done and finish it.");
  if (!f.verifyOk) parts.push(`The verify command failed. The end of its output:\n\n${fenced(tail(f.verifyLog) || "(no output)")}`);
  if (f.typeErrors.length) {
    const shown = f.typeErrors.slice(0, 20);
    parts.push(`It added ${f.typeErrors.length} TypeScript error(s):\n\n${fenced(shown.join("\n"))}`);
  }
  if (f.acceptanceOk === false) {
    const names = failedTests(f.acceptanceLog);
    const list = names.slice(0, MAX_NAMES).map((n) => `- ${n}`).join("\n");
    parts.push(`Separate acceptance tests, which you can't see, also failed.${names.length ? ` The ones that failed:\n\n${list}${names.length > MAX_NAMES ? `\n- and ${names.length - MAX_NAMES} more` : ""}\n\n` : " They didn't get as far as running individual tests, so check that the files, exports and signatures the task asks for exist.\n\n"}Reread the task above and find the requirement your change misses.`);
  }
  return parts.join("\n\n");
}

/** The prompt section. `applied`: the earlier patch is already in the workspace. */
export function retrySection(feedback: string, applied: boolean): string {
  return `\n\n---\n## Your previous attempt failed\n${applied
    ? "Your changes from that attempt are already in the working tree. Fix them, or undo them if the approach was wrong."
    : "The working tree is back to the original code, without your earlier changes."}\n\n${feedback}`;
}
