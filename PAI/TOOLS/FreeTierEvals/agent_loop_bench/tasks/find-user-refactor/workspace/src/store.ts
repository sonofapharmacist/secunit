export interface User { id: string; email: string; name: string; disabled: boolean; managerId?: string }

const users = new Map<string, User>();

export function seedUsers(list: User[]): void {
  users.clear();
  for (const u of list) users.set(u.id, { ...u });
}

/** Throws if the user does not exist. */
export function getUserById(id: string): User {
  const u = users.get(id);
  if (!u) throw new Error(`user ${id} not found`);
  return u;
}

export function allUsers(): User[] {
  return [...users.values()];
}
