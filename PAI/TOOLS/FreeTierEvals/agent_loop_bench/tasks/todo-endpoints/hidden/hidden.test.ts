import { test, expect } from "bun:test";
import { createApp } from "../src/app";

const call = async (app: ReturnType<typeof createApp>, method: string, path: string, body?: unknown, raw?: string) => {
  const init: RequestInit = { method };
  if (raw !== undefined) init.body = raw;
  else if (body !== undefined) init.body = JSON.stringify(body);
  const r = await app.fetch(new Request(`http://x${path}`, init));
  const text = await r.text();
  return { status: r.status, body: text ? JSON.parse(text) : null, text };
};
const seeded = async () => {
  const app = createApp();
  await call(app, "POST", "/todos", { title: "a" });
  await call(app, "POST", "/todos", { title: "  b  " });
  return app;
};

test("POST trims and validates", async () => {
  const app = await seeded();
  expect((await call(app, "GET", "/todos/2")).body).toEqual({ id: 2, title: "b", done: false });
  expect((await call(app, "POST", "/todos", { title: "   " })).status).toBe(400);
  expect((await call(app, "POST", "/todos", { title: 5 })).status).toBe(400);
  expect((await call(app, "POST", "/todos", { title: "x".repeat(201) })).status).toBe(400);
  expect((await call(app, "POST", "/todos", undefined, "{nope")).status).toBe(400);
  const bad = await call(app, "POST", "/todos", { title: "" });
  expect(typeof bad.body.error).toBe("string");
});

test("GET by id and 404s", async () => {
  const app = await seeded();
  expect((await call(app, "GET", "/todos/1")).body).toEqual({ id: 1, title: "a", done: false });
  expect((await call(app, "GET", "/todos/99")).status).toBe(404);
  expect((await call(app, "GET", "/todos/abc")).status).toBe(404);
  expect((await call(app, "GET", "/todos/0")).status).toBe(404);
  expect((await call(app, "GET", "/nowhere")).status).toBe(404);
});

test("PATCH", async () => {
  const app = await seeded();
  const r = await call(app, "PATCH", "/todos/1", { done: true });
  expect(r.status).toBe(200);
  expect(r.body).toEqual({ id: 1, title: "a", done: true });
  expect((await call(app, "PATCH", "/todos/1", { title: " c " })).body).toEqual({ id: 1, title: "c", done: true });
  expect((await call(app, "PATCH", "/todos/1", { done: "yes" })).status).toBe(400);
  expect((await call(app, "PATCH", "/todos/1", {})).status).toBe(400);
  expect((await call(app, "PATCH", "/todos/1", { done: true, colour: "red" })).status).toBe(400);
  expect((await call(app, "PATCH", "/todos/42", { done: true })).status).toBe(404);
  expect((await call(app, "GET", "/todos/1")).body).toEqual({ id: 1, title: "c", done: true });
});

test("DELETE and ids not reused", async () => {
  const app = await seeded();
  const d = await call(app, "DELETE", "/todos/2");
  expect(d.status).toBe(204);
  expect(d.text).toBe("");
  expect((await call(app, "DELETE", "/todos/2")).status).toBe(404);
  const c = await call(app, "POST", "/todos", { title: "new" });
  expect(c.body.id).toBe(3);
});

test("done filter and ordering", async () => {
  const app = await seeded();
  await call(app, "PATCH", "/todos/2", { done: true });
  expect((await call(app, "GET", "/todos?done=true")).body.map((t: any) => t.id)).toEqual([2]);
  expect((await call(app, "GET", "/todos?done=false")).body.map((t: any) => t.id)).toEqual([1]);
  expect((await call(app, "GET", "/todos")).body.map((t: any) => t.id)).toEqual([1, 2]);
  expect((await call(app, "GET", "/todos?done=maybe")).status).toBe(400);
});

test("405s", async () => {
  const app = await seeded();
  expect((await call(app, "PUT", "/todos/1", { title: "z" })).status).toBe(405);
  expect((await call(app, "DELETE", "/todos")).status).toBe(405);
});
