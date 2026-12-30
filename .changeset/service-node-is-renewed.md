---
"cotal-ai": patch
---

On Linux, `cotal update` now renews the background service's own copy of Node.js. When your system's Node.js, such as `/usr/bin/node`, has the same major version and is newer or another build of the same version, the service gets a new copy of it, so your system's security updates reach the service too. Only the next start uses it. Nothing is restarted for it, and agents keep running. A copy that nothing uses any more is removed by an update. A Cotal version that needs a newer Node.js than the service has now says so before it is installed.
