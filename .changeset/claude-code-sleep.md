---
"@cotal-ai/connector-claude-code": patch
"@cotal-ai/manager": patch
---

A managed Claude Code seat can now sleep and wake in the same conversation. Each managed launch chooses the session id Claude runs under and records it before the program starts, and the Manager holds the seat to that conversation: a wake resumes its transcript by path without forking, and refuses by name when the transcript is missing or belongs to another session or folder, so no wake starts an empty conversation in its place. A seat whose conversation Claude has not confirmed, that was opened at Claude's session picker or with a bare continue, or whose conversation changed inside the seat, keeps running but refuses to sleep and is retired rather than restarted if it exits. The transcript is checked before Claude opens it, as the operating-system account that runs the seat; every process of that account is trusted. A Claude Code seat preserved by an earlier version resumes as before, in a new conversation.
