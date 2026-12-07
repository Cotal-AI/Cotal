---
"@cotal-ai/cli": patch
---

On Windows, `cotal update --self` no longer stops with "manager-caller selection found no manager candidate" when you are signed in to a remote space and no Manager of this installation runs on this computer. Update now asks Windows for the running processes, as it does on other systems, skips a remote space when none of them is a Manager that loaded this installation, and counts the Manager the machine service hosts.
