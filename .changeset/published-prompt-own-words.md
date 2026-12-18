---
"@cotal-ai/connector-core": patch
"@cotal-ai/connector-claude-code": patch
---

An owner's turn with images to a Claude Code conversation no longer publishes the text the connector wrote for the model. The prompt on the event plane was the owner's words followed by the connector's own lines: the held reference on a conversation that joined with `cotal_connect`, and a local file path per image on a seat the Manager launched. The plane now publishes the owner's words as they were sent, and the turn's `RUN_STARTED` carries `cotal.images`, the number of images that came with it (1 to 16). A turn of images alone publishes no text message and still carries the count. A prompt typed at the keyboard with images attached carries the count too. What Claude Code receives is unchanged.
