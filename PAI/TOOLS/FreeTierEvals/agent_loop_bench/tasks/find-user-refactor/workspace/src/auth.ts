import { getUserById } from "./store";

export type LoginResult = { ok: true; userId: string } | { ok: false; reason: string };

export function login(id: string): LoginResult {
  try {
    const u = getUserById(id);
    if (u.disabled) return { ok: false, reason: "disabled" };
    return { ok: true, userId: u.id };
  } catch {
    return { ok: false, reason: "no-such-user" };
  }
}
