---
"cotal-ai": patch
---

A request to the background service can ask for its final result to be acknowledged. The connection that sent it confirms the result after reading it, and the service's status counts the requests that await that confirmation and the ones that ended without it. The service does not serve the handoff request.
