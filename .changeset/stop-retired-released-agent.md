---
"@cotal-ai/manager": patch
---

A Manager that takes back the agents of an earlier Manager now stops an agent whose sign-in service answers that it is revoked, retired, superseded or unknown. It kept such an agent running and asked again about it, at most once an hour. The agent's record stays until its exit is proved, so a failed stop is tried again.
