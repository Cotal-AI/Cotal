---
"cotal-ai": patch
---
On macOS, the desktop app no longer stays on "Installing Cotal…" after it stopped partway through installing an update. At the next start it reads the unfinished record against its own version: on the new version it shows the update as installed and waits for the background service as usual, on the old version it says the update couldn't finish installing and offers Try again, and after a newer build was installed by hand it shows nothing.
