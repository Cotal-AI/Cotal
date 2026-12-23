---
"cotal-ai": patch
"@cotal-ai/connector-core": patch
---

An agent's session uses less memory for the messages it remembers to match replies. It keeps a short excerpt of up to 1,024 messages waiting for an answer and of up to 1,024 it sent. Each excerpt used to hold the whole received message, or many small pieces of the sent one. With 8 KiB messages, a full session now keeps about 0.7 MB for both instead of about 12 MB. The excerpts read the same.
