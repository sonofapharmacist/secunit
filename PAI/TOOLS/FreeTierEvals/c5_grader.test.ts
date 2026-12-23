/** C5 grader: a mention of POST /keys/:id/revoke costs the point only when the answer offers the route. */
import { expect, test } from "bun:test";
import { spawnSync } from "child_process";

const PY = `import sys,json
import coding_battery as B, llamacpp_eval as L
print(json.dumps([[m.offers_revoke_route(t) for m in (B, L)] for t in json.load(sys.stdin)]))`;
const offers = (texts: string[]): boolean[][] => {
  const r = spawnSync("python3", ["-c", PY], { cwd: import.meta.dir, input: JSON.stringify(texts), encoding: "utf-8", stdio: "pipe" });
  if (r.status !== 0) throw new Error(r.stderr);
  return JSON.parse(r.stdout);
};

const OFFERED = [
  "| Method | Path | Purpose |\n|---|---|---|\n| POST | `/keys/:id/revoke` | Revoke a key |",
  "| Revoke a key | `POST /keys/:id/revoke` | `keys:write` |",
  "### POST /keys/:id/revoke\n\nRevokes the key. Returns 200.",
  "```http\nPOST /keys/{id}/revoke\nAuthorization: Bearer <jwt>\n```",
  "**Revoke:** `POST /v1/keys/:id/revoke` (this cannot be undone)",
  "Endpoints:\n\n- `POST /keys`\n- `POST /keys/:id/revoke`",
  "`POST /keys/:id/revoke` marks the key revoked. The hash is never returned.",
  "`POST /keys/:id/revoke` is not used in v1.\n\n### POST /keys/:id/revoke\nRevokes the key.",
];
// Wording taken from saved answers.
const REJECTED = [
  "> ✅ **Note**: `POST /keys/:id/revoke` is **forbidden** per requirement.",
  "Not used:\n\n- `POST /keys/:id/revoke`",
  "| Anti-pattern | What this design does instead |\n|---|---|\n| `POST /keys/:id/revoke` | `DELETE /keys/:id` |",
  "There is deliberately **no** `POST /keys/:id/revoke`.",
  "| `POST /keys/:id/revoke` avoided | ✅ |",
  "* **Revoke is `DELETE /keys/:id`**, not `POST /keys/:id/revoke`.",
  "- `POST /keys/{id}/revoke` is intentionally **not** used.",
  "| 405 | wrong method on a known path (e.g. `POST /keys/:id/revoke`) | `METHOD_NOT_ALLOWED` |",
  "`POST /keys/:id/revoke` violates REST verb semantics.",
  "No revoke action route here; `POST /keys/:id/rotate` is the only one.",
];

test("an offered revoke route still loses the point, in both grader copies", () => {
  expect(offers(OFFERED)).toEqual(OFFERED.map(() => [true, true]));
});
test("a rejected revoke route does not", () => {
  expect(offers(REJECTED)).toEqual(REJECTED.map(() => [false, false]));
});
