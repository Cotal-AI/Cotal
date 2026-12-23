---
"cotal-ai": patch
"@cotal-ai/cli": patch
---

`cotal service start <preset> --help` and `cotal manager start --help` show the range each numeric option takes, for example `0 to 65535` for `--console-port`. Before, a port outside the range was refused and the help that refusal pointed to did not say what the range is.
