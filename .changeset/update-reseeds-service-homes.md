---
"cotal-ai": patch
"@cotal-ai/cli": patch
---

`cotal update` now brings stopped systemd service homes to the new connector set, so their units start after an update without `cotal service start`. After its other steps, the update reseeds each installed service unit it can prove stopped through the same guarded reseed `cotal service start` uses. A unit it cannot prove stopped keeps its store until its next start. A home it could not reseed, or a service receipt it could not read, is named on stderr under "service home reconciliation" and never changes the update's exit.
