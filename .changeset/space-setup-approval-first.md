---
"cotal-ai": patch
---

`cotal daemon setup --space <s> --idp <url>` on a computer without the Cotal background service, and with no sign-in at that provider saved, now asks for the approval first and installs the service after it. Before, a person who cancelled the approval was left with an installed, running service. With a saved sign-in, a space that is recorded with another provider, or `--no-manager`, the service is still installed first.

A first setup from a temporary copy of the app on macOS, for a space or an account, now refuses before it asks for the approval. Before, account setup asked first and refused after it.
