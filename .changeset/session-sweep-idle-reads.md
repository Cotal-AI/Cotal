---
"@cotal-ai/auth": patch
---
An idle space no longer makes the auth service and its callout replicas send a failing read to the broker every second.

The session connection sweep now reads the auth stream's position first and walks the receipts only when that position moved, the last walk met a receipt or has not reached the end, a retry is pending, or the position could not be read. A space with no receipt costs one successful stream info read per second for each process instead of one read answered "no message found". Only an empty walk that started at sequence 1 of the same stream and ran to the end lets the sweep skip the walk. A stream whose creation time changed, or a last sequence lower than the last one read, restarts the walk at sequence 1. A stream restored with the same creation time and a higher sequence is not detected this way. A failed position read is not an empty pass and does not stop the walk. A live receipt keeps its session read on every pass.
