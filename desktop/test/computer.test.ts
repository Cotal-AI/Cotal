import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { computerSpaces, withHostStartup, withRepairFlag, spacePresentation, computerSummary, spaceRowRefusal, SERVICE_START, spaceStateKnown, surfaceInputs, surfaceState, type SurfaceWord, forTerminal } from "../src/model.ts";

test("a lost machine registration keeps one Repair action after an unconfirmed close", () => {
  const space = { space: "team", desired: true, observed: "not-requested" };
  for (const [serviceIdentityNeedsRepair, sentence] of [
    ["lost", "This computer's registration in this space was lost. Repair registers it again."],
    ["unconfirmed", "The space couldn't confirm the old registration is closed, so nothing changed."],
  ] as const) {
    const row = { ...space, serviceIdentityNeedsRepair };
    assert.equal(spacePresentation(row).text, sentence);
    assert.deepEqual(spaceRowRefusal(row), { text: sentence, action: "repair", label: "Repair" });
  }
});

test("computer list follows desired intent while retaining connected local spaces", () => {
  const desired = { space: "mine", desired: true, observed: "starting" };
  const local = { space: "legacy", desired: false, observed: "connected" };
  assert.deepEqual(computerSpaces({ spaces: [desired, local] }), [desired, local]);
  assert.deepEqual(computerSpaces({ spaces: [{ ...desired, desired: false, observed: "disconnected" }, local] }), [local]);
  assert.deepEqual(computerSpaces({ spaces: [desired, local] }).map(row => row.space), ["mine", "legacy"]);
});

for (const observed of ["refused", "ended", "conflict", "credential-expired", "disconnected", "local-state-error", "reconnect-not-saved", "account-mismatch", "not-signed-in", "not-registered", "unsupported", "stopped"]) {
  test(`settled space ${observed} points to its row without promising reconnection`, () => {
    const surface = surfaceState({ rows: [{ space: "team", desired: true, observed }], anyConnected: false });
    assert.equal(surface.word, "Needs you");
    assert.equal(surface.description, "Each space below shows what happened.");
  });
}
for (const observed of ["unavailable", "credential-not-yet-valid"]) {
  test(`space ${observed} is Reconnecting and its row says so`, () => {
    assert.equal(surfaceState({ rows: [{ space: "team", desired: true, observed }], anyConnected: false }).word, "Reconnecting");
  });
}

test("computer rows use observed account state and actionable refusal", () => {
  const row = { space: "mine", desired: true, observed: "connected" };
  assert.equal(spacePresentation(row).text, "Starting this space. Cotal keeps trying by itself.");
  assert.equal(spacePresentation(row, true).text, "Connected to this space.");
  assert.equal(spacePresentation({ ...row, observed: "approval-pending" }).text, "Waiting for the space owner to approve this computer.");
  assert.equal(spacePresentation({ ...row, observed: "removed on this computer" }).text, "Removed on this computer");
  // A space that was just turned on reports not-requested until its Manager has booted.
  for (const observed of ["not-requested", "connecting", "starting", "restarting"]) assert.equal(spacePresentation({ ...row, observed }).text, "Starting this space. Cotal keeps trying by itself.");
  assert.equal(spacePresentation({ ...row, observed: "stopping" }).text, "This space is stopping on this computer.");
  assert.equal(spacePresentation({ ...row, observed: "refused" }).text, "Refused");
  assert.equal(spacePresentation({ ...row, observed: "ended" }).text, "Ended by the space");
  assert.equal(spacePresentation({ ...row, observed: "credential-expired" }).text, "Credential expired");
  assert.equal(spacePresentation({ ...row, observed: "disconnected" }).text, "Disconnected");
  // A Manager that lost its connection reconnects by itself; the row says why it is not connected.
  assert.equal(spacePresentation({ ...row, observed: "offline" }).text, "No internet connection");
  assert.equal(spacePresentation({ ...row, observed: "unreachable" }).text, "Can't reach this space");
  // A saved refusal is the service's own sentence; the row says the cause in plain words instead.
  assert.equal(spacePresentation({ ...row, lastRefusal: "The local space connection is held by https://cloud.cotal.ai/api/auth." }).text, "This space is set up under another sign-in on this computer.");
  assert.equal(spacePresentation({ ...row, observed: "refused", lastRefusal: "a refusal this app has never seen" }).text, "Can't connect this space.");
});

