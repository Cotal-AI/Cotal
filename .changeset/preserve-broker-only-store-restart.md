---
"@cotal-ai/cli": patch
---

Preserve the broker-only startup choice in recovery advice after a broker store write failure. Restarting the repaired stack keeps its history without starting a Manager that was deliberately omitted.
