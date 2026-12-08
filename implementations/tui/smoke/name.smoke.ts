import assert from "node:assert/strict"
import type { Mesh, Presence } from "../src/live.js"
import { conversationRecipient, overview, STATUS, treeItems, tuiName } from "../src/screen.js"

for (const name of [" ", "", "\n", " \n\t"]) {
  assert.equal(tuiName(name, "local.blank"), "local.blank", JSON.stringify(name))
  assert.equal(tuiName(name, "local.blank").includes("\n"), false)
}
assert.equal(tuiName("ada", "local.ada"), "ada")
assert.equal(tuiName(undefined, "local.blank"), "local.blank")

const mesh = {
  agents: [{ card: { id: "local.blank", name: " \n", kind: "agent" }, status: "idle", ts: 1 }],
  endpoints: [],
} as never
const recipient = conversationRecipient({ kind: "peer", id: "local.blank" }, mesh)
assert.equal(recipient?.kind, "peer")
if (recipient?.kind === "peer") assert.equal(recipient.name, "local.blank")
const named = conversationRecipient({ kind: "peer", id: "local.ada" }, {
  agents: [{ card: { id: "local.ada", name: "ada", kind: "agent" }, status: "idle", ts: 1 }],
  endpoints: [],
} as never)
if (named?.kind === "peer") assert.equal(named.name, "ada")

const sleeper: Presence = { card: { id: "local.sleeper", name: "sleeper", kind: "agent" }, status: "asleep", ts: 1000 }
const awake: Presence = { card: { id: "local.awake", name: "awake", kind: "agent" }, status: "idle", ts: 1001 }
const roster: Mesh = {
  agents: [awake, sleeper], endpoints: [], channels: [], feed: [], membership: {},
  rates: { msgsPerSec: 0, activity: [] }, status: { connected: true, space: "test", dmVisible: false },
  signals: { counts: { working: 0, waiting: 0, idle: 1, asleep: 1, offline: 0 }, waiting: [], dms: [] },
  nameOf: (id) => id,
}
const items = treeItems([], { phase: "live", space: "test", server: "nats://127.0.0.1:4222", mesh: roster }, {})
assert.deepEqual(items.find((item) => item.kind === "header" && item.title === "AGENTS"),
  { kind: "header", title: "AGENTS", right: "1/2" })
const sleepingRow = items.find((item) => item.kind === "peer" && item.presence.card.id === sleeper.card.id)
assert.equal(sleepingRow?.kind === "peer" ? STATUS[sleepingRow.presence.status].mark : undefined, "☾")
const details = overview({ ...sleeper, runtime: { id: "process", startedAt: 1000, source: "endpoint-process" } },
  2000, { phase: "loading" })
assert.equal(details.find(({ label }) => label === "status")?.value, "☾ asleep")
assert.equal(details.find(({ label }) => label === "uptime")?.value, "not reported")

console.log("tui name and presence screen smoke: all assertions passed")
