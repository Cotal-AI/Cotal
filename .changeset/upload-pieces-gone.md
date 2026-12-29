---
"@cotal-ai/core": patch
"@cotal-ai/delivery": patch
---

A file over 256 MiB is not reported as saved any more when its first pieces were removed while another file service held the space. The upload is refused, and the sender begins a new one.
