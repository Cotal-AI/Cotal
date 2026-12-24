---
"cotal-ai": patch
"@cotal-ai/workspace": patch
---

On Linux, the background service and its agent hosts now run from one private copy of a Cotal version. Computers that kept a separate copy for each now use about half the disk space for every new version. On a file system that can clone files, such as Btrfs, the copy takes very little extra space. Copies of earlier versions stay on disk.
