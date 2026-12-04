---
"@cotal-ai/cli": patch
---

When `npm i -g cotal-ai` leaves `@cotal-ai/acp` at an older version, `cotal acp` now shows an ACP client why instead of exiting with a message the client does not display. The client sees an agent that offers only **Sign in to Cotal**, and each new thread fails with the reason and the `cotal update --self` remedy. That sign-in runs `cotal update --self` in a terminal, then signs in. When any installed extension command cannot load, the usage event records the refusal as `DEPENDENCY_UNAVAILABLE` with a fixed description. It used to arrive as a bare exit 1 with no code.
