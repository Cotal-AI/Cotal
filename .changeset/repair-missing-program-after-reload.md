---
"cotal-ai": patch
---

On Linux, Cotal can again replace a background service whose program files are gone after the user's service manager was reloaded. Before, `cotal daemon status`, `cotal daemon install` and `cotal update --self` refused with “the loaded systemd unit does not prove the recorded source and command”.
