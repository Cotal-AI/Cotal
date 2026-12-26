---
"cotal-ai": patch
---

The background service checks a stuck Manager on time while another space is being started. A space whose apps are missing or not ready restarts its Manager each time it is started, and every such restart put off the check of all other spaces. When starts came every few seconds, a Manager that had stopped answering was never found.
