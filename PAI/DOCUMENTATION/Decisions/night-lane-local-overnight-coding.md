---
name: night-lane-local-overnight-coding
title: "Night lane: overnight, test-gated coding by a local model while prod is evicted"
date: 2026-10-14
status: complete
detected: new-subsystem
change: "TOOLS/NightLane/ adds a nightly window (00:30-04:00) that evicts the production local models, runs Qwen3.8-27B on both GPUs as a coding agent over a queue of test-gated tasks, and restores prod, with a host-side dead-man timer as the backstop."
---

## Decision

Use Qwen3.8-27B as an **overnight coding executor**, not as the production local model. During a fixed window the lane:

1. evicts the production local models;
2. starts one Qwen3.8-27B server per GPU;
3. drains a queue of coding tasks through Qwen Code running headless in Docker;
4. grades each result offline against tests the model didn't write;
5. restores prod before the next production job needs it.

Output is a patch plus test logs per task. Nothing is applied automatically; a frontier session reviews the patches and applies them by day. The task is specced and tested by a frontier model during the day and executed by the local model at night.

Every task must carry a verifier. This follows the earlier design rule for local work (the 2026-10-03 "real work for the local models" decision memo): a local model does work that code can check, and free-form local code review is out (pass^5 = 0).

## Alternatives Rejected

- **Swap prod to Qwen3.8-27B.** It wins on multi-step agentic coding: 16/16 including 4/4 hard tasks, where the incumbent solved 0/4. On single-turn work it only ties, and it decodes about half as fast. Prod's callers need low latency: the prompt classifier and security inference that fails closed on timeout. A swap costs them speed without a quality gain they'd use.
- **Replace the fast tier with Qwen3.8 by day.** It fits beside the standard tier at a smaller context, but a single-slot thinking model at ~40 tok/s would replace a 4-slot ~100 tok/s tier. That's acceptable only if every fast-tier caller is batch work, which was not established.
- **Hand the nightly code review's local pre-filter to Qwen3.8.** That step is a fast yes/no classification, which suits the fast tier, and there is no evidence a thinking model flags better.

## Evidence

