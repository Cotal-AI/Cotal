---
"@cotal-ai/connector-claude-code": patch
"@cotal-ai/connector-core": patch
---

A Claude Code conversation that joined with `cotal_connect` now publishes a turn's final answer before the run finishes. Claude Code writes that answer to the transcript after its `Stop` hooks return, and the linked connection closed the run from inside the hook, so the owner's live view showed the prompt and no answer. The command hook now sends the host the prompt ID and a SHA-256 of the answer, never the text. The host answers the hook, waits up to 750 milliseconds for the matching transcript entry, and then closes the run. Later events of the conversation wait for that turn end, so the next prompt cannot be taken into the run before it.
