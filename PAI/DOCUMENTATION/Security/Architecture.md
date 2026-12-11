# PAI Security Architecture

**This file is a pointer.** The security architecture is documented in one place, [`SecuritySystem.md`](SecuritySystem.md), which covers the hooks, inspectors, pipeline rules, policy tiers, wiring and limitations.

Earlier versions of this file duplicated that content and fell out of step with the code. One example: they described a fast path that skipped PatternInspector for `~/.claude/PAI/` paths, which no longer exists. A second copy of an architecture description drifts, so this page now only points to the real one.

| You want | Read |
|---|---|
| How enforcement works | `SecuritySystem.md` |
| Attack chains and residual risk | `ThreatModel.md` |
| Prompt-injection defense details | `PromptInjection.md` |
| Writing code that doesn't inject commands (reference only; nothing enforces it) | `CommandInjection.md` |
| Hook behavior reference | `Hooks.md` |
