---
"cotal-ai": patch
---

On Windows, the desktop app now takes the background service over by itself after `npm uninstall -g cotal-ai`, as it already did on Linux. npm leaves the files behind that the running service had open, and Cotal took those for a package that was still being replaced. The app also said "0 spaces were kept" when the old service no longer answered; it now says "Your spaces were kept."
