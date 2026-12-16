---
"@cotal-ai/core": minor
"@cotal-ai/connector-core": minor
"@cotal-ai/owner-session": minor
"@cotal-ai/auth": minor
---

Read and reorder an agent's queued turns without interrupting the turn it is running. Agent endpoint revision 15 adds the owner-only `queue` and `queue-move` commands, and OwnerSession reconciles their order with the `sent` list and sends each move once.
