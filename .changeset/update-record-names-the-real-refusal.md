---
"cotal-ai": patch
"@cotal-ai/cli": patch
"@cotal-ai/workspace": patch
---

An automatic update that the Manager check refuses no longer says it is waiting for agents to stop.

The update record now names the refused step and its reason, for example "running manager continuity check refused: <reason>", with the paths removed. The same step and reason are kept in a new `refusal` field of `update-attempt.json`, so the reason is still there after the Windows and macOS updaters rewrite the result line. A real wait for running agents still says so. A refusal describes one attempt and is dropped by the next record. How often Cotal retries the update is unchanged.
