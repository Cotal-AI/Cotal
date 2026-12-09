---
"cotal-ai": patch
"@cotal-ai/cli": patch
---

Usage telemetry now sends a channel the CLI writes as `#name` as `#<channel>`, and an invalid team channel card's path as `channels.<name>.<field>`. Before, `cotal team`, `cotal channel` and `cotal send` refusals that name channels sent those names in the error text. The text shown on screen is unchanged.
