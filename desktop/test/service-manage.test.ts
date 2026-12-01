import { test } from "node:test";
import assert from "node:assert/strict";
import { DaemonRefusal } from "../src/model.ts";
import { nextAgentFix, portraitFix, relabelLine, restartAsk, serviceFix, servicePortraitCopy, serviceSentence, type ServicePortrait } from "../src/service-manage.ts";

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

test("restart says what is true for agents and for agent hosts", () => {
  assert.equal(restartAsk([{ kind: "agent" }]), "These agents stop, and you'll need to start them again:");
  assert.equal(restartAsk([{ kind: "host" }]), "These agent hosts stop, and they start again with the background service:");
  assert.equal(restartAsk([{ kind: "agent" }, { kind: "host" }]), "These agents stop, and you'll need to start them again. These agent hosts stop, and they start again with the background service:");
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

test("a plain refusal is shown and a command or path is not", () => {
  const plain = new DaemonRefusal("CONFLICT", "Another copy of Cotal runs the background service, so it was not restarted.", "SERVICE_KEPT");
  assert.equal(serviceSentence(plain, "The background service could not be restarted."), plain.message);
  const command = new DaemonRefusal("CONFLICT", "run `cotal daemon uninstall` from /tmp/service");
  assert.equal(serviceSentence(command, "The background service could not be removed."), "The background service could not be removed.");
  assert.equal(serviceSentence(new Error("socket"), "The background service could not be read."), "The background service could not be read.");
});

test("an empty restart says nothing stops, and an id the service fell back to is named by the app or not at all", () => {
  assert.equal(restartAsk([]), "No agents are running now, so none stop. The background service stops and starts again.");
  const names: Record<string, string> = { team: "My team" };
  const named = (space: string) => names[space];
  assert.deepEqual(relabelLine({ id: "agent:team:uid-1", label: "ada in team", kind: "agent" }, named), { id: "agent:team:uid-1", label: "ada in My team", kind: "agent" });
  assert.deepEqual(relabelLine({ id: "agent:sp_raw:uid-2#2", label: "ada in sp_raw", kind: "agent" }, named), { id: "agent:sp_raw:uid-2#2", label: "ada in another space", kind: "agent" });
  assert.deepEqual(relabelLine({ id: "host:sp_raw", label: "sp_raw's agent host", kind: "host" }, named), { id: "host:sp_raw", label: "An agent host in another space", kind: "host" });
  assert.deepEqual(relabelLine({ id: "host:team", label: "team's agent host", kind: "host" }, named), { id: "host:team", label: "My team's agent host", kind: "host" });
  const recorded = { id: "agent:team:uid-3", label: "ada in Recorded name", kind: "agent" as const };
  assert.equal(relabelLine(recorded, named), recorded, "a name the service recorded stays");
  const legacy = { id: "ada", label: "ada", kind: "agent" as const };
  assert.equal(relabelLine(legacy, named), legacy, "an older service's plain label stays");
});
