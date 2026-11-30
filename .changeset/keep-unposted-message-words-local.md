---
"@cotal-ai/cli": patch
---

Keep unsent message text out of telemetry when `cotal send` mistakes a dash-leading word for an option. The CLI still shows the parser refusal locally. Telemetry keeps the usage code, a fixed diagnostic, and recognized flag names.
