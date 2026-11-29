---
"@cotal-ai/auth": patch
"@cotal-ai/workspace": patch
---

Report HTTP 502, 503 and 504 from an ordinary remote credential exchange as temporary service unavailability. The CLI names the selected space without treating a gateway response as a permission denial or printing its body. Explicit authorization refusals remain refusals.
