---
name: funmcp-development
description: Build, format, test, package and change FunMCP. Use when editing its F# gateway, QuickJS worker, setup code, oh-my-pi extension, tests or release workflow.
---

# How to change FunMCP

Read [docs/development.md](../../../docs/development.md) for the commands and the source map, [docs/reference.md](../../../docs/reference.md) for behaviour users rely on, and [docs/safety.md](../../../docs/safety.md) before changing what an agent may do.

- Prefer F# active patterns from `TDesu.FSharp.ActivePatterns` for numerical bounds at public inputs, and TDesu.FSharp cancellation and lifetime helpers where they match.
- Setup logic lives once, in `lib/setup.mjs`; the terminal and oh-my-pi only differ in how they ask.
- Test against the local fixtures in `tests/`; never against a real upstream or real user settings. Report only checks you ran.
