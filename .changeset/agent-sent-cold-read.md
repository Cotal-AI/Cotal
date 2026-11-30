---
"@cotal-ai/core": patch
"@cotal-ai/connector-core": patch
"@cotal-ai/connector-claude-code": patch
"@cotal-ai/auth": patch
---

Fixes to the revision 8 read-back (`sent`, `sent-item`) found by its review:

- An agent endpoint opened again in the same process now starts its read-back counter above the old one, so a client that already read the old list takes the new one instead of dropping it as stale.
- A sleeping agent's presence no longer shows a read-back counter, and `spec/cotal.schema.json` gives that counter as a non-negative integer.
- The owner session now reads the seat's read-back list whenever presence shows it changed, and checks every list and detail it receives. The same checks run on the agent before it replies.
- A Claude Code turn that also appears in the transcript is now marked as such in the read-back list.
- The auth callout now caps a sign-in response at the broker's own message size limit as well. If the broker refuses to send a response, the client gets a prompt signed denial instead of waiting out its connect timeout.
- Late reports can no longer use up the counter space a kept item still needs to finish.
