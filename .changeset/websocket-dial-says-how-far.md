---
"@cotal-ai/core": patch
"cotal-ai": patch
---

When the message server gives no answer, a failed reconnect says so. It used to end with only the word "timeout" after 20 seconds, which did not say whether the network or the session was at fault. It now names the address and how far the connection got: it did not open, it opened and nothing came, or the sign-in was not finished. The automatic retries stay as they were.
