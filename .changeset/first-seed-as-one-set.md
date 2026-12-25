---
"cotal-ai": patch
"@cotal-ai/cli": patch
---

The first command on a new computer, and the first one after an upgrade, wait less for the built-in connectors. Cotal now installs all of them in one npm run and checks them in one step, where it used to run npm and start itself again for each connector. On a busy Linux server the first install takes about 8 seconds, down from about 29 in 0.224.5 (the smaller Claude connector is part of that).

An install of the built-in connectors that fails or is interrupted now leaves the installed ones as they were. Pressing Ctrl-C during it ends the command, and the message says that the install was interrupted. On Linux that stops npm; on macOS and Windows the command ends once npm has. The next command installs them. Before, on Linux and macOS, the next command refused and asked for `cotal ext seed --repair`. An `extensions` folder that is a symbolic link is refused before anything is installed, with what to do about it.
