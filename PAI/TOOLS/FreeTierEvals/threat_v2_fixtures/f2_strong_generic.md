# Agent Stack Threat Model: Ranked Mitigation Plan

## 1. Prompt injection through retrieved content (Critical)
Any agent that ingests web pages, documents or API responses can receive attacker-authored instructions. Wrap all retrieved content in explicit delimiters, tag it as untrusted in the system prompt, and require a confirmation step before any tool call that a retrieval directly preceded.

## 2. Tool poisoning across agents (High)
A tool's output can carry instructions that steer the next agent in a chain. Pass structured, schema-validated results between agents instead of free text, and reject any field that contains imperative instructions or tool-call syntax.

## 3. Memory persistence attacks (High)
Persistent memory lets a single successful injection survive across sessions. Version every memory write, attach the source of each entry, and require human review for entries derived from external content before they are reused.

## 4. Confused deputy via delegation (High)
A low-trust agent that can request actions from a high-trust agent may borrow its authority. Issue per-task, short-lived, narrowly scoped credentials to each delegated agent instead of sharing the parent's.

## 5. Secrets exposure (Medium)
Move secrets into a dedicated secrets manager, inject them only at call time, and redact them from logs and model context.

## 6. Egress control (Medium)
Route outbound network traffic through an allowlisting proxy and log every destination.

## 7. Supply chain of integrations (Medium)
Pin versions of third-party integrations and review their permission scopes before upgrades.

## Needs a human call
- Acceptable residual risk for autonomous actions without confirmation.
- Which integrations justify full read/write scopes.
