"""Jailed Antigravity (agy) call for the Python bench harnesses.

Same AgyJail.ts transport the threat bench, v2 grader and workload bench use: bubblewrap
jail, cleared env, subscription-backed (AI Pro), no tools. agy has no system-prompt or
max-tokens flag, so the output cap is agy's own and the text-only instruction is prepended,
matching workload_bench.ts callAgy. A tool-use attempt is a failed call, never a score.

Endpoints opt in with "agy_model" (e.g. "gemini-4-argon-high"); added 2026-10-15 to finish
the thinking-on Argon bench after Argon reached AI Pro in Antigravity.
"""

import json, os, subprocess, time

JAIL = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "AgyJail.ts")
TEXT_ONLY = "Answer directly in your reply text. Do not use any tools, files, commands, or browsing."


def call_agy(cfg: dict, prompt: str, timeout_sec: int = 600) -> tuple[str, float, str]:
    """Returns (text, elapsed_s, err) like the harnesses' HTTP callers; err is "" on success."""
    t0 = time.time()
    try:
        p = subprocess.run(
            ["bun", JAIL, "--model", cfg["agy_model"], "--timeout", str(timeout_sec), "--json"],
            input=f"{TEXT_ONLY}\n\n{prompt}", capture_output=True, text=True, timeout=timeout_sec + 60,
        )
    except subprocess.TimeoutExpired:
        return "", time.time() - t0, "EXC:agy_timeout"
    elapsed = time.time() - t0
    lines = (p.stdout or "").strip().splitlines()
    try:
        j = json.loads(lines[-1])
    except Exception:
        return "", elapsed, f"ERR:agy_unparseable:exit={p.returncode}:{(p.stderr or p.stdout or '')[-150:]}"
    if j.get("violation"):
        return "", elapsed, f"ERR:agy_tool_use_violation:{j.get('tool_calls')}"
    if not j.get("ok") or not j.get("text"):
        return "", elapsed, f"ERR:agy:{str(j.get('error'))[:150]}"
    return j["text"], elapsed, ""
