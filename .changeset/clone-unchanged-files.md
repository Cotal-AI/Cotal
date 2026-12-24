---
"cotal-ai": patch
---

On a Mac, and on Linux with Btrfs or XFS, each update of a Cotal installed with npm or the shell installer takes less disk space. Files that did not change since the version in use are cloned from it, so the disk holds their content once. Other filesystems get full copies as before.
