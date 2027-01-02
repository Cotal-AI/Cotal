---
"@cotal-ai/cli": patch
---

On Linux and macOS, `cotal update` finishes on a slow line or disk. The installation of the new version was stopped after five minutes even while files were still arriving, so such a computer never got past it. It now goes on while it writes, and stops after 50 seconds without a change. If the updater loses its watch on the files, the installation has five minutes from then. An automatic update still has 30 minutes as a whole. The old limit belongs to the version that is already installed. A computer that runs into it still needs one update that finishes in time, or one installation by hand, the way Cotal was installed there, followed by `cotal update`.