/** Every saved refusal the background service writes for an account space (bin/daemon/account-reconcile.ts). */
const SAVED_REFUSALS: Record<string, { text: string; action: string; label: string; retrying?: true }> = {
  // Until the same-account move exists, a holder that still answers leaves Remove as the row's only action.
  "The local space connection is held by https://cloud.cotal.ai/api/auth.": { text: "This space is set up under another sign-in on this computer.", action: "remove", label: "Remove" },
  "The local space connection is held by an unknown account.": { text: "This space is set up under another sign-in on this computer.", action: "remove", label: "Remove" },
  "no available application": { text: "No agent app is installed.", action: "apps", label: "Set up agent apps" },
  "not-signed-in": { text: "Sign in again to use this space.", action: "sign-in", label: "Sign in" },
  "credential-expired": { text: "Sign in again to use this space.", action: "sign-in", label: "Sign in" },
  "not-user-auth": { text: "Sign in again to use this space.", action: "sign-in", label: "Sign in" },
  "Manager is not answering": { text: "Starting this space. Cotal keeps trying by itself.", action: "check", label: "Check again", retrying: true },
  "unreachable": { text: "Can't reach this space. Cotal keeps trying by itself.", action: "check", label: "Check again", retrying: true },
  "account space is currently unavailable": { text: "Can't reach this space. Cotal keeps trying by itself.", action: "check", label: "Check again", retrying: true },
  "disconnect refused; inspect daemon status before retrying": { text: "Couldn't remove this space from this computer. Cotal keeps trying by itself.", action: "check", label: "Check again", retrying: true },
  "local removal could not stop the space; inspect daemon status": { text: "Couldn't remove this space from this computer.", action: "check", label: "Check again" },
  "space connection refused; inspect daemon status": { text: "Can't connect this space.", action: "repair", label: "Repair" },
  "not-registered": { text: "Can't connect this space.", action: "repair", label: "Repair" },
  "refused": { text: "Can't connect this space.", action: "repair", label: "Repair" },
  "local-state-error": { text: "Can't connect this space.", action: "repair", label: "Repair" },
  "account-mismatch": { text: "Can't connect this space.", action: "repair", label: "Repair" },
  "ended": { text: "Can't connect this space.", action: "repair", label: "Repair" },
  // A refusal code no version of this app has mapped still ends in a true sentence and one action.
  "NEVER_SEEN_REFUSAL: run `cotal daemon setup --space mine` at https://example.test/x": { text: "Can't connect this space.", action: "repair", label: "Repair" },
};
const RAW = /`|\bcotal [a-z]|https?:\/\/|\bdaemon\b|\bManager\b|inspect |;/;

test("only a structured Windows deferred-activation refusal offers background service Restart", () => {
  const row = { space: "mine", desired: true, observed: "refused", lastRefusal: "An arbitrary service diagnostic." };
  const deferred = { ...row, windowsActivationDeferred: true as const };
  assert.deepEqual(spaceRowRefusal(deferred), {
    text: "The installed release takes effect the next time the background service starts.",
    action: "restart-service",
    label: "Restart background service",
  });
  assert.equal(spaceRowRefusal({ ...row, lastRefusal: "The installed release takes effect the next time the background service starts." })?.action, "repair");
  assert.equal(spaceRowRefusal({ ...row, lastRefusal: "an update is in progress, retry in a minute" })?.action, "repair");
});

test("each saved space refusal shows one plain sentence and one action, never the service's text", () => {
  const row = { space: "mine", desired: true, observed: "not-requested" };
  const views = Object.entries(SAVED_REFUSALS).map(([lastRefusal, expected]) => {
    const view = spaceRowRefusal({ ...row, lastRefusal });
    assert.ok(view, lastRefusal);
    return [view, expected] as const;
  });
  assert.equal(views.length, 18);
  for (const [view, expected] of views) assert.deepEqual(view, expected);
  assert.deepEqual(views.filter(([view]) => RAW.test(view.text) || RAW.test(view.label)), []);
  assert.equal(new Set(views.map(([view]) => view.text)).size, 8);
  // A confirmed custody recovery keeps its own button, and the row names no sign-in address.
  const recovery = spaceRowRefusal({ ...row, lastRefusal: "The local space connection is held by https://old.example/api/auth.", custodyRecovery: { holder: "https://old.example/api/auth", candidate: "b".repeat(64) } });
  assert.deepEqual(recovery, { text: "This space is set up under another sign-in on this computer.", action: "recover", label: "Move to this account" });
});

test("a daemon text that names a web address is for a terminal, so the window does not show it", () => {
  assert.equal(forTerminal("the service stopped at https://cloud.cotal.ai/api/auth"), true);
  assert.equal(forTerminal("The background service did not answer. Check the host connection before retrying."), false);
});

test("window title and tray share one summary of the listed spaces", () => {
  const row = { space: "mine", desired: true, observed: "connecting" };
  assert.equal(computerSummary([], false), "idle");
  assert.equal(computerSummary([{ ...row, desired: false, observed: "removed on this computer" }], false), "idle");
  assert.equal(computerSummary([row], false), "starting");
  // Turning a space on, and a Manager winding down, are not failures.
  assert.equal(computerSummary([{ ...row, observed: "not-requested" }], false), "starting");
  assert.equal(computerSummary([{ ...row, observed: "stopping" }], false), "starting");
  assert.equal(computerSummary([{ ...row, observed: "refused" }], false), "attention");
  assert.equal(computerSummary([row, { ...row, space: "other", observed: "disconnected" }], false), "starting");
  // The row shows the saved refusal, so the title and tray must not say Starting.
  assert.equal(computerSummary([{ ...row, lastRefusal: "Manager is not answering" }], false), "attention");
  assert.equal(computerSummary([{ ...row, observed: "refused" }], true), "connected");
  // A lost connection names itself before other problems, because it can cause them.
  assert.equal(computerSummary([{ ...row, observed: "offline" }], false), "offline");
  assert.equal(computerSummary([{ ...row, observed: "unreachable" }], false), "unreachable");
  assert.equal(computerSummary([{ ...row, observed: "refused" }, { ...row, space: "other", observed: "unreachable" }, { ...row, space: "third", observed: "offline" }], false), "offline");
  assert.equal(computerSummary([{ ...row, observed: "refused" }, { ...row, space: "other", observed: "unreachable" }], false), "unreachable");
  assert.equal(computerSummary([{ ...row, observed: "offline" }], true), "connected");
});

test("every space state the daemon can report has a decided label", () => {
  const protocol = readFileSync(new URL("../../bin/daemon/protocol.ts", import.meta.url), "utf8");
  const members = (declaration: RegExp) => [...(declaration.exec(protocol)?.[1] ?? "").matchAll(/"([^"]+)"/g)].map(match => match[1]!);
  const service = members(/export type ServiceConnectionState =([^;]+);/);
  const manager = members(/export interface HostedManager \{[\s\S]*?\n  readonly state: ([^;]+);/);
  const connection = members(/export interface ManagerConnection \{[\s\S]*?\n  readonly state: ([^;]+);/);
  assert.equal(service.length, 18);
  assert.equal(manager.length, 6);
  assert.deepEqual(connection, ["offline", "unreachable"]);
  // The daemon reports an answering Manager as connected, and a lost connection by its kind.
  const reported = [...new Set([...service, ...manager.filter(state => state !== "answering"), ...connection])];
  assert.equal(reported.length, 24);
  assert.deepEqual(reported.filter(state => !spaceStateKnown(state)), []);
  assert.equal(spaceStateKnown("a state added later"), false);
});

test("a machine service that is registering is not shown as waiting for the space owner", () => {
  const APPROVAL = "Waiting for the space owner to approve this computer.";
  assert.equal(spaceStateKnown("registering"), true);
  const rows = [
    { space: "mine", desired: true, observed: "connected", machineService: "registering" },
    { space: "mine", desired: true, observed: "starting", machineService: "registering" },
    { space: "mine", desired: true, observed: "registering" },
  ];
  for (const row of rows) {
    assert.doesNotMatch(spacePresentation(row).text, /approv|space owner/i, JSON.stringify(row));
    assert.doesNotMatch(spacePresentation(row, true).text, /approv|space owner/i, JSON.stringify(row));
  }
  assert.equal(spacePresentation(rows[1]!).text, "Starting this space. Cotal keeps trying by itself.");
  assert.equal(spacePresentation(rows[2]!).text, "Starting this space. Cotal keeps trying by itself.");
  assert.equal(spacePresentation({ ...rows[1]!, machineService: "approval-pending" }).text, APPROVAL);
  assert.equal(spacePresentation({ ...rows[0]!, machineService: "approval-pending" }, true).text, "Connected. Sharing computer status needs owner approval.");
});

test("the headline leaves a starting space out and counts the refused ones (#12689)", () => {
  const connected = (space: string) => ({ space, desired: true, observed: "connected" });
  const refused = (space: string) => ({ space, desired: true, observed: "connected", lastRefusal: "The connector could not start." });
  // What the service reports while an agent host has not answered yet: the list words this row "Starting this space".
  const starting = { space: "slow", desired: true, observed: "approval-pending", lastRefusal: "Manager is not answering" };
  assert.equal(spaceRowRefusal(starting)?.text, "Starting this space. Cotal keeps trying by itself.");
  const headline = (rows: Parameters<typeof surfaceState>[0]["rows"]) => {
    const state = surfaceState(surfaceInputs({ account: { spaces: [...rows] } }, rows, true));
    return [state.word, state.dot, state.title, state.description];
  };
  assert.deepEqual(headline([connected("one"), connected("two"), starting]),
    ["Reconnecting", "waiting", "This computer is starting", "It connects by itself once the spaces are ready."], "a space that is only starting does not need the person");
  assert.deepEqual(headline([connected("one"), refused("two")]),
    ["Needs you", "problem", "Can't connect to one of your spaces", "Each space below shows what happened."], "one refused beside a connected space");
  assert.deepEqual(headline([connected("one"), refused("two"), refused("three"), starting]),
    ["Needs you", "problem", "Can't connect to 2 of your spaces", "Each space below shows what happened."], "a starting space is not counted as refused");
  assert.deepEqual(headline([refused("one"), refused("two")]),
    ["Needs you", "problem", "Can't connect to your spaces", "Each space below shows what happened."], "nothing connected keeps today's headline");
  assert.deepEqual(headline([starting]),
    ["Reconnecting", "waiting", "This computer is starting", "It connects by itself once the spaces are ready."], "a lone starting space is Reconnecting");
});

test("one state feeds the window, the pill, the dot and the tray", () => {
  const row = { space: "mine", desired: true, observed: "connected" };
  const words: SurfaceWord[] = ["Working", "Reconnecting", "Needs you"];
  const cases: { name: string; input: Parameters<typeof surfaceState>[0]; word: SurfaceWord; dot: "ok" | "waiting" | "problem" }[] = [
    { name: "a space answers", input: { rows: [row], anyConnected: true }, word: "Working", dot: "ok" },
    { name: "a ready row does not hide a refused space", input: { rows: [row, { space: "other", desired: true, observed: "connected", lastRefusal: "The connector could not start." }], anyConnected: true }, word: "Needs you", dot: "problem" },
    { name: "every desired row is refused", input: { rows: [{ space: "one", desired: true, observed: "connected", lastRefusal: "Held by another sign-in." }, { space: "two", desired: true, observed: "connected", lastRefusal: "Held by another sign-in." }], anyConnected: true }, word: "Needs you", dot: "problem" },
    { name: "a space is starting", input: { rows: [{ ...row, observed: "starting" }], anyConnected: false }, word: "Reconnecting", dot: "waiting" },
    { name: "the network is off", input: { rows: [{ ...row, observed: "offline" }], anyConnected: false }, word: "Reconnecting", dot: "waiting" },
    { name: "a space is not answering", input: { rows: [{ ...row, observed: "unreachable" }], anyConnected: false }, word: "Reconnecting", dot: "waiting" },
    { name: "sign-in is required", input: { rows: [], anyConnected: false, signInRequired: true }, word: "Needs you", dot: "problem" },
    { name: "the service is stopped", input: { rows: [], anyConnected: false, service: "stopped" }, word: "Needs you", dot: "problem" },
    { name: "an update is running", input: surfaceInputs({ generation: { state: "preparing" } }, [row], true), word: "Working", dot: "ok" },
    { name: "nothing is set up", input: { rows: [], anyConnected: false, service: "not-set-up" }, word: "Needs you", dot: "problem" },
    { name: "the disk is full", input: { rows: [row], anyConnected: true, diskFull: true }, word: "Needs you", dot: "problem" },
    { name: "a repair is reported", input: { rows: [row], anyConnected: true, repairNeeded: true }, word: "Needs you", dot: "problem" },
    { name: "no space can run", input: { rows: [{ ...row, desired: false, observed: "removed on this computer" }], anyConnected: false }, word: "Working", dot: "ok" },
  ];
  for (const item of cases) {
    const state = surfaceState(item.input);
    assert.equal(state.word, item.word, item.name);
    assert.equal(state.dot, item.dot, `${item.name} dot follows the word`);
    assert.equal(words.includes(state.word), true, `${item.name} uses one of the three words`);
    assert.equal(/daemon|generation|Needs attention/.test(`${state.word} ${state.title}`), false, `${item.name} uses no internal word`);
  }
  assert.equal(cases.length, 13, "every input has a row");
  assert.equal(surfaceState({ rows: [], anyConnected: false, accountKnown: true }).title, "This computer is connected to your account", "signed in with no spaces keeps its title");
  assert.equal(surfaceState({ rows: [{ space: "mine", desired: false, observed: "removed on this computer" }], anyConnected: false }).title, "No space is using this computer", "the last space removed keeps the idle title");
  assert.equal(surfaceState({ rows: [], anyConnected: false, diskFull: true }).description, "Free up space on this computer. Cotal continues by itself once there is room.");
  assert.equal(surfaceState({ rows: [], anyConnected: false, service: "stopped" }).description, "Start it to manage agents on this computer.");
  assert.equal(surfaceState({ rows: [], anyConnected: false, signInRequired: true, computerRemoved: true }).description, "This computer was removed from your account. Sign in to add it back.");
  assert.deepEqual(surfaceState({ rows: [], anyConnected: false, signedOut: true }), { word: "Needs you", dot: "problem", title: "You signed out", description: "Sign in to use this computer from your spaces again.", cause: "signed-out" }, "deliberate sign-out needs the person and says You signed out");
  assert.equal(surfaceState({ rows: [], anyConnected: false, signedOut: true, service: "stopped" }).title, "The background service is stopped", "a stopped service still names itself after sign-out");
  const signedOutInputs = surfaceInputs({ account: { mode: "signed-out", idpUrl: "https://cotal.cloud/api/auth", spaces: [] } }, [], false);
  assert.equal(signedOutInputs.signedOut && !signedOutInputs.signInRequired, true, "deliberate sign-out is distinct from sign-in-required");
  assert.equal(surfaceInputs({ account: { mode: "signed-out", spaces: [] } }, [], false).signedOut, false, "never-signed-in account status is not a deliberate sign-out");
  const frame = { diskFull: true, generation: { installed: "2", running: "1", waiting: "preparing" }, recovery: { code: "DAEMON_LOST" }, account: { mode: "sign-in-required", reason: "computer-removed" } };
  const read = surfaceInputs(frame, [row], true);
  assert.equal(read.diskFull && !("updating" in read) && read.repairNeeded && read.signInRequired && read.computerRemoved, true, "the frame's fields reach the shared state");
  const dropped = surfaceInputs({}, [row], true);
  assert.equal(dropped.diskFull || "updating" in dropped || dropped.repairNeeded || dropped.signInRequired, false, "a frame without the fields does not invent them");
  const bothRefused = [{ space: "one", desired: true, observed: "connected", lastRefusal: "Held." }, { space: "two", desired: true, observed: "connected", lastRefusal: "Held." }];
  const refused = surfaceInputs({ account: { spaces: bothRefused } }, bothRefused, true);
  assert.equal(refused.anyConnected, false, "answering Managers do not connect refused rows");
  assert.equal(surfaceState(refused).title, "Can't connect to your spaces");
  assert.deepEqual(SERVICE_START, { op: "start" }, "the stopped card and the tray send one Start request");
});

const KEEPS_STOPPING = "This space's agent host keeps stopping while it starts. Cotal keeps trying by itself.";
const STARTING = "Starting this space. Cotal keeps trying by itself.";
// The row the service reports for a host that is started again after each exit: the machine status
// service waits for an approval nobody can give, and the service saved "Manager is not answering".
const afterExits = (exitsInARow?: number) =>
  ({ space: "slow", desired: true, observed: "starting", machineService: "approval-pending", lastRefusal: "Manager is not answering", ...(exitsInARow === undefined ? {} : { exitsInARow }) });

test("a space whose agent host exited at start twice in a row says it keeps stopping, with no Check again", () => {
  for (const count of [undefined, 0, 1]) {
    assert.equal(spacePresentation(afterExits(count)).text, STARTING, `${count} exits keep today's sentence`);
    assert.deepEqual(spaceRowRefusal(afterExits(count)), { text: STARTING, action: "check", label: "Check again", retrying: true });
  }
  for (const count of [2, 3, 12]) {
    assert.equal(spacePresentation(afterExits(count)).text, KEEPS_STOPPING, `${count} exits in a row`);
    // The service is already retrying, so Check again changes nothing. Every row keeps its own Remove.
    assert.deepEqual(spaceRowRefusal(afterExits(count)), { text: KEEPS_STOPPING, action: "remove", label: "Remove", retrying: true });
  }
});

