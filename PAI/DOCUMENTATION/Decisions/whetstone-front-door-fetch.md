---
name: whetstone-front-door-fetch
title: "Whetstone: a jailed, front-door-first page reader for headless agents"
date: 2026-12-03
status: complete
detected: new-subsystem
change: "Adds `whetstone fetch <url>` (repo ~/code/whetstone, launcher PAI/TOOLS/Whetstone.ts): reads one public page as framed, sanitized Markdown with a provenance header, through curl-impersonate pinned to a checked IP, as uid `whetstone` behind nftables. GitHub goes through its API; Reddit is refused; robots.txt is honored for AI-agent groups only."
---

## Decision

Headless agents read public pages with `whetstone fetch <url>` when WebFetch fails or refuses the host. The CLAUDE.md routing row orders them: WebFetch, then Whetstone, then Playwright MCP.

The design reads each site through its front door:

1. **Official API where one exists.** github.com repo, tree and blob URLs are read as source Markdown from api.github.com and raw.githubusercontent.com. An optional token travels to curl on stdin and only to those two hosts.
2. **Reddit is refused** before any network call. Its User Agreement §7 bans scraping, robots.txt is `Disallow: /`, and the Data API takes no new non-moderation apps. The agent is told to ask GP to paste the thread. The Knowledge skill's old `agy -p` route for Reddit is gone.
3. **Everything else** goes through curl-impersonate with Safari's TLS and header profile. That is the layer Phase 0 measured doing real work, without a JS challenge solver, a browser or a crawler User-Agent.
4. **robots.txt counts only where it names AI agents** (`Claude-User`, then `ClaudeBot`). `User-agent: *` targets search crawlers, not one person's reader. An unreachable robots.txt means proceed, labeled `robots: unavailable`.

Its security rests on code rather than on asking the model nicely:

- **Address check on every hop.** Each hop is resolved, checked against the non-public ranges and pinned with `--connect-to`, so DNS rebinding can't swap the address after the check. curl follows no redirects itself and runs with an empty environment and http(s) only.
- **Kernel backstop.** `scripts/install-jail.sh`, run once by GP as root, runs every call as uid `whetstone`. nftables lets that uid reach only DNS and public TCP 80/443. Once the wrapper exists, a sudo failure fails closed.
- **Output treatment.**
  - Hidden text, scripts, comments and page chrome are stripped.
  - Zero-width and bidi characters are scrubbed.
  - Spoofed link labels are annotated.
  - The content sits inside a frame whose delimiter carries a per-run random token, so a page can't forge the end marker.
- **No weakening switch.** No flag or environment variable weakens a check.

## Alternatives Rejected

- **Port sharp-search** (an MCP server with a JS challenge solver, Docker and crawler impersonation). The solver helped only on Reddit, where the Developer Terms forbid it. Crawler-UA impersonation reads 11 more pages by lying about who is asking. An MCP server and Docker add standing surface that a one-shot CLI doesn't need. The v1 ISA is archived as `ISA-v1-sharp-port.md`.
- **Jailed `agy -p` for Reddit and blocked pages.** The jail can't fetch URLs (5/5 refusals, 2026-12-02), and unjailed agy has a recorded fabrication incident.
- **Interceptor for headless reading.** It needs a DISPLAY and GP's logged-in Chrome, which is far more authority than reading a public page needs.
- **Full robots.txt compliance.** GP's call (2026-12-03): this is a personal reader, so `*` groups are out of scope. The cost of honoring the AI-specific groups is measured below rather than guessed.

## Evidence

- **Phase 0 on the 61-page bot-protected set.**
  - Plain curl read 6. Safari headers raised that to 22, and Safari TLS to 30–32.
  - The solver added only Reddit.
  - On a 20-page sample, WebFetch read 2 of 20.
- **The Whetstone bench** (`bench/bench.ts`, 2026-12-03 19:10 UTC):
  - 24 pages read and 4 returned thin.
  - 12 were blocked by the site (403/429).
  - 20 were refused by AI-agent robots rules. Only 6 of those 20 were readable by Safari-TLS curl in Phase 0.
  - 1 was Reddit.
  - **That misses the ISA's success bar (ISC-42: at least 28/61): 24/61, not met.** The cause is the robots policy. Without it the same run reads about 30, in line with Phase 0.
- **Tests and hooks.**
  - 238 tests cover the address and redirect fixtures, robots fixtures and hidden-text stripping. They also check where the GitHub token goes, using a recording stand-in for curl.
  - The SecurityPipeline smoke gives `whetstone fetch` the same verdict as `curl`.
  - The ContentScanner smoke flags injection inside Whetstone's frame.
- **Jail proof.** `scripts/jail-probe.sh` checks nftables counters, tcpdump for SYNs and DNS, and home-directory access. It needs root, so GP runs it.

## Consequences

