---
"cotal-ai": patch
---

On Linux, the background service of the desktop app now changes to the Node.js that a new version of the app brings. Until now it kept the Node.js of the version that had set the service up, so a newer one in the package never reached it. The new version runs on its own Node.js right after the update, and the service itself uses it from its next start on. No agent is stopped for it. When you install an older package again that already has this change, the service changes back the same way. When the service can't be changed, `cotal daemon status` says why.
