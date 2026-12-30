---
"@cotal-ai/manager": patch
"@cotal-ai/cli": patch
---

An agent started with `--opt` can sleep, and so it no longer holds back an update. It comes back with the same options, after a sleep, after a crash and under the Manager's next process. The Manager keeps the option values in the secret store of its computer until the agent is removed. The agent's record, answers and logs name the options without their values. A wake is refused when a value is missing there or was changed, and it runs the checks of a first start on the options again. An agent whose values were not kept, such as one that an earlier version started, still can't sleep. The refusal now says so before anything is stopped, also with `--now`. An update from a version that did not keep the values names such an agent and ends, and does not wait for it.
