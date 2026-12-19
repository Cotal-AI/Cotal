---
"@cotal-ai/connector-jcode": patch
---

Jcode now reports a failed terminal turn as a failure even when the session never showed as busy. The connector uses the session's explicit failure signal when closing the run.
