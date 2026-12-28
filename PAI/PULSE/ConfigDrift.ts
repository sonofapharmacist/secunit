/**
 * PAI Pulse — warns when PULSE.toml changed after the daemon loaded it.
 *
 * Pulse reads its config only at startup, so an edit does nothing until a restart. On 2026-12-20 the
 * Flash canary crashed on a use case that PULSE.toml had stopped naming two days earlier.
 * Compares contents, not mtime, so a touch or a git checkout of the same file is not drift.
 */

import type { Alert } from "./NotifyChannels"

/** How long an edit must sit before it warns, so edit-then-restart stays silent. */
export const DRIFT_GRACE_MS = 10 * 60_000

export interface DriftCheck {
  /** Contents the daemon started with. */
  loaded: string
  /** Contents on disk now, and when they were written. */
  current: string
  mtimeMs: number
  /** Contents already warned about, so each edit warns once. */
  warned: string | null
  now: number
  platform: string
}

export function driftAlert(c: DriftCheck): Alert | null {
  if (c.current === c.loaded || c.current === c.warned || c.now - c.mtimeMs < DRIFT_GRACE_MS) return null
  const restart = c.platform === "darwin" ? "PAI/PULSE/manage.sh restart" : "systemctl --user restart pai-pulse"
  return {
    title: "Pulse is running an old config",
    message: `PULSE.toml changed after Pulse loaded it, so the edit isn't in effect. To apply it: ${restart}`,
    severity: "P1",
    source: "pulse-config-drift",
    id: "pulse-config-drift",
  }
}
