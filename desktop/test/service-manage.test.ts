import { test } from "node:test";
import assert from "node:assert/strict";
import { readPortrait, servicePortraitLine, serviceQuestion, serviceRuns, stoppedNotice, type ServiceAction, type ServiceLine, type ServicePortrait } from "../src/service-manage.ts";

const own = (over: Partial<ServicePortrait> = {}): ServicePortrait => ({ availability: "running", version: "0.185.3", kind: "app", own: true, agents: [], ...over });

const writer: ServiceLine = { id: "a", label: "writer (Claude Code)", kind: "agent" }, host: ServiceLine = { id: "h", label: "Acme's agent host", kind: "host" };
const UNREAD = "Cotal couldn\u2019t check which agents are running. Any that are will stop.", READING = "Checking which agents are running. Any that are will stop.";
const said = (what: ServiceAction, portrait: Partial<ServicePortrait> | undefined, looking = false) => serviceQuestion(what, portrait && own(portrait), looking).map(part => part.items ? [part.text, ...part.items] : [part.text]);

test("a question names what it stops, and says that conversation history can be lost", () => {
  assert.deepEqual(said("restart", { lines: [writer] }), [["Restarting can interrupt work in progress. Some agents may lose their conversation history. Affected agents:", writer.label]]);
  assert.deepEqual(said("restart", { lines: [host] }), [["These spaces are still connecting. They start over with the background service:", "Acme"]]);
  assert.deepEqual(said("restart", { lines: [host, writer] }), [["Restarting can interrupt work in progress. Some agents may lose their conversation history. Affected agents:", writer.label], ["These spaces are still connecting. They start over with the background service:", "Acme"]]);
  assert.deepEqual(said("stop", { lines: [writer] }), [["Stopping the background service can interrupt work in progress. Some agents may lose their conversation history. Affected agents:", writer.label]]);
  assert.deepEqual(said("stop", { lines: [host] }), [["These spaces are still connecting, and that stops:", "Acme"]]);
  assert.deepEqual(said("remove", { lines: [writer, host] }).slice(1), [["Your spaces may still list this computer."], ["Running now:", writer.label], ["Still connecting:", "Acme"]]);
  assert.deepEqual(serviceRuns(own({ lines: [host] })), [{ text: "Still connecting:", items: ["Acme"] }], "it doesn't say that no agents run while a space connects");
  assert.deepEqual(serviceRuns(own({ lines: [{ ...host, label: "'s agent host" }] })), [{ text: "Still connecting:", items: ["'s agent host"] }], "a space without a name still has a line of its own");
  assert.deepEqual(serviceRuns(own({ lines: [host], heldAgents: { state: "unknown" } })).at(-1), { text: "Cotal couldn\u2019t check whether other agents are running." });
  // The space's list went with its Manager, and one agent was counted by itself.
  assert.deepEqual([{ state: "known", count: 1 }, { state: "known", count: 0 }, { state: "unknown" }].map(heldAgents => serviceRuns(own({ lines: null, heldAgents } as Partial<ServicePortrait>)).map(part => part.text)), [
    ["1 agent is running, but Cotal isn\u2019t managing it right now.", "Cotal couldn\u2019t check whether other agents are running."],
    ["Cotal couldn\u2019t check which agents are running."], ["Cotal couldn\u2019t check which agents are running."],
  ]);
});

test("before a restart the agents that keep running are named as such, and only the others are warned about", () => {
  const warning = "Restarting can interrupt work in progress. Some agents may lose their conversation history. Affected agents:", keeps: ServiceLine = { id: "k", label: "reviewer in Acme", kind: "agent", keepsRunning: true };
  assert.deepEqual(said("restart", { lines: [keeps] }), [["These agents keep running:", keeps.label]]);
  assert.deepEqual(said("restart", { lines: [keeps, writer, host] }), [[warning, writer.label], ["These spaces are still connecting. They start over with the background service:", "Acme"], ["These agents keep running:", keeps.label]]);
  assert.deepEqual(said("stop", { lines: [keeps] }), [["Stopping the background service can interrupt work in progress. Some agents may lose their conversation history. Affected agents:", keeps.label]], "a stop ends them all");
  assert.deepEqual(said("remove", { lines: [keeps] }).at(-1), ["Running now:", keeps.label]);
  assert.deepEqual(serviceRuns(own({ lines: [keeps] })), [{ text: "Running now:", items: [keeps.label] }]);
  const read = (mark: unknown) => readPortrait({ availability: "running", identityKnown: true, own: true, kind: "app", version: "0.255.1", agents: [keeps.label], lines: [{ id: "k", label: keeps.label, kind: "agent", keepsRunning: mark }] }).lines;
  assert.deepEqual(read(true), [keeps]);
  assert.deepEqual(read("yes"), [{ id: "k", label: keeps.label, kind: "agent" }], "anything but a plain yes warns as before");
});

