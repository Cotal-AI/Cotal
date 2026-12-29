---
"cotal-ai": patch
---

On Linux with the Cotal app, `cotal` in a terminal runs the app's command also when npm 12 installed a second copy of Cotal beside it. npm 12 skips Cotal's install scripts, and until now the npm copy then ran instead of the app. A copy from the shell installer still runs itself.
