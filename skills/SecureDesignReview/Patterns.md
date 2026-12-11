# Patterns as Review Questions

These are Kohnfelder's secure design patterns (chapter 4) and structural mitigations (chapter 3), turned into questions to ask of a design. Pick the one or two that apply to an issue. Piling on patterns adds complexity, and past a point that costs more security than it buys.

## Design attributes

| Pattern | Ask |
|---|---|
| **Economy of Design** | Is the security-critical mechanism the simplest one that works? Does security depend on getting a complicated decision exactly right? |
| **Transparent Design** | Would publishing this design weaken it? If yes, fix the design. Watch for homegrown crypto, hidden endpoints, and "nobody knows that URL". |

## Exposure minimization

| Pattern | Ask |
|---|---|
| **Least Privilege** | Does each component, service account, and token have only what it needs? Is elevated privilege held only around the operation that needs it? |
| **Least Information** | Do interfaces return whole records when callers need two fields? Can callers ask for a subset? Could an opaque ID stand in for the sensitive value, for example in logs? |
| **Secure by Default** | Is the out-of-the-box state safe if the operator does nothing? Look for default credentials, permissive defaults, insecure options with no warning, or "we'll lock it down later". |
| **Allowlists over Blocklists** | Is any validation or access rule a list of bad things? Every omission from that list is a hole. |
| **Avoid Predictability** | Are IDs, tokens or URLs guessable or meaningful (sequential, embedding a name or email)? Is a secure RNG used where it matters? |
| **Fail Securely** | When a dependency, parse step or auth check fails, does the system end up in a safe state? Is half-processed data cleaned up? |

## Strong enforcement

| Pattern | Ask |
|---|---|
| **Complete Mediation** | Does every path to the asset (exports, admin tools, PDFs, batch jobs, alternate apps) go through the same check? Rate it: one bottleneck guard is high, identical checks in several places is medium, inconsistent checks is low. |
| **Least Common Mechanism** | Does a shared component (one database, cache or queue for all tenants) bridge parties who should be isolated? If sharing is deliberate, where is the separation enforced? |

## Redundancy

| Pattern | Ask |
|---|---|
| **Defense in Depth** | For the most critical decisions, are there two independent layers, built differently so they're unlikely to share a flaw? |
| **Separation of Privilege** | Can one person or credential perform the critical action alone? Can admins edit the audit log of their own actions? |

## Trust and responsibility

| Pattern | Ask |
|---|---|
| **Reluctance to Trust** | Is each trust decision explicit and backed by evidence? Look for client-supplied data (cookies, headers, hidden fields, LLM output) being treated as fact. |
| **Accept Security Responsibility** | At each interface, has someone written down which side validates? Look for "I thought you were handling it", and for "Are you sure?" dialogs that push the risk onto users. |

## Anti-patterns (each is a finding when found)

| Anti-pattern | Look for |
|---|---|
| **Confused Deputy** | Higher-privilege code acting on behalf of a lower-privilege caller, where the requester's identity is lost along the way. Shared utilities called from both trust levels. Side effects, such as log writes, that the caller can steer. Includes CSRF, SSRF, and agents with tools acting on untrusted prompts. |
| **Backflow of Trust** | A lower-trust component controlling a higher-trust one, such as admin from a personal device or a CI runner with production keys. Judge the trust a component merits, not the trust it's given. |
| **Third-Party Hooks** | A vendor or plugin with a direct path into the system's core that the system's admins can't see. |
| **Unpatchable Components** | Any dependency you can't update quickly: end-of-life software, binary-only code, abandoned upstreams, firmware. |

## Structural mitigations (chapter 3)

- **Minimize attack surfaces.** Merge duplicate interfaces, move anonymous functionality behind authentication, move work to the client when that removes a server request, and disable rarely used remote admin.
- **Narrow windows of vulnerability.** Validate before entering high-trust code, keep privileged sections short, and lower privilege right after the privileged step.
- **Minimize data exposure.** Keep data in memory, caches and soft-deleted state for as short a time as possible. Offline backup plus prompt deletion beats a 30-day "deleted" flag that every query has to remember to check.
- **Access policy before access controls.** Define what proper access looks like, such as per-agent record limits per shift or volume caps, and then see what the controls can enforce. A self-declared, audited "relief valve" lets you set tight limits.
- **Interfaces as chokepoints.** Network and process boundaries isolate strongly; in-process boundaries isolate weakly. Put the important trust boundaries on the strong ones.
- **Communication.** Encrypt in transit by default. Encryption still reveals that communication is happening, and roughly how much.
- **Storage.** Data at rest, backups included, needs encryption or physical security. More copies mean more leak risk. Backups need a stated frequency, independence and format durability.
- **Full lifecycle.** Plan for retention limits, deletion triggers (including backups), and end-of-life stages.
