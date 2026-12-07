---
"cotal-ai": patch
"@cotal-ai/workspace": patch
---

On Windows, Cotal no longer refuses its own settings folder when that folder was first created from an administrator session.

The owner check for Cotal's private folders and files now accepts your account, Administrators or the system as the owner. Every other test is unchanged, including the access list, the delete-child right, links, the folders above and the checks that a record or lock is a regular file with one link. TrustedInstaller is not accepted as an owner.

Windows, installed with npm: on a computer where Cotal was first run from an administrator session, 0.198.0 and earlier cannot update themselves to this version, and they do not tell you. How to tell: `cotal --version` stays at 0.198.0 or earlier; `cotal daemon status` may show "Windows automatic update refused: updater exited with 1", or "waiting for agents to stop" although no agent is running, under Updates, Last result; or `cotal update` stops with "connector retention path is not private: … is owned by another account". Run `npm install -g cotal-ai@latest` once. Later updates work again. The `cotal ext seed --repair` hint that 0.198.0 prints does not fix this. The desktop app is not affected.
