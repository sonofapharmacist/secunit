export interface User { id: string; email: string; name: string; disabled: boolean; managerId?: string }
const users = new Map<string, User>();
export function seedUsers(list: User[]): void { users.clear(); for (const u of list) users.set(u.id, { ...u }); }
export function findUser(id: string): User | undefined { return users.get(id); }
export function allUsers(): User[] { return [...users.values()]; }