- **Agent-loop benchmark:** `TOOLS/FreeTierEvals/agent_loop_bench/`, 8 tasks × 2 reps, with hidden-test grading. Qwen3.8 b4096 with preserved reasoning scored 100%, solving 16/16. Without preserved reasoning it scored 99% but hit the wall-clock cap 6 times instead of once.
- **Speed:** MTP speculative decoding with draft depth 2 takes Qwen3.8 from 31 to 44 tok/s.
- **Smoke tests on 2026-10-14** (logs and per-task results kept with the design's working notes, not shipped):
  - A full run solved 2/2 tasks green under the hardened container profile, and the patches `git apply` cleanly. Prod was down 17 minutes and was verified on restore.
  - The orchestrator was then SIGKILLed after eviction. The dead-man timer restored prod with no orchestrator, in about 19 minutes.
- **Overnight traffic:** caller-attributed inference logs had 0 local-model calls in the window since 2026-09-30. The host's service journal showed 0 requests in the window on 6 of the 7 nights checked, against 10–273 a day outside it.
- **Reviews before the first live run** (review outputs kept with the working notes, not shipped):
  - A cross-vendor review (Gemini 3.8 Flash High, run text-only in a jail) and a code-reviewer agent found two agent-escape paths, both fixed and re-verified:
    - host-side git honouring a config the agent could write;
    - a host-side copy following symlinks the agent planted.
  - They also found eleven robustness issues, all fixed.

## Consequences

- **A nightly prod eviction is a new failure mode.** Prerequisite: the lane's SSH user on the GPU host needs passwordless sudo for `systemctl` and `systemd-run`. Mitigations:
  - a root transient timer on the GPU host restores prod 15 minutes after the window, whatever the orchestrator's state;
  - the restore gate is "the prod ports serve a model again", with the routing drift check reported as a warning;
  - a failed restore sends a P1;
  - a maintenance file mutes the LLM health alert for a bounded time;
  - the run is skipped if the lane is paused (the original "prod served traffic in the last 15 minutes" skip was dropped 2026-10-15; see the amendment).
- **Agent containment:**
  - **Network:** an `--internal` Docker network with an isolated gateway; the only route out is a TCP proxy to the two model ports.
  - **Container:** no capabilities, read-only root, memory, CPU and pid limits.
  - **Git:** the scratch repo's metadata lives outside the mounted workspace, with fsmonitor and hooks disabled.
  - **Grading:** hidden tests are overlaid inside a network-less container.
- **Patch fidelity:**
  - The snapshot includes the real repo's full tracked set.
  - Setup may not modify tracked files, and anything else it writes goes into the base commit.
  - Patches are diffs against that base.
- **Pulse:** runs cron jobs sequentially, so the job only runs a preflight and spawns a detached run.
- **Trial:** two weeks, measured by patch accept rate, restore success, and on-time morning jobs.
- **Future contention.** Other overnight local-model jobs (GateLab, the SAST gate calibration; Gardener, the memory gardener) should become lane task types sharing one eviction, not separate evictors.

## Amendment 2026-10-15: review → planner → lane

From 00:00, one detached chain runs three steps strictly in order:

1. **The nightly code review.** It moved here from 04:23. It runs while prod is still up, because its local pre-filter needs the fast tier.
2. **The planner** (`TOOLS/NightLane/Planner.ts`). It turns new review findings into lane tasks.
   - **Drafting.** A pinned Sonnet session on the subscription (`claude -p`; no API keys in its environment, never `--bare`) drafts each task: a spec, hidden acceptance tests, and a reference fix.
   - **Sandbox.** The session can read files and write only into its own staging directory. It has no shell. This was checked on 2026-10-15: a write outside the staging directory was refused.
   - **Proof.** Code, not the model, then proves each draft in the lane's grading container. The hidden tests must fail on the repo's HEAD and pass with the reference fix applied.
   - **Queueing.** Only drafts that pass both checks are queued, at priority 0, so hand-written tasks run first. The limit is three a night. The reference fix is kept beside the task but never shown to the local model (see 2026-12-12).
   - **No repeats.** Every finding shown to the planner is recorded, so it isn't redrafted on later nights.
3. **The lane**, unchanged, until 04:00.

**The idle guard was dropped.** The lane no longer skips a night when prod served a request in the last 15 minutes. Live sessions have only one local caller, the prompt classifier, and its cascade falls back to Haiku when prod is down. The security rules inspector is cloud-first.

**The new risk** is a wrong spec: a patch that faithfully implements the wrong behaviour. Two things guard against it:
- The morning review reads the planner's tests as well as the patch.
- Review findings are model output derived from repository content, which could carry an injection. A draft injected that way can only write into the staging directory, and its tests and fix run only in the network-less grading container.

Code: `TOOLS/NightLane/` (orchestrator `NightLane.ts`, planner `Planner.ts`, pure logic `lane.ts` with tests, egress `proxy.ts`, host scripts `your-inference-host/`), shared runner `TOOLS/lib/agent-container.ts`. Config is a per-user YAML with: the eligible repos, the window end, the dead-man delay, the SSH host, one GPU and port per lane server, the model alias, the snapshot size cap, the prod ports that make up the restore gate, and the nightly-review repos the planner reads findings from.

## Update 2026-12-12: type gate

`bun test` doesn't check types, so a patch passed every test while adding nine type errors. Grading now runs `tsc` before the agent and again on its patch (`TOOLS/NightLane/types.ts`), and any new error blocks green. Existing errors don't count, and the original `tsconfig.json` is used both times. A project that can't be typechecked reports `types: n/a` with the reason and is graded on tests alone. `PAI/TOOLS` got a `tsconfig.json` the same day, so its tasks are covered. A passing patch whose agent hit its time limit is shown as `green*`.

## Update 2026-12-12: deferral and retries

**Planner: only an explicit verdict retires a finding.** It used to record every finding it was shown as done, so on 2026-12-12 eleven suitable findings were dropped for good because of the three-task limit, on a night the lane finished before 01:00. Now:
- A finding is retired when it is queued, when its draft fails the proof, or when the planner skips it as unsuitable. Suitable findings that don't fit, and any it never reached, are deferred and offered again, ahead of new ones, whatever their age.
- The limit is six a night.
- Tasks are all patched against one commit, so findings that overlap in a function go into one task (`also_fixes`).

**Lane: a failed task is retried the same night**, after the fresh tasks, if it fits the window. The second attempt starts from the first attempt's patch and is told what failed (`TOOLS/NightLane/retry.ts`). It gets its own test output and type errors, but only the *names* of failed hidden tests: their assertions stay hidden so it can't special-case them. A second failure parks the task. Each attempt has its own results directory (see 2026-12-13).

**Verdicts.** Green means a patch passed its tests, not that it was worth having, and the trial's kill rule was never measured. `accept <id> --commit <sha> [--edited | --reference]` and `reject <id> --reason` now record what happened to each patch (`TOOLS/NightLane/verdict.ts`). An accept also closes the task's review findings as fixed. The rate is patches used, as written or after edits, over all tasks judged; a task that failed twice counts as not used. The digest shows it and warns below 50% once eight tasks are judged. Backfilled from git history on 2026-12-12: 12 of 14.

**Fallback.** The planner's reference fix is stored with the task, along with its type-gate result. When the local model fails twice, the report and digest point to that fix. Using it (`--reference`) counts against the lane.

## Update 2026-12-13: grade the patch, not the workspace

The nightly review found seven defects in the previous day's changes, and the night itself hit an eighth. All were fixed by hand: the lane shouldn't patch its own grader.

- **Grading runs in a clean copy.** The workspace is copied before the agent starts, and only the agent's patch is applied to the copy. Types, `verify` and the hidden tests all run there, types first. Before this, an agent could replace `tsc` in `node_modules` and pass, and nothing in the patch would show it. An end-to-end run with a scripted agent confirmed it: the old code graded that patch green, the new code red. The configs a `tsconfig.json` extends are restored too.
- **The type gate fails closed.** If `tsc` worked before the patch and times out or crashes after it, twice, the patch fails. Every project the task's paths touch is checked, not only the deepest.
- **A failed dependency install defers the finding.** The harness writes the setup command, so its failure says nothing about the draft. It used to retire the finding for good. Installs get three minutes and a second try.
- **Lockfiles are tracked** for `PAI/TOOLS` and `PAI/TOOLS/whetstone`. They were ignored, so `--frozen-lockfile` had nothing to pin and every install resolved versions live. That is the likely cause of two ten-minute hangs; it wasn't proven.
- **Findings follow the verdict.** An accept closes only findings in the task's own repo, and prints each one. A later reject, or a requeue, reopens what that accept closed. A requeue also clears the old verdict.
- **Each attempt keeps its own results directory** (`<id>`, `<id>.2`, ...), and the report row names it, so a row can't point at another attempt's patch.
