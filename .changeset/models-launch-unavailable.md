---
"@cotal-ai/manager": minor
"@cotal-ai/core": minor
---

The Manager's `models` reply says why an application cannot start: a catalog row carries `launchUnavailable`, the reason a spawn on that application is refused before launch, and still lists its models. The reason is the connector's `launchUnavailable` answer for a launch in the Manager's workspace, or the text that check threw, the same check a spawn runs. This changes the Manager contract to revision 66.
