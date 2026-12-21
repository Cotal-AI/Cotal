---
"cotal-ai": patch
---

On Linux, only root can open the app's system updater install lock now, so other users on the computer can no longer hold it to stall updates. An existing lock file, whoever owned it, is made root's and narrowed the next time the updater runs, and so is one that an updater from before this change creates while the new one starts. Someone who opened it before the updater narrowed it, even while that run was starting, can keep holding it until they close it or the computer restarts. After that, no other user can open it. This holds while the updater's folder is root's and closed to other users, as the app creates it. If something other than a regular file is at the lock's path, or the lock can't be made root's own, the updater stops there: no update starts and no setting changes.
