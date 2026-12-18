---
"@cotal-ai/connector-claude-code": patch
---

A `/compact` run on a Claude Code seat from its `agent` endpoint now says how the compaction ended. It read `started` with no output as soon as Claude Code took the command, so a caller could not tell a finished compaction from one that was skipped or failed. The command now reads `started` once Claude Code reported the result, with one line as its output: `Compacted the conversation.`, `Claude Code skipped the compaction. The conversation is unchanged.` or `The compaction failed in Claude Code.` The summary, the instructions, the skip reason, the error text and the token counts are not in it. When Claude Code reports no result in time, the command reads `started` with no output as before, and a `/compact` with no answer within 300 s reads `unknown`.
