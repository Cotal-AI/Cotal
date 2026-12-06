---
"@cotal-ai/connector-claude-code": minor
---

An owner can send words into a turn a Claude Code session is running. Before, the Claude Code connector served no `steer`, so a viewer such as Cotal Cloud could only queue the words for the next turn. The words now join the running turn after its next tool call, or at its end before it closes, and show as the owner's message inside that run. A turn that is interrupted or fails first drops words it had not taken. Sessions need the updated plugin.
