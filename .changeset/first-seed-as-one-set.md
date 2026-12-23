---
"@cotal-ai/cli": patch
---

The first command on a new computer, and the first one after an upgrade, wait less for the built-in connectors. Cotal now installs all of them in one npm run and checks them in one step, where it used to run npm and start itself again for each connector. On a busy Linux server the first install takes about 8 seconds, down from about 29 in 0.224.5 (the smaller Claude connector is part of that).

A connector install that fails or is interrupted now leaves every installed connector as it was. Pressing Ctrl-C during it ends the command at once.
