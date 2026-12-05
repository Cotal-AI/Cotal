---
"cotal-ai": patch
"@cotal-ai/workspace": patch
"@cotal-ai/core": patch
"@cotal-ai/cli": patch
"@cotal-ai/manager": patch
"@cotal-ai/connector-codex": patch
---

On Windows, you can now choose **Update Codex** in Agent apps when an older standalone Codex blocks installation. The row names the folder, shows progress while the installer runs, and tells you when Codex is installed or what to do next.

The installer checks your current Windows Path for an npm-managed copy, and the update tells you when it keeps one. Cotal uses the verified updated executable even when terminals find a different copy first. If an update fails, Agent apps keeps the folder visible and offers a retry after opening it. Check again clears the last install result and reads the current status.
