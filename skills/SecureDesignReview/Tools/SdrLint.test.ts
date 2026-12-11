import { describe, expect, test } from "bun:test"
import { lintReport, vagueClaims } from "./SdrLint"

const finding = (id: string, rank: string, status: string, extra = "", options = "(1) a (2) b") => `
### ${id} [${rank}] Put the export behind the record guard
- **Where:** Export service
- **Threat:** I: any agent can bulk-export customer records
- **Why it matters:** customer PII; disclosure can't be undone
- **Options:** ${options}
- **Status:** ${status}
${extra}`

const report = (findings: string, opts: { status?: string; rests?: string; declined?: string; accepted?: string } = {}) => `# SDR: Billing
**Status:** ${opts.status ?? "in review"}

**Verdict:** I have concerns about the export path and offer recommendations.

## Scope
Billing API and export job.

## Assumptions
A1. Internal network only.

## Security rests on
${opts.rests ?? "- Single auth gateway in front of the API"}

## Findings
${findings}

## Accepted risks
${opts.accepted ?? ""}

## Recommendations Declined
${opts.declined ?? ""}
`

describe("lintReport", () => {
  test("a well-formed report passes", () => {
    const r = lintReport(report(finding("F1", "Must", "agreed")))
    expect(r.errors).toEqual([])
    expect(r.findings.length).toBe(1)
  })

  test("missing verdict and sections are errors", () => {
    const r = lintReport("# SDR\n## Findings\n")
    expect(r.errors.some((e) => e.includes("Verdict"))).toBe(true)
    expect(r.errors.some((e) => e.includes("Scope"))).toBe(true)
  })

  test("zero findings require named protections", () => {
    expect(lintReport(report("", { rests: "" })).errors.some((e) => e.includes("Security rests on"))).toBe(true)
    expect(lintReport(report("")).errors).toEqual([])
  })

  test("bad rank, missing field, and no STRIDE category are each caught", () => {
    const bad = `
### F1 [Critical] Something
- **Where:** API
- **Threat:** bad stuff happens
- **Options:** (1) x (2) y
- **Status:** proposed`
    const e = lintReport(report(bad)).errors.join("\n")
    expect(e).toContain("rank")
    expect(e).toContain("Why it matters")
    expect(e).toContain("STRIDE")
  })

  test("STRIDE accepted as letters or words", () => {
    const words = finding("F1", "Must", "agreed").replace("**Threat:** I:", "**Threat:** Information disclosure via")
    expect(lintReport(report(words)).errors).toEqual([])
    const multi = finding("F1", "Must", "agreed").replace("**Threat:** I:", "**Threat:** T/E:")
    expect(lintReport(report(multi)).errors).toEqual([])
  })

  test("declined finding must appear under Recommendations Declined", () => {
    expect(lintReport(report(finding("F2", "Ought", "declined"))).errors.some((e) => e.includes("Declined"))).toBe(true)
    expect(lintReport(report(finding("F2", "Ought", "declined"), { declined: "- F2: recommended a guard; designer prefers audit only." })).errors).toEqual([])
  })

  test("accepted risk needs a revisit trigger, in findings and in the section", () => {
    expect(lintReport(report(finding("F1", "Should", "accepted-risk"))).errors.some((e) => e.includes("Revisit"))).toBe(true)
    expect(lintReport(report(finding("F1", "Should", "accepted-risk", "Revisit if: moves to shared host"))).errors).toEqual([])
    expect(lintReport(report(finding("F1", "Must", "agreed"), { accepted: "- Plaintext inside VPC: no PII" })).errors.some((e) => e.includes("Revisit"))).toBe(true)
  })

  test("sign-off with open findings is an error; resolved findings sign off cleanly", () => {
    expect(lintReport(report(finding("F1", "Must", "agreed"), { status: "signed off 2026-10-03" })).errors.some((e) => e.includes("signed off"))).toBe(true)
    expect(lintReport(report(finding("F1", "Must", "resolved"), { status: "signed off 2026-10-03" })).errors).toEqual([])
  })

  test("status may carry evidence after a colon (found on the first real SDR)", () => {
    expect(lintReport(report(finding("F1", "Must", "resolved: option 1 (tests ×2)"), { status: "signed off 2026-10-04" })).errors).toEqual([])
    expect(lintReport(report(finding("F1", "Must", "agreed: pending build"), { status: "signed off 2026-10-04" })).errors.some((e) => e.includes("signed off"))).toBe(true)
  })

  test("single-option Must warns but does not fail", () => {
    const r = lintReport(report(finding("F1", "Must", "agreed", "", "(1) add a guard")))
    expect(r.errors).toEqual([])
    expect(r.warnings.some((w) => w.includes("option"))).toBe(true)
  })

  test("Should findings longer than Musts warn about proportion", () => {
    const long = finding("F2", "Should", "proposed", "lorem ".repeat(200))
    const r = lintReport(report(finding("F1", "Must", "agreed") + long))
    expect(r.warnings.some((w) => w.includes("ink"))).toBe(true)
  })
})

describe("vagueClaims", () => {
  test("flags blanket claims and unspecified encryption, passes specific ones", () => {
    const doc = [
      "Customer data is stored securely.",
      "All traffic is encrypted.",
      "Data at rest uses AES-256-GCM with keys in KMS, rotated yearly.",
      "We follow industry-standard practices.",
      "The service returns the invoice total.",
      "Only authorized users can view reports.",
    ].join("\n")
    const lines = vagueClaims(doc).map((h) => h.line)
    expect(lines).toEqual([1, 2, 4, 6])
  })

  test("prose that merely mentions encrypted data is not a claim; specifics on a neighbouring line count", () => {
    expect(vagueClaims("Querying encrypted private data is inherently slow.")).toEqual([])
    expect(vagueClaims("Log storage is encrypted.\nKeys are held in the HSM by the ops team.")).toEqual([])
  })
})