test("agents that could not be read are said for Stop, Restart and Remove alike, and never as none", () => {
  for (const what of ["stop", "restart", "remove"] as const) {
    assert.deepEqual(said(what, undefined).at(-1), [UNREAD], what);
    assert.deepEqual(said(what, { lines: null }).at(-1), [UNREAD], what);
    assert.deepEqual(said(what, { lines: [] }).at(-1), ["No agents are running."], what);
    assert.deepEqual(said(what, { lines: [writer] }, true).at(-1), [READING], `${what}: a list from before is not shown while it is read again`);
    assert.equal(said(what, undefined).length, what === "remove" ? 3 : 1, what);
  }
  assert.match(said("remove", undefined)[0]![0]!, /^The background service and the agents it runs on this computer stop\./);
});

test("a finished stop says what is not confirmed: automatic start, the agents of a space, or both", () => {
  const stopped = "The background service is stopped.";
  const on = "Cotal couldn\u2019t turn off automatic start, so it may start again by itself.";
  const unknown = "Cotal couldn\u2019t check that automatic start is off, so it may start again by itself.";
  const agents = "Cotal couldn\u2019t confirm that the agents in these spaces stopped, so they may still be running: alpha, beta.";
  const say = (left: object) => stoppedNotice({ state: "stopped", unit: "service", ...left });
  assert.equal(say({}), "");
  assert.equal(say({ autostart: "on" }), `${stopped} ${on}`);
  assert.equal(say({ autostart: "unknown" }), `${stopped} ${unknown}`);
  assert.equal(say({ unconfirmed: ["alpha", "beta"] }), `${stopped} ${agents}`);
  assert.equal(say({ autostart: "unknown", unconfirmed: ["alpha", "beta"] }), `${stopped} ${unknown} ${agents}`);
  assert.equal(say({ unconfirmed: [7] }), `${stopped} Cotal couldn\u2019t confirm that the agents in every space stopped, so some may still be running.`);
});

test("one line says what the service is and what set it up", () => {
  for (const [portrait, line] of [
    [own(), "Running · version 0.185.3 · set up by this app"], [own({ own: false }), "Running · version 0.185.3 · set up by another copy of Cotal"],
    [own({ availability: "stopped", kind: "cli" }), "Stopped · version 0.185.3 · set up by the command-line install"], [own({ version: null, kind: null }), "Running · version unknown · Cotal can't tell what set it up"],
    [own({ availability: "absent" }), "No background service is set up."], [own({ availability: "unknown" }), "The background service could not be read."],
    [own({ identityKnown: false }), "Cotal can't tell what set this service up."], [own({ busy: true, identityKnown: false }), "The background service is busy."],
  ] as const) assert.equal(servicePortraitLine(portrait), line);
});

test("agents that can't be listed are unread and never none", () => {
  const reply = { availability: "running", version: "0.185.3", kind: "app", own: true, identityKnown: true };
  assert.equal(readPortrait({ ...reply, agents: null }).lines, null);
  assert.deepEqual(readPortrait({ ...reply, agents: [] }).lines, []);
  assert.deepEqual(readPortrait({ ...reply, agents: [], heldAgents: { state: "known", count: "3" } }).heldAgents, { state: "unknown" });
  // An earlier service says "none" for a computer where nothing is recorded.
  for (const absent of [{ agents: null, lines: null }, { agents: [], lines: [] }]) assert.match(JSON.stringify(serviceQuestion("remove", readPortrait({ availability: "absent", identityKnown: true, ...absent }), false)), /couldn\u2019t check which agents are running/);
  assert.throws(() => readPortrait({ ...reply, agents: "none" }));
  assert.throws(() => readPortrait({ availability: "perhaps" }));
});

test("agents Cotal isn't managing right now are counted, and one it can't tell about is not none", () => {
  for (const what of ["stop", "restart", "remove"] as const) {
    assert.deepEqual(said(what, { lines: [], heldAgents: { state: "known", count: 2 } }).at(-1), ["2 agents are running, but Cotal isn\u2019t managing them right now."], what);
    assert.deepEqual(said(what, { lines: [writer], heldAgents: { state: "known", count: 1 } }).slice(-2).map(part => part.at(-1)), [writer.label, "1 agent is running, but Cotal isn\u2019t managing it right now."], what);
    assert.deepEqual(said(what, { lines: [], heldAgents: { state: "unknown" } }).at(-1), ["Cotal couldn\u2019t check whether agents are running. Any that are will stop."], what);
    assert.deepEqual(said(what, { lines: [writer], heldAgents: { state: "unknown" } }).at(-1), ["Cotal couldn\u2019t check whether other agents are running. Any that are will stop."], what);
  }
});
