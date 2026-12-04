---
"cotal-ai": patch
"@cotal-ai/manager": patch
"@cotal-ai/auth": patch
"@cotal-ai/workspace": patch
---

Keep running agents and their hosted Managers connected when the Linux background service activates an installed update or recovers from a crash. Status shows the version of each retained Manager. The desktop app can use compatible controls while an older background service waits for its agents to finish.

Signing out on this computer stops its hosted Managers without revoking remote registrations. Explicitly enable the space again to resume hosting after a local sign-out.

A slow Linux Manager launch has the same identity wait as the Manager startup budget. If identity arrives after that wait, the daemon can adopt the original unit without another setup command.
