---
"@cotal-ai/cli": patch
"@cotal-ai/workspace": patch
"cotal-ai": patch
---

An automatic update that stops on a refusal only a person can clear, such as a damaged mesh record, a permission problem or an unsupported installation, is counted as a failed attempt. The next attempt comes after an hour, and after two failures for the same release automatic installation waits for a newer release or a manual update. The count is kept under systemd and under launchd. Once the update has begun its checks, any other stop that records nothing is tried again after a minute and is not counted. A release that npm's date filter excludes is retried after an hour and is not counted. A manual update is never delayed by these records.
