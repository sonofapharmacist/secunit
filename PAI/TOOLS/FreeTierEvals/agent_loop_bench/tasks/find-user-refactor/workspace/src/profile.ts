import { getUserById } from "./store";

export function displayName(id: string): string {
  const u = getUserById(id);
  return u.disabled ? `${u.name} (disabled)` : u.name;
}
