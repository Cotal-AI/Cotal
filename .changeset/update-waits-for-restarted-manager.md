---
"cotal-ai": patch
---
An update no longer gives up while the background service stops and starts a silent hosted Manager again.

The wait for the daemon and its hosted Managers renews its 120-second window when the background service begins stopping a Manager that made no startup progress for 90 seconds, up to two stops for one Manager, and counts the relaunch's startup afresh. It prints one line for each stop it waits for. A Manager that exits on its own, restarts without a stop or refuses to start still ends the wait at the window. When the wait does end after a stop, the failure says how many times the background service restarted the Manager during the update, counted for each Manager, and tells you to run `cotal daemon status` and run `cotal update` again when its hosted Managers answer, instead of telling you to restore the daemon.
