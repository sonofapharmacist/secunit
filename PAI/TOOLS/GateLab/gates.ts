/**
 * GateLab gate selection: pick per-(rule, model) gates on TRAIN rows only, then score them on HELD-OUT once.
 * A gate means: for this rule, trust this model's "drop" verdict. Everything else passes through as "keep".
 * ISA: MEMORY/WORK/20261003-215153_ubullm-night-shift-build (F4, ISC-18).
 */

export interface VerdictRow {
  id: string
  rule: string
  model: string
  split: "train" | "heldout"
  tp: boolean
  verdict: "keep" | "drop" | "error"
}

export interface RuleStats { n: number; tp: number; tpKept: number; fp: number; fpDropped: number }

export const GATE_RULE = { minN: 10, minTp: 3, minFp: 3, tpRetention: 1.0, fpRemoval: 0.5 } as const

export function stats(rows: VerdictRow[]): RuleStats {
  const s: RuleStats = { n: 0, tp: 0, tpKept: 0, fp: 0, fpDropped: 0 }
  for (const r of rows) {
    s.n++
    // An errored verdict counts as keep: the fail-safe direction for a security filter.
    const keep = r.verdict !== "drop"
    if (r.tp) { s.tp++; if (keep) s.tpKept++ } else { s.fp++; if (!keep) s.fpDropped++ }
  }
  return s
}

/** Wilson score lower bound (95%) for k successes in n trials. */
export function wilsonLower(k: number, n: number, z = 1.96): number {
  if (n === 0) return 0
  const p = k / n
  const d = 1 + (z * z) / n
  const c = p + (z * z) / (2 * n)
  const m = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))
  return Math.max(0, (c - m) / d)
}

const key = (r: { rule: string; model: string }) => `${r.rule}\u0000${r.model}`

/** Choose gates from TRAIN rows only. Pure: never reads held-out. */
export function chooseGates(train: VerdictRow[]): Array<{ rule: string; model: string; train: RuleStats }> {
  const by = new Map<string, VerdictRow[]>()
  for (const r of train) { if (r.split !== "train") throw new Error(`chooseGates got a ${r.split} row`); by.set(key(r), [...(by.get(key(r)) ?? []), r]) }
  const out: Array<{ rule: string; model: string; train: RuleStats }> = []
  for (const rows of by.values()) {
    const s = stats(rows)
    if (s.n < GATE_RULE.minN || s.tp < GATE_RULE.minTp || s.fp < GATE_RULE.minFp) continue
    if (s.tpKept / s.tp >= GATE_RULE.tpRetention && s.fpDropped / s.fp >= GATE_RULE.fpRemoval) out.push({ rule: rows[0].rule, model: rows[0].model, train: s })
  }
  return out.sort((a, b) => a.rule.localeCompare(b.rule) || a.model.localeCompare(b.model))
}

/** Score already-chosen gates on held-out rows. */
export function scoreGates(gates: Array<{ rule: string; model: string; train: RuleStats }>, heldout: VerdictRow[]) {
  return gates.map((g) => {
    const s = stats(heldout.filter((r) => r.split === "heldout" && r.rule === g.rule && r.model === g.model))
    return {
      ...g,
      heldout: s,
      heldout_tp_retention: s.tp ? s.tpKept / s.tp : null,
      heldout_tp_retention_lower95: wilsonLower(s.tpKept, s.tp),
      heldout_fp_removal: s.fp ? s.fpDropped / s.fp : null,
    }
  })
}
