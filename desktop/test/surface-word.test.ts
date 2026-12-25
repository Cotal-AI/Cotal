import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spacePresentation, spaceRowRefusal, type ComputerSpace, type SurfaceWord as Word } from "../src/model.ts";
import { HOLD_MS, holdSurface, observeSilence, SILENCE_MS, type Held, type Silence } from "../src/surface-hold.ts";
import { SURFACE_COPY } from "../src/surface-copy.ts";

const source = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

const WORDS: Word[] = ["Working", "Reconnecting", "Needs you"];
const INTERNAL = ["Starting", "Updating", "Offline", "Can't connect", "Service stopped", "Repair needed", "Not set up", "Disk full", "Sign in required"];
const BANNED = /\bbusy\b|waiting to update|will update when idle|cannot update because/i;
const OWNER_SENTENCE = "Waiting for the space owner to approve this computer.";
const SPAWN_SCOPE = "The broker refused the Manager status request. This account can host the Manager, but the space owner must grant its CLI actor the spawn scope to read status.";

const team: ComputerSpace = { space: "team", desired: true, observed: "connected" };
const afterExits = (exitsInARow: number): ComputerSpace => ({ space: "slow", desired: true, observed: "starting", machineService: "approval-pending", lastRefusal: "Manager is not answering", exitsInARow });
const seen = (observed: string): ComputerSpace => ({ space: "team", desired: true, observed });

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

/** Every state a space row can be in and the word it gets. */
type RowCase = { observed: string; ready?: boolean; word: Word | undefined };
const ROW_STATES: RowCase[] = [
  { observed: "connected", ready: true, word: "Working" },
  { observed: "connected", ready: false, word: "Reconnecting" },
  { observed: "not-requested", word: "Reconnecting" },
  { observed: "connecting", word: "Reconnecting" },
  { observed: "starting", word: "Reconnecting" },
  { observed: "registering", word: "Reconnecting" },
  { observed: "restarting", word: "Reconnecting" },
  { observed: "stopping", word: "Reconnecting" },
  { observed: "offline", word: "Reconnecting" },
  { observed: "unreachable", word: "Reconnecting" },
  { observed: "unavailable", word: "Reconnecting" },
  { observed: "credential-not-yet-valid", word: "Reconnecting" },
  { observed: "approval-pending", word: "Reconnecting" },
  { observed: "refused", word: "Needs you" },
  { observed: "conflict", word: "Needs you" },
  { observed: "account-mismatch", word: "Needs you" },
  { observed: "not-registered", word: "Needs you" },
  { observed: "not-signed-in", word: "Needs you" },
  { observed: "credential-expired", word: "Needs you" },
  { observed: "local-state-error", word: "Needs you" },
  { observed: "reconnect-not-saved", word: "Needs you" },
  // Only Remove helps here.
  { observed: "ended", word: "Needs you" },
  { observed: "disconnected", word: "Needs you" },
  { observed: "stopped", word: "Needs you" },
  { observed: "unsupported", word: "Needs you" },
  { observed: "removed on this computer", word: undefined },
];