test("the keeps-stopping sentence comes ahead of the approval sentence, and fewer than two exits change nothing", () => {
  const waiting = (exitsInARow: number, observed = "starting") => ({ space: "slow", desired: true, observed, machineService: "approval-pending", exitsInARow });
  const APPROVAL = "Waiting for the space owner to approve this computer.";
  for (const count of [0, 1]) {
    assert.equal(spacePresentation(waiting(count)).text, APPROVAL, `${count} exits: a pending approval still says so`);
    assert.equal(spacePresentation(waiting(count, "approval-pending")).text, APPROVAL);
  }
  assert.equal(spacePresentation(waiting(2)).text, KEEPS_STOPPING);
  assert.equal(spacePresentation(waiting(2, "approval-pending")).text, KEEPS_STOPPING);
  // A space taken off this computer, or one whose connection was lost, keeps naming that.
  const plain = (observed: string, desired = true) => ({ space: "slow", desired, observed, exitsInARow: 3 });
  assert.equal(spacePresentation(plain("removed on this computer")).text, "Removed on this computer");
  assert.equal(spacePresentation(plain("unreachable")).text, "Can't reach this space");
  assert.equal(spacePresentation(plain("offline")).text, "No internet connection");
  assert.equal(spacePresentation(plain("starting", false)).text, "Starting this space. Cotal keeps trying by itself.", "a space that is not wanted here does not say its host keeps stopping");
  // Only a row that would read as starting changes: another saved refusal keeps its own sentence and button.
  const signedOut = { space: "slow", desired: true, observed: "starting", lastRefusal: "not-signed-in", exitsInARow: 3 };
  assert.equal(spacePresentation(signedOut).text, "Sign in again to use this space.");
  assert.equal(spaceRowRefusal(signedOut)?.label, "Sign in");
});

