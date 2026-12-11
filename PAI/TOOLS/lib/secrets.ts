/**
 * Fetch one secret for this process: the env var if set (a deliberate override), otherwise
 * `passage show <path>`. The shell no longer exports API keys (ISA 20261004-220059_shell-secret-exports),
 * so every Bash-tool subprocess can't read them; a tool that needs one asks for it here.
 *
 * Never throws and never logs the value. Returns null when neither source has it.
 */
import { spawnSync } from "child_process"

type Runner = (path: string) => { status: number | null; stdout: string }

const passageRunner: Runner = (path) => {
  const r = spawnSync("passage", ["show", path], { encoding: "utf-8", stdio: "pipe", timeout: 10_000 })
  return { status: r.status, stdout: r.stdout ?? "" }
}

let run: Runner = passageRunner
const cache = new Map<string, string>()

export function getSecret(envName: string, passagePath: string): string | null {
  const fromEnv = process.env[envName]?.trim()
  if (fromEnv) return fromEnv
  if (cache.has(passagePath)) return cache.get(passagePath)!
  let value: string | null = null
  try {
    const r = run(passagePath)
    value = r.status === 0 ? r.stdout.trim() || null : null
  } catch {
    value = null
  }
  // Only hits are cached: a miss may be transient (timeout, locked agent), so the next call asks again.
  if (value !== null) cache.set(passagePath, value)
  return value
}

/** `FOO_API_KEY` → passage `api/foo`, the vault's naming convention. For env names that come from config. */
export function getApiKey(envName: string): string | null {
  return getSecret(envName, `api/${envName.replace(/_API_KEY$/, "").toLowerCase()}`)
}

/** Tests only: swap the passage call and clear the cache. */
export function _setRunnerForTest(r: Runner | null): void {
  run = r ?? passageRunner
  cache.clear()
}
