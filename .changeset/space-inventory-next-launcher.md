---
"@cotal-ai/cli": patch
---

The Next commands in `cotal space` now use the CLI's own launcher, as the listing's other steps do: `login`, `setup`, `space add`, `use`, `space show` and `space create`, and the empty listing's sign-in hint. Before, they always printed bare `cotal`, which fails without a global install. That includes after you follow the inventory command an unknown `--space` refusal suggests.
