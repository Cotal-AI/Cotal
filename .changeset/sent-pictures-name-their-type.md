---
"cotal-ai": patch
"@cotal-ai/connector-core": patch
---

A picture or text file that an agent sends with `cotal_artifact_send` without naming its type now arrives with the type its name ending stands for, such as `image/png` for `chart.png`. Until now it arrived as a plain file, so a connected chat did not show the picture and an agent that fetched it got no image.
