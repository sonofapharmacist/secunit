import { describe, expect, test } from "bun:test"
import { redactDeep, redactSecrets as r } from "./redact-secrets"

const R = "[REDACTED]"

describe("redactDeep: redaction driven by key name", () => {
  test("opaque credentials under sensitive keys are masked whole", () => {
    // None of these values match any redactSecrets string rule on its own.
    expect(r("hunter2")).toBe("hunter2")
    expect(redactDeep({ password: "hunter2" })).toEqual({ password: R })
    expect(redactDeep({ passwd: "hunter2" })).toEqual({ passwd: R })
    expect(redactDeep({ pwd: "hunter2" })).toEqual({ pwd: R })
    expect(redactDeep({ db_secret: "a b c" })).toEqual({ db_secret: R })
    expect(redactDeep({ client_secret: "abc" })).toEqual({ client_secret: R })
    expect(redactDeep({ secret: "abc" })).toEqual({ secret: R })
    expect(redactDeep({ api_key: "abc123" })).toEqual({ api_key: R })
    expect(redactDeep({ apiKey: "abc123" })).toEqual({ apiKey: R })
    expect(redactDeep({ access_key: "AKIAexample" })).toEqual({ access_key: R })
    expect(redactDeep({ accessKey: "AKIAexample" })).toEqual({ accessKey: R })
    expect(redactDeep({ private_key: "abc" })).toEqual({ private_key: R })
    expect(redactDeep({ privateKey: "abc" })).toEqual({ privateKey: R })
    expect(redactDeep({ session_token: "opaque-value" })).toEqual({ session_token: R })
  })

  test("key matching is case-insensitive", () => {
    expect(redactDeep({ PASSWORD: "hunter2", PaSsWoRd: "hunter2", PWD: "hunter2" })).toEqual({
      PASSWORD: R,
      PaSsWoRd: R,
      PWD: R,
    })
    expect(redactDeep({ API_KEY: "abc", ApiKey: "abc" })).toEqual({ API_KEY: R, ApiKey: R })
  })

  test("authorization keeps its scheme and whitespace, masks the rest", () => {
    expect(redactDeep({ authorization: "Bearer opaquevalue" })).toEqual({ authorization: "Bearer " + R })
    expect(redactDeep({ authorization: "bearer abc" })).toEqual({ authorization: "bearer " + R })
    expect(redactDeep({ Authorization: "Basic dXNlcjpwYXNz" })).toEqual({ Authorization: "Basic " + R })
    expect(redactDeep({ authorization: "token abc" })).toEqual({ authorization: "token " + R })
    expect(redactDeep({ authorization: "bot 123" })).toEqual({ authorization: "bot " + R })
    // Whitespace between scheme and value is preserved exactly.
    expect(redactDeep({ authorization: "bearer   abc" })).toEqual({ authorization: "bearer   " + R })
    // Nested: handled when recursion reaches the inner entry.
    expect(redactDeep({ headers: { authorization: "Bearer x" } })).toEqual({
      headers: { authorization: "Bearer " + R },
    })
  })

  test("authorization-like values without a scheme get masked whole", () => {
    // Bare scheme word with no whitespace after it is not a scheme-prefixed credential.
    expect(redactDeep({ authorization: "Bearer" })).toEqual({ authorization: R })
    expect(redactDeep({ authorization: "Bearerx y" })).toEqual({ authorization: R })
    // Scheme-keeping only applies to authorization keys; other sensitive keys mask whole.
    expect(redactDeep({ token: "Bearer abc" })).toEqual({ token: R })
    expect(redactDeep({ password: "Basic abc" })).toEqual({ password: R })
  })

  test("env-var references and already-masked values are left alone", () => {
    expect(redactDeep({ token: "$TOKEN" })).toEqual({ token: "$TOKEN" })
    expect(redactDeep({ password: "$DB_PASSWORD" })).toEqual({ password: "$DB_PASSWORD" })
    expect(redactDeep({ api_key: "${OPENAI_API_KEY}" })).toEqual({ api_key: "${OPENAI_API_KEY}" })
    expect(redactDeep({ authorization: "$AUTH_HEADER" })).toEqual({ authorization: "$AUTH_HEADER" })
    expect(redactDeep({ token: R })).toEqual({ token: R })
    expect(redactDeep({ password: R })).toEqual({ password: R })
    expect(redactDeep({ authorization: "Bearer " + R })).toEqual({ authorization: "Bearer " + R })
  })

  test("values that only start with $ are masked", () => {
    for (const v of ["$ummer24", "$2b$10$abcdef", "$TOKEN-extra", "$" + "{TOKEN}x"]) {
      expect(redactDeep({ password: v })).toEqual({ password: R })
    }
  })

  test("empty strings are left alone", () => {
    expect(redactDeep({ password: "" })).toEqual({ password: "" })
    expect(redactDeep({ token: "" })).toEqual({ token: "" })
  })

  test("non-string values under sensitive keys go through the normal recursion", () => {
    expect(redactDeep({ max_tokens: 100 })).toEqual({ max_tokens: 100 })
    expect(redactDeep({ tokens: 5 })).toEqual({ tokens: 5 })
    expect(redactDeep({ password: 123 })).toEqual({ password: 123 })
    expect(redactDeep({ secret: true })).toEqual({ secret: true })
    expect(redactDeep({ pwd: null })).toEqual({ pwd: null })
    // Arrays are recursed into, not key-redacted as a unit.
    expect(redactDeep({ password: ["hunter2", 7] })).toEqual({ password: ["hunter2", 7] })
    expect(redactDeep({ headers: { authorization: "Bearer x", "x-trace": "abc" } })).toEqual({
      headers: { authorization: "Bearer " + R, "x-trace": "abc" },
    })
  })

  test("keys that do not match keep the old behaviour", () => {
    expect(redactDeep({ command: "ls -la", note: "hello" })).toEqual({ command: "ls -la", note: "hello" })
    // `tokens` is excluded by the token(?!s) lookahead, like the assignment rule in redactSecrets.
    expect(redactDeep({ max_tokens: 100, tokens: "abc" })).toEqual({ max_tokens: 100, tokens: "abc" })
    // Non-sensitive string values still go through redactSecrets.
    expect(redactDeep({ command: "echo sk-ant-" + "A".repeat(24) })).toEqual({
      command: "echo " + R,
    })
    // Values that only redactSecrets would catch are still caught under any key.
    expect(redactDeep({ note: "password=hunter2" })).toEqual({ note: "password=" + R })
  })

  test("object keys are still passed through redactSecrets", () => {
    expect(redactDeep({ ["gsk_" + "A".repeat(24)]: true })).toEqual({ [R]: true })
    expect(redactDeep({ nested: { password: "hunter2" } })).toEqual({ nested: { password: R } })
  })
})