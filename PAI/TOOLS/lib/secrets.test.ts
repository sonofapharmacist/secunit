import { afterEach, describe, expect, test } from "bun:test"
import { _setRunnerForTest, getApiKey, getSecret } from "./secrets"

const ENV = "PAI_SECRETS_TEST_KEY"

afterEach(() => {
  delete process.env[ENV]
  _setRunnerForTest(null)
})

describe("getSecret", () => {
  test("env var wins and passage is not called", () => {
    let calls = 0
    _setRunnerForTest(() => { calls++; return { status: 0, stdout: "from-passage\n" } })
    process.env[ENV] = "  from-env  "
    expect(getSecret(ENV, "api/test")).toBe("from-env")
    expect(calls).toBe(0)
  })

  test("falls back to passage, trims, and caches per path", () => {
    let calls = 0
    _setRunnerForTest(() => { calls++; return { status: 0, stdout: "from-passage\n" } })
    expect(getSecret(ENV, "api/test")).toBe("from-passage")
    expect(getSecret(ENV, "api/test")).toBe("from-passage")
    expect(calls).toBe(1)
  })

  test("non-zero exit or empty output is null", () => {
    _setRunnerForTest(() => ({ status: 1, stdout: "" }))
    expect(getSecret(ENV, "api/missing")).toBeNull()
    _setRunnerForTest(() => ({ status: 0, stdout: "  \n" }))
    expect(getSecret(ENV, "api/empty")).toBeNull()
  })

  test("a miss is not cached, so a transient passage failure is retried", () => {
    let calls = 0
    _setRunnerForTest(() => (++calls === 1 ? { status: 1, stdout: "" } : { status: 0, stdout: "k\n" }))
    expect(getSecret(ENV, "api/flaky")).toBeNull()
    expect(getSecret(ENV, "api/flaky")).toBe("k")
    expect(calls).toBe(2)
  })

  test("a throwing runner (passage not installed) is null, not an exception", () => {
    _setRunnerForTest(() => { throw new Error("ENOENT") })
    expect(getSecret(ENV, "api/test")).toBeNull()
  })
})

describe("getApiKey", () => {
  test("derives api/<lowercase> from FOO_API_KEY", () => {
    const seen: string[] = []
    _setRunnerForTest((p) => { seen.push(p); return { status: 0, stdout: "k" } })
    expect(getApiKey("PAI_SECRETS_TEST_API_KEY")).toBe("k")
    expect(seen).toEqual(["api/pai_secrets_test"])
  })
})
