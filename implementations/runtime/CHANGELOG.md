# @cotal-ai/runtime

## 0.256.0

### Patch Changes

- Updated dependencies [cf07aed]
- Updated dependencies [6c545ae]
- Updated dependencies [9a8970b]
- Updated dependencies [e467639]
  - @cotal-ai/workspace@0.256.0
  - @cotal-ai/core@0.256.0
  - @cotal-ai/lang@0.256.0

## 0.255.1

### Patch Changes

- Updated dependencies [ffb4e79]
- Updated dependencies [78439c8]
  - @cotal-ai/workspace@0.255.1
  - @cotal-ai/core@0.255.1
  - @cotal-ai/lang@0.255.1

## 0.255.0

### Patch Changes

- @cotal-ai/core@0.255.0
  - @cotal-ai/lang@0.255.0
  - @cotal-ai/workspace@0.255.0

## 0.254.0

### Patch Changes

- 664d6fe: A workflow run that waits for the broker says so in the Manager's log, once per outage and with its run
  id. Since 0.242.0 it waited without a word until the broker was back.
- 922f300: A Manager that starts no longer takes over workflow runs that another live Manager drives. In a space with a static
  key and several Managers, every start or restart of one Manager took all running workflows of the others. The starting
  Manager now leaves those runs alone. A run that no live Manager drives is still taken over, one minute after the
  start.
  
  A workflow step no longer stays open for ever when an earlier attempt of the run had withdrawn its turn. The step now
  fails, so the program can catch it and go on. Before, a race with such a turn waited for its other branch.
- 9615fe2: The npm packages no longer contain source maps. They pointed at source files that the packages don't include, and nothing read them. An installed release takes about 27 MB less disk space, and an update downloads less.
- 54fe6f9: A workflow's turn or question reaches its agent in a space with several Managers. When the program named no
  placement for the agent, the run looked for the agent's Manager by chance and gave up after 17 tries, so with four
  Managers about one question in three failed as "down or unreachable" while the agent was alive. The run now keeps to
  the Manager that started the agent, and an error names that Manager.
- Updated dependencies [664d6fe]
- Updated dependencies [922f300]
- Updated dependencies [fd9890b]
- Updated dependencies [fd9890b]
- Updated dependencies [fd9890b]
- Updated dependencies [08b02f1]
- Updated dependencies [0a1bffd]
- Updated dependencies [e944238]
- Updated dependencies [a69a82a]
- Updated dependencies [37cd17c]
- Updated dependencies [34f2378]
- Updated dependencies [15e48a8]
- Updated dependencies [df9ade1]
- Updated dependencies [d4fcc32]
- Updated dependencies [0a1bffd]
- Updated dependencies [bbf585b]
- Updated dependencies [9615fe2]
- Updated dependencies [56c04e5]
- Updated dependencies [842b49b]
- Updated dependencies [d5a1247]
- Updated dependencies [54fe6f9]
- Updated dependencies [6b2099b]
- Updated dependencies [0a1bffd]
- Updated dependencies [37032d6]
- Updated dependencies [ea18c59]
- Updated dependencies [fb8a1a1]
- Updated dependencies [0a1bffd]
  - @cotal-ai/core@0.254.0
  - @cotal-ai/workspace@0.254.0
  - @cotal-ai/lang@0.254.0

## 0.253.0

### Minor Changes

- 60bd920: A managed OpenCode v2 seat can schedule a workflow turn in its own conversation. It uses `participant()` to bind itself and passes that handle to `turn()`. A wake whose deadline passes while the Manager is down is not delivered.

### Patch Changes

- Updated dependencies [98b2e8d]
- Updated dependencies [60bd920]
- Updated dependencies [df06973]
  - @cotal-ai/core@0.253.0
  - @cotal-ai/lang@0.253.0
  - @cotal-ai/workspace@0.253.0

## 0.252.0

### Patch Changes

- 5ca667a: Workflows retry a helper's spawn while its name is still reserved for retirement. The retry keeps the same spawn request, checks current rights with the Manager, and stops after 30 seconds of waiting or on cancellation.
- Updated dependencies [b210139]
- Updated dependencies [70a4e79]
- Updated dependencies [5a5debf]
- Updated dependencies [2e48fdf]
- Updated dependencies [83ca5d8]
- Updated dependencies [5d489e4]
- Updated dependencies [b75da0f]
- Updated dependencies [4d7a24f]
- Updated dependencies [5ca667a]
  - @cotal-ai/core@0.252.0
  - @cotal-ai/workspace@0.252.0
  - @cotal-ai/lang@0.252.0

## 0.251.0

### Minor Changes

- 5e606b7: `cotal run plan` and the receipt of `cotal run start` say on which lines a workflow asks that one of its agents may edit channel tags. They read personas written in the program. A saved persona's permissions are in its own file, so those agents aren't listed.

### Patch Changes

- Updated dependencies [5c7462d]
- Updated dependencies [ef47e3b]
- Updated dependencies [00f18b8]
- Updated dependencies [281b1f8]
  - @cotal-ai/core@0.251.0
  - @cotal-ai/workspace@0.251.0
  - @cotal-ai/lang@0.251.0

## 0.250.2

### Patch Changes

- Updated dependencies [9ad7b20]
- Updated dependencies [1078a6e]
- Updated dependencies [2edca8a]
- Updated dependencies [0a5b394]
- Updated dependencies [b29a6f1]
  - @cotal-ai/workspace@0.250.2
  - @cotal-ai/core@0.250.2
  - @cotal-ai/lang@0.250.2

## 0.250.1

### Patch Changes

- c5d3d7f: Go on with a workflow run whose host stopped right after a Manager had accepted a turn that another agent handed over. The turn was submitted again without the handoff, and the Manager refused it as a different submission. An `ask` that is cancelled while its deadline passes now ends as cancelled, and the agent is no longer asked.
- f239f84: A workflow turn that arrives while an agent is falling asleep keeps the agent awake, and the agent takes it. Before, the turn was accepted and waited unseen until its deadline or the next wake. The Manager now refuses a turn to an agent that is asleep or stopping for a sleep, with the same words that a workflow gives, and the workflow step fails with `L4030`.
- Updated dependencies [70dd847]
- Updated dependencies [5d99189]
- Updated dependencies [58a3c03]
- Updated dependencies [b2acbbb]
- Updated dependencies [24d7fb3]
  - @cotal-ai/core@0.250.1
  - @cotal-ai/workspace@0.250.1
  - @cotal-ai/lang@0.250.1

## 0.250.0

### Patch Changes

- 7ade347: A Manager finishes an acceptance that the broker went away under. A turn or a spawn is recorded in several writes. When the answer to one of them was lost, the Manager refused the submission and could leave its goal half recorded. The same submission sent again was then refused for good ("bound but no relay of it is pending"), or a spawn was answered with an agent that never started. The Manager now makes each of these requests again once the broker answers, recognises a write of its own that had landed, and gives a submission that is sent again meanwhile the same acceptance. Endings and withdrawals of a goal are finished in the same way.
- Updated dependencies [85cac7c]
- Updated dependencies [ff33b5c]
- Updated dependencies [7034937]
- Updated dependencies [7ade347]
- Updated dependencies [1cae58b]
- Updated dependencies [0f56794]
- Updated dependencies [5d80926]
- Updated dependencies [5462b97]
- Updated dependencies [8d6ff61]
- Updated dependencies [7bee8f6]
- Updated dependencies [46241db]
  - @cotal-ai/workspace@0.250.0
  - @cotal-ai/core@0.250.0
  - @cotal-ai/lang@0.250.0

## 0.249.2

### Patch Changes

- @cotal-ai/core@0.249.2
  - @cotal-ai/lang@0.249.2
  - @cotal-ai/workspace@0.249.2

## 0.249.1

### Patch Changes

- @cotal-ai/core@0.249.1
  - @cotal-ai/lang@0.249.1
  - @cotal-ai/workspace@0.249.1

## 0.249.0

### Patch Changes

- Updated dependencies [f7bb81d]
- Updated dependencies [681bd75]
- Updated dependencies [f7bb81d]
- Updated dependencies [f7bb81d]
- Updated dependencies [f7bb81d]
- Updated dependencies [f7bb81d]
- Updated dependencies [f7bb81d]
- Updated dependencies [f7bb81d]
- Updated dependencies [f7bb81d]
- Updated dependencies [f7bb81d]
  - @cotal-ai/core@0.249.0
  - @cotal-ai/workspace@0.249.0
  - @cotal-ai/lang@0.249.0

## 0.248.0

### Patch Changes

- Updated dependencies [328af49]
- Updated dependencies [889677b]
- Updated dependencies [7eab1b4]
- Updated dependencies [5f056ae]
- Updated dependencies [0ef4fe4]
- Updated dependencies [6e09eac]
  - @cotal-ai/core@0.248.0
  - @cotal-ai/workspace@0.248.0
  - @cotal-ai/lang@0.248.0

## 0.247.0

### Patch Changes

- Updated dependencies [272a3ec]
- Updated dependencies [69a2e01]
- Updated dependencies [936c0dd]
- Updated dependencies [0cc56d1]
- Updated dependencies [d247cb6]
- Updated dependencies [b4b70f2]
- Updated dependencies [c5faf10]
- Updated dependencies [cd5f068]
- Updated dependencies [251710a]
- Updated dependencies [a99eb07]
  - @cotal-ai/core@0.247.0
  - @cotal-ai/workspace@0.247.0
  - @cotal-ai/lang@0.247.0

## 0.246.0

### Patch Changes

- Updated dependencies [1a3fa14]
- Updated dependencies [becdc6d]
- Updated dependencies [26e111f]
- Updated dependencies [e7600b2]
- Updated dependencies [da0babf]
- Updated dependencies [ec7fff4]
- Updated dependencies [e7600b2]
  - @cotal-ai/core@0.246.0
  - @cotal-ai/workspace@0.246.0
  - @cotal-ai/lang@0.246.0

## 0.245.0

### Minor Changes

- 17fedaa: A helper that a workflow starts normally gets the file permission of the run's starter when its persona names no `capabilities`. Before, it got none. Write `capabilities: []` in the persona to start it without. If the starter loses the permission during the run, the next helper normally starts with what is left, and the run goes on.

### Patch Changes

- Updated dependencies [5863da6]
- Updated dependencies [74f55da]
- Updated dependencies [96789c5]
- Updated dependencies [c392055]
- Updated dependencies [a3a386a]
- Updated dependencies [17fedaa]
- Updated dependencies [9b32152]
- Updated dependencies [1f36ccc]
- Updated dependencies [9d07781]
- Updated dependencies [1299f7e]
- Updated dependencies [f93b202]
- Updated dependencies [3d68c98]
- Updated dependencies [9d07781]
- Updated dependencies [9d07781]
  - @cotal-ai/core@0.245.0
  - @cotal-ai/workspace@0.245.0
  - @cotal-ai/lang@0.245.0

## 0.244.0

### Patch Changes

- Updated dependencies [a497b36]
- Updated dependencies [7e9e256]
  - @cotal-ai/core@0.244.0
  - @cotal-ai/workspace@0.244.0
  - @cotal-ai/lang@0.244.0

## 0.243.1

### Patch Changes

- Updated dependencies [f317653]
  - @cotal-ai/core@0.243.1
  - @cotal-ai/workspace@0.243.1
  - @cotal-ai/lang@0.243.1

## 0.243.0

### Patch Changes

- Updated dependencies [19a1a48]
- Updated dependencies [ffbe916]
- Updated dependencies [e255f4c]
  - @cotal-ai/core@0.243.0
  - @cotal-ai/workspace@0.243.0
  - @cotal-ai/lang@0.243.0

## 0.242.0

### Patch Changes

- 95582e0: A step of a hosted workflow run outlasts a broker that goes away under it. A `turn`, an `ask`, a `spawn`, a `wait` or a `sleep` whose request or read was under way when the broker stopped failed the whole run with "server shutdown", "timeout" or L4026. The request now waits until the broker answers and is made again, and the step goes on where it was. A turn or a spawn without an answer is submitted again under the same goal id with the same content, so the agent gets it once. A deadline that passes in that time still ends its step.
- Updated dependencies [342f474]
- Updated dependencies [071654a]
- Updated dependencies [a10c1f3]
- Updated dependencies [1e5db50]
- Updated dependencies [d9c6652]
  - @cotal-ai/core@0.242.0
  - @cotal-ai/workspace@0.242.0
  - @cotal-ai/lang@0.242.0

## 0.241.0

### Patch Changes

- f6f99e0: A hosted workflow run goes on after the broker refused its sign-in twice in a row, as can happen while a broker comes back up. The run's own connections were given up for good then, so the run stayed `running` and did nothing more until its Manager was started again. A `spawn`, a `turn` or the notice of a question that starts before the Manager serves again now waits up to a minute for it, where it failed the run at once.
- Updated dependencies [8104774]
- Updated dependencies [76447f6]
- Updated dependencies [88c7a18]
- Updated dependencies [9b9aaaf]
- Updated dependencies [23d118a]
- Updated dependencies [21eff9d]
- Updated dependencies [a2e67da]
- Updated dependencies [8013f29]
- Updated dependencies [b02cfd2]
- Updated dependencies [638843b]
- Updated dependencies [8013f29]
- Updated dependencies [e8f7224]
- Updated dependencies [fbff164]
- Updated dependencies [142ef0e]
- Updated dependencies [e5103d0]
  - @cotal-ai/lang@0.241.0
  - @cotal-ai/core@0.241.0
  - @cotal-ai/workspace@0.241.0

## 0.240.0

### Patch Changes

- 4b3c546: Workflow resume now releases the attempt if it times out reading the journal to diagnose a missing run record or to restore pauses or migrated seats. If the broker recorded and acknowledged activation before the Manager's wait ended, the Manager reports that activation even when the attempt's status remains unconfirmed.
- cd77ad0: A workflow turn keeps waiting for its agent through a broker restart or a network break. After any restart of the broker it failed with L4000 "stream not found", because the agents' presence is missing until the space is set up again. After about 40 seconds without a connection it failed with L4026. The agent went on working, and its answer was refused. A `sleep`, a `checkpoint` and an `ask` wait out a break the same way. Each still ends at its own deadline.
- Updated dependencies [64ce5bd]
- Updated dependencies [9dd6a51]
- Updated dependencies [1e19bc4]
- Updated dependencies [6c753c6]
- Updated dependencies [64ca9a9]
- Updated dependencies [73077bd]
- Updated dependencies [4b3c546]
- Updated dependencies [7fe8f42]
- Updated dependencies [cd77ad0]
- Updated dependencies [b6dc3b4]
  - @cotal-ai/workspace@0.240.0
  - @cotal-ai/core@0.240.0
  - @cotal-ai/lang@0.240.0

## 0.239.1

### Patch Changes

- Updated dependencies [5fc407d]
- Updated dependencies [24e3da3]
- Updated dependencies [93c79cb]
- Updated dependencies [b608a24]
- Updated dependencies [d6cb005]
  - @cotal-ai/core@0.239.1
  - @cotal-ai/workspace@0.239.1
  - @cotal-ai/lang@0.239.1

## 0.239.0

### Patch Changes

- Updated dependencies [013ec99]
- Updated dependencies [013ec99]
- Updated dependencies [013ec99]
- Updated dependencies [013ec99]
- Updated dependencies [9d0fc8d]
- Updated dependencies [b5d5e5d]
- Updated dependencies [013ec99]
  - @cotal-ai/workspace@0.239.0
  - @cotal-ai/core@0.239.0
  - @cotal-ai/lang@0.239.0

## 0.238.0

### Patch Changes

- Updated dependencies [5c8b17f]
- Updated dependencies [a8130b6]
- Updated dependencies [15a432d]
- Updated dependencies [de95c84]
  - @cotal-ai/workspace@0.238.0
  - @cotal-ai/core@0.238.0
  - @cotal-ai/lang@0.238.0

## 0.237.0

### Patch Changes

- Updated dependencies [e7b2833]
- Updated dependencies [fbc869c]
- Updated dependencies [91197f6]
- Updated dependencies [d2c72bd]
- Updated dependencies [760c568]
- Updated dependencies [e910333]
- Updated dependencies [039c4e5]
  - @cotal-ai/core@0.237.0
  - @cotal-ai/workspace@0.237.0
  - @cotal-ai/lang@0.237.0

## 0.236.1

### Patch Changes

- @cotal-ai/core@0.236.1
  - @cotal-ai/lang@0.236.1
  - @cotal-ai/workspace@0.236.1

## 0.236.0

### Patch Changes

- Updated dependencies [e9965e6]
- Updated dependencies [a5cdbd9]
- Updated dependencies [436444d]
- Updated dependencies [90ed26d]
- Updated dependencies [3978317]
  - @cotal-ai/workspace@0.236.0
  - @cotal-ai/core@0.236.0
  - @cotal-ai/lang@0.236.0

## 0.235.0

### Patch Changes

- Updated dependencies [db33f59]
- Updated dependencies [ea3c496]
- Updated dependencies [120f035]
- Updated dependencies [ea289f5]
- Updated dependencies [49349e7]
- Updated dependencies [6b64741]
- Updated dependencies [f4006bb]
  - @cotal-ai/core@0.235.0
  - @cotal-ai/workspace@0.235.0
  - @cotal-ai/lang@0.235.0

## 0.234.0

### Patch Changes

- 0dfd0fd: A workflow run whose journal has lost a record gets that as the reason in more cases. When a journal read has waited 20 seconds without a new record, it asks the broker what it has delivered. If at least one record arrived and none is outstanding, the read ends with an error about missing records, which names the first one where it can tell, and not with a client timeout. If reading the journal times out before a resume is activated, the attempt is reported as released and not as failed: nothing was written, and the program did not run in it. A read that failed keeps its own reason when its consumer cannot be removed afterwards.
- Updated dependencies [fd4f16e]
- Updated dependencies [026ce86]
- Updated dependencies [0dfd0fd]
- Updated dependencies [d5f1bfd]
  - @cotal-ai/workspace@0.234.0
  - @cotal-ai/core@0.234.0
  - @cotal-ai/lang@0.234.0

## 0.233.0

### Patch Changes

- e596b76: When the journal refuses more than one row before a workflow run under a Manager ends, the error now names the row that ended the run and carries that refusal's own cause. On language version 2 it could name another one.
- 6bb91d2: When one branch of a `parallel` or a `fanOut` is released or held and a finished step in another branch can then not be recorded, the workflow run now ends with that journal error. Before, it ended as released or held, and the lost row was mentioned nowhere. A run that would be recorded as `released` while it is being moved to another Manager stays `running`, so the next Manager takes it back.
- Updated dependencies [cafb738]
- Updated dependencies [e596b76]
- Updated dependencies [5ad5d54]
- Updated dependencies [28d3db6]
- Updated dependencies [272aa68]
- Updated dependencies [6bb91d2]
  - @cotal-ai/core@0.233.0
  - @cotal-ai/workspace@0.233.0
  - @cotal-ai/lang@0.233.0

## 0.232.1

### Patch Changes

- Updated dependencies [882eac8]
- Updated dependencies [c0c9f47]
- Updated dependencies [ca3528d]
  - @cotal-ai/core@0.232.1
  - @cotal-ai/lang@0.232.1
  - @cotal-ai/workspace@0.232.1

## 0.232.0

### Patch Changes

- cfb2fad: A program that drives workflow runs through the library can release a run before a chosen kind of effect. The optional `beforeEffect` hook gets the kind of the next live effect, such as `spawn`, before it is counted, recorded or started. The run can be resumed later without changing its pins.
- Updated dependencies [737ed99]
- Updated dependencies [e9fdbc0]
- Updated dependencies [cfb2fad]
  - @cotal-ai/core@0.232.0
  - @cotal-ai/workspace@0.232.0
  - @cotal-ai/lang@0.232.0

## 0.231.0

### Patch Changes

- Updated dependencies [b4c93cc]
- Updated dependencies [2be9634]
  - @cotal-ai/workspace@0.231.0
  - @cotal-ai/core@0.231.0
  - @cotal-ai/lang@0.231.0

## 0.230.0

### Patch Changes

- Updated dependencies [1575ff8]
  - @cotal-ai/workspace@0.230.0
  - @cotal-ai/core@0.230.0
  - @cotal-ai/lang@0.230.0

## 0.229.1

### Patch Changes

- @cotal-ai/core@0.229.1
  - @cotal-ai/lang@0.229.1
  - @cotal-ai/workspace@0.229.1

## 0.229.0

### Patch Changes

- @cotal-ai/core@0.229.0
  - @cotal-ai/lang@0.229.0
  - @cotal-ai/workspace@0.229.0

## 0.228.1

### Patch Changes

- 9aac466: A process with both a WebSocket and a TCP connection, for example to a Cotal Cloud space and a local one, now reconnects both after a broker restart or a network break. Before, the connection opened first redialed with the other one's transport and stayed offline for about three minutes. The NATS client packages move together from 3.4.0 to 3.5.0, which ties the transport to each connection.
- Updated dependencies [be910f8]
- Updated dependencies [9aac466]
- Updated dependencies [43fc42c]
- Updated dependencies [28f485c]
  - @cotal-ai/core@0.228.1
  - @cotal-ai/workspace@0.228.1
  - @cotal-ai/lang@0.228.1

## 0.228.0

### Patch Changes

- Updated dependencies [ee2389d]
- Updated dependencies [f974793]
  - @cotal-ai/workspace@0.228.0
  - @cotal-ai/core@0.228.0
  - @cotal-ai/lang@0.228.0

## 0.227.1

### Patch Changes

- @cotal-ai/core@0.227.1
  - @cotal-ai/lang@0.227.1
  - @cotal-ai/workspace@0.227.1

## 0.227.0

### Patch Changes

- Updated dependencies [e212804]
- Updated dependencies [3dd94b1]
- Updated dependencies [0ceaf10]
- Updated dependencies [7c58647]
  - @cotal-ai/workspace@0.227.0
  - @cotal-ai/core@0.227.0
  - @cotal-ai/lang@0.227.0

## 0.226.0

### Patch Changes

- Updated dependencies [9f4407f]
- Updated dependencies [b559c93]
  - @cotal-ai/core@0.226.0
  - @cotal-ai/workspace@0.226.0
  - @cotal-ai/lang@0.226.0

## 0.225.0

### Patch Changes

- Updated dependencies [cb082b4]
  - @cotal-ai/workspace@0.225.0
  - @cotal-ai/core@0.225.0
  - @cotal-ai/lang@0.225.0

## 0.224.7

### Patch Changes

- Updated dependencies [ccfecbc]
  - @cotal-ai/core@0.224.7
  - @cotal-ai/workspace@0.224.7
  - @cotal-ai/lang@0.224.7

## 0.224.6

### Patch Changes

- Updated dependencies [6d074e1]
  - @cotal-ai/core@0.224.6
  - @cotal-ai/workspace@0.224.6
  - @cotal-ai/lang@0.224.6

## 0.224.5

### Patch Changes

- Updated dependencies [98ec88b]
- Updated dependencies [e44289b]
- Updated dependencies [74d35e0]
  - @cotal-ai/core@0.224.5
  - @cotal-ai/workspace@0.224.5
  - @cotal-ai/lang@0.224.5

## 0.224.4

### Patch Changes

- c7deb32: `cotal run` on a Manager with too many recorded runs for one reply names the command that reads the list page by page. Before, it only said that the broker's payload limit is too small.
- @cotal-ai/core@0.224.4
  - @cotal-ai/lang@0.224.4
  - @cotal-ai/workspace@0.224.4

## 0.224.3

### Patch Changes

- Updated dependencies [464d1f0]
- Updated dependencies [d1556c8]
  - @cotal-ai/core@0.224.3
  - @cotal-ai/workspace@0.224.3
  - @cotal-ai/lang@0.224.3

## 0.224.2

### Patch Changes

- @cotal-ai/core@0.224.2
  - @cotal-ai/lang@0.224.2
  - @cotal-ai/workspace@0.224.2

## 0.224.1

### Patch Changes

- Updated dependencies [5717720]
  - @cotal-ai/core@0.224.1
  - @cotal-ai/workspace@0.224.1
  - @cotal-ai/lang@0.224.1

## 0.224.0

### Patch Changes

- Updated dependencies [7e0bb8b]
  - @cotal-ai/core@0.224.0
  - @cotal-ai/workspace@0.224.0
  - @cotal-ai/lang@0.224.0

## 0.223.1

### Patch Changes

- @cotal-ai/core@0.223.1
  - @cotal-ai/lang@0.223.1
  - @cotal-ai/workspace@0.223.1

## 0.223.0

### Patch Changes

- Updated dependencies [ce8cd2e]
- Updated dependencies [1e6ed18]
- Updated dependencies [81f374e]
- Updated dependencies [5875ecb]
  - @cotal-ai/core@0.223.0
  - @cotal-ai/workspace@0.223.0
  - @cotal-ai/lang@0.223.0

## 0.222.0

### Patch Changes

- 890024b: A workflow turn whose answer was never saved now ends. When an agent answered in time but the manager restarted, or its save was refused, before the answer was recorded, the turn stayed pending for good: the manager read it again every 5 seconds, and every later manager with the same ID picked it up. The agent can still retry for five minutes past the deadline. After that the manager records the turn as `uncertain`, with the reason, and stops reading it. A run sees the catchable `L4003`.
- Updated dependencies [2250445]
- Updated dependencies [07c140d]
- Updated dependencies [bd6e946]
- Updated dependencies [fea3f61]
- Updated dependencies [34a1a54]
- Updated dependencies [0695e12]
- Updated dependencies [ebaec0a]
  - @cotal-ai/workspace@0.222.0
  - @cotal-ai/core@0.222.0
  - @cotal-ai/lang@0.222.0

## 0.221.0

### Patch Changes

- @cotal-ai/core@0.221.0
  - @cotal-ai/lang@0.221.0
  - @cotal-ai/workspace@0.221.0

## 0.220.0

### Patch Changes

- Updated dependencies [1f37847]
- Updated dependencies [57572ef]
- Updated dependencies [52c5bf2]
- Updated dependencies [4fd3bac]
  - @cotal-ai/workspace@0.220.0
  - @cotal-ai/core@0.220.0
  - @cotal-ai/lang@0.220.0

## 0.219.1

### Patch Changes

- Updated dependencies [d794ac6]
- Updated dependencies [d794ac6]
  - @cotal-ai/core@0.219.1
  - @cotal-ai/workspace@0.219.1
  - @cotal-ai/lang@0.219.1

## 0.219.0

### Patch Changes

- Updated dependencies [36573cf]
- Updated dependencies [8a68caf]
- Updated dependencies [1f58e59]
- Updated dependencies [1e6a93f]
  - @cotal-ai/core@0.219.0
  - @cotal-ai/workspace@0.219.0
  - @cotal-ai/lang@0.219.0

## 0.218.0

### Patch Changes

- Updated dependencies [d71a2aa]
- Updated dependencies [8097574]
  - @cotal-ai/core@0.218.0
  - @cotal-ai/workspace@0.218.0
  - @cotal-ai/lang@0.218.0

## 0.217.0

### Patch Changes

- Updated dependencies [22d0396]
  - @cotal-ai/core@0.217.0
  - @cotal-ai/workspace@0.217.0
  - @cotal-ai/lang@0.217.0

## 0.216.0

### Patch Changes

- @cotal-ai/core@0.216.0
  - @cotal-ai/lang@0.216.0
  - @cotal-ai/workspace@0.216.0

## 0.215.0

### Patch Changes

- Updated dependencies [d751603]
- Updated dependencies [9c0b435]
- Updated dependencies [5b65223]
- Updated dependencies [90bf2de]
- Updated dependencies [2aa2b3f]
- Updated dependencies [0455e35]
- Updated dependencies [b03dc27]
- Updated dependencies [41c1410]
  - @cotal-ai/core@0.215.0
  - @cotal-ai/workspace@0.215.0
  - @cotal-ai/lang@0.215.0

## 0.214.0

### Patch Changes

- Updated dependencies [987541f]
  - @cotal-ai/core@0.214.0
  - @cotal-ai/workspace@0.214.0
  - @cotal-ai/lang@0.214.0

## 0.213.2

### Patch Changes

- Updated dependencies [f1b7f41]
- Updated dependencies [d72df61]
  - @cotal-ai/core@0.213.2
  - @cotal-ai/workspace@0.213.2
  - @cotal-ai/lang@0.213.2

## 0.213.1

### Patch Changes

- Updated dependencies [39bc23e]
- Updated dependencies [8f5e1a6]
  - @cotal-ai/core@0.213.1
  - @cotal-ai/workspace@0.213.1
  - @cotal-ai/lang@0.213.1

## 0.213.0

### Patch Changes

- Updated dependencies [dac9ca7]
- Updated dependencies [04b545b]
- Updated dependencies [45a5a0b]
- Updated dependencies [f8873a2]
  - @cotal-ai/core@0.213.0
  - @cotal-ai/workspace@0.213.0
  - @cotal-ai/lang@0.213.0

## 0.212.0

### Patch Changes

- Updated dependencies [beeea77]
- Updated dependencies [05252ef]
  - @cotal-ai/core@0.212.0
  - @cotal-ai/workspace@0.212.0
  - @cotal-ai/lang@0.212.0

## 0.211.3

### Patch Changes

- Updated dependencies [933fd47]
  - @cotal-ai/core@0.211.3
  - @cotal-ai/workspace@0.211.3
  - @cotal-ai/lang@0.211.3

## 0.211.2

### Patch Changes

- Updated dependencies [c6bea2f]
- Updated dependencies [98a28ff]
- Updated dependencies [41a52a1]
- Updated dependencies [0eff7a2]
- Updated dependencies [3eb96a9]
- Updated dependencies [d62340c]
- Updated dependencies [3fc07ff]
  - @cotal-ai/core@0.211.2
  - @cotal-ai/workspace@0.211.2
  - @cotal-ai/lang@0.211.2

## 0.211.1

### Patch Changes

- @cotal-ai/core@0.211.1
  - @cotal-ai/lang@0.211.1
  - @cotal-ai/workspace@0.211.1

## 0.211.0

### Patch Changes

- Updated dependencies [0a87edb]
- Updated dependencies [7a4c1be]
- Updated dependencies [e7f2c9f]
  - @cotal-ai/core@0.211.0
  - @cotal-ai/workspace@0.211.0
  - @cotal-ai/lang@0.211.0

## 0.210.0

### Patch Changes

- Updated dependencies [7b4ee24]
- Updated dependencies [8251589]
- Updated dependencies [773f5f9]
- Updated dependencies [b7d4322]
- Updated dependencies [97eb66a]
- Updated dependencies [5c12727]
- Updated dependencies [3c38fe9]
- Updated dependencies [512a84d]
  - @cotal-ai/core@0.210.0
  - @cotal-ai/workspace@0.210.0
  - @cotal-ai/lang@0.210.0

## 0.209.0

### Patch Changes

- Updated dependencies [10cf0e7]
  - @cotal-ai/core@0.209.0
  - @cotal-ai/workspace@0.209.0
  - @cotal-ai/lang@0.209.0

## 0.208.0

### Patch Changes

- Updated dependencies [a9168b0]
- Updated dependencies [ba56fe0]
- Updated dependencies [9d53c6a]
- Updated dependencies [3321862]
- Updated dependencies [2dfb6eb]
- Updated dependencies [3f28695]
  - @cotal-ai/core@0.208.0
  - @cotal-ai/workspace@0.208.0
  - @cotal-ai/lang@0.208.0

## 0.207.0

### Minor Changes

- ed93c35: `MeshHandler.discharge` and the handler passed to `commitMigration` require a second argument: `"discharge"` for a run's own sweep, `"migration"` for a person's migration. A workflow run that ends leaves up a seat spawned with `onFork: "adopt"`, including one on a race branch that lost, and a migration's `--release` despawns it.

### Patch Changes

- 7203267: A hosted Manager that holds custodied seats or sleeping seats moves onto an updated runtime together with its active workflows, without ending a seat or losing workflow progress.
  
  The machine daemon checks the replacement's installed entry and its sign-in before it releases anything. Custodied seats are released to the replacement, which adopts them and retries in the background. An active workflow is handed over between two effects and resumes on the replacement at its next step.
- ed93c35: A workflow run that fails ends the seats it spawned, as a completed run does. A released run keeps its seats.
- Updated dependencies [f13a693]
- Updated dependencies [54b1997]
- Updated dependencies [5cd8aaf]
- Updated dependencies [468a21c]
- Updated dependencies [bcab779]
- Updated dependencies [8f40ec2]
- Updated dependencies [4d562ac]
- Updated dependencies [7203267]
- Updated dependencies [2eb83f3]
- Updated dependencies [2e29a61]
- Updated dependencies [d3239b7]
- Updated dependencies [4545803]
- Updated dependencies [0fd8187]
- Updated dependencies [c41bdc4]
- Updated dependencies [2f0ad18]
- Updated dependencies [462f37c]
- Updated dependencies [bb13bb7]
- Updated dependencies [abfc6d7]
- Updated dependencies [bd30212]
  - @cotal-ai/core@0.207.0
  - @cotal-ai/workspace@0.207.0
  - @cotal-ai/lang@0.207.0

## 0.206.0

### Patch Changes

- Updated dependencies [d440d6a]
- Updated dependencies [7c4515f]
- Updated dependencies [f17d698]
- Updated dependencies [29b892a]
- Updated dependencies [719af3c]
  - @cotal-ai/workspace@0.206.0
  - @cotal-ai/core@0.206.0
  - @cotal-ai/lang@0.206.0

## 0.205.2

### Patch Changes

- Updated dependencies [7c0e519]
- Updated dependencies [64df901]
- Updated dependencies [10f5d38]
  - @cotal-ai/workspace@0.205.2
  - @cotal-ai/core@0.205.2
  - @cotal-ai/lang@0.205.2

## 0.205.1

### Patch Changes

- Updated dependencies [e167d8e]
- Updated dependencies [9c0ee4d]
  - @cotal-ai/core@0.205.1
  - @cotal-ai/workspace@0.205.1
  - @cotal-ai/lang@0.205.1

## 0.205.0

### Patch Changes

- Updated dependencies [ac4e910]
  - @cotal-ai/core@0.205.0
  - @cotal-ai/workspace@0.205.0
  - @cotal-ai/lang@0.205.0

## 0.204.0

### Patch Changes

- Updated dependencies [98e6b79]
  - @cotal-ai/core@0.204.0
  - @cotal-ai/workspace@0.204.0
  - @cotal-ai/lang@0.204.0

## 0.203.6

### Patch Changes

- @cotal-ai/core@0.203.6
  - @cotal-ai/lang@0.203.6
  - @cotal-ai/workspace@0.203.6

## 0.203.5

### Patch Changes

- Updated dependencies [e2b2354]
  - @cotal-ai/core@0.203.5
  - @cotal-ai/workspace@0.203.5
  - @cotal-ai/lang@0.203.5

## 0.203.4

### Patch Changes

- Updated dependencies [e4f71bc]
  - @cotal-ai/core@0.203.4
  - @cotal-ai/workspace@0.203.4
  - @cotal-ai/lang@0.203.4

## 0.203.3

### Patch Changes

- @cotal-ai/core@0.203.3
  - @cotal-ai/lang@0.203.3
  - @cotal-ai/workspace@0.203.3

## 0.203.2

### Patch Changes

- Updated dependencies [7758150]
  - @cotal-ai/core@0.203.2
  - @cotal-ai/workspace@0.203.2
  - @cotal-ai/lang@0.203.2

## 0.203.1

### Patch Changes

- Updated dependencies [0a5a392]
- Updated dependencies [397cb36]
- Updated dependencies [c7bf595]
  - @cotal-ai/core@0.203.1
  - @cotal-ai/workspace@0.203.1
  - @cotal-ai/lang@0.203.1

## 0.203.0

### Minor Changes

- 0c14c06: A `run-status` step row names the agents the step produced or addressed, as `agents`. A settled `spawn` or `participant` names the agent it made, a `turn`, `ask` or `monitor` the agent it addressed, and a `notify` every agent it told. An `ask` and a `notify` now record that agent with the step. This changes the Manager browser contract to revision 65 without changing who can read a run.

### Patch Changes

- Updated dependencies [a4a0469]
- Updated dependencies [0c14c06]
  - @cotal-ai/workspace@0.203.0
  - @cotal-ai/core@0.203.0
  - @cotal-ai/lang@0.203.0

## 0.202.8

### Patch Changes

- 3132fa1: A hosted run whose broker link drops while it reads its own journal around an effect now carries on once the link is back, instead of staying silent for as long as the outage lasts. The read of a run's journal waited on the broker's 15 second expiry with no client deadline of its own, so a link cut during it was never reported; it now ends with a timeout 5 seconds after the expiry, and the runtime reads the journal again when a read ends that way, both before an effect and after the effect records a binding, as it already does for pause reads. A read that fails for any other reason fails as before, and six reads in a row that go unanswered fail the step with L4026.
- Updated dependencies [3132fa1]
  - @cotal-ai/core@0.202.8
  - @cotal-ai/workspace@0.202.8
  - @cotal-ai/lang@0.202.8

## 0.202.7

### Patch Changes

- Updated dependencies [4644446]
  - @cotal-ai/core@0.202.7
  - @cotal-ai/workspace@0.202.7
  - @cotal-ai/lang@0.202.7

## 0.202.6

### Patch Changes

- Updated dependencies [1d05ce5]
  - @cotal-ai/core@0.202.6
  - @cotal-ai/workspace@0.202.6
  - @cotal-ai/lang@0.202.6

## 0.202.5

### Patch Changes

- @cotal-ai/core@0.202.5
  - @cotal-ai/lang@0.202.5
  - @cotal-ai/workspace@0.202.5

## 0.202.4

### Patch Changes

- Updated dependencies [892f704]
- Updated dependencies [bb14cb5]
- Updated dependencies [76998d2]
  - @cotal-ai/core@0.202.4
  - @cotal-ai/workspace@0.202.4
  - @cotal-ai/lang@0.202.4

## 0.202.3

### Patch Changes

- @cotal-ai/core@0.202.3
  - @cotal-ai/lang@0.202.3
  - @cotal-ai/workspace@0.202.3

## 0.202.2

### Patch Changes

- @cotal-ai/core@0.202.2
  - @cotal-ai/lang@0.202.2
  - @cotal-ai/workspace@0.202.2

## 0.202.1

### Patch Changes

- fb1ed90: A hosted run's channel wait now reads the run's admission again before it returns the messages a fetch brought back, as SPEC 14.8 requires. Before, the admission was read only before the fetch, so a message that arrived during the fetch's two-second poll reached a run revoked during that poll.
- Updated dependencies [ebe7144]
  - @cotal-ai/core@0.202.1
  - @cotal-ai/workspace@0.202.1
  - @cotal-ai/lang@0.202.1

## 0.202.0

### Patch Changes

- Updated dependencies [13a4a64]
- Updated dependencies [697bde4]
- Updated dependencies [5699a4b]
- Updated dependencies [454dbb0]
- Updated dependencies [6ca5463]
  - @cotal-ai/core@0.202.0
  - @cotal-ai/workspace@0.202.0
  - @cotal-ai/lang@0.202.0

## 0.201.1

### Patch Changes

- @cotal-ai/core@0.201.1
  - @cotal-ai/lang@0.201.1
  - @cotal-ai/workspace@0.201.1

## 0.201.0

### Minor Changes

- 19f1411: `run-status` accepts `outline: true` and then answers with the recorded program's outline: every step its source writes, nested the way step keys nest. A viewer can draw the whole program before its run reaches it. A program the answering Manager refuses to parse is reported as `outlineUnreadable` beside its hash. The Manager contract is revision 63.

### Patch Changes

- Updated dependencies [19f1411]
- Updated dependencies [19f1411]
  - @cotal-ai/lang@0.201.0
  - @cotal-ai/core@0.201.0
  - @cotal-ai/workspace@0.201.0

## 0.200.0

### Patch Changes

- Updated dependencies [4116e42]
- Updated dependencies [4116e42]
- Updated dependencies [4116e42]
  - @cotal-ai/core@0.200.0
  - @cotal-ai/workspace@0.200.0
  - @cotal-ai/lang@0.200.0

## 0.199.7

### Patch Changes

- Updated dependencies [a368b45]
- Updated dependencies [859632f]
  - @cotal-ai/workspace@0.199.7
  - @cotal-ai/lang@0.199.7
  - @cotal-ai/core@0.199.7

## 0.199.6

### Patch Changes

- Updated dependencies [5af2e10]
- Updated dependencies [b6152ec]
  - @cotal-ai/workspace@0.199.6
  - @cotal-ai/core@0.199.6
  - @cotal-ai/lang@0.199.6

## 0.199.5

### Patch Changes

- Updated dependencies [57e13bb]
- Updated dependencies [dd49032]
- Updated dependencies [c6c41ed]
  - @cotal-ai/workspace@0.199.5
  - @cotal-ai/core@0.199.5
  - @cotal-ai/lang@0.199.5

## 0.199.4

### Patch Changes

- @cotal-ai/core@0.199.4
  - @cotal-ai/lang@0.199.4
  - @cotal-ai/workspace@0.199.4

## 0.199.3

### Patch Changes

- @cotal-ai/core@0.199.3
  - @cotal-ai/lang@0.199.3
  - @cotal-ai/workspace@0.199.3

## 0.199.2

### Patch Changes

- Updated dependencies [72caf00]
  - @cotal-ai/core@0.199.2
  - @cotal-ai/workspace@0.199.2
  - @cotal-ai/lang@0.199.2

## 0.199.1

### Patch Changes

- @cotal-ai/core@0.199.1
  - @cotal-ai/lang@0.199.1
  - @cotal-ai/workspace@0.199.1

## 0.199.0

### Patch Changes

- Updated dependencies [285794c]
- Updated dependencies [82d5a36]
- Updated dependencies [ffcbab5]
- Updated dependencies [f103cb0]
- Updated dependencies [ffcbab5]
- Updated dependencies [64f885c]
- Updated dependencies [301e213]
  - @cotal-ai/core@0.199.0
  - @cotal-ai/workspace@0.199.0
  - @cotal-ai/lang@0.199.0

## 0.198.0

### Patch Changes

- Updated dependencies [b8f0fef]
- Updated dependencies [1ec212a]
- Updated dependencies [8d7f825]
- Updated dependencies [edb6664]
- Updated dependencies [b05210b]
- Updated dependencies [012a127]
- Updated dependencies [d0a69e4]
  - @cotal-ai/core@0.198.0
  - @cotal-ai/workspace@0.198.0
  - @cotal-ai/lang@0.198.0

## 0.197.1

### Patch Changes

- Updated dependencies [31d0d96]
  - @cotal-ai/workspace@0.197.1
  - @cotal-ai/core@0.197.1
  - @cotal-ai/lang@0.197.1

## 0.197.0

### Patch Changes

- Updated dependencies [7f8807b]
- Updated dependencies [fd2b793]
- Updated dependencies [40c86bb]
- Updated dependencies [1b4c40a]
- Updated dependencies [9240325]
  - @cotal-ai/workspace@0.197.0
  - @cotal-ai/core@0.197.0
  - @cotal-ai/lang@0.197.0

## 0.196.0

### Patch Changes

- Updated dependencies [e416666]
- Updated dependencies [2f42199]
- Updated dependencies [d094b0c]
- Updated dependencies [5b11c07]
- Updated dependencies [241fb0c]
- Updated dependencies [b93a11e]
- Updated dependencies [025ae27]
- Updated dependencies [16079b6]
- Updated dependencies [b16c75e]
  - @cotal-ai/core@0.196.0
  - @cotal-ai/workspace@0.196.0
  - @cotal-ai/lang@0.196.0

## 0.195.0

### Patch Changes

- Updated dependencies [2d95004]
  - @cotal-ai/workspace@0.195.0
  - @cotal-ai/core@0.195.0
  - @cotal-ai/lang@0.195.0

## 0.194.0

### Patch Changes

- Updated dependencies [bd423aa]
- Updated dependencies [d60d6d3]
- Updated dependencies [4bafe54]
- Updated dependencies [40dbfb0]
- Updated dependencies [210c1b4]
- Updated dependencies [ae8b47f]
- Updated dependencies [5ef9fd0]
- Updated dependencies [e7587ef]
- Updated dependencies [672f458]
- Updated dependencies [c6a5438]
- Updated dependencies [2a5e1d9]
  - @cotal-ai/workspace@0.194.0
  - @cotal-ai/core@0.194.0
  - @cotal-ai/lang@0.194.0

## 0.193.1

### Patch Changes

- Updated dependencies [5076c22]
  - @cotal-ai/workspace@0.193.1
  - @cotal-ai/core@0.193.1
  - @cotal-ai/lang@0.193.1

## 0.193.0

### Patch Changes

- Updated dependencies [93b87ad]
- Updated dependencies [5731bb2]
- Updated dependencies [3ee646e]
- Updated dependencies [8e93317]
- Updated dependencies [442a616]
- Updated dependencies [340c237]
- Updated dependencies [2e030f0]
- Updated dependencies [07a5b9a]
- Updated dependencies [253ee13]
- Updated dependencies [0a93307]
- Updated dependencies [75d84a4]
- Updated dependencies [0bafb85]
- Updated dependencies [19ca372]
- Updated dependencies [dc71cca]
- Updated dependencies [266fb23]
- Updated dependencies [8847fce]
- Updated dependencies [0649c1b]
- Updated dependencies [7cfb917]
- Updated dependencies [1165bfa]
- Updated dependencies [418acaa]
- Updated dependencies [b160b3c]
- Updated dependencies [9cf50b0]
- Updated dependencies [c5b90f0]
- Updated dependencies [7413e98]
- Updated dependencies [77b1120]
- Updated dependencies [329441e]
- Updated dependencies [5f78961]
- Updated dependencies [6ba071c]
- Updated dependencies [9b67c97]
- Updated dependencies [0752230]
  - @cotal-ai/core@0.193.0
  - @cotal-ai/workspace@0.193.0
  - @cotal-ai/lang@0.193.0

## 0.192.0

### Patch Changes

- 1686957: Retry the same checkpoint answer after an interruption without changing its original filing time.
- 3be50e0: Keep workflows running when an update removes the previous release files before the first worker starts.
- Updated dependencies [514ac83]
- Updated dependencies [f9d2250]
- Updated dependencies [3190afb]
- Updated dependencies [7656b13]
- Updated dependencies [8279621]
- Updated dependencies [80e3722]
- Updated dependencies [7503f8c]
- Updated dependencies [2adf323]
- Updated dependencies [440df45]
- Updated dependencies [e4ce290]
- Updated dependencies [f1c71d7]
- Updated dependencies [e71774a]
- Updated dependencies [84d6d95]
- Updated dependencies [37a1e8f]
- Updated dependencies [cfecdb5]
- Updated dependencies [2270745]
- Updated dependencies [425276a]
- Updated dependencies [1686957]
- Updated dependencies [2338abf]
- Updated dependencies [9affd39]
- Updated dependencies [4e2a411]
- Updated dependencies [01c3b9a]
- Updated dependencies [3be50e0]
- Updated dependencies [ec42adc]
- Updated dependencies [ef3710b]
- Updated dependencies [41f3259]
- Updated dependencies [65db4ce]
- Updated dependencies [b094ade]
- Updated dependencies [8953706]
- Updated dependencies [40024db]
- Updated dependencies [8100f4f]
  - @cotal-ai/core@0.192.0
  - @cotal-ai/workspace@0.192.0
  - @cotal-ai/lang@0.192.0

## 0.191.0

### Patch Changes

- Updated dependencies [1a05f34]
- Updated dependencies [c090b36]
- Updated dependencies [d147eb7]
- Updated dependencies [937fcd5]
- Updated dependencies [6a5dabc]
- Updated dependencies [72ef791]
- Updated dependencies [da23916]
- Updated dependencies [4f09783]
- Updated dependencies [8e2ac82]
- Updated dependencies [07768d9]
- Updated dependencies [c8b942f]
- Updated dependencies [a5b4ca9]
  - @cotal-ai/workspace@0.191.0
  - @cotal-ai/core@0.191.0
  - @cotal-ai/lang@0.191.0

## 0.190.0

### Patch Changes

- Updated dependencies [cbe2ead]
- Updated dependencies [8cd3e14]
  - @cotal-ai/workspace@0.190.0
  - @cotal-ai/core@0.190.0
  - @cotal-ai/lang@0.190.0

## 0.189.0

### Patch Changes

- Updated dependencies [0982c40]
- Updated dependencies [3f89b81]
- Updated dependencies [7eefa52]
- Updated dependencies [1c4ef90]
- Updated dependencies [511b903]
- Updated dependencies [f9ad12e]
- Updated dependencies [a6d8358]
  - @cotal-ai/workspace@0.189.0
  - @cotal-ai/core@0.189.0
  - @cotal-ai/lang@0.189.0

## 0.188.0

### Patch Changes

- 68ddaaf: When a local workflow start or resume rejects an output flag, tell the operator to remove it and keep the original command.
- d957097: Validate the Manager pin before suggesting how to recover a missing or invalid workflow journal ID.
- Updated dependencies [d03e33d]
- Updated dependencies [3be79f6]
  - @cotal-ai/core@0.188.0
  - @cotal-ai/workspace@0.188.0
  - @cotal-ai/lang@0.188.0

## 0.187.0

### Patch Changes

- 9a2bc11: Explain how to correct an invalid JSON value when answering or amending a workflow checkpoint. Keep the original target and options, and leave validation unchanged.
- Updated dependencies [fe5fd90]
- Updated dependencies [e11880c]
- Updated dependencies [052b2e6]
- Updated dependencies [9f3b4a3]
- Updated dependencies [cd4fb7e]
- Updated dependencies [fabffb4]
  - @cotal-ai/core@0.187.0
  - @cotal-ai/workspace@0.187.0
  - @cotal-ai/lang@0.187.0

## 0.186.0

### Patch Changes

- a78d31e: Explain that restarting a stopped broker-only stack does not restore workflow hosting. Keep its broker-only restart command and tell the operator to check for a Manager in that space before retrying a hosted start.
- f2d4acb: Keep the selected space, broker and endpoint when pointing to a failed local workflow's journal so the suggested read finds the run from another project.
- 04c782f: Show asleep agents in rosters, explain why fresh prompts cannot reach them, and confirm that direct messages are stored without claiming delivery.
- 6f6be2c: Retry a working-directory lookup once on the same manager if it times out before a placed workflow spawn is submitted.
- 08dfb0a: Keep a dash-leading run ID after the option separator in the retry suggested by `run check`, so following the retry checks that ID instead of interpreting it as a flag.
- Updated dependencies [66f04b1]
- Updated dependencies [36e7ef0]
- Updated dependencies [b5fc479]
- Updated dependencies [dd33a67]
- Updated dependencies [93f8898]
- Updated dependencies [62ec794]
- Updated dependencies [04c782f]
- Updated dependencies [a562e47]
- Updated dependencies [89b5e7b]
- Updated dependencies [323c567]
- Updated dependencies [4911ab8]
- Updated dependencies [9e4951e]
- Updated dependencies [1b62470]
- Updated dependencies [7e343ea]
- Updated dependencies [2e32f1c]
- Updated dependencies [2d43343]
- Updated dependencies [28c648d]
  - @cotal-ai/workspace@0.186.0
  - @cotal-ai/core@0.186.0
  - @cotal-ai/lang@0.186.0

## 0.185.4

### Patch Changes

- Updated dependencies [bc98da9]
- Updated dependencies [276a45c]
- Updated dependencies [ebec939]
- Updated dependencies [9eab67e]
- Updated dependencies [6fd843a]
  - @cotal-ai/workspace@0.185.4
  - @cotal-ai/core@0.185.4
  - @cotal-ai/lang@0.185.4

## 0.185.3

### Patch Changes

- Updated dependencies [d8ecbea]
- Updated dependencies [93503d4]
- Updated dependencies [c7dc5ee]
- Updated dependencies [d302c96]
- Updated dependencies [23179fa]
- Updated dependencies [d9833df]
  - @cotal-ai/workspace@0.185.3
  - @cotal-ai/core@0.185.3
  - @cotal-ai/lang@0.185.3

## 0.185.2

### Patch Changes

- 003db70: `cotal run` lists the runs recorded in a space without reading the rest of that space's record store, so a store that has grown for days still answers inside the list budget. A list that still misses its budget says it may miss it again and names `cotal run --page --on <instance>`, which needs a manager at contract revision 29 or later. `--creds` prints as `<file>`, and a server address that carries credentials is left out.
- fb57ecd: Keep the selected space, broker, Manager and output format on the diagnostic read suggested when a hosted workflow request finds no responder.
- Updated dependencies [4e0a555]
- Updated dependencies [109b352]
- Updated dependencies [5d4ad53]
- Updated dependencies [003db70]
  - @cotal-ai/workspace@0.185.2
  - @cotal-ai/core@0.185.2
  - @cotal-ai/lang@0.185.2

## 0.185.1

### Patch Changes

- bdfa4e4: Keep the selected broker, caller and output format when a hosted workflow answer or amendment points to the journal for a missing step.
- 6473266: Keep the target and output format in the run list suggested when a hosted answer or amendment has a malformed run ID.
- 816333b: Preserve the error code when a command reports a failure alongside its findings, including credential health checks. Keep the findings and diagnostic text out of command telemetry.
- Updated dependencies [ec13d0c]
- Updated dependencies [8ffcff5]
- Updated dependencies [8ffcff5]
- Updated dependencies [33722af]
- Updated dependencies [816333b]
  - @cotal-ai/workspace@0.185.1
  - @cotal-ai/core@0.185.1
  - @cotal-ai/lang@0.185.1

## 0.185.0

### Patch Changes

- 4def782: Report an invalid offline workflow as a validation refusal in command telemetry. The file name and detailed findings stay in the local report.
- Updated dependencies [4def782]
- Updated dependencies [9708a08]
- Updated dependencies [658b202]
  - @cotal-ai/workspace@0.185.0
  - @cotal-ai/core@0.185.0
  - @cotal-ai/lang@0.185.0

## 0.184.1

### Patch Changes

- 48f3312: When a workflow inventory page needs a Manager ID, or a hosted run command rejects a malformed ID, point to the roster in the requested space, broker and output format. Keep private broker and caller details out of the advice.
- Updated dependencies [0a2d3dd]
- Updated dependencies [c3e56b3]
- Updated dependencies [7c5c7ff]
  - @cotal-ai/workspace@0.184.1
  - @cotal-ai/core@0.184.1
  - @cotal-ai/lang@0.184.1

## 0.184.0

### Patch Changes

- 4974e08: Report a conflict when local workflow resume receives a file that differs from the recorded program, and explain how to resume with the original source.
- Updated dependencies [68fc37d]
- Updated dependencies [14aa844]
- Updated dependencies [f9301f2]
- Updated dependencies [902f3c3]
- Updated dependencies [35fa703]
- Updated dependencies [50b7040]
- Updated dependencies [e693bb2]
- Updated dependencies [56ff3d1]
- Updated dependencies [6e28100]
- Updated dependencies [5efbfdc]
- Updated dependencies [274a820]
- Updated dependencies [aa7d8a2]
- Updated dependencies [ec3c29f]
  - @cotal-ai/core@0.184.0
  - @cotal-ai/workspace@0.184.0
  - @cotal-ai/lang@0.184.0

## 0.183.1

### Patch Changes

- Updated dependencies [c049810]
- Updated dependencies [99e5057]
  - @cotal-ai/workspace@0.183.1
  - @cotal-ai/core@0.183.1
  - @cotal-ai/lang@0.183.1

## 0.183.0

### Patch Changes

- 040b05d: Resuming an unknown hosted run now suggests the inventory command with the broker, credentials and output format the caller used, instead of dropping them.
- Updated dependencies [a0e9aae]
- Updated dependencies [c3236a3]
- Updated dependencies [335d8e9]
- Updated dependencies [447e860]
- Updated dependencies [6930623]
- Updated dependencies [0c10988]
- Updated dependencies [067ff29]
- Updated dependencies [06629ca]
  - @cotal-ai/core@0.183.0
  - @cotal-ai/workspace@0.183.0
  - @cotal-ai/lang@0.183.0

## 0.182.1

### Patch Changes

- e0b4c97: When a hosted workflow resume is missing its run ID, the suggested run list keeps the original target and output format.
- 82fd7c4: Commands such as `run plan`, `space show`, and `persona show` tell you to drop an unknown option when you have already supplied all their arguments.
- Updated dependencies [8495df7]
- Updated dependencies [8eead0e]
- Updated dependencies [5117d48]
- Updated dependencies [2af983b]
- Updated dependencies [c27ddc1]
- Updated dependencies [8a9ffeb]
- Updated dependencies [287b874]
  - @cotal-ai/workspace@0.182.1
  - @cotal-ai/core@0.182.1
  - @cotal-ai/lang@0.182.1

## 0.182.0

### Minor Changes

- 0c9e27a: Messages carrying reserved stored-message headers are dropped, so send a fresh message without those headers instead of forwarding the stored delivery.

### Patch Changes

- be4c3bf: Read workflow journals directly with `cotal run show` on an open broker without a manager, unless the command explicitly selects a manager.
- 609c84d: When a hosted workflow resume rejects a malformed run ID, its suggested list now looks up runs on the original target.
- 89b3d2a: Keep the broker override and output format in the run list command suggested when a local checkpoint answer or amendment names a missing run.
- 717b50c: When `cotal run resume --local` cannot find the run, it reports `TARGET_NOT_FOUND` and points to the local inventory for the same target.
- 3f6cfef: The JSON workflow list on a broker-only open mesh reports that records were not checked and points to the direct read with `--local`.
- Updated dependencies [ecd506f]
- Updated dependencies [896100c]
- Updated dependencies [77a02cd]
- Updated dependencies [1d10f92]
- Updated dependencies [7ef585e]
- Updated dependencies [48b6414]
- Updated dependencies [423aa24]
- Updated dependencies [1f37adb]
- Updated dependencies [30b474d]
- Updated dependencies [b670c41]
- Updated dependencies [c9a8881]
- Updated dependencies [0adb7ba]
- Updated dependencies [b4d8ea1]
- Updated dependencies [9f63fee]
- Updated dependencies [365e355]
- Updated dependencies [dd426ff]
- Updated dependencies [f5b2a30]
- Updated dependencies [0c9e27a]
- Updated dependencies [d387f8b]
- Updated dependencies [e6cd8f2]
- Updated dependencies [6c10b18]
  - @cotal-ai/workspace@0.182.0
  - @cotal-ai/core@0.182.0
  - @cotal-ai/lang@0.182.0

## 0.181.0

### Minor Changes

- e22d95e: Workflow runs can pin separate effect budgets for spawns, turns and other effect kinds.
  
  The optional ceilings record is saved with the run pins, checked on resume and enforced from the journal across restarts. Existing records retain their total-only ceiling. A per-kind refusal names its limit with L4029 before dispatch, without consuming another kind's allowance.

### Patch Changes

- 09617e8: When `run check` or `run revoke --local` gets a malformed run ID, it points to the local run list on the same target instead of a manager-only lookup.
- 56eb577: List workflows on a broker-only open mesh without asking for a manager, and point to the local inventory and offline simulation.
- Updated dependencies [b05f907]
- Updated dependencies [49d14ac]
- Updated dependencies [e22d95e]
- Updated dependencies [b1590ac]
- Updated dependencies [d76ec5e]
  - @cotal-ai/core@0.181.0
  - @cotal-ai/lang@0.181.0
  - @cotal-ai/workspace@0.181.0

## 0.180.0

### Patch Changes

- Updated dependencies [bffdc47]
- Updated dependencies [fcd33e4]
  - @cotal-ai/workspace@0.180.0
  - @cotal-ai/core@0.180.0
  - @cotal-ai/lang@0.180.0

## 0.179.0

### Patch Changes

- Updated dependencies [3b5bde1]
- Updated dependencies [0413abe]
- Updated dependencies [c7f487b]
  - @cotal-ai/core@0.179.0
  - @cotal-ai/workspace@0.179.0
  - @cotal-ai/lang@0.179.0

## 0.178.0

### Patch Changes

- 7f8494d: Starting a hosted workflow on an open mesh points to offline simulation or a static-auth mesh instead of suggesting that you start a manager.
- d15dae4: If a local workflow answer or amendment has a malformed run ID, the CLI points you to the local run list for the same target and tells you to replace only the ID.
- b056af3: Keep `--plain` in the retry command printed when a workflow simulation needs a scripted result.
- ca6b557: When a simulation results file has an unknown top-level key, name the file and explain how to correct the key.
- Updated dependencies [aca749c]
- Updated dependencies [a68895e]
- Updated dependencies [ee23092]
- Updated dependencies [9370503]
  - @cotal-ai/workspace@0.178.0
  - @cotal-ai/core@0.178.0
  - @cotal-ai/lang@0.178.0

## 0.177.0

### Patch Changes

- 4f253b5: Keep the broker selection and output format when a hosted journal read finds no record and suggests listing runs. A journal row limit stays on the subsequent read.
- f35ff3d: The local workflow list on an open mesh keeps the journal shortcut and suggests offline simulation instead of starting a hosted run.
- 64438d7: When a local workflow resume has a malformed run ID, show how to list runs on the same target without a Manager.
- 27d8f41: When a workflow simulation refuses an invalid clock start or duration, it names the results file and shows how to correct the value.
- ff66e76: Keep `--json` in the retry command when a workflow simulation needs a missing scripted result.
- Updated dependencies [d03e96f]
- Updated dependencies [d649b5f]
- Updated dependencies [0bb3186]
- Updated dependencies [d8723ea]
- Updated dependencies [8aa785c]
- Updated dependencies [a450399]
- Updated dependencies [24c84fe]
  - @cotal-ai/core@0.177.0
  - @cotal-ai/workspace@0.177.0
  - @cotal-ai/lang@0.177.0

## 0.176.6

### Patch Changes

- ea08bc8: Report the results filename and how to fix it when a workflow simulation receives a JSON array or another non-object value as its results script.
- Updated dependencies [664698a]
- Updated dependencies [d91500c]
  - @cotal-ai/workspace@0.176.6
  - @cotal-ai/core@0.176.6
  - @cotal-ai/lang@0.176.6

## 0.176.5

### Patch Changes

- e6810ad: When a local workflow resume is missing its run ID, show how to list runs on the same target without a manager and add the ID to the original command.
- Updated dependencies [8c884a8]
- Updated dependencies [e9f798e]
  - @cotal-ai/workspace@0.176.5
  - @cotal-ai/core@0.176.5
  - @cotal-ai/lang@0.176.5

## 0.176.4

### Patch Changes

- 7a6895d: Use a matching endpoint import space from the file, explain how to proceed with relative `ZDOTDIR` or invalid simulation results, and document which JSON modes stream records.
- 959cd61: `run show` checks its journal limit before suggesting how to look up a run ID, so the suggested read no longer repeats an incompatible limit and JSON format.
- 3696130: When a local workflow revoke finds no admission, suggest a run list for the same space that works without a manager, and document how to take a full backup after system-account rotation.
- 0f60f11: When `cotal run check` cannot find a run, suggest a local listing on the same target so the command works without a manager.
- 871ccaa: When a journal read needs a run ID, keep its space, broker and Manager or local endpoint in the suggested list and journal commands.
- 0758948: Keep workflow journal suggestions on the same target, explain how to correct malformed simulation tables, and apply scripted faults to parallel steps before their branches run.
- Updated dependencies [d482720]
- Updated dependencies [e0a0bb7]
- Updated dependencies [99e0752]
- Updated dependencies [8176b19]
- Updated dependencies [73f4306]
- Updated dependencies [dd96500]
- Updated dependencies [d31ba81]
- Updated dependencies [87465c9]
- Updated dependencies [c82c548]
- Updated dependencies [e73a285]
- Updated dependencies [0758948]
  - @cotal-ai/workspace@0.176.4
  - @cotal-ai/core@0.176.4
  - @cotal-ai/lang@0.176.4

## 0.176.3

### Patch Changes

- Updated dependencies [a38ed1d]
  - @cotal-ai/lang@0.176.3
  - @cotal-ai/core@0.176.3
  - @cotal-ai/workspace@0.176.3

## 0.176.2

### Patch Changes

- @cotal-ai/core@0.176.2
  - @cotal-ai/lang@0.176.2
  - @cotal-ai/workspace@0.176.2

## 0.176.1

### Patch Changes

- Updated dependencies [fc7712c]
  - @cotal-ai/workspace@0.176.1
  - @cotal-ai/core@0.176.1
  - @cotal-ai/lang@0.176.1

## 0.176.0

### Patch Changes

- 28b97c7: Show how to look up a missing local workflow ID, label computed calls accurately in plans, and apply scripted race faults before the branches start.
- bedf4ee: Quote workflow simulation retry paths and reject local admission lists with no patterns before contacting the broker.
- Updated dependencies [e9bcb31]
- Updated dependencies [56b6dc1]
- Updated dependencies [5c49fdd]
- Updated dependencies [089f68d]
- Updated dependencies [7266240]
- Updated dependencies [28b97c7]
  - @cotal-ai/core@0.176.0
  - @cotal-ai/workspace@0.176.0
  - @cotal-ai/lang@0.176.0

## 0.175.3

### Patch Changes

- 806ac82: Reject an empty `--handler` for a workflow simulation as a usage error, and say how to name the results file or leave the option out.
- 7b16e50: Reject a local workflow start that omits an admission option as a usage error before any broker contact, naming the missing option and how to supply it.
- a943a0e: Keep validation problems visible when JSON output cannot be written, and retain workflow warnings when the simulation results script is refused.
- a023cff: Waiting hosted workflows check for timer fires and settlements without replaying the journal on every empty poll.
- a70411d: Refuse a simulation results file whose clock.start is past the safe-integer range, so a one-millisecond sleep is never reported as zero elapsed time; name the supported range and how to fix it.
- 2017841: A simulation stopped by a missing scripted result now says to save the result in a results file and rerun with `--handler`, instead of only showing the result object.
- 56ff44a: When a hosted workflow command finds no registered Manager, its recovery names the local stack's project folder or directs the operator to its host.
- Updated dependencies [3e4e94e]
- Updated dependencies [03b122e]
- Updated dependencies [35e08ac]
- Updated dependencies [1d07abd]
- Updated dependencies [5406c82]
  - @cotal-ai/workspace@0.175.3
  - @cotal-ai/core@0.175.3
  - @cotal-ai/lang@0.175.3

## 0.175.2

### Patch Changes

- 1afa1b1: Keep the original CLI options when correcting an attach manager ID, removing a source file from hosted resume, or adding a missing run ID to local revoke.
- Updated dependencies [7ca1d02]
- Updated dependencies [8cf0871]
- Updated dependencies [138db65]
- Updated dependencies [5bf58dd]
- Updated dependencies [d4ecdff]
- Updated dependencies [c940ed9]
- Updated dependencies [a2486a2]
- Updated dependencies [beddddf]
  - @cotal-ai/core@0.175.2
  - @cotal-ai/lang@0.175.2
  - @cotal-ai/workspace@0.175.2

## 0.175.1

### Patch Changes

- @cotal-ai/core@0.175.1
  - @cotal-ai/lang@0.175.1
  - @cotal-ai/workspace@0.175.1

## 0.175.0

### Patch Changes

- Updated dependencies [e91ed5b]
- Updated dependencies [4907c2d]
  - @cotal-ai/workspace@0.175.0
  - @cotal-ai/core@0.175.0
  - @cotal-ai/lang@0.175.0

## 0.174.4

### Patch Changes

- fa3107a: Keep JSON refusals quiet when the reader closes the pipe, report failed JSON simulation warnings only in the receipt, and point local run failure views to the driving process instead of manager logs.
- Updated dependencies [a2c9581]
- Updated dependencies [8aceac1]
- Updated dependencies [bd76aab]
- Updated dependencies [a9413a5]
- Updated dependencies [d4633a8]
  - @cotal-ai/workspace@0.174.4
  - @cotal-ai/core@0.174.4
  - @cotal-ai/lang@0.174.4

## 0.174.3

### Patch Changes

- affcbdd: `run show` rejects diagnostic paging flags even with a journal limit, and `watch --json` reports an invalid view with stream error and end records.
- f85c211: Local `cotal run answer` and `cotal run amend` reject a whitespace-only `--by` before contacting the broker.
- 23c283e: A simulation results script with a fault entry that names no step, or carries a field the reader does not know, is now refused before the simulation runs instead of simulating as if the fault were not there.
- c42b757: A failed offline simulation keeps the warnings static validation found. They print with the failure in text mode and ride in the failure envelope in JSON mode.
- b8c54dd: Keep the intended space in CLI retry and follow-up commands and name it in membership stream errors when local records identify it.
- f98cece: Workflow commands offer offline simulation on open meshes, keep the selected route in checkpoint and receipt follow-ups, and ship a working simulation example.
- Updated dependencies [ab010b5]
- Updated dependencies [f2158ba]
- Updated dependencies [52c5b11]
- Updated dependencies [61b02ca]
- Updated dependencies [43963e8]
- Updated dependencies [8a7bd4b]
- Updated dependencies [ff4cd00]
- Updated dependencies [4697bab]
- Updated dependencies [b8c54dd]
  - @cotal-ai/workspace@0.174.3
  - @cotal-ai/core@0.174.3
  - @cotal-ai/lang@0.174.3

## 0.174.2

### Patch Changes

- Updated dependencies [7b7e60c]
- Updated dependencies [1e5fbb4]
  - @cotal-ai/core@0.174.2
  - @cotal-ai/workspace@0.174.2
  - @cotal-ai/lang@0.174.2

## 0.174.1

### Patch Changes

- d287713: The mesh handler's contract types and module-level helpers now live in their own module, with no change in behavior.
- Updated dependencies [0d29594]
  - @cotal-ai/workspace@0.174.1
  - @cotal-ai/core@0.174.1
  - @cotal-ai/lang@0.174.1

## 0.174.0

### Patch Changes

- 1fba601: `cotal run simulate` now refuses a results script whose `clock` has a field it does not know, such as `clock.checkpoints`. The misspelled field used to be ignored, so the simulation ran with the one-minute default instead of the delay the author wrote. The refusal is `SCHEMA_INVALID`, names the field and the file, and names the singular field when the typo is its plural.
- 8fcd1b0: When `run revoke` rejects `--json` or `--plain`, it tells you to remove that flag from the original command so the supplied actor, reason, and target stay intact.
- Updated dependencies [5053a5e]
- Updated dependencies [f93db6f]
- Updated dependencies [f6760fa]
- Updated dependencies [f1abc70]
- Updated dependencies [9cc5f7a]
- Updated dependencies [78d93f9]
- Updated dependencies [96ef3da]
- Updated dependencies [f670fe9]
- Updated dependencies [12bd829]
- Updated dependencies [5faf2c8]
- Updated dependencies [f3e469a]
  - @cotal-ai/core@0.174.0
  - @cotal-ai/workspace@0.174.0
  - @cotal-ai/lang@0.174.0

## 0.173.0

### Patch Changes

- 980dd2f: Reject invalid simulation clock durations before running the workflow, and keep the supplied arguments in the retry commands for `run answer` and `run check`.
- Updated dependencies [e268f34]
- Updated dependencies [e489bae]
- Updated dependencies [7bce605]
- Updated dependencies [5beae54]
- Updated dependencies [871b5b3]
  - @cotal-ai/core@0.173.0
  - @cotal-ai/workspace@0.173.0
  - @cotal-ai/lang@0.173.0

## 0.172.2

### Patch Changes

- Updated dependencies [801c561]
- Updated dependencies [ed5599e]
- Updated dependencies [731d13e]
- Updated dependencies [6b69068]
- Updated dependencies [ef90254]
- Updated dependencies [e09d43d]
  - @cotal-ai/workspace@0.172.2
  - @cotal-ai/core@0.172.2
  - @cotal-ai/lang@0.172.2

## 0.172.1

### Patch Changes

- 2c7d939: Keep the same workflow route and endpoint in the JSON command suggested by `cotal run show`.
- dd65534: Workflow simulations now require a destination agent handle on scripted handoffs and reject destinations on other scripted turn outcomes.
- fc3d455: Return a usage error for out-of-range workflow timeouts and refuse local resumes of completed or failed runs without replaying them.
- Updated dependencies [46f5a7a]
- Updated dependencies [e9d7585]
- Updated dependencies [2ec9a4d]
- Updated dependencies [a880a09]
- Updated dependencies [6f05bd5]
- Updated dependencies [ee3a15c]
- Updated dependencies [c3d0a38]
- Updated dependencies [f346cde]
- Updated dependencies [6e98cc0]
- Updated dependencies [cceb29a]
- Updated dependencies [6a6a4e4]
- Updated dependencies [9a06339]
- Updated dependencies [fb6c87f]
- Updated dependencies [e11a800]
- Updated dependencies [728bde0]
- Updated dependencies [2037c77]
  - @cotal-ai/workspace@0.172.1
  - @cotal-ai/core@0.172.1
  - @cotal-ai/lang@0.172.1

## 0.172.0

### Patch Changes

- Updated dependencies [de93c7e]
- Updated dependencies [14b556d]
- Updated dependencies [f166a78]
- Updated dependencies [8aa6645]
- Updated dependencies [7b4f3dd]
- Updated dependencies [1e9c863]
- Updated dependencies [807e3e7]
- Updated dependencies [351daaf]
  - @cotal-ai/core@0.172.0
  - @cotal-ai/workspace@0.172.0
  - @cotal-ai/lang@0.172.0

## 0.171.5

### Patch Changes

- 41108ac: Move the mesh handler's conclaves (planning, executing and releasing a conclave, and the channel, members and ACL registry handles they share) out of `mesh-handler.ts` into an internal `mesh-conclave.ts` component that owns the open conclave plans and the registry handles. The package surface is unchanged.
- 0e46c2b: Move the mesh handler's `spawn` action (cwd resolution, the worktree claim and release, the submission and its terminal await, and `spawnArgs`) out of `mesh-handler.ts` into an internal `mesh-spawn.ts` component that reads the handler's members through its dependencies. The package surface is unchanged.
- Updated dependencies [24daff4]
- Updated dependencies [3ea52d4]
- Updated dependencies [7b216e3]
- Updated dependencies [11081d7]
- Updated dependencies [2f6ff7a]
- Updated dependencies [3accd52]
- Updated dependencies [3d6a37f]
- Updated dependencies [88313a0]
- Updated dependencies [8281e1d]
- Updated dependencies [2fdf963]
- Updated dependencies [9f948a3]
- Updated dependencies [8708701]
  - @cotal-ai/core@0.171.5
  - @cotal-ai/workspace@0.171.5
  - @cotal-ai/lang@0.171.5

## 0.171.4

### Patch Changes

- 58eb0ee: Move the constants and helpers that the mesh handler shares with its components (poll and deadline bounds, the seat and agent-handle readings, the permit and supervise readers and `CheckpointAnswerMissing`) out of `mesh-handler.ts` into an internal `mesh-handler-shared.ts`, so the components no longer import the handler at runtime. The package surface is unchanged.
- Updated dependencies [38a233e]
- Updated dependencies [7f6cda9]
- Updated dependencies [8c2d0c9]
- Updated dependencies [82e9e79]
- Updated dependencies [8a918ce]
- Updated dependencies [5cbdcfe]
- Updated dependencies [29564fe]
- Updated dependencies [a58d5bf]
- Updated dependencies [b393c16]
- Updated dependencies [85c0a50]
  - @cotal-ai/core@0.171.4
  - @cotal-ai/workspace@0.171.4
  - @cotal-ai/lang@0.171.4

## 0.171.3

### Patch Changes

- Updated dependencies [d4b3949]
- Updated dependencies [f900d77]
- Updated dependencies [fdac103]
- Updated dependencies [342d8af]
- Updated dependencies [b647c12]
- Updated dependencies [eb7fd6a]
  - @cotal-ai/core@0.171.3
  - @cotal-ai/workspace@0.171.3
  - @cotal-ai/lang@0.171.3

## 0.171.2

### Patch Changes

- Updated dependencies [08ac896]
- Updated dependencies [87b8626]
- Updated dependencies [d388cfe]
- Updated dependencies [576ce19]
- Updated dependencies [31dc8ae]
- Updated dependencies [2af222f]
- Updated dependencies [7a433a6]
- Updated dependencies [7a433a6]
- Updated dependencies [a55bdb0]
- Updated dependencies [7fbd856]
- Updated dependencies [5ce3bda]
  - @cotal-ai/core@0.171.2
  - @cotal-ai/workspace@0.171.2
  - @cotal-ai/lang@0.171.2

## 0.171.1

### Patch Changes

- @cotal-ai/core@0.171.1
  - @cotal-ai/lang@0.171.1
  - @cotal-ai/workspace@0.171.1

## 0.171.0

### Patch Changes

- f2f8058: Hosted workflow starts include syntax diagnostics in JSON refusals, and simulations reject invalid handoff destinations, nonnumeric clock starts, and duplicate script keys.
- 95f1f36: The `cotal run show` help now explains that `--limit` applies only to text output and cannot be combined with `--json`.
- 18044e7: Separate the mesh handler's turn and ask clients into an internal module without changing the runtime API.
- Updated dependencies [edd19cc]
- Updated dependencies [7ff146c]
- Updated dependencies [725bd24]
- Updated dependencies [bbea1c9]
- Updated dependencies [3a01e61]
- Updated dependencies [00fcd05]
- Updated dependencies [11555a1]
- Updated dependencies [67a59e9]
- Updated dependencies [1a51b71]
- Updated dependencies [f2f8058]
- Updated dependencies [f976f2f]
- Updated dependencies [58dcdc6]
- Updated dependencies [3cae462]
  - @cotal-ai/core@0.171.0
  - @cotal-ai/workspace@0.171.0
  - @cotal-ai/lang@0.171.0

## 0.170.0

### Patch Changes

- a9e235f: Workflow plans report the correct call-site line numbers for every JavaScript line ending.
- 49f387d: Quote option values in CLI corrections so they can be pasted into a shell, and show the required status and handoff destination when `cotal run yield` is missing a turn ID.
- a171c3e: Workflow simulations now name the results file and explain what to correct when a scripted checkpoint result is invalid.
- ee44b80: Separate the mesh handler's pause timers and settlement into an internal module without changing the runtime API.
- 78b79b8: Separate the mesh handler's checkpoint relay and presence watch into an internal module without changing the runtime API.
- 20ff353: Hosted workflows resume from their journals when JetStream returns after a broker outage interrupts a journal write.
- Updated dependencies [c701881]
- Updated dependencies [ad6d984]
- Updated dependencies [3afefa8]
- Updated dependencies [0e42b19]
- Updated dependencies [dd478d4]
- Updated dependencies [6170fc9]
- Updated dependencies [8c965ac]
- Updated dependencies [b73a8de]
- Updated dependencies [2b1659e]
- Updated dependencies [07978b3]
- Updated dependencies [20ff353]
- Updated dependencies [3e748e8]
  - @cotal-ai/workspace@0.170.0
  - @cotal-ai/core@0.170.0
  - @cotal-ai/lang@0.170.0

## 0.169.0

### Patch Changes

- 3f04b38: Scope CLI subcommand help and flag validation across `config`, `run`, `daemon`, `manager`, `service`, `service-endpoint`, and `ext`, and emit JSON envelopes for `daemon --json` usage refusals.
- 67d9a30: Recover workflow runs after an activation stops before recording its status, reject unsupported check and resume flags before connecting, and keep missing-run remedies on the selected space and manager.
- Updated dependencies [ec01e0a]
- Updated dependencies [f5aee20]
- Updated dependencies [a9cb553]
- Updated dependencies [a59864f]
- Updated dependencies [a3d78c7]
- Updated dependencies [e9bee41]
- Updated dependencies [58c16f7]
- Updated dependencies [55e3e40]
- Updated dependencies [37a700f]
- Updated dependencies [c2f9729]
- Updated dependencies [c4ca691]
- Updated dependencies [71088a6]
- Updated dependencies [67d9a30]
- Updated dependencies [e7fa3bf]
- Updated dependencies [eee44d8]
- Updated dependencies [1360657]
- Updated dependencies [f5aee20]
- Updated dependencies [3e4862f]
- Updated dependencies [4362eb1]
- Updated dependencies [963db93]
- Updated dependencies [f5aee20]
- Updated dependencies [4050457]
- Updated dependencies [1a968ba]
- Updated dependencies [339d6ee]
- Updated dependencies [a6496a5]
- Updated dependencies [de57e89]
- Updated dependencies [2a71cc3]
  - @cotal-ai/core@0.169.0
  - @cotal-ai/workspace@0.169.0
  - @cotal-ai/lang@0.169.0

## 0.168.0

### Patch Changes

- Updated dependencies [4ad482d]
- Updated dependencies [6546892]
- Updated dependencies [b0e70a5]
  - @cotal-ai/core@0.168.0
  - @cotal-ai/workspace@0.168.0
  - @cotal-ai/lang@0.168.0

## 0.167.0

### Patch Changes

- 3705c35: A workflow `wait(message(channel, { from }))` now matches only messages whose subject names the principal the run recorded for the `from` handle, and every message wait ignores a message whose `from.id` differs from its subject's sender. The payload's display name is no longer compared. A `from` handle the run did not spawn or bind refuses the wait. Core exports `isFromSubjectSender`, the receive check every endpoint path already applies.
- Updated dependencies [186fc68]
- Updated dependencies [ded2be1]
- Updated dependencies [dbf310b]
- Updated dependencies [211142b]
- Updated dependencies [ad38504]
- Updated dependencies [6f3c77d]
- Updated dependencies [eead187]
- Updated dependencies [c1cf22c]
- Updated dependencies [6c2c27f]
- Updated dependencies [7bf5e73]
- Updated dependencies [70842a1]
- Updated dependencies [d97f549]
- Updated dependencies [3705c35]
  - @cotal-ai/workspace@0.167.0
  - @cotal-ai/core@0.167.0
  - @cotal-ai/lang@0.167.0

## 0.166.3

### Patch Changes

- Updated dependencies [5b96741]
- Updated dependencies [c1734e0]
- Updated dependencies [3eeb06f]
- Updated dependencies [ec9b5cb]
- Updated dependencies [de1995a]
  - @cotal-ai/workspace@0.166.3
  - @cotal-ai/core@0.166.3
  - @cotal-ai/lang@0.166.3

## 0.166.2

### Patch Changes

- Updated dependencies [e7f9ee0]
  - @cotal-ai/workspace@0.166.2
  - @cotal-ai/core@0.166.2
  - @cotal-ai/lang@0.166.2

## 0.166.1

### Patch Changes

- Updated dependencies [04338d1]
- Updated dependencies [1eed7a4]
- Updated dependencies [eaaafc4]
- Updated dependencies [eaffa0a]
- Updated dependencies [ef7e5c4]
- Updated dependencies [d4eee72]
- Updated dependencies [2708bfd]
- Updated dependencies [3fb9ae2]
  - @cotal-ai/workspace@0.166.1
  - @cotal-ai/core@0.166.1
  - @cotal-ai/lang@0.166.1

## 0.166.0

### Patch Changes

- 459d5be: Keep file-local delivery and workflow runtime helpers private without changing package entrypoints or runtime behavior.
- Updated dependencies [3bebc51]
- Updated dependencies [126e7e5]
- Updated dependencies [af1cfe4]
- Updated dependencies [18b3348]
- Updated dependencies [38ce17f]
- Updated dependencies [2947faa]
- Updated dependencies [a1093f9]
- Updated dependencies [3d2ef16]
- Updated dependencies [2e6753b]
- Updated dependencies [3b09cff]
- Updated dependencies [6446895]
- Updated dependencies [eb012be]
  - @cotal-ai/workspace@0.166.0
  - @cotal-ai/core@0.166.0
  - @cotal-ai/lang@0.166.0

## 0.165.4

### Patch Changes

- Updated dependencies [16d0381]
- Updated dependencies [20ed7a7]
- Updated dependencies [5413861]
- Updated dependencies [d5ecb99]
  - @cotal-ai/core@0.165.4
  - @cotal-ai/workspace@0.165.4
  - @cotal-ai/lang@0.165.4

## 0.165.3

### Patch Changes

- 3b68b85: Preserve the tested element in workflow filter, find and findLast results when a predicate replaces or removes it.
- Updated dependencies [3b68b85]
  - @cotal-ai/lang@0.165.3
  - @cotal-ai/core@0.165.3
  - @cotal-ai/workspace@0.165.3

## 0.165.2

### Patch Changes

- Updated dependencies [f419ba9]
- Updated dependencies [54b892f]
- Updated dependencies [9edbf60]
- Updated dependencies [c040eec]
  - @cotal-ai/core@0.165.2
  - @cotal-ai/lang@0.165.2
  - @cotal-ai/workspace@0.165.2

## 0.165.1

### Patch Changes

- 78aa32d: Pin the NATS client packages (`@nats-io/nats-core`, `transport-node`, `jetstream`, `kv`, `obj`) to 3.4.0, the versions every suite runs against. They were declared as `^3.4.0`, so an install made after their 3.5.0 release ran a client the product was never tested with.
- Updated dependencies [78aa32d]
  - @cotal-ai/core@0.165.1
  - @cotal-ai/workspace@0.165.1
  - @cotal-ai/lang@0.165.1

## 0.165.0

### Patch Changes

- Updated dependencies [6c77c15]
- Updated dependencies [8325513]
- Updated dependencies [e3777e8]
- Updated dependencies [0fa02a8]
- Updated dependencies [71c39a3]
- Updated dependencies [18d2cda]
- Updated dependencies [155234c]
- Updated dependencies [100ea17]
- Updated dependencies [9eb591d]
- Updated dependencies [ab8290f]
- Updated dependencies [2896d81]
  - @cotal-ai/core@0.165.0
  - @cotal-ai/workspace@0.165.0
  - @cotal-ai/lang@0.165.0

## 0.164.18

### Patch Changes

- @cotal-ai/core@0.164.18
  - @cotal-ai/lang@0.164.18
  - @cotal-ai/workspace@0.164.18

## 0.164.17

### Patch Changes

- @cotal-ai/core@0.164.17
  - @cotal-ai/lang@0.164.17
  - @cotal-ai/workspace@0.164.17

## 0.164.16

### Patch Changes

- Updated dependencies [e433bee]
- Updated dependencies [f305af8]
  - @cotal-ai/workspace@0.164.16
  - @cotal-ai/core@0.164.16
  - @cotal-ai/lang@0.164.16

## 0.164.15

### Patch Changes

- @cotal-ai/core@0.164.15
  - @cotal-ai/lang@0.164.15
  - @cotal-ai/workspace@0.164.15

## 0.164.14

### Patch Changes

- Updated dependencies [517000a]
  - @cotal-ai/workspace@0.164.14
  - @cotal-ai/core@0.164.14
  - @cotal-ai/lang@0.164.14

## 0.164.13

### Patch Changes

- Updated dependencies [e2c838e]
  - @cotal-ai/workspace@0.164.13
  - @cotal-ai/core@0.164.13
  - @cotal-ai/lang@0.164.13

## 0.164.12

### Patch Changes

- Updated dependencies [4bc2211]
  - @cotal-ai/workspace@0.164.12
  - @cotal-ai/core@0.164.12
  - @cotal-ai/lang@0.164.12

## 0.164.11

### Patch Changes

- @cotal-ai/core@0.164.11
  - @cotal-ai/lang@0.164.11
  - @cotal-ai/workspace@0.164.11

## 0.164.10

### Patch Changes

- Updated dependencies [2a4d8fa]
- Updated dependencies [1ad9989]
  - @cotal-ai/core@0.164.10
  - @cotal-ai/workspace@0.164.10
  - @cotal-ai/lang@0.164.10

## 0.164.9

### Patch Changes

- Updated dependencies [3664f96]
- Updated dependencies [35db3ae]
- Updated dependencies [a926514]
  - @cotal-ai/core@0.164.9
  - @cotal-ai/workspace@0.164.9
  - @cotal-ai/lang@0.164.9

## 0.164.8

### Patch Changes

- Updated dependencies [c2db3ac]
  - @cotal-ai/workspace@0.164.8
  - @cotal-ai/core@0.164.8
  - @cotal-ai/lang@0.164.8

## 0.164.7

### Patch Changes

- Updated dependencies [38947c4]
- Updated dependencies [1c18181]
  - @cotal-ai/workspace@0.164.7
  - @cotal-ai/core@0.164.7
  - @cotal-ai/lang@0.164.7

## 0.164.6

### Patch Changes

- Updated dependencies [9905ad2]
- Updated dependencies [50d24a9]
- Updated dependencies [b86b5c5]
  - @cotal-ai/workspace@0.164.6
  - @cotal-ai/core@0.164.6
  - @cotal-ai/lang@0.164.6

## 0.164.5

### Patch Changes

- 14e9268: `cotal run start` no longer says a start was refused when its reply was lost. If the request reached the manager but no reply came back before the deadline, the CLI printed "Request refused" and `TARGET_UNAVAILABLE`, though the manager had recorded and completed the run, so a retry started a second run. A `start`, `resume`, `answer` or `amend` whose request went out and drew no reply is now `OPERATION_UNKNOWN`, exit 3, with the advice to read the run or list the runs before running it again. A `cotal run` list or `cotal run show` in the same situation now fails with `OPERATION_FAILED`, exit 5, and no longer suggests restarting a manager that had just answered. A manager that did not answer before the request was sent, or that the broker found no subscriber for, is still `TARGET_UNAVAILABLE`.
- @cotal-ai/core@0.164.5
  - @cotal-ai/lang@0.164.5
  - @cotal-ai/workspace@0.164.5

## 0.164.4

### Patch Changes

- Updated dependencies [e61e70d]
- Updated dependencies [e61e70d]
- Updated dependencies [e61e70d]
- Updated dependencies [e61e70d]
- Updated dependencies [d779cec]
  - @cotal-ai/core@0.164.4
  - @cotal-ai/workspace@0.164.4
  - @cotal-ai/lang@0.164.4

## 0.164.3

### Patch Changes

- @cotal-ai/core@0.164.3
  - @cotal-ai/lang@0.164.3
  - @cotal-ai/workspace@0.164.3

## 0.164.2

### Patch Changes

- Updated dependencies [ad89bcd]
  - @cotal-ai/workspace@0.164.2
  - @cotal-ai/core@0.164.2
  - @cotal-ai/lang@0.164.2

## 0.164.1

### Patch Changes

- Updated dependencies [30c1f57]
- Updated dependencies [45a4655]
  - @cotal-ai/core@0.164.1
  - @cotal-ai/workspace@0.164.1
  - @cotal-ai/lang@0.164.1

## 0.164.0

### Patch Changes

- Updated dependencies [471b464]
- Updated dependencies [f01f90a]
- Updated dependencies [471b464]
- Updated dependencies [b16460a]
  - @cotal-ai/core@0.164.0
  - @cotal-ai/workspace@0.164.0
  - @cotal-ai/lang@0.164.0

## 0.163.5

### Patch Changes

- Updated dependencies [a1cef07]
- Updated dependencies [23e3171]
- Updated dependencies [aa9d3c8]
  - @cotal-ai/core@0.163.5
  - @cotal-ai/workspace@0.163.5
  - @cotal-ai/lang@0.163.5

## 0.163.4

### Patch Changes

- Updated dependencies [9222e04]
- Updated dependencies [6903567]
- Updated dependencies [7ca7580]
- Updated dependencies [a8775ea]
  - @cotal-ai/core@0.163.4
  - @cotal-ai/workspace@0.163.4
  - @cotal-ai/lang@0.163.4

## 0.163.3

### Patch Changes

- Updated dependencies [6f00d97]
- Updated dependencies [cc11f40]
  - @cotal-ai/lang@0.163.3
  - @cotal-ai/core@0.163.3
  - @cotal-ai/workspace@0.163.3

## 0.163.2

### Patch Changes

- Updated dependencies [4e65a2a]
- Updated dependencies [5712551]
- Updated dependencies [7c965d7]
- Updated dependencies [7c11c40]
  - @cotal-ai/workspace@0.163.2
  - @cotal-ai/core@0.163.2
  - @cotal-ai/lang@0.163.2

## 0.163.1

### Patch Changes

- @cotal-ai/core@0.163.1
  - @cotal-ai/lang@0.163.1
  - @cotal-ai/workspace@0.163.1

## 0.163.0

### Patch Changes

- Updated dependencies [ef6651a]
- Updated dependencies [f8801fc]
- Updated dependencies [94985e3]
  - @cotal-ai/workspace@0.163.0
  - @cotal-ai/core@0.163.0
  - @cotal-ai/lang@0.163.0

## 0.162.0

### Patch Changes

- 28ac475: Completed workflow programs keep their outcome when seat cleanup cannot be confirmed.
  Retry unanswered lifecycle-pinned despawns within a bounded budget, attempt the remaining seats,
  and name unconfirmed releases in the host log for manual cleanup.
- Updated dependencies [21f573f]
- Updated dependencies [03b2e19]
- Updated dependencies [74e192c]
- Updated dependencies [55a5cc8]
  - @cotal-ai/core@0.162.0
  - @cotal-ai/workspace@0.162.0
  - @cotal-ai/lang@0.162.0

## 0.161.1

### Patch Changes

- Updated dependencies [fa2aece]
  - @cotal-ai/core@0.161.1
  - @cotal-ai/workspace@0.161.1
  - @cotal-ai/lang@0.161.1

## 0.161.0

### Patch Changes

- @cotal-ai/core@0.161.0
  - @cotal-ai/lang@0.161.0
  - @cotal-ai/workspace@0.161.0

## 0.160.8

### Patch Changes

- Updated dependencies [c7c509c]
  - @cotal-ai/core@0.160.8
  - @cotal-ai/workspace@0.160.8
  - @cotal-ai/lang@0.160.8

## 0.160.7

### Patch Changes

- Updated dependencies [c0f7b08]
  - @cotal-ai/workspace@0.160.7
  - @cotal-ai/core@0.160.7
  - @cotal-ai/lang@0.160.7

## 0.160.6

### Patch Changes

- @cotal-ai/core@0.160.6
  - @cotal-ai/lang@0.160.6
  - @cotal-ai/workspace@0.160.6

## 0.160.5

### Patch Changes

- @cotal-ai/core@0.160.5
  - @cotal-ai/lang@0.160.5
  - @cotal-ai/workspace@0.160.5

## 0.160.4

### Patch Changes

- @cotal-ai/core@0.160.4
  - @cotal-ai/lang@0.160.4
  - @cotal-ai/workspace@0.160.4

## 0.160.3

### Patch Changes

- 0cbf6e4: Connection teardown no longer hangs when the broker closes a connection during its drain.
  Use the shared `drainAndClose` helper to end the drain wait on terminal closure or a short grace period, then close the connection.
- Updated dependencies [0cbf6e4]
- Updated dependencies [94313d0]
  - @cotal-ai/core@0.160.3
  - @cotal-ai/workspace@0.160.3
  - @cotal-ai/lang@0.160.3

## 0.160.2

### Patch Changes

- @cotal-ai/core@0.160.2
  - @cotal-ai/lang@0.160.2
  - @cotal-ai/workspace@0.160.2

## 0.160.1

### Patch Changes

- @cotal-ai/core@0.160.1
  - @cotal-ai/lang@0.160.1
  - @cotal-ai/workspace@0.160.1

## 0.160.0

### Patch Changes

- Updated dependencies [27135c6]
- Updated dependencies [409fbe8]
  - @cotal-ai/workspace@0.160.0
  - @cotal-ai/core@0.160.0
  - @cotal-ai/lang@0.160.0

## 0.159.1

### Patch Changes

- Updated dependencies [c43b597]
  - @cotal-ai/workspace@0.159.1
  - @cotal-ai/core@0.159.1
  - @cotal-ai/lang@0.159.1

## 0.159.0

### Patch Changes

- Updated dependencies [b6abf6c]
  - @cotal-ai/core@0.159.0
  - @cotal-ai/workspace@0.159.0
  - @cotal-ai/lang@0.159.0

## 0.158.1

### Patch Changes

- Updated dependencies [884b619]
  - @cotal-ai/core@0.158.1
  - @cotal-ai/workspace@0.158.1
  - @cotal-ai/lang@0.158.1

## 0.158.0

### Patch Changes

- Updated dependencies [8962134]
- Updated dependencies [f7f5cc6]
  - @cotal-ai/workspace@0.158.0
  - @cotal-ai/core@0.158.0
  - @cotal-ai/lang@0.158.0

## 0.157.9

### Patch Changes

- @cotal-ai/core@0.157.9
  - @cotal-ai/lang@0.157.9
  - @cotal-ai/workspace@0.157.9

## 0.157.8

### Patch Changes

- @cotal-ai/core@0.157.8
  - @cotal-ai/lang@0.157.8
  - @cotal-ai/workspace@0.157.8

## 0.157.7

### Patch Changes

- @cotal-ai/core@0.157.7
  - @cotal-ai/lang@0.157.7
  - @cotal-ai/workspace@0.157.7

## 0.157.6

### Patch Changes

- Updated dependencies [4ad09f7]
- Updated dependencies [ca6f40b]
  - @cotal-ai/core@0.157.6
  - @cotal-ai/workspace@0.157.6
  - @cotal-ai/lang@0.157.6

## 0.157.5

### Patch Changes

- a722365: Enable unused-local checks in the shared TypeScript configuration and remove unused imports and declarations from source and smoke tests. Preserve initialization, validation and build-time inbox compatibility checks.
- Updated dependencies [a722365]
  - @cotal-ai/core@0.157.5
  - @cotal-ai/workspace@0.157.5
  - @cotal-ai/lang@0.157.5

## 0.157.4

### Patch Changes

- @cotal-ai/core@0.157.4
  - @cotal-ai/lang@0.157.4
  - @cotal-ai/workspace@0.157.4

## 0.157.3

### Patch Changes

- @cotal-ai/core@0.157.3
  - @cotal-ai/lang@0.157.3
  - @cotal-ai/workspace@0.157.3

## 0.157.2

### Patch Changes

- @cotal-ai/core@0.157.2
  - @cotal-ai/lang@0.157.2
  - @cotal-ai/workspace@0.157.2

## 0.157.1

### Patch Changes

- @cotal-ai/core@0.157.1
  - @cotal-ai/lang@0.157.1
  - @cotal-ai/workspace@0.157.1

## 0.157.0

### Patch Changes

- Updated dependencies [df601ae]
- Updated dependencies [3bd9391]
  - @cotal-ai/core@0.157.0
  - @cotal-ai/workspace@0.157.0
  - @cotal-ai/lang@0.157.0

## 0.156.0

### Patch Changes

- 8b0bdf7: Run listing now names the missing auth-service grant and tells the space operator how to restore it. Managers from 0.149.0 require the space's auth service to be upgraded to 0.149.0 or later first, because it issues the batched records-read grant. A denial of that grant returns failed-precondition without falling back to per-run reads. After upgrading the auth service, retry the list to obtain a fresh per-call credential.
- b814b95: Workflow turns survive a transient timeout while waiting for an agent's yield.
  Result, deadline and presence reads use bounded timeout and host-starvation retries with
  diagnostics naming the read. A turn that fails on a read withdraws its relay before returning, so
  the agent cannot later receive a misleading successful yield acknowledgement.
- Updated dependencies [24bf62a]
- Updated dependencies [80b1c38]
- Updated dependencies [f167bea]
- Updated dependencies [ccc9d7e]
- Updated dependencies [b814b95]
  - @cotal-ai/core@0.156.0
  - @cotal-ai/workspace@0.156.0
  - @cotal-ai/lang@0.156.0

## 0.155.2

### Patch Changes

- @cotal-ai/core@0.155.2
  - @cotal-ai/lang@0.155.2
  - @cotal-ai/workspace@0.155.2

## 0.155.1

### Patch Changes

- Updated dependencies [435b339]
- Updated dependencies [c43bcd9]
  - @cotal-ai/workspace@0.155.1
  - @cotal-ai/core@0.155.1
  - @cotal-ai/lang@0.155.1

## 0.155.0

### Patch Changes

- Updated dependencies [fb752e3]
- Updated dependencies [b0bfafa]
- Updated dependencies [43cbaa0]
  - @cotal-ai/core@0.155.0
  - @cotal-ai/workspace@0.155.0
  - @cotal-ai/lang@0.155.0

## 0.154.0

### Patch Changes

- 221cab0: Workflow agent arguments now report a handle requirement instead of an internal error when given an agent name.
  The refusal names the argument and directs authors to the value returned by spawn or participant before an effect is dispatched.
- Updated dependencies [221cab0]
- Updated dependencies [71dbfad]
- Updated dependencies [ed8962e]
- Updated dependencies [27c1356]
- Updated dependencies [f579412]
- Updated dependencies [05bb3d3]
- Updated dependencies [f45357d]
  - @cotal-ai/lang@0.154.0
  - @cotal-ai/core@0.154.0
  - @cotal-ai/workspace@0.154.0

## 0.153.1

### Patch Changes

- 058a3e6: Run checks now identify unchanged programs, show both hashes for edits, and name terminal runs.
  The read-only comparison no longer implies that it moves a run to another program or makes a completed or failed run resumable.
- @cotal-ai/core@0.153.1
  - @cotal-ai/lang@0.153.1
  - @cotal-ai/workspace@0.153.1

## 0.153.0

### Patch Changes

- d7888be: Hosted runs record their final status after a broker outage instead of remaining marked as running after the driver releases them. The manager retains the attempt while retrying the status write, including when NATS returns before JetStream, stops recovery when its connection closes, and never overwrites a successor's status.
- 3d2e1f4: Simulation results files now report their path, cause and next step when they cannot be read or parsed, and accept a leading UTF-8 byte-order mark.
  
  The results-file reader shares the program reader's regular-file checks and keeps rejecting invalid UTF-8 before simulation.
- Updated dependencies [b4eba66]
- Updated dependencies [8d15e70]
- Updated dependencies [7aaa5bf]
- Updated dependencies [9bdc7f4]
  - @cotal-ai/workspace@0.153.0
  - @cotal-ai/core@0.153.0
  - @cotal-ai/lang@0.153.0

## 0.152.0

### Minor Changes

- d26134d: Workflow commands now require a regular source file and promptly refuse devices, FIFOs and sockets with their kind named.
  Symlinks to regular files still work. Pipe and process substitution inputs, including pipes with a writer, must be saved to a regular file first.

### Patch Changes

- 4bd669c: Show an open checkpoint's declared schema in workflow status views.
  Record it with the question and include it in both text and JSON output, without validating checkpoint answers against it.
- 4b75e8b: Refuse simulation results files that are not valid UTF-8 instead of silently replacing their bytes.
  The refusal names the handler file and asks for UTF-8 text before any simulation runs.
- Updated dependencies [4bd669c]
- Updated dependencies [1f4700a]
- Updated dependencies [1fec76f]
  - @cotal-ai/core@0.152.0
  - @cotal-ai/workspace@0.152.0
  - @cotal-ai/lang@0.152.0

## 0.151.3

### Patch Changes

- Updated dependencies [6b64880]
- Updated dependencies [35ddf95]
- Updated dependencies [c854313]
- Updated dependencies [15b04d7]
- Updated dependencies [97e0466]
  - @cotal-ai/workspace@0.151.3
  - @cotal-ai/core@0.151.3
  - @cotal-ai/lang@0.151.3

## 0.151.2

### Patch Changes

- Updated dependencies [0adb23c]
  - @cotal-ai/workspace@0.151.2
  - @cotal-ai/core@0.151.2
  - @cotal-ai/lang@0.151.2

## 0.151.1

### Patch Changes

- dd3d984: Hosted workflow answers from the same OS login and host on a static-auth mesh now record one operator.
  
  The run command's control instrument keeps that actor across commands. Each command still mints a fresh credential and lifecycle. The OS login is read only after a static-auth instrument mint is selected. Signed-in users, managed seats, explicit credentials, and open meshes do not use it.
- Updated dependencies [dd3d984]
- Updated dependencies [f84069e]
  - @cotal-ai/workspace@0.151.1
  - @cotal-ai/core@0.151.1
  - @cotal-ai/lang@0.151.1

## 0.151.0

### Minor Changes

- 87e1810: A migration commit ends pending orphan pauses before recording the migration.
  
  `MigrateOrphan` now includes its journal state, and callers supplying a `commitMigration` handler must provide `endPause` beside `discharge`. Pass the run's `MeshHandler` and journal entries so removed pending steps can release their timers and wait consumers. Missing cleanup custody or a failed cleanup refuses the commit before it records success. Settled orphans are not ended again.

### Patch Changes

- Updated dependencies [c986cc1]
- Updated dependencies [dacb515]
- Updated dependencies [143a69e]
- Updated dependencies [38f5bb2]
- Updated dependencies [7350dcc]
- Updated dependencies [6e67bbf]
- Updated dependencies [e7cb990]
- Updated dependencies [6661f53]
  - @cotal-ai/core@0.151.0
  - @cotal-ai/workspace@0.151.0
  - @cotal-ai/lang@0.151.0

## 0.150.0

### Patch Changes

- Updated dependencies [8e2ba65]
- Updated dependencies [8ff39d3]
  - @cotal-ai/core@0.150.0
  - @cotal-ai/lang@0.150.0
  - @cotal-ai/workspace@0.150.0

## 0.149.0

### Patch Changes

- 7068f2b: Batch workflow inventory record reads so a few hundred completed runs do not require separate reads for every record. Preserve dotted endpoint names, program validation, deleted-record handling and unreadable revocation reporting. Only list credentials gain the records Direct Get permission; single-run reads and checkpoint answers keep their existing permissions.
- Updated dependencies [7068f2b]
- Updated dependencies [2d497ad]
- Updated dependencies [441ed3b]
- Updated dependencies [dd76ef4]
  - @cotal-ai/core@0.149.0
  - @cotal-ai/workspace@0.149.0
  - @cotal-ai/lang@0.149.0

## 0.148.2

### Patch Changes

- @cotal-ai/core@0.148.2
  - @cotal-ai/lang@0.148.2
  - @cotal-ai/workspace@0.148.2

## 0.148.1

### Patch Changes

- @cotal-ai/core@0.148.1
  - @cotal-ai/lang@0.148.1
  - @cotal-ai/workspace@0.148.1

## 0.148.0

### Patch Changes

- Updated dependencies [c8cf718]
  - @cotal-ai/core@0.148.0
  - @cotal-ai/workspace@0.148.0
  - @cotal-ai/lang@0.148.0

## 0.147.8

### Patch Changes

- @cotal-ai/core@0.147.8
  - @cotal-ai/lang@0.147.8
  - @cotal-ai/workspace@0.147.8

## 0.147.7

### Patch Changes

- @cotal-ai/core@0.147.7
  - @cotal-ai/lang@0.147.7
  - @cotal-ai/workspace@0.147.7

## 0.147.6

### Patch Changes

- @cotal-ai/core@0.147.6
  - @cotal-ai/lang@0.147.6
  - @cotal-ai/workspace@0.147.6

## 0.147.5

### Patch Changes

- @cotal-ai/core@0.147.5
  - @cotal-ai/lang@0.147.5
  - @cotal-ai/workspace@0.147.5

## 0.147.4

### Patch Changes

- Updated dependencies [49e8694]
  - @cotal-ai/core@0.147.4
  - @cotal-ai/workspace@0.147.4
  - @cotal-ai/lang@0.147.4

## 0.147.3

### Patch Changes

- @cotal-ai/core@0.147.3
  - @cotal-ai/lang@0.147.3
  - @cotal-ai/workspace@0.147.3

## 0.147.2

### Patch Changes

- Updated dependencies [30d8538]
  - @cotal-ai/core@0.147.2
  - @cotal-ai/workspace@0.147.2
  - @cotal-ai/lang@0.147.2

## 0.147.1

### Patch Changes

- @cotal-ai/core@0.147.1
  - @cotal-ai/lang@0.147.1
  - @cotal-ai/workspace@0.147.1

## 0.147.0

### Patch Changes

- Updated dependencies [b8b0ff4]
  - @cotal-ai/core@0.147.0
  - @cotal-ai/workspace@0.147.0
  - @cotal-ai/lang@0.147.0

## 0.146.0

### Patch Changes

- Updated dependencies [d312807]
- Updated dependencies [4536cfe]
- Updated dependencies [6cd9b65]
- Updated dependencies [e3cfcdb]
  - @cotal-ai/workspace@0.146.0
  - @cotal-ai/core@0.146.0
  - @cotal-ai/lang@0.146.0

## 0.145.1

### Patch Changes

- @cotal-ai/core@0.145.1
  - @cotal-ai/lang@0.145.1
  - @cotal-ai/workspace@0.145.1

## 0.145.0

### Patch Changes

- Updated dependencies [d7b0be0]
  - @cotal-ai/core@0.145.0
  - @cotal-ai/workspace@0.145.0
  - @cotal-ai/lang@0.145.0

## 0.144.0

### Patch Changes

- @cotal-ai/core@0.144.0
  - @cotal-ai/lang@0.144.0
  - @cotal-ai/workspace@0.144.0

## 0.143.0

### Patch Changes

- Updated dependencies [3651b42]
  - @cotal-ai/core@0.143.0
  - @cotal-ai/workspace@0.143.0
  - @cotal-ai/lang@0.143.0

## 0.142.0

### Patch Changes

- 32f93ed: Make `EndpointReply` a union on `ok`. Failed replies require an error; successful replies cannot carry one. TypeScript callers must construct the matching reply arm and narrow `ok` before using a required error. Interfaces that extended `EndpointReply` must use a type intersection instead.
  
  Keep acceptance data on local failed goal-follow results. The wire parser still rejects failed replies carrying data or missing their error. Narrowed readers no longer need fallback text for missing errors.
- Updated dependencies [3ad82f7]
- Updated dependencies [e16b8d9]
- Updated dependencies [32f93ed]
  - @cotal-ai/workspace@0.142.0
  - @cotal-ai/core@0.142.0
  - @cotal-ai/lang@0.142.0

## 0.141.11

### Patch Changes

- d389b22: A pause-plane deadline is recognized by the NATS client's TimeoutError class, so an error that only carries that name is no longer retried and then failed as a late reply.
- Updated dependencies [d389b22]
- Updated dependencies [28b2628]
  - @cotal-ai/core@0.141.11
  - @cotal-ai/workspace@0.141.11
  - @cotal-ai/lang@0.141.11

## 0.141.10

### Patch Changes

- Updated dependencies [392b738]
  - @cotal-ai/workspace@0.141.10
  - @cotal-ai/core@0.141.10
  - @cotal-ai/lang@0.141.10

## 0.141.9

### Patch Changes

- Updated dependencies [8d5f0d5]
- Updated dependencies [f6ec096]
  - @cotal-ai/core@0.141.9
  - @cotal-ai/workspace@0.141.9
  - @cotal-ai/lang@0.141.9

## 0.141.8

### Patch Changes

- Updated dependencies [29b229c]
  - @cotal-ai/core@0.141.8
  - @cotal-ai/workspace@0.141.8
  - @cotal-ai/lang@0.141.8

## 0.141.7

### Patch Changes

- @cotal-ai/core@0.141.7
  - @cotal-ai/lang@0.141.7
  - @cotal-ai/workspace@0.141.7

## 0.141.6

### Patch Changes

- @cotal-ai/core@0.141.6
  - @cotal-ai/lang@0.141.6
  - @cotal-ai/workspace@0.141.6

## 0.141.5

### Patch Changes

- @cotal-ai/core@0.141.5
  - @cotal-ai/lang@0.141.5
  - @cotal-ai/workspace@0.141.5

## 0.141.4

### Patch Changes

- Updated dependencies [d53d362]
  - @cotal-ai/workspace@0.141.4
  - @cotal-ai/core@0.141.4
  - @cotal-ai/lang@0.141.4

## 0.141.3

### Patch Changes

- Updated dependencies [a77ee62]
  - @cotal-ai/core@0.141.3
  - @cotal-ai/workspace@0.141.3
  - @cotal-ai/lang@0.141.3

## 0.141.2

### Patch Changes

- @cotal-ai/core@0.141.2
  - @cotal-ai/lang@0.141.2
  - @cotal-ai/workspace@0.141.2

## 0.141.1

### Patch Changes

- @cotal-ai/core@0.141.1
  - @cotal-ai/lang@0.141.1
  - @cotal-ai/workspace@0.141.1

## 0.141.0

### Minor Changes

- bacabd0: An agent can define its helper on the spawn itself. `cotal_spawn` takes a `persona` record (the persona prompt, role, model, variant, description, channels and capabilities) next to `name`, and the helper runs from a private snapshot of it. `persona.save: true` also writes a catalog copy under that name, owned by the spawner. A cotal-lang program does the same with `spawn({ name, prompt, ... }, opts)`, and the run journal records the definition and its digest, so a resume never submits another one. `cotal_persona` takes `capabilities` and says how a saved persona is removed.
  
  A helper never gets more than its spawner holds. On a static mesh every spawn is measured against the spawner's issued evidence: each channel, the role and each capability token it does not hold is refused by name, and a spawner whose evidence does not resolve hands on nothing. Operator commands and admin agents are exempt. A workflow run's spawns are bounded by what its starter held when the run was admitted, on its host and on any other static manager its spawn reaches, which reads the run's admission. A `cotal run start --local` run's helpers get only channels within the `--admit-read` and `--admit-publish` ceiling. The static agent mint now grants task-queue rows for each `role:<r>` capability, so a spawner hands on a role it was given either way. On a participant manager the issuing host makes the agent that asked for a helper its ledger parent, taking the caller from the spawn request it observed, and a run's helper is parented to the run's starter and also bounded by the grant its admission recorded. A run revoked mid-step starts no further helper, and a persona a run saves is owned by its starter. The loopback `verify-enrollment` door a host platform asks decides the same parent and bound and answers `parent`, and a retry of the same enrollment gets the same answer.
  
  A seat started by foreground `cotal spawn`, or a bare `cotal join`, on a static mesh is now issued against its own lifecycle. Its credential has no expiry unless `--expires-in` or `--expires-at` is passed, is never renewed, and is retired when the seat leaves cleanly.
  
  Breaking: a static spawner that hands its helpers channels, capabilities or a role it does not hold is refused, an older issuing host refuses the new enrollment field, an older manager refuses a run's spawn, which now names its run, an older reader refuses an admission carrying `spawnExempt` or `delegation`, and an enrollment retry is refused when its read set is not its grant's, which is the case for a grant an older host wrote for a helper that named only a subscribe set. See UPGRADING.

### Patch Changes

- Updated dependencies [bacabd0]
  - @cotal-ai/core@0.141.0
  - @cotal-ai/lang@0.141.0
  - @cotal-ai/workspace@0.141.0

## 0.140.8

### Patch Changes

- Updated dependencies [e477c34]
  - @cotal-ai/core@0.140.8
  - @cotal-ai/workspace@0.140.8
  - @cotal-ai/lang@0.140.8

## 0.140.7

### Patch Changes

- Updated dependencies [ee13146]
  - @cotal-ai/core@0.140.7
  - @cotal-ai/workspace@0.140.7
  - @cotal-ai/lang@0.140.7

## 0.140.6

### Patch Changes

- Updated dependencies [b415c78]
  - @cotal-ai/core@0.140.6
  - @cotal-ai/workspace@0.140.6
  - @cotal-ai/lang@0.140.6

## 0.140.5

### Patch Changes

- Updated dependencies [bcdf7b6]
  - @cotal-ai/core@0.140.5
  - @cotal-ai/workspace@0.140.5
  - @cotal-ai/lang@0.140.5

## 0.140.4

### Patch Changes

- Updated dependencies [293f937]
  - @cotal-ai/core@0.140.4
  - @cotal-ai/workspace@0.140.4
  - @cotal-ai/lang@0.140.4

## 0.140.3

### Patch Changes

- @cotal-ai/core@0.140.3
  - @cotal-ai/lang@0.140.3
  - @cotal-ai/workspace@0.140.3

## 0.140.2

### Patch Changes

- @cotal-ai/core@0.140.2
  - @cotal-ai/lang@0.140.2
  - @cotal-ai/workspace@0.140.2

## 0.140.1

### Patch Changes

- @cotal-ai/core@0.140.1
  - @cotal-ai/lang@0.140.1
  - @cotal-ai/workspace@0.140.1

## 0.140.0

### Patch Changes

- Updated dependencies [485bbfe]
- Updated dependencies [4da6cf5]
  - @cotal-ai/core@0.140.0
  - @cotal-ai/workspace@0.140.0
  - @cotal-ai/lang@0.140.0

## 0.139.1

### Patch Changes

- Updated dependencies [644f6eb]
  - @cotal-ai/core@0.139.1
  - @cotal-ai/workspace@0.139.1
  - @cotal-ai/lang@0.139.1

## 0.139.0

### Patch Changes

- Updated dependencies [c3d4af4]
  - @cotal-ai/core@0.139.0
  - @cotal-ai/workspace@0.139.0
  - @cotal-ai/lang@0.139.0

## 0.138.2

### Patch Changes

- Updated dependencies [a2fba68]
  - @cotal-ai/workspace@0.138.2
  - @cotal-ai/core@0.138.2
  - @cotal-ai/lang@0.138.2

## 0.138.1

### Patch Changes

- @cotal-ai/core@0.138.1
  - @cotal-ai/lang@0.138.1
  - @cotal-ai/workspace@0.138.1

## 0.138.0

### Patch Changes

- Updated dependencies [534382c]
- Updated dependencies [85f288b]
- Updated dependencies [3473992]
- Updated dependencies [789c904]
  - @cotal-ai/core@0.138.0
  - @cotal-ai/workspace@0.138.0
  - @cotal-ai/lang@0.138.0

## 0.137.0

### Patch Changes

- @cotal-ai/core@0.137.0
  - @cotal-ai/lang@0.137.0
  - @cotal-ai/workspace@0.137.0

## 0.136.8

### Patch Changes

- @cotal-ai/core@0.136.8
  - @cotal-ai/lang@0.136.8
  - @cotal-ai/workspace@0.136.8

## 0.136.7

### Patch Changes

- @cotal-ai/core@0.136.7
  - @cotal-ai/lang@0.136.7
  - @cotal-ai/workspace@0.136.7

## 0.136.6

### Patch Changes

- @cotal-ai/core@0.136.6
  - @cotal-ai/lang@0.136.6
  - @cotal-ai/workspace@0.136.6

## 0.136.5

### Patch Changes

- Updated dependencies [e8003ed]
  - @cotal-ai/core@0.136.5
  - @cotal-ai/workspace@0.136.5
  - @cotal-ai/lang@0.136.5

## 0.136.4

### Patch Changes

- @cotal-ai/core@0.136.4
  - @cotal-ai/lang@0.136.4
  - @cotal-ai/workspace@0.136.4

## 0.136.3

### Patch Changes

- @cotal-ai/core@0.136.3
  - @cotal-ai/lang@0.136.3
  - @cotal-ai/workspace@0.136.3

## 0.136.2

### Patch Changes

- @cotal-ai/core@0.136.2
  - @cotal-ai/lang@0.136.2
  - @cotal-ai/workspace@0.136.2

## 0.136.1

### Patch Changes

- Updated dependencies [102c2aa]
  - @cotal-ai/lang@0.136.1
  - @cotal-ai/core@0.136.1
  - @cotal-ai/workspace@0.136.1

## 0.136.0

### Patch Changes

- Updated dependencies [f5251ae]
  - @cotal-ai/core@0.136.0
  - @cotal-ai/workspace@0.136.0
  - @cotal-ai/lang@0.136.0

## 0.135.21

### Patch Changes

- Updated dependencies [a259571]
  - @cotal-ai/core@0.135.21
  - @cotal-ai/workspace@0.135.21
  - @cotal-ai/lang@0.135.21

## 0.135.20

### Patch Changes

- Updated dependencies [d90d949]
  - @cotal-ai/lang@0.135.20
  - @cotal-ai/core@0.135.20
  - @cotal-ai/workspace@0.135.20

## 0.135.19

### Patch Changes

- Updated dependencies [0fa57f9]
  - @cotal-ai/lang@0.135.19
  - @cotal-ai/core@0.135.19
  - @cotal-ai/workspace@0.135.19

## 0.135.18

### Patch Changes

- @cotal-ai/core@0.135.18
  - @cotal-ai/lang@0.135.18
  - @cotal-ai/workspace@0.135.18

## 0.135.17

### Patch Changes

- 55e8d0b: A `cotal run` from a managed seat with no `--space` now probes the recorded brokers once. Before, the seat resolve swept the registry, and when it did not apply (an open mesh, or a seat whose own space was down) the operator resolve swept it again, so each record that did not answer was probed twice and the two resolves could judge different registry states. `resolveSeatControlTarget` now reads a sweep its caller hands in, and the new `sweepForSeatResolve` takes that sweep once when the seat resolve would.
- Updated dependencies [55e8d0b]
  - @cotal-ai/workspace@0.135.17
  - @cotal-ai/core@0.135.17
  - @cotal-ai/lang@0.135.17

## 0.135.16

### Patch Changes

- @cotal-ai/core@0.135.16
  - @cotal-ai/lang@0.135.16
  - @cotal-ai/workspace@0.135.16

## 0.135.15

### Patch Changes

- @cotal-ai/core@0.135.15
  - @cotal-ai/lang@0.135.15
  - @cotal-ai/workspace@0.135.15

## 0.135.14

### Patch Changes

- @cotal-ai/core@0.135.14
  - @cotal-ai/lang@0.135.14
  - @cotal-ai/workspace@0.135.14

## 0.135.13

### Patch Changes

- @cotal-ai/core@0.135.13
  - @cotal-ai/lang@0.135.13
  - @cotal-ai/workspace@0.135.13

## 0.135.12

### Patch Changes

- @cotal-ai/core@0.135.12
  - @cotal-ai/lang@0.135.12
  - @cotal-ai/workspace@0.135.12

## 0.135.11

### Patch Changes

- @cotal-ai/core@0.135.11
  - @cotal-ai/lang@0.135.11
  - @cotal-ai/workspace@0.135.11

## 0.135.10

### Patch Changes

- Updated dependencies [985dbc5]
  - @cotal-ai/core@0.135.10
  - @cotal-ai/workspace@0.135.10
  - @cotal-ai/lang@0.135.10

## 0.135.9

### Patch Changes

- @cotal-ai/core@0.135.9
  - @cotal-ai/lang@0.135.9
  - @cotal-ai/workspace@0.135.9

## 0.135.8

### Patch Changes

- Updated dependencies [0c09e47]
  - @cotal-ai/core@0.135.8
  - @cotal-ai/workspace@0.135.8
  - @cotal-ai/lang@0.135.8

## 0.135.7

### Patch Changes

- Updated dependencies [bb263b1]
  - @cotal-ai/core@0.135.7
  - @cotal-ai/workspace@0.135.7
  - @cotal-ai/lang@0.135.7

## 0.135.6

### Patch Changes

- Updated dependencies [65311dd]
  - @cotal-ai/core@0.135.6
  - @cotal-ai/workspace@0.135.6
  - @cotal-ai/lang@0.135.6

## 0.135.5

### Patch Changes

- @cotal-ai/core@0.135.5
  - @cotal-ai/lang@0.135.5
  - @cotal-ai/workspace@0.135.5

## 0.135.4

### Patch Changes

- @cotal-ai/core@0.135.4
  - @cotal-ai/lang@0.135.4
  - @cotal-ai/workspace@0.135.4

## 0.135.3

### Patch Changes

- acf4453: The full `cotal run` list answers from a manager that reaches its broker over a slow link. Before, the manager read every run's record, revocation marker and program one broker round trip at a time. With about 90 runs and 60 ms round trips, that ran past the 25 s budget, and the list failed with `deadline-exceeded`. Rows are now read eight at a time, and each run's marker and program are read together. The same list answers in about 9 s and carries the same rows.
- @cotal-ai/core@0.135.3
  - @cotal-ai/lang@0.135.3
  - @cotal-ai/workspace@0.135.3

## 0.135.2

### Patch Changes

- @cotal-ai/core@0.135.2
  - @cotal-ai/lang@0.135.2
  - @cotal-ai/workspace@0.135.2

## 0.135.1

### Patch Changes

- Updated dependencies [b3b4bf1]
  - @cotal-ai/workspace@0.135.1
  - @cotal-ai/core@0.135.1
  - @cotal-ai/lang@0.135.1

## 0.135.0

### Patch Changes

- Updated dependencies [a35249d]
- Updated dependencies [21f937e]
- Updated dependencies [67e439b]
- Updated dependencies [e56dc31]
- Updated dependencies [1d8d6c5]
- Updated dependencies [a1e7bc6]
- Updated dependencies [b1462d3]
- Updated dependencies [e7fbeb8]
  - @cotal-ai/core@0.135.0
  - @cotal-ai/workspace@0.135.0
  - @cotal-ai/lang@0.135.0

## 0.134.0

### Patch Changes

- Updated dependencies [4ee7ede]
- Updated dependencies [86de17e]
- Updated dependencies [4272b2e]
  - @cotal-ai/core@0.134.0
  - @cotal-ai/workspace@0.134.0
  - @cotal-ai/lang@0.134.0

## 0.133.13

### Patch Changes

- Updated dependencies [c21c940]
- Updated dependencies [6fcac9f]
- Updated dependencies [ddd3253]
- Updated dependencies [331f050]
  - @cotal-ai/workspace@0.133.13
  - @cotal-ai/core@0.133.13
  - @cotal-ai/lang@0.133.13

## 0.133.12

### Patch Changes

- 13499c0: Rewrite Security and Agent coordination as focused MDX explanations with complete supporting references. Preserve documentation URLs, Markdown downloads, and offline documentation tools, and update source links and documentation checks for the renamed pages.
- Updated dependencies [13499c0]
- Updated dependencies [13499c0]
- Updated dependencies [13499c0]
- Updated dependencies [13499c0]
  - @cotal-ai/lang@0.133.12
  - @cotal-ai/core@0.133.12
  - @cotal-ai/workspace@0.133.12

## 0.133.11

### Patch Changes

- @cotal-ai/core@0.133.11
  - @cotal-ai/lang@0.133.11
  - @cotal-ai/workspace@0.133.11

## 0.133.10

### Patch Changes

- @cotal-ai/core@0.133.10
  - @cotal-ai/lang@0.133.10
  - @cotal-ai/workspace@0.133.10

## 0.133.9

### Patch Changes

- Updated dependencies [2c9a28d]
  - @cotal-ai/core@0.133.9
  - @cotal-ai/workspace@0.133.9
  - @cotal-ai/lang@0.133.9

## 0.133.8

### Patch Changes

- @cotal-ai/core@0.133.8
  - @cotal-ai/lang@0.133.8
  - @cotal-ai/workspace@0.133.8

## 0.133.7

### Patch Changes

- Updated dependencies [dd729aa]
- Updated dependencies [55a7597]
  - @cotal-ai/core@0.133.7
  - @cotal-ai/workspace@0.133.7
  - @cotal-ai/lang@0.133.7

## 0.133.6

### Patch Changes

- @cotal-ai/core@0.133.6
  - @cotal-ai/lang@0.133.6
  - @cotal-ai/workspace@0.133.6

## 0.133.5

### Patch Changes

- 42713d5: A `wait` decides which deadlines it arms in one place, `waitTimers`, and the binding, `wait`, `waitDown` and `waitReplied` all take its result. Behavior is unchanged.
- Updated dependencies [9dd94c6]
  - @cotal-ai/core@0.133.5
  - @cotal-ai/workspace@0.133.5
  - @cotal-ai/lang@0.133.5

## 0.133.4

### Patch Changes

- Updated dependencies [5629f59]
- Updated dependencies [4b483de]
- Updated dependencies [60b5c33]
  - @cotal-ai/lang@0.133.4
  - @cotal-ai/core@0.133.4
  - @cotal-ai/workspace@0.133.4

## 0.133.3

### Patch Changes

- Updated dependencies [22bf7bf]
  - @cotal-ai/workspace@0.133.3
  - @cotal-ai/core@0.133.3
  - @cotal-ai/lang@0.133.3

## 0.133.2

### Patch Changes

- Updated dependencies [3f005b8]
- Updated dependencies [6ba609a]
  - @cotal-ai/core@0.133.2
  - @cotal-ai/workspace@0.133.2
  - @cotal-ai/lang@0.133.2

## 0.133.1

### Patch Changes

- Updated dependencies [ee1b7d4]
- Updated dependencies [a8f140c]
- Updated dependencies [28b245f]
- Updated dependencies [b786ccd]
  - @cotal-ai/core@0.133.1
  - @cotal-ai/lang@0.133.1
  - @cotal-ai/workspace@0.133.1

## 0.133.0

### Patch Changes

- @cotal-ai/core@0.133.0
  - @cotal-ai/lang@0.133.0
  - @cotal-ai/workspace@0.133.0

## 0.132.7

### Patch Changes

- Updated dependencies [ad4a37e]
  - @cotal-ai/core@0.132.7
  - @cotal-ai/workspace@0.132.7
  - @cotal-ai/lang@0.132.7

## 0.132.6

### Patch Changes

- @cotal-ai/core@0.132.6
  - @cotal-ai/lang@0.132.6
  - @cotal-ai/workspace@0.132.6

## 0.132.5

### Patch Changes

- @cotal-ai/core@0.132.5
  - @cotal-ai/lang@0.132.5
  - @cotal-ai/workspace@0.132.5

## 0.132.4

### Patch Changes

- Updated dependencies [c0e9b6f]
  - @cotal-ai/workspace@0.132.4
  - @cotal-ai/core@0.132.4
  - @cotal-ai/lang@0.132.4

## 0.132.3

### Patch Changes

- Updated dependencies [35eb67a]
  - @cotal-ai/core@0.132.3
  - @cotal-ai/workspace@0.132.3
  - @cotal-ai/lang@0.132.3

## 0.132.2

### Patch Changes

- Updated dependencies [ebabb1e]
- Updated dependencies [6e0f8d1]
  - @cotal-ai/core@0.132.2
  - @cotal-ai/workspace@0.132.2
  - @cotal-ai/lang@0.132.2

## 0.132.1

### Patch Changes

- @cotal-ai/core@0.132.1
  - @cotal-ai/lang@0.132.1
  - @cotal-ai/workspace@0.132.1

## 0.132.0

### Patch Changes

- Updated dependencies [5b197c0]
- Updated dependencies [7613605]
- Updated dependencies [2f0e7c8]
  - @cotal-ai/workspace@0.132.0
  - @cotal-ai/core@0.132.0
  - @cotal-ai/lang@0.132.0

## 0.131.6

### Patch Changes

- @cotal-ai/core@0.131.6
  - @cotal-ai/lang@0.131.6
  - @cotal-ai/workspace@0.131.6

## 0.131.5

### Patch Changes

- Updated dependencies [e78de30]
  - @cotal-ai/core@0.131.5
  - @cotal-ai/workspace@0.131.5
  - @cotal-ai/lang@0.131.5

## 0.131.4

### Patch Changes

- @cotal-ai/core@0.131.4
  - @cotal-ai/lang@0.131.4
  - @cotal-ai/workspace@0.131.4

## 0.131.3

### Patch Changes

- @cotal-ai/core@0.131.3
  - @cotal-ai/lang@0.131.3
  - @cotal-ai/workspace@0.131.3

## 0.131.2

### Patch Changes

- @cotal-ai/core@0.131.2
  - @cotal-ai/lang@0.131.2
  - @cotal-ai/workspace@0.131.2

## 0.131.1

### Patch Changes

- @cotal-ai/core@0.131.1
  - @cotal-ai/lang@0.131.1
  - @cotal-ai/workspace@0.131.1

## 0.131.0

### Patch Changes

- Updated dependencies [f7c2c28]
- Updated dependencies [0e65b6f]
- Updated dependencies [daff420]
  - @cotal-ai/core@0.131.0
  - @cotal-ai/workspace@0.131.0
  - @cotal-ai/lang@0.131.0

## 0.130.2

### Patch Changes

- @cotal-ai/core@0.130.2
  - @cotal-ai/lang@0.130.2
  - @cotal-ai/workspace@0.130.2

## 0.130.1

### Patch Changes

- Updated dependencies [029df4f]
  - @cotal-ai/lang@0.130.1
  - @cotal-ai/core@0.130.1
  - @cotal-ai/workspace@0.130.1

## 0.130.0

### Patch Changes

- Updated dependencies [025d175]
- Updated dependencies [27250e3]
  - @cotal-ai/core@0.130.0
  - @cotal-ai/workspace@0.130.0
  - @cotal-ai/lang@0.130.0

## 0.129.9

### Patch Changes

- Updated dependencies [1a59b0a]
- Updated dependencies [b94f83a]
  - @cotal-ai/core@0.129.9
  - @cotal-ai/workspace@0.129.9
  - @cotal-ai/lang@0.129.9

## 0.129.8

### Patch Changes

- Updated dependencies [43b7cb9]
  - @cotal-ai/workspace@0.129.8
  - @cotal-ai/core@0.129.8
  - @cotal-ai/lang@0.129.8

## 0.129.7

### Patch Changes

- Updated dependencies [853005f]
  - @cotal-ai/workspace@0.129.7
  - @cotal-ai/core@0.129.7
  - @cotal-ai/lang@0.129.7

## 0.129.6

### Patch Changes

- @cotal-ai/core@0.129.6
  - @cotal-ai/lang@0.129.6
  - @cotal-ai/workspace@0.129.6

## 0.129.5

### Patch Changes

- @cotal-ai/core@0.129.5
  - @cotal-ai/lang@0.129.5
  - @cotal-ai/workspace@0.129.5

## 0.129.4

### Patch Changes

- @cotal-ai/core@0.129.4
  - @cotal-ai/lang@0.129.4
  - @cotal-ai/workspace@0.129.4

## 0.129.3

### Patch Changes

- Updated dependencies [c6ddccc]
- Updated dependencies [565f465]
  - @cotal-ai/core@0.129.3
  - @cotal-ai/workspace@0.129.3
  - @cotal-ai/lang@0.129.3

## 0.129.2

### Patch Changes

- @cotal-ai/core@0.129.2
  - @cotal-ai/lang@0.129.2
  - @cotal-ai/workspace@0.129.2

## 0.129.1

### Patch Changes

- @cotal-ai/core@0.129.1
  - @cotal-ai/lang@0.129.1
  - @cotal-ai/workspace@0.129.1

## 0.129.0

### Patch Changes

- Updated dependencies [de421cd]
  - @cotal-ai/workspace@0.129.0
  - @cotal-ai/core@0.129.0
  - @cotal-ai/lang@0.129.0

## 0.128.7

### Patch Changes

- @cotal-ai/core@0.128.7
  - @cotal-ai/lang@0.128.7
  - @cotal-ai/workspace@0.128.7

## 0.128.6

### Patch Changes

- @cotal-ai/core@0.128.6
  - @cotal-ai/lang@0.128.6
  - @cotal-ai/workspace@0.128.6

## 0.128.5

### Patch Changes

- Updated dependencies [1c86343]
  - @cotal-ai/core@0.128.5
  - @cotal-ai/workspace@0.128.5
  - @cotal-ai/lang@0.128.5

## 0.128.4

### Patch Changes

- Updated dependencies [4bfbede]
  - @cotal-ai/core@0.128.4
  - @cotal-ai/workspace@0.128.4
  - @cotal-ai/lang@0.128.4

## 0.128.3

### Patch Changes

- Updated dependencies [76fcf89]
  - @cotal-ai/workspace@0.128.3
  - @cotal-ai/core@0.128.3
  - @cotal-ai/lang@0.128.3

## 0.128.2

### Patch Changes

- @cotal-ai/core@0.128.2
  - @cotal-ai/lang@0.128.2
  - @cotal-ai/workspace@0.128.2

## 0.128.1

### Patch Changes

- Updated dependencies [20a5c96]
- Updated dependencies [985519f]
  - @cotal-ai/core@0.128.1
  - @cotal-ai/workspace@0.128.1
  - @cotal-ai/lang@0.128.1

## 0.128.0

### Patch Changes

- Updated dependencies [1f8bfe5]
  - @cotal-ai/workspace@0.128.0
  - @cotal-ai/core@0.128.0
  - @cotal-ai/lang@0.128.0

## 0.127.5

### Patch Changes

- @cotal-ai/core@0.127.5
  - @cotal-ai/lang@0.127.5
  - @cotal-ai/workspace@0.127.5

## 0.127.4

### Patch Changes

- Updated dependencies [9dc9bc4]
  - @cotal-ai/workspace@0.127.4
  - @cotal-ai/core@0.127.4
  - @cotal-ai/lang@0.127.4

## 0.127.3

### Patch Changes

- Updated dependencies [5ad71cb]
  - @cotal-ai/core@0.127.3
  - @cotal-ai/workspace@0.127.3
  - @cotal-ai/lang@0.127.3

## 0.127.2

### Patch Changes

- @cotal-ai/core@0.127.2
  - @cotal-ai/lang@0.127.2
  - @cotal-ai/workspace@0.127.2

## 0.127.1

### Patch Changes

- Updated dependencies [beade82]
  - @cotal-ai/core@0.127.1
  - @cotal-ai/workspace@0.127.1
  - @cotal-ai/lang@0.127.1

## 0.127.0

### Minor Changes

- 53fbd95: Allow an authorized personal native conversation to bind itself with `participant()` and receive hosted workflow turns through a finite exact-lifecycle lease without gaining manager seat custody.

### Patch Changes

- Updated dependencies [53fbd95]
  - @cotal-ai/core@0.127.0
  - @cotal-ai/lang@0.127.0
  - @cotal-ai/workspace@0.127.0

## 0.126.3

### Patch Changes

- @cotal-ai/core@0.126.3
  - @cotal-ai/lang@0.126.3
  - @cotal-ai/workspace@0.126.3

## 0.126.2

### Patch Changes

- Updated dependencies [566b08f]
  - @cotal-ai/workspace@0.126.2
  - @cotal-ai/core@0.126.2
  - @cotal-ai/lang@0.126.2

## 0.126.1

### Patch Changes

- @cotal-ai/core@0.126.1
  - @cotal-ai/lang@0.126.1
  - @cotal-ai/workspace@0.126.1

## 0.126.0

### Patch Changes

- Updated dependencies [6481f8b]
  - @cotal-ai/workspace@0.126.0
  - @cotal-ai/core@0.126.0
  - @cotal-ai/lang@0.126.0

## 0.125.0

### Patch Changes

- Updated dependencies [b2413e2]
  - @cotal-ai/core@0.125.0
  - @cotal-ai/workspace@0.125.0
  - @cotal-ai/lang@0.125.0

## 0.124.3

### Patch Changes

- @cotal-ai/core@0.124.3
  - @cotal-ai/lang@0.124.3
  - @cotal-ai/workspace@0.124.3

## 0.124.2

### Patch Changes

- Updated dependencies [05eba85]
  - @cotal-ai/workspace@0.124.2
  - @cotal-ai/core@0.124.2
  - @cotal-ai/lang@0.124.2

## 0.124.1

### Patch Changes

- @cotal-ai/core@0.124.1
  - @cotal-ai/lang@0.124.1
  - @cotal-ai/workspace@0.124.1

## 0.124.0

### Patch Changes

- @cotal-ai/core@0.124.0
  - @cotal-ai/lang@0.124.0
  - @cotal-ai/workspace@0.124.0

## 0.123.0

### Patch Changes

- @cotal-ai/core@0.123.0
  - @cotal-ai/lang@0.123.0
  - @cotal-ai/workspace@0.123.0

## 0.122.0

### Patch Changes

- Updated dependencies [b318ddd]
  - @cotal-ai/core@0.122.0
  - @cotal-ai/workspace@0.122.0
  - @cotal-ai/lang@0.122.0

## 0.121.7

### Patch Changes

- Updated dependencies [05ecb0d]
- Updated dependencies [912de5d]
  - @cotal-ai/core@0.121.7
  - @cotal-ai/workspace@0.121.7
  - @cotal-ai/lang@0.121.7

## 0.121.6

### Patch Changes

- @cotal-ai/core@0.121.6
  - @cotal-ai/lang@0.121.6
  - @cotal-ai/workspace@0.121.6

## 0.121.5

### Patch Changes

- 9aec92a: Call `timer.unref()` directly on the loop-lag tick timer in `host-starvation.ts` instead of `timer.unref?.()`, removing the misleading DOM/bundler comment and failing loudly if a timer lacks `unref`.
- @cotal-ai/core@0.121.5
  - @cotal-ai/lang@0.121.5
  - @cotal-ai/workspace@0.121.5

## 0.121.4

### Patch Changes

- Updated dependencies [672725a]
  - @cotal-ai/workspace@0.121.4
  - @cotal-ai/core@0.121.4
  - @cotal-ai/lang@0.121.4

## 0.121.3

### Patch Changes

- Updated dependencies [a90d7ba]
- Updated dependencies [fe38cbd]
- Updated dependencies [479895c]
- Updated dependencies [baf9576]
- Updated dependencies [6990d29]
- Updated dependencies [a77ac87]
- Updated dependencies [d189272]
  - @cotal-ai/workspace@0.121.3
  - @cotal-ai/core@0.121.3
  - @cotal-ai/lang@0.121.3

## 0.121.2

### Patch Changes

- Updated dependencies [60f5412]
- Updated dependencies [af4b631]
- Updated dependencies [3d07896]
- Updated dependencies [1446ee9]
- Updated dependencies [d98674a]
- Updated dependencies [f450bfe]
- Updated dependencies [ee93749]
  - @cotal-ai/lang@0.121.2
  - @cotal-ai/core@0.121.2
  - @cotal-ai/workspace@0.121.2

## 0.121.1

### Patch Changes

- Updated dependencies [44ff795]
  - @cotal-ai/workspace@0.121.1
  - @cotal-ai/core@0.121.1
  - @cotal-ai/lang@0.121.1

## 0.121.0

### Patch Changes

- Updated dependencies [5d01ea1]
  - @cotal-ai/core@0.121.0
  - @cotal-ai/workspace@0.121.0
  - @cotal-ai/lang@0.121.0

## 0.120.2

### Patch Changes

- @cotal-ai/core@0.120.2
  - @cotal-ai/lang@0.120.2
  - @cotal-ai/workspace@0.120.2

## 0.120.1

### Patch Changes

- @cotal-ai/core@0.120.1
  - @cotal-ai/lang@0.120.1
  - @cotal-ai/workspace@0.120.1

## 0.120.0

### Patch Changes

- @cotal-ai/core@0.120.0
  - @cotal-ai/lang@0.120.0
  - @cotal-ai/workspace@0.120.0

## 0.119.5

### Patch Changes

- Updated dependencies [8f7d6dd]
  - @cotal-ai/core@0.119.5
  - @cotal-ai/workspace@0.119.5
  - @cotal-ai/lang@0.119.5

## 0.119.4

### Patch Changes

- ed5c23f: Remedies, hints and messages from `run`, `actor` and `auth`, `logout`, `supervise` and `manager`, `deliver`, `docs`, `daemon`, `linear`, the web dashboard, the console, the Claude Code connector, a run's checkpoint prompt and the endpoint issuance gate now name the commands they suggest in backticks, so a terminal keeps each one whole and `--json` carries the same text. They named them bare after other words, as in "list the recorded runs with cotal run", which split inside the command when the line wrapped.
- Updated dependencies [ed5c23f]
- Updated dependencies [ed5c23f]
  - @cotal-ai/workspace@0.119.4
  - @cotal-ai/core@0.119.4
  - @cotal-ai/lang@0.119.4

## 0.119.3

### Patch Changes

- 8866e1e: Endpoint calls now resolve only the command contracts they need instead of fetching the endpoint's complete visible surface. Manager operations that used to read 124 contract-store artifacts for a 40-command surface now read six artifacts for one command, while `describe` still resolves every visible command.
- Updated dependencies [8866e1e]
  - @cotal-ai/core@0.119.3
  - @cotal-ai/workspace@0.119.3
  - @cotal-ai/lang@0.119.3

## 0.119.2

### Patch Changes

- Updated dependencies [4c61283]
  - @cotal-ai/workspace@0.119.2
  - @cotal-ai/core@0.119.2
  - @cotal-ai/lang@0.119.2

## 0.119.1

### Patch Changes

- 7c52767: A stopped space's last operation now names its command in backticks, as in "its last operation, `cotal down`, completed", so `status`, `use`, `space` and `space show` no longer split it after `cotal`. With a 36-character space name, `status` at 80 columns broke inside `cotal down`, and `use` broke the same way at 40 columns. `--json` carries the same text, so `lastOperation` and the selected space's `message` now hold the backticks. The `--on` help of `run` and its `start`, `show`, `answer` and `amend` verbs, and the refusal for a malformed `--on`, now write `` `cotal ps` ``, and the `--launch` help of `supervise` writes `` `cotal up -f` `` and `` `spawn -f` ``.
- f57bc1f: Redirecting stderr no longer leaves ANSI color in the file. Color under `auto` was decided by stdout alone, so `cotal spawn 2>err.txt` on a terminal wrote `Mesh:` headings and `✗` refusals to `err.txt` with their color codes, and `cotal spawn >out.txt` left the refusal on the terminal uncolored. Each stream is now colored only when it is a terminal, so a pipe or redirect of either stream is plain text. Reports, help, warnings and failure reports take their color from the stream they are written to, as do most error lines. Some other lines a command writes directly, such as progress notes, are colored only when stdout and stderr are both terminals. `always`, `never`, `--no-color`, `NO_COLOR`, `FORCE_COLOR` and `TERM=dumb` keep their meaning for both streams.
- Updated dependencies [7c52767]
- Updated dependencies [f57bc1f]
- Updated dependencies [9f32677]
- Updated dependencies [3431be6]
  - @cotal-ai/workspace@0.119.1
  - @cotal-ai/core@0.119.1
  - @cotal-ai/lang@0.119.1

## 0.119.0

### Patch Changes

- Updated dependencies [ba731fe]
  - @cotal-ai/workspace@0.119.0
  - @cotal-ai/core@0.119.0
  - @cotal-ai/lang@0.119.0

## 0.118.3

### Patch Changes

- @cotal-ai/core@0.118.3
  - @cotal-ai/lang@0.118.3
  - @cotal-ai/workspace@0.118.3

## 0.118.2

### Patch Changes

- @cotal-ai/core@0.118.2
  - @cotal-ai/lang@0.118.2
  - @cotal-ai/workspace@0.118.2

## 0.118.1

### Patch Changes

- @cotal-ai/core@0.118.1
  - @cotal-ai/lang@0.118.1
  - @cotal-ai/workspace@0.118.1

## 0.118.0

### Patch Changes

- @cotal-ai/core@0.118.0
  - @cotal-ai/lang@0.118.0
  - @cotal-ai/workspace@0.118.0

## 0.117.1

### Patch Changes

- @cotal-ai/core@0.117.1
  - @cotal-ai/lang@0.117.1
  - @cotal-ai/workspace@0.117.1

## 0.117.0

### Patch Changes

- Updated dependencies [c93dded]
  - @cotal-ai/core@0.117.0
  - @cotal-ai/workspace@0.117.0
  - @cotal-ai/lang@0.117.0

## 0.116.5

### Patch Changes

- Updated dependencies [e9edf03]
  - @cotal-ai/workspace@0.116.5
  - @cotal-ai/core@0.116.5
  - @cotal-ai/lang@0.116.5

## 0.116.4

### Patch Changes

- Updated dependencies [afcfc54]
  - @cotal-ai/workspace@0.116.4
  - @cotal-ai/core@0.116.4
  - @cotal-ai/lang@0.116.4

## 0.116.3

### Patch Changes

- Updated dependencies [ed72118]
- Updated dependencies [1819877]
  - @cotal-ai/workspace@0.116.3
  - @cotal-ai/core@0.116.3
  - @cotal-ai/lang@0.116.3

## 0.116.2

### Patch Changes

- Updated dependencies [64add96]
  - @cotal-ai/workspace@0.116.2
  - @cotal-ai/core@0.116.2
  - @cotal-ai/lang@0.116.2

## 0.116.1

### Patch Changes

- Updated dependencies [31cb8e5]
- Updated dependencies [c6be6dd]
- Updated dependencies [331ea96]
- Updated dependencies [211c572]
- Updated dependencies [b695d8a]
- Updated dependencies [f561850]
  - @cotal-ai/core@0.116.1
  - @cotal-ai/workspace@0.116.1
  - @cotal-ai/lang@0.116.1

## 0.116.0

### Patch Changes

- 2e7cdfd: A workflow conclave's membership write is fenced by each member lifecycle's exact read-ACL row, as the delivery daemon's join is: the row is read just before the commit and again after it, a member the row no longer covers gets no row, and a row written while the row was narrowed is removed by its exact key. Before, a conclave executing while a member was retiring could create that member's row after the retirement's inventory, and the retired lifecycle kept it. The run-mediator profile gains the read of the ACL registry this needs; a mesh without that registry (open mode) is unchanged.
- Updated dependencies [3c60b76]
- Updated dependencies [2e7cdfd]
- Updated dependencies [5b85487]
- Updated dependencies [ff23d2d]
- Updated dependencies [c19eaf9]
- Updated dependencies [c8072d6]
- Updated dependencies [726cd81]
- Updated dependencies [352ee27]
- Updated dependencies [cf3218f]
- Updated dependencies [81a6062]
- Updated dependencies [ff12daa]
- Updated dependencies [fee5f39]
- Updated dependencies [a8a49b7]
  - @cotal-ai/core@0.116.0
  - @cotal-ai/workspace@0.116.0
  - @cotal-ai/lang@0.116.0

## 0.115.4

### Patch Changes

- Updated dependencies [352d94d]
  - @cotal-ai/workspace@0.115.4
  - @cotal-ai/core@0.115.4
  - @cotal-ai/lang@0.115.4

## 0.115.3

### Patch Changes

- Updated dependencies [4e84742]
  - @cotal-ai/workspace@0.115.3
  - @cotal-ai/core@0.115.3
  - @cotal-ai/lang@0.115.3

## 0.115.2

### Patch Changes

- Updated dependencies [fe37cb4]
  - @cotal-ai/core@0.115.2
  - @cotal-ai/workspace@0.115.2
  - @cotal-ai/lang@0.115.2

## 0.115.1

### Patch Changes

- @cotal-ai/core@0.115.1
  - @cotal-ai/lang@0.115.1
  - @cotal-ai/workspace@0.115.1

## 0.115.0

### Patch Changes

- @cotal-ai/core@0.115.0
  - @cotal-ai/lang@0.115.0
  - @cotal-ai/workspace@0.115.0

## 0.114.1

### Patch Changes

- Updated dependencies [12f2b47]
  - @cotal-ai/workspace@0.114.1
  - @cotal-ai/core@0.114.1
  - @cotal-ai/lang@0.114.1

## 0.114.0

### Patch Changes

- @cotal-ai/core@0.114.0
  - @cotal-ai/lang@0.114.0
  - @cotal-ai/workspace@0.114.0

## 0.113.3

### Patch Changes

- Updated dependencies [d4a9361]
  - @cotal-ai/core@0.113.3
  - @cotal-ai/workspace@0.113.3
  - @cotal-ai/lang@0.113.3

## 0.113.2

### Patch Changes

- Updated dependencies [09f2707]
  - @cotal-ai/workspace@0.113.2
  - @cotal-ai/core@0.113.2
  - @cotal-ai/lang@0.113.2

## 0.113.1

### Patch Changes

- Updated dependencies [14c4333]
- Updated dependencies [51d8642]
  - @cotal-ai/core@0.113.1
  - @cotal-ai/workspace@0.113.1
  - @cotal-ai/lang@0.113.1

## 0.113.0

### Patch Changes

- 29c67fe: A records-KV value that is not JSON is refused as `internal` and names its key from every reader of that bucket. `decodeRecordJson` is that decoder. The goal, checkpoint, service, lease, answer, notice, migration, lifecycle and issued-authority readers use it, and the private copies are gone, so a caller that classifies `EpEnvelopeError` no longer sees a bare `SyntaxError` for the same corruption.
  
  Presence readers share `isPresenceRow`. A row needs a non-empty `card.id` equal to its key, a string `card.name`, a known status, a finite `ts`, string display fields, and a condition that is either absent or an object with a string code. The core observer, the runtime and the CLI inventory call that guard.
- Updated dependencies [38fc031]
- Updated dependencies [c1ff7d8]
- Updated dependencies [29c67fe]
- Updated dependencies [a9cd2f5]
- Updated dependencies [41fb2de]
- Updated dependencies [f3460b3]
  - @cotal-ai/core@0.113.0
  - @cotal-ai/workspace@0.113.0
  - @cotal-ai/lang@0.113.0

## 0.112.0

### Patch Changes

- Updated dependencies [1924ecd]
  - @cotal-ai/workspace@0.112.0
  - @cotal-ai/core@0.112.0
  - @cotal-ai/lang@0.112.0

## 0.111.1

### Patch Changes

- @cotal-ai/core@0.111.1
  - @cotal-ai/lang@0.111.1
  - @cotal-ai/workspace@0.111.1

## 0.111.0

### Patch Changes

- Updated dependencies [d367269]
- Updated dependencies [b5b0960]
  - @cotal-ai/core@0.111.0
  - @cotal-ai/workspace@0.111.0
  - @cotal-ai/lang@0.111.0

## 0.110.0

### Patch Changes

- Updated dependencies [927e512]
  - @cotal-ai/workspace@0.110.0
  - @cotal-ai/core@0.110.0
  - @cotal-ai/lang@0.110.0

## 0.109.25

### Patch Changes

- dbfc90b: Every command's help now shows its most common uses. `cotal <command> --help` puts an Examples section right after Usage and Shorthands, before Commands and Options, and each example is a command that works as written with a short note on what it does, such as `cotal spawn -d` to launch an agent through a manager and return. Every command and subcommand `cotal help` lists has one to three. An example's command is never wrapped; its note sits beside it, or under it on a narrow terminal. A command's `examples` entry is now `{ command, note }`; a bare string is still accepted and shows with no note. `cotal manager <verb> --help` shows the manager's own examples.
- Updated dependencies [dbfc90b]
  - @cotal-ai/core@0.109.25
  - @cotal-ai/workspace@0.109.25
  - @cotal-ai/lang@0.109.25

## 0.109.24

### Patch Changes

- Updated dependencies [0bffcb0]
  - @cotal-ai/workspace@0.109.24
  - @cotal-ai/core@0.109.24
  - @cotal-ai/lang@0.109.24

## 0.109.23

### Patch Changes

- @cotal-ai/core@0.109.23
  - @cotal-ai/lang@0.109.23
  - @cotal-ai/workspace@0.109.23

## 0.109.22

### Patch Changes

- @cotal-ai/core@0.109.22
  - @cotal-ai/lang@0.109.22
  - @cotal-ai/workspace@0.109.22

## 0.109.21

### Patch Changes

- @cotal-ai/core@0.109.21
  - @cotal-ai/lang@0.109.21
  - @cotal-ai/workspace@0.109.21

## 0.109.20

### Patch Changes

- Updated dependencies [ffeaa32]
  - @cotal-ai/workspace@0.109.20
  - @cotal-ai/core@0.109.20
  - @cotal-ai/lang@0.109.20

## 0.109.19

### Patch Changes

- @cotal-ai/core@0.109.19
  - @cotal-ai/lang@0.109.19
  - @cotal-ai/workspace@0.109.19

## 0.109.18

### Patch Changes

- @cotal-ai/core@0.109.18
  - @cotal-ai/lang@0.109.18
  - @cotal-ai/workspace@0.109.18

## 0.109.17

### Patch Changes

- Updated dependencies [dc382c0]
  - @cotal-ai/core@0.109.17
  - @cotal-ai/workspace@0.109.17
  - @cotal-ai/lang@0.109.17

## 0.109.16

### Patch Changes

- @cotal-ai/core@0.109.16
  - @cotal-ai/lang@0.109.16
  - @cotal-ai/workspace@0.109.16

## 0.109.15

### Patch Changes

- @cotal-ai/core@0.109.15
  - @cotal-ai/lang@0.109.15
  - @cotal-ai/workspace@0.109.15

## 0.109.14

### Patch Changes

- Updated dependencies [60e6671]
  - @cotal-ai/core@0.109.14
  - @cotal-ai/workspace@0.109.14
  - @cotal-ai/lang@0.109.14

## 0.109.13

### Patch Changes

- @cotal-ai/core@0.109.13
  - @cotal-ai/lang@0.109.13
  - @cotal-ai/workspace@0.109.13

## 0.109.12

### Patch Changes

- @cotal-ai/core@0.109.12
  - @cotal-ai/lang@0.109.12
  - @cotal-ai/workspace@0.109.12

## 0.109.11

### Patch Changes

- Updated dependencies [e85774c]
  - @cotal-ai/workspace@0.109.11
  - @cotal-ai/core@0.109.11
  - @cotal-ai/lang@0.109.11

## 0.109.10

### Patch Changes

- Updated dependencies [e9f4793]
  - @cotal-ai/workspace@0.109.10
  - @cotal-ai/core@0.109.10
  - @cotal-ai/lang@0.109.10

## 0.109.9

### Patch Changes

- Updated dependencies [841d980]
  - @cotal-ai/workspace@0.109.9
  - @cotal-ai/core@0.109.9
  - @cotal-ai/lang@0.109.9

## 0.109.8

### Patch Changes

- Updated dependencies [36b0c06]
- Updated dependencies [c592eb8]
  - @cotal-ai/workspace@0.109.8
  - @cotal-ai/core@0.109.8
  - @cotal-ai/lang@0.109.8

## 0.109.7

### Patch Changes

- @cotal-ai/core@0.109.7
  - @cotal-ai/lang@0.109.7
  - @cotal-ai/workspace@0.109.7

## 0.109.6

### Patch Changes

- @cotal-ai/core@0.109.6
  - @cotal-ai/lang@0.109.6
  - @cotal-ai/workspace@0.109.6

## 0.109.5

### Patch Changes

- Updated dependencies [a32425e]
  - @cotal-ai/workspace@0.109.5
  - @cotal-ai/core@0.109.5
  - @cotal-ai/lang@0.109.5

## 0.109.4

### Patch Changes

- @cotal-ai/core@0.109.4
  - @cotal-ai/lang@0.109.4
  - @cotal-ai/workspace@0.109.4

## 0.109.3

### Patch Changes

- @cotal-ai/core@0.109.3
  - @cotal-ai/lang@0.109.3
  - @cotal-ai/workspace@0.109.3

## 0.109.2

### Patch Changes

- Updated dependencies [4f6f406]
  - @cotal-ai/workspace@0.109.2
  - @cotal-ai/core@0.109.2
  - @cotal-ai/lang@0.109.2

## 0.109.1

### Patch Changes

- @cotal-ai/core@0.109.1
  - @cotal-ai/lang@0.109.1
  - @cotal-ai/workspace@0.109.1

## 0.109.0

### Patch Changes

- Updated dependencies [82cb60d]
  - @cotal-ai/core@0.109.0
  - @cotal-ai/workspace@0.109.0
  - @cotal-ai/lang@0.109.0

## 0.108.1

### Patch Changes

- Updated dependencies [25e980f]
  - @cotal-ai/workspace@0.108.1
  - @cotal-ai/core@0.108.1
  - @cotal-ai/lang@0.108.1

## 0.108.0

### Patch Changes

- Updated dependencies [7657395]
  - @cotal-ai/workspace@0.108.0
  - @cotal-ai/core@0.108.0
  - @cotal-ai/lang@0.108.0

## 0.107.0

### Minor Changes

- 0ae11a6: One manager can host seats on different terminal runtimes at the same time.
  
  `cotal spawn --runtime <name>` with `-d` or `--on`, `cotal_spawn` with `runtime`, and a workflow `spawn(persona, { runtime })`, choose the runtime of that one seat. A seat that names none keeps the runtime the manager was started with. An unknown or unreachable runtime, and `auto`, refuses the launch and starts nothing. Stopping, attaching, and recovery follow the runtime recorded for that seat, so a later seat does not move one that is already running.

### Patch Changes

- Updated dependencies [0ae11a6]
  - @cotal-ai/lang@0.107.0
  - @cotal-ai/core@0.107.0
  - @cotal-ai/workspace@0.107.0

## 0.106.1

### Patch Changes

- @cotal-ai/core@0.106.1
  - @cotal-ai/lang@0.106.1
  - @cotal-ai/workspace@0.106.1

## 0.106.0

### Patch Changes

- Updated dependencies [dd1f8d6]
- Updated dependencies [ba25fb6]
- Updated dependencies [54a2996]
  - @cotal-ai/workspace@0.106.0
  - @cotal-ai/core@0.106.0
  - @cotal-ai/lang@0.106.0

## 0.105.1

### Patch Changes

- @cotal-ai/core@0.105.1
  - @cotal-ai/lang@0.105.1
  - @cotal-ai/workspace@0.105.1

## 0.105.0

### Patch Changes

- Updated dependencies [c49bced]
- Updated dependencies [6e16f06]
  - @cotal-ai/workspace@0.105.0
  - @cotal-ai/core@0.105.0
  - @cotal-ai/lang@0.105.0

## 0.104.2

### Patch Changes

- @cotal-ai/core@0.104.2
  - @cotal-ai/lang@0.104.2
  - @cotal-ai/workspace@0.104.2

## 0.104.1

### Patch Changes

- Updated dependencies [c6021e5]
  - @cotal-ai/lang@0.104.1
  - @cotal-ai/core@0.104.1
  - @cotal-ai/workspace@0.104.1

## 0.104.0

### Patch Changes

- e0c4e6e: Correct the documentation page by page against the implementation, including CLI commands, connector delivery and activity sharing, authentication, observer surfaces, hosted composition, telemetry and historical design status. Refresh package guides and generated tool and HTTP references while preserving existing links and normative contracts.
- Updated dependencies [e0c4e6e]
- Updated dependencies [b7d4f22]
  - @cotal-ai/core@0.104.0
  - @cotal-ai/lang@0.104.0
  - @cotal-ai/workspace@0.104.0

## 0.103.4

### Patch Changes

- Updated dependencies [e6af269]
  - @cotal-ai/workspace@0.103.4
  - @cotal-ai/core@0.103.4
  - @cotal-ai/lang@0.103.4

## 0.103.3

### Patch Changes

- 2b59b43: `run-status` and `cotal run show --json` now carry the run's `programHash`, the same value its
  `run-ps` row carries, read from that run's own program record. Checking one run's program identity
  no longer needs a full `run-ps` scan of every run. The hash is absent when the run has no recorded
  program. A program record that cannot be read or parsed gives `programUnreadable` with its reason
  and no hash, and the rest of the status view is unchanged. The manager contract moves to revision 39.
- Updated dependencies [2b59b43]
  - @cotal-ai/core@0.103.3
  - @cotal-ai/workspace@0.103.3
  - @cotal-ai/lang@0.103.3

## 0.103.2

### Patch Changes

- Updated dependencies [2f74981]
  - @cotal-ai/workspace@0.103.2
  - @cotal-ai/core@0.103.2
  - @cotal-ai/lang@0.103.2

## 0.103.1

### Patch Changes

- Updated dependencies [68377b0]
- Updated dependencies [1608ae7]
  - @cotal-ai/core@0.103.1
  - @cotal-ai/workspace@0.103.1
  - @cotal-ai/lang@0.103.1

## 0.103.0

### Patch Changes

- @cotal-ai/core@0.103.0
  - @cotal-ai/lang@0.103.0
  - @cotal-ai/workspace@0.103.0

## 0.102.0

### Patch Changes

- Updated dependencies [9a75f1b]
- Updated dependencies [bf8978b]
- Updated dependencies [10ad6d3]
- Updated dependencies [d0d9e66]
  - @cotal-ai/core@0.102.0
  - @cotal-ai/workspace@0.102.0
  - @cotal-ai/lang@0.102.0

## 0.101.7

### Patch Changes

- Updated dependencies [668ef6a]
- Updated dependencies [ae43b58]
  - @cotal-ai/core@0.101.7
  - @cotal-ai/workspace@0.101.7
  - @cotal-ai/lang@0.101.7

## 0.101.6

### Patch Changes

- Updated dependencies [52832dc]
- Updated dependencies [49cf781]
  - @cotal-ai/workspace@0.101.6
  - @cotal-ai/core@0.101.6
  - @cotal-ai/lang@0.101.6

## 0.101.5

### Patch Changes

- Updated dependencies [e6f1f4d]
  - @cotal-ai/core@0.101.5
  - @cotal-ai/workspace@0.101.5
  - @cotal-ai/lang@0.101.5

## 0.101.4

### Patch Changes

- Updated dependencies [0642c8f]
  - @cotal-ai/core@0.101.4
  - @cotal-ai/workspace@0.101.4
  - @cotal-ai/lang@0.101.4

## 0.101.3

### Patch Changes

- Updated dependencies [c54a604]
- Updated dependencies [a677726]
- Updated dependencies [330127a]
  - @cotal-ai/workspace@0.101.3
  - @cotal-ai/core@0.101.3
  - @cotal-ai/lang@0.101.3

## 0.101.2

### Patch Changes

- Updated dependencies [9acfc57]
- Updated dependencies [d57e596]
- Updated dependencies [427f28b]
  - @cotal-ai/core@0.101.2
  - @cotal-ai/workspace@0.101.2
  - @cotal-ai/lang@0.101.2

## 0.101.1

### Patch Changes

- Updated dependencies [091498f]
- Updated dependencies [446fd91]
- Updated dependencies [bdafbf9]
- Updated dependencies [0379e03]
  - @cotal-ai/workspace@0.101.1
  - @cotal-ai/core@0.101.1
  - @cotal-ai/lang@0.101.1

## 0.101.0

### Patch Changes

- 71e8b88: `cotal run amend` for a run ID that no run is recorded under now says no run is recorded under that
  ID. With `--local`, an amend that finds no answer to amend is refused `TARGET_NOT_FOUND`, exit 2, as
  the hosted amend is, where it reported an unknown outcome although nothing was written.
- b3738e8: `cotal run amend` sent right after an accepted answer, before the run has recorded it, now says the answer was accepted and is not recorded yet, and to amend once the step lists it. Before, it said the step was "still open, so answer it instead", which sent the caller to a pause that had already taken their answer.
- c22bcff: `cotal run answer` for a run ID that no run is recorded under now says no run is recorded under
  that ID, where it said no step is recorded under that key. With `--local` it is refused
  `TARGET_NOT_FOUND`, exit 2, as the hosted answer is, where it reported an unknown outcome although
  nothing was written.
- 9d6d515: The plain receipt of `cotal run answer` and `cotal run amend` printed the whole `--value` on one line, so a 100 KB value made a 100,015-character line. It now cuts a value longer than 120 characters, as `run show` does, with a line that says so. `--json` and the stored answer still carry the value whole.
- 6d8d964: `cotal run answer` and `cotal run amend` now refuse a `--value` whose record would differ from what was typed, with `SCHEMA_INVALID` and nothing sent. That covers an object that names a key twice (JSON kept only the last), a number outside the range JSON carries such as `1e999` (recorded as null before), and a value nested more than 1000 levels deep. A value nested a few thousand levels deep failed before with a raw "Maximum call stack size exceeded", exit 1, and no `--json` envelope.
- 0c9e498: A refusal that repeats an over-long argument, such as an unknown command or subcommand, a space name given to `use` or `--space`, or a run id, now shows its first 128 characters and its length. A 100000-character value used to print a line as long as itself. The command still checks and uses the whole value.
- c86562e: `cotal run check` of a run ID with no record on the endpoint is now refused `TARGET_NOT_FOUND`, exit
  2, with `cotal run` as its Next, as `run show` refuses it. It used to print a bare line and exit 1.
- 0282994: `run start --file`, `run simulate --handler`, `auth mint --out` and `--identity`, and `--creds` on a
  command with no completer of its own complete from the shell's file names. A flag declares that with
  the new optional `FlagSpec.completion: "files"`. `spawn` completes the personas of a prepared space
  that is not started, as `persona show` does.
- 9e0b1c5: `run validate` and `run start` now refuse a literal that is not a duration where a program reads
  one, such as `sleep("5")`, `sleep(5000)` or a checkpoint `timeout` of `"PT5M"`, with L2034 and the
  same text the call gives. Such a program used to validate and start, then fail its run at the call.
  `run start` and `run resume` refuse a `--timeout` that is not a duration longer than zero with
  `USAGE_INVALID`, where it used to start a run whose checkpoints then failed.
- 50e13e5: `ps` and the hosted `run` verbs now say what to do when the space's manager runs but does not
  answer. `ps` waited out its deadline and refused "no manager reachable" with no Next, although this
  root's stack manager was running. It now names that manager's pid and gives as Next ending that
  process, so bare `cotal up` starts the manager again. `run start`, `run ps` and the other hosted
  verbs exited 1, the usage code, with only the rail paragraph. They now refuse `TARGET_UNAVAILABLE`
  (exit 2) with the same sentence, and their Next is `cotal status`, which names a stack manager that
  runs but does not answer, with its pid.
- 216829d: Local workflow answers and amendments missing `--by <who>` now refuse `USAGE_INVALID` before
  contacting the broker, with a JSON envelope under `--json` and a direct step naming the required
  flag. Previously they reached the local handler and printed raw usage with empty JSON output.
  The explicit local answerer requirement and hosted authenticated-caller attribution are unchanged.
- 44193ff: `--json` or `--plain` on `cotal run revoke`, `run check`, `run start --local` and
  `run resume --local` now names a form that takes the flag, or the same command without it where
  there is none, and prints no help. It used to say to use the hosted form, which revoke and check do
  not have.
- e4516c7: `cotal run start --local` and `cotal run resume --local` of a program that fails now report the
  failure the run's status records: `OPERATION_FAILED`, exit 5, naming the run and its language code
  with that code's title, or the first line of the recorded message when the code has none, with
  `cotal run show <runId> --local` as the next step. Before, they
  reported an unknown outcome, exit 3, with the whole multi-line message flattened onto one line as
  literal `\u000a` escapes and no next step. Any other error the drive ends on is still unknown.
- 0c7e317: On a terminal, more Next lines now keep each command whole when they wrap. Four of them name their
  commands in backticks now: `space delete` of a running space, `run answer` with a step name that
  matches an open request, `down` and `down --dry-run` beside a running service, and `up` in a moved
  folder that `space create --adopt` takes over. Before, at 80 columns, the `space delete --dry-run`
  Verdict of a space with a long name printed `cotal reset store` at the end of one line and the
  name on the next.
- b432707: A step that a race cancelled in a losing branch now says so. `run show` labels its row
  `cancelled, <branch> won <race>`, and `run answer` at that step is refused with `that step was
  cancelled because branch <branch> won the race <race>` instead of `that step has already settled`.
- 66af07b: `run show` names the branch a settled `race` took, and marks `not acted on` an answer whose step was in a losing branch, or whose pause was cancelled after accepting it. Such an answer used to be listed as acted on, or not at all. The journal rows carry the race's `winner` and each losing step's `lostRace` in `--json`.
- 985f634: Refusals that named no next step now carry a remedy, in the JSON envelope's `error.remedy` and under Next in the text report: an unknown or missing `config` key, a `config` value, space name or `--space` it refuses, `persona show` and `persona remove` for a persona that does not exist, `persona create` for one that does, `run validate` of a file that cannot be read, and `service show` or `service remove` of a definition that is not saved. The envelope reference now says that `remedy` is present when a refusal names a step.
- d92c955: `cotal run show` now explains that a released status records no reason and points to the executing
  manager's log for hosted runs or the driving process's output for local runs. It does not infer an
  execution host or log location from a journal read. Status, JSON, journal limits and resume behavior
  are unchanged; this is evidence guidance, not a recorded cause or a prevention of repeated release.
- c3f6d9b: `cotal run revoke`, its help and the workflow docs now say that a revoke does not cancel the run:
  work that touches no channel, such as a `sleep` and `log` loop, keeps running until the host driving
  it stops. The docs name each way to stop that host and what else it stops.
- 64e45c8: `cotal run revoke --local` with an empty or blank `--by` or `--reason` now names that flag, says
  nothing was written and gives the command to run, without printing the whole `run` help.
- 5961162: `cotal run revoke --local` of a run ID with no admission on the endpoint is now refused
  `TARGET_NOT_FOUND`, exit 2, before anything is written, with `cotal run` as the next step. It used
  to write a revocation marker for that ID and then exit 1 with a refusal citing a spec section.
- e5ddaed: A revoked workflow run no longer takes an answer. `cotal run answer`, hosted or `--local`, refuses an open checkpoint or `ask` of a revoked run with `LIFECYCLE_BLOCKED`, naming who revoked it and why, and files nothing, so the run stays parked instead of completing. A revocation marker that cannot be read refuses the answer the same way. `cotal run show` still lists the open request, says that it takes no answer, and no longer offers the answer command. SPEC §14.8 states the rule.
- 1d2da78: The refusals a revoked run gets, on `cotal run resume` and on `cotal run answer`, no longer end in
  a spec section reference.
- 5a4267c: `run start --local` refuses an `--admit-read` or `--admit-publish` entry that is not a channel or a
  pattern, such as `a b`, with `USAGE_INVALID` naming it. It used to be admitted as the channel the
  wire layer rewrote it to, `a_b`.
- 8722113: `run answer` and `run amend` refuse an empty or blank `--artifact` with `USAGE_INVALID` naming the
  flag. An empty one used to print the manager's raw schema error, and a blank one was recorded.
- cc3ec77: `cotal run answer --local` and `cotal run amend --local` now print the same receipt as the hosted path: the step, the value filed or that none was given, any artifact and the answer id, with `result.answer` under `--json`, and a Next of `cotal r show <run> --local`. Before, they printed the raw answer record as unlabelled JSON.
- 2538025: When `run answer` is given a checkpoint's name instead of its step key, the refusal now names the
  open step key that matches.
- 1533e53: The receipt of a hosted `cotal run answer` and `cotal run amend` now names the step, the value it filed and the answer id, and says "no value; --value was not given" when no `--value` was passed. With `--json` the same is in `result.answer`, with `valueGiven`. Before, the receipt said only "Answer accepted", so an answer sent without `--value` settled the step with no value and nothing said so. The CLI reference now says what an answer without a value records.
- 8554325: Repeating `cotal run answer` right after it was accepted now gets the same `TARGET_NOT_FOUND` refusal as a later repeat, with a next step. Before, until the run recorded the first answer, a few seconds later, it got the checkpoint plane's raw conflict, with an opaque token, an epoch time and a spec section.
- 720c959: The `run` command's usage line, receipts and next steps, and the run docs, now name the canonical
  forms: bare `cotal run` to list runs, `run show` and `run check`. `ps` (or `list`), `journal` and
  `migrate` still work, and the CLI reference lists them as compatibility aliases.
- acac7de: `run check` and `run migrate` on an edited program that does not validate print each problem's
  code, position, cause and fix instead of only the problem count. `run show` on a run that failed
  outside any step says no journal row records why and names the stack manager's log.
- 5fc1af5: `run show` and the text journal now show beside an open checkpoint's question whom its `to` escalates
  it to, and once it has escalated, until when that attempt is open.
- b3426bb: A failed workflow run now records why it failed. The run driver writes the error's language code, when it has one, and its message (bounded to 4000 characters) on the failed run status as `failure`. `cotal run ps` and `cotal run show` print the state as `failed (<code>)`, the run view prints the message under `Failure`, and the JSON status and `ps` rows carry `failure`. Before, a thrown error, an L4010 null access, an L4013 step budget or an L4023 deadline showed only "failed", and the cause was only in the manager's log. SPEC §13.7 adds the optional field.
- c4fc7f7: `run show` on a run that failed outside any step no longer follows the cause its status recorded
  with a line saying no journal row records why. That line now shows only when the status recorded
  no cause either.
- 80e389f: A hosted `cotal run` verb (`answer`, `show`, `ps` and the others the manager serves) refuses a raw `--creds` file `UNSUPPORTED`, exit 2, with one refusal envelope under `--json`. Its next step is to run the verb again without `--creds`, where the CLI mints the one-shot caller from the project folder or the `--space` registration. Before, it printed an unformatted line and exited 1, and `--json` printed nothing.
- 0ba68ef: A malformed run ID is now one usage refusal on every `cotal run` verb that takes one. `show`, `journal`, `answer`, `amend`, `resume`, `revoke` and `check` refuse an ID that is not 1 to 64 letters, digits, `_` or `-` with `USAGE_INVALID`, exit 1, naming the format, before anything is contacted. Before, the same local check came back as exit 5 on `show` and `journal`, exit 3 "Outcome unconfirmed" on `answer`, `amend` and `resume`, and an unformatted error on `revoke` and `check`.
- e2f5e0d: `cotal run show` and `cotal run journal` take `--limit <n>`, from 1 to 1000, for how many of the
  last journal rows the text view prints. The view printed only the last 20, and the only way to read
  more was `--json`. `--limit` with `--json` is refused, since the JSON result holds the whole journal.
- cc023f7: `cotal run show` and `cotal run journal` read a run whose journal is larger than the broker's
  payload limit. They read the journal from the manager in pages, each one reply, through a new
  `journal: { offset }` input on `run-status` that answers the rows from that offset that fit, with
  `journalTotal`. A record or a single row too large for one reply now refuses `UNSUPPORTED` and
  names `cotal run journal <run-id> --local`, instead of failing with the broker's payload error.
- fc38933: A `cotal run start` or `resume` past the manager's limit of 8 runs activating at once is now a clean refusal. The manager refuses before it writes the run's admission, marks the refusal `not-executed`, and names the runs still activating, and the CLI reports it as `LIFECYCLE_BLOCKED`, exit 2, with the next step to wait until one has activated and run it again. Before, the manager wrote the admission first, and the CLI reported the refusal as exit 3 "Outcome unconfirmed" with a "retry" hint it then told the caller not to follow. The limit is now in the run docs.
- 598e00f: A hosted `cotal run` command whose `--on` names none of the space's running managers is now refused
  `TARGET_NOT_FOUND` at once, naming the pin and the managers that run, with nothing sent. It used to
  wait out the ten-second describe deadline and then refuse `TARGET_UNAVAILABLE`, saying the registered
  manager did not answer on the versioned rail.
- 45e73eb: `cotal run ps` now prints who revoked each revoked run and why under the table, as the workflow
  docs say it does. The table itself still shows the run as `admission revoked`.
- cebc2c9: `run ps --endpoint <endpoint>` that matches no run now says that no run record lives under that
  endpoint and names the endpoints runs are recorded under, with an `ENDPOINT_HAS_NO_RUNS` warning.
  It used to print an empty list with no hint.
- d69fea2: A `run resume` refused because the run is already completed or failed now names
  `cotal run show <runId>` as the next step.
- 01defbe: A hosted `cotal run revoke` now gets one refusal whether or not it passes `--by`: it names `--local --by <actor> --reason <text>`, which revoke requires. Before, `run revoke <id> --by <who>` was told that `--by` is only for the local path, while `run revoke <id>` was told it requires `--by`.
- ec3da5d: `cotal run show` no longer prints a long answer value whole in its Answers table. A value longer than 120 characters is cut, and a line says so and points to `--json`, which carries it whole. Before, one 100 KB answer padded every row of the table to its width, and the view printed about 300 KB for three rows.
- 8d8c6e7: A `run` verb given a workflow source it cannot read now names the path and the cause: it does not
  exist, it is a link whose target does not exist (`TARGET_NOT_FOUND`), it is a directory
  (`USAGE_INVALID`), or it is not readable (`PERMISSION_DENIED`). `-` is read as a path, and its
  refusal says that it does not mean standard input.
- ba9b70e: `cotal run validate` and a hosted `cotal run start` now refuse an empty program file the same way, `SCHEMA_INVALID` with a next step, and `--json` gets its envelope. Before, validate passed the file, and start printed a raw input-schema line on stderr and exited 1 with no JSON.
- 571fe68: The `cotal run` verbs that read a program file now refuse one that is not valid UTF-8 with `SCHEMA_INVALID`. Before, its bytes were replaced with U+FFFD, so a Latin-1 checkpoint question was stored and shown corrupted, with no warning.
- e382f0c: A hosted `cotal run start` interrupted with Ctrl-C or `SIGTERM` after its request went out now says the manager may already have recorded the run, with outcome `unknown` and a pointer to `cotal run ps`, and still exits 130 or 143. Before, it exited silently while the manager went on to record the run, so a retry started a second one.
- 90ed4a4: A hosted `cotal run start` of a program larger than the broker's message limit is now refused `UNSUPPORTED`, naming the program's size and the limit, with a next step. Before, it was reported as an unconfirmed outcome with exit 3, although nothing was sent and no run was created.
- efe931a: A hosted `run start` refused for a program that does not validate now prints each problem with its
  control characters escaped, as `run validate` does, so a step name cannot write terminal escapes.
- 86bfcdb: `cotal run` refuses a mesh it cannot resolve or connect to under the refusal's own code, before any request, hosted or `--local`. With no mesh running, `cotal run ps` is refused `TARGET_NOT_FOUND`, exit 2, with one refusal envelope under `--json`, as `cotal ps` is. Before, it printed a plain line and exited 1 with no envelope.
- 9f009b4: Correct the turn API comment: the manager marks a reaped seat's pending turns and carries `agentDownAt` on the deadline terminal. The client's presence watch supplies the early L4002 failure, including while the manager is running.
- 81f9522: A workflow deadline short enough to pass while its pause was being armed failed the step L4000, "pause … was due … and nothing was minted for it", instead of ending it as that deadline's expiry does. A `wait` with a `1ms` timeout now resolves `null`, an `idle` window of `1ms` returns its event, a `waitUntil` with a `1ms` cadence observes again until its deadline fails it with L4023, and a `1ms` or `2ms` checkpoint expires for its `onExpiry` to act on. A `wait` still opens its channel under the run's read admission first, so a channel the run may not read is refused as before. `sleep` and `ask` already ended this way.
- 02c327b: A `run simulate` that stops names why: an unscripted effect names its table, step name and step
  key with the entry to add, and a program fault names its code and cause. The `--handler` file
  format is documented.
- 761c861: `cotal run simulate` now tells a program that fails under its script apart from a script that does not cover the program. A program failure, such as a checkpoint scripted `expired` under the default `onExpiry: "fail"` (L4007), is a completed simulation, exit 0, whose program outcome is failed: it shows the step and that step's outcome with the language's error, and the JSON result carries `outcome` and `failure` beside the effects that ran. A script with no result for an effect (L6001) still does not complete, exit 5, and now names the step and the entry to add. Before, both printed "the offline simulation did not complete; unscripted effects are not invented" with a null result. `dryRunOutcome` returns a failed program's report with its fault, and `dryRun` takes an optional `journal`, so a caller can read the step a dry run that did not complete stopped at.
- 4041d91: `cotal run simulate --handler` now refuses a scripted turn result whose `status` is not `done`,
  `blocked` or `handoff`, or that scripts `at`, an unknown field or a `note` that is not a string, with
  `SCHEMA_INVALID`, as it refuses a malformed checkpoint result. It used to hand that result to the
  program, which then ran on a status no live turn returns.
- 531b374: When a space's streams are gone from a broker that still runs, `cotal status` says so and names the
  way back, and `send`, `history` and `run ps` refuse with that cause. On an open space that another
  machine deleted under a running stack, status showed the space as reachable, `send` exited 3 with
  "may have been stored", `history` reported an empty conversation and `run ps` printed a raw
  contract-store error. Status now shows `Space streams: not on the broker` and leads its Next with
  `cotal down --yes`, then `cotal up`, or with `cotal up` when the stack's other members are stopped.
  The three commands refuse `TARGET_UNAVAILABLE` with the same remedy.
- 58b025c: Every subcommand's help now gives its whole usage, from `cotal` through its arguments, such as
  `cotal channel set <name>` and `cotal persona create <name>`, and lists only the options that
  subcommand takes. `help history clear` no longer prints a usage without `cotal history`, and the
  usages of `meshes`, `personas`, `spawn`, `backup`, `describe`, `invoke`, `actor`, `agent-bearer`
  and `service-endpoint` now start with `cotal`.
- b12b86b: When a registered manager does not answer, as after a crash, `input` and `stop` refuse
  `TARGET_UNAVAILABLE` because nothing was sent, instead of reporting an unconfirmed outcome. That
  refusal, and the one `cotal run`'s hosted verbs give, now leads with "the manager registered for this
  space did not answer".
- 8294fdb: `cotal run validate` now names the broker's message limit among what it did not check, and the CLI
  docs say a valid program over that limit is still refused by a hosted `start`.
- 22e7127: A refusal of a value that names its own fix no longer prints the command's whole help after it. An
  `--on` that is empty, a principal id or not an instance id, a `spawn --on` that needs a terminal or
  `-d`, `attach` with no name and no terminal, and a `run` command given no run id now print the
  refusal and its next step only. The `run` refusal names `cotal run ps`, or `cotal run turns` for
  `yield`.
- 78a2035: A workflow's `log(...)` lines are no longer discarded. A run the manager hosts writes each line to
  the manager's log as `run <run-id>: log <text>`, a `--local` drive prints them, and `run simulate`
  lists them under `Log`, with `result.log` in `--json`. The lines stay out of the journal, as the
  language defines.
- Updated dependencies [ff99364]
- Updated dependencies [71e8b88]
- Updated dependencies [b3738e8]
- Updated dependencies [c22bcff]
- Updated dependencies [39e0c7a]
- Updated dependencies [fc17f8f]
- Updated dependencies [e7cb03f]
- Updated dependencies [0d1dfc3]
- Updated dependencies [d0c3cd7]
- Updated dependencies [c74a853]
- Updated dependencies [fff2909]
- Updated dependencies [b0257f2]
- Updated dependencies [0c9e498]
- Updated dependencies [1e75421]
- Updated dependencies [b58bf37]
- Updated dependencies [0af0377]
- Updated dependencies [b926504]
- Updated dependencies [dedb739]
- Updated dependencies [ea76a77]
- Updated dependencies [9736397]
- Updated dependencies [0282994]
- Updated dependencies [dbbd7f5]
- Updated dependencies [7d489d2]
- Updated dependencies [cfeaddd]
- Updated dependencies [afec9b6]
- Updated dependencies [7c8564e]
- Updated dependencies [66d2f93]
- Updated dependencies [5cc55a7]
- Updated dependencies [3a12438]
- Updated dependencies [c2503db]
- Updated dependencies [60cb005]
- Updated dependencies [54f044f]
- Updated dependencies [f0d97cd]
- Updated dependencies [b8fa243]
- Updated dependencies [09d905f]
- Updated dependencies [286bccd]
- Updated dependencies [4b2eb30]
- Updated dependencies [855e595]
- Updated dependencies [1c978f9]
- Updated dependencies [f0d3143]
- Updated dependencies [5703dfb]
- Updated dependencies [a62d32d]
- Updated dependencies [5f312f7]
- Updated dependencies [057e96d]
- Updated dependencies [41db374]
- Updated dependencies [700695c]
- Updated dependencies [30f0900]
- Updated dependencies [2ed3641]
- Updated dependencies [89d5637]
- Updated dependencies [9aa4be8]
- Updated dependencies [35ec68e]
- Updated dependencies [9e0b1c5]
- Updated dependencies [e5ea994]
- Updated dependencies [e53c3a3]
- Updated dependencies [0b638b8]
- Updated dependencies [817f353]
- Updated dependencies [b7d985d]
- Updated dependencies [e124c5a]
- Updated dependencies [957b8d8]
- Updated dependencies [77c915a]
- Updated dependencies [2dcc119]
- Updated dependencies [75476c5]
- Updated dependencies [71e91d8]
- Updated dependencies [5521d3f]
- Updated dependencies [d4afe89]
- Updated dependencies [b6cfff1]
- Updated dependencies [332d20e]
- Updated dependencies [9901303]
- Updated dependencies [2895911]
- Updated dependencies [b8304ce]
- Updated dependencies [e264d3c]
- Updated dependencies [af0a0bc]
- Updated dependencies [71eeb1c]
- Updated dependencies [608f2d0]
- Updated dependencies [00db0a6]
- Updated dependencies [0decd7a]
- Updated dependencies [240dbf4]
- Updated dependencies [1de8abb]
- Updated dependencies [2343ae8]
- Updated dependencies [0c7e317]
- Updated dependencies [62c4874]
- Updated dependencies [b3f0edd]
- Updated dependencies [b8ef19b]
- Updated dependencies [94207f0]
- Updated dependencies [788bf15]
- Updated dependencies [2093a48]
- Updated dependencies [7b97877]
- Updated dependencies [b2fcd9c]
- Updated dependencies [2f7657c]
- Updated dependencies [9323110]
- Updated dependencies [101e4f1]
- Updated dependencies [70e9a65]
- Updated dependencies [ea1b582]
- Updated dependencies [998477a]
- Updated dependencies [062cdfd]
- Updated dependencies [e3979fe]
- Updated dependencies [b5017a7]
- Updated dependencies [b1397f4]
- Updated dependencies [3a3d489]
- Updated dependencies [4f1ade7]
- Updated dependencies [d38a3e0]
- Updated dependencies [b432707]
- Updated dependencies [66af07b]
- Updated dependencies [b77865a]
- Updated dependencies [8c019ae]
- Updated dependencies [985f634]
- Updated dependencies [2f4f747]
- Updated dependencies [0abbc55]
- Updated dependencies [5e02acd]
- Updated dependencies [3fc0d8e]
- Updated dependencies [4725a7f]
- Updated dependencies [4dcdc62]
- Updated dependencies [d5e1e1f]
- Updated dependencies [e5ddaed]
- Updated dependencies [b3426bb]
- Updated dependencies [cc023f7]
- Updated dependencies [789de43]
- Updated dependencies [7e56bcd]
- Updated dependencies [d12f4bc]
- Updated dependencies [6a9b881]
- Updated dependencies [4d577e6]
- Updated dependencies [df1abff]
- Updated dependencies [eabc54d]
- Updated dependencies [d7bb55f]
- Updated dependencies [8704be1]
- Updated dependencies [440ce81]
- Updated dependencies [aa3ff60]
- Updated dependencies [9c86a40]
- Updated dependencies [761c861]
- Updated dependencies [ce05dbf]
- Updated dependencies [f2e0c06]
- Updated dependencies [73930b2]
- Updated dependencies [c63f6d8]
- Updated dependencies [6682bcb]
- Updated dependencies [d205ad2]
- Updated dependencies [7aa9d14]
- Updated dependencies [531b374]
- Updated dependencies [88c64a0]
- Updated dependencies [48431ca]
- Updated dependencies [83c2b1b]
- Updated dependencies [aef1cf1]
- Updated dependencies [26f407a]
- Updated dependencies [ff650ba]
- Updated dependencies [a8c3461]
- Updated dependencies [a923eaa]
- Updated dependencies [b505ad6]
- Updated dependencies [457d771]
- Updated dependencies [e16a6a5]
- Updated dependencies [d6f9f7a]
- Updated dependencies [03858ae]
- Updated dependencies [d0d885a]
- Updated dependencies [73d6301]
- Updated dependencies [447b7eb]
- Updated dependencies [bd52202]
- Updated dependencies [260ff6d]
- Updated dependencies [8e35b7c]
- Updated dependencies [5cb1819]
- Updated dependencies [595aa8e]
- Updated dependencies [72ed932]
- Updated dependencies [09dd488]
- Updated dependencies [d74686f]
- Updated dependencies [24769e9]
- Updated dependencies [d407e4b]
- Updated dependencies [89f14f2]
- Updated dependencies [914b1f1]
- Updated dependencies [b6681bc]
- Updated dependencies [78a2035]
  - @cotal-ai/workspace@0.101.0
  - @cotal-ai/lang@0.101.0
  - @cotal-ai/core@0.101.0

## 0.100.2

### Patch Changes

- Updated dependencies [8d81c12]
- Updated dependencies [bb4145f]
  - @cotal-ai/core@0.100.2
  - @cotal-ai/workspace@0.100.2
  - @cotal-ai/lang@0.100.2

## 0.100.1

### Patch Changes

- Updated dependencies [8bb8900]
- Updated dependencies [546b661]
- Updated dependencies [86b2cd5]
- Updated dependencies [b1d2cb5]
  - @cotal-ai/core@0.100.1
  - @cotal-ai/lang@0.100.1
  - @cotal-ai/workspace@0.100.1

## 0.100.0

### Patch Changes

- 8360fbf: With the space's manager stopped, `cotal run` and its hosted verbs and `cotal models` refuse at once, as `cotal ps` does: `TARGET_UNAVAILABLE` (exit 2) with the Mesh header, the registry's own answer as the native detail, and bare `cotal up` as the next step. They used to wait about 10 seconds for a manager answer that could not come and then print a refusal about the `ep.v1` rail with no code or next step. An unpinned operator call reads the service registry first and refuses only when it lists no live manager; an unreadable registry, a pinned call and a user's manager view go to the manager as before. Core marks the registry's empty answer with a new `ai.cotal.ep.no-live-instances` detail, so a caller can tell it from an unreadable registry.
- 72272d6: `cotal run check` no longer tells you to pass `--discard-approvals` when an edit drops an answered checkpoint, an override that `run check` refuses because it decides what a migration commit does. The L5004 reason now says to keep the checkpoint in the edited program, or to discard the decision in a migration commit under the `--discard-approvals` override.
- 4a8f6b6: A hosted `cotal run` verb the manager refuses now reports the outcome and code as other commands do, with `--json` as one refusal envelope. `run show` of a run the manager holds no record of is `TARGET_NOT_FOUND`, exit 2, and names `cotal run ps`. It used to print `run status: …` on stderr, write nothing on stdout and exit 1.
- 183fa2a: A workflow program file that cannot be read is now refused with `TARGET_NOT_FOUND`, exit 2, by `cotal run start`, `run start --local`, `run resume --local --file` and `run check`, as `run validate`, `plan` and `simulate` already refused it. `run start` and `resume` reported the raw `ENOENT` as an unknown outcome with exit 3, and `run check` printed it as a bare error with exit 1. The `--json` envelope now names the file as its target.
- 19f64b8: The `cotal run answer` and `cotal run amend` receipts now name the run in their Next line and their JSON target. They printed `cotal r show <run-id>` although the command had named the run.
- 2f8b98b: `cotal run show` and `run journal` list a pause under `Needs an answer` only while its last journal row is pending, and offer `answer` as a next step only when one is open. A checkpoint that was answered or expired kept its earlier pending rows in the journal, so completed and failed runs still listed it as needing an answer. A pause settled with an accepted answer now prints that answer's value, answerer, artifact when present, time and answer id, then one `amended` line per later amendment, as the docs describe; before, only `--json` carried them.
- 6471d27: `cotal run show` and `cotal run journal` now say why a step failed. A failed or refused step's journal row carries its recorded `errorMessage` beside `errorCode` in `--json`, and the text view lists each such step with its outcome and message under `Step errors`, escaping control characters. Before, both views printed only `failed (L4000)`, and the reason, such as a hosted run that is not admitted to read a channel, was only in the manager's log. The manager's `run-status` reply schema admits the new field.
- c807eeb: `cotal run simulate` refuses a results script whose scripted checkpoint result is not one `checkpoint()` can return, with `SCHEMA_INVALID` (exit 1) naming the checkpoint and the problem. A status other than `resolved` or `expired`, a missing status, a non-object entry, an unknown field or a scripted `at` used to simulate as a resolved answer and report `ok`, and a scripted `at` was dropped without a word.
- 41e50de: `cotal run validate`, `run plan` and `run simulate` list every problem in a program that does not validate: its code, title, position, cause and fix, as a hosted `run start` refusal lists them. They used to print only `the workflow is not valid cotal-lang` with no problem at all, and `--json` carried only each problem's code and span. The JSON envelope now carries the full problems under `result.problems`, beside the unchanged `SCHEMA_INVALID` refusal.
- a80904f: `cotal run validate`, `plan` and `simulate` now say what each validator warning is: its code, title, position, cause and fix, on stderr and in the `--json` envelope's `warnings`, and `validate --json` lists each one under `result.warnings` with the same fields. Before, a warning printed only "The language validator reported a warning at this source position.", so a `fanOut` over a literal list with no `key` validated with no visible reason and then failed its run with L3021.
- e091aa8: A workflow `wait` given a value that is not an event, such as `wait("never-sent")`, now fails its step with a message that names the four event constructors and the value it was given. Before, the hosted and local runtime failed it with the host's own `Cannot read properties of undefined (reading 'split')`.
- Updated dependencies [7e62dcf]
- Updated dependencies [0aa2ca7]
- Updated dependencies [a78af23]
- Updated dependencies [9eed6bc]
- Updated dependencies [f5424e1]
- Updated dependencies [3ec07a5]
- Updated dependencies [a4e37f4]
- Updated dependencies [72c4595]
- Updated dependencies [869d26f]
- Updated dependencies [2c21df1]
- Updated dependencies [ba5a685]
- Updated dependencies [c8550cc]
- Updated dependencies [ac5a105]
- Updated dependencies [d235fb0]
- Updated dependencies [0e729b5]
- Updated dependencies [28f3ca0]
- Updated dependencies [73cd25b]
- Updated dependencies [9f69a20]
- Updated dependencies [0934f70]
- Updated dependencies [cdceff6]
- Updated dependencies [773e6d3]
- Updated dependencies [42d9ea1]
- Updated dependencies [8360fbf]
- Updated dependencies [f0aebea]
- Updated dependencies [047b289]
- Updated dependencies [152e236]
- Updated dependencies [afb587c]
- Updated dependencies [ca4ce70]
- Updated dependencies [b9ddce8]
- Updated dependencies [b24190d]
- Updated dependencies [6471d27]
- Updated dependencies [af26abf]
- Updated dependencies [b079d7d]
- Updated dependencies [85213b4]
- Updated dependencies [4f58a3c]
- Updated dependencies [0caaa99]
- Updated dependencies [d29311b]
- Updated dependencies [28a9e11]
- Updated dependencies [9234229]
  - @cotal-ai/workspace@0.100.0
  - @cotal-ai/core@0.100.0
  - @cotal-ai/lang@0.100.0

## 0.99.3

### Patch Changes

- Updated dependencies [96325dc]
- Updated dependencies [15effd7]
  - @cotal-ai/core@0.99.3
  - @cotal-ai/workspace@0.99.3
  - @cotal-ai/lang@0.99.3

## 0.99.2

### Patch Changes

- Updated dependencies [74a688d]
  - @cotal-ai/core@0.99.2
  - @cotal-ai/workspace@0.99.2
  - @cotal-ai/lang@0.99.2

## 0.99.1

### Patch Changes

- Updated dependencies [1708ce5]
- Updated dependencies [50de78d]
  - @cotal-ai/core@0.99.1
  - @cotal-ai/workspace@0.99.1
  - @cotal-ai/lang@0.99.1

## 0.99.0

### Patch Changes

- Updated dependencies [8aac50d]
- Updated dependencies [6999190]
  - @cotal-ai/workspace@0.99.0
  - @cotal-ai/core@0.99.0
  - @cotal-ai/lang@0.99.0

## 0.98.0

### Patch Changes

- Updated dependencies [b6e3fba]
- Updated dependencies [c445511]
  - @cotal-ai/core@0.98.0
  - @cotal-ai/workspace@0.98.0
  - @cotal-ai/lang@0.98.0

## 0.97.1

### Patch Changes

- Updated dependencies [aa8d11e]
  - @cotal-ai/core@0.97.1
  - @cotal-ai/workspace@0.97.1
  - @cotal-ai/lang@0.97.1

## 0.97.0

### Patch Changes

- Updated dependencies [624e71f]
- Updated dependencies [ec7dbfc]
- Updated dependencies [352bbe7]
- Updated dependencies [030fba8]
- Updated dependencies [9c193e5]
- Updated dependencies [d03c223]
- Updated dependencies [a5b5731]
- Updated dependencies [1321eb8]
  - @cotal-ai/core@0.97.0
  - @cotal-ai/workspace@0.97.0
  - @cotal-ai/lang@0.97.0

## 0.96.1

### Patch Changes

- @cotal-ai/core@0.96.1
  - @cotal-ai/lang@0.96.1
  - @cotal-ai/workspace@0.96.1

## 0.96.0

### Patch Changes

- Updated dependencies [083205e]
  - @cotal-ai/core@0.96.0
  - @cotal-ai/workspace@0.96.0
  - @cotal-ai/lang@0.96.0

## 0.95.2

### Patch Changes

- @cotal-ai/core@0.95.2
  - @cotal-ai/lang@0.95.2
  - @cotal-ai/workspace@0.95.2

## 0.95.1

### Patch Changes

- @cotal-ai/core@0.95.1
  - @cotal-ai/lang@0.95.1
  - @cotal-ai/workspace@0.95.1

## 0.95.0

### Patch Changes

- Updated dependencies [b7acdcc]
  - @cotal-ai/workspace@0.95.0
  - @cotal-ai/core@0.95.0
  - @cotal-ai/lang@0.95.0

## 0.94.7

### Patch Changes

- @cotal-ai/core@0.94.7
  - @cotal-ai/lang@0.94.7
  - @cotal-ai/workspace@0.94.7

## 0.94.6

### Patch Changes

- Updated dependencies [ba9155a]
- Updated dependencies [520c66b]
  - @cotal-ai/workspace@0.94.6
  - @cotal-ai/core@0.94.6
  - @cotal-ai/lang@0.94.6

## 0.94.5

### Patch Changes

- Updated dependencies [4b64fe7]
  - @cotal-ai/workspace@0.94.5
  - @cotal-ai/core@0.94.5
  - @cotal-ai/lang@0.94.5

## 0.94.4

### Patch Changes

- Updated dependencies [464413c]
  - @cotal-ai/workspace@0.94.4
  - @cotal-ai/core@0.94.4
  - @cotal-ai/lang@0.94.4

## 0.94.3

### Patch Changes

- @cotal-ai/core@0.94.3
  - @cotal-ai/lang@0.94.3
  - @cotal-ai/workspace@0.94.3

## 0.94.2

### Patch Changes

- @cotal-ai/core@0.94.2
  - @cotal-ai/lang@0.94.2
  - @cotal-ai/workspace@0.94.2

## 0.94.1

### Patch Changes

- @cotal-ai/core@0.94.1
  - @cotal-ai/lang@0.94.1
  - @cotal-ai/workspace@0.94.1

## 0.94.0

### Patch Changes

- Updated dependencies [1caaf63]
  - @cotal-ai/core@0.94.0
  - @cotal-ai/workspace@0.94.0
  - @cotal-ai/lang@0.94.0

## 0.93.0

### Patch Changes

- Updated dependencies [e27c44c]
- Updated dependencies [69b0538]
- Updated dependencies [6703917]
  - @cotal-ai/core@0.93.0
  - @cotal-ai/workspace@0.93.0
  - @cotal-ai/lang@0.93.0

## 0.92.2

### Patch Changes

- Updated dependencies [43a5715]
- Updated dependencies [736207e]
  - @cotal-ai/core@0.92.2
  - @cotal-ai/workspace@0.92.2
  - @cotal-ai/lang@0.92.2

## 0.92.1

### Patch Changes

- Updated dependencies [5a0b741]
  - @cotal-ai/core@0.92.1
  - @cotal-ai/workspace@0.92.1
  - @cotal-ai/lang@0.92.1

## 0.92.0

### Minor Changes

- 1db940e: Add authenticated cooperative workflow cancellation through the manager endpoint. The original caller can cancel under a live issued generation; signerless hosts also verify interactive owner or admin authority through the issuing host. Replies distinguish the durable revocation marker from an observed local drive outcome, preserve unknown write outcomes and retain the first marker. Read-only status inspection remains available after revocation without permitting new drive or checkpoint-answer authority. The run show view displays revocation separately from recorded state and returns a partial result with exit 4 when the marker cannot be read, in human and JSON output.

  Breaking: embedded RunHostDrive implementations must supply cancel(reason) separately from release(reason). Both language engines and the worker bridge propagate cooperative root cancellation. This does not preempt external tools, stop agent processes or prove resource cleanup. No new CLI or MCP convenience command is added.

### Patch Changes

- edf54df: `cotal run start --local`, `run resume --local` and `run revoke` given a single `--creds` file are refused as a usage error again, exit 1, with the command to run instead. Since the command-line redesign the same refusal was reported as "Outcome unconfirmed" with `OPERATION_UNKNOWN` and exit 3, although no run had been admitted and no workflow record written.
- Updated dependencies [88cc5a1]
- Updated dependencies [88cc5a1]
- Updated dependencies [88cc5a1]
- Updated dependencies [88cc5a1]
- Updated dependencies [1db940e]
- Updated dependencies [239d1c7]
- Updated dependencies [f276a46]
- Updated dependencies [c935e28]
- Updated dependencies [588a5a7]
- Updated dependencies [b3441b1]
- Updated dependencies [03d9e7b]
  - @cotal-ai/core@0.92.0
  - @cotal-ai/workspace@0.92.0
  - @cotal-ai/lang@0.92.0

## 0.91.0

### Minor Changes

- 5c85ef3: Apply the new terminal screens to status, help, settings, setup receipts and inventories. Add compact action guidance, command shorthands, named agent details and the live observer. Group guarded manager maintenance and channel metadata operations under their new command names.

  Validate the public recipient and agent-target arguments before installation or catalog preparation.

  Support explicit message file/stdin input, channel mentions and direct replies with non-echoing structured storage receipts. Show broker-derived channel membership without treating it as access or task progress.

  Consolidate workflow reads, file-based launches, offline language tools and own-seat turn handling under run/r with explicit source and outcome labels.

  Add account-provider selection, private device-approval guidance, structured sign-out receipts and a non-installing update availability report.

  Expose native managed-launch readiness and original request/goal attribution, verified self stop,
  hard despawn and manager supervision flags. Add non-echoing native terminal-input receipts,
  authorized endpoint contract/invocation reports, the full read-only watch view family, partial
  recorded team reads and account/actor authority reports. Keep unestablished live state explicit.

  Share protected owner-private local record access between endpoint references and service
  definitions. Add case-safe per-space service definition inventory, guided/file import, policy
  reports and guarded local removal, keeping existing process observations distinct from owned
  instances and serving readiness.

  Resolve saved endpoint targets through the canonical describe/invoke namespace. Pin the local
  reference revision through native calls, disclose the resolved target and preserve exact instance
  selection without broader-caller or class-queue fallback.

  Read authorized native endpoint registrations with explicit bounded-lag enumeration, leader-read
  coordinates and partial results for unreadable or omitted keys. Keep registration, reported status,
  process ownership and current serving responses distinct.

  Add the guarded history-clear screen with default-cancel scope review, explicit scripted confirmation,
  offline dry-run and per-stream native purge receipts. Preserve acknowledged partial work and unknown
  submissions without retrying destructive requests.

  Expose digest-verified action metadata to clients and add native endpoint action following with
  --wait. Retain original requests and accepted goal identity, use accepting-instance reconciliation
  and emit explicit bounded goal stream records without resubmitting an unknown action.

  Apply the shared report treatment to classified failures and expose safe original-request, accepted-
  goal and responder attribution without copying raw argument or native-detail objects into reports.

  Make spawn --file select a persona on its execution host, with the native shared manifest schema
  providing the team-deploy refusal. Add non-launching offline preview reports and a protected explicit
  foreground enrollment-file input without changing native launch fields or adding wire authority.

  Add a Linux process-service driver with machine/boot and process-creation ownership, exact
  instance selection, explicit multi-instance launch, bounded readiness/log reads and guarded
  stop/restart/removal. Distinguish owned process presence and HTTP reachability from endpoint
  serving, retain uncertain launch receipts and never fall back to PID-only or remote controls.

  Add ownership-aware completion installation, refresh and removal with finite JSON/plain receipts.
  Keep custom and modified shell material, preserve the stable offline dispatcher and refresh only
  existing recorded stubs through the current-generation updater without adding startup wiring.

  Add offline endpoint contract scaffolding and checking through the installed native cluster/schema
  compilers. Create files exclusively, derive digests from schemas and keep handler execution,
  serving authority and opaque attribute/event semantics separate from local validation.

  Expose native ephemeral endpoint casts with pre-publication journal refusal and non-execution
  receipts. Keep original request/binding attribution, broker denial and unknown outcomes distinct.

  Expose target-bound account signer export under auth signer with required protected output,
  inspected same-account replacement, public-only receipts and no operator-root or caller issuance.
  Share protected workstation file access across the credential, endpoint and service frontends.

  Add protected, explicitly unverified handle metadata inspection without signatures, redemption or
  caller issuance. Resolve literal nested help and scoped aliases through declared metadata while
  keeping help offline and provider imports behind validated execution.

  Move static credential minting into auth mint through a registered implementation action, with
  one shared flag grammar and public-only JSON/plain receipts. Keep source-root authority/profile
  checks, native provisioning and expiry metadata, use create-only default labels and explicitly
  report a reused nkey's new out-of-band lifecycle instead of claiming its old inbox was retained.
  Reject the top-level mint spelling before effects and keep explicit exports out of managed state.
  Name both roots when the selected root and current folder disagree about the signing authority.

  Expose one-shot native endpoint class scatter with frozen-set reconciliation, attributed member
  results and every native anomaly bucket. Keep pinned/targeted/journaled calls off this route,
  preserve classified mixed/unknown outcomes and retain useful result data in finite failure reports.

  Add exact-manager persona list/show/create with native ownership checks and bounded complete-file
  merging. Refuse unsupported metadata before submission, retain the actual responder/request and
  separate a confirmed save from a denied or unknown optional announcement without retrying it.

  Expose exact-target endpoint deregistration through the existing native guard as a registered
  operator action. Require a reviewed full class/instance, preserve TLS and selected static authority,
  refuse unsupported auth fallback, keep dry-run offline and report native deletion revisions or
  uncertainty without retry. Turn the old default-instance spelling into a pre-effect migration refusal.

  Add finite private-backup creation receipts after native cleanup, read-only manifest inspection
  and size/SHA-256 verification without staging or restore claims. Expose exact-attempt recovery
  and healthy fallback cleanup with default-cancel review, offline plans, revision rechecks and
  native owner/identity guards. Keep confirmed publication and incomplete cleanup distinct.

  Add public-only JSON/plain feedback receipts with bounded response metadata, explicit unknown
  submission outcomes and no redirect or retry. Accept protected key-file input, refuse raw keys on
  argv and keep submitted bodies, contact values, credentials and response text off diagnostic output.

  Move credential diagnosis and native static daemon repair onto shared JSON/plain reports. Add
  nonmutating observation intent at the existing local migration boundaries, retain acknowledged
  path moves/re-signs separately from adoption, keep prior broker refusals visible and avoid live
  agent or open-mode claims from absent/local credential files. Never expose secret fingerprints or
  raw credential/audit parser diagnostics in the new reports.

  Evolve workstation local-process providers with a versioned service ABI, closed bounded option
  schemas and package-bound cached declaration fingerprints. Validate definitions without provider
  imports, then route explicit adapter launches through the creation-pinned direct-process
  controller. Retain adapter provenance, exact native readiness coordinates and unknown hook
  outcomes. Check declared capabilities and keep service launch intents behind extension-removal
  guards without introducing wire grants, manager impact bypasses or implicit dependencies.

  Add declarative service presets with schema-derived parsing, scoped help/completion and guided
  creation. Validate declared protected path references without reading contents. Expose the native
  feedback-intake preset through the shared controller, using the guarded same-binary re-exec and
  existing intake implementation. Correlate post-listen startup with the exact child/launch,
  preserve TLS and private append-only storage, keep credentials on file references and refuse
  the former top-level intake launcher before effects. Separate controller-only providers from
  legacy PID inventory and retain startup/data receipts without claiming endpoint serving.

  Expose the independent delivery preset through its own registered local-process provider, using
  shared workspace custody metadata instead of an implementation import. Retain the native scoped
  store, SYS account scan, singleton lease and TLS checks, refuse legacy custody adoption and
  publish startup only after native readiness. Share private child-bound startup receipts and
  public-only target resolution between native adapters, while preserving the workstation path
  context without inheriting arbitrary credential or agent identity environment values.

  Expose caller-scoped manager stop-impact observations through the native status contract. Reuse
  its actual runtime seat policy, retain owner filtering and show pending lifecycle/retirement work
  without treating an observation as stop authority, a reservation or completed cleanup.

  Put manager gate repair and retained-seat maintenance on shared JSON/plain reports and default-
  cancel confirmations. Preserve the registered target/TLS policy, classify uncertain submitted
  effects without replay and separate native gate/custody receipts from serving or cleanup claims.

  Apply scoped grammar/help and shared account, inventory and native-request reports to Linear.
  Keep native MCP isError results distinct from unknown execution, bound human output without
  truncating JSON and preserve its existing serving/caller authority during the pending transitions.

  Give existing native Linear caller issuance a private create-only output preflight and shared
  receipts. Preserve original identity/lifecycle and uncertain provisioning/publication without
  replay, broader caller substitution, managed-launch claims or environment-export onboarding.

  Keep direct-service supervisor assignment distinct from unperformed OS discovery in instance
  and preview reports; a recorded none does not claim external supervision is absent.

  Prepare private, request/process-bound native stop handoffs and immutable phase observations.
  Keep cleanup unverified and existing reservations untouched; manager service control is not
  activated by these primitives alone.

  Expose the manager embedding's own registration/policy observation without exporting credentials,
  URLs or grants. Keep it distinct from fresh serving evidence and wire caller authorization.

  Provide a public-only native manager identity callback before endpoint construction and expose
  its actual per-process UID in status. This supplies launch-correlation data without treating
  identity metadata as serving readiness, ownership authority or a generic caller grant.

  Prepare private native identity bindings before endpoint construction. Preserve dotted endpoint
  class names under the native validator, keep epochs out of pre-serving identity data and require
  a separate attributed response before any serving or process-control inference.

  Add the native manager service preset with pre-endpoint identity binding, post-start signal-ready
  receipt and invoking-caller readiness/impact observations. Show the full native seat consequences
  before default-cancel confirmation and bind the unchanged scope to the live native reservation.
  Require immutable accepted/returned evidence plus original process exit before a stopped record;
  retain unknown requests without force kill or restart, and leave cleanup unverified. Keep generic
  and legacy signal paths from bypassing this boundary. The child never publishes its console URL.
  Foreground, OS-supervised and non-Linux manager service operation remain unsupported.

  Add the prepared native auth-service preset with shared daemon inputs, exclusive real-child PID
  custody and a private post-initialization startup receipt. Keep discovery capability and key
  material native and private. Refuse existing custody, remote brokers and TLS-required targets
  instead of reclaiming a daemon, weakening transport or generating new issuer material. Keep
  foreground/OS-service operation unsupported.

  Add the Linear service preset over the existing account, native static registration and renewal
  implementation. Bind its explicit root/registered transport and publish a private handler-
  initialization phase only after shutdown handlers exist. Keep process/initialization evidence
  separate from broker flush, fresh endpoint response and native deregistration completion. Refuse
  unsupported issuer/foreground/OS-service modes without substituting authority.

  Show checked installed preset metadata and declared readiness/foreground/instance/stop capabilities
  in service inventory. Keep unavailable or mismatched metadata partial with explicit warnings;
  metadata validation is not application readiness or OS-install support.

  Prepare full-instance/definition/host-bound supervisor receipts and non-echoing recorded-unit
  file observations. Keep loaded OS state/autostart unchecked, preserve missing/modified receipts,
  and refuse direct process controls or removal beside a recorded supervisor. OS installation and
  native unit control remain unimplemented; no unit is created or enabled by these readers.

  Claim the managed manager child's real native PID custody exclusively before endpoint startup,
  without adopting a contender or treating a starting record as readiness. Settle the same process
  and retain owner-bound release after native start; keep legacy entry behavior separate.

  Add bounded same-host status reads for unchanged recorded systemd user units. Report physical
  fragment, native states, invocation and exact process/launcher attribution without unit or
  environment bodies; keep missing/ambiguous/drop-in observations partial. Status does not reload,
  start/stop a unit, infer endpoint readiness or prove effective autostart.

  Prepare a built-in direct-process unit boot entry with complete controller/definition/instance
  validation before extension overlays, repair or package materialization. Require the recorded
  native invocation before same-PID process replacement, refuse managed-spawn handoffs and retain
  unknown starting evidence without retry. This does not install units or prove execution/readiness.

  Declare auth and Linear foreground service lifetime through the shared owned-child controller
  and native shutdown handlers. Print lifetime/output policy before launch, retain manager's native
  impact requirement, and prevent native service child boot from repairing connector packages.
  Process exit still does not prove endpoint, descendant, registration or authority cleanup.

  Route recorded systemd service logs through bounded native journal reads/following pinned to the
  original unit invocation, boot and UID. Preserve native cursors/timestamps and binary JSON, report
  record/query/diagnostic gaps, close only the reader on interruption, and refuse missing invocation
  evidence without substituting a direct-child file. Journal retention and cleanup stay unestablished.

  Expose the service install/uninstall paths with the same exact definition/instance
  selection and a typed unsupported boundary where native OS control is missing. Never route them
  through the old manager-only installer, allocate a stopped record or change autostart on refusal.

  Expose auth redeem with closed per-mode input and the selected native auth target. Refuse
  unsupported conferring-handle redemption before reading the file or spending authority, rather
  than substituting agent enrollment, session redemption or unverified artifact parsing.

  Move the dashboard package from its public command to an owned service preset with explicit
  protected static credentials and read-only intent. Preserve native HTTP/cookie/origin behavior,
  registered TLS, exclusive PID custody and private full-launch bootstrap records; publish only
  process initialization and non-secret reference paths. Refuse unsupported user-auth/open/OS
  routes without operator identity or mutation-transport fallback. Hide obsolete cached web commands
  and refuse them with an explicit matching-update remedy before loading code or repairing installs.
  Keep legacy process observations separate and migrate setup, tool hints and dashboard guides.

  Add auth mint --endpoint with closed channels/expiry/private-output inputs and the shared static
  signing-authority checks. Resolve a live digest-verified untargeted synchronous ephemeral surface,
  then use the native agent provisioner for its exact additional command rows and lifecycle footprint.
  Refuse targeted/journaled/action scopes without omitting rows. Publish a create-only non-secret
  issuance intent before native footprint work, block blind replay, preserve private output checks
  and report temporary provisioner close separately. Do not add spawn/run/admin authority, user-auth
  issuance, arbitrary raw-file caller derivation, managed launch or environment-export onboarding.

  Expose exact auth retire grammar with a typed unsupported boundary until a caller-owned native
  serve-gate retirement instrument exists; never borrow manager identity or use host loopback doors
  as a substitute. Prepend native journal reader output-close handling before the binary's global
  EPIPE exit; final stream output and reader cleanup remain observations, not assumptions.

  Show endpoint caller scope in the shared receipt: actual caller/lifecycle, described owner and
  responder, native expiry, explicit channels and bounded command rows with a JSON-preserving
  omission count. Label the local issuance request separately from native provisioning evidence.

  Consume paired native standalone endpoint caller files through registered static targets and saved
  references. Verify signatures against current validated issuer pins, matching user keys/time windows,
  native permission projections and principal tags before broker admission. Retain TLS and private
  snapshots; refuse arbitrary/profile/versioned/targeted/instance/scatter/admin/action authority without
  operator fallback, binding repair or unknown-effect replay. Show public caller binding and described
  file-scope limits in shared reports. Share the local intent contract with issuance and validate
  explicit dashboard credentials against the selected issuer before PID custody or initialization.

  Declare the endpoint watch/session/work and invocation handle paths with closed mode
  inputs and typed unsupported boundaries while native declaration/auth-slot adapters are absent.
  Refuse before broker/file access or subscription, cursor, session, lease, commit or redemption;
  never infer a generic subject, remote execution, verified attenuation or broader caller authority.

  Route one named down target through the existing owned-service stop controller and retain its
  native identity, confirmation, reservation and manager-impact policy. Keep down-labelled finite
  receipts, full-instance selection, offline preview and saved-definition completion. Refuse
  multi-service sets before effects until whole-set preflight exists, reject named agent-reap flags
  with the explicit manager-service remedy, and never fall back to a legacy component PID. Reject
  new receipt/acknowledgement flags on the bare-stack/manifest paths.

  Expose the existing direct endpoint/workflow stream definitions through one pure native config
  factory consumed by bootstrap. Retain creation order, options, retention-floor checks, independent
  ownership census and existing contract/authority hardening; do not add schema mutations or schema
  apply.

  Add a pure conservative diff for that native stream subset. Preserve not-observed, denied,
  not-found-without-authoritative-absence and target-mismatch states; compare only explicit fields,
  retain uninspected defaults and never emit creation/migration actions or enable apply. Add no
  full-space schema observation, authority policy or privileged reconciliation.

  Share native message/registry, contract, authority/session, issued/admission, membership and artifact
  creation inputs with a read-only resource catalog, retaining the existing TTL source, native guards
  and independent inventories. Keep SDK defaults, complete canonical policy, seeds/default delivery
  and reconciliation authority unestablished.

  Add a narrowed native stream-info facade and internal resource observer with structured SDK
  error classification, no message matching, credential substitution or authoritative absence.
  Share declared-field comparison with the endpoint subset; keep native KV/object verification
  required, expose uninspected fields and always disable apply.

  Share native registry seed ordering and profile-default patches with explicit no-write initialization
  definitions. Preserve seed-before-profile precedence and existing explicit delivery classes. Keep
  validation, strict revision observations and guarded application separate; do not infer a profile,
  expose patch bodies in diagnostics or claim legacy seeding gained revision safety.

  Share pure native contract, authority/session, issued/admission and artifact config checks between
  existing creators and schema comparison. Retain the guarded shadow/legacy-cap migrations outside
  readers, never run TTL write canaries during diffing, suppress raw native failure text and distinguish
  uncompared fields, unconfirmed checks and invariant matches from complete canonicality or authority.

  Add bounded read-only initialization observation over an existing selected registry handle. Validate
  native profile/patch inputs before key reads; retain revisions and tombstones and keep missing,
  denied, unavailable, malformed, mismatched and unvisited rows distinct. Preserve private values,
  explicit deadline/non-cancellation and incomplete field-policy labels. No bucket open/create,
  credential fallback, revision-guarded write plan or apply authority is introduced.

  Prepare a read-only existing-static schema inspection adapter with upfront native input validation,
  strict registered root/server/TLS selection, validated current full trust and one native temporary
  provisioner identity. Keep native mode/floor and registry read failures, private observations and
  local reader closure explicit. Do not expose mutation ports, substitute other authority, promote
  reported server metadata to account proof or connect an incomplete apply/public command path.

  Share the existing pure primary/Limits/no-global-eviction authority-store check through core for
  schema inspection and native lifecycle binding. Preserve the auth module's sibling import surface,
  existing checks and error class/text. Move no lifecycle/gate operation, connection, grant or repair
  into core, and keep complete field policy and apply authority separate.

  Attribute the first failed native primary/no-eviction invariant to structured field names from the
  same ordered check. Keep native diagnostic text private to its existing bind error, preserve its
  class/message and avoid parsing or echoing exception strings in schema reports. Field attribution
  is not full canonical policy, current binding, write authority or a completed migration.

  Prepare explicit registered open-mode schema inspection alongside static mode. Select the mode
  before connection, preserve registered TLS, load/mint no open-mode signer or identity and require
  the reported broker authentication mode to match. Keep user-auth unsupported, never retry an auth
  refusal anonymously, and retain private reads and disabled apply without public command wiring.

  Compare extra observed direct-stream fields with the existing first-party baseline, without
  normalizing absent settings from desired values or copying private SDK defaults. Classify
  nondefault undeclared/unmodeled settings as blocked and expose field names without their values.
  Reuse reserved NATS metadata policy; do not add KV/object expansion, full policy or apply.

  Prepare a public-only schema inspection projection and shared terminal view without connecting an
  incomplete public/apply path. Show target/profile, non-atomic resource/key observations, revisions
  and safe policy-field attribution. Omit raw configs, registry/patch contents, unknown field names
  and native diagnostics; retain unproven absence, incomplete policy and disabled apply labels.

  Add one bounded native NATS current-connection identity query and the temporary provisioner's
  self-only `$SYS.REQ.USER.INFO` publish grant, documented in the ownership matrix/profile summary.
  Require matching public user/account/server before static schema reads without system credentials,
  arbitrary-user queries or authority fallback. Ignore response permissions/expiry as ceiling or
  lifecycle evidence and keep apply/absence authority disabled; explicit open does not invent an
  identity. This is prepared source, not a native conformance or deployment claim.

  Compare native store subjects and explicit public KV/object creation options with their documented
  wire fields, including TTL/marker units, storage, history, limits and hardening. Do not fill SDK
  defaults or invoke constructors. Block unexpanded options, expose their count rather than values
  and keep full field/runtime/revision/apply policy separate.

  Compare observed existing registry rows using native seed-before-profile precedence, a closed
  known-field policy and private revision-pinned candidates. Preserve explicit delivery choices,
  block unknown fields and unreadable/deleted/missing rows, and expose only comparison states,
  changed field names and observed revisions. Do not turn a candidate into write authority or
  change legacy seeding; add no guarded application or public stack/update path.

  Bound the resource observer by one shared deadline, preserve unvisited rows and surface the
  budget separately from policy comparison. Deadline expiry is not request cancellation or
  authoritative absence; the caller still owns connection closure.

  Extend observed-extra-field policy to native KV/object backing streams using shared first-party
  baselines and scalar public KV input defaults, not private builders or missing-field filling.
  Retain native artifact direct-read tolerance and valid smaller TTL duplicate windows. Unknown
  or nondefault fields remain blocked, and runtime/full-schema/apply authority stay separate.

  Name only the existing TTL-enforcement, stock legacy artifact-cap and contract-shadow guard
  families in reconciliation reports. Share native constants/hardening fields, block other drift
  and unknown settings, and keep guard-required metadata separate from an accepted migration.
  Inspection runs no canary, state guard, creator, update or readback.

  Route multi-name down through whole-set owned-service selection, process-role preflight, stable
  definition reservations, explicit default-cancel confirmation and complete native-impact recheck
  before the first stop. Keep per-effect native guards, input-order execution and one attributed
  receipt. Stop on failure, retain unattempted members and never claim atomic rollback or cleanup.
  Dry-run imports no provider and reserves/stops nothing; duplicate names and multi-name instance
  selectors refuse. Bare-stack and manifest migration remain separate.

  Include selected-space owned service definitions/instances on the shared status screen and JSON
  result. Keep legacy pidfile rows separately labeled. Show full identities, process observations,
  historical readiness and supervisor-record evidence without endpoint or OS-state promotion;
  unavailable record families make the report partial rather than empty. Read no provider code
  and control no service. Recheck each held definition again immediately before its set-stop effect.

  Keep whole-set reservation/preflight and release errors in the attributed down receipt. Attempt
  all acquired-hold releases without claiming verified lock cleanup or erasing completed stops.
  Owned-service status warnings retain classified cause codes without native diagnostic bodies.

  Share desired native resource creation configurations across the first-party stream baseline,
  public scalar KV defaults, explicit options and hardening. Reject unexpanded inputs and include
  hardening at creation rather than adopting and updating an existing bucket. Keep creation input
  construction separate from mutation authority, existing-store repair and broker-store custody.

  Make up background by default with an explicit --foreground mode and --detach as the accepted
  background spelling. Reject conflicting intent before seed/effects, preserve each recovery
  request's recorded mode, and document the supervising-unit/container migration. This retains
  the native launch path.

  Extend the background-up systemd advisory to the exact native invocation/main PID, naming the
  unit and --foreground remedy without mistaking inherited terminal metadata for main-process
  ownership. Preserve inherited recovery-lock release when new mode validation refuses early.

  Connect setup's explicit start/detach flow after saved preparation. Validate script detachment
  before effects, keep configure-only and default-cancel Start decisions separate, and retain one
  finite setup envelope around the shared native managed-join observer. Local startup uses the
  prepared root and original CLI, pins the follow-on request to its recorded manager and never
  promotes command exit into readiness. Preserve safe failure/request/coordinator coordinates,
  saved preparation and unknown outcomes without retrying, rolling back or replacing a manager.
  Allow self-hosted setup startup to select one manager with --on before preparation writes;
  retain that request in receipts and next-step hints. Local setup retains its own manager
  pin and refuses an external selection.

  Show the resolved mesh in shared rich/plain report headers, including ps and failures,
  without re-resolving selection or changing JSON envelopes. Keep mesh context on live
  watch and history rows and membership snapshots.

  Route named Linux reset space through reviewed native local identity cleanup with
  provider-declared key inventory, full local trust validation, unchanged filesystem scope,
  stopped-custody checks and default-cancel confirmation. Restrict secret and raw deletions
  to the reviewed remaining tree, retain returned per-path receipts on partial/unknown outcomes,
  and remove only the unchanged eligible local registration after checking cleanup. Preserve
  personas, service definitions, packages, account logins and remote data; refuse unsupported
  provider, shared-root, foreign-material, TLS-first, remote and non-Linux targets.

  Add bounded all-new agent and mixed channel/agent team deployment on static/open
  meshes through an attributed, exact-manager native launch path. Persist one full intent
  before effects, create new live channel cards through a separate scoped create-only
  writer, then launch agents through the pinned manager. Sync each channel submission
  and returned revision, each original launch request, each accepted allocation before
  goal following, and each identity-matched joined result before continuing. Match both
  step families before saving the full receipt. Retain unknown phases and partial channel
  creates, allocations and joins without replay or rollback; expose them through team
  show/inventory and keep them behind down/reset custody guards. Refuse user-auth inline
  launch, reapply and unsupported manager/runtime selection rather than reusing the
  unsafe legacy writer.

  Extend the native manager slots read with an explicit bounded name query and optional
  retired rows at cluster revision 30. Preserve default nonretired listing, exact manager
  ownership and ordered slot/head observations so teardown can distinguish native terminal
  and cleanup facts from a stop acknowledgement or a missing live-map row.

  Route static agent-only team removal through the original manager and exact recorded
  incarnations, with native impact preview, default-cancel confirmation, root maintenance
  locking, synced original stop markers and matched retired slot/head plus cleanup receipts.
  Retain partial and unknown per-agent outcomes without replay. Keep original creation and
  removal history, and release only a fully receipt-matched deployment's known additive
  blocker in boot/down/reset/deploy guards. Mixed/channel, open/user-auth and legacy removal
  remain unsupported. Show accepted allocations without joined receipts in human deploy
  output as well as structured output.

  Add explicit static-space online handle signature inspection over native leader-served signer
  and issuer-namespaced revocation records. Reuse one protected file snapshot for verification
  and metadata; check raw signatures, issuer scope, parent links and containment without claiming
  presenter binding, holder currency or use authorization. Require current spec/status pairs and
  explicitly unrevoked sturdy handles, preserve offline unverified output by default, and never
  redeem a handle or persist/print the ephemeral reader credential. Refuse unsupported open/user
  authority instead of substituting a signer; report reader-close uncertainty separately.

  Add the independent executable-endpoint service preset for selected Linux static-auth roots.
  Compile and pin local contracts without handler execution, publish native contract artifacts,
  and register through scoped native serve issuance. Run bounded no-shell JSON handlers with a
  separate fixed argv and empty environment, retaining native schema validation, deadlines,
  process/pipe cleanup uncertainty and no effect replay. Distinguish initialized process evidence
  from current endpoint health, renew through the original issuer, pin native deregistration to
  the original revision, and block reuse of unsettled full local service instances.

  Correct reproduced source-build blockers in native registry-reader construction, protected
  record imports, scoped help validation, optional observations and typed terminal reports.
  Bind initialization reads through the public native KV API rather than private handle fields.

  Avoid creating a control directory or catalog lock for a no-account observation, while keeping
  malformed cache refusals and serialized refresh/application for existing signed-in accounts.

  Create a missing extension config root privately before its first lock so a group-writable
  umask does not make Cotal's own directory block completion installation. Keep existing
  permissions and the completion writer's protected-ancestor refusal unchanged.

  Classify local catalog-preparation cache and missing-login failures as pre-effect refusals,
  not unknown remote operations. Keep cache paths and recovery guidance without parser excerpts
  or cached values, and preserve existing-account refresh/application serialization.

  Point unknown-space refusals at the canonical space inventory instead of a removed command,
  and describe missing registration without claiming that its broker is down.

- 5c85ef3: The command line resolves, validates and explains a command before it does anything. A usage error (an unknown command, an unknown flag, a missing value, or a first word a command does not declare as a subcommand) now exits 1 before the built-in connectors are seeded or any configuration is written. Before, every command but help reconciled the connector store first, so a mistyped flag installed the connectors and only then printed the refusal.

  - Bare `cotal` names the selected space, lists the common commands and points a machine with no selected space to `cotal setup`. It starts nothing.
  - `cotal help [command] [subcommand] [--all]` prints the command list or one command's or subcommand's help; `--help` and `-h` print the same. `cotal version` prints the version, as do `--version` and `-V`. Breaking: `-v` no longer prints the version and is refused; it is reserved for `--verbose`.
  - Commands can declare aliases, subcommands with their own aliases, structured outputs and examples. This release adds `sp` (spawn), `a` (attach), `s` (status), `r` (run), `x` (ext), `h` (history) and `cotal ext rm`. A word is never matched by prefix. The registry refuses a name or alias another command already claims, and `cotal ext add` refuses an extension whose name or alias an installed extension claims, naming both.
  - Completion resolves an alias as dispatch does.

### Patch Changes

- 3deea9d: Name the mesh before and after more operations. `service stop`, `service restart` and a named service-set stop now begin the impact they show for review with `Mesh: <space>`, as `down` does. The `space delete` and `reset space` previews, the manager gate repair review, the foreground notices of `up`, `team boot` and `service start`, the attach picker's partial-list notice and setup's agent-joined notice name the mesh too. A classified failure raised after a command resolved its space now carries that space in `target.space` and begins with `Mesh: <space>`, even when the failing step named no space. A target that already names a space is kept as it is.
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [d079080]
- Updated dependencies [5c85ef3]
- Updated dependencies [3deea9d]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [0e40d19]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5d5a2ab]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [ef78ab0]
- Updated dependencies [a263632]
- Updated dependencies [5c85ef3]
- Updated dependencies [28ae779]
- Updated dependencies [bb14d28]
- Updated dependencies [15c96da]
- Updated dependencies [964aaea]
- Updated dependencies [c550cf3]
- Updated dependencies [1eacf50]
- Updated dependencies [5c85ef3]
  - @cotal-ai/core@0.91.0
  - @cotal-ai/workspace@0.91.0
  - @cotal-ai/lang@0.91.0

## 0.90.1

### Patch Changes

- @cotal-ai/core@0.90.1
- @cotal-ai/workspace@0.90.1
- @cotal-ai/lang@0.90.1

## 0.90.0

### Patch Changes

- Updated dependencies [88ab21e]
- Updated dependencies [b928aaa]
  - @cotal-ai/core@0.90.0
  - @cotal-ai/workspace@0.90.0
  - @cotal-ai/lang@0.90.0

## 0.89.0

### Minor Changes

- bab4ca8: Add explicit bounded diagnostic pages for native run inventory, preserving legacy list requests and existing permissions. CLI and MCP callers can continue a pinned scan without a full-list reply or an absence claim.

### Patch Changes

- Updated dependencies [dc458a4]
- Updated dependencies [bab4ca8]
- Updated dependencies [2905ae9]
  - @cotal-ai/core@0.89.0
  - @cotal-ai/workspace@0.89.0
  - @cotal-ai/lang@0.89.0

## 0.88.0

### Patch Changes

- Updated dependencies [fc923a5]
- Updated dependencies [cb09213]
- Updated dependencies [a3ae00f]
  - @cotal-ai/workspace@0.88.0
  - @cotal-ai/core@0.88.0
  - @cotal-ai/lang@0.88.0

## 0.87.0

### Patch Changes

- Updated dependencies [e84b6c6]
- Updated dependencies [c06cf5b]
- Updated dependencies [af82e8d]
- Updated dependencies [0f92fa4]
- Updated dependencies [5d686ff]
- Updated dependencies [970bf2d]
- Updated dependencies [9755079]
- Updated dependencies [70aa27b]
- Updated dependencies [e6bb48f]
  - @cotal-ai/core@0.87.0
  - @cotal-ai/workspace@0.87.0
  - @cotal-ai/lang@0.87.0

## 0.86.0

### Patch Changes

- b7f4af7: `@cotal-ai/core` now exports `digestIdToken`, the one recipe behind every id derived from a digest (the 43-character base64url sha256). Run notice and migration ids, checkpoint answer ids, the runtime's derived pause tokens and the manager's turn hold token all use it. Before this, each module kept its own copy, so a change to one copy could pass the typecheck and quietly stop matching the ids the others derive. The derived ids are unchanged.
- 8d97d8a: Callers can name a manager instance wherever a user-auth mesh with several live managers for one owner asks them to. `cotal models` and every hosted `cotal run` verb take `--on <instance>`, and MCP `cotal_run` and `cotal_personas` take an `instance` argument under the same rules as `cotal_spawn`'s. A `cotal` command run from a managed seat's shell now selects the manager that launched the seat (`COTAL_MANAGER_INSTANCE`), as the seat's tools already did, unless `--on` names another. The ambiguity refusal still refuses, and now lists the owner's live manager instance ids and names the caller's own remedy: `--on <instanceId>` for the CLI, the `instance` argument for an agent's tools. Before, it named `--manager-instance`, which only `cotal agent-bearer` takes, so none of these callers could answer it.
- 600783b: Report an unanswered placed-host discovery as catchable unreachable L4002 before relay submission. Preserve accepted-goal uncertainty and permission refusals. Keep a migrated seat's original host in its durable binding and restored roster, and refuse incompatible placement requests without consuming its kept hand-over.
- 00f631a: A run that names a placement instance now sends its placed seats' turns to that instance. Before, those turns went out on the class rail, where only the hosting manager maps the seat, so a live seat could be reported down once the re-issue budget ran out. The run host credential gains owner-pinned `turn` on that one instance only. Unplaced runs keep their class-rail reach, and their L4002 message no longer claims more than the members the call reached.
- 8c8a99c: Attach the seat-address documentation to its type in a single JSDoc block.
- Updated dependencies [598d0dd]
- Updated dependencies [be2c0d8]
- Updated dependencies [140c0d4]
- Updated dependencies [1d92ef7]
- Updated dependencies [91663dc]
- Updated dependencies [31dccc4]
- Updated dependencies [15043fa]
- Updated dependencies [1dd5baf]
- Updated dependencies [1fd3cb4]
- Updated dependencies [fba88b0]
- Updated dependencies [b7f4af7]
- Updated dependencies [7a2c574]
- Updated dependencies [add70b8]
- Updated dependencies [e754d4f]
- Updated dependencies [664e9df]
- Updated dependencies [8d97d8a]
- Updated dependencies [830d66b]
- Updated dependencies [516c8f6]
- Updated dependencies [00f631a]
- Updated dependencies [ab30526]
- Updated dependencies [df063ef]
- Updated dependencies [958e6cb]
- Updated dependencies [ee42687]
- Updated dependencies [d4a745f]
- Updated dependencies [3c0a830]
- Updated dependencies [4f49cea]
- Updated dependencies [6d5462d]
- Updated dependencies [c2e7648]
- Updated dependencies [12344fb]
- Updated dependencies [1eaf6e3]
- Updated dependencies [3b93aa2]
  - @cotal-ai/core@0.86.0
  - @cotal-ai/workspace@0.86.0
  - @cotal-ai/lang@0.86.0

## 0.85.0

### Patch Changes

- d5e7a87: The manager's `turn` command schemas now live in `@cotal-ai/core` as `TURN_INPUT_SCHEMA` and `TURN_OUTPUT_SCHEMA`. The manager registers them unchanged, so its cluster document and contract digests stay the same. The five runtime suites that serve a manager-shaped `turn` compile the same objects instead of their own copies, which had drifted from the manager's contract and could not notice it changing.
- Updated dependencies [6e10d50]
- Updated dependencies [ff09b5c]
- Updated dependencies [7840cea]
- Updated dependencies [d5e7a87]
  - @cotal-ai/core@0.85.0
  - @cotal-ai/workspace@0.85.0
  - @cotal-ai/lang@0.85.0

## 0.84.0

### Patch Changes

- Updated dependencies [6d48a0b]
- Updated dependencies [b4c8812]
- Updated dependencies [9229264]
  - @cotal-ai/core@0.84.0
  - @cotal-ai/workspace@0.84.0
  - @cotal-ai/lang@0.84.0

## 0.83.0

### Patch Changes

- Updated dependencies [d663fa4]
  - @cotal-ai/core@0.83.0
  - @cotal-ai/workspace@0.83.0
  - @cotal-ai/lang@0.83.0

## 0.82.2

### Patch Changes

- @cotal-ai/core@0.82.2
- @cotal-ai/workspace@0.82.2
- @cotal-ai/lang@0.82.2

## 0.82.1

### Patch Changes

- Updated dependencies [9061234]
- Updated dependencies [423d250]
- Updated dependencies [b526a5e]
  - @cotal-ai/workspace@0.82.1
  - @cotal-ai/core@0.82.1
  - @cotal-ai/lang@0.82.1

## 0.82.0

### Patch Changes

- d06b27e: A cancelled `turn`, `ask` or escalation whose relay withdrawal is refused for a reason a retry cannot change now fails its step at once with that refusal's code. Before this, every refusal was retried silently every two seconds until the relay's deadline, so a cancelled step against a manager that serves no `cancel` (`not-found`), or an accepting manager with no such relay pending (`failed-precondition`), stayed in its scope for the step's whole timeout. Only `unavailable` and `deadline-exceeded` are still retried until the deadline. A withdrawal the accepting manager refuses is now thrown as an `EpEnvelopeError` carrying its code.
- Updated dependencies [4f52881]
- Updated dependencies [6afa12f]
- Updated dependencies [7c6c109]
- Updated dependencies [9a93a58]
  - @cotal-ai/core@0.82.0
  - @cotal-ai/workspace@0.82.0
  - @cotal-ai/lang@0.82.0

## 0.81.1

### Patch Changes

- @cotal-ai/core@0.81.1
- @cotal-ai/workspace@0.81.1
- @cotal-ai/lang@0.81.1

## 0.81.0

### Patch Changes

- Updated dependencies [c166107]
  - @cotal-ai/core@0.81.0
  - @cotal-ai/workspace@0.81.0
  - @cotal-ai/lang@0.81.0

## 0.80.0

### Patch Changes

- 99c74fe: Complete an authorized relative sleep when its duration elapses before the first checkpoint mint. Preserve cancellation, existing-pause replay and checkpoint expiry rules.
- Updated dependencies [5417401]
- Updated dependencies [71e6311]
- Updated dependencies [3614fdd]
- Updated dependencies [e00402f]
- Updated dependencies [80f66fd]
- Updated dependencies [0835254]
  - @cotal-ai/core@0.80.0
  - @cotal-ai/workspace@0.80.0
  - @cotal-ai/lang@0.80.0

## 0.79.0

### Patch Changes

- fbc3e2d: Whether a consumer info or delete found no consumer is now decided by one predicate, `isConsumerNotFound` in `@cotal-ai/core`, which accepts only the broker's structured `ConsumerNotFound` error. It no longer accepts a bare `name` of `ConsumerNotFoundError` or a string `code`, so the run journal's replay cleanup no longer swallows those shapes. The stream, KV scan, run wait, delivery `pending` and auth scanner sites use it in place of their own copies, and `isJetStreamMissing`, the structured check it builds on, is exported beside it.
- Updated dependencies [50747b1]
- Updated dependencies [fbc3e2d]
- Updated dependencies [c535d98]
- Updated dependencies [36b03b0]
- Updated dependencies [2bd492c]
- Updated dependencies [5e9a618]
- Updated dependencies [7cb89f9]
- Updated dependencies [aaa6bc9]
- Updated dependencies [db962ae]
- Updated dependencies [4aafb0d]
- Updated dependencies [92590e8]
- Updated dependencies [c03f2af]
- Updated dependencies [79ace0f]
  - @cotal-ai/workspace@0.79.0
  - @cotal-ai/core@0.79.0
  - @cotal-ai/lang@0.79.0

## 0.78.1

### Patch Changes

- @cotal-ai/core@0.78.1
- @cotal-ai/workspace@0.78.1
- @cotal-ai/lang@0.78.1

## 0.78.0

### Patch Changes

- 6db45e5: The mesh-ask smoke's manager stand-in now serves the reserved `cancel`, committing the relay's goal `cancelled` as the manager does, so a cancelled ask and the discharge withdraw their relay instead of failing on a command the stand-in never described. Cell 7 passes again and the suite runs cells 8 to 11 and its summary. Cell 11's resumed escalation now records its attempt index on its binding, as every checkpoint binding has since each attempt began binding its own deadline.
- 87fa2c3: A `wait`'s outer timeout token and a `waitUntil` observation's pause token are now each derived in one named function, which both the arm site and the pause-ownership table call. Before, the purpose strings were spelled by hand at every arm site and again in the ownership table, so renaming one side still typechecked and the run authority then refused the pause at run time with L4000. Behavior is unchanged.
- c164c80: A manager-hosted or `--local` run's `wait(down(agent), { timeout })` and `wait(replied(agent), { timeout })` now wait, and resolve `null` when the timeout passes. They used to fail with L4000 before waiting: both armed their timeout without recording it on the step, and the run refuses to mint a wait timer the step did not record. `wait` now records the timers for every event before it branches to the agent-addressed waits.
- Updated dependencies [a7f39aa]
- Updated dependencies [981b567]
- Updated dependencies [8b92413]
- Updated dependencies [a74b832]
- Updated dependencies [d04629a]
- Updated dependencies [905a78b]
- Updated dependencies [8344353]
- Updated dependencies [f9a71ce]
- Updated dependencies [b9499b3]
- Updated dependencies [c2d8362]
- Updated dependencies [70fb24e]
- Updated dependencies [de3c0f7]
- Updated dependencies [a32e955]
- Updated dependencies [7d13389]
  - @cotal-ai/workspace@0.78.0
  - @cotal-ai/core@0.78.0
  - @cotal-ai/lang@0.78.0

## 0.77.1

### Patch Changes

- @cotal-ai/core@0.77.1
- @cotal-ai/workspace@0.77.1
- @cotal-ai/lang@0.77.1

## 0.77.0

### Patch Changes

- Updated dependencies [6861390]
- Updated dependencies [7d1b600]
  - @cotal-ai/core@0.77.0
  - @cotal-ai/workspace@0.77.0
  - @cotal-ai/lang@0.77.0

## 0.76.0

### Patch Changes

- 0cd1f60: An `ask` attempt and an escalated `checkpoint` now relay the instant their pause denies at, and the manager holds the relay to that instant. The relay used to send a duration the manager counted from its own acceptance, so the manager could still serve an attempt after its pause had expired, by the submit's round trip plus clock skew, or by up to a second from a one-second floor. The manager's `turn` command takes `deadlineAt` as an alternative to `deadlineMs` and refuses a relay whose deadline has already passed with `deadline-exceeded`. The run reads that refusal as nobody left to tell only when its own clock also shows the deadline passed. An `ask` whose deadline passes before its attempt's pause is minted now ends with its own `ask-deadline` L4006 instead of an L4000 from the refused mint.
- 8e0876b: Comments in core, the manager and the runtime cite SPEC sections and code symbols instead of line numbers. Nine of those line numbers pointed at unrelated text, including the `EpGateState.space` doc in core's published types, which also named §13.9 for the per-space auth bucket that §13.12 defines. The comments now name the alias-reuse gate in the manager's spawn path, `resolveService`'s `instanceId` option and the `pinnedInstanceId` it returns, the spawn affinity gate, the auth session ledger's `reconcileSessionForTakeover`, and each SPEC section without a line. No behavior changes.
- e65de9e: Fix a hosted `checkpoint` with `onExpiry: "escalate"` failing L4000 every time its first attempt expired. The escalated attempt read the first attempt's binding as its own, so it armed at the first attempt's already-passed deadline and never recorded its own. Each attempt now binds its index with its deadline: the escalation opens with a fresh `timeout`, records its addressee and deadline, and a resumed attempt keeps the deadline it recorded.
- Updated dependencies [58a725f]
- Updated dependencies [7829cbb]
- Updated dependencies [8e0876b]
- Updated dependencies [d85ca1a]
- Updated dependencies [20c93a1]
- Updated dependencies [715928c]
- Updated dependencies [a4b0467]
- Updated dependencies [08d92b7]
- Updated dependencies [35fdda8]
- Updated dependencies [7b34e9a]
- Updated dependencies [d153172]
- Updated dependencies [ea15e8d]
- Updated dependencies [9adcf1c]
- Updated dependencies [15d10c9]
- Updated dependencies [0eb8eff]
- Updated dependencies [ba76f78]
- Updated dependencies [f2a4bde]
- Updated dependencies [8be669e]
- Updated dependencies [42b28aa]
- Updated dependencies [720dbc3]
  - @cotal-ai/core@0.76.0
  - @cotal-ai/workspace@0.76.0
  - @cotal-ai/lang@0.76.0

## 0.75.0

### Patch Changes

- Updated dependencies [6286d29]
- Updated dependencies [ed0785d]
- Updated dependencies [625659e]
- Updated dependencies [0c924f4]
- Updated dependencies [b48a740]
- Updated dependencies [597fa25]
- Updated dependencies [cb3a177]
- Updated dependencies [5f5196f]
- Updated dependencies [d269d1d]
  - @cotal-ai/core@0.75.0
  - @cotal-ai/workspace@0.75.0
  - @cotal-ai/lang@0.75.0

## 0.74.0

### Patch Changes

- 5443012: The runtime's poll and retry loops now wait through one shared helper, whose timer never holds the process open. Each loop used to build its own wait inline, and the copies disagreed: the checkpoint answer's mint-window retry kept the process alive while every other wait did not. That retry now follows the same rule, which changes nothing a caller can see, because it reads over a broker connection that already keeps the process alive.
- Updated dependencies [f3e6f95]
- Updated dependencies [328d59b]
- Updated dependencies [ac251fd]
- Updated dependencies [e3498d9]
  - @cotal-ai/core@0.74.0
  - @cotal-ai/workspace@0.74.0
  - @cotal-ai/lang@0.74.0

## 0.73.0

### Patch Changes

- Updated dependencies [9873985]
  - @cotal-ai/core@0.73.0
  - @cotal-ai/workspace@0.73.0
  - @cotal-ai/lang@0.73.0

## 0.72.1

### Patch Changes

- Updated dependencies [07fe6b3]
  - @cotal-ai/core@0.72.1
  - @cotal-ai/workspace@0.72.1
  - @cotal-ai/lang@0.72.1

## 0.72.0

### Patch Changes

- Updated dependencies [c5a45ab]
- Updated dependencies [18e7e91]
  - @cotal-ai/core@0.72.0
  - @cotal-ai/workspace@0.72.0
  - @cotal-ai/lang@0.72.0

## 0.71.0

### Patch Changes

- 518351a: A run's `turn` and `wait(down)` no longer read a seat as down while the manager still runs it. On a loaded host a live seat's presence heartbeats could stall for more than the 30-second lapse window while its process kept working, and the run failed the turn with L4002 (`lapsed`) although the seat went on to finish its step. Once a lapse is confirmed from presence, the run now asks the manager with `inspect`: if the manager still runs that incarnation, the 30 seconds start over; if the manager that spawned the seat no longer runs it, or that manager does not answer, the lapse stands and the turn fails with L4002 as before. In a space with several managers, another manager's miss does not count, since a manager knows only its own seats. The asking stops at a cancellation, the wait's timeout, or the turn's deadline or yield, so a late answer or refusal never replaces the timeout's `null` or the turn's own outcome. A run host's credential now carries the `inspect` request for this.
- Updated dependencies [b9daf53]
- Updated dependencies [3518435]
- Updated dependencies [726a750]
- Updated dependencies [3400d53]
- Updated dependencies [518351a]
  - @cotal-ai/core@0.71.0
  - @cotal-ai/lang@0.71.0
  - @cotal-ai/workspace@0.71.0

## 0.70.2

### Patch Changes

- @cotal-ai/core@0.70.2
- @cotal-ai/workspace@0.70.2
- @cotal-ai/lang@0.70.2

## 0.70.1

### Patch Changes

- b83ec25: `cotal run migrate` no longer says a pending orphaned `waitUntil`'s cadence timer "is released with the run's other timers". Nothing releases that pause, so the row now says only that the edit stops the wait and its recorded observations stay in the journal, as the §11.2 orphan table does. A single observation now reads "1 recorded observation stays".
- 25237f0: A workflow run that cancels a branch now withdraws what that branch relayed to a seat. The manager serves the reserved `cancel` (SPEC 13.6 item 4) for a turn it relays: the caller's own goal moves to `cancelling`, leaves `turn-pending` and ends `cancelled`, and a later yield of it is answered with that terminal. A goal that already ended is refused with its cached outcome, and one the manager does not relay is refused unchanged. The run sends it as a cancelled `turn`, `ask` attempt or escalated `checkpoint` unwinds, before the branch's scope settles, and its cancellation sweep sends it again for a process that died first. In a space with more than one manager, a cancel refused by a manager other than the one that accepted the relay is sent again until the accepting manager answers. A cancel the accepting manager refuses is sent again until it lands or the relay's deadline passes, and a failed read of that deadline is retried as well (a goal record that is not JSON fails the step at once), so a transient failure no longer lets the branch's scope settle with the relay still on the seat. Before this, a race loser's turn stayed on the seat: the seat could still pull and answer it, and because a seat is shown one turn at a time, the run's next turn to that seat waited behind it until its deadline. The hosted run's credential carries the new `cancel` row, and the manager's cluster document moves to revision 23.
- Updated dependencies [9c99ee5]
- Updated dependencies [da6dba0]
- Updated dependencies [032522a]
- Updated dependencies [5c6c92d]
- Updated dependencies [6d81d61]
- Updated dependencies [fe54eb0]
- Updated dependencies [1ef1396]
- Updated dependencies [66a0f19]
- Updated dependencies [2be1384]
- Updated dependencies [25237f0]
- Updated dependencies [6bd6099]
- Updated dependencies [ed1e171]
  - @cotal-ai/core@0.70.1
  - @cotal-ai/lang@0.70.1
  - @cotal-ai/workspace@0.70.1

## 0.70.0

### Minor Changes

- 83a6352: A run on the compiled engine no longer reports a value the program threw as a host hold or release. The worker thread used to copy `code`, `reason`, `step` and `kind` off whatever was thrown, and the host rebuilt `RunHeld` or `RunReleased` from the code alone, so `throw { code: "L5025", reason: "..." }` came back as a held run with the placeholder step `(step not carried)`, and `throw { code: "L5012", ... }` as a release. Both now fail as the plain value they are, as they do on the walker. `WorkerRunFailed` is now a union discriminated by `class` (`released`, `held`, `effect`, `too-large`, `rejected` or `error`). The thread picks the variant with `instanceof`, each variant requires its class's fields, and the host rebuilds the class with no defaults. `tooLarge` is replaced by the `too-large` variant's `stepKey`, `bytes` and `bound`. This breaks code that calls `runInWorker` itself: `code` now crosses only on the `effect` and `error` variants, so a caller that branched on `L5012`, `L5025`, `L5006` or `L5010` branches on `class` instead.

### Patch Changes

- Updated dependencies [392bfeb]
- Updated dependencies [66df6c0]
- Updated dependencies [0ec35c2]
- Updated dependencies [015f805]
- Updated dependencies [2cbfe9c]
- Updated dependencies [1b11c4e]
- Updated dependencies [c088c5c]
- Updated dependencies [b413e2a]
- Updated dependencies [7986785]
- Updated dependencies [12bfc34]
- Updated dependencies [4dcfa0b]
- Updated dependencies [fd07b1e]
- Updated dependencies [8dc360c]
- Updated dependencies [cce8dad]
- Updated dependencies [c7e0c0a]
- Updated dependencies [2639a13]
- Updated dependencies [668f6b0]
- Updated dependencies [83a6352]
- Updated dependencies [15b7920]
  - @cotal-ai/workspace@0.70.0
  - @cotal-ai/core@0.70.0
  - @cotal-ai/lang@0.70.0

## 0.69.0

### Patch Changes

- 94996e5: The scope kinds' traits now come from one record keyed by `ScopeKind`, exported as `scopeTraits`, which returns a frozen row: whether a scope settles an assembly of branch outcomes, and whether a fork whose cut lies inside it re-enters it. The journal seed check, the scope value rule, the static captured-write check (L2032) and `planFork` read it instead of keeping their own kind lists, so a scope kind added to `ScopeKind` does not compile until it is classified. Before, a new kind compiled with a list missed and failed only at run time, for example a settled no-return scope of that kind refused at the journal seed with L5024. Shipped behaviour is unchanged.
- 0c5b205: `cotal run start`, `resume`, `ps`, `journal` and `answer` now re-describe and re-issue an unpinned manager call that a sibling manager refused before running it, up to the same 16 attempts the CLI's manager commands use. Before, one such refusal ended the command, so in a space with two managers about half of these calls failed with a refusal saying the command was not run. A hosted run's own manager calls now use that bound too instead of 8. The repair is one core helper, `invokeRepairingSplit`, which the CLI and the runtime both call.
- 848497f: A hosted run's presence reader now keeps only rows whose `card` carries a string `id` and `name`, and skips every other value the way it already skipped bytes that are not JSON. A participant that published `null` under its own presence key used to make every `wait(down(...))`, turn liveness poll, conclave join and worktree-reuse check in that space fail with `L4000` (`Cannot read properties of null (reading 'card')`). Those reads now ignore the row and answer about the agent they watch.
- f409b46: A `waitUntil` whose first observation is not terminal now waits out its cadence on a host that checks journal authority (a manager-hosted run, or `cotal run start --local`) and fails `L4023` at its deadline. Before, its second observation failed `L4000`: the interpreter sent the observation index as the effect's attempt, which the run authority refused, and the authority listed no pause token for a `waitUntil` cadence. Which pause tokens a step owns is now one table that the run authority, the adoption re-arm and a cancelled branch's discharge all read, so a cancelled `waitUntil` on a hosted run also releases its open cadence pause.
- Updated dependencies [f5cb8e1]
- Updated dependencies [2d45766]
- Updated dependencies [03a7405]
- Updated dependencies [a256e2f]
- Updated dependencies [3f3d04a]
- Updated dependencies [4500563]
- Updated dependencies [1bdc7f2]
- Updated dependencies [94996e5]
- Updated dependencies [5eb1e24]
- Updated dependencies [69232cd]
- Updated dependencies [02c0a2d]
- Updated dependencies [93716c3]
- Updated dependencies [3a1716d]
- Updated dependencies [9772fd4]
- Updated dependencies [06429be]
- Updated dependencies [adab793]
- Updated dependencies [d29d4d3]
- Updated dependencies [539266a]
- Updated dependencies [b584718]
- Updated dependencies [0c5b205]
- Updated dependencies [98d2b41]
- Updated dependencies [f409b46]
  - @cotal-ai/workspace@0.69.0
  - @cotal-ai/core@0.69.0
  - @cotal-ai/lang@0.69.0

## 0.68.0

### Minor Changes

- 6141e7b: The issuing host no longer signs an answering run operator for a checkpoint token a participant manager names. The manager's request now names the run and step it answers (`operator.answers: { runId, stepKey, amend? }`), and the host requires that run admitted on the manager's instance, reads the pause's token off the run's journal under a read it mints for that run, and requires a served answer to name the same run and step as the request it observed. Before, a manager could be issued the answer and settle writes for another instance's waiting pause. The pause lookups `openCheckpointToken`, `settledPauseToken`, `stepPauseToken`, `CheckpointNotOpen` and `CheckpointNotAmendable` move to `@cotal-ai/lang`; `@cotal-ai/runtime` still exports the first four. A participant manager and its issuing host must upgrade together.

### Patch Changes

- Updated dependencies [6141e7b]
- Updated dependencies [4120c97]
- Updated dependencies [218006f]
- Updated dependencies [681c5b0]
- Updated dependencies [585fdb2]
- Updated dependencies [a5256fd]
- Updated dependencies [0d806ae]
- Updated dependencies [b38a683]
- Updated dependencies [d5ea4d2]
- Updated dependencies [54e0199]
- Updated dependencies [9b439e8]
- Updated dependencies [41a7e66]
- Updated dependencies [f018376]
- Updated dependencies [6a1789b]
- Updated dependencies [237c813]
  - @cotal-ai/core@0.68.0
  - @cotal-ai/lang@0.68.0
  - @cotal-ai/workspace@0.68.0

## 0.67.0

### Patch Changes

- c3601f9: A logged-in user's workflow run on a `cotal supervise` participant manager can spawn, turn and despawn agents that user owns and receive their typed answers. The run's spawn takes the admin reach of the user who started the run, read from that user's actor-ledger row when the spawn runs, so a space that requires the event plane no longer refuses it and a revoked login demotes it. The host pins each run mediator it signs for a participant manager to a placement on that manager's own instance, so a program may place a spawn there; a placement on any other instance is refused at `run start`. A completed run now releases a seat by the identity its spawn terminal records, so a seat the host enrolled at its own lifecycle UID is despawned instead of left running.
- Updated dependencies [48f18d0]
- Updated dependencies [e85e1fd]
- Updated dependencies [55061ff]
- Updated dependencies [5b0da88]
- Updated dependencies [e65ec69]
- Updated dependencies [79e5268]
- Updated dependencies [bb0b14e]
- Updated dependencies [3069425]
- Updated dependencies [ae5b3cd]
- Updated dependencies [954a78b]
- Updated dependencies [f389576]
- Updated dependencies [562a56b]
  - @cotal-ai/core@0.67.0
  - @cotal-ai/lang@0.67.0
  - @cotal-ai/workspace@0.67.0

## 0.66.1

### Patch Changes

- Updated dependencies [568f718]
  - @cotal-ai/workspace@0.66.1
  - @cotal-ai/core@0.66.1
  - @cotal-ai/lang@0.66.1

## 0.66.0

### Patch Changes

- a9be586: Apply the driver's result bound on the compiled engine. A hosted run on language version 2 never received the result bound that `cotal run` and the manager derive from the broker's `max_payload`, so an oversized effect result was recorded when it fit the store, or released as the store's own L5010 when it did not. The bound now reaches the journal the worker thread builds, an oversized `ok` result is refused ahead of the settling append (L5006) as it is on version 1, and the host rebuilds that refusal as `EffectResultTooLarge`, so the driver releases the run instead of recording it as failed. `WorkerRunRequest` gains `resultBytes`, refused outside the bridged route, and `WorkerRunFailed` gains `tooLarge`.
- Updated dependencies [a9be586]
- Updated dependencies [a07f732]
- Updated dependencies [be53e2d]
- Updated dependencies [658c1b8]
- Updated dependencies [af779f9]
  - @cotal-ai/lang@0.66.0
  - @cotal-ai/core@0.66.0
  - @cotal-ai/workspace@0.66.0

## 0.65.0

### Minor Changes

- 8577576: Add `once`, an at-most-once scope for cotal-lang steps that write to a far side. A resume that finds a step inside `once` begun and never settled does not dispatch it again: it opens a hold, a checkpoint minted under `holdRequestId` of the step's recorded request id, and the answer becomes the step's result, while an expired hold fails the step with the catchable L4027. A hold the host refuses leaves the step pending rather than refused, so no later host writes again, and its L5025 says so. A hold whose checkpoint answers an outcome other than `resolved` or `expired` fails the step as a handler fault. Only `ask` runs inside `once`; every other effect is refused before it begins (L4028), and a write from the body to a binding outside it is refused (L2032). The journal entry gains a `hold` field for the hold's own binding. The hosted runtime ends the held `ask`'s open attempt pause before the hold binds, and `cotal run answer`, `cotal run amend` and `cotal run journal` read a held step at its hold. A fork may cut inside `once`, and a migration ignores an orphaned `once`. `once` becomes a reserved name, so a program that declares its own `once` binding is refused (L2002). The design record is `docs/design/at-most-once-external-effect.md`.

### Patch Changes

- Updated dependencies [ba5468d]
- Updated dependencies [8577576]
- Updated dependencies [451ffee]
- Updated dependencies [f01aa7c]
- Updated dependencies [2cef9e6]
  - @cotal-ai/core@0.65.0
  - @cotal-ai/lang@0.65.0
  - @cotal-ai/workspace@0.65.0

## 0.64.0

### Patch Changes

- Updated dependencies [eb2b2d5]
- Updated dependencies [6c79419]
- Updated dependencies [d121d21]
  - @cotal-ai/lang@0.64.0
  - @cotal-ai/core@0.64.0
  - @cotal-ai/workspace@0.64.0

## 0.63.0

### Minor Changes

- c975258: A logged-in user can now run hosted workflows on a user-auth space. The auth callout issues an interactive user's `manager-caller` view as an issuance (SPEC 13.15): it chooses the generation, records evidence whose one source is the user's actor-ledger row, and writes the accepted row under a token derived from the connection's inbox nonce, renewing that generation on a reconnect whose ceiling is unchanged. `cotal run` and the other manager calls read the generation back with the new `issuedUserCaller` and ride `ep.v1`, so `cotal run start` against a participant manager started with `cotal supervise` is admitted. The issuing host admits a run from a user caller only for the manager's registered owner, and a participant manager now forwards the served subject of every caller resume and answer, which the host checks against the run's owner and the caller's live issuance; a legacy-rail resume is refused. The issuing host subscribes to those resume and answer request subjects itself and issues for a forwarded one only when it observed that request, only once, and only for the run a resume's envelope names or the endpoint and amendment an answer's envelope names, and never for a request bound to another manager instance or epoch or declaring another class or pinning another contract than the manager registered for that command. Every answering operator issuance must carry that served subject, and an amendment's carries `answers.amend: true`, which the host accepts only for a pause settled with an accepted answer, so `cotal run amend` works on a participant manager. A user caller starts, resumes and answers runs only on the participant manager that user registered, and a static caller keeps its admission there. A managed seat's manager call keeps the legacy rail when the broker refuses its accepted-row read, which surfaces as a request error caused by the permission violation. Revoking or re-granting the actor makes its issuances dead at the next resolution. New exports: `connectionAcceptedToken`, `actorLedgerSource`, `actorLedgerSourceBucket`, `parseActorLedgerSource`, `issuedUserCaller` and `isDerivedOwner` in core, and `ledgerActorSourceIsLive` and `UserCallerIssuer` in auth. `manager-caller` joins the issuable profiles, and the `issuer` profile gains the per-key read of the accepted store. SPEC §13.15 gains a **User-auth issuance** paragraph and §14.8 a **User-auth runs** paragraph, both insertions; `docs/design/user-auth-run-start.md` records the path, and `docs/cli.md`, `docs/workflows.md` and `docs/run-a-mesh.md` describe it. `docs/run-a-mesh.md` also says the stock auth service refuses managed-agent enrollment and retirement preparation for a host platform to intercept.

### Patch Changes

- Updated dependencies [62ebc6b]
- Updated dependencies [22e210a]
- Updated dependencies [cb6a0bf]
- Updated dependencies [5738154]
- Updated dependencies [101c9b0]
- Updated dependencies [9d5cc09]
- Updated dependencies [c975258]
  - @cotal-ai/core@0.63.0
  - @cotal-ai/workspace@0.63.0
  - @cotal-ai/lang@0.63.0

## 0.62.0

### Minor Changes

- b36bebf: `cotal spawn --detach` run from a managed seat's own shell on a static or open mesh now launches as that seat, so the manager records the seat as the spawner and the seat can stop the child with `cotal_despawn`, as it can a `cotal_spawn` child. Before, the CLI minted a one-shot operator instrument that no session could present again, and the seat's despawn was refused. `--on <instance>` keeps its pin on that path: on a static mesh the CLI mints a one-shot `manager-caller` view for the seat, pinned to that instance and carrying the spawn subject only when the seat's own credential holds it. On an open mesh the seat's call keeps the TLS requirement the mesh records, and `--server` with an unregistered `--space` keeps the operator path. Without `--space` the seat's target is picked as the operator path picks it, skipping a recorded mesh that is not running. The child is now stopped when the seat exits, and on a static mesh a seat without `capabilities: [spawn]` is refused. The seat-scoped control target that `cotal run` already used on a static mesh moves to `@cotal-ai/workspace` as `resolveSeatControlTarget`; `cotal run` keeps using it on a static mesh only. On a static mesh the seat's credential also proves its space, so a seat launched without `COTAL_SPACE` still acts as itself, as `cotal run answer` did before; an open mesh acts as the seat only when `COTAL_SPACE` names its space. See docs/UPGRADING.md.

### Patch Changes

- Updated dependencies [bcf66d6]
- Updated dependencies [1b3ba08]
- Updated dependencies [97a2382]
- Updated dependencies [877909b]
- Updated dependencies [5ef9a67]
- Updated dependencies [565036c]
- Updated dependencies [9236a12]
- Updated dependencies [b36bebf]
  - @cotal-ai/core@0.62.0
  - @cotal-ai/lang@0.62.0
  - @cotal-ai/workspace@0.62.0

## 0.61.0

### Patch Changes

- @cotal-ai/core@0.61.0
- @cotal-ai/workspace@0.61.0
- @cotal-ai/lang@0.61.0

## 0.60.0

### Patch Changes

- Updated dependencies [3b616a2]
- Updated dependencies [6ca4d8e]
  - @cotal-ai/core@0.60.0
  - @cotal-ai/workspace@0.60.0
  - @cotal-ai/lang@0.60.0

## 0.59.0

### Patch Changes

- 904f4b2: A hosted run that completes now despawns every seat it spawned, including a race winner's, a plain sequential spawn, and a spawn that failed catchably while its process stayed up. Before this, only seats on cancelled branches were released, so a long-lived orchestrator accumulated seats until the manager refused further spawns. A fork child never releases a seat copied from its parent, and a spawn marked `onFork: "adopt"` is never released at completion, because a fork may still be using it. A seat a migration handed to a later spawn follows that spawn's policy, and stays up if any spawn that held it was marked `onFork: "adopt"`. In a space with several managers a despawn treats a seat as already gone only when the manager that allocated it says so, and it retries a despawn another manager refused before running it.
- 608f5f4: Re-attach doc comments that had drifted away from the declarations they document. A `/** */` block followed directly by another one documented nothing, so editor hovers and the published type declarations showed no doc for the intended declaration (for example `Manager`, the `plane3` field and `AclResolver`). Each such block now sits above its declaration, is merged into the block it duplicated, or is removed when its declaration no longer exists. A new `pnpm check:doc-comments` check, run as part of `check:docsbundle`, refuses a doc block followed directly by another in shipped source.
- 4a12111: The hosted `cotal run ps` now reads each run's revocation marker, as `run ps --local` already did. A revoked run whose driver died is listed as `revoked` with the revoker and reason instead of `running`, and a marker the manager cannot read prints `unchecked` and exits 1. The `run-ps` rows gain optional `revoked` and `revocationUnreadable` fields; the record's own `state` is unchanged.
- f485c49: A run driver now advances the run record's `journalHigh` after every journal append, before the program acts on the entry. A tail delete of records appended since the last activation used to leave a short journal that a successor resumed from, performing those effects again. The successor now refuses it with `RunJournalTailTruncated`.
- 7b39a0b: `spawn` in a workflow program accepts `events`, the workflow form of `cotal spawn --no-events`. `events: false` starts the seat without its AG-UI event plane, so a hosted run can now start a connector that publishes none, such as Hermes. Before this the option was refused as an unknown key (L3011), and the same spawn without it was refused by the manager because an omitted `events` arms the plane. A value that is not a boolean is refused at the spawn. Like `supervise`, the option is launch policy and is not part of the step's input hash.
- d0b1da3: Record a changed answer on a settled run step. `cotal run amend <runId> <stepKey>` files a new answer beside a settled checkpoint's or ask's accepted one, naming the answer it supersedes, and `cotal run journal` lists each amendment under the step in the order the store committed them, so the last one is the current position. Each filing is its own record, so returning to an earlier position is listed too. A settled `ask` now prints the answer it accepted, as a checkpoint does, read from its answer record even when the value is a record with fields named like a checkpoint's result. The pause stays settled and the run keeps the answer it acted on; a second `answer` is still refused. The hosted path is the `amend` form of the manager's `run-answer` command (cluster revision 19), and a spawned seat may amend only an answer recorded under its own name.
- 37075a2: `cotal run ps` and `cotal run journal` take `--json`, hosted or `--local`: one JSON object per row per line on stdout, with the run header and errors on stderr, as `cotal ps --json` does for seats. A run row adds its pinned `startedAt` and the `programHash` of its recorded program. A step row adds its effect kind and name, the recorded status and error code, its start and end times, and for an open pause its deadline and the `onExpiry` a checkpoint was armed with, which a checkpoint now records on its pending entry. An unreadable revocation marker under `--json` prints its reason to stderr and exits 1. `run ps --local` now reads its rows through the same listing the manager answers `run-ps` with, so both paths print the same rows.
- 63b8bb7: A run's `turn` and `wait(down)` no longer read a seat as down from one presence read that misses its row. A seat's presence row expires 6 seconds after its last heartbeat, and a seat whose connector stalls longer than that, under host load or across a reconnect, renews the same incarnation's row once it resumes. On a loaded host one such gap failed the turn with L4002 (`lapsed`) while the seat kept working, and the run threw away the sibling branches of a `parallel` with it. A lapsed row now counts as the death only after it has stayed absent for 30 seconds, observed by presence reads that follow each other within the row's 6-second TTL: a slow presence read or a run of failed reads could hide a renewal, so it starts the 30 seconds over instead of counting as absence. A row held by a different incarnation of the same name (`superseded`) still counts at once, and a seat that really died is still reported as L4002, about 30 seconds later than before.
- Updated dependencies [70bcfe3]
- Updated dependencies [1cf7f72]
- Updated dependencies [5bec8b2]
- Updated dependencies [6c01470]
- Updated dependencies [acb713e]
- Updated dependencies [77e2654]
- Updated dependencies [cfc3b95]
- Updated dependencies [b669a73]
- Updated dependencies [350c87b]
- Updated dependencies [608f5f4]
- Updated dependencies [43c4179]
- Updated dependencies [4a12111]
- Updated dependencies [569cb6f]
- Updated dependencies [b4c69bf]
- Updated dependencies [f485c49]
- Updated dependencies [7b39a0b]
- Updated dependencies [5f13124]
- Updated dependencies [fb1bc26]
- Updated dependencies [c389563]
- Updated dependencies [06f48f4]
- Updated dependencies [eb2681e]
- Updated dependencies [fb1bc26]
- Updated dependencies [438e9ed]
- Updated dependencies [446ed23]
- Updated dependencies [15c16ff]
- Updated dependencies [8ce6be3]
- Updated dependencies [08194ec]
- Updated dependencies [aa12a1a]
- Updated dependencies [d90f9f2]
- Updated dependencies [499bd8a]
- Updated dependencies [569cb6f]
- Updated dependencies [d0b1da3]
- Updated dependencies [37075a2]
- Updated dependencies [8d8d69a]
- Updated dependencies [c7bfc2d]
- Updated dependencies [6145abc]
  - @cotal-ai/workspace@0.59.0
  - @cotal-ai/core@0.59.0
  - @cotal-ai/lang@0.59.0

## 0.58.0

### Patch Changes

- 417b5f0: Replay a drive's own journal again when a read loses a round, instead of failing the step

  A drive reads its journal through one replay durable named after its takeover, before every effect
  and at every poll of a parked pause. When another reader held that durable, the read raised
  `RunJournalReplayRaced` and the interpreter recorded it on the step as `L4000 handler-fault`, so one
  branch of a `parallel` failed on a healthy run. `activateRun` already treats the same error as a
  lost round and replays again.

  The reads behind a drive's steps (`RunScopeAuthority`, hosted and under `cotal run --local`) and the driver's diagnostic for a
  journal with no run record now do the same, with the takeover's bound: up to three replays, one
  straight after another, and the race is raised unchanged when the third is lost too. An operator
  read runs under a takeover id minted for that one read (the manager and `cotal run` mint a fresh one
  per call), so `RunHost.status`, `RunHost.locate` and `cotal run journal` still report the race on
  their first read.

  Only the race is retried. A reader in another process can also tear a fetch or return an empty
  replay; neither is retried here.

  A new suite, `smoke:runtime-run-host-replay`, drives the manager's run host through a `parallel` of
  three `ask` steps answered within the same second: once while `RunHost.status` reads the drive's
  own takeover id, and once while another connection takes records off the drive's durable. No branch
  fails in either.

  The `connector-core` docs bundle is regenerated for the updated paragraph in `docs/workflows.md`.

- 1721738: Support signerless manager run hosting through typed host admission, initial-attempt and renewal operations. Renew the complete standing credential family while preserving held identities, serve epochs and last-good credentials on refusal. Keep pooled managers off local PTY launch paths and enforce the execution host boundary. Update the native lifecycle and mutation checks for these paths.
- Updated dependencies [0589316]
- Updated dependencies [59a7e64]
- Updated dependencies [95ae645]
- Updated dependencies [fba1537]
- Updated dependencies [576f622]
- Updated dependencies [2457692]
- Updated dependencies [ee6de5d]
- Updated dependencies [4229e53]
- Updated dependencies [e9ef5b3]
- Updated dependencies [7c54825]
- Updated dependencies [2c31f95]
- Updated dependencies [397bc60]
- Updated dependencies [7b3924c]
- Updated dependencies [1721738]
  - @cotal-ai/core@0.58.0
  - @cotal-ai/workspace@0.58.0
  - @cotal-ai/lang@0.58.0

## 0.57.0

### Patch Changes

- Updated dependencies [e7c702a]
- Updated dependencies [6f64bcc]
- Updated dependencies [42448fa]
- Updated dependencies [ae90f5d]
- Updated dependencies [33357d9]
  - @cotal-ai/core@0.57.0
  - @cotal-ai/lang@0.57.0
  - @cotal-ai/workspace@0.57.0

## 0.56.1

### Patch Changes

- Updated dependencies [6b76946]
  - @cotal-ai/core@0.56.1
  - @cotal-ai/workspace@0.56.1
  - @cotal-ai/lang@0.56.1

## 0.56.0

### Patch Changes

- Updated dependencies [e506040]
- Updated dependencies [8dc7c92]
- Updated dependencies [493eef5]
- Updated dependencies [99cad7b]
- Updated dependencies [1218786]
- Updated dependencies [ef8889d]
  - @cotal-ai/core@0.56.0
  - @cotal-ai/workspace@0.56.0
  - @cotal-ai/lang@0.56.0

## 0.55.0

### Patch Changes

- Updated dependencies [888e9bc]
- Updated dependencies [810814b]
- Updated dependencies [8472dc3]
- Updated dependencies [f272f71]
- Updated dependencies [a83dd80]
- Updated dependencies [db9a969]
- Updated dependencies [d284ee6]
- Updated dependencies [4f48629]
- Updated dependencies [2e13607]
- Updated dependencies [d3d6742]
- Updated dependencies [2b28653]
- Updated dependencies [fd58782]
- Updated dependencies [357af9f]
  - @cotal-ai/core@0.55.0
  - @cotal-ai/workspace@0.55.0
  - @cotal-ai/lang@0.55.0

## 0.54.0

### Minor Changes

- 34beea1: Route user-auth manager calls through a short-lived, instance-bound control credential. Discovery and invocation address the same authorized manager while the agent's standing connection, credentials and conversation remain unchanged. Managed launches retain their manager selection across launch and resume. Static and open mesh routing is unchanged. Confirm the standing goal-progress subscription at the broker before submitting on the separate control connection, so fast terminal events cannot outrun the subscription. Recover accepted goal results through the manager's caller-scoped `goal-result` command after connection replacement, without repeating the mutation or granting clients raw JetStream reads. Followed calls now require a compatible manager before submission; update the issuer, participant manager and client together. Stopping a caller cancels its observation without cancelling the accepted goal. Retain Linux custody records across clean child exit so retirement can prove process identity and finish cleanup even after the custodian removes its file; socket loss alone never frees the alias.

### Patch Changes

- Updated dependencies [e6badb8]
- Updated dependencies [34beea1]
- Updated dependencies [b4317fd]
  - @cotal-ai/core@0.54.0
  - @cotal-ai/workspace@0.54.0
  - @cotal-ai/lang@0.54.0

## 0.53.0

### Patch Changes

- Updated dependencies [d1f9703]
- Updated dependencies [104921c]
- Updated dependencies [83617ab]
  - @cotal-ai/workspace@0.53.0
  - @cotal-ai/core@0.53.0
  - @cotal-ai/lang@0.53.0

## 0.52.1

### Patch Changes

- Updated dependencies [5784ec9]
- Updated dependencies [f17791d]
  - @cotal-ai/core@0.52.1
  - @cotal-ai/workspace@0.52.1
  - @cotal-ai/lang@0.52.1

## 0.52.0

### Minor Changes

- 5ee8eef: Let a workflow-spawned seat answer an ask or escalated checkpoint addressed to its own incarnation with its baseline credential. `run-answer` is now self-targeted, the manager checks the caller against the pending relay before writing an answer, connector turn text renders the hosted command without `--by`, and that literal command reuses the managed seat's issued caller identity. Other seats, unrelayed checkpoints, other runs, and run start or resume remain refused. Fixes #1877.
- 5b2c19f: Let hosted workflow runs resolve an existing absolute working directory on the selected manager and launch the placed seat in its canonical path.

### Patch Changes

- c902af4: `settleOnce` now drains the fire pump before it returns: the wait's answer is still decided by the race (fact, failure, or cancellation), but the settle does not return until the pump's in-flight `takeFire` has ended, and the pump re-checks `wait.over` after each fire so it stops without starting another. Before (#1460), a settle whose fire was mid-flight returned as soon as its fact was observed, so a completed `driveRun` could resolve while the pump's journal replay under the run's takeover id was still open — the replay consumer appeared after the drive had returned, and the next reader under the same takeover hit `RunJournalReplayRaced` cross-process about a driver that no longer existed. A failed pump still raises through the drain exactly as it did through the race.
- c44aaf8: Show a settled workflow pause's accepted answer and attribution in the run journal.
- 8bd4279: `cotal run migrate <runId> --local --file <program>` now runs the migrate check from the terminal. The check existed as `migrateRun` and nothing could call it: the verb table refused `migrate` as usage, while `resume --file` refused an edited program and named "a migration or a fork" as the remedy. The verb reads the run record (pins read back, never re-derived) and the journal under the same one-shot run-operator credential `journal` uses, walks the edited program over the recorded journal, prints whether the migration is admissible, how many journal rows the walk accounted for, every orphaned step with its verdict and code, the divergence or unwalkable step when there is one, and exits 0 on admissible and non-zero on not. It writes nothing: the commit side (`commitMigration`) is not reachable from any surface yet, and the printed report says what a commit would file and that this invocation filed nothing. Commit-side overrides (`--adopt`, `--release`, `--discard-approvals`) are parsed only so the verb can refuse them by name, and the hosted path refuses with the sentence naming `--local` (the manager serves no run-migrate command). Refs #1529.
- Updated dependencies [5ee8eef]
- Updated dependencies [2e7558d]
- Updated dependencies [5b2c19f]
- Updated dependencies [d69aefd]
- Updated dependencies [b3db3a2]
- Updated dependencies [c44aaf8]
- Updated dependencies [fe81419]
- Updated dependencies [93b42cd]
- Updated dependencies [a069948]
- Updated dependencies [cf5a5cb]
- Updated dependencies [ab0808c]
- Updated dependencies [7ea6fee]
- Updated dependencies [6b375c8]
  - @cotal-ai/core@0.52.0
  - @cotal-ai/workspace@0.52.0
  - @cotal-ai/lang@0.52.0

## 0.51.0

### Patch Changes

- Updated dependencies [db18070]
- Updated dependencies [64d723e]
- Updated dependencies [ade42d5]
- Updated dependencies [4f153ab]
- Updated dependencies [eb65c9b]
- Updated dependencies [314a12c]
- Updated dependencies [4dd4b90]
- Updated dependencies [92a8938]
- Updated dependencies [ec8649b]
- Updated dependencies [949d4d1]
- Updated dependencies [949d4d1]
- Updated dependencies [f50e20d]
- Updated dependencies [a0c8a59]
- Updated dependencies [c18c055]
- Updated dependencies [f178611]
- Updated dependencies [21407fd]
- Updated dependencies [26d864b]
  - @cotal-ai/core@0.51.0
  - @cotal-ai/workspace@0.51.0
  - @cotal-ai/lang@0.51.0

## 0.50.1

### Patch Changes

- c499a85: `cotal run ps --local` now reads the revocation marker beside each run record and prints `revoked`
  for a run that carries one, whatever state the record itself holds, with the revoker and the reason
  under the table. A revocation is a create-only marker in the admission store and nothing rewrites
  the record, which is written only by a driver, so a driver that died mid-run left `running` behind
  with nothing left to write anything else: `resume` refused on the marker while the table listed the
  same run as live indefinitely, and an operator counting capacity from it counted that row. A run
  whose marker could not be read prints `unchecked` in the `STATE` column, since a failed read is
  absence of evidence rather than evidence of absence. The reason and the record's own state go to
  stderr, every other row still prints, and the command exits 1. The change is display only: a revoke
  writes no terminal state, because no host drove the run to one. `revoke` now says what the table
  will show, and `readRunRevocation` reads the marker alone so a listing does not refuse over a run
  with no admission record. `revokeRunAdmission` refuses a revocation with an empty `by` or `reason`
  before it writes, since the argument parser passed `--by ""` through and the permanent marker it left
  printed as `revoked by  ()`; a marker already written that way still reads as a revocation.

  Refs #1621

- Updated dependencies [c499a85]
  - @cotal-ai/core@0.50.1
  - @cotal-ai/workspace@0.50.1
  - @cotal-ai/lang@0.50.1

## 0.50.0

### Minor Changes

- 6f248ac: Enumerate broker spawn sites so an unmigrated suite fails the gate instead of leaking

  The reaper claims a leaked `nats-server` by matching the store-dir token in its argv, and its header
  states the standing condition: it "is only ever as complete as the migration that mints the token".
  #1008 measured what that costs, 108 orphaned brokers on one box in a day, all holding loopback ports
  inside the OS ephemeral range that suites draw from. The five suites it named were migrated, and
  nothing was left behind that could notice the sixth.

  `pnpm smoke:broker-migration` is that missing piece. It names no filenames: it walks `git ls-files`,
  finds every call that starts a `nats-server`, and fails when one is not claimable by the reaper or
  killable by the teardown helper. A suite added next week is in the population on the commit that
  adds it. The census currently reads 319 spawn sites across 297 files, and the gate checks all 315
  that are in scope.

  The census found 98 unadopted sites, not five. Two conditions each break the chain on their own and
  both are now required: the token has to be in a path the broker is STARTED with, since the reaper
  reads argv and nothing else, and the handle has to reach `teardownOnSignal`, since the token only
  helps once the owner is dead. Three shapes were leaking for reasons a named list would never have
  surfaced. A suite minting a tokened store dir but launching with `-c <conf>` put the token somewhere
  argv never carries, so it was unclaimable despite looking migrated. Brokers started with neither
  `-sd` nor `-c` left no evidence at all; those now pass a tokened `-sd` purely as a marker, which
  `nats-server` accepts without JetStream and writes nothing into. And suites that owned one broker
  while leaving a sibling unowned read as clean under any file-level check, so ownership is decided per
  spawn site.

  A deliberate negative control opts out with a `SMOKE_BROKER_UNADOPTED_OK` marker, which is greppable
  and per-site rather than a silent exclusion: `reaper.smoke.ts` must be able to start an untokened
  broker, since that is the case it exists to detect.

  The teardown helper no longer stalls three seconds and then reports a false alarm on every green
  run. It waited on `process.kill(pid, 0)`, which keeps succeeding for a child that has been killed but
  not yet waited on, so a suite whose own `finally` kills the broker first left a zombie that read as
  alive until the deadline elapsed, and the helper then printed `did not exit before path cleanup`
  about a process that was already dead. Liveness now distinguishes a zombie from a running process,
  and a genuinely running broker is still waited on before its store dir is removed.

- 87dda9f: The caller half of a durable spawn's physical working directory, pinned to one manager instance

  A durable spawn can name a physical working directory with `cwd`, and doing so requires an explicit
  `placement` target naming one manager instance as `{ endpoint, instanceId }`. A directory is
  host-local, so a `cwd` with no target would ride the class anycast queue and land wherever the
  anycast fell; that combination refuses rather than guessing, with no fallback. The target is
  hashed into the step identity beside the directory, so a replay retargeted at a different instance
  diverges as a migration instead of replaying a resolution taken against the old host. Logical
  `worktree` keeps its meaning and its exclusivity, and a spawn that names neither option hashes
  exactly the object it hashed before, byte for byte, so recorded runs replay unchanged.

  **Explicit `cwd` placement does not resolve yet on a shipped manager, and refuses by name until it
  does.** What ships here is the caller half: the language forwards and hashes the options, the
  runtime asks its pinned target to state the directory's canonical form before it submits anything,
  and the core grant builder mints the instance-pinned rails that ask would need. The question is
  asked with a `resolve-cwd` command, and **no manager in this release serves `resolve-cwd`** — the
  only servers of it are the smoke suites that grade this code. So on a real manager every explicit
  `cwd` placement ends in a named refusal saying that this manager serves no `resolve-cwd` command
  and can therefore state no canonical form. That is the intended direction and it is not a crash:
  nothing is submitted, allocated or launched, and the caller is told why. A non-`ok` reply and a
  reply whose path is not absolute are refused the same way. Until a manager serves the command,
  treat `cwd` with `placement` as unavailable rather than as a directory that silently differs from
  the one you named.

  The grant surface and the serving surface are deliberately asymmetric, and it is worth stating
  plainly: `runMediatorGrants` does mint the three placement capabilities (`describe`, `resolve-cwd`,
  `spawn`) for the one named instance when a program names a target, bounded to that instance with
  no anycast rail and no wildcard, but the manager's hosted-run credential minting never passes a
  program's placement into it, so an authenticated hosted run receives none of those rows today. The
  rails are built and graded; nothing production yet asks for them or answers them.

  A malformed `placement` is now refused by name at the call. `placement: null` used to raise a raw
  `TypeError` from inside the interpreter's identity projection, with no code, no effect kind and no
  journal entry, because the option reader guarded the option bag being null rather than the value it
  held. A primitive, an empty record and a half-filled record were quieter and worse: they were
  forwarded, projected two undefined fields into the step identity, and the run carried on under an
  identity describing a placement the program never named. All of these are now `L3048`, raised
  before the step key is minted, so nothing is journalled and the repair is an edit to the program.

- fc6f0b1: Scope an unanswered endpoint verdict to the rail the request rode

  A CLI whose caller carries an issued generation rides the versioned `ep.v1` rail. SPEC 13.15 makes
  that rail a separate subject space from the legacy `ep` rail and requires an endpoint to serve
  both, so a manager built before the versioned rail serves `ep` alone and never receives the
  request. The describe waited out its whole budget and every hosted `cotal run` verb reported that
  no manager answered on the endpoint rails, asked whether one was running, and offered `--local`,
  against a manager that was up, on the roster and answering `cotal ps` throughout. `--local` drives
  the run from the calling process and names the caller as the run's answerer, so an operator who
  took the suggestion would submit an answer under the wrong identity.

  The unanswered marker now carries the `ep` plane the request was published on, and `describe`
  names it in its own refusal. `cotal ps` and the other manager verbs state the reachability verdict
  against that rail instead of against the mesh, and say what silence on a versioned rail does not
  establish. `cotal run`'s hosted verbs do the same and drop both the question and the `--local`
  suggestion there, since neither follows from what was observed. On the legacy rail every message is
  unchanged: there is no second rail its silence could be hiding a manager on.

  No fallback describe is issued on the other rail. A caller holds broker rows for its own rail only,
  so the request would be refused at publish rather than answered.

- 5a34b2b: A durable run's unpinned spawn survives the class-queue split instead of dying at it

  A run resolves the manager on the class rail and binds the incarnation that answered its describe.
  The invoke is a second, independent trip through the same anycast queue, so in a space served by
  more than one manager it routinely reaches another member. That member refuses before dispatching
  and says so: SPEC 13.2 marks the refusal `not-executed`, meaning the command did not run and no
  effect of it exists. The refusal is correct for one command and destructive for a run. Raised as the
  effect's own L4000 it ended a durable Lang run at its first `spawn` with no `placement`, consuming
  the run id and its journal, and a retry started a fresh run that failed the same way about half the
  time.

  The manager calls a run performs now re-issue such a refusal rather than returning it. The stale
  class handle is dropped, the endpoint is re-described, and the call goes out again, up to a bounded
  number of attempts, after which the refusal surfaces unchanged and still states that the command
  did not run. This is the licence core's `Endpoint.invokeService` already re-issues on: the marker
  together with `not-executed` is the responder's own statement that the re-issue is a first attempt
  and not a second, so nothing is duplicated. It covers `spawn`, `turn`, the relay a paused `ask` or
  `checkpoint` submits, and the `despawn` a cancelled spawn discharges with.

  A handle pinned to one instance is never repaired. It addresses that incarnation by name, so a
  refusal from it is that instance answering about itself, and re-resolving onto the class rail would
  be the anycast fallback an explicit placement exists to remove.

  The repair converges rather than eliminating: the re-issue draws the same queue, so a space of m
  managers still splits (m-1)/m of the time per attempt. Nine attempts leave two managers a 1-in-512
  residual where the unrepaired refusal was 1-in-2. Removing the residual means addressing one
  instance, which the run's caller holds no instance-rail grant for unless its program named a
  placement.

### Patch Changes

- 5e23b1d: Keep the versioned rail's subject token out of source comments

  The issued-profile census scans every shipped source for the versioned rail's subject token and
  allows only core's subject and grant builders to spell it. Five comments in core, the CLI and the
  runtime spelled the token and failed that cell on main. They now say "the versioned rail" or "the
  versioned plane". No code changes.

- aaedc42: `cotal run journal` renders an expired checkpoint differently from an answered one. A settled
  checkpoint's status is `ok` whether its pause was answered or expired, and the journal render took
  the status, so both read `ok` and an operator could not tell an unanswered human gate from a
  timeout. The render now reads the disposition the settle named (`resolved` / `expired`) from the
  settled result, in both the `--local` journal path and the hosted status view, and keeps the
  settled status for steps whose result is not a checkpoint disposition.
- 43a4281: Fix locally driven workflow starts with publish-channel admission by generating a valid actor token.
- c59d96d: Stop a parked step from dying on one slow pause-plane reply. A workflow `ask` that waited long enough settled `failed` with `{code: "L4000", kind: "handler-fault", message: "timeout"}` while most of its deadline was still unspent, the seat was alive, and nothing in the program threw. Measured on the reporting run: the two asks under 4.5 minutes settled `ok` and the two over 7.5 minutes failed with that exact record, with 11 minutes of deadline left.

  The cause is how long a parked step reads for. While a pause is parked the run host polls the plane for the life of the step, once for the settle fact and once for the broker's fire, each read riding a NATS API request with its own 5s client-side deadline. A reply that arrives after that deadline raises the client's bare `TimeoutError: timeout`, and the interpreter records any non-`EffectError` throw as `L4000 handler-fault` verbatim. So the step issued roughly one unretried request per second for its whole duration and one late reply ended it, which is why the exposure grew with how long the step waited rather than with anything about the program.

  A late reply is a fact about that one request and not about the pause behind it. The pause is a durable record on the plane, its timer is armed, and it is still answerable, so the read is now re-issued rather than raised, and the step settles on the answer it was waiting for. Re-reading is safe for the same reason the starvation repair's re-entry is: the plane's operations are idempotent by construction, and reading a one-use settle fact again observes the same world.

  It is the second half of a distinction the host already drew for #1508 and it reuses that machinery rather than adding its own. A client deadline has two causes that produce the identical error, and the host can tell them apart by measuring whether its own event loop ran: off the CPU is the host's own starvation (`L4025`), and on it is a plane that answered late. The case that moves is only the second, which the classifier previously answered "fault" and handed to the program as its own failure.

  Neither retry is unbounded and neither is merged into the other. A run that cannot be served must fail rather than hang, so the two conditions carry separate counts that are never reset, which bounds the call however they interleave; a host that stays starved still fails under `L4025`, and a plane that never answers now fails under the new `L4026` naming the measurement rather than the effect. The two are kept apart because the remedies differ: one says give this host capacity, the other says the broker is behind. Every failure that is not a client deadline is still raised on the first attempt, unretried and unwrapped, and still recorded as `L4000`.

  A recorded handler fault also carries the stack of the value that was thrown, in a new optional `error.stack` on the journal entry. A handler fault is the one failure class whose cause is in neither the program nor the language, so `message` alone ("timeout") is the symptom with no origin, and the durable entry is usually the only look anyone gets at it. The field is written only when the thrown value carried a non-empty string `stack`: a handler may throw a primitive, and a recorder that trusted the field would replace the handler's failure with its own.

- Updated dependencies [ba91ad5]
- Updated dependencies [06eccc3]
- Updated dependencies [6f248ac]
- Updated dependencies [5e23b1d]
- Updated dependencies [44cdcc2]
- Updated dependencies [6cc504b]
- Updated dependencies [87dda9f]
- Updated dependencies [fc6f0b1]
- Updated dependencies [aaedc42]
- Updated dependencies [4ab8b4b]
- Updated dependencies [fe813fe]
- Updated dependencies [55dae63]
- Updated dependencies [7df3498]
- Updated dependencies [c59d96d]
- Updated dependencies [438c629]
- Updated dependencies [a211c52]
  - @cotal-ai/workspace@0.50.0
  - @cotal-ai/core@0.50.0
  - @cotal-ai/lang@0.50.0

## 0.49.0

### Minor Changes

- 1469d18: Add `waitUntil(probe, { name, every, deadline })`: a durable wait on a resource the mesh does not own. Before this a program could only wait on a mesh event or on the clock, so blocking until something outside the mesh became true meant writing a poll loop, and a poll loop is broken across a resume: the probe's observation of "not yet" was journalled as the step's RESULT and replayed forever, so a resumed run was handed a stale answer for a resource that had since completed, and never looked again.

  A `waitUntil`'s non-terminal observation is now journalled AS AN OBSERVATION and leaves the entry pending, so a resumed run re-observes the world. Only a terminal observation settles the entry, carrying its observation history beside the result. Each observation's probe is journalled in its own key namespace, so the effects one look performs can never be replayed as another look's answer. The deadline is absolute from the entry's start, so a crash does not buy the wait more time, and an elapsed deadline is catchable as `L4023` and reports how many times it looked. The handler is asked only to wait out the cadence: which resource to look at, and what counts as done, stay with the program. `every` and `deadline` are part of the step's identity, so editing either on a resumed run diverges; the predicate is not, so a program can correct it on a run that is already waiting. Neither `every` nor `deadline` may be defaulted, and a cadence longer than the deadline is refused at parse.

  Journals written before this release are unaffected: the new entry shape adds an optional field, and no existing kind changes.

- 36d1779: Issued authority and run admission (SPEC 13.15, 14.8). A static credential is now an issuance: the issuer records its permission ceiling as evidence under a fresh generation before the material exists, its endpoint rows ride the versioned `ep.v1` rail with that generation pinned beside the caller triple, and a connected client reads its generation from an issuer-written accepted row. A hosted workflow run is admitted under the starting caller's resolved ceiling, recorded once per run in a dedicated admission store the driver cannot write, checked before every channel effect (wait open, fetch, recorded re-read, conclave writes), and revoked by an independent create-only marker that ends open waits at their next poll and refuses resume, takeover and reconcile. `run-start` on the legacy rail is refused with `permission-denied` and the `ai.cotal.ep.unbound-caller-authority` detail. `cotal run start --local` takes `--admit-read` and `--admit-publish` (required) and `cotal run revoke <runId> --local --by <who> --reason <text>` writes the marker. Three new per-space stores (`cotal_issued_`, `cotal_accepted_`, `cotal_admission_`), immutable at the broker: the admission and accepted stores are write-once per key, the evidence store is append-only and read first-on-key, and all three refuse rollup headers, message deletes and purges, so a holder of its own key row can neither widen nor erase what was recorded. Two new one-shot profiles (`issuer`, `run-admitter`), an admission read on the run mediator and operator profiles, and `COTAL_ACCEPTED_TOKEN` on every connector's spawn environment. Breaking pre-1.0 authority change.

### Patch Changes

- 4b3881f: A workflow `sleep` that a busy host was simply too loaded to schedule no longer fails the run. A pause waits by reading the durable checkpoint plane, and each of those reads carries a client-side deadline that is itself a timer; when the machine is loaded hard enough that the run's process does not get back onto the CPU, that timer cannot run either, so it expires the moment the process resumes and reports a bare `timeout` even though the broker answered long ago. That was recorded as `L4000 EffectError: timeout`, which names the effect as the thing that broke and sends the author looking at their own program, and it killed runs whose only fault was being polite about load.

  The runtime now measures whether its own process was actually running across the wait, namely event-loop lag over the window together with a shortfall in the ticks that window should have contained, and treats a deadline that elapsed while the process was demonstrably off the CPU as a fact about the host rather than about the effect. The pause and its timer are durable, so the wait is simply re-entered and a `sleep` whose deadline passed during the starvation completes late, which is what a lower-bound wait promises. Nothing is widened and nothing is swallowed: a deadline on a loop that was running, and every failure that is not a client deadline, still fails immediately as `L4000` with its message intact. A host that still cannot serve the run after a bounded number of consecutive starved attempts fails under the new `L4025`, "Host did not schedule the run", quoting the lag and tick measurement it made, so a caller that genuinely cannot be served fails rather than hanging and the operator reads the real cause.

- Updated dependencies [a9c9849]
- Updated dependencies [b0aeca4]
- Updated dependencies [1469d18]
- Updated dependencies [348b8b7]
- Updated dependencies [9a334ae]
- Updated dependencies [18f3df0]
- Updated dependencies [9ff5c22]
- Updated dependencies [cf6ced5]
- Updated dependencies [36d1779]
- Updated dependencies [e3f2d21]
- Updated dependencies [062881a]
- Updated dependencies [159c5f0]
- Updated dependencies [c9ea091]
- Updated dependencies [5079c89]
- Updated dependencies [5395c7c]
- Updated dependencies [6fd855f]
- Updated dependencies [186fc62]
- Updated dependencies [1636927]
- Updated dependencies [dd6fea0]
- Updated dependencies [4b3881f]
- Updated dependencies [6fb1d64]
- Updated dependencies [b00f3c1]
- Updated dependencies [13f29e1]
  - @cotal-ai/core@0.49.0
  - @cotal-ai/workspace@0.49.0
  - @cotal-ai/lang@0.49.0

## 0.48.2

### Patch Changes

- @cotal-ai/core@0.48.2
- @cotal-ai/workspace@0.48.2
- @cotal-ai/lang@0.48.2

## 0.48.1

### Patch Changes

- 9a8a2a6: Inspect version-2 workflow journals on the compiled engine when planning forks and migrations. Preserve recorded pins, stop before new effects, and retain divergence and branch-refusal details across the worker boundary. Fork cuts remain fixed through catch and finally blocks, and inspection leaves pending broker effects untouched.
- Updated dependencies [9a8a2a6]
  - @cotal-ai/lang@0.48.1
  - @cotal-ai/core@0.48.1
  - @cotal-ai/workspace@0.48.1

## 0.48.0

### Minor Changes

- b6c843f: Restrict workflow driver credentials to their own journal and record writes. Move effects and leader reads onto a separate trusted host connection, with journal ownership checks, cancellation cleanup checks, and host-held wait acknowledgements. Hosted and local runs use this split; authenticated local runs now require a recorded space signer rather than a single credentials file.

  Custom run hosts must accept the separate mediator connection. Seat-adopting effect hosts must implement `restoreMigratedSeats` so migration reads stay on the host.

  Preserve settled parent history when a version-1 fork resumes through the host, without granting the child access to parent checkpoint tokens.

### Patch Changes

- Updated dependencies [b6c843f]
  - @cotal-ai/core@0.48.0
  - @cotal-ai/workspace@0.48.0
  - @cotal-ai/lang@0.48.0

## 0.47.1

### Patch Changes

- @cotal-ai/core@0.47.1
- @cotal-ai/workspace@0.47.1
- @cotal-ai/lang@0.47.1

## 0.47.0

### Patch Changes

- 8ec22cb: `cotal supervise` on a registered remote mesh now dials the broker URL the registry actually
  holds. A remote broker is commonly published over a `wss://` edge, and the manager-authority
  registration the supervisor runs first handed that URL to the raw node transport, which refuses a
  websocket URL outright, so supervision stopped before a manager was ever constructed. That
  registration and every other control dial this audit found can be handed a registry server URL now
  select the transport from the scheme, including the planes `cotal run --local` opens, which failed
  on such a mesh for the same reason. The registration also carries the record's TLS requirement
  instead of assuming a plaintext broker, so a participant no longer downgrades its prepare
  credential exchange on a mesh the registry describes as TLS-required. On the same path, the cluster
  artifacts the registration reads back are now looked up by the key form the content-addressed store
  uses, which a remote registration reached with a prefixed digest reference and could not resolve.
  - @cotal-ai/core@0.47.0
  - @cotal-ai/workspace@0.47.0
  - @cotal-ai/lang@0.47.0

## 0.46.0

### Minor Changes

- 18a0024: The manager hosts workflow runs. `run-start`, `run-resume`, `run-answer`, `run-status` and
  `run-ps` are served on the manager's endpoint rails; a run is validated before anything is
  recorded, driven in the manager's process under a per-run `run-driver` credential, and taken back
  from its journal after a manager restart. `cotal run` is a client of that surface by default,
  with `--local` keeping the in-process drive, now under the run's own `run-driver` and
  `run-operator` credentials rather than `admin`; an answer's writes are pinned to the one pause it
  answers. A user-auth mesh refuses the family by name until a run can carry its user's owner. A new `run` capability mints the family into an
  agent's credential and injects the `cotal_run` tool, so an agent can write a cotal-lang program
  and start it from a session. `run-answer` records the answerer from the caller's credential and
  takes no `by`; `cotal run answer` drops `--by` on the hosted path. `spawn({ supervise })` is a restart policy the manager enforces in
  place: `{ restarts, window? }` (default `10m`) until the budget is spent, then the seat is
  retired and the next `turn` is L4002. A policy this host cannot honour is refused at accept.

### Patch Changes

- Updated dependencies [9d745af]
- Updated dependencies [18a0024]
  - @cotal-ai/core@0.46.0
  - @cotal-ai/workspace@0.46.0
  - @cotal-ai/lang@0.46.0

## 0.45.0

### Patch Changes

- Updated dependencies [299a353]
- Updated dependencies [38d7bb7]
  - @cotal-ai/core@0.45.0
  - @cotal-ai/workspace@0.45.0
  - @cotal-ai/lang@0.45.0

## 0.44.0

### Patch Changes

- @cotal-ai/core@0.44.0
- @cotal-ai/workspace@0.44.0
- @cotal-ai/lang@0.44.0

## 0.43.0

### Patch Changes

- Updated dependencies [890d08a]
- Updated dependencies [e5412a1]
- Updated dependencies [7ff0c21]
  - @cotal-ai/core@0.43.0
  - @cotal-ai/workspace@0.43.0
  - @cotal-ai/lang@0.43.0

## 0.42.0

### Minor Changes

- a87709c: Every cotal-lang effect now performs on the mesh: the durable-action group is built end to end and
  the not-yet-durable seam is gone.

  `spawn` submits a real manager goal and returns the allocated seat's handle, and meters the
  agent's `permits` (`turns`, `wallClock`; the turn that would exceed one is L4001, and a budget the
  host cannot meter is refused at spawn); `conclave` opens a scoped sub-team as durable membership
  rows; `ask` parks schema-checked pauses answered through `cotal run answer` and tells the agent
  over the turn relay, one relay per attempt carrying the schema, the attempt and the previous
  refusal, which every connector's intake renders with the answer command; `monitor` registers the
  handle on its journal entry and `wait(down)` reads a monitored incarnation's death off presence
  liveness, refusing an agent nobody monitored.
  `turn` rides a new pull-shaped manager relay: the manager serves `turn` (targeted, the
  despawn/input reach) plus `turn-pending` and `turn-yield` (self reach, manager contract revision
  10), holds the payload on the goal-index note, pins the goal to the seat's incarnation, and denies
  at a goal-bound deadline hold; the seat side (all connectors) pulls pending turns, surfaces them
  two-phase into host context, auto-yields `done` when the host turn ends, and yields `blocked` or
  `handoff` through the new `cotal_yield` tool; the run client renders context with pending notices,
  arms its own pause on the acceptance's deadline as the L4003 authority, watches presence as the
  L4002 authority (a death the manager marks on the deadline terminal reads the same way), and
  honors handoffs (L4005/L4004 validation, the `handoffFrom` goal chain); the manager shows a seat
  one turn at a time. The relay holds on an auth mesh: the agent baseline gains the self-mode
  `turn-pending` and `turn-yield` rows, the operator seat-write set (`control-caller-admin`, the
  `admin` capability) gains `turn` beside `input`, and the manager mints the deadline hold's
  schedule over its serve connection and owner-expires the hold once due instead of reading a
  fire it holds no grant for. `wait(replied)` observes the run's own turn terminals as a level, and never a
  turn the run itself ended without an accepted yield. A `spawn` may bind a logical worktree: the
  validator rejects two literal-worktree spawns in one concurrent scope (L3022, named branch
  functions included) and the runtime claims a tree before it submits, refusing a second spawn into
  a tree held by a live seat or by a spawn in flight (L4008), with sequential reuse the moment the
  holder's presence lapses. A spawn refused at accept is L4000 (L4001 for seat capacity) and one
  whose seat never came up is L4002; an `ask` whose deadline passes with no conforming record is
  L4006; a fork copies a spawn that said `onFork: "adopt"` and refuses one that would have to
  respawn (L5019). The run driver re-issues
  recorded-but-undischarged cancellations at adoption, so recovery does not wait for completion to
  release a dead loser's seat, pause, or tree. A migration's `--adopt <handle>` hands the orphaned
  seat to the edited program's next spawn of that persona, and `--release <handle>` despawns it at
  commit through the run's own discharge; both name the agent the step spawned, and a spawn that
  produced none is an orphan like a sleep; the adopting spawn binds the orphaned spawn's goal as
  its own, so a resume re-reads the seat and a cancellation despawns it. A turn accept the manager
  cannot finish unwinds to a failed terminal on its bound goal, and a retry of it is refused naming
  that terminal. The delivery daemon hosts the checkpoint timer writer, so mediated deadlines fire
  with no suite pump.

### Patch Changes

- Updated dependencies [a87709c]
  - @cotal-ai/lang@0.42.0
  - @cotal-ai/core@0.42.0
  - @cotal-ai/workspace@0.42.0

## 0.41.4

### Patch Changes

- @cotal-ai/core@0.41.4
- @cotal-ai/workspace@0.41.4
- @cotal-ai/lang@0.41.4

## 0.41.3

### Patch Changes

- Updated dependencies [436f7d4]
  - @cotal-ai/core@0.41.3
  - @cotal-ai/workspace@0.41.3
  - @cotal-ai/lang@0.41.3

## 0.41.2

### Patch Changes

- @cotal-ai/core@0.41.2
- @cotal-ai/workspace@0.41.2
- @cotal-ai/lang@0.41.2

## 0.41.1

### Patch Changes

- @cotal-ai/core@0.41.1
- @cotal-ai/workspace@0.41.1
- @cotal-ai/lang@0.41.1

## 0.41.0

### Patch Changes

- Updated dependencies [de258fb]
- Updated dependencies [42d80da]
- Updated dependencies [bac1e00]
- Updated dependencies [5ec7feb]
  - @cotal-ai/core@0.41.0
  - @cotal-ai/lang@0.41.0
  - @cotal-ai/workspace@0.41.0

## 0.40.0

### Patch Changes

- @cotal-ai/core@0.40.0
- @cotal-ai/workspace@0.40.0
- @cotal-ai/lang@0.40.0

## 0.39.1

### Patch Changes

- @cotal-ai/core@0.39.1
- @cotal-ai/workspace@0.39.1
- @cotal-ai/lang@0.39.1

## 0.39.0

### Minor Changes

- 2277e28: A capability refusal is durable and retryable. A handler that cannot perform an effect on its host
  throws the new `EffectRefused`; the interpreter settles the entry with the new status `refused`
  under the handler's code (L5016 for the mesh handler's `NotYetDurable`, which now extends it) and
  unwinds the run with the uncatchable `RunHeld` (L5025). The driver grades the run `released`, and a
  resume on a capable host finds the new `refused` lookup verdict and performs the step live, so a
  run started before the durable-action surface lands heals the day it does. Previously the refusal
  settled `failed` and a resume replayed the failure forever.

  Two concurrent `turn`s on one agent handle are serialized at the dispatch seam both engines share:
  the second begins when the first settles, in dispatch order. Turns on different handles are
  unaffected.

  A fork's child records its lineage: the run record's spec gains `forkedFrom` (`{ run, step }`,
  absent on runs started fresh), `commitFork` writes it with the spec, and `ForkCommitResult.
lineageRecorded` is now true.

  Spec: §6.5 (turn serialization), §9.2 (six uncatchables), §10.1/§10.7 (the `refused` status and
  verdict), §11.1, §11.3, Appendix A (+L5025), and SPEC.md §14.3 (`forkedFrom`).

- 43e1f7d: Simulator fidelity, ask schema enforcement, journal result bound, and the scope release law.

  The simulator is now discrete-event: timed effects park at their wake times and are delivered in
  wake order on one virtual clock, so concurrent branches accumulate the durations they wrote and a
  simulated race is decided by the same rule as a live handler (least recorded clock, ties by
  declaration order) instead of by the order effects were asked.

  The reference simulator enforces the ask schema shorthand (spec §6.5): a schema it cannot read is
  refused with the new L4022 rather than skipped, a non-conforming reply consumes one attempt, and
  exhausted attempts report L4006.

  A journal can be constructed with a result bound (`JournalInit.resultBytes`, plumbed through
  `DriveRequest.resultBytes`); a settled ok result over it is refused ahead of the settling append
  with L5006, which leaves the reserved list.

  A host release or refused append inside a parallel, race, fanOut or conclave no longer cancels
  sibling branches or settles their in-flight entries cancelled: the unwind propagates bare, the
  scope settles nothing, and a resume picks the run up exactly where the journal says it stopped.
  The old behavior permanently poisoned any run a driver stopped while an effect was in flight
  inside a scope.

- 34ff272: `cotal run`, the workflow-run operator surface, self-registered by `@cotal-ai/runtime` and composed
  into the `cotal` binary: `start --file <program>` drives a new run on the mesh handler, `resume
<runId> --file <program>` takes an existing run over and drives it to quiescence, `ps` lists an
  endpoint's run records (state, holder, journal high-water, fork lineage), `journal <runId>` prints
  the durable step journal, and `answer <runId> <stepKey> --by <who> [--value <json>]` resolves an
  open checkpoint through the run driver, presenting as the arming holder read back from the
  checkpoint record (resume is holder-bound). One raw connection per invocation against the resolved
  mesh target; the journal's result bound is taken from the broker's own max_payload.

  `docs/workflows.md` gains an "Operating a run" section, the connector docs bundle carries it, and
  every connector folds a workflow steer (`WORKFLOW_STEER`) into its agent instructions beside the
  mesh-first steer, so agents reach for a durable journalled run instead of improvising long
  coordination loops in their own context.

### Patch Changes

- Updated dependencies [2277e28]
- Updated dependencies [43e1f7d]
  - @cotal-ai/lang@0.39.0
  - @cotal-ai/core@0.39.0
  - @cotal-ai/workspace@0.39.0

## 0.38.0

### Patch Changes

- @cotal-ai/core@0.38.0
- @cotal-ai/lang@0.38.0

## 0.37.0

### Minor Changes

- 00ac9d9: manager: refuse a manager-role spawn of a persona without the spawn capability. A persona defined over the wire (`cotal_persona`) carries no `capabilities:` line (the write path is content-only by design), and `cotal_spawn` takes a free-form `role`, so a wire-defined persona could be spawned with `role: "manager"` and join presenting as a manager whose credential cannot reach the control plane, silently, until the seat first tried to seat a worker (issue #966). The manager now refuses that spawn at accept, before any provisioning, naming the remediation for both authors: an operator adds `capabilities: [spawn]` to the persona file; a peer-defined persona cannot declare capabilities and must ask an operator. The guard keys on the effective role (a spawn-time role override wins over the file's, mirroring existing precedence) and leaves every non-manager spawn untouched. `cotal_spawn`'s `role` argument documents the requirement. Capabilities remain non-declarable over the wire: the closed `define-persona` input schema is unchanged and still guarded by `smoke:persona-input-closed`.

### Patch Changes

- Updated dependencies [e5e68ed]
- Updated dependencies [c31de91]
- Updated dependencies [d4779db]
- Updated dependencies [6926b34]
- Updated dependencies [d2c0fd3]
- Updated dependencies [7e45495]
- Updated dependencies [135ddaf]
- Updated dependencies [e703873]
- Updated dependencies [6c1cefe]
- Updated dependencies [00ac9d9]
- Updated dependencies [b20644b]
- Updated dependencies [74c9a1b]
- Updated dependencies [bfd650c]
- Updated dependencies [e6c6947]
- Updated dependencies [b36bf50]
- Updated dependencies [3cc980d]
- Updated dependencies [0098000]
- Updated dependencies [d94b617]
- Updated dependencies [eb3b429]
- Updated dependencies [17046ac]
- Updated dependencies [b7b932e]
- Updated dependencies [8eff985]
- Updated dependencies [b88edd9]
- Updated dependencies [063151b]
  - @cotal-ai/core@0.37.0
  - @cotal-ai/lang@0.37.0

## 0.36.0

### Patch Changes

- Updated dependencies [7c5995b]
  - @cotal-ai/core@0.36.0
  - @cotal-ai/lang@0.36.0

## 0.35.0

### Patch Changes

- @cotal-ai/core@0.35.0
- @cotal-ai/lang@0.35.0

## 0.34.0

### Patch Changes

- Updated dependencies [22c3182]
  - @cotal-ai/core@0.34.0
  - @cotal-ai/lang@0.34.0

## 0.33.9

### Patch Changes

- @cotal-ai/core@0.33.9
- @cotal-ai/lang@0.33.9

## 0.33.8

### Patch Changes

- @cotal-ai/core@0.33.8
- @cotal-ai/lang@0.33.8

## 0.33.7

### Patch Changes

- Updated dependencies [576ac7d]
  - @cotal-ai/core@0.33.7
  - @cotal-ai/lang@0.33.7

## 0.33.6

### Patch Changes

- @cotal-ai/core@0.33.6
- @cotal-ai/lang@0.33.6

## 0.33.5

### Patch Changes

- @cotal-ai/core@0.33.5
- @cotal-ai/lang@0.33.5

## 0.33.4

### Patch Changes

- Updated dependencies [1858932]
  - @cotal-ai/core@0.33.4
  - @cotal-ai/lang@0.33.4

## 0.33.3

### Patch Changes

- @cotal-ai/core@0.33.3
- @cotal-ai/lang@0.33.3

## 0.33.2

### Patch Changes

- Updated dependencies [ffdde4d]
  - @cotal-ai/core@0.33.2
  - @cotal-ai/lang@0.33.2

## 0.33.1

### Patch Changes

- @cotal-ai/core@0.33.1
- @cotal-ai/lang@0.33.1

## 0.33.0

### Patch Changes

- Updated dependencies [ba74c84]
  - @cotal-ai/core@0.33.0
  - @cotal-ai/lang@0.33.0

## 0.32.0

### Patch Changes

- @cotal-ai/core@0.32.0
- @cotal-ai/lang@0.32.0

## 0.31.0

### Patch Changes

- Updated dependencies [4ef59c3]
  - @cotal-ai/core@0.31.0
  - @cotal-ai/lang@0.31.0

## 0.30.2

### Patch Changes

- @cotal-ai/core@0.30.2
- @cotal-ai/lang@0.30.2

## 0.30.1

### Patch Changes

- Updated dependencies [aea08f9]
  - @cotal-ai/core@0.30.1
  - @cotal-ai/lang@0.30.1

## 0.30.0

### Patch Changes

- Updated dependencies [0e673ff]
- Updated dependencies [569f4d3]
- Updated dependencies [b282f70]
- Updated dependencies [0323f5b]
- Updated dependencies [ef01887]
- Updated dependencies [196dddb]
  - @cotal-ai/core@0.30.0
  - @cotal-ai/lang@0.30.0

## 0.29.2

### Patch Changes

- Updated dependencies [8531c13]
  - @cotal-ai/core@0.29.2
  - @cotal-ai/lang@0.29.2

## 0.29.1

### Patch Changes

- @cotal-ai/core@0.29.1
- @cotal-ai/lang@0.29.1

## 0.29.0

### Patch Changes

- Updated dependencies [1f025c3]
  - @cotal-ai/core@0.29.0
  - @cotal-ai/lang@0.29.0

## 0.28.2

### Patch Changes

- Updated dependencies [53f66c2]
  - @cotal-ai/core@0.28.2
  - @cotal-ai/lang@0.28.2

## 0.28.1

### Patch Changes

- Updated dependencies [2a383fe]
  - @cotal-ai/core@0.28.1
  - @cotal-ai/lang@0.28.1

## 0.28.0

### Patch Changes

- Updated dependencies [09b6a3b]
- Updated dependencies [9216d21]
- Updated dependencies [86f6b10]
- Updated dependencies [a84cb62]
- Updated dependencies [e377c7b]
- Updated dependencies [44738b2]
  - @cotal-ai/core@0.28.0
  - @cotal-ai/lang@0.28.0

## 0.27.0

### Patch Changes

- @cotal-ai/core@0.27.0
- @cotal-ai/lang@0.27.0

## 0.26.0

### Patch Changes

- @cotal-ai/core@0.26.0
- @cotal-ai/lang@0.26.0

## 0.25.0

### Minor Changes

- 0471af2: The driver hosts the version-2 compiled engine: a fresh run is stamped language version 2 and executes on the engine in its own locked-down worker thread, while every version-1 record keeps replaying on the tree-walker and a record whose version the build does not serve keeps refusing by name (L5023). The engine gains a bridged handler route for hosts whose effect handler is a live object: the handler and the durable journal store stay in the host process, and the worker forwards the effect seam over a message port, so effects stay durable pending-before-effect and no socket or credential enters the isolate holding the program. Failures cross the thread boundary whole: an EffectError keeps its code, kind and detail, a release keeps its reason, and a lost journal is regraded as the class the driver's outcome contract names. A race loser's cancellation crosses the bridge and fires the host handler's signal while the effect is still in flight (a cancel aimed at an effect that already answered does not cross, which is the only time a handler could not act on one anyway). The driver also refuses a malformed run record by its own name: a `languageVersion` that is not a string is released as malformed before the engine table is consulted, instead of being misread as an unserved version. A stop check that throws inside the host's poll is re-raised as the run's fault on the caller's stack rather than escaping as an uncaught exception.
- dbeec0f: The language version belongs to the engine that runs a program, and a build declares which engines it hosts.

  There are two engines and now two versions: the tree-walker is language version `1` and stays the
  replay engine for every run recorded under it, and the compiled engine is version `2`, a different
  language rather than a faster one, since `log` is data there and refuses code, and a step is a
  transformed-site hit rather than a walker dispatch. `resolvePins` and `bindPins` take the version as
  an argument, so each engine stamps its own and compares against its own; `WALKER_LANGUAGE_VERSION`
  and `ENGINE_LANGUAGE_VERSION` are exported beside `LANGUAGE_VERSION`, which is an alias for the
  current language, the engine's.

  Bumping one shared constant was measured and is not available: the walker would stamp 2 and compare
  1, and every walker fresh-run-then-resume round trip fails. Leaving it at 1 while the engine speaks
  2 fails the other way, on records already written. Each engine stamping and comparing its own breaks
  neither.

  The run driver now holds a table of the versions this build hosts, ordered by declared precedence
  rather than by a string sort. A fresh run is stamped with the version of the engine that will
  actually execute it, and a record whose version no engine here serves is released by name with the new **L5023**,
  naming both the version it met and the set this build serves, with the run left untouched: nothing
  activated and nothing appended. It is released rather than failed or thrown, because a build that
  cannot host a language has observed nothing about the program.

  Migration: `resolvePins(options, now)` and `bindPins(recorded, options)` now require a third
  argument, the calling engine's version. Callers inside this repo pass their own; an external caller
  passes `WALKER_LANGUAGE_VERSION` to keep today's behaviour. Records do not cross between versions in
  either direction, which was already true and is now enforced by the engine that meets them.

### Patch Changes

- Updated dependencies [636b4b8]
- Updated dependencies [c83e600]
- Updated dependencies [b501ec5]
- Updated dependencies [a087c2b]
- Updated dependencies [0471af2]
- Updated dependencies [dbeec0f]
- Updated dependencies [d3553be]
- Updated dependencies [dc34423]
- Updated dependencies [0b602e4]
- Updated dependencies [34caaf4]
- Updated dependencies [445e110]
- Updated dependencies [8e38835]
- Updated dependencies [6959679]
  - @cotal-ai/core@0.25.0
  - @cotal-ai/lang@0.25.0

## 0.24.0

### Minor Changes

- b7cc4fa: Host a cotal-lang run on the mesh.

  `@cotal-ai/lang` gains the durability the language rested on but did not have: run pins with a
  run clock, scope journal entries that record a race's winner and its losers so a replay resolves
  the same arm, a refusal when a resume is handed a journal without the pins that decide it, and an
  effect ceiling read from the pins rather than a default.

  `@cotal-ai/core` gains the step journal's storage plane, the run record and its lease, the
  checkpoint answer record, and the notice and migration records.

  `@cotal-ai/runtime` is new: the mesh handler that performs a program's effects on the real planes
  (durable pauses on the checkpoint plane, event awaits over durable consumers, notices), the
  `RunDriver` the manager daemon hosts, journal-replay resume, migration onto edited source, and a
  fork that redoes work under a new run id. Effects that need durable actions refuse through one
  named seam rather than pretending to succeed.

### Patch Changes

- Updated dependencies [9939dcc]
- Updated dependencies [b7cc4fa]
  - @cotal-ai/lang@0.24.0
  - @cotal-ai/core@0.24.0
