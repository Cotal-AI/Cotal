import test from "node:test";
import assert from "node:assert/strict";
import { agentInventory, applicationName, runningAgentNamesInSpaces, runningFor, shownAgentName, splitPath } from "../src/agents.ts";
const agent: { name: string; application: string; cwd: string; startedAt: string; state: string; model?: string } = { name: "writer", application: "codex", cwd: "/projects/cotal", startedAt: "2026-11-11T20:00:00.000Z", state: "running" };
const read = (space: string, agents = [agent]) => ({ space, state: "read", agents });
test("none and unavailable are distinct", () => {
  assert.deepEqual(agentInventory({ agents: [] }), { agents: [], unreadable: [], starting: [], available: true });
  assert.equal(agentInventory({}).available, false);
});
test("one records public application and pinned model", () => {
  const result = agentInventory({ agents: [read("team", [{ ...agent, model: "model-pin" }])] });
  assert.equal(result.agents[0]?.application, "Codex");
  assert.equal(result.agents[0]?.model, "model-pin");
});
test("an agent that runs without a terminal is marked, and nothing else is", () => {
  const result = agentInventory({ agents: [{ space: "team", state: "read", agents: [{ ...agent, name: "a", terminal: false }, { ...agent, name: "b" }] }] });
  assert.deepEqual(result.agents.map(row => "terminal" in row ? row.terminal : "opens"), [false, "opens"]);
  assert.throws(() => agentInventory({ agents: [{ space: "team", state: "read", agents: [{ ...agent, terminal: "no" }] }] }), /Unsupported agent inventory/);
});
test("many and several spaces keep deterministic ordering", () => {
  const result = agentInventory({ agents: [read("z"), read("a", Array.from({ length: 80 }, (_, i) => ({ ...agent, name: `agent-${i}` })))] });
  assert.equal(result.agents.length, 81);
  assert.equal(result.agents[0]?.space, "a");
});
test("could not read remains explicit beside successful spaces", () => {
  const result = agentInventory({ agents: [read("team"), { space: "offline", state: "unreadable" }] });
  assert.deepEqual(result.unreadable, ["offline"]);
  assert.equal(result.agents.length, 1);
});
test("elapsed time does not invent negative runtime", () => {
  const start = Date.parse(agent.startedAt);
  assert.equal(runningFor(agent.startedAt, start - 1), "Just started");
  assert.equal(runningFor(agent.startedAt, start + 65 * 60_000), "1h 5m");
});
test("running agent names ignore exited agents and refuse partial inventory", () => {
  assert.equal(applicationName("claude"), "Claude Code");
  assert.equal(applicationName("codex"), "Codex");
  assert.equal(applicationName("constructor"), "constructor");
  assert.equal(runningAgentNamesInSpaces({}), undefined);
  assert.equal(runningAgentNamesInSpaces({ agents: [read("team"), { space: "other", state: "unreadable" }] }), undefined);
  const status = {
    agents: [
      read("team", [agent, { ...agent, name: "done", state: "exited" }]),
      read("other", [{ ...agent, name: "reviewer", application: "claude" }]),
    ],
  };
  const all = runningAgentNamesInSpaces(status);
  assert.equal(all?.length, 2);
  assert.deepEqual(all, ["reviewer (Claude Code)", "writer (Codex)"]);
});

const startingRow = (space: string) => ({ space, state: "unreadable", starting: true });

test("the inventory names the spaces whose agent host is starting beside the ones it could not read", () => {
  const result = agentInventory({ agents: [read("team"), startingRow("slow"), { space: "offline", state: "unreadable" }] });
  assert.deepEqual(result.unreadable, ["slow", "offline"], "a starting host is still not a read, so nothing claims a total");
  assert.deepEqual(result.starting, ["slow"]);
  assert.deepEqual(agentInventory({ agents: [{ space: "x", state: "unreadable", starting: "yes" }] }).starting, [], "only starting: true counts");
});

test("a blank name is said to be missing, and a long folder keeps the part that tells two agents apart", () => {
  assert.deepEqual([shownAgentName(" "), shownAgentName(" a")], ["(unnamed)", " a"]);
  assert.deepEqual(splitPath("/Users/ada/projects/storefront"), ["/Users/ada/projects", "/storefront"]);
  assert.deepEqual(splitPath("C:\\work\\storefront\\"), ["C:\\work", "\\storefront\\"]);
  assert.deepEqual(splitPath("storefront"), ["", "storefront"]);
});

test("a list that is too long names its space apart from one that could not be read", () => {
  assert.deepEqual(agentInventory({ agents: [{ space: "big", state: "unreadable", reason: "list-too-long" }, { space: "off", state: "unreadable" }] }).tooLong, ["big"]);
});