- The kernel layer exists only after GP runs `sudo bash ~/.claude/PAI/TOOLS/whetstone/scripts/install-jail.sh`. Until then the launcher runs as GP and says so on stderr, following the AgyJail precedent.
- The app copy in `/opt/whetstone` is root-owned, so repo changes need a re-run of the install script to take effect in jail mode.
- Each call appends a log line to `MEMORY/OBSERVABILITY/whetstone.jsonl`: host, route, status, bytes, robots verdict, exit code, duration and whether it ran jailed. The line never holds a path, a query or any content.
- **Launcher environment (fixed 2026-12-04).** Bun auto-loads `.env` from the caller's directory, so a planted file could redirect the repo path, or `PATH` to a fake `sudo`, and receive the GitHub token. The launcher now refuses to start without `--no-env-file` (the `whetstone` shim passes it), calls sudo and bun by absolute path, and starts its child in `/` with a fixed PATH.
- **bunfig.toml preload (fixed 2026-12-08).** `--no-env-file` does not stop Bun from loading `bunfig.toml` from the cwd, and its `preload` scripts run inside the launcher before `main()` (verified on Bun 1.3.13). The shim now does `cd /` and passes `--config=/dev/null`; the launcher refuses to start without both flags. A direct start from a hostile directory still runs the preload before the refusal: the shim is the guard, the refusal keeps callers on it. Same pass landed the caller-supplied `--github-token-stdin` fix (child inherits stdin instead of `ignore`).
- **Invisible-text and IPv6 probe gaps, stale jail (2026-12-08).** `scrub()` now strips the Unicode Tag block (U+E0000–E007F) and the Variation Selectors Supplement; `jail-probe.sh` captures IPv6 SYNs (libpcap `tcp[]` is IPv4-only, so the `::1` check could never fail). Both were findings against the archived v1 spec that also held in live code (whetstone 586c3bb). The installed jail (2026-12-04 06:52) predated the SDR fixes, including the bwrap sandbox, and had no VERSION file, which the launcher read as "not stale"; a missing VERSION now counts as stale. Re-run `sudo bash ~/code/whetstone/scripts/install-jail.sh` to bring the jail current.
- **Optional in public PAI (2026-12-08).** secunit ships the launcher and the skill routing but not the fetcher (Linux x64 only; the jail needs nftables, bwrap, systemd, sudo). With no jail and no repo the launcher exits 6 "not installed" (distinct from 3, which means don't work around); the Knowledge skill and Research WebScraping treat 6 or `command not found` as "use Playwright". Publishing Whetstone as its own repo is a separate, pending decision.
- **Standalone repo mothballed (2026-12-11, later the same day; supersedes the install-tool parts of the next entry).** Whetstone's source now lives in the PAI repo at `PAI/TOOLS/whetstone/` and is edited there; only `vendor/` (curl-impersonate) and test output are gitignored. The standalone repo (`~/code/whetstone`, Forgejo `whetstone`) is frozen at `5758046` with a README pointer, and keeps the history, the SDR (`security-review/`), `bench/` and `probe/`, none of which ship. `WhetstoneInstall.ts` and `RELEASE_COMMIT` are gone: `install-jail.sh` falls back to `git rev-parse`, which now correctly reports the PAI commit. Updating the jail after a src change is still `sudo bash ~/.claude/PAI/TOOLS/whetstone/scripts/install-jail.sh`.
- **One install path (2026-12-11, supersedes the launcher and release.ts parts of the next entry).** Whetstone is installed at `PAI/TOOLS/whetstone/` and nowhere else; the launcher no longer looks for a `~/code/whetstone` checkout. `PAI/TOOLS/WhetstoneInstall.ts --from <checkout>` installs or updates it: it exports the checkout's clean HEAD with `git archive`, leaves out `security-review/`, `bench/` and `probe/`, records `RELEASE_COMMIT`, keeps or downloads the pinned curl-impersonate, and swaps by rename. The install is gitignored in the private repo. `release.ts` ships that installed copy (what runs here is what ships) and only strips `vendor/` and `node_modules/`; no install or no `RELEASE_COMMIT` fails the release unless `SECUNIT_ALLOW_NO_WHETSTONE=1`. The dev repo is now only a source for `WhetstoneInstall.ts`. The jail installs from the installed copy too, and `install-jail.sh` reads `RELEASE_COMMIT` there, since `git` inside `~/.claude` would report the wrong repo.
- **Shipped in public PAI (2026-12-10, superseded in part by the entry above).** `release.ts` exports the whetstone repo's committed HEAD (`git archive`) into `PAI/TOOLS/whetstone/` and writes `RELEASE_COMMIT`. `security-review/`, `bench/` and `probe/` stay home, and a missing or dirty repo fails the release unless `SECUNIT_ALLOW_NO_WHETSTONE=1`. The launcher prefers a `~/code/whetstone` checkout, then the shipped copy; both are fixed paths, not environment. On Linux x86_64, `install.sh` offers to download curl-impersonate (sha256-pinned) and install the shim. `SECUNIT_SKIP_WHETSTONE=1` skips that, and other platforms skip it automatically. The jail stays a manual root step.
- **SDR (2026-12-04, `~/code/whetstone/security-review/SDR-whetstone.md`).** nftables only governs IP, so the jail now also runs inside a bubblewrap sandbox: no `/run`, `/home` or `/var` (no Unix sockets) and its own PID namespace. Network-derived error text is framed, a missing wrapper after install fails closed (exit 5), and a VERSION stamp flags a stale `/opt` copy.
- **ISC-42 rebased (2026-12-04).** The bar is now 24/61 (met). GP left the robots call to the DA, and the AI-agent opt-outs stay honored.
- **Reddit (v1.1, parked).** Revisit only if a Data API request is approved.
- **Robots opt-out cost (open question).** Honoring the AI-agent groups refuses about a third of the bot-protected set and is why ISC-42 is unmet. Whether to keep honoring them is GP's open call, a policy decision, not a code change.

Source ISA: `MEMORY/WORK/20261202-225027_whetstone-hardened-fetch-mcp/ISA.md`.
