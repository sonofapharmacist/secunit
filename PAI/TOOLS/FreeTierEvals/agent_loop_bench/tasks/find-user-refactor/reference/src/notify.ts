import { findUser } from "./store";
export function recipients(ids: string[]): string[] {
  const out: string[] = []; for (const id of ids) { const u = findUser(id); if (u && !u.disabled) out.push(u.email); } return out;
}
