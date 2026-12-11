export interface Todo { id: number; title: string; done: boolean }

export class TodoStore {
  private todos = new Map<number, Todo>();
  private nextId = 1;

  list(): Todo[] {
    return [...this.todos.values()];
  }

  create(title: string): Todo {
    const t = { id: this.nextId++, title, done: false };
    this.todos.set(t.id, t);
    return t;
  }
}
