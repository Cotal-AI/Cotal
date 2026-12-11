---
"@cotal-ai/connector-core": patch
---

Connectors reach their event plane through `MeshAgent.eventPlane` instead of the agent's endpoint. Its `principal()` and `events()` give the agent's principal and the event emitter's surface, each refused once the agent's logic port is retired, and the new `EventPlanePort` type names it.
