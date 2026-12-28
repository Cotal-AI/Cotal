---
"cotal-ai": patch
"@cotal-ai/core": patch
"@cotal-ai/workspace": patch
---

On Windows, saving a private record such as a sign-in now waits up to a second while another program has the file open. It failed at once before, and a space could need a second start. A file that stays open still ends in an error, and the old record stays as it was.
