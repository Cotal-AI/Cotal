import { test } from "node:test";
import assert from "node:assert/strict";
import { DaemonRefusal } from "../src/model.ts";
import { nextAgentFix, portraitFix, restartAsk, serviceFix, servicePortraitCopy, serviceSentence, stoppedNotice, stopPreviewCopy, type ServicePortrait } from "../src/service-manage.ts";

const own = (over: Partial<ServicePortrait> = {}): ServicePortrait => ({ availability: "running", version: "0.185.3", kind: "app", own: true, agents: [], ...over });

test("a missing service offers set up again and names nothing else", () => {
  assert.deepEqual(servicePortraitCopy({ availability: "absent", version: null, kind: null, own: false, agents: [] }), {
    line: "No background service is set up.", agents: null, names: [], fix: "setup",
  });
});

test("an unreadable installation offers repair and is not another copy", () => {
  assert.deepEqual(servicePortraitCopy(own({ availability: "unknown", version: null, kind: null, own: false, identityKnown: false, agents: null })),
    { line: "We couldn't tell what set it up.", agents: null, names: [], fix: "repair" });
});

test("a held repair lock is busy and check again does not become repair", () => {
  const copy = servicePortraitCopy(own({ availability: "unknown", version: null, kind: null, own: false, identityKnown: false, agents: null, busy: true }));
  assert.deepEqual(copy, { line: "The background service is busy.", agents: null, names: [], fix: "check" });
  assert.equal(portraitFix(copy, true), "check");
});

test("an unreadable service offers repair", () => {
  assert.deepEqual(servicePortraitCopy(own({ availability: "unknown", version: null, kind: null, own: false, agents: null })), {
    line: "The background service could not be read.", agents: null, names: [], fix: "repair",
  });
});

test("this app's running service is one sentence and lists each agent line", () => {
  const copy = servicePortraitCopy(own({ agents: ["alpha in Acme", "Acme's agent host"] }));
  assert.equal(copy.line, "Running \u00b7 version 0.185.3 \u00b7 set up by this app.");
  assert.equal(copy.agents, "Agents running now:");
  assert.deepEqual(copy.names, ["alpha in Acme", "Acme's agent host"]);
  assert.equal(copy.fix, null);
});

test("a stopped command-line install is one sentence and still offers restart and remove", () => {
  const copy = servicePortraitCopy(own({ availability: "stopped", kind: "cli", agents: [] }));
  assert.equal(copy.line, "Stopped \u00b7 version 0.185.3 \u00b7 set up by the command-line install.");
  assert.equal(copy.agents, "No agents are running.");
  assert.equal(copy.fix, null);
});

test("a missing version or installation kind stays one sentence", () => {
  assert.equal(servicePortraitCopy(own({ version: null, kind: null })).line, "Running \u00b7 version unknown \u00b7 we couldn't tell what set it up. This app can't restart or remove it.");
  assert.equal(servicePortraitCopy(own({ version: null, kind: null })).fix, "repair");
});

test("another installation is named and cannot be restarted or removed here", () => {
  const copy = servicePortraitCopy(own({ kind: "app", own: false, agents: ["alpha in Acme"] }));
  assert.equal(copy.line, "Running \u00b7 version 0.185.3 \u00b7 set up by another copy of Cotal. This app can't restart or remove it.");
  assert.equal(copy.agents, "Agents running now:");
  assert.equal(copy.fix, "repair");
  const quiet = servicePortraitCopy(own({ kind: "cli", own: false }));
  assert.equal(quiet.line, "Running \u00b7 version 0.185.3 \u00b7 set up by the command-line install. This app can't restart or remove it.");
  assert.equal(quiet.agents, "No agents are running.");
  assert.equal(quiet.fix, "repair");
  const unread = servicePortraitCopy(own({ kind: "app", own: false, agents: null }));
  assert.equal(unread.agents, "The agents could not be read.");
  assert.equal(unread.fix, "repair");
});

test("unreadable agents offer check again once, then repair", () => {
  const copy = servicePortraitCopy(own({ agents: null }));
  assert.equal(copy.line, "Running \u00b7 version 0.185.3 \u00b7 set up by this app.");
  assert.equal(copy.agents, "The agents could not be read.");
  assert.equal(copy.fix, "check");
  assert.equal(nextAgentFix(copy.fix, false), "check");
  assert.equal(nextAgentFix(copy.fix, true), "repair");
  assert.equal(nextAgentFix("repair", true), "repair");
});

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

test("one failure code maps to one fixing button", () => {
  assert.deepEqual(serviceFix("AGENTS_UNREADABLE"), { label: "Check again", fix: "check" });
  assert.deepEqual(serviceFix("LIFECYCLE_BLOCKED"), { label: "Check again", fix: "check" });
  assert.deepEqual(serviceFix("RESTART_STOPPED"), { label: "Start service", fix: "start" });
  assert.deepEqual(serviceFix("SERVICE_ABSENT"), { label: "Set up again", fix: "setup" });
  assert.deepEqual(serviceFix("TARGET_NOT_FOUND"), { label: "Repair", fix: "repair" });
  assert.deepEqual(serviceFix("RESTART_FAILED"), { label: "Repair", fix: "repair" });
  assert.deepEqual(serviceFix("REMOVE_FAILED"), { label: "Repair", fix: "repair" });
  assert.deepEqual(serviceFix(undefined), { label: "Repair", fix: "repair" });
});

test("a restart that is still running keeps its sentence and check again", () => {
  const still = new DaemonRefusal("LIFECYCLE_BLOCKED", "The background service is still restarting.", "LIFECYCLE_BLOCKED");
  assert.equal(serviceSentence(still, "The background service could not be restarted."), "The background service is still restarting.");
  assert.deepEqual(serviceFix(still.native), { label: "Check again", fix: "check" });
});

test("an older service restart refusal shows its sentence and has no button", () => {
  const sentence = "The background service is on an older version (0.189.0) that this app can't restart without stopping its agents. Nothing was changed, and its agents keep running.";
  const refusal = new DaemonRefusal("LIFECYCLE_BLOCKED", sentence, "RESTART_ADMISSION_UNSUPPORTED");
  assert.equal(serviceSentence(refusal, "The background service could not be restarted."), sentence);
  assert.deepEqual(serviceFix(refusal.native), { label: "", fix: null });
});

test("an older service remove refusal shows its sentence and has no button", () => {
  const sentence = "The background service is on an older version (0.189.0) that this app can't remove without stopping its agents. Nothing was changed, and its agents keep running.";
  const refusal = new DaemonRefusal("LIFECYCLE_BLOCKED", sentence, "RESTART_ADMISSION_UNSUPPORTED");
  assert.equal(serviceSentence(refusal, "The background service could not be removed."), sentence);
  assert.deepEqual(serviceFix(refusal.native), { label: "", fix: null });
});

test("a plain refusal is shown and a command or path is not", () => {
  const plain = new DaemonRefusal("CONFLICT", "Another copy of Cotal runs the background service, so it was not restarted.", "SERVICE_KEPT");
  assert.equal(serviceSentence(plain, "The background service could not be restarted."), plain.message);
  const command = new DaemonRefusal("CONFLICT", "run `cotal daemon uninstall` from /tmp/service");
  assert.equal(serviceSentence(command, "The background service could not be removed."), "The background service could not be removed.");
  assert.equal(serviceSentence(new Error("socket"), "The background service could not be read."), "The background service could not be read.");
});
