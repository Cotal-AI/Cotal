---
"@cotal-ai/connector-core": patch
"@cotal-ai/connector-claude-code": patch
---

An owner can now send a turn with images to a Claude Code conversation that joined with `cotal_connect`, which used to refuse one because the image folder is named by a managed launch. The connection keeps the images in its own memory, submits the owner's words with a line saying how many came with them and which reference returns them, and the conversation reads them with the new `cotal_turn_images` tool. A reference works only on the connection that holds it and only for that one turn, so another connection's reference, an unknown one, and one whose turn has ended each return no image. The images are dropped when the turn ends, when the connection closes, and 15 minutes after they were taken; one connection holds at most 3 MiB of image text, and a turn over that is refused with nothing submitted. Nothing is written to a file, and no log, message or presence field carries the bytes. A conversation the Manager launched keeps its image folder and is not offered the tool.
