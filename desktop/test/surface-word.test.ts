import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spacePresentation, spaceRowRefusal, type ComputerSpace, type Host, type SpaceView, type SurfaceWord as Word } from "../src/model.ts";
import { HOLD_MS, holdSurface, observeSilence, SILENCE_MS, type Held, type Silence } from "../src/surface-hold.ts";
import { connectingCopy, SURFACE_COPY } from "../src/surface-copy.ts";
import { remainingComputers } from "../src/service-manage.ts";
import { otherSpaceMessage, SPACE_ACCESS_UNCONFIRMED } from "../../bin/daemon/account-state.ts";

const source = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

const WORDS: Word[] = ["Working", "Reconnecting", "Needs you"];
const INTERNAL = ["Starting", "Updating", "Offline", "Can't connect", "Service stopped", "Repair needed", "Not set up", "Disk full", "Sign in required"];
const BANNED = /\bbusy\b|waiting to update|will update when idle|cannot update because/i;

test("the computer removal guidance uses plain words", () => {
  for (const cloud of [undefined, "only", "some"] as const) {
    for (const names of [undefined, ["Acme Research"], ["Acme Research", "Team space"]]) {
      const said = remainingComputers({ names, cloud });
      assert.ok(said, "a computer that may still be listed gets a sentence");
      assert.doesNotMatch(said, /\b(manager|agent host|connector|daemon|harness|caller)\b/i);
    }
  }
});
const SPAWN_SCOPE = "The broker refused the Manager status request. This account can host the Manager, but the space owner must grant its CLI actor the spawn scope to read status.";

/** The service saw these agents run. No other sentence may say so. */
const UNCONFIRMED = "Cotal couldn't confirm this computer's access to this space. Your agents there keep running. Cotal keeps trying.";
const NOW = 1_800_000_000_000;
const at = (ms: number): string => new Date(NOW + ms).toISOString();
const seen = (observed: string, more: Partial<ComputerSpace> = {}): ComputerSpace => ({ space: "team", desired: true, observed, ...more });
const team = seen("connected");
/** An agent host that runs with an agent app, and one that is on its way there. */
const RUNS: Host = { space: "team", state: "answering", instanceId: "host-team", connectors: [{ agent: "claude", state: "available" }] };
const starts = (more: Host = {}): Host => ({ space: "team", state: "starting", hostingIntent: true, startup: { progress: 1, elapsedSeconds: 1 }, ...more });
const waits = (more: Host = {}): Host => ({ space: "team", state: "restarting", hostingIntent: true, exitsInARow: 1, nextTryAt: at(20_000), ...more });
const ended = (more: Host = {}): Host => ({ space: "team", state: "refused", hostingIntent: true, ...more });
const view = (row: ComputerSpace, host?: Host): SpaceView => spacePresentation(row, host, NOW);

