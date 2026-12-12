---
"@cotal-ai/cli": patch
---

On Windows, `cotal update` no longer stops on a remote user-auth space when no Manager runs on this computer. It now asks the Windows process listing whether a `cotal manager start` or `cotal supervise` process of this install may serve that space, as Linux and macOS already did, and when none does it names the space and goes on with the update. A Manager recorded on this computer, or a supervisor of the space that is running, is still read for custody, and a process listing that cannot be read still stops the update with its reason.
