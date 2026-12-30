---
"cotal-ai": patch
---

On Linux, `cotal update` now gives an older background service its own copy of Node.js. New services have had one since 0.198.0. Before, a service that an older version set up didn't start again after its Node.js was removed, for example by nvm or Homebrew. Only the next start uses the copy. Nothing is restarted for it, and agents keep running. A service on your system's own Node.js, such as `/usr/bin/node`, stays as it is. `cotal daemon status` now names the Node.js that the service starts with.
