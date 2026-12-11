# SDR Method

How to think during a review. The workflows say what to do in order; this file covers the judgment behind each step. Source: Kohnfelder, *Designing Secure Software*, chapters 2, 3, 6 and 7.

## The Four Questions are the spine

Use them as a running prompt at every stage, especially when you've noted an area of interest and don't yet know what you're looking for.

| Question | In an SDR it means |
|---|---|
| What are we working on? | Know the design's purpose, so you can propose cutting a risky part nobody needs, avoid breaking a part that is needed, and suggest a safer alternative route to the same goal. |
| What can go wrong? | Did the design miss or underestimate a critical threat? Being aware of a threat isn't enough; the design has to actually withstand it. |
| What are we going to do about it? | Match each important threat to a mitigation in the design. Missing ones become findings. Existing ones get judged on how well they work. Hand-rolled security mechanisms are a finding: suggest the standard library. Redundant mechanisms, such as app-layer encryption inside TLS, can be streamlined. |
| Did we do a good job? | Your bottom-line verdict. When a design falls short, name the standard you're holding it to: specific threats, consequences, or a comparable product. |

Most review time goes to questions 3 and 4.

## Where to dig

Don't inspect every corner. Read the whole design once, note where your instinct twitches, then go back to the biggest concerns. If a lead goes nowhere, drop it quickly.

1. **Attack surfaces.** The more reachable a surface is, the more attention it gets. Anonymous internet exposure is the worst case. Mark each surface as anonymous, authenticated, internal, or local.
2. **Trust boundaries.** These matter most when an attack surface can reach them. Focus on flows from lower trust into higher trust.
3. **Assets.** Work inward from the surfaces toward the most valuable assets, the way an attacker would.
4. **Interfaces, storage and communications** are where the findings usually are. For every interface, ask: who validates the input, which side owns that responsibility, and how authentication and authorization work when a call crosses a boundary.

Skim the parts that don't matter for security. You know to check the windows and doors of a locked house; you don't inspect the siding inch by inch.

## Essential threat model

Some risk comes with the idea itself, however it's built. For example, a client/server system that collects PII is exposed on the client, in transit, and on the server. Separate that unavoidable baseline from the risk this particular design adds: a cache of sensitive data, a broad internal API, a copy kept "for analytics". The added risk is where design changes pay off. When the inherent risk is high, ask whether every use case really needs the data at all.

## Questions designers forget to answer

These are unwritten assumptions. Ask about each one the doc doesn't settle:

- Is this system likely to be a target? Who are the adversaries, and what do they want?
- How sensitive is the data, and what's the worst case for confidentiality, integrity and availability? Leaked data can't be taken back.
- What are the non-negotiables: legacy compatibility, budget, deadlines, performance targets?
- Is the security bar for this component higher or lower than for the rest of the organization, and why?
- What's in scope? For storage that's "obviously someone else's problem", like backups, who actually does it?
- How will data be retained, deleted (including backups), and decommissioned at end of life?
- Which dependencies are assumed secure, and is there evidence for that?
- What does the team worry about most? If the answer is "nothing", ask why not.

**Red flag:** blanket claims like "data is stored securely" or "industry-standard encryption" with no specifics. These usually mean nobody worked it out. `SdrLint.ts design` lists them for you.

## Recording accepted risk

A threat may reasonably be left unmitigated. When it is:

- Confirm the designer knows about it. If the doc doesn't say the risk is accepted, that silence is itself a finding.
- Write down the risk, why it's tolerable, and a revisit trigger. For example: *"Plaintext between services inside the VPC. Accepted: physically secured network, no PII on this link. Revisit if: any service moves to a third-party host or starts carrying PII."*

## Ranking findings

| Rank | Meaning |
|---|---|
| **Must** | No real choice; often urgent. Back it with a concrete attack scenario. |
| **Ought** | The reviewer leans Must, but it's debatable. Say what the debate is. |
| **Should** | An optional improvement. |

If you need finer ranking, score DREAD (Damage, Reproducibility, Exploitability, Affected users, Discoverability) as supporting evidence. It doesn't replace the rank.

Spend ink in proportion to rank. Three crisp Musts beat thirty Shoulds.

## Privacy

Go through the applicable privacy policy and note every promise this design touches: collection, use, storage, sharing, retention. Then check that the design enforces each promise, rather than just hoping people honor it. Common gaps:

- new data types collected without a stated use;
- unlimited internal access with no audit;
- retention promises with no deletion mechanism;
- easy-sharing storage that sits under a "we don't share your data" policy.

Escalate legal judgment calls to the policy owner; don't make them yourself.

## Tone and disagreement

An SDR is adversarial by nature. Delivering it that way is optional.

- Present preliminary feedback as your perspective, not as demands. Open with something genuinely good, and close on how the changes help.
- Offer more than one option. Sketch a short scenario showing how a change pays off later.
- If the feedback is long, ask how they'd like to receive it before sending it.
- Explore every lead, but report only the significant ones.
- The designer has the last word. For a minor disagreement, record it under **Recommendations Declined**: what you recommended, why, and the consequence of not doing it. For a major dispute, both sides write their positions, starting from common ground, and the decision plus memo go into the report.
- Deep disagreements usually come from a hidden difference in assumptions about use or data. Look for that first. Ask: if we changed our minds after release, how much harder would the change be?
