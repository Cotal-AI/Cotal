---
"cotal-ai": patch
---

Fix Linux background service setup when the installed Node executable is owned by another account or is group- or world-writable. Cotal copies the Node executable already running into private storage, so its retained Managers can keep running across updates.
