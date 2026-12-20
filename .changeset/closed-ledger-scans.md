---
"@cotal-ai/auth": patch
---

The auth service's sealed ledger scanner can now read every root credential row of a space and every link journal of one agent ID. Each is one more closed read over the same frozen scanner, with its filter forced from a validated id, and nothing in a serving path calls either yet. A root row that carries service custody is returned in its own typed list and checked against its UID reservation, and a marker or a row that no parser takes refuses with `failed-precondition`.
