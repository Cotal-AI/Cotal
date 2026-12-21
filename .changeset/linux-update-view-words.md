---
"@cotal-ai/desktop": patch
---

On Linux, Settings now says why an update failed, such as "Cotal couldn’t verify the update." or "Cotal couldn’t reach the update service.", instead of "Cotal couldn’t check the updater.". A run the updater refused reads "The update didn’t start.", and a system missing something the updater needs reads "Automatic updates aren’t available on this Linux system.". A system with everything the updater needs but without its state folder reads "Cotal’s updater isn’t set up.".
