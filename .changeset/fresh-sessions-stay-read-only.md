---
"@cotal-ai/pi": patch
---

Keep Pi sessions read-only in the owner view. Another Pi process can rename the same journal without updating the running seat, so the owner action could overwrite a newer title. Pi's native `/name` command is unchanged.
