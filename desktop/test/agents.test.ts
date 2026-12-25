import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const { JSDOM } = createRequire(import.meta.url)("jsdom");
import { agentInventory, applicationName, renderAgents, runningAgentNamesInSpaces, runningFor, shortFolder, shownAgentName } from "../src/agents.js";
const agent: { name: string; application: string; cwd: string; startedAt: string; state: string; model?: string } = { name: "writer", application: "codex", cwd: "/projects/cotal", startedAt: "2026-11-11T20:00:00.000Z", state: "running" };
const read = (space: string, agents = [agent]) => ({ space, state: "read", agents });
test("none and unavailable are distinct", () => {
  assert.deepEqual(agentInventory({ agents: [] }), { agents: [], unreadable: [], starting: [], available: true });
  assert.equal(agentInventory({}).available, false);
});
for (const mode of ["per-space", "account"]) {
  test(`${mode} mode respects the meaning of undesired spaces in the agent list`, () => {
    const dom = new JSDOM('<section class="connection-card"><section id="running-agents"><h2 id="agents-heading"></h2><p id="agents-empty"></p><p id="agents-unavailable"></p><ul id="agent-list"></ul></section></section>');
    const prior = globalThis.document;
    globalThis.document = dom.window.document;
    try {
      const root = dom.window.document.getElementById("running-agents")!;
      renderAgents({ account: { mode, hostSupport: mode === "account" ? "supported" : "unsupported", spaces: [{ space: "team", desired: false, observed: "connected" }] }, agents: [read("team")] }, root);
      assert.equal(root.querySelectorAll(".agent-row").length, mode === "account" ? 0 : 1);
      assert.equal(root.querySelector(".agent-count")?.textContent, mode === "account" ? "(0)" : "(1)");
    } finally { globalThis.document = prior; dom.window.close(); }
  });
}
test("refresh keeps row nodes and unknown reads never claim a zero count", () => {
  const dom = new JSDOM('<section class="connection-card"><section id="running-agents"><h2 id="agents-heading"></h2><p id="agents-empty"></p><p id="agents-unavailable"></p><ul id="agent-list"></ul></section></section>');
  const prior = globalThis.document;
  globalThis.document = dom.window.document;
  try {
    const root = dom.window.document.getElementById("running-agents")!;
    const status = { agents: [read("team", [{ ...agent, model: "private-model-pin" }])] };
    renderAgents(status, root);
    const row = root.querySelector("li")!;
    renderAgents(status, root);
    assert.equal(root.querySelector("li"), row);
    assert.ok(row.getAttribute("aria-label")?.includes("private-model-pin"));
    assert.equal(row.querySelector(".agent-meta")?.textContent, "Codex · private-model-pin");
    assert.equal(root.querySelector(".agent-folder")?.getAttribute("aria-label"), agent.cwd);
    assert.equal(root.querySelector(".agent-folder")?.getAttribute("title"), agent.cwd);
    assert.equal(root.querySelector(".agent-path")?.textContent, agent.cwd);
    assert.equal(root.querySelector(".agent-space")?.textContent, "· team");
    renderAgents({ agents: [{ space: "team", state: "unreadable" }, ...status.agents] }, root);
    assert.match(root.querySelector(".agent-count")!.textContent!, /could not read/);
  } finally { globalThis.document = prior; dom.window.close(); }
});
test("the folder line keeps the last segment apart from the head that is cut first", () => {
  const dom = new JSDOM('<section class="connection-card"><section id="running-agents"><h2 id="agents-heading"></h2><p id="agents-empty"></p><p id="agents-unavailable"></p><ul id="agent-list"></ul></section></section>');
  const prior = globalThis.document;
  globalThis.document = dom.window.document;
  try {
    const root = dom.window.document.getElementById("running-agents")!;
    for (const [cwd, head, tail] of [["/projects/cotal", "/projects", "/cotal"], ["/cotal", "", "/cotal"], ["/projects/cotal/", "/projects", "/cotal/"], ["C:\\work\\cotal", "C:\\work", "\\cotal"], ["/", "", "/"]]) {
      renderAgents({ agents: [read("team", [{ ...agent, cwd }])] }, root);
      const pieces = [".agent-path-head", ".agent-path-tail"].map(selector => root.querySelector(selector)!);
      assert.deepEqual(pieces.map(piece => piece.textContent), [head, tail], cwd);
      assert.equal(`${pieces[0]!.textContent}${pieces[1]!.textContent}`, cwd);
      assert.deepEqual(pieces.map(piece => piece.getAttribute("title")), [head, tail], cwd);
      assert.equal(root.querySelector(".agent-folder")?.getAttribute("aria-label"), cwd);
      assert.equal(root.querySelector(".agent-folder")?.getAttribute("title"), cwd);
    }
  } finally { globalThis.document = prior; dom.window.close(); }
});
test("an agent without a terminal offers Stop and no terminal, beside one that has one", () => {
  const dom = new JSDOM('<section class="connection-card"><section id="running-agents"><h2 id="agents-heading"></h2><p id="agents-empty"></p><p id="agents-unavailable"></p><ul id="agent-list"></ul></section></section>');
  const prior = globalThis.document;
  globalThis.document = dom.window.document;
  try {
    const root = dom.window.document.getElementById("running-agents")!;
    const rows = [{ ...agent, lifecycleUid: "a" }, { ...agent, name: "quiet", lifecycleUid: "b", terminal: false }];
    renderAgents({ agentTerminal: true, agents: [{ space: "team", state: "read", agents: rows }] }, root, { pending: new Map(), act: () => {} });
    const offered = [...root.querySelectorAll(".agent-row")].map(row => [...row.querySelectorAll("button")].filter(button => !button.hidden).map(button => button.getAttribute("aria-label")));
    assert.deepEqual(offered.sort((a, b) => a.length - b.length), [["Stop quiet"], ["Stop writer", "Open in Terminal writer"]]);
  } finally { globalThis.document = prior; dom.window.close(); }
  assert.throws(() => agentInventory({ agents: [{ space: "team", state: "read", agents: [{ ...agent, terminal: "false" }] }] }), /Unsupported agent inventory/);
});
test("one records public application and pinned model", () => {
  const result = agentInventory({ agents: [read("team", [{ ...agent, model: "model-pin" }])] });
  assert.equal(result.agents[0]?.application, "Codex");
  assert.equal(result.agents[0]?.model, "model-pin");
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
test("long names and paths retain full originals", () => {
  const path = `/projects/${"long-folder/".repeat(20)}work`;
  const name = "long-name".repeat(14);
  const result = agentInventory({ agents: [read("team", [{ ...agent, name, cwd: path }])] });
  assert.equal(result.agents[0]?.name, name);
  assert.equal(result.agents[0]?.cwd, path);
  assert.ok(shortFolder(path).length <= 42);
  assert.ok(shortFolder(path).endsWith("work"));
});
test("elapsed time does not invent negative runtime", () => {
  const start = Date.parse(agent.startedAt);
  assert.equal(runningFor(agent.startedAt, start - 1), "Just started");
  assert.equal(runningFor(agent.startedAt, start + 65 * 60_000), "1h 5m");
});
test("a blank agent name is unnamed and a name with a character stays", () => {
  assert.equal(shownAgentName(" "), "(unnamed)");
  assert.equal(shownAgentName(""), "(unnamed)");
  assert.equal(shownAgentName("\n"), "(unnamed)");
  assert.equal(shownAgentName(" ada"), " ada");
  const dom = new JSDOM('<section class="connection-card"><section id="running-agents"><h2 id="agents-heading"></h2><p id="agents-empty"></p><p id="agents-unavailable"></p><ul id="agent-list"></ul></section></section>');
  const prior = globalThis.document;
  globalThis.document = dom.window.document;
  try {
    const root = dom.window.document.getElementById("running-agents")!;
    renderAgents({ agents: [read("team", [{ ...agent, name: " " }])] }, root);
    assert.equal(root.querySelector(".agent-name")?.textContent, "(unnamed)");
    assert.equal(root.querySelector(".agent-name")?.getAttribute("aria-label"), "(unnamed)");
    assert.equal(root.querySelector("li")?.getAttribute("aria-label")?.startsWith("(unnamed) ·"), true);
  } finally { globalThis.document = prior; dom.window.close(); }
  const kept = new JSDOM('<section class="connection-card"><section id="running-agents"><h2 id="agents-heading"></h2><p id="agents-empty"></p><p id="agents-unavailable"></p><ul id="agent-list"></ul></section></section>');
  const keptDocument = globalThis.document;
  globalThis.document = kept.window.document;
  try {
    const root = kept.window.document.getElementById("running-agents")!;
    renderAgents({ agents: [read("team", [{ ...agent, name: " ada" }])] }, root);
    assert.equal(root.querySelector(".agent-name")?.textContent, " ada");
  } finally { globalThis.document = keptDocument; kept.window.close(); }
});
test("exited agents render with Exited status in the agent row", () => {
  const dom = new JSDOM('<section class="connection-card"><section id="running-agents"><h2 id="agents-heading"></h2><p id="agents-empty"></p><p id="agents-unavailable"></p><ul id="agent-list"></ul></section></section>');
  const prior = globalThis.document;
  globalThis.document = dom.window.document;
  try {
    const root = dom.window.document.getElementById("running-agents")!;
    renderAgents({ agents: [read("team", [{ ...agent, state: "exited" }])] }, root);
    assert.equal(root.querySelector(".agent-time")?.textContent, "Exited");
  } finally { globalThis.document = prior; dom.window.close(); }
});
test("running agent names ignore exited agents and refuse partial inventory", () => {
  assert.equal(applicationName("claude"), "Claude Code");
  assert.equal(applicationName("codex"), "Codex");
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

const mount = () => {
  const dom = new JSDOM('<section class="connection-card"><section id="running-agents"><h2 id="agents-heading"></h2><p id="agents-empty"></p><p id="agents-unavailable"></p><ul id="agent-list"></ul></section></section>');
  const prior = globalThis.document;
  globalThis.document = dom.window.document;
  return { root: globalThis.document.getElementById("running-agents")!, done: () => { globalThis.document = prior; dom.window.close(); } };
};
const startingRow = (space: string) => ({ space, state: "unreadable", starting: true });

test("a long list names its limit and leaves Stop on the next space's agent", () => {
  const { root, done } = mount();
  const calls: string[] = [];
  const writer = { ...agent, lifecycleUid: "uid_writer" };
  const status = { agents: [{ space: "large", state: "unreadable", reason: "list-too-long" }, read("small", [writer])] };
  try {
    renderAgents(status, root, { pending: new Map(), act: (_key, row, op) => calls.push(`${row.space}:${op}`) });
    assert.equal(root.querySelector("#agents-unavailable")?.textContent, "The agent list for large is too long to show.");
    assert.equal(root.querySelector(".agent-count")?.textContent, "(1 shown)");
    assert.equal(runningAgentNamesInSpaces(status), undefined, "a bounded list is still incomplete for whole-computer actions");
    const stop = root.querySelector<HTMLButtonElement>('[data-op="agent-stop"]');
    assert.ok(stop && !stop.hidden && !stop.disabled);
    stop.click();
    assert.deepEqual(calls, ["small:agent-stop"]);
  } finally { done(); }
});

test("a host that never started does not count as an unread agent list", () => {
  const { root, done } = mount();
  try {
    renderAgents({ agents: [read("not-started", []), { space: "unanswered", state: "unreadable" }] }, root);
    assert.equal(root.querySelector("#agents-unavailable")?.textContent, "Could not read agents in unanswered.");
    assert.equal(root.querySelector(".agent-count")?.textContent, "(could not read)");
  } finally { done(); }
});

test("the inventory names the spaces whose agent host is starting beside the ones it could not read", () => {
  const result = agentInventory({ agents: [read("team"), startingRow("slow"), { space: "offline", state: "unreadable" }] });
  assert.deepEqual(result.unreadable, ["slow", "offline"], "a starting host is still not a read, so nothing claims a total");
  assert.deepEqual(result.starting, ["slow"]);
  assert.deepEqual(agentInventory({ agents: [{ space: "x", state: "unreadable", starting: "yes" }] }).starting, [], "only starting: true counts");
});

test("a space whose agent host is starting is told apart from one that did not answer, and never claims a zero count", () => {
  // Each status renders into its own list: a second render that drops a row takes the animated removal path.
  const shown = (agents: unknown[]) => {
    const view = mount();
    try {
      renderAgents({ agents }, view.root);
      const note = view.root.querySelector<HTMLElement>("#agents-unavailable")!;
      return { heading: view.root.querySelector(".agent-count")!.textContent!, noteHidden: note.hidden, note: note.textContent!, emptyHidden: view.root.querySelector<HTMLElement>("#agents-empty")!.hidden };
    } finally { view.done(); }
  };
  const two = shown([read("team", [agent, { ...agent, name: "second" }]), startingRow("slow")]);
  assert.equal(two.heading, "(2 so far)");
  assert.equal(two.noteHidden, false);
  assert.equal(two.note, "Agents in slow show here once it has started.");
  const none = shown([startingRow("slow")]);
  assert.equal(none.heading, "(none so far)", "agents started before the host stopped may still be running");
  assert.equal(none.emptyHidden, true, "no 'no agents' claim while a space is starting");
  const unanswered = shown([read("team"), startingRow("slow"), { space: "offline", state: "unreadable" }]);
  assert.match(unanswered.heading, /could not read/, "a running host that did not answer keeps the could-not-read count");
  assert.match(unanswered.note, /Could not read agents in offline\./);
  assert.match(unanswered.note, /Agents in slow show here once it has started\./);
  const plain = shown([read("team")]);
  assert.equal(plain.heading, "(1)", "once every space was read the count is the plain number");
  assert.equal(plain.noteHidden, true);
});
