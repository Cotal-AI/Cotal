---
"cotal-ai": patch
---

On filesystems that support copy-on-write cloning, such as APFS, Btrfs or XFS, an update of a Cotal installed with npm or the shell installer can use less disk space. Files that did not change since the version in use are cloned from it, so the disk holds their content once. Other filesystems get full copies as before.
