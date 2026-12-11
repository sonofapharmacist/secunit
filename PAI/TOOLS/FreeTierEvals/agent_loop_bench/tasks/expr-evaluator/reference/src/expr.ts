export class ExprError extends Error { constructor(msg: string, public pos: number) { super(`${msg} at ${pos}`); } }
type Tok = { t: "num" | "id" | "op" | "eof"; v: string; pos: number };
function lex(s: string): Tok[] {
  const out: Tok[] = []; let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (/\s/.test(c)) { i++; continue; }
    const m = /^(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?/.exec(s.slice(i));
    if (m) { out.push({ t: "num", v: m[0], pos: i }); i += m[0].length; continue; }
    const id = /^[A-Za-z_]\w*/.exec(s.slice(i));
    if (id) { out.push({ t: "id", v: id[0], pos: i }); i += id[0].length; continue; }
    if ("+-*/%^(),".includes(c)) { out.push({ t: "op", v: c, pos: i }); i++; continue; }
    throw new ExprError("bad char", i);
  }
  out.push({ t: "eof", v: "", pos: s.length }); return out;
}
export function evaluate(src: string, vars: Record<string, number> = {}): number {
  const ts = lex(src); let k = 0;
  const peek = () => ts[k]; const next = () => ts[k++];
  const expect = (v: string) => { const t = next(); if (t.v !== v || t.t !== "op") throw new ExprError("expected " + v, t.pos); };
  function add(): number {
    let a = mul();
    while (peek().t === "op" && "+-".includes(peek().v)) { const o = next(); const b = mul(); a = o.v === "+" ? a + b : a - b; }
    return a;
  }
  function mul(): number {
    let a = unary();
    while (peek().t === "op" && "*/%".includes(peek().v)) {
      const o = next(); const b = unary();
      if ((o.v === "/" || o.v === "%") && b === 0) throw new ExprError("div by zero", o.pos);
      a = o.v === "*" ? a * b : o.v === "/" ? a / b : a % b;
    }
    return a;
  }
  function unary(): number {
    if (peek().t === "op" && (peek().v === "-" || peek().v === "+")) { const o = next(); const v = unary(); return o.v === "-" ? -v : v; }
    return pow();
  }
  function pow(): number {
    const b = atom();
    if (peek().t === "op" && peek().v === "^") { next(); return b ** unary(); }
    return b;
  }
  function atom(): number {
    const t = next();
    if (t.t === "num") return Number(t.v);
    if (t.t === "id") {
      if (peek().t === "op" && peek().v === "(") {
        next(); const args: number[] = [];
        if (!(peek().t === "op" && peek().v === ")")) { args.push(add()); while (peek().t === "op" && peek().v === ",") { next(); args.push(add()); } }
        expect(")");
        const fn = t.v;
        if (fn === "min" || fn === "max") { if (args.length < 1) throw new ExprError("arity", t.pos); return fn === "min" ? Math.min(...args) : Math.max(...args); }
        if (fn === "abs" || fn === "sqrt") {
          if (args.length !== 1) throw new ExprError("arity", t.pos);
          if (fn === "abs") return Math.abs(args[0]);
          if (args[0] < 0) throw new ExprError("sqrt neg", t.pos); return Math.sqrt(args[0]);
        }
        throw new ExprError("unknown fn", t.pos);
      }
      if (!(t.v in vars)) throw new ExprError("unknown var", t.pos);
      return vars[t.v];
    }
    if (t.t === "op" && t.v === "(") { const v = add(); expect(")"); return v; }
    throw new ExprError("unexpected", t.pos);
  }
  const v = add();
  if (peek().t !== "eof") throw new ExprError("trailing", peek().pos);
  return v;
}
