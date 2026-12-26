---
"cotal-ai": patch
---

In the desktop app, **Cancel** ends a check for good. Before, a question could still open when the answer had just arrived, for example about turning off a space or signing out. And when you cancel a check of the background service after a change that nobody saw the end of, the row still says so. Before, it went back to normal.

When Cotal couldn't read which agents run in a space you turn off, **Try again** now goes on and turns it off. Before, nothing happened. A space that is being turned off doesn't announce its next try any more, and `cotal daemon status` doesn't show an old agent app failure while a space can't be reached.

During a restart of the background service, Settings no longer says that it isn't answering. An agent app's row says that Cotal can't tell how it stands in the chats you open yourself only where you can set them up from there.
