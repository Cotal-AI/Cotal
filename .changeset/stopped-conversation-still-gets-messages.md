---
"@cotal-ai/connector-claude-code": patch
---

Messages no longer wait for hours in a Claude Code conversation of your own after you stopped a turn. When you press Esc, Cotal holds messages back so that none of them starts new work. Before, they were also held in turns that ran anyway, such as those of a timer or a loop, until you typed something. Now such a turn gets the waiting messages at its next tool call. The same goes for words that you typed while Claude worked and sent at once with Esc: their turn gets the messages too.
