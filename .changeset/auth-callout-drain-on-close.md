---
"@cotal-ai/auth": patch
---

Closing the auth service now drains its callout subscription before it releases the plane claim and closes its connections. A broker connect the callout had already accepted gets its reply instead of failing with "connection refused". The wait is bounded by the broker auth timeout and ends early if the plane is fenced.
