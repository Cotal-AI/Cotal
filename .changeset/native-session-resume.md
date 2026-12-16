---
"@cotal-ai/core": minor
"@cotal-ai/connector-core": minor
---

Agents can now offer to resume a saved session in place, keeping the same agent and the same native session id. Revision 14 of the `agent` endpoint adds the `session-resume` action on `sessions` rows, refused while the agent is busy, and connector-core adds the session binding that orders each resume by epoch. No connector offers the action yet. Readers that pin the revision 13 `native-controls` output or `native-action` input are still served and never see or send the action.
