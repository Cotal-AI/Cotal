---
"@cotal-ai/core": minor
"@cotal-ai/workspace": minor
"@cotal-ai/manager": minor
"@cotal-ai/connector-claude-code": minor
"@cotal-ai/connector-jcode": minor
---

An app can now tell why an agent application cannot send it tool permission requests. Manager revision 66 adds the optional `limits` to each `status.connectors` row: for a capability whose flag is false, a `cause` of `harness` (the application has no such capability), `cotal` (Cotal's connector does not provide it here yet) or a third-party connector's reverse-DNS token. A connector declares it as its `prompts` value, `{ cause }`, where it would otherwise declare `true` or nothing, and the installed extension cache keeps it. Jcode declares `harness`, and Claude Code on Windows declares `cotal`. The flag stays the fact, and each client words the cause itself. Code that reads a connector's `prompts` must compare it with `true` or call `connectorPrompts` from `@cotal-ai/core`, because a limit is an object. A connector that declares any other value, `false` included, now fails `cotal ext add`, and a Manager that registers it refuses to start. The closed status schema of revision 65 refuses the field, so update Managers and their callers together.
