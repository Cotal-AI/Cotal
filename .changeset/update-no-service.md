---
"cotal-ai": patch
"@cotal-ai/desktop": patch
---

On Linux, after an update on a computer where no background service is set up, the desktop app shows the update as installed instead of waiting for the background service to restart. When the app reads the service's status, the reply now says no service is set up, but only after it has found no service record, none set aside by a recovery, and no service unit file. A service that is set up but not running still shows the restart wait.