test("the headline still counts a space whose agent host keeps stopping as starting, so it is not a second refusal", () => {
  const connected = { space: "one", desired: true, observed: "connected" };
  const headline = (rows: Parameters<typeof surfaceState>[0]["rows"]) => {
    const state = surfaceState(surfaceInputs({ account: { spaces: [...rows] } }, rows, true));
    return [state.word, state.dot, state.title];
  };
  for (const count of [1, 2, 6]) {
    assert.deepEqual(headline([connected, afterExits(count)]), ["Reconnecting", "waiting", "This computer is starting"], `${count} exits`);
    assert.deepEqual(headline([afterExits(count)]), ["Reconnecting", "waiting", "This computer is starting"], `${count} exits, alone`);
  }
});

test("a space row takes the count of exits in a row from its own agent host and from nothing else", () => {
  const row = { space: "slow", desired: true, observed: "starting" };
  assert.deepEqual(withHostStartup(row, [{ space: "slow", exitsInARow: 3 }]), { ...row, exitsInARow: 3 });
  assert.deepEqual(withHostStartup(row, [{ space: "slow", exitsInARow: 0 }]), { ...row, exitsInARow: 0 }, "zero is a count");
  assert.equal(withHostStartup(row, [{ space: "other", exitsInARow: 3 }]), row, "another space's host gives nothing");
  assert.equal(withHostStartup(row, [{ space: "slow" }]), row, "a host that reports no count gives nothing");
  assert.equal(withHostStartup(row, [{ space: "slow", exitsInARow: "3" }]), row, "only a number counts");
  assert.equal(withHostStartup(row, []), row);
  assert.equal(spacePresentation(withHostStartup({ ...row, lastRefusal: "Manager is not answering" }, [{ space: "slow", exitsInARow: 2 }])).text, "This space's agent host keeps stopping while it starts. Cotal keeps trying by itself.");
});

