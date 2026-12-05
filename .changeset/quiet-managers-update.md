---
"@cotal-ai/cli": patch
---

On Linux, `cotal update` can finish while an unrelated Manager with a missing launch path keeps running. The update checks for shared state before skipping that process and gives a process-specific stop command when custody is still uncertain.
