---
"@cotal-ai/core": patch
---

A read of a whole bucket whose connection closes or drains as it starts now fails as an incomplete read. It used to wait forever, which kept the process from ending and logged "closed connection" every 30 seconds.
