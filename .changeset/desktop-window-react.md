---
"cotal-ai": minor
---

The desktop app has a new window, built from the ground up. Nothing you start blocks it any more. Every install, sign-in, download and new space runs in the background on its own row, with its progress and Cancel beside it. Several can run at once, and every page stays usable. Only sign-ins in the browser take turns.

- Repair is gone. When something is wrong with the background service, the app looks for the cause by itself and offers one button that says what it changes.
- You can connect a computer before any agent app is installed.
- You can choose Stop, Restart and Remove for the background service also when Cotal can't read which agents are running. Stop always stops it.
- If the background service is replaced while the app asks you about Restart or Remove, nothing happens and the app asks again.
- When the background service hangs or stops for good, Home notices it and offers one button to restart or start it. Before this, a service that hung looked connected.
- When Cotal can't tell whether a change went through, the button on that row only checks. It never repeats the change without asking you.
- Home names a space that can't be reached even while another one works, and lists every space that runs on this computer.
- Settings can remove all spaces of one account from this computer and keep the sign-in.
- Settings shows the log of the background service and of each space's agents, with Copy log.
