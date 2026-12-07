---
"cotal-ai": patch
"@cotal-ai/cli": patch
"@cotal-ai/workspace": patch
---

An automatic update that the Manager check refuses no longer says it is waiting for agents to stop.

The update record now says "running manager continuity check refused; see update-attempt.log for the detail", and a new `refusal` field of `update-attempt.json` holds the step and, when the error was a typed one, its code. The record carries no text from the error itself, so nothing the error said can reach a file that `cotal daemon status` prints; the log of the attempt holds the detail. The Windows and macOS updaters that rewrite the result line after a failed attempt keep the field. The Manager check refuses on Windows before the update stages anything and on every platform when it reconciles the version that is already installed, and both record this step. A real wait for running agents still says so, including the Windows hosted Manager that still has running agents when nobody consented to stop them: that refusal is typed, and the record tests its type and never its words. The field lives as long as the text it explains, so any later rewrite of the record that changes that text drops it. The reason that other update steps record is cleaned on a best-effort basis: escape and control characters, credentials, addresses with a scheme, paths and the home folder are replaced, and it is cut to 500 characters. How often Cotal retries the update is unchanged.
