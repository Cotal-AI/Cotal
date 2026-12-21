---
"cotal-ai": patch
"@cotal-ai/desktop": patch
---

After an update on a computer where no background service is set up, the desktop app shows the update as installed instead of waiting for the background service to restart. When the app reads the service's status and finds no service set up, the reply now says so. A service that is set up but not running still shows the restart wait.
