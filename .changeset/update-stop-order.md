---
"cotal-ai": patch
"@cotal-ai/cli": patch
---

Updates and repairs stop less running work. A consented `cotal update --self --stop-agents` that installs a newer release stops agents only after its release checks pass and its recovery snapshot is saved, so a refusal before then leaves them running. A self-update refuses, without stopping anything, when the recorded background service still runs but its program is missing, and when an older updater's interrupted-update record needs repair. A daemon that already runs the restored release keeps running after a rollback.
