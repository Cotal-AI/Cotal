---
"cotal-ai": patch
---

On Linux and macOS, a stalled agent app installer download no longer keeps Cotal waiting after the installer stops: Cotal gives the download one more second, then stops it. If the installer timed out, was stopped because the app that asked for it closed, or finished before the download did, Cotal reports the installer's own result instead of a failed download.
