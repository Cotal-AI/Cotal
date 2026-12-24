---
"cotal-ai": patch
"@cotal-ai/connector-codex": patch
---

On Windows, the skills a Codex agent can use are listed again. Codex starts other programs in the background, and one of them could still be using the temporary folder Cotal deletes after reading the list, so the list was lost. Cotal now ends them first.
