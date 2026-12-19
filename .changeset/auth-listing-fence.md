---
"@cotal-ai/core": patch
"@cotal-ai/auth": patch
---

The listing release fence now awaits the connect recheck, so a listing whose parent edge breaks before it commits is refused cleanly. readAcceptedRow reads the Direct Get status code: a missing row is refused as permission-denied, and any other failed read or an empty body throws instead of a JSON parse error.
