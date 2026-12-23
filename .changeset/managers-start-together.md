---
"cotal-ai": patch
"@cotal-ai/core": minor
"@cotal-ai/manager": patch
---

Two Managers can start in one space at the same moment. When both registered at once, one of them stopped with "a concurrent registration for endpoint "manager" took the governance slot first". It now reads the registration again and tries again for up to 15 seconds. Core throws this refusal as the new `GovernanceSlotCasLost`, still with the code `conflict`.
