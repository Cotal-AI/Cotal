import { test } from "node:test";
import assert from "node:assert/strict";
import { DaemonRefusal } from "../src/model.ts";
import { serviceFix, servicePortraitCopy, serviceSentence, type ServicePortrait } from "../src/service-manage.ts";

const own = (over: Partial<ServicePortrait> = {}): ServicePortrait => ({ availability: "running", version: "0.185.3", kind: "app", own: true, agents: [], ...over });

test("a missing service offers set up again and names nothing else", () => {
  assert.deepEqual(servicePortraitCopy({ availability: "absent", version: null, kind: null, own: false, agents: [] }), {
    line: "No background service is set up.", agents: null, names: [], fix: "setup",
  });
});

test("an unreadable service offers check again", () => {
  assert.deepEqual(servicePortraitCopy(own({ availability: "unknown", version: null, kind: null, own: false, agents: null })), {
    line: "The background service could not be read.", agents: null, names: [], fix: "check",
  });
});

test("this app's running service names its version, kind, and agents", () => {
  const copy = servicePortraitCopy(own({ agents: ["alpha", "Manager for acme"] }));
  assert.equal(copy.line, "Version 0.185.3. This app. Running.");
  assert.equal(copy.agents, "Agents running now:");
  assert.deepEqual(copy.names, ["alpha", "Manager for acme"]);
  assert.equal(copy.fix, null);
});

test("a stopped service with no agents says so and still offers restart and remove", () => {
  const copy = servicePortraitCopy(own({ availability: "stopped", kind: "cli", agents: [] }));
  assert.equal(copy.line, "Version 0.185.3. A command-line install. Stopped.");
  assert.equal(copy.agents, "No agents are running.");
  assert.equal(copy.fix, null);
});

test("a missing version or installation kind is said in the same sentence", () => {
  assert.equal(servicePortraitCopy(own({ version: null, kind: null })).line, "The version could not be read. The installation could not be read. Running. This app can't restart or remove it.");
  assert.equal(servicePortraitCopy(own({ version: null, kind: null })).fix, "repair");
});

test("another installation is named and cannot be restarted or removed here", () => {
  const copy = servicePortraitCopy(own({ kind: "app", own: false, agents: ["alpha"] }));
  assert.equal(copy.line, "Version 0.185.3. Another app. Running. This app can't restart or remove it.");
  assert.equal(copy.agents, "Agents running now:");
  assert.equal(copy.fix, "repair");
  const quiet = servicePortraitCopy(own({ kind: "cli", own: false }));
  assert.equal(quiet.line, "Version 0.185.3. A command-line install. Running. This app can't restart or remove it.");
  assert.equal(quiet.agents, "No agents are running.");
});

test("unreadable agents keep the portrait and offer check again", () => {
  const copy = servicePortraitCopy(own({ agents: null }));
  assert.equal(copy.line, "Version 0.185.3. This app. Running.");
  assert.equal(copy.agents, "The agents could not be read.");
  assert.equal(copy.fix, "check");
});

test("one failure code maps to one fixing button", () => {
  assert.deepEqual(serviceFix("AGENTS_UNREADABLE"), { label: "Check again", fix: "check" });
  assert.deepEqual(serviceFix("LIFECYCLE_BLOCKED"), { label: "Check again", fix: "check" });
  assert.deepEqual(serviceFix("RESTART_STOPPED"), { label: "Start service", fix: "start" });
  assert.deepEqual(serviceFix("SERVICE_ABSENT"), { label: "Set up again", fix: "setup" });
  assert.deepEqual(serviceFix("TARGET_NOT_FOUND"), { label: "Set up again", fix: "setup" });
  assert.deepEqual(serviceFix("RESTART_FAILED"), { label: "Repair", fix: "repair" });
  assert.deepEqual(serviceFix("REMOVE_FAILED"), { label: "Repair", fix: "repair" });
  assert.deepEqual(serviceFix(undefined), { label: "Repair", fix: "repair" });
});

test("a plain refusal is shown and a command or path is not", () => {
  const plain = new DaemonRefusal("CONFLICT", "Another copy of Cotal runs the background service, so it was not restarted.", "SERVICE_KEPT");
  assert.equal(serviceSentence(plain, "The background service could not be restarted."), plain.message);
  const command = new DaemonRefusal("CONFLICT", "run `cotal daemon uninstall` from /tmp/service");
  assert.equal(serviceSentence(command, "The background service could not be removed."), "The background service could not be removed.");
  assert.equal(serviceSentence(new Error("socket"), "The background service could not be read."), "The background service could not be read.");
});
