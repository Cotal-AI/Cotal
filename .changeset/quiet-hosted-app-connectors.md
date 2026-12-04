---
"cotal-ai": patch
"@cotal-ai/workspace": patch
---

Hosted Managers keep using their desktop app installation's connector set after an update. A retained app runtime uses the original installation identity to find connectors for the version it is running. When the app cannot confirm its connector generation, the Manager stays stopped and the background service offers Repair.
