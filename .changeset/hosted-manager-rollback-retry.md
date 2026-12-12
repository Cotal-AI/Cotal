---
"cotal-ai": patch
---

A hosted Manager that does not confirm a rollback no longer stops the background service from checking it or from starting Managers in other spaces. The service keeps reading each Manager's agents and connection, asks again for the rollback with a growing delay, and holds other spaces only while the update that started the rollback is still running.
