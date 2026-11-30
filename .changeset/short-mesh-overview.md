---
"@cotal-ai/connector-core": minor
"@cotal-ai/connector-codex": minor
---

Check who is present and what is waiting without clearing your inbox using `cotal_overview`. Gateway hosts can also offer a presence-only overview without a conversation connection. `MeshAgent.overviewInbox()` returns the waiting messages and the held role request count without taking anything, and `InboxItem.previewText` holds only the text parts of a message that also carries structured parts or artifact handles.
