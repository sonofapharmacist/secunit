---
name: credential-fixtures-policy-list
title: "Fake credentials in tests are allowed by a policy list, not by code"
date: 2026-12-24
status: complete
detected: manual
change: "EgressInspector reads `credentialFixtures` from PATTERNS.yaml: Write/Edit/MultiEdit of key-shaped content to a listed path raises an alert instead of a deny. The list is empty by default."
---

## Decision

The credential-write block has one exception, a list of paths in the private policy file. The code that reads the list ships publicly; the paths never do. An unusable or missing list means no exception.

## Alternatives Rejected

- **Hardcode the project's path in the inspector.** `hooks/` is copied into the public release, so a private path would ship with it, and each new project would need a code change.
- **Build the fakes from pieces, or write them through Bash.** Both slip past the check instead of changing the rule, and leave nothing in the audit log.
- **Let the assistant edit the policy with approval (`confirmWrite`).** One approval given without reading could switch the protection off.

## Evidence

A credential scrubber's regression tests were blocked while its private-key and vendor-token redaction had known gaps. The fix could not be tested without key-shaped input.

## Consequences

- `hooks/__tests__/credential-fixtures.test.ts` covers the deny default, path escapes, symlinks, broad entries and the Bash check.
- A real credential written to a listed path is no longer blocked, only logged. Keep the list short and the paths narrow.
