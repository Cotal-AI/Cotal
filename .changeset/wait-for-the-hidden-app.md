---
"cotal-ai": patch
---

On a slow computer, `cotal update --self` in the desktop app waits up to a minute for the hidden app it started to finish its own start-up requests. It used to give up after 5 seconds and tell you to finish an app operation that nobody had started.