// Saved refusals and flags the service reports for a row, with the word and the one button each keeps today.
const REFUSALS: { name: string; row: ComputerSpace; word: Word; ready?: boolean; label: string }[] = [
  { name: "held by another sign-in", row: { ...seen("not-requested"), lastRefusal: "The local space connection is held by https://cloud.cotal.ai/api/auth." }, word: "Needs you", label: "Remove" },
  { name: "held by an unknown account", row: { ...seen("not-requested"), lastRefusal: "The local space connection is held by an unknown account." }, word: "Needs you", label: "Remove" },
  { name: "another sign-in that can be moved", row: { ...seen("not-requested"), lastRefusal: "The local space connection is held by https://old.example/api/auth.", custodyRecovery: { holder: "https://old.example/api/auth", candidate: "b".repeat(64) } }, word: "Needs you", label: "Move to this account" },
  { name: "not signed in", row: { ...seen("not-requested"), lastRefusal: "not-signed-in" }, word: "Needs you", label: "Sign in" },
  { name: "credential expired", row: { ...seen("not-requested"), lastRefusal: "credential-expired" }, word: "Needs you", label: "Sign in" },
  { name: "not a user sign-in", row: { ...seen("not-requested"), lastRefusal: "not-user-auth" }, word: "Needs you", label: "Sign in" },
  { name: "Manager is not answering", row: { ...seen("not-requested"), lastRefusal: "Manager is not answering" }, word: "Reconnecting", label: "Check again" },
  { name: "agent host keeps stopping", row: afterExits(2), word: "Reconnecting", label: "Remove" },
  { name: "unreachable", row: { ...seen("not-requested"), lastRefusal: "unreachable" }, word: "Reconnecting", label: "Check again" },
  { name: "account space unavailable", row: { ...seen("not-requested"), lastRefusal: "account space is currently unavailable" }, word: "Reconnecting", label: "Check again" },
  { name: "disconnect refused", row: { ...seen("not-requested"), lastRefusal: "disconnect refused; inspect daemon status before retrying" }, word: "Reconnecting", label: "Check again" },
  { name: "local removal could not stop", row: { ...seen("not-requested"), lastRefusal: "local removal could not stop the space; inspect daemon status" }, word: "Needs you", label: "Check again" },
  { name: "the space owner must allow starting agents", row: { ...seen("not-requested"), lastRefusal: SPAWN_SCOPE }, word: "Needs you", label: "Check again" },
  { name: "space connection refused", row: { ...seen("not-requested"), lastRefusal: "space connection refused; inspect daemon status" }, word: "Needs you", label: "Try again" },
  { name: "a refusal never seen", row: { ...seen("not-requested"), lastRefusal: "NEVER_SEEN_REFUSAL: run `cotal daemon setup --space mine`" }, word: "Needs you", label: "Try again" },
  { name: "approval request expired", row: { ...seen("starting"), lastRefusal: "proposal-expired" }, word: "Needs you", label: "Ask again" },
  { name: "approval request declined", row: { ...seen("starting"), lastRefusal: "proposal-refused" }, word: "Needs you", label: "Ask again" },
  { name: "approval expired beside a working Manager", row: { ...team, lastRefusal: "proposal-expired" }, word: "Needs you", ready: true, label: "Ask again" },
  { name: "approval declined beside a working Manager", row: { ...team, lastRefusal: "proposal-refused" }, word: "Needs you", ready: true, label: "Ask again" },
  { name: "a lost registration", row: { ...seen("not-requested"), serviceIdentityNeedsRepair: "lost" }, word: "Needs you", label: "Register again" },
  { name: "a damaged registration", row: { ...seen("not-requested"), serviceIdentityNeedsRepair: "damaged" }, word: "Needs you", label: "Register again" },
  { name: "a registration the space could not confirm closed", row: { ...seen("not-requested"), serviceIdentityNeedsRepair: "unconfirmed" }, word: "Needs you", label: "Register again" },
  { name: "a lost registration beside a working Manager", row: { ...team, serviceIdentityNeedsRepair: "lost" }, word: "Needs you", ready: true, label: "Register again" },
  { name: "an old registration in the way", row: { ...seen("not-requested"), hostingNeedsRepair: true }, word: "Needs you", label: "Remove old registration" },
  { name: "a space that must be withdrawn", row: { ...seen("not-requested"), withdrawalNeeded: true }, word: "Needs you", label: "Remove" },
  { name: "a removal that stopped partway", row: { ...seen("not-requested"), desired: false, removalNeedsRepair: true }, word: "Needs you", label: "Finish removing" },
  { name: "a removal that failed", row: { ...seen("not-requested"), desired: false, removal: { state: "failed" } }, word: "Needs you", label: "Finish removing" },
  { name: "a removal that left local records unusable", row: { ...seen("local-state-error"), desired: false }, word: "Needs you", label: "Finish removing" },
  { name: "a space that will not reconnect after a restart", row: seen("reconnect-not-saved"), word: "Needs you", label: "Try again" },
];

