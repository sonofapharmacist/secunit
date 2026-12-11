export type Op =
  | { op: "add" | "replace" | "test"; path: string; value: unknown }
  | { op: "remove"; path: string }
  | { op: "move" | "copy"; from: string; path: string };
export class PatchError extends Error { constructor(msg: string, public index: number) { super(`op ${index}: ${msg}`); } }
class Fail extends Error {}
const clone = <T>(v: T): T => structuredClone(v);
function parse(p: string): string[] {
  if (p === "") return [];
  if (p[0] !== "/") throw new Fail("bad pointer");
  return p.slice(1).split("/").map((s) => s.replace(/~1/g, "/").replace(/~0/g, "~"));
}
const isIdx = (s: string) => /^(0|[1-9]\d*)$/.test(s);
function deepEq(a: any, b: any): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) return a.length === b.length && a.every((x, i) => deepEq(x, b[i]));
  const ka = Object.keys(a), kb = Object.keys(b);
  return ka.length === kb.length && ka.every((k) => Object.hasOwn(b, k) && deepEq(a[k], b[k]));
}
function parentOf(doc: any, toks: string[]): any {
  let cur = doc;
  for (const t of toks.slice(0, -1)) {
    if (Array.isArray(cur)) { if (!isIdx(t) || Number(t) >= cur.length) throw new Fail("no path"); cur = cur[Number(t)]; }
    else if (cur && typeof cur === "object" && Object.hasOwn(cur, t)) cur = cur[t];
    else throw new Fail("no path");
  }
  if (cur === null || typeof cur !== "object") throw new Fail("no container");
  return cur;
}
function get(doc: any, p: string): any {
  const toks = parse(p); if (!toks.length) return doc;
  const par = parentOf(doc, toks), k = toks[toks.length - 1];
  if (Array.isArray(par)) { if (!isIdx(k) || Number(k) >= par.length) throw new Fail("no idx"); return par[Number(k)]; }
  if (!Object.hasOwn(par, k)) throw new Fail("no key"); return par[k];
}
function add(doc: any, p: string, v: any): any {
  const toks = parse(p); if (!toks.length) return v;
  const par = parentOf(doc, toks), k = toks[toks.length - 1];
  if (Array.isArray(par)) {
    if (k === "-") par.push(v); else { if (!isIdx(k) || Number(k) > par.length) throw new Fail("bad idx"); par.splice(Number(k), 0, v); }
  } else par[k] = v;
  return doc;
}
function remove(doc: any, p: string): any {
  const toks = parse(p); if (!toks.length) throw new Fail("remove root");
  const par = parentOf(doc, toks), k = toks[toks.length - 1];
  if (Array.isArray(par)) { if (!isIdx(k) || Number(k) >= par.length) throw new Fail("bad idx"); par.splice(Number(k), 1); }
  else { if (!Object.hasOwn(par, k)) throw new Fail("no key"); delete par[k]; }
  return doc;
}
export function applyPatch<T>(doc: T, ops: Op[]): T {
  let d: any = clone(doc);
  ops.forEach((o: any, i) => {
    try {
      if (typeof o?.path !== "string") throw new Fail("path");
      switch (o.op) {
        case "add": if (!("value" in o)) throw new Fail("value"); d = add(d, o.path, clone(o.value)); break;
        case "remove": d = remove(d, o.path); break;
        case "replace": if (!("value" in o)) throw new Fail("value"); get(d, o.path); if (!parse(o.path).length) { d = clone(o.value); break; } d = add(remove(d, o.path), o.path, clone(o.value)); break;
        case "move": {
          if (typeof o.from !== "string") throw new Fail("from");
          if (o.from === o.path) { get(d, o.from); break; }
          if (o.path.startsWith(o.from + "/")) throw new Fail("into child");
          const v = get(d, o.from); d = remove(d, o.from); d = add(d, o.path, v); break;
        }
        case "copy": if (typeof o.from !== "string") throw new Fail("from"); d = add(d, o.path, clone(get(d, o.from))); break;
        case "test": if (!("value" in o)) throw new Fail("value"); if (!deepEq(get(d, o.path), o.value)) throw new Fail("test"); break;
        default: throw new Fail("op");
      }
    } catch (e) { if (e instanceof Fail) throw new PatchError(e.message, i); throw e; }
  });
  return d;
}
