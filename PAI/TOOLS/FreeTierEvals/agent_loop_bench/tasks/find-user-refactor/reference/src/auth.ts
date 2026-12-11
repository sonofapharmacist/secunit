import { findUser } from "./store";
export type LoginResult = { ok: true; userId: string } | { ok: false; reason: string };
export function login(id: string): LoginResult {
  const u = findUser(id);
  if (!u) return { ok: false, reason: "no-such-user" };
  if (u.disabled) return { ok: false, reason: "disabled" };
  return { ok: true, userId: u.id };
}
