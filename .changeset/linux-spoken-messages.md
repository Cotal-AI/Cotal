---
"cotal-ai": patch
---

The desktop app on Linux now tells a screen reader what changes, such as an install that starts or fails. The web view it uses on Linux sends a screen reader nothing for these messages, so they were silent. The window now sends them itself. This was heard with Orca 50 on Ubuntu 26.04. Orca 46, which Ubuntu 24.04 has, receives them but does not speak them.
