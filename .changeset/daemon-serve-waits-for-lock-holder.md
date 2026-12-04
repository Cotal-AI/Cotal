---
"cotal-ai": patch
---

On macOS, the background service no longer restarts every ten seconds while another daemon serves the same daemon home. When the service is refused because another process holds the daemon's lifetime lock, it logs the other process's pid and version once and waits for that process to exit. It then exits, and launchd starts it again, so it takes over without a restart loop. Linux and Windows are unchanged.
