---
"cotal-ai": patch
"@cotal-ai/workspace": patch
---

On Windows, Cotal no longer refuses its own settings folder when that folder was first created from an administrator session.

The owner check for Cotal's private folders and files now accepts your account, Administrators or the system as the owner. Every other test is unchanged, including the access list, the delete-child right, links, the folders above and the checks that a record or lock is a regular file with one link. TrustedInstaller is not accepted as an owner.
