import { getUserById } from "./store";

/** Email addresses for the given ids. Unknown and disabled users are skipped. */
export function recipients(ids: string[]): string[] {
  const out: string[] = [];
  for (const id of ids) {
    try {
      const u = getUserById(id);
      if (!u.disabled) out.push(u.email);
    } catch {
      // skip unknown
    }
  }
  return out;
}
