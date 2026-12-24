---
"@cotal-ai/workspace": patch
"@cotal-ai/manager": patch
---

Files sent on channels work again by themselves after the broker stopped answering for a few seconds. Such a pause could leave the delivery daemon serving messages but no files until the Manager's next regular credential renewal, which runs every six hours. The Manager now asks the daemon every 30 seconds, and renews the credentials after two answers in a row that the daemon stopped serving files because of its lease.
