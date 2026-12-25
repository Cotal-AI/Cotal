---
"cotal-ai": patch
---

Changes of different agent apps now run side by side in the desktop app's background work: one app can install while another one does, the list still answers meanwhile, and an install no longer depends on the state of the background service. An install, a sign-in or the setup of this computer can be stopped on request, and then the installer, everything it started and its download end at once. A change of the background service waits for one that is already running instead of being refused. On Windows, Claude Code also installs when Cotal was started from PowerShell 7.
