---
"@cotal-ai/browser-use": patch
---

A Browser Use session now closes, and its browser stops, as soon as its run ends, unless the run sets `keepSession` to keep the session for a follow-up run. The endpoint's `run` input gains `keepSession`, and its cluster moves to revision 2. An embedder can serve one pool of sessions per Browser Use key from one endpoint, with `browserUseCommandDefs(sessionsFor)` picking each caller's pool; a caller no key serves is refused. `BrowserUseSessions` takes an options object with an `onChange` listener for opened and closed browsers, a custody store whose saves may be asynchronous, and a `keyRef` recorded on every custody entry. `stop(sessionId)` stops any session for the host, and the caller's next call on it says it was stopped. `maxSessions` and `maxRunCostUsd` are optional, and without a cost cap Browser Use's own session budget applies. Serving installs no process signal handler and leaves the sessions to their owner.
