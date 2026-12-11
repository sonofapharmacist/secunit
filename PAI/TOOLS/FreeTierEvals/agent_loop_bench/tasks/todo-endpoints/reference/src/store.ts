export interface Todo { id: number; title: string; done: boolean }
export class TodoStore {
  private todos = new Map<number, Todo>(); private nextId = 1;
  list(): Todo[] { return [...this.todos.values()].sort((a, b) => a.id - b.id); }
  get(id: number) { return this.todos.get(id); }
  create(title: string): Todo { const t = { id: this.nextId++, title, done: false }; this.todos.set(t.id, t); return t; }
  delete(id: number) { return this.todos.delete(id); }
}
