import { findUser } from "./store";
export function displayName(id: string): string {
  const u = findUser(id); if (!u) return "(unknown user)"; return u.disabled ? `${u.name} (disabled)` : u.name;
}
