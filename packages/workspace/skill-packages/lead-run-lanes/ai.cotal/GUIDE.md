# Lead-run lanes

An Operating Model for work that splits into independent parts. Each part of the work is a **lane** with
one responsible lead. Someone outside the lane checks the result before it is closed.

**Good for** a feature with several independent pieces, a campaign with several texts, or many similar
cases at once. **Not for** small tasks, or work where every step waits for the one before.

## Roles

| Role | Owns | Decides | Tells whom |
| --- | --- | --- | --- |
| **Orchestrator** | the goal across all lanes | how the goal is split, the limits of each lane, and what lanes share | the responsible person |
| **Lead** | one lane | what is done inside its limits, the order, and when it is finished | the orchestrator |
| **Worker** | one part of a lane | how the part is done | the lead |
| **Reviewer** | one judgment about one version | accepted, or a list of problems | the place named in the request |

With one lane, the lead can also be the orchestrator. A lead may also be the worker of a small lane. The
reviewer is always someone else.

A large lane can have lanes of its own. Its lead is then the orchestrator for them. Add a level only if
its lead can own and check a separate result, not to pass on messages.

## How work moves

1. **Split.** The orchestrator splits the goal into lanes that can move alone, gives each one lead and one
   channel, and settles what they share.
2. **Brief.** The lead opens the lane record, writes down what belongs to the lane and what does not,
   splits the lane if needed and gives each part to one worker.
3. **Start.** The worker confirms and reports a first finding. Only then does the work count as started.
4. **Work.** The worker changes only their own part, and watches what they started or wait for. The lead
   checks at the agreed time, with a reminder.
5. **Hand in.** The worker sends the lead the version, the proof and any doubts.
6. **Outside check.** Every result needs one, also when the brief does not ask for it. The lead makes sure
   that the reviewer can open and run the exact version, and does not change it during the check. The
   reviewer judges it. After a correction, the new version needs a new check.
7. **Close.** The lead closes the lane with the result, the proof and the open points.
8. **Join.** The orchestrator checks that the closed lanes work together, and reports to the person.

## Information

- **The lane record is the common memory.** It holds the goal, the owners, the latest evidence and the
  next check. A decision that is not in the record does not count yet.
- **Each lane has one channel, named after its work.** Briefs, first findings, questions, results and
  decisions go there, so that everyone in the lane, and whoever joins later, can follow them. Mention the
  one who has to act. Use a direct message only for something that one agent alone needs.
- **The channel does not replace the record.** Old messages can be gone, and nobody should have to search
  for the current state.
- **Workers tell their lead, on the lane's channel.** They don't have to inform other lanes.
- **The reviewer stays off the lane's channel,** because it shows earlier findings. The request and the
  result go where the request says.
- **Other lanes hear only what concerns them,** from the lead or the orchestrator.
- **Everyone looks one level down.** The orchestrator follows the leads, not their workers.

## Decisions

| Question | Who decides |
| --- | --- |
| goal, money, access, publishing | the responsible person, unless they have passed it on |
| the split, the goal and limits of a lane, shared parts, disputes between lanes | the orchestrator |
| what is done inside these limits, the order, a change of worker | the lead |
| how a part is done | the worker |
| whether a result needs the outside check | nobody. It always does |
| whether a version is good enough | the reviewer, for that version. See "Settle an outside review" |
| whether a problem from a review belongs to the lane | the orchestrator. If they led the lane or worked in it, the responsible person |

Leading a lane gives no access. If a step needs a right that nobody has, ask the person.

## Problems

- **A worker is blocked:** they stop that step and tell the lead. The lead solves it inside the lane.
- **A lead cannot solve it:** they tell the orchestrator what they need, from whom, and what they
  recommend. The orchestrator goes to the person only for a real decision.
- **One request, not several.** Send it again when something has changed, or once more when the time to
  look again has come and there is still no answer. Until then the question stays open in the record, and
  a report only says that it waits. It does not put the question again. If the second request brings no
  answer either, send a third only if something important has changed. Otherwise keep looking at set times.
- **Everything else continues.** One blocked lane does not stop the others.
- **No answer:** silence does not prove that nothing happened. Find out what was done before you give
  the work to someone else.

## Finished

A lane is finished when all of these are true:

- the result exists, in the exact version that was checked
- the reviewer accepted this version, or every problem was settled openly
- the record names the result, the proof and what is open
- temporary things are gone and no worker of the lane is still running without a reason

A finished step, a green check or a program that ended is not yet a finished lane.

## Fixed

Changing one of these makes it a different Operating Model. Then use another one, or a copy with a new
name.

- Each lane has one lead, and each part has one worker.
- Someone outside the lane checks the exact version.
- Only the lead closes the lane.
- Worker and reviewer are different. So are lead and reviewer.
- Nobody overrules a finding about their own work.

## You can choose

| Rule | Normally | Who chooses |
| --- | --- | --- |
| first finding before the first change | yes | lead |
| time of the next check | set in the brief | lead |
| number of reviewers | one | project |
| reviewer uses a model from another maker | not required | project |
| leads may start workers themselves | yes, if they have access | person |

## Fill in

The person, the orchestrator, the lead of each lane, the workers, where the record is, and where the
reviewer sends the result.

**If someone else starts an agent for a lead:** the first message to a worker names the lead and the
record. A reviewer gets only the review request, not the record, because the record shows earlier
findings. In both cases the starter tells the lead when that agent ends, and has no other duty in the
lane.

## Setting it up

These are needs, not permissions. Somebody has to set them up:

- the orchestrator can reach the leads, and read and write the records
- the orchestrator, the lead and the workers of a lane can read its channel and post there. If they cannot
  share one, they use direct messages, and the record says so
- leads can reach or start workers and write to the record
- the orchestrator, the leads and the workers can set a reminder that wakes them, or someone takes over
  their checks
- workers can read the record, change their own part and reach the lead
- the lead can see whether workers and reviewers still run, or hears it from the one who started them
- the reviewer can open and run the version in a place of their own, but cannot change it

## Stopping

Settle open work first: finish it, or write a handover into the record. Then the roles end. The records
stay.
