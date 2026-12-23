---
name: interceptor-retirement-playwright-default
title: "Retire Interceptor as the default browser verifier; Playwright MCP replaces it"
date: 2026-12-22
status: complete
detected: manual
change: "CLAUDE.md's browser-verification rules now send every web check to Playwright MCP (headless, isolated in-memory profile). Interceptor stays in the repo as an opt-in skill for macOS operators with a display, but no rule makes it mandatory."
---

## Decision

Playwright MCP is PAI's browser verifier on every host. It runs headless with `--isolated`, so each session gets a fresh in-memory profile with no stored sign-ins. Interceptor is no longer mandatory anywhere. The skill stays for operators who want real-Chrome automation on macOS, behind its existing security notes.

The old rules keyed on `DISPLAY`: "Interceptor when a display is available, Playwright MCP when headless." That test was wrong in two ways. WSLg sets `DISPLAY=:0` on a machine with no Interceptor install, so agents were routed to a tool that wasn't there. And the principal runs headless sessions (WSL, a home VM) and has never installed Interceptor on any host, so the "mandatory" tool was mandatory only on paper.

## Alternatives Rejected

- **Keep Interceptor mandatory where a display exists.** That would mean installing an extension with `<all_urls>`, cookies, debugger, history and browsingData permissions into a real Chrome profile, so that a prompt-injected page could act with the principal's signed-in sessions. Verifying a UI change needs none of that authority.
- **Finish the Interceptor hardening first.** The one remaining structural fix (an `options_ui` page to move high-risk permissions to `optional_permissions`, ISC-29 of the hardening ISA) needs a live display to build and test, and the daemon doesn't start on Linux (a top-level `dlopen` of macOS CoreGraphics). That's real work for a tool nobody here runs.
- **Use the Claude desktop app's built-in browser or Claude in Chrome.** Those tools only appear in sessions running inside the desktop app, or in cloud sessions linked to it, not in a CLI session in WSL or on a VM. They're worth revisiting if the principal starts working from the desktop app.

## Evidence

The two ISAs cited below live in private memory and are not included in the public release. The facts this decision depends on are summarized inline.

- `MEMORY/WORK/20260728-interceptor-security-hardening/ISA.md` (closed 2026-09-28, 25/29): added token auth on the daemon socket, a `stop` command, and a documented separate-profile procedure. The broad manifest permissions were kept, and its premise records that the principal runs headless and never drives Interceptor personally. Live testing was blocked by the Linux CoreGraphics crash.
- `MEMORY/WORK/20261024-022143_identity-egress-hardening/ISA.md`, branch B1: the bridge's ambient authority (`interceptor cookies`, `eval`) was flagged and never reviewed. B1 is closed as moot by this decision.
- `Decisions/whetstone-front-door-fetch.md` had already rejected Interceptor for headless page reading, on authority grounds.
- 2026-12-22 install check on a WSL host: no Interceptor checkout, binaries or token directory. `.mcp.json` had an empty `mcpServers`, so Playwright MCP wasn't configured either, and that host had no working browser verifier at all.
- 2026-12-22 smoke test: `@playwright/mcp@0.0.88 --headless --browser chromium --isolated`, started over stdio with `DISPLAY` unset, initialized (25 tools) and loaded `https://example.com` (title "Example Domain").

## Consequences

- Each host registers the server at user scope (`claude mcp add --scope user`), pinned to a version (`@playwright/mcp@0.0.88`) with `--output-dir` pointing outside the working tree. Unpinned `@latest` silently required a newer Chromium build (1259) than the one cached (1217). After a version bump, run `bunx @playwright/mcp@<version> install-browser chrome-for-testing`.
- `--isolated` means no persistent sign-ins. Checking an authenticated page needs a login step in the session, or a deliberate `--user-data-dir` profile scoped to that site. That's a conscious trade: no ambient authority by default.
- Playwright MCP reads pages through the accessibility tree and can take screenshots, but it is CDP-driven and bot-detection sites may block it. That's acceptable for verifying our own work. Reading hostile public pages still goes WebFetch, then Whetstone.
- Not yet updated, and still naming Interceptor: the Algorithm v8.x verification tables (a doctrine change under algorithm-version rules), `PAISystemArchitecture.md`, and the Browser and Webdesign skills. Webdesign genuinely depends on a signed-in claude.ai session, so it stays Interceptor-only until it's redesigned.
