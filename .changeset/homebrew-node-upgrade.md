---
"cotal-ai": patch
"@cotal-ai/cli": patch
---

On a Mac with Homebrew's Node.js, the background service starts agents, and it keeps working when Homebrew upgrades Node.js.

- **Agents didn't start at all.** Since 0.194.0 a space on such a Mac stayed on "starting". Cotal started the agent host from its own copy of Node.js, and Homebrew's Node.js doesn't run from a copy. The agent host now runs on Homebrew's own.
- **If your Mac has this, run `cotal update --self`.** It restarts the background service once, and only when no agent host runs. Before, this update went back to the old version. An automatic update installs the new version too, but the running service keeps the old one until your next login.
- **The service stayed off after an upgrade of Node.js.** It pointed into the folder of one version, which Homebrew deletes. A service that you set up from now on uses the path that Homebrew keeps for every version. A service that is already there gets it with its next repair or set-up.
