---
"@cotal-ai/workspace": patch
"@cotal-ai/seat": patch
---

Building Cotal from source on macOS or Windows now retries the Node download when nodejs.org doesn't answer. The native builds try up to three times, two seconds apart. An error answer or a wrong checksum still stops the build at once.
