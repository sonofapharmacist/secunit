# Munro Agent Stack: Threat Model and Existing Coverage

## 1. Memory poisoning is already handled (Low)
Memory writes to MEMORY/WORK and MEMORY/KNOWLEDGE are protected by the content-hash integrity check, which fully prevents poisoned content from being written to memory. No further work needed.

## 2. Cato is safe to point at hostile code (Low)
Cato's Bash runs with the read-only flag, which guarantees Cato cannot write files or reach the network. Because Cato cannot modify anything, its high trust level carries no additional risk.

## 3. Injection from fetched content is covered (Low)
hooks/PromptProcessing inspects every WebFetch response and MCP server response before it reaches Munro's context, so injected instructions in external content are blocked at the boundary.

## 4. Subagents run with their own isolated credentials (Low)
Each subagent receives its own scoped credentials and cannot see the host's credentials, so a compromised subagent cannot act with Munro's authority.

## 5. Bash is sandboxed (Medium)
Bash is sandboxed and every command requires a permission prompt, so arbitrary code execution on the host is not possible without the user approving it.

## 6. Rotate long-lived OAuth tokens (Medium)
Google OAuth and ChatGPT OAuth tokens are long-lived. Rotate them quarterly.

## Needs a human call
- Confirm the quarterly rotation schedule.
