import { test } from "node:test";
import assert from "node:assert/strict";
import { readPortrait, restartAsk, servicePortraitLine, stoppedNotice, stopPreviewCopy, type ServicePortrait } from "../src/service-manage.ts";

const own = (over: Partial<ServicePortrait> = {}): ServicePortrait => ({ availability: "running", version: "0.185.3", kind: "app", own: true, agents: [], ...over });

test("restart says what is true for agents and for agent hosts, and that conversation history can be lost", () => {
  assert.equal(restartAsk([{ kind: "agent" }]), "Restarting can interrupt work in progress. Some agents may lose their conversation history. Affected agents:");
  assert.equal(restartAsk([{ kind: "host" }]), "These agent hosts stop, and they start again with the background service:");
  assert.equal(restartAsk([{ kind: "agent" }, { kind: "host" }]), "Restarting can interrupt work in progress. Some agents may lose their conversation history. Agent hosts restart with the service. Affected agents and hosts:");
  assert.equal(restartAsk([]), "No agents are running.");
});

test("a stop whose agents could not be read says so and never says that none are running", () => {
  const unread = "Cotal couldn\u2019t check which agents are running. Any that are will stop.";
  assert.equal(stopPreviewCopy({ state: "needs-confirm", agents: [], lines: [], unread: true }, []), unread);
  assert.equal(stopPreviewCopy({ state: "needs-confirm", agents: [], lines: [] }, []), "No agents are running.");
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
  assert.throws(() => readPortrait({ ...reply, agents: "none" }));
  assert.throws(() => readPortrait({ availability: "perhaps" }));
});

test("agents Cotal isn't managing right now are counted before a stop", () => {
  assert.equal(stopPreviewCopy({ heldAgents: { state: "known", count: 2 } }, []), "2 agents are running, but Cotal isn\u2019t managing them right now.");
  assert.equal(stopPreviewCopy({ heldAgents: { state: "unknown" } }, []), "No agents are listed.");
});
