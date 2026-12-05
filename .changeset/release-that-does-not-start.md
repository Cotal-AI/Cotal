---
"cotal-ai": minor
"@cotal-ai/workspace": minor
---

Cotal now goes back to the version it replaced when a new release cannot start its background service. On Linux and macOS, a release the update selected is unconfirmed until its service has answered once. Three starts in a row that end with an error run the previous version again, record the update as failed with the version and the reason in `cotal daemon status`, and keep the failed version from being installed again by the automatic update. A start that the service manager or a person stopped is never counted, and a release that has answered is never left. The record, the status line and the update writers keep the fallback until a newer release installs, and the store keeps only the selected release and the one it replaced. The guard runs in a release that contains it, so it protects the update after the release that ships it.
