# PAI Security System v4.1 — Inspector Pipeline

Defense in depth through a composable inspector pipeline, plus a few hooks around it. Inspired by Block Goose's ToolInspector architecture.

> **This file is the single source of truth for how PAI security works.** `Architecture.md` points here. `ThreatModel.md` covers attack chains and residual risk. Everything in this file was checked against `settings.json`, `PATTERNS.yaml` and `hooks/security/` on 2026-10-04, after a security design review. If you change a hook matcher, an inspector or a policy tier, update this file in the same commit.

---

## Architecture

```
 SessionStart ─────► CanarySession   per-session canary token, injected as a prohibition
                     HookCanary      hook/settings files changed vs git HEAD → report
                     SettingsIntegrityCheck  uncommitted changes to security files, API keys in env → warning

 UserPromptSubmit ─► PromptGuard     PromptInspector: injection, exfiltration, evasion (heuristic, can block)

 PreToolUse ───────► SecurityPipeline.hook.ts — InspectorPipeline
   Bash, Read, Write, Edit,            CanaryInspector             canary in any tool argument → deny + P0 page
   MultiEdit, WebFetch, WebSearch,     PatternInspector     (100)  command patterns + path tiers
   outbound connector tools            EgressInspector      (90)   credentials / exfil vectors in Bash
                                       OutboundConnectorInspector (85)  send/share/post via connectors → ask
                                       RulesInspector       (50)   LLM rules (disabled: rules file empty)

 PermissionRequest ► (no hook)       the user answers; SmartApprover is unregistered

 PostToolUse ──────► ContentScanner  InjectionInspector on every tool's output; advisory warning only

 ConfigChange ─────► ConfigAudit     logs settings changes
```

### Pipeline rules

- Inspectors run in priority order. The first `deny` short-circuits.
- `require_approval` results accumulate, and the highest-priority one is returned.
- The pipeline returns `allow` only if every inspector allows.
- **Fail closed.** An inspector that throws yields `require_approval`; it is never skipped, because a skipped layer is indistinguishable from a bypass. Malformed hook input, or an uncaught error in the hook, also yields `ask`.
- **The policy file fails closed.** A missing or unparseable `PATTERNS.yaml` blocks everything.

Results: `deny` → exit 2 (hard block). `require_approval` → `permissionDecision: "ask"`. `alert` → logged, allowed. `allow` → silent.

---

## Inspectors

### CanaryInspector
- At session start, `CanarySession` writes a random per-session token and tells the model never to emit it.
- On every PreToolUse call, CanaryInspector checks the JSON of the tool input for that token.
- A hit hard-blocks the call, logs an `injection` event and sends a P0 notification. The token can only appear in a tool call if something got the model to repeat injected content.

### PatternInspector (100)
Driven by `USER/SECURITY/PATTERNS.yaml`.
- **Bash commands:** trusted → blocked → alert → allow. Env-var prefixes are stripped first. Absolute, home-rooted and common relative path arguments are checked against the path tiers. A command that names a `readOnly` or `confirmWrite` path is allowed only if every pipe segment is a known read-only command (`cat`, `grep`, `git diff`, …) and nothing redirects into a file; otherwise it is denied (`readOnly`) or needs approval (`confirmWrite`). Symlinks are resolved, so a link elsewhere cannot stand in for a protected path.
- **File paths** (Read/Write/Edit/MultiEdit): zeroAccess → alertAccess → confirmAccess → readOnly → confirmWrite → noDelete → allow.