test("a launch-ready space that asks for a registration repair keeps the headline Working and points the description at the row", () => {
  const ready = (space: string, more: object = {}) => ({ space, desired: true, observed: "connected", ...more });
  const needsRepair = (space: string) => ready(space, { serviceIdentityNeedsRepair: "lost" as const });
  const shown = (rows: Parameters<typeof surfaceState>[0]["rows"]) => {
    const state = surfaceState({ ...surfaceInputs({ account: { spaces: [...rows] } }, rows, true), readySpaces: new Set(rows.map(row => row.space)) });
    return [state.word, state.dot, state.title, state.description];
  };
  const CONNECTED = ["Working", "ok", "This computer is connected"];
  assert.deepEqual(shown([ready("a"), needsRepair("b")]), [...CONNECTED, "One space below needs a repair."], "one row");
  assert.deepEqual(shown([needsRepair("a")]), [...CONNECTED, "One space below needs a repair."], "alone");
  assert.deepEqual(shown([ready("a"), needsRepair("b"), needsRepair("c")]), [...CONNECTED, "2 spaces below need a repair."], "two rows");
  assert.deepEqual(shown([needsRepair("a"), needsRepair("b"), needsRepair("c"), needsRepair("d")]), [...CONNECTED, "4 spaces below need a repair."], "four rows");
  assert.deepEqual(shown([ready("a"), ready("b")]), [...CONNECTED, "Your spaces can use the agent applications on this computer."], "no row asks for a repair");
  // The count is the launch-ready rows that ask for the repair and have no saved refusal, and nothing else.
  assert.deepEqual(shown([ready("a"), { ...needsRepair("b"), lastRefusal: "space connection refused; inspect daemon status" }]),
    ["Needs you", "problem", "Can't connect to one of your spaces", "Each space below shows what happened."], "a saved refusal keeps the existing path");
  assert.deepEqual(shown([ready("a"), needsRepair("b"), { ...needsRepair("c"), lastRefusal: "space connection refused; inspect daemon status" }]),
    ["Needs you", "problem", "Can't connect to one of your spaces", "Each space below shows what happened."], "a refused row beside a repair row keeps the existing path");
  assert.equal(shown([ready("a"), { ...needsRepair("b"), desired: false }])[3], "Your spaces can use the agent applications on this computer.", "a space not wanted here is not counted");
  assert.equal(shown([ready("a"), { ...needsRepair("b"), observed: "removed on this computer" }])[3], "Your spaces can use the agent applications on this computer.", "a removed space is not counted");
});

test("the headline's rows take only the registration repair from the rows the window enriched", () => {
  const raw = { space: "slow", desired: true, observed: "connected" };
  const shown = (row: object) => new Map([["slow", { ...raw, ...row }]]);
  assert.deepEqual(withRepairFlag(raw, shown({ serviceIdentityNeedsRepair: "lost" as const })), { ...raw, serviceIdentityNeedsRepair: "lost" });
  assert.deepEqual(withRepairFlag(raw, shown({ serviceIdentityNeedsRepair: "damaged" as const, hostingNeedsRepair: true as const, exitsInARow: 3 })), { ...raw, serviceIdentityNeedsRepair: "damaged" }, "no other flag comes with it");
  assert.equal(withRepairFlag(raw, shown({ hostingNeedsRepair: true as const })), raw, "a row with no registration repair is returned as it is");
  assert.equal(withRepairFlag(raw, new Map()), raw, "a row the window has not listed is returned as it is");
});
