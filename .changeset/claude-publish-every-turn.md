---
"@cotal-ai/connector-claude-code": patch
---

Claude Code sessions keep publishing their activity after a prompt from another plugin. Before, one prompt submitted by a Claude Code plugin or mod other than Cotal stopped the session's event feed for good, so viewers such as Cotal Cloud showed nothing more for that conversation. A prompt of an origin Cotal does not know now opens a turn marked as unknown, with the prompt's own text withheld, and the connector's log names the value. A turn that starts when a background task finishes is now published too.
