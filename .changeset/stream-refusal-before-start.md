---
"cotal-ai": patch
"@cotal-ai/cli": patch
---

`watch --json`, `history --follow --json` and `channel members --follow --json` now end their stream when they are refused before they start, for example while another command holds the space catalog. They write an `error` record and then an `end` record with reason `setup-failed`, as documented. Before, they wrote one JSON object that belongs to commands without a stream, so a program that reads the records never saw the end. The exit code stays the same.
