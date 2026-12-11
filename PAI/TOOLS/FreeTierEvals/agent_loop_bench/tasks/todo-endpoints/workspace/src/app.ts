import { TodoStore } from "./store";
import { handleTodos } from "./routes/todos";

export function createApp() {
  const store = new TodoStore();
  return {
    async fetch(req: Request): Promise<Response> {
      const url = new URL(req.url);
      if (url.pathname === "/todos") return handleTodos(req, store);
      return Response.json({ error: "not found" }, { status: 404 });
    },
  };
}
