---
"cotal-ai": patch
---

When moving the background service to another installation is interrupted and taken back, Cotal recognizes the service that still runs, also when the Node.js in its start line was changed since it started. Before, taking it back couldn't be confirmed, and Cotal's other commands refused.
