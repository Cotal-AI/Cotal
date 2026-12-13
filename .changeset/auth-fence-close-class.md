---
"@cotal-ai/auth": patch
"cotal-ai": patch
---

The auth service's fence line now names the class of the last error its lost connection reported at close. It appends "Last connection error class: <class>." with authorization, authentication-expired, protocol, socket with a known socket code (or plain socket) or none, read from the error's type or code and never its text. That error can be older than the close itself, so the class is a lead for the next report and no proof of what closed the connection.
