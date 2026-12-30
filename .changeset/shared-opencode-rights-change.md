---
"@cotal-ai/connector-opencode": patch
---

Start an agent on a shared OpenCode host again after its channels changed. Its start compared the rights of the first start with the present ones and refused with "shared OpenCode requires the stopped original seat". An agent that an older version started has to start once with its earlier rights first. An agent that got a capability now reads that a shared host gives none.
