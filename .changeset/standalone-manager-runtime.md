---
"cotal-ai": patch
"@cotal-ai/cli": patch
"@cotal-ai/manager": patch
"@cotal-ai/workspace": patch
---

Linux Managers started by `cotal manager start` or `cotal up` can keep launching agents after npm replaces Cotal. Supported npm installations keep the Manager's runtime and connector copy until it finishes. Startup reports when it needs to copy a runtime. If the private copy cannot be prepared, the Manager starts from the installation and reports the reason.
