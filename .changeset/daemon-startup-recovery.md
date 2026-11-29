---
"cotal-ai": patch
---

On Linux, `cotal daemon setup` reports PATH changes accurately and waits for interrupted-update recovery without making the daemon wait on its own service. After a crash during rollback, a compatible daemon start or `cotal update` restores the service receipt without changing your automatic-update preference.
