---
"cotal-ai": patch
---

On Linux and Windows, `cotal` commands and the requests of Cotal Desktop start faster while the background service is set up. The service keeps the compiled form of the program in your own Cotal folder (`compile-cache`), and a command uses it only when nobody but you can write there. `NODE_DISABLE_COMPILE_CACHE=1` turns it off.
