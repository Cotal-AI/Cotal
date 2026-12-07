---
"cotal-ai": patch
"@cotal-ai/cli": patch
"@cotal-ai/workspace": patch
---

An automatic update that the Manager check refuses no longer says it is waiting for agents to stop.

The update record now names the refused step and its reason, for example "running manager continuity check refused: <reason>". The same step and reason are kept in a new `refusal` field of `update-attempt.json`, and the Windows and macOS updaters that rewrite the result line after a failed attempt keep it. The Manager check refuses in three places, on Windows before the update stages anything, on every platform when it reconciles the version that is already installed, and on Linux and macOS inside the staged pre-install step, and each of them records its own step. A real wait for running agents still says so. The reason is cleaned before it is kept: escape and control characters, credentials, addresses with a scheme, paths and the home folder are replaced, and it is cut to 500 characters. The field lives as long as the text it explains, so any later rewrite of the record that changes that text drops it. How often Cotal retries the update is unchanged.
