# Incarnation binding for hosted seats

Auth owns a private v1 binding in its space-scoped authority store, keyed by lifecycle UID. The binding pins the space, owner, actor, permanent agent ID, operation ID and lifecycle reservation revision. Its custody fields pin the runtime incarnation, custodian, supervising instance, and launcher registration when applicable. It records either an independently authorized root or the original parent lifecycle chain and exact scope, subscribe and publish ceilings.

A resume keeps the ID, lifecycle UID and runtime incarnation. A replacement after exact retirement keeps the permanent ID and requires a fresh lifecycle UID, incarnation and binding. A name match or surviving conversation does not prove continuity. The platform gateway owns the hosted proof boundary; a hosted seat has only its own revocable agent key. Partition bindings and lookups by space, including caches and retry state.

**Refusal cell:** Replay the original proof with a different incarnation or custodian, or submit a different proof for the existing binding. Refuse and retain the original binding and journal revision. Terminal proof and exact retirement require an independent custodian verifier; a seat key cannot supply that proof.
