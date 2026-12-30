---
"@cotal-ai/manager": patch
---

A sleeping agent stays in the roster when a wake or stop is refused because its presence connection can't be shut out. Before, it was shown as offline a few seconds later. A wake that arrives while a restarted Manager is still restoring the agent's presence now waits for that.

When a sleep is refused after the agent paused for it, the Manager now makes sure that the agent takes work again. If the agent doesn't confirm that, the answer says so. Before, it said that nothing had happened, and the agent could stay silent.
