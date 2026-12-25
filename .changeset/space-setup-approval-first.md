---
"cotal-ai": patch
---

`cotal daemon setup --space <s> --idp <url>` on a computer without the Cotal background service, and with no saved sign-in that could serve the space, now asks for the approval first and installs the service after it. Before, a person who cancelled the approval was left with an installed, running service. With such a sign-in, a space that is recorded with another provider, or `--no-manager`, the service is still installed first.

With `--idp`, setup of a space whose recorded provider address no sign-in accepts now refuses with `USAGE_INVALID` and says how to replace the registration. Before, it ended with `OPERATION_UNKNOWN`.

A first setup from a temporary copy of the app on macOS, for a space or an account, now refuses before it asks for the approval. Before, account setup asked first and refused after it.
