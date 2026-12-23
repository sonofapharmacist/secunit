# Whetstone

Read one public web page as clean, framed Markdown, from a headless host, without a browser.

```
whetstone fetch <url> [--max-chars N] [--out NAME] [--github-token-stdin]
```

The output is a provenance header followed by the page text. The header gives the URL, final URL, status, route, UTC time, sha256, bytes and robots verdict. The page text sits inside a `<<<WHETSTONE UNTRUSTED CONTENT <token>>>>` frame whose token changes every run.

Exit codes: 0 page · 2 usage · 3 refused by policy · 4 fetch failed.

## What it does

- **GitHub:** repo, tree and blob URLs are read as source from the GitHub API and raw.githubusercontent.com.
- **Reddit:** refused before any network call. Ask a person to paste the thread.
- **Everything else:** fetched with curl-impersonate (Safari TLS and headers), then converted to Markdown with Bun's HTMLRewriter. Scripts, styles, comments, page chrome and hidden text are removed, and invisible characters are scrubbed. Hidden-text removal is best-effort (inline `hidden`, `aria-hidden`, `display:none`, `visibility:hidden`, `font-size:0`); text hidden by stylesheets or positioning gets through. The frame is the boundary, not the stripping.
- **robots.txt:** only groups naming AI agents (`Claude-User`, then `ClaudeBot`) are honored. An unreachable robots.txt means proceed, and the header says `robots: unavailable`.

## Security

- **Address check, every hop.** Each redirect hop is parsed, checked and resolved. curl is pinned to the checked IP with `--connect-to`, follows no redirects itself, and runs with an empty environment.
- **Allowed targets.** Only public addresses, ports 80/443 and http(s) are fetched. A body is capped at 2 MB, and the whole fetch has 30 s.
- **Kernel jail (optional, recommended).** `sudo bash scripts/install-jail.sh` runs every call as uid `whetstone`, which nftables lets reach only DNS and public TCP 80/443, inside a bubblewrap sandbox with no `/run`, `/home` or `/var` (so no Unix sockets) and its own PID namespace. `sudo bash scripts/jail-probe.sh` proves it. Re-run the install after changing `src/` or `scripts/sandbox.sh`: while the jail's copy is stale the launcher refuses to fetch (exit 5). `whetstone jail-status` checks without fetching: exit 0 when the jail is current or not installed, 5 when it's stale or broken.
- **Errors stay framed.** Anything the network supplied in an error (a redirect target, a host, a robots rule, a content type) is printed inside an `UNTRUSTED DETAIL` frame, never inline.
- **No weakening switch.** No flag or environment variable weakens a check.

## Setup

Whetstone lives at `~/.claude/PAI/TOOLS/whetstone/`, where the PAI launcher (`PAI/TOOLS/Whetstone.ts`) runs it; PAI's `install.sh` offers the first and last-but-one steps below. From that folder:

```
bun run install-curl                  # pinned curl-impersonate, sha256-verified, into vendor/
bun test                              # local fixtures and a stand-in curl; no network
bun src/cli.ts fetch https://example.org/
sudo bash scripts/install-jail.sh     # kernel jail; ends by running jail-probe.sh
bash scripts/install-shim.sh          # `whetstone` on PATH via the PAI launcher (not sudo)
whetstone fetch https://example.org/  # log line in MEMORY/OBSERVABILITY/whetstone.jsonl should say "jailed":true
```

Don't use `bun link`: it puts `src/cli.ts` on PATH directly, which runs as you, outside the jail, with no log. The shim runs `~/.claude/PAI/TOOLS/Whetstone.ts`, which switches the jail on, and starts it from `/` with `--no-env-file --config=/dev/null`, as the launcher requires. `jail-probe.sh` skips its two packet-capture checks without tcpdump (`apt install tcpdump`, then re-run it).

