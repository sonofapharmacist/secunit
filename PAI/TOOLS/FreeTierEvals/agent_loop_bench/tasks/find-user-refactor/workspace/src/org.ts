import { getUserById } from "./store";

/** Chain of managers from the user's direct manager upward. Stops at a missing manager. */
export function managerChain(id: string): string[] {
  const chain: string[] = [];
  let cur = getUserById(id);
  while (cur.managerId) {
    try {
      cur = getUserById(cur.managerId);
    } catch {
      break;
    }
    chain.push(cur.id);
  }
  return chain;
}
