---
"@cotal-ai/auth": patch
---

Managed agents can reconnect and keep their channel access and other valid grants when a parent loses an endpoint grant. Access through the stale grant stays revoked until the agent gets a new grant backed by current parent grants. Unreadable policies still refuse the connection.
