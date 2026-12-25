---
"@cotal-ai/seat": patch
---

On Linux with Node 22, an agent program that printed more than 4 KB and exited at once could lose the end of its output, which is usually the error message. The Linux seat custodian now keeps that output, and an attach that starts after the exit gets it before the exit is reported. An attach to a program that had already printed more than about 6 MB got none of the output the custodian had retained. It now gets that retained output in several parts.
