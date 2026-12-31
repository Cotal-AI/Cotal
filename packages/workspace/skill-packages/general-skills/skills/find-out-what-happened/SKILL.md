---
name: find-out-what-happened
description: "Find out what really happened when an action has no clear result or work has stopped, and decide what can safely go on. Use after a timeout, a missing answer, a refusal or a missed check."
---

# Find out what happened

**Use this when** an action ended without a clear result, an answer is missing, or work has stopped.

**You need** the record of the original action, such as its number, time and target.

## Steps

1. **Collect the facts.** What was asked, what was the last confirmed result, what does it depend on,
   and who can act? An old status is not the same as stopped work.
2. **Decide which case it is.**

   | Case | How you recognize it | What to do |
   | --- | --- | --- |
   | **Refused** | there is a clear answer that the action did not run | fix what was missing, or choose another permitted way. A refusal is not an invitation to go around it |
   | **Unknown** | a timeout, a missing record, a lost connection or silence | look up the original action. Do not repeat it yet |
   | **On hold** | someone decided that this must wait | read the current decision and what it covers. Stop only that action and what depends on it, and ask the person who set the hold |
   | **Waiting** | it depends on something that is not finished | write down who can finish it, and when to look again |
   | **Still running** | there is new progress since the last look | write down the progress and let it run |

3. **For an unknown result:** if you don't know whether an action took effect, find out before you
   repeat it. A timeout, a missing record or silence does not prove that nothing happened. Repeat it
   only in one of two cases:
   - it is proven that the action did not run
   - the system documents that the same request, with the same key and content, takes effect only once

   Otherwise record it as unknown, and make sure that nobody else repeats it.
4. **Continue what does not depend on it.** One blocked action does not stop everything.
5. **If someone else must act,** send one request: what you need, from whom, what you recommend, and
   what continues meanwhile. For a technical limit, name the resource and the measured value. Write
   again when something changes.
6. **Keep an unanswered question open.** Write it into the record as its own point: the question, who
   answers it, the time of each request and when you look again. If there is no answer by then, ask once
   more, and use another way to reach the person or someone who can. Ask the same person a third time only
   if something important for the answer has changed. Otherwise keep looking at set times. "On hold"
   alone is not enough, because it does not show that an answer is missing. Silence is neither a yes nor
   a no: only an answer closes the point.

**Do not** report something as ready when it is not, go around a missing permission, or treat a
deliberate hold as optional.

## Before you finish

Save the result and any work that must survive. Remove the temporary files, worktrees and processes
you created. Leave shared files and running work alone.

## Result

The case, the evidence for it, what continues, and what waits for whom. If the result is still
unknown, say "unknown".
