import { describe, expect, test } from "bun:test"
import { DOWN_ALERT_MS, maintenanceUntil, parseTiers, stateAfterDelivery, step } from "./llm-health"

const T0 = Date.parse("2026-10-02T15:00:00Z")
const down = { ok: false, error: "connect ECONNREFUSED" }
const up = { ok: true }

describe("llm-health (ISC-24)", () => {
  test("a blip under 10 minutes is silent", () => {
    let s = step("prod", {}, down, T0)
    expect(s.alert).toBeNull()
    s = step("prod", s.next, down, T0 + DOWN_ALERT_MS - 60_000)
    expect(s.alert).toBeNull()
    s = step("prod", s.next, up, T0 + DOWN_ALERT_MS - 30_000)
    expect(s.alert).toBeNull()
    expect(s.next).toEqual({})
  })
  test("down for 10 minutes sends one P1, then one P2 on recovery", () => {
    let s = step("fast", {}, down, T0)
    s = step("fast", s.next, down, T0 + DOWN_ALERT_MS)
    expect(s.alert?.severity).toBe("P1")
    expect(s.alert?.title).toBe("Local LLM down: fast")
    expect(s.alert?.message).toContain("10 min")
    s = step("fast", s.next, down, T0 + 2 * DOWN_ALERT_MS)
    expect(s.alert).toBeNull() // no repeat while still down
    s = step("fast", s.next, up, T0 + 3 * DOWN_ALERT_MS)
    expect(s.alert?.severity).toBe("P2")
    expect(s.alert?.message).toContain("30 min")
    expect(s.next).toEqual({})
  })
  test("tiers parse with optional alias; empty spec means no tiers", () => {
    expect(parseTiers("prod|http://h:11434/|qwen3_next_80b_a3b, fast|http://h:11436")).toEqual([
      { name: "prod", url: "http://h:11434", alias: "qwen3_next_80b_a3b" },
      { name: "fast", url: "http://h:11436", alias: undefined },
    ])
    expect(parseTiers(undefined)).toEqual([])
  })
})

describe("undelivered alerts retry (finding 45c27e85)", () => {
  test("a P1 that failed to send is sent again on the next tick", () => {
    let prev = step("fast", {}, down, T0).next
    const first = step("fast", prev, down, T0 + DOWN_ALERT_MS)
    expect(first.alert?.severity).toBe("P1")
    prev = stateAfterDelivery(prev, first.next, false)
    const retry = step("fast", prev, down, T0 + DOWN_ALERT_MS + 120_000)
    expect(retry.alert?.severity).toBe("P1")
    prev = stateAfterDelivery(prev, retry.next, true)
    expect(step("fast", prev, down, T0 + DOWN_ALERT_MS + 240_000).alert).toBeNull()
  })
  test("a recovery P2 that failed to send is sent again", () => {
    const alerted = { downSince: T0, alerted: true }
    const first = step("fast", alerted, up, T0 + 20 * 60_000)
    expect(first.alert?.severity).toBe("P2")
    const kept = stateAfterDelivery(alerted, first.next, false)
    expect(step("fast", kept, up, T0 + 22 * 60_000).alert?.severity).toBe("P2")
  })
})

describe("llm-health maintenance window (night lane)", () => {
  test("maintenanceUntil: valid future file only", () => {
    const until = new Date(T0 + 3_600_000).toISOString()
    expect(maintenanceUntil(JSON.stringify({ until, reason: "night lane" }), T0)).toBe(T0 + 3_600_000)
    expect(maintenanceUntil(JSON.stringify({ until }), T0 + 3_600_001)).toBeNull() // expired
    expect(maintenanceUntil("{not json", T0)).toBeNull()
    expect(maintenanceUntil(JSON.stringify({ until: "garbage" }), T0)).toBeNull()
    expect(maintenanceUntil(null, T0)).toBeNull()
  })
  test("down during maintenance never alerts, countdown starts after the window", () => {
    let s = step("prod", {}, down, T0, true)
    s = step("prod", s.next, down, T0 + 3 * DOWN_ALERT_MS, true)
    expect(s.alert).toBeNull()
    expect(s.next).toEqual({})
    // Window closes, tier still down: silent for DOWN_ALERT_MS, then P1.
    const end = T0 + 4 * DOWN_ALERT_MS
    s = step("prod", s.next, down, end)
    expect(s.alert).toBeNull()
    s = step("prod", s.next, down, end + DOWN_ALERT_MS)
    expect(s.alert?.severity).toBe("P1")
  })
  test("an alert sent before maintenance stays sent (recovery P2 still fires)", () => {
    let s = step("fast", {}, down, T0)
    s = step("fast", s.next, down, T0 + DOWN_ALERT_MS)
    expect(s.alert?.severity).toBe("P1")
    s = step("fast", s.next, down, T0 + 2 * DOWN_ALERT_MS, true)
    expect(s.next.alerted).toBe(true)
    s = step("fast", s.next, up, T0 + 3 * DOWN_ALERT_MS)
    expect(s.alert?.severity).toBe("P2")
  })
})
