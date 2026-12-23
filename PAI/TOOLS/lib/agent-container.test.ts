import { describe, expect, test } from "bun:test";
import { qwenSettings, serverContext } from "./agent-container";

describe("qwenSettings", () => {
  test("sizes Qwen Code to the server window", () => {
    const s = qwenSettings(131072) as any;
    expect(s.model.generationConfig.contextWindowSize).toBe(131072);
    expect(s.model.generationConfig.samplingParams.max_tokens).toBe(131072);
    expect(s.telemetry.enabled).toBe(false);
  });
});

describe("serverContext", () => {
  const serve = (handler: (u: URL) => Response) => Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (r) => handler(new URL(r.url)) });

  test("reads n_ctx from router-style /props?model=", async () => {
    const s = serve((u) => u.searchParams.get("model") === "m" ? Response.json({ default_generation_settings: { n_ctx: 131072 } }) : new Response("", { status: 404 }));
    try { expect(await serverContext(`http://127.0.0.1:${s.port}`, "m")).toBe(131072); } finally { s.stop(true); }
  });

  test("falls back to plain /props", async () => {
    const s = serve((u) => u.search ? new Response("", { status: 400 }) : Response.json({ default_generation_settings: { n_ctx: 32768 } }));
    try { expect(await serverContext(`http://127.0.0.1:${s.port}`, "m")).toBe(32768); } finally { s.stop(true); }
  });

  test("throws instead of guessing", async () => {
    const s = serve(() => Response.json({}));
    try { await expect(serverContext(`http://127.0.0.1:${s.port}`, "m")).rejects.toThrow(/n_ctx/); } finally { s.stop(true); }
  });
});
