---
"@cotal-ai/workspace": patch
---

Connector choices now follow installed CLI upgrades whose package path contains a version. Cotal gives pnpm global installs, npx cache entries, and nvm, fnm, or asdf Node installations a stable connector-set identity, and migrates a protected older lineage without restoring removed built-ins or dropping added extensions. An unreadable or ambiguous lineage refuses reconciliation instead of starting from the built-in seed.
