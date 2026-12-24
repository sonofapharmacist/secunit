# Security gates treat missing input as a failure

- **Status:** Accepted
- **Date:** 2026-12-24
- **Scope:** `hooks/SecurityPipeline.hook.ts`, `hooks/PromptGuard.hook.ts`, `hooks/ContentScanner.hook.ts`, `hooks/SmartApprover.hook.ts`, and every other hook that reads stdin

## Context

Claude Code connects a hook's stdin to a Unix socket. On Linux a socket can't be opened by path, so `readFileSync('/dev/stdin')` threw on every live call. The rule at the time was "stdin unavailable means allow", so the four security hooks exited quietly and checked nothing. Every hook test used a pipe, where the path works, so the suite stayed green.

## Decision

- Hooks read stdin with `await Bun.stdin.text()`, never by path.
- Unreadable, empty and unparseable stdin are all failures for a security gate. SecurityPipeline asks. PromptGuard and ContentScanner add a visible warning. Closed and empty stdin look the same to a hook, so one rule covers both.
- SmartApprover still exits quietly, because then the user gets the normal permission prompt.
- `hooks/__tests__/socket-stdin.contract.test.ts` runs hooks over a real socketpair and fails if any hook opens stdin by path.

## Consequences

- If Claude Code changes how it delivers input again, users see a prompt on every call instead of silence. That is noisy on purpose.
- The gates now act on real work, so users meet blocks and prompts they haven't seen before. Commands that only mention a protected path can be blocked too.
- A hook isn't verified until it has acted on a live call or been tested over a socket.

## Alternatives considered

- **Fix the read and keep "read failure means allow".** Rejected: that rule is what hid the bug.
- **Block outright when there is no input.** Rejected: a delivery change upstream would lock users out. Asking keeps them in control.
