---
"cotal-ai": patch
---

After an automatic update the desktop app no longer shows failures that aren't any:

- On a computer without an agent app, Home says "Install an agent app" again once the update is done. Before, it went on saying "Cotal is updating" and "Starting" with the name of a space.
- When the background service changes to the new version by itself, the app lets it. Before, it could ask for the same at that moment and then show "The background service is not running" although it was running again.