### EgressInspector (90)
- **Bash, deny:** credential patterns (`sk_live_`, `sk-ant-`, `PRIVATE KEY`, …) combined with outbound tools; piping into a shell.
- **Bash, alert:** HTTP POST, netcat or socat, env dumps, inline interpreters.
- **Write, Edit and MultiEdit, deny:** content that matches a credential pattern. The one exception is a file listed under `credentialFixtures` in the policy, which raises an alert instead (see [Allowing fake credentials in tests](#allowing-fake-credentials-in-tests)).

### OutboundConnectorInspector (85)
- Covers connector tools that send, share, post or change something outside this machine: Gmail send/reply/forward/trash, Drive share/create/update/copy/trash, Calendar create/update/delete/respond, chat-bridge `messages_send` and `permissions_respond`.
- Each call is logged as a `confirm` event (tool name and argument keys only, never values) and returns `require_approval`.
- This is the second gate. The first is `permissions.ask` in `settings.json`, which outranks any `allow` wildcard.
- Read-only connector tools and drafts are not gated.

### RulesInspector (50) — disabled
Would send the tool call plus `SECURITY_RULES.md` to a fast model for a BLOCK/ALLOW verdict. The rules file is empty, so it costs nothing. The code is kept for future custom rules.

### PromptInspector (UserPromptSubmit, via PromptGuard)
- Covers injection (instruction overrides, role reassignment, system impersonation), two-phase exfiltration intent (a sensitive reference *and* outbound intent), evasion (base64, hex) and attempts to disable security.
- Heuristic only, with no model call. Block-severity patterns return `deny`; warn-severity patterns return `alert`.

### InjectionInspector (PostToolUse, via ContentScanner)
Scans the output of every tool, MCP connectors included, for instruction overrides, impersonation, hidden instructions and urgency manipulation. PostToolUse cannot block, so it adds a warning to the context and logs the detection.

---

## SmartApprover (unregistered 2026-12-24)

Not wired in `settings.json`. Once it could read live input, it approved far too much: any Bash command that mentions `~/.claude/`, commands that start like a read but write (`echo x > file`, `find … -delete`), and edits to `settings.json`. Its cache matches on the first 100 characters. Don't re-register it without stricter rules and tests for those cases. How it works:

1. **Trusted workspace** (`~/.claude/`, `~/Projects/`, `~/LocalProjects/`): auto-approve, with no model call.
2. **Other paths:** Haiku classifies the operation as read or write. Reads are auto-approved; writes go to the user. Classifications are cached.

It runs only when Claude Code would otherwise ask, so it can't undo a PreToolUse `deny`. Whether it can answer a PreToolUse `ask` is untested.

---

## Hook wiring (`settings.json`)

| Event | Matcher | Hook |
|---|---|---|
| SessionStart | `*` | `SettingsIntegrityCheck`, `CanarySession`, `HookCanary` (among others) |
| UserPromptSubmit | `*` | `PromptGuard.hook.ts` |
| PreToolUse | Bash, Read, Write, Edit, MultiEdit, WebFetch, WebSearch | `SecurityPipeline.hook.ts` |
| PreToolUse | outbound connector tools (explicit list) | `SecurityPipeline.hook.ts` |
| PreToolUse | Skill, Agent | Pulse `/hooks/skill-guard`, `/hooks/agent-guard` (routing aids; fail-open, not security controls) |
| PostToolUse | WebFetch, WebSearch (sync); every other tool (async) | `ContentScanner.hook.ts` |
| ConfigChange | `*` | `ConfigAudit.hook.ts` |

**Connector permissions:** read-only connector tools are listed one by one in `permissions.allow`. Outbound tools are listed in `permissions.ask`. Don't put connector wildcards (`mcp__<server>__*`) in `allow`.

**Unattended jobs:** Pulse `type = "claude"` jobs launch with `--tools ''`, `--strict-mcp-config` and an empty MCP config, plus `ENABLE_CLAUDEAI_MCP_SERVERS=false` (`PAI/PULSE/claude-job.ts`). With nobody present to answer an approval prompt, they get no connectors at all.

---

## Policy files and how they change

| File | Purpose |
|---|---|
| `USER/SECURITY/PATTERNS.yaml` | Command patterns and path tiers |
| `USER/SECURITY/SECURITY_RULES.md` | Natural-language rules for RulesInspector (empty) |

**{{PRINCIPAL_NAME}} is the only one who changes security policy.**
- The policy files, every file under `hooks/security/`, the security hooks themselves and `MEMORY/SECURITY/**` are `readOnly`. PatternInspector enforces this for file tools and for Bash commands that name these paths (read-only command allowlist, symlinks resolved). Shell obfuscation can still evade the Bash check, and SettingsIntegrityCheck is the backstop.
- `settings.json` and `settings.local.json` are `confirmWrite`.
- Changes are made by hand and committed through git.
- There is deliberately **no HTTP write path**. The Pulse dashboard's security page is read-only, and the POST routes for patterns and rules were removed in v4.1.

**Tamper visibility:**
- `SettingsIntegrityCheck` lists uncommitted changes to `settings.json`, `hooks/security/`, `hooks/*.hook.ts` and `USER/SECURITY/` at every session start.
- `HookCanary` compares hook files against git HEAD.
- The nightly auto-commit excludes those same paths, so an unreviewed change stays visible until {{PRINCIPAL_NAME}} commits it.

### Allowing fake credentials in tests

A secret scanner or log scrubber needs key-shaped fakes in its tests, and EgressInspector blocks writing them. To allow it for one project:

1. **Check that you need it.** If the test doesn't depend on the key's format, use a value that doesn't look like a key.
2. **Pick the narrowest path:** a test folder or a single file. Never use real credentials there, not even expired ones.
3. **Add an entry** to `USER/SECURITY/PATTERNS.yaml`. Do it yourself, in your own editor: the file is `readOnly` to the assistant, which can only suggest the text.

   ```yaml
   credentialFixtures:
     - path: ~/code/my-scanner/tests/**
       reason: Fake keys for the scanner's tests
   ```

4. **Start a new session.** The policy file is hashed at session start, so in a session that is already open every checked tool call asks for approval after the change.
5. **Check both sides.** Ask the assistant to write a fake key inside the path (it should work) and one outside it (it should be blocked).
6. **Commit the change** so SettingsIntegrityCheck stops reporting it. Remove the entry when the work is done.

What an entry does and doesn't do:

- It covers Write, Edit and MultiEdit only. Bash commands that carry a credential pattern can still be blocked, so create these files with the file tools.
- Each use is logged as an `alert` event with the entry's reason.
- The path is matched where the write really lands, with symlinks resolved. If your project folder is itself a symlink, list the real location.
- An entry is ignored if it has no reason, or if it doesn't name at least two folders below home (three from the root elsewhere) before any wildcard. `~/code/**` does nothing.
- It lifts only this check. The path tiers (`zeroAccess`, `readOnly`, …) still apply.

**Changing the hooks themselves** works the same way: the assistant proposes a patch and tests it on a copy, and you review it, apply it with `git apply` and commit it. Moving the security files from `readOnly` to `confirmWrite` would be more convenient, but then a single approval given without reading could switch the protection off.

**Credentials in the environment:** the shell exports no API keys, because every Bash-tool subprocess inherits the session's environment. A tool fetches the one key it needs from passage at call time (`PAI/TOOLS/lib/secrets.ts`: env override first, then `passage show api/<name>`). `SettingsIntegrityCheck` warns at session start if any `*_API_KEY`/`*_TOKEN` is in the environment, exempting Claude Code's own `CLAUDE_CODE_*` tokens and the Anthropic credential a backend wrapper sets with `ANTHROPIC_BASE_URL`.

---

## Audit trail

Every security event is written to `MEMORY/SECURITY/YYYY/MM/security-{eventType}-{summary}-{timestamp}.jsonl`. Each file holds one event with: timestamp, sessionId, eventType (`block`, `confirm`, `alert`, `allow`, `injection` or `exfiltration`), inspector, tool, target, reason and actionTaken.

**Who reads the log:**
- Canary trips page as P0.
- The nightly brief counts events by type.

The log is `readOnly` to file tools, so new events can be added but existing ones can't be edited.

---

## Limitations

| Limitation | Why |
|---|---|
| PostToolUse can't block | Content is already in context. ContentScanner can only warn. |
| One call at a time | Multi-step attacks spread over several individually-safe calls are invisible to the pipeline. |
| Regex is incomplete | Shell obfuscation (variable expansion, eval, encoding) can evade patterns. |
| Bash egress is pattern-checked, not gated | A steered agent can still reach the network through Bash in ways EgressInspector only alerts on. |
| Browser automation is an outbound channel | Navigating to an attacker URL can carry data in the URL. |
| Same-user code is out of scope | Anything already running as this user can edit files outside the hooks' view. |

---

## Interpretation rules of thumb

### Residual `voice_id` strings are NOT secrets

PAI removed its text-to-speech integration on 2026-08-08. Leftover `voice_id` strings in old skills, configs or archived docs are inert public identifiers, not credentials. Never flag them as P0 credential leaks. At most they're dead-config cleanup.
