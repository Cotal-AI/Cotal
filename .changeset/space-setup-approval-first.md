---
"cotal-ai": patch
---

`cotal daemon setup --space <s> --idp <url>` on a computer without the Cotal background service now asks for the sign-in approval first and installs the service after it. Before, a person who cancelled the approval was left with an installed, running service.
