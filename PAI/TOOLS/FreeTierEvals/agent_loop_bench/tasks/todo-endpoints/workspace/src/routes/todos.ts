import type { TodoStore } from "../store";

const json = (data: unknown, status = 200) => Response.json(data, { status });

export async function handleTodos(req: Request, store: TodoStore): Promise<Response> {
  if (req.method === "GET") return json(store.list());
  if (req.method === "POST") {
    const body = await req.json();
    return json(store.create(body.title), 201);
  }
  return json({ error: "method not allowed" }, 405);
}
