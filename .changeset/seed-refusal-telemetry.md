---
"@cotal-ai/cli": patch
---

When the built-in connector reconcile that runs before a command refuses, a command without structured output, such as `cotal ext remove` or `cotal ext add`, now records the refusal in its usage event. It records the class and outcome that a structured command such as `cotal space` already reports. It used to arrive as a bare exit 1 with no code. The local message and exit status are unchanged.
