import { TodoStore } from "./store";
const j = (d: unknown, s = 200) => Response.json(d, { status: s });
const err = (m: string, s: number) => j({ error: m }, s);
const validTitle = (t: unknown) => typeof t === "string" && t.trim().length > 0 && t.trim().length <= 200;
async function body(req: Request): Promise<any> { try { return await req.json(); } catch { return undefined; } }
export function createApp() {
  const store = new TodoStore();
  return {
    async fetch(req: Request): Promise<Response> {
      const url = new URL(req.url);
      if (url.pathname === "/todos") {
        if (req.method === "GET") {
          const d = url.searchParams.get("done");
          if (d !== null && d !== "true" && d !== "false") return err("bad done", 400);
          return j(store.list().filter((t) => d === null || t.done === (d === "true")));
        }
        if (req.method === "POST") {
          const b = await body(req);
          if (!b || typeof b !== "object" || !validTitle(b.title)) return err("bad title", 400);
          return j(store.create(b.title.trim()), 201);
        }
        return err("method not allowed", 405);
      }
      const m = url.pathname.match(/^\/todos\/([^/]+)$/);
      if (!m) return err("not found", 404);
      const id = /^[1-9]\d*$/.test(m[1]) ? Number(m[1]) : NaN;
      if (!["GET", "PATCH", "DELETE"].includes(req.method)) return err("method not allowed", 405);
      const t = Number.isNaN(id) ? undefined : store.get(id);
      if (!t) return err("not found", 404);
      if (req.method === "GET") return j(t);
      if (req.method === "DELETE") { store.delete(id); return new Response(null, { status: 204 }); }
      const b = await body(req);
      if (!b || typeof b !== "object" || Array.isArray(b)) return err("bad body", 400);
      const keys = Object.keys(b);
      if (keys.length === 0 || keys.some((k) => k !== "title" && k !== "done")) return err("bad fields", 400);
      if ("title" in b && !validTitle(b.title)) return err("bad title", 400);
      if ("done" in b && typeof b.done !== "boolean") return err("bad done", 400);
      if ("title" in b) t.title = b.title.trim();
      if ("done" in b) t.done = b.done;
      return j(t);
    },
  };
}
