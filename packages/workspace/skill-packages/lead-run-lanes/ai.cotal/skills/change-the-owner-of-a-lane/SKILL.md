---
name: change-the-owner-of-a-lane
description: "Move a lane or a part of it to a new lead or worker without a gap and without two owners. Use when a lead or worker is replaced, stops or cannot continue."
---

# Change the owner of a lane

**Use this when** a lane or a part gets a new owner. For a part, the lead decides. For a lane, the
orchestrator decides.

## Steps

1. **The one who decides** names the new owner in the record.
2. **The old owner** stops and writes down the points below. A lead puts them into the record. A worker sends
   them to the lead, who puts them there:
   - what is done, and what proves it
   - what is open or not saved yet, and where it is
   - which actions with an outside effect are done, waiting or unknown
   - the next step, the next check with its time and time zone, and what blocks the work
3. **The new owner** joins the lane's channel, compares this with the real state, checks that the old owner
   has stopped, and confirms to the one who decides. Until then the old owner is responsible.
4. **If a lead changes,** the new lead takes over every planned check and every question without an answer,
   with the time of each request. What the old lead asked counts as asked. The new lead sets a reminder of
   their own and tells the workers who leads them now. Only then does the old lead
   remove theirs. A reminder in one conversation does not move by itself.
5. **The one who decides** writes the confirmation, the time of the change and the next check into the
   record.

## If the old owner does not answer

Find out whether they still work. Take away or stop their access to the part before someone else changes
it. Treat every unfinished action as unknown until the real state is clear. If you don't know whether an
action took effect, find out before you repeat it. A timeout, a missing record or silence does not prove
that nothing happened.

## Result

The record names one owner, the time of the change, the real state and the next check.
