---
"cotal-ai": patch
"@cotal-ai/cli": patch
"@cotal-ai/workspace": patch
---

Linux automatic updates report a timeout after 30 minutes without interrupting the running service. The next scheduled attempt can recover once systemd confirms that the updater and its descendants have stopped.
