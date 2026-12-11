import { findUser } from "./store";
export function managerChain(id: string): string[] {
  const chain: string[] = []; let cur = findUser(id);
  while (cur?.managerId) { const m = findUser(cur.managerId); if (!m) break; chain.push(m.id); cur = m; }
  return chain;
}
