import { test, expect } from "bun:test";
import { createApp } from "../src/app";

test("create and list", async () => {
  const app = createApp();
  const r = await app.fetch(new Request("http://x/todos", { method: "POST", body: JSON.stringify({ title: "milk" }) }));
  expect(r.status).toBe(201);
  const list = await (await app.fetch(new Request("http://x/todos"))).json();
  expect(list).toEqual([{ id: 1, title: "milk", done: false }]);
});