test("every state the service reports for a space has its row word", () => {
  for (const { observed, ready, word } of ROW_STATES) assert.equal(spacePresentation(seen(observed), ready === true).word, word, observed);
  assert.equal(ROW_STATES.length, 26);
});

test("a button on a row names what it does and never says only Repair", () => {
  let read = 0;
  for (const { name, row } of REFUSALS) for (const label of [spacePresentation(row).fix?.label, spaceRowRefusal(row)?.label]) if (label) { read++; assert.doesNotMatch(label, /repair/i, name); }
  assert.ok(read >= REFUSALS.length, "every row's own button was read");
});

test("each saved refusal has its row word and its one button", () => {
  for (const item of REFUSALS) {
    assert.equal(spacePresentation(item.row, item.ready === true).word, item.word, `${item.name}: row word`);
    assert.equal(spaceRowRefusal(item.row)?.label, item.label, `${item.name}: its one button`);
  }
});

test("a space whose removal is running is Reconnecting and a space taken off this computer has no word", () => {
  assert.equal(spacePresentation({ ...seen("connected"), desired: false, removal: { state: "running" } }, true).word, "Reconnecting");
  assert.equal(spacePresentation(seen("removed on this computer")).word, undefined);
});

const DEFERRED = "The installed release takes effect the next time the background service starts.";
const ROW_UPDATING = "Cotal is updating. This space is connected.";

test("a space still starting while the service updates is Reconnecting", () => {
  for (const observed of ["starting", "restarting", "connecting"]) assert.equal(spacePresentation(seen(observed), false).word, "Reconnecting", observed);
  assert.equal(spacePresentation(team, false).word, "Reconnecting", "connected, Manager not ready yet");
  for (const observed of ["offline", "unreachable"]) assert.equal(spacePresentation(seen(observed), false).word, "Reconnecting", `${observed} stays Reconnecting`);
  assert.equal(spacePresentation(seen("refused"), false).word, "Needs you");
  assert.equal(spacePresentation({ ...seen("starting"), lastRefusal: "proposal-expired" }, false).word, "Needs you");
});

test("a space the service reports as unavailable says it keeps trying, and a lost connection keeps its own sentence", () => {
  assert.equal(spacePresentation(seen("unavailable")).text, "Can't reach this space. Cotal keeps trying by itself.");
  assert.equal(spacePresentation(seen("unreachable")).text, "Can't reach this space", "unchanged");
});

test("a space waiting for its owner says so in one true sentence, and a working space beside that request stays Working", () => {
  assert.equal(spacePresentation(seen("approval-pending")).text, OWNER_SENTENCE);
  assert.equal(spacePresentation({ ...seen("starting"), machineService: "approval-pending" }).text, OWNER_SENTENCE);
  const working: ComputerSpace = { ...team, machineService: "approval-pending" };
  assert.equal(spacePresentation(working, true).word, "Working");
  assert.equal(spacePresentation(working, true).text, "Connected. Sharing computer status needs owner approval.");
  assert.equal(spacePresentation(working, false).text, OWNER_SENTENCE);
});

test("no space row ever claims that the agents kept running", () => {
  const deferred = { ...team, windowsActivationDeferred: true as const };
  for (const row of [seen("starting"), seen("restarting"), seen("connecting"), team, deferred]) {
    for (const ready of [false, true]) assert.doesNotMatch(spacePresentation(row, ready).text, /agents keep running/i, JSON.stringify([row.observed, ready]));
  }
  assert.equal(spacePresentation(deferred, true).text, ROW_UPDATING, "a row while the service updates and its Manager is confirmed");
  assert.equal(spacePresentation(deferred, false).text, "Cotal is updating this space. It connects again by itself.", "and when it is not confirmed");
  for (const row of [seen("starting"), team]) assert.equal(spacePresentation(row, false).text, "Starting this space. Cotal keeps trying by itself.");
});

