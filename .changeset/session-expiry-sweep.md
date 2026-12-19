---
"@cotal-ai/core": patch
"@cotal-ai/auth": patch
---

The auth service now ends sessions that ran out of time. A session is normally closed by the manager serving it; when that manager crashed, was killed or lost its connection, nothing collected the session and both of its per-session credentials stayed presentable until they expired on their own. Every 30 seconds the service walks the session store, sets an expired row to `expired`, revokes both credentials, and retries a credential whose revoke failed on a later pass. It walks with the leader-served stream read and creates no consumer, re-reads each key before acting on it, pins each write to that revision, and never deletes a row. The idle-work census reads the same store, so a space with live or uncollected sessions is no longer reported as settled. SPEC 13.6, 13.9 and 13.12 named the auth store for these rows and now name the dedicated sessions store, which is where they have been written.
