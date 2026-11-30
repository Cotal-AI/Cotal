---
"@cotal-ai/workspace": patch
---

Add a Windows writer check for an existing file or folder. `localWriterGapWin32(path)` reads the entry's owner and access list, without following a link, then those of each folder above it. `windowsWriterGap` says why another local account could write or replace the entry, or nothing when no other account can. The new `WindowsAce` and `WindowsSecurity` types describe what it reads. The shipped Windows binding gains the `securityInfo` reader this uses. Nothing calls the check yet, and `localWriterGap` gives the same answer on Windows as before.
