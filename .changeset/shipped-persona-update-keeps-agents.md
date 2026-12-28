---
"@cotal-ai/workspace": patch
"@cotal-ai/manager": patch
---

An agent that started from the shipped default persona starts again after an update replaced that file. Since 0.239.1, `cotal up` and `cotal setup` replace an untouched older copy, and the Manager then refused to resume or wake the agents that had started from it with "launch config changed since it became effective", and `cotal up` refused their checkpoints after `cotal down --preserve-state`. They keep the permissions they had. A persona file that a person edited is still refused.
