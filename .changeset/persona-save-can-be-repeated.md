---
"@cotal-ai/connector-core": patch
---

When a `cotal_persona` save gets no answer, the agent is told how to go on. It was told not to save the persona again and not to start it, and that a persona missing from the catalog proves nothing, so the name stayed blocked. The answer now says to look at the catalog and, if the persona isn't there, to send the same definition again. That is safe when the first save lands late: the second one writes the same file, or is refused because the file is there.
