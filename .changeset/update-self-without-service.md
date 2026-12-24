---
"@cotal-ai/cli": patch
"cotal-ai": patch
---

On a Mac with no background service set up, `cotal update --self` in the desktop app finishes as soon as the new version is installed and exits 0. It no longer waits two minutes for a background service that isn't there and then reports the update as not confirmed.
