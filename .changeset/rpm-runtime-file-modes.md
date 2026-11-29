---
"cotal-ai": patch
---

The Linux RPM no longer installs the bundled npm world-writable. The desktop build removes group and other write permission from every file and folder of the packaged runtime and fails if one remains, so connector setup on Fedora no longer refuses with `unprotected execution entry`, and no other account can rewrite code under `/usr/lib/Cotal`.
