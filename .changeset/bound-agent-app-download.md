---
"cotal-ai": patch
---

On Linux and macOS, a stalled agent app installer download no longer keeps Cotal waiting after the installer stops: Cotal gives the download one more second, then stops it. If the installer times out, Cotal reports that time limit even when the download also fails.
