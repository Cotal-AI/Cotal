---
"cotal-ai": patch
---

On Linux, Stop in the app works again for the agents of a Manager that the background service started while systemd did not answer. Since 0.254.0 each Stop ended with "The Manager did not confirm that it stopped the agent" and the agent ran on, for as long as that Manager ran. Such a Stop goes through the space now, as it did before.
