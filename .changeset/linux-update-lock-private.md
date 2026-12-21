---
"cotal-ai": patch
---

On Linux, only root can open the app's system updater install lock now, so other users on the computer can no longer hold it to stall updates. An existing lock file, whoever owned it, is made root's and narrowed the next time the updater runs. Someone who already had it open before then can keep holding it until they close it or the computer restarts. This holds while the updater's folder is root's and closed to other users, as the app creates it. If something other than a regular file is at the lock's path, or the lock can't be made root's own, the updater stops there: no update starts and no setting changes.
