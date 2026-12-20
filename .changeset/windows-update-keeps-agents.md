---
"cotal-ai": minor
---

A Windows setup update can now keep running agents going instead of refusing while they run.

When live seats refuse a full stop, setup sends the new `daemon-retain-stop` request. The service checks that its hosted Managers can be adopted by the next service, holds that handoff on the setup connection for up to 120 seconds, and on a commit from the same connection checks again and closes with the Managers still running. Any refusal leaves the service running and nothing falls back to a full stop. A service that cannot keep the agents, including a release without the request, makes setup report code 20 with outcome `agents-not-kept`, change nothing, and offer Retry; the app says the update couldn't keep the running agents going.
