---
"cotal-ai": minor
---

The desktop app has a new window, built from the ground up. Nothing you start blocks it any more. Every install, sign-in, download and new space runs in the background on its own row, with its progress and a way out beside it. Several can run at once, and every page stays usable. Approvals for Cotal itself in the browser take turns.

- Repair is gone. When something is wrong with the background service, the app looks for the cause by itself and offers one button that says what it changes.
- You can connect a computer before any agent app is installed.
- You can choose Stop, Restart and Remove for the background service also when Cotal can't read which agents are running. Stop doesn't depend on them, and a service that doesn't end by itself has its process ended.
- If another run of the background service takes the place of the one you were asked about before Restart or Remove reaches it, nothing happens and the app asks again. The same goes for a run that Cotal can't tell apart any more. If the service gave no answer when you were asked, your yes counts for the one that is there when it arrives and still gives none. If it answers by then, the app asks again, because now it can say which agents run.
- When a move of a space is asked about again because something changed, the question names the account the space goes to.
- When the background service hangs or stops for good, Home notices it and offers one button to restart or start it. Before this, a service that hung looked connected.
- On Windows, looking for your agent apps no longer holds up a start of the background service for as long as the search takes, which could be a minute.
- When Cotal can't tell whether a change went through, the button on that row only checks. It never repeats the change without asking you.
- After an install, an agent app that needs a sign-in starts it at once. After **Update Codex**, and where another copy of Cotal runs the background service, **Sign in** stays a button of its own.
- After **Set up chats** for a space, the row tells you to open a new chat to see whether it reaches that space. Before this, it said that the chats could use the space without having checked.
- Home names a space that can't be reached even while another one works, and lists every space that runs on this computer.
- Settings can remove all spaces of one account from this computer and keep the sign-in.
- Settings shows the log of the background service and of each space's agents, with Copy log.
