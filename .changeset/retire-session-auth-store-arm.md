---
"@cotal-ai/auth": minor
---

The auth package's duplicate session redemption seam is retired. It had no production caller and bound its session rows to the auth store, which holds no session rows. `sessionRedemptionHooks`, `sweepSessions` and `reconcileSessionForTakeover` are gone; `sweepSessionStore` carries the §13.6 backstop, with the properties the old suite pinned ported onto it. A §13.1 barrier now refuses a session-derived credential row in a lifecycle's own family rather than reconciling one, because the retired seam was the only writer of that shape. `closeSession` takes the auth store and the sessions store and builds its ledger for one serving instance itself, instead of accepting a ledger a caller could bond to the wrong bucket. `startAuthService` declares the `log` sink its implementation already read.