test("no sentence a person reads is one of the internal words", () => {
  const rows = [...ROW_STATES.map(item => [seen(item.observed), item.ready === true] as const), ...REFUSALS.map(item => [item.row, item.ready === true] as const)];
  for (const [row, ready] of rows) {
    const sentence = spacePresentation(row, ready).text;
    assert.equal(INTERNAL.includes(sentence), false, `${JSON.stringify(row)} reads "${sentence}"`);
    assert.doesNotMatch(sentence, /registering/i, JSON.stringify(row));
    assert.doesNotMatch(sentence, BANNED, JSON.stringify(row));
    assert.ok(sentence.trim(), JSON.stringify(row));
  }
});

test("a service that does not answer is Reconnecting, and its sentence says Cotal is restarting it and asks nothing of the person", () => {
  const copy = SURFACE_COPY["service-unreachable"];
  assert.equal(copy.word, "Reconnecting");
  assert.equal(copy.title, "The background service is restarting");
  assert.equal(copy.description, "Cotal reconnects by itself.");
  assert.doesNotMatch(`${copy.title} ${copy.description}`, /\b(?:Start|Choose|Press|Click|Run|Repair)\b/, "nothing is asked of the person");
});

test("a Reconnecting row offers no fix button, and the other words keep the one button they have", () => {
  for (const item of REFUSALS) {
    const fix = spacePresentation(item.row, item.ready === true).fix;
    if (item.word === "Reconnecting") assert.equal(fix, undefined, `${item.name}: Reconnecting shows no button`);
    else assert.equal(fix?.label, item.label, `${item.name}: its one button`);
  }
  for (const observed of ["starting", "restarting", "connecting", "offline", "unreachable", "approval-pending", "stopping"]) {
    assert.equal(spacePresentation(seen(observed)).word, "Reconnecting", observed);
    assert.equal(spacePresentation(seen(observed)).fix, undefined, `${observed}: no button`);
  }
  assert.equal(spaceRowRefusal({ ...seen("not-requested"), lastRefusal: "Manager is not answering" })?.label, "Check again", "what the button would say if there were one");
});

const SPAWN_SENTENCE = "The space owner needs to allow this computer to start agents in this space. When they have, choose Check again.";
const SPAWN_ROW: ComputerSpace = { space: "owner", desired: true, observed: "refused", lastRefusal: SPAWN_SCOPE };

test("a space the space owner must allow is Needs you on its row, with Check again and the Manager-start retry", () => {
  assert.equal(spacePresentation(SPAWN_ROW, false).word, "Needs you");
  assert.equal(spacePresentation(SPAWN_ROW, false).text, SPAWN_SENTENCE);
  assert.deepEqual(spaceRowRefusal(SPAWN_ROW), { text: SPAWN_SENTENCE, action: "start", label: "Check again" });
  assert.deepEqual(spacePresentation(SPAWN_ROW, false).fix, { text: SPAWN_SENTENCE, action: "start", label: "Check again" }, "its one button stays, and it is the retry that starts the Manager");
});

test("a Reconnecting row keeps Remove as its constant action and nothing else, whatever the cause", () => {
  const rows: ComputerSpace[] = [
    seen("starting"), seen("offline"), seen("unreachable"), seen("approval-pending"), afterExits(3),
    { ...seen("not-requested"), lastRefusal: "Manager is not answering" },
    { ...seen("not-requested"), lastRefusal: "unreachable" },
    { ...seen("not-requested"), lastRefusal: "disconnect refused; inspect daemon status before retrying" },
    { ...team, lastRefusal: DEFERRED, windowsActivationDeferred: true },
  ];
  for (const row of rows) {
    assert.equal(spacePresentation(row, false).word, "Reconnecting", JSON.stringify(row));
    assert.equal(spacePresentation(row, false).fix, undefined, `${JSON.stringify(row)}: no fix button, so the row shows Remove only`);
  }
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
    const word = spacePresentation(seen(observed), observed === "connected").word ?? "Working";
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
