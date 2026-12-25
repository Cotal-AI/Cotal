---
"cotal-ai": patch
"@cotal-ai/core": minor
"@cotal-ai/manager": patch
---

A remote Manager that starts in a space at the same moment as another Manager could stop with "a concurrent registration for endpoint "manager" took the governance slot first". A remote Manager that loses the slot before it has published anything now reads the registration again and tries again, within the 15 seconds it already had for a registration in progress. Other Managers still stop. Core throws this refusal as the new `GovernanceSlotCasLost`, still with the code `conflict`.