test("SurfaceWord has exactly three values, and the tray and its tooltip use only those", () => {
  const declared = /export type SurfaceWord =([^;]+);/.exec(source("../src/model.ts"))?.[1] ?? "";
  assert.deepEqual([...declared.matchAll(/"([^"]+)"/g)].map(match => match[1]), WORDS);
  const trayWord = /pub fn tray_word[\s\S]*?\n}/.exec(source("../src-tauri/src/presence.rs"))?.[0] ?? "";
  const listed = [...trayWord.matchAll(/"([^"]+)"/g)].map(match => match[1]!);
  assert.deepEqual(listed.filter(word => !WORDS.includes(word as Word)), [], "tray_word names no other word, fallback included");
  assert.deepEqual(WORDS.filter(word => !listed.includes(word)), [], "tray_word lists all three");
  const app = source("../src-tauri/src/app.rs");
  assert.equal(WORDS.includes(/with_id\(app, "status", "([^"]+)"/.exec(app)?.[1] as Word), true, "the first tray item before any reading");
  assert.equal(WORDS.includes(/\.tooltip\("Cotal: ([^"]+)"\)/.exec(app)?.[1] as Word), true, "the first tooltip before any reading");
});

/** How an agent host can stand, and what the row of its space says and offers then. */
type HostCase = { name: string; host: Host; word: Word; text: string; label?: string; since?: number; retryAt?: number };
const connecting = (step: string, text: string, more: Host = {}): HostCase => ({ name: `it connects: ${step}`, host: starts({ startup: { progress: 2, elapsedSeconds: 12, startedAt: at(-12_000), step, ...more } }), word: "Reconnecting", text, since: -12_000 });
const HOSTS: HostCase[] = [
  { name: "it runs", host: RUNS, word: "Working", text: "Connected. Agents can run here." },
  { name: "it runs, and the space hasn't named it", host: { ...RUNS, instanceId: undefined }, word: "Reconnecting", text: "Connected. This computer isn't known in the space yet, so no agent can start here.", label: "Check again" },
  { name: "it runs and doesn't say with which apps", host: { ...RUNS, connectors: undefined }, word: "Reconnecting", text: "Connected. Cotal doesn't know yet which agent apps it can use here.", label: "Check again" },
  { name: "it runs, and no agent app is installed", host: { ...RUNS, connectors: [{ agent: "claude", state: "unavailable", reason: "claude harness needs claude on PATH - not found" }] }, word: "Needs you", text: "Connected. Install an agent app to run agents here.", label: "Set up agent apps" },
  { name: "it runs, and its agent app couldn't be made ready", host: { ...RUNS, connectors: [{ agent: "claude", state: "unavailable", reason: "Claude's setup failed." }] }, word: "Needs you", text: "Connected. Cotal couldn't get an agent app ready to run agents here.", label: "Try again" },
  { name: "its connection is lost", host: { ...RUNS, state: "starting", connection: { state: "offline" } }, word: "Reconnecting", text: "No internet connection. Cotal connects again when it's back." },
  { name: "it is started without a connection", host: waits({ connection: { state: "offline" } }), word: "Reconnecting", text: "No internet connection.", label: "Try now", retryAt: 20_000 },
  { name: "the space doesn't answer it", host: { ...RUNS, state: "starting", connection: { state: "unreachable" } }, word: "Reconnecting", text: "Can't reach this space. Cotal keeps trying by itself." },
  { name: "it waits to try a space that doesn't answer", host: waits({ connection: { state: "unreachable" } }), word: "Reconnecting", text: "Can't reach this space.", label: "Try now", retryAt: 20_000 },
  { name: "it connects, and says no more", host: starts(), word: "Reconnecting", text: "Connecting…" },
  connecting("asking", "Connecting. Asking the space to let this computer in…"),
  connecting("checking", "Connecting. Checking the space…", { done: 3, total: 9 }),
  connecting("clearing", "Connecting. Tidying up after last time…"),
  { ...connecting("clearing", "Connecting. Tidying up after last time…", { done: 9, total: 9 }), name: "it connects, and all of this part is done" },
  { ...connecting("clearing", "Connecting. Tidying up after last time (60%)…", { done: 15_434, total: 25_303 }), name: "it connects, and says how far it is" },
  connecting("joining", "Connecting. Almost there…"),
  connecting("resuming", "Connecting. Picking up earlier work (50%)…", { done: 1, total: 2 }),
  connecting("a part of a newer service", "Connecting…"),
  { name: "it sets up its agent apps first, and last answered long ago", host: starts({ startup: undefined, observedAt: at(-120_000), startupPhase: { phase: "seed-repair", startedAt: at(-5_000) } }), word: "Reconnecting", text: "Connecting. Setting up your agent apps…", since: -5_000 },
  { name: "it tries again", host: starts({ exitsInARow: 1, startup: { progress: 1, elapsedSeconds: 1, startedAt: at(-1_000), step: "asking" } }), word: "Reconnecting", text: "Trying again. Asking the space to let this computer in…", since: -1_000 },
  { name: "it waits for its next try", host: waits(), word: "Reconnecting", text: "It didn't connect.", label: "Try now", retryAt: 20_000 },
  { name: "it waits for a space that didn't answer", host: waits({ startupFailure: "space-unavailable" }), word: "Reconnecting", text: "The space didn't answer.", label: "Try now", retryAt: 20_000 },
  { name: "it stopped several times", host: waits({ exitsInARow: 3 }), word: "Reconnecting", text: "It didn't connect 3 times in a row.", label: "Try now", retryAt: 20_000 },
  { name: "the system takes long to start it", host: starts({ startup: undefined, unitUnconfirmedSince: at(-130_000) }), word: "Reconnecting", text: "This computer is taking long to start it. Cotal keeps trying by itself.", since: -130_000 },
  { name: "an older service hasn't heard of it for long", host: starts({ startup: undefined, observedAt: at(-90_000) }), word: "Needs you", text: "This space hasn't answered for a while.", label: "Try again" },
  { name: "its access isn't confirmed", host: starts({ accessObservation: SPACE_ACCESS_UNCONFIRMED }), word: "Reconnecting", text: UNCONFIRMED },
  { name: "it stops", host: { space: "team", state: "stopping", hostingIntent: true }, word: "Reconnecting", text: "This space is stopping on this computer." },
  { name: "the space's owner must allow it", host: ended({ lastRefusal: SPAWN_SCOPE }), word: "Needs you", text: "The space owner needs to allow this computer to start agents in this space. When they have, choose Check again.", label: "Check again" },
  { name: "its sign-in ended", host: ended({ startupFailure: "sign-in-required" }), word: "Needs you", text: "Sign in again to use this space.", label: "Sign in" },
  { name: "its connections to the agent apps failed", host: ended({ startupFailure: "connector-setup-failed" }), word: "Needs you", text: "Cotal couldn't set up the connections to your agent apps.", label: "Set up agent apps again" },
  { name: "a folder it needs is open to other accounts", host: ended({ startupFailure: "folder-protection" }), word: "Needs you", text: "Cotal can't use a folder it needs on this computer.", label: "Try again" },
  { name: "the system never started it", host: ended({ startupFailure: "service-manager-silent" }), word: "Needs you", text: "This computer took too long to start it.", label: "Try again" },
  { name: "what this computer saved about it can't be used", host: ended({ startupFailure: "local-state-error" }), word: "Needs you", text: "Cotal can't use what this computer saved about this space.", label: "Try again" },
  { name: "an old registration is in its way", host: ended({ startupFailure: "manager-cleanup-repair-required" }), word: "Needs you", text: "This space can't connect while an old registration of this computer is in the way.", label: "Remove old registration" },
  { name: "the space refused its registration and gave no reason", host: ended({ startupFailure: "permission-denied", refusedInstance: "old-instance", lastRefusal: "the space refused this Manager" }), word: "Needs you", text: "This space refused this computer's registration. Choose Register again to ask for a new one.", label: "Register again" },
  { name: "its space is another one now", host: ended({ startupFailure: "space-unavailable", lastRefusal: otherSpaceMessage("account-mismatch") }), word: "Needs you", text: "This space isn't the one that this computer knew before. If its owner set it up again, turn it off, then on again.", label: "Turn off" },
  { name: "its space doesn't say which it is", host: ended({ startupFailure: "space-unavailable", lastRefusal: otherSpaceMessage("unsupported-by-space") }), word: "Needs you", text: "This space doesn't say whether it is still the one that this computer knew before. To use it as it is now, turn it off, then on again.", label: "Turn off" },
  { name: "it stopped", host: ended({ lastRefusal: "NEVER_SEEN_REFUSAL: run `cotal daemon setup --space mine`" }), word: "Needs you", text: "Stopped. Choose Try again to connect it.", label: "Try again" },
];

/** What the service saves of a space whatever its agent host does, and the one button that helps. */
const REFUSALS: { name: string; row: ComputerSpace; host?: Host; word: Word; label?: string }[] = [
  { name: "held by another sign-in", row: seen("not-requested", { lastRefusal: "The local space connection is held by https://cloud.cotal.ai/api/auth." }), word: "Needs you", label: "Turn off" },
  { name: "held by an unknown account", row: seen("not-requested", { lastRefusal: "The local space connection is held by an unknown account." }), word: "Needs you", label: "Turn off" },
  { name: "another sign-in that can be moved", row: seen("not-requested", { lastRefusal: "The local space connection is held by https://old.example/api/auth.", custodyRecovery: { holder: "https://old.example/api/auth", candidate: "b".repeat(64) } }), word: "Needs you", label: "Move to this account" },
  { name: "disconnect refused", row: seen("not-requested", { lastRefusal: "disconnect refused; inspect daemon status before retrying" }), word: "Reconnecting" },
  { name: "local removal could not stop", row: seen("not-requested", { lastRefusal: "local removal could not stop the space; inspect daemon status" }), word: "Needs you", label: "Check again" },
  { name: "a space that must be withdrawn", row: seen("not-requested", { withdrawalNeeded: true }), host: RUNS, word: "Needs you", label: "Turn off" },
  { name: "a removal that stopped partway", row: seen("not-requested", { desired: false, removalNeedsRepair: true }), word: "Needs you", label: "Finish turning it off" },
  { name: "a removal that failed", row: seen("not-requested", { desired: false, removal: { state: "failed" } }), host: RUNS, word: "Needs you", label: "Finish turning it off" },
  { name: "a removal that left local records unusable", row: seen("local-state-error", { desired: false }), word: "Needs you", label: "Finish turning it off" },
  { name: "a space that will not reconnect after a restart", row: seen("reconnect-not-saved"), host: RUNS, word: "Needs you", label: "Try again" },
  { name: "a space that answers as another one than before", row: seen("not-requested", { lastRefusal: "account-mismatch" }), word: "Needs you", label: "Turn off" },
  { name: "a space that doesn't say whether it is the one from before", row: seen("not-requested", { lastRefusal: "unsupported-by-space" }), word: "Needs you", label: "Turn off" },
  // These count only while no agent host of the space is there.
  { name: "not signed in", row: seen("not-requested", { lastRefusal: "not-signed-in" }), word: "Needs you", label: "Sign in" },
  { name: "credential expired", row: seen("not-requested", { lastRefusal: "credential-expired" }), word: "Needs you", label: "Sign in" },
  { name: "not a user sign-in", row: seen("not-requested", { lastRefusal: "not-user-auth" }), word: "Needs you", label: "Sign in" },
  { name: "no agent app for an older service", row: seen("not-requested", { lastRefusal: "no available application" }), word: "Needs you", label: "Set up agent apps" },
  { name: "account space unavailable", row: seen("not-requested", { lastRefusal: "account space is currently unavailable" }), word: "Reconnecting" },
  { name: "unreachable", row: seen("not-requested", { lastRefusal: "unreachable" }), word: "Reconnecting" },
  { name: "space connection refused", row: seen("not-requested", { lastRefusal: "space connection refused; inspect daemon status" }), word: "Needs you", label: "Try again" },
  { name: "what this computer saved can't be used", row: seen("not-requested", { lastRefusal: "local-state-error" }), word: "Needs you", label: "Try again" },
  { name: "a refusal never seen", row: seen("not-requested", { lastRefusal: "NEVER_SEEN_REFUSAL: run `cotal daemon setup --space mine`" }), word: "Needs you", label: "Try again" },
  { name: "Manager is not answering", row: seen("not-requested", { lastRefusal: "Manager is not answering" }), word: "Reconnecting" },
  { name: "nothing said", row: seen("not-requested"), word: "Reconnecting" },
];
const EVERY = [...HOSTS.map(({ name, host }) => ({ name, ...view(seen("starting"), host) })), ...REFUSALS.map(({ name, row, host }) => ({ name, ...view(row, host) }))];

test("every way an agent host can stand has its word, its sentence, its button and its clock", () => {
  for (const { name, host, word, text, label, since, retryAt } of HOSTS) {
    const { word: is, text: says, fix, since: from, retryAt: next } = view(seen("starting"), host);
    assert.deepEqual([is, says, fix?.label, from, next], [word, text, label, since === undefined ? undefined : NOW + since, retryAt === undefined ? undefined : NOW + retryAt], name);
  }
  assert.equal(HOSTS.length, 38);
});

test("the agent host decides, and what the space's row says of its own registration changes nothing", () => {
  for (const { name, host } of HOSTS) {
    const expected = view(seen("starting"), host);
    for (const row of [team, seen("not-registered"), seen("starting", { lastRefusal: "proposal-expired" }), seen("starting", { lastRefusal: "proposal-refused" }), seen("not-requested"), seen("starting", { machineService: "approval-pending" } as Partial<ComputerSpace>)])
      assert.deepEqual(view(row, host), expected, `${name}, ${JSON.stringify(row)}`);
  }
  // One that was never meant to run, or not yet, says nothing about why.
  assert.equal(view(seen("not-requested", { lastRefusal: "not-signed-in" }), { space: "team", state: "stopped" }).fix?.label, "Sign in");
});

for (const lastRefusal of ["account-mismatch", "unsupported-by-space"]) test(`a space that may be another one than before is never offered a start, however its agent host stands: ${lastRefusal}`, () => {
  const other = (more: Partial<ComputerSpace> = {}) => seen("not-requested", { lastRefusal, ...more });
  const expected = view(other());
  assert.deepEqual([expected.word, expected.fix?.action, expected.fix?.label], ["Needs you", "remove", "Turn off"]);
  const hosts: (Host | undefined)[] = [undefined, { space: "team", state: "stopped" }, { space: "team", state: "stopped", hostingIntent: true }, ended(), waits(), starts(), RUNS, ...HOSTS.map(({ host }) => host)];
  for (const host of hosts) {
    for (const observed of ["not-requested", "starting", "restarting", "refused", "stopped", "unavailable", "offline", "unreachable", "connected"])
      assert.deepEqual(view(other({ observed }), host), expected, `${observed}, ${JSON.stringify(host)}`);
    assert.deepEqual(view(other({ windowsActivationDeferred: true }), host), expected, `an update waits, ${JSON.stringify(host)}`);
    assert.equal(view(other({ observed: "removed on this computer" }), host).fix, undefined, `it is off, ${JSON.stringify(host)}`);
  }
  assert.equal(hosts.length, 45);
});

test("every part of a start that the service names has a sentence here", () => {
  const named = [...(/export type ManagerStartStep =([^;]+);/.exec(source("../../bin/daemon/manager-start-progress.ts"))?.[1] ?? "").matchAll(/"([^"]+)"/g)].map(match => match[1]!);
  assert.deepEqual(named, ["asking", "checking", "clearing", "joining", "resuming"]);
  assert.deepEqual(named.filter(step => connectingCopy(step) === connectingCopy()), []);
  for (const [done, total] of [[-1, 0], [0, 0], [-5, -1], [-1, 5], [5, 5], [6, 5], [NaN, 5], [1, NaN], [1, Infinity], ["1", 5], [undefined, 5]]) assert.equal(connectingCopy("clearing", done, total), connectingCopy("clearing"), `${done} of ${total}`);
  assert.equal(connectingCopy("clearing", 0, 5), "Connecting. Tidying up after last time (0%)…");
});

test("a button on a row names what it does and never says only Repair", () => {
  const labels = EVERY.flatMap(({ name, fix }) => fix ? [[name, fix.label]] : []);
  for (const [name, label] of labels) assert.doesNotMatch(label!, /repair/i, name);
  assert.equal(labels.length, 39);
});

test("each saved refusal has its row word and its one button", () => {
  for (const { name, row, host, word, label } of REFUSALS) assert.deepEqual([view(row, host).word, view(row, host).fix?.label], [word, label], name);
  assert.equal(REFUSALS.length, 23);
});

test("a space whose removal is running is Reconnecting and a space that is off has no word", () => {
  assert.equal(view(seen("connected", { desired: false, removal: { state: "running" } }), RUNS).word, "Reconnecting");
  assert.deepEqual(view(seen("removed on this computer")), { text: "Off. No agent can run here." });
});

test("a space whose service waits to be updated says only whether it is connected", () => {
  const deferred = seen("connected", { windowsActivationDeferred: true, lastRefusal: "The installed release takes effect the next time the background service starts." });
  assert.deepEqual(view(deferred, RUNS), { word: "Working", text: "Cotal is updating. This space is connected." });
  assert.deepEqual(view(deferred, starts()), { word: "Reconnecting", text: "Cotal is updating this space. It connects again by itself." });
});

test("where the service names no agent host, the connection it saw counts", () => {
  assert.deepEqual(view(seen("offline")), { word: "Reconnecting", text: "No internet connection. Cotal connects again when it's back.", network: "offline" });
  assert.deepEqual(view(seen("unreachable")), { word: "Reconnecting", text: "Can't reach this space. Cotal keeps trying by itself.", network: "unreachable" });
  for (const observed of ["connected", "starting", "restarting", "connecting", "approval-pending", "stopping"]) assert.deepEqual(view(seen(observed)), { word: "Reconnecting", text: "Connecting…" }, observed);
});

test("no space row ever claims that the agents kept running, unless the service says so", () => {
  assert.deepEqual(EVERY.filter(({ text }) => /agents (?:there )?keep running/i.test(text)).map(({ text }) => text), [UNCONFIRMED]);
});

test("no sentence a person reads is one of the internal words", () => {
  for (const { name, text } of EVERY) {
    assert.equal(INTERNAL.includes(text), false, `${name} reads "${text}"`);
    assert.doesNotMatch(text, /registering|approv/i, name);
    assert.doesNotMatch(text, BANNED, name);
    assert.ok(text.trim(), name);
  }
});

test("a service that does not answer is Reconnecting, and its sentence says Cotal is restarting it and asks nothing of the person", () => {
  const copy = SURFACE_COPY["service-unreachable"];
  assert.equal(copy.word, "Reconnecting");
  assert.equal(copy.title, "The background service is restarting");
  assert.equal(copy.description, "Cotal reconnects by itself.");
  assert.doesNotMatch(`${copy.title} ${copy.description}`, /\b(?:Start|Choose|Press|Click|Run|Repair)\b/, "nothing is asked of the person");
});

test("a row that needs the person says what helps, and one that waits only offers what goes on sooner", () => {
  for (const { name, word, fix, retryAt } of EVERY) {
    if (word === "Needs you") assert.ok(fix?.label, `${name}: its one button`);
    else if (fix) assert.ok(fix.label === "Check again" || (fix.label === "Try now" && retryAt !== undefined), `${name}: ${fix.label}`);
  }
  assert.equal(spaceRowRefusal(seen("not-requested", { lastRefusal: "disconnect refused; inspect daemon status before retrying" }))?.label, "Check again", "what the button would say if there were one");
});

test("a space the space owner must allow is Needs you on its row, with Check again and the Manager-start retry", () => {
  const { word, text, fix } = view(seen("refused", { lastRefusal: SPAWN_SCOPE }), ended({ lastRefusal: SPAWN_SCOPE }));
  assert.deepEqual([word, fix], ["Needs you", { text, action: "start", label: "Check again" }], "its one button is the retry that starts the Manager");
});

test("the local service's silence counts from its first silent reading, lasts 2 minutes, is not restarted by later readings, and one answer ends it", () => {
  assert.equal(SILENCE_MS, 120_000);
  let memory: Silence | undefined;
  const words: boolean[] = [];
  for (const now of [0, 0, 1_000, 60_000, 119_999, 120_000, 120_000, 300_000, 600_000]) {
    const out = observeSilence(memory, true, now);
    memory = out.memory;
    words.push(out.expired);
  }
  assert.deepEqual(words, [false, false, false, false, false, true, true, true, true], "from the first silent reading, however often it is read again");
  const answered = observeSilence(memory, false, 700_000);
  assert.equal(answered.expired, false, "an answered reading ends it");
  const again = observeSilence(answered.memory, true, 701_000);
  assert.equal(again.expired, false, "the next silence starts again");
  assert.equal(observeSilence(again.memory, true, 701_000 + SILENCE_MS - 1).expired, false);
  assert.equal(observeSilence(again.memory, true, 701_000 + SILENCE_MS).expired, true);
  const before = JSON.stringify(memory);
  observeSilence(memory, true, 900_000);
  assert.equal(JSON.stringify(memory), before, "the memory it was given is not changed");
});

interface Surface { word: Word; title: string }
const surfaceOf = (word: Word): Surface => ({ word, title: `${word} title` });
const WORKING = surfaceOf("Working"), RECONNECTING = surfaceOf("Reconnecting"), NEEDS = surfaceOf("Needs you");

function shownAt(steps: readonly (readonly [number, Surface, boolean?])[]): Word[] {
  let memory: Held<Surface> | undefined;
  return steps.map(([now, raw, manual]) => {
    const out = holdSurface(memory, raw, now, manual);
    memory = out.memory;
    return out.surface.word;
  });
}

test("a state other than Working is shown only after it has lasted 60 seconds", () => {
  assert.equal(HOLD_MS, 60_000);
  assert.deepEqual(shownAt([[0, WORKING], [1_000, RECONNECTING], [30_000, RECONNECTING], [60_999, RECONNECTING], [61_000, RECONNECTING], [90_000, RECONNECTING]]),
    ["Working", "Working", "Working", "Working", "Reconnecting", "Reconnecting"]);
});

test("a held word keeps its own title and sentence, and the new one shows its own once shown", () => {
  const first = holdSurface(undefined, WORKING, 0);
  const held = holdSurface(first.memory, RECONNECTING, 10_000);
  assert.deepEqual(held.surface, WORKING);
  assert.deepEqual(holdSurface(held.memory, RECONNECTING, 70_000).surface, RECONNECTING);
});

test("asking again at the same moment, or more often, never restarts or shortens the 60 seconds", () => {
  let memory = holdSurface(undefined, WORKING, 0).memory;
  const before = JSON.stringify(memory);
  const again = holdSurface(memory, RECONNECTING, 5_000);
  assert.equal(JSON.stringify(memory), before, "the memory it was given is not changed");
  assert.deepEqual(holdSurface(memory, RECONNECTING, 5_000), again, "the same question has the same answer");
  memory = again.memory;
  for (const now of [5_000, 5_000, 20_000, 20_000, 40_000, 64_999]) memory = holdSurface(memory, RECONNECTING, now).memory;
  assert.equal(holdSurface(memory, RECONNECTING, 64_999).surface.word, "Working");
  assert.equal(holdSurface(memory, RECONNECTING, 65_000).surface.word, "Reconnecting");
});

test("a Working reading in between starts the 60 seconds again", () => {
  assert.deepEqual(shownAt([[0, WORKING], [1_000, RECONNECTING], [40_000, RECONNECTING], [45_000, WORKING], [50_000, RECONNECTING], [109_999, RECONNECTING], [110_000, RECONNECTING]]),
    ["Working", "Working", "Working", "Working", "Working", "Working", "Reconnecting"]);
});

test("the first reading is shown at once, whatever it is", () => {
  for (const raw of [WORKING, RECONNECTING, NEEDS]) assert.equal(shownAt([[0, raw]])[0], raw.word);
});

test("Needs you is not delayed, and leaving it is shown at once", () => {
  assert.deepEqual(shownAt([[0, WORKING], [1_000, NEEDS], [2_000, RECONNECTING], [3_000, NEEDS], [4_000, WORKING]]),
    ["Working", "Needs you", "Reconnecting", "Needs you", "Working"]);
});

test("a manual check shows the current state at once, and the state it shows stays", () => {
  assert.deepEqual(shownAt([[0, WORKING], [1_000, RECONNECTING], [2_000, RECONNECTING, true], [3_000, RECONNECTING]]),
    ["Working", "Working", "Reconnecting", "Reconnecting"]);
  assert.deepEqual(shownAt([[0, WORKING], [1_000, RECONNECTING], [2_000, RECONNECTING]]), ["Working", "Working", "Working"], "the same readings without the check");
  assert.deepEqual(shownAt([[0, RECONNECTING], [1_000, WORKING, true]]), ["Reconnecting", "Working"]);
});

test("each space row is held on its own clock", () => {
  const memories = new Map<string, Held<{ word: Word; space: string }>>();
  const show = (space: string, observed: string, now: number) => {
    const word = spacePresentation(seen(observed), observed === "connected" ? RUNS : observed === "refused" ? ended() : starts(), now).word!;
    const out = holdSurface(memories.get(space), { word, space }, now);
    memories.set(space, out.memory);
    return out.surface.word;
  };
  show("a", "connected", 0); show("b", "connected", 0);
  assert.equal(show("a", "starting", 1_000), "Working");
  assert.equal(show("b", "connected", 30_000), "Working");
  assert.equal(show("b", "starting", 31_000), "Working");
  assert.equal(show("a", "starting", 61_000), "Reconnecting");
  assert.equal(show("b", "starting", 61_000), "Working");
  assert.equal(show("b", "starting", 91_000), "Reconnecting");
  assert.equal(show("a", "refused", 92_000), "Needs you", "a row that needs the person is not held");
});
