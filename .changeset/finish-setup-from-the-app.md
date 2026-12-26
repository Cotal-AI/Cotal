---
"cotal-ai": patch
---

On Windows, when setup ended before an update was finished, the app now offers **Install again**, which downloads the update again and finishes it. Before, it did that only where setup had stopped at a file it couldn't replace, and otherwise asked you to download the installer and run it by hand. The window also opens by itself when Cotal starts in that state, because the background service is off until the update is finished.
