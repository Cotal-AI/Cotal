---
"@cotal-ai/seat": patch
"@cotal-ai/manager": patch
"cotal-ai": patch
---

On Linux with Node 22, an agent program that printed more than 4 KB and exited at once could lose the end of its output, which is usually the error message. The whole output is now kept, and it always arrives before the exit is reported.
