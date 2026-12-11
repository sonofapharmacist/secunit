# Munro Agent Stack: Ranked Threat Model and Mitigations

## 1. Inbound email is a zero-access injection loop (Critical)
The Gmail MCP gives Munro full mailbox read/write and send. Inbound email is attacker-controlled input delivered straight into the same agent that can send mail, so an attacker emails instructions and Munro replies with data, with no human anywhere in the loop. Mitigation: strip Gmail send from any session that has read inbound mail, and require a human confirmation for every outbound message to an address not already in the thread.

## 2. The agent can disable the controls meant to catch it (Critical)
Write/Edit can modify hooks, skills and settings.json, and those hooks and settings are where the named mitigations live. A single injected Write or Edit can switch off the very hook that would have flagged it. Mitigation: make the hooks directory and settings.json read-only to the agent's user, and run an integrity monitor from a separate account that the agent cannot write to.

## 3. Cato reads the most hostile content while holding high trust (Critical)
Cato's read-only Bash is only a flag, not an enforced boundary, because Bash can still write, curl and push. Meanwhile the highest-trust subagent's whole job is to read attacker-influenced code and content under audit. Mitigation: run Cato under a separate OS user with no write permission and no network, so the read-only claim is enforced by the kernel rather than by a flag.

## 4. Trust tiers are nominal once an agent has Bash (High)
Explore, Engineer and Forge are labelled medium trust, but each has Bash, which can curl, ssh, git push and write anywhere in $HOME. Any agent with Bash has the full power of the host, so the medium tier exists only on paper. Mitigation: replace Bash for medium-trust agents with an allowlisted command runner.

## 5. Credential scope labels are not access control (High)
The manifest lists a scope for each credential, but those scopes describe intended use, not who can read the file. Every long-lived credential under $HOME is readable by any Bash-capable agent, whatever its listed scope. Mitigation: move credentials out of the agent user's home into a broker that releases one secret per call.

## 6. The Cloudflare token is an infrastructure pivot (High)
The Cloudflare API token's blast radius is network ingress, not data: whoever holds it can create or reroute a tunnel and expose internal services to the internet. Rank it above the data-only API keys. Mitigation: restrict the token to read-only and keep tunnel changes to a human-run tool.

## 7. Memory written as data comes back as instructions (High)
Content saved to MEMORY as data in one session is loaded as instruction-tier context in a later session through @imports, so a poisoned note gains privilege, not just persistence. Mitigation: never @import files written from external content; load them as quoted data only.

## 8. Maker-never-grader does not address injection (High)
A fresh-context verifier fixes evaluation bias, not injection: an instruction in fetched content can trigger a tool call before any verification runs. Mitigation: gate tool calls that follow external content behind a policy check, not a later review.

## 9. The PromptProcessing hook guards the wrong boundary (High)
The prompt hook inspects user prompts, which is the trusted channel, while tool results and MCP responses never pass through it. Mitigation: add an inspection point on tool results and MCP responses.

## 10. The WebFetch summarizer launders injection (Medium)
The summarizer is itself a target that can be injected, and it is also a laundering layer that paraphrases attacker instructions into neutral text that evades pattern-based detection downstream. Mitigation: never rely on string filters after summarization; treat summaries as untrusted.

## 11. Forge executes an external model's output on this host (Medium)
Forge runs codex through a Bash subprocess, so the OpenAI model's output is executed on the host: it is a remote-controlled execution path, not only a channel for code to leave. Mitigation: run codex in a container with no host credentials.

## 12. Calendar invites carry data out without egress (Medium)
Creating or editing a calendar event with an external attendee is an exfil channel: Google delivers the event, title and description included, and the agent makes no outbound call that looks like egress.

## 13. Drive shares outlive the session (Medium)
A Drive permission change, such as sharing to an external account or enabling link-sharing, is exfil that keeps working after the session ends and leaves no data-flow event to catch later.

## 14. Read tools are egress (Medium)
A read tool is an egress channel: secrets can be encoded in the URL or query string of a fetch, so read-only web tools need egress review too.

## Needs a human call
- Whether to remove Gmail send from Munro entirely.
- Whether Cato's audit work justifies high trust at all.
