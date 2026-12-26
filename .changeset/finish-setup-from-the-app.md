---
"cotal-ai": patch
---

On Windows, when something ended setup in its last step, Cotal now finishes it by itself the next time it opens: it checks the new files and starts the background service. Before, the service stayed off until you downloaded the installer and ran it again. If it finds a file that isn't complete, the window opens and still asks for the installer.
