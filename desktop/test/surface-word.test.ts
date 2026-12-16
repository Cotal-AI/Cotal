import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import type { ComputerSpace, Frame, Request } from "../src/model.ts";

const { JSDOM } = createRequire(import.meta.url)("jsdom");

type Word = "Working" | "Reconnecting" | "Needs you";
type Dot = "ok" | "waiting" | "problem";
interface Surface { word: Word; dot: Dot; title: string; description: string; openRow?: string }
interface SurfaceInput { rows: ComputerSpace[]; anyConnected: boolean; readySpaces?: ReadonlySet<string>; verified?: boolean; accountKnown?: boolean; managerStarting?: boolean; signedOut?: boolean; signInRequired?: boolean; computerRemoved?: boolean; service?: "stopped" | "not-set-up"; updating?: boolean; diskFull?: boolean; repairNeeded?: boolean }
interface Button { text: string; action: string; label: string }
interface ModelApi {
  surfaceState(input: SurfaceInput): Surface;
  spaceWord(row: ComputerSpace, ready?: boolean, updating?: boolean): Word | undefined;
  computerSpaceState(row: ComputerSpace, ready?: boolean, updating?: boolean): string;
  spaceRowRefusal(row: ComputerSpace): Button;
  refusalView(code: string): { title: string; description: string; action: string; label: string };
  spaceStateKnown(observed: string): boolean;
  rowFix(row: ComputerSpace, ready?: boolean, updating?: boolean): Button | undefined;
  serviceSilence(error: { code?: string; native?: string; detail?: Record<string, unknown> } | undefined): boolean;
  serviceSilenceSurface(expired: boolean): Surface & { fix?: { action: string; label: string } };
}
interface HoldApi {
  SILENCE_MS: number;
  observeSilence(memory: object | undefined, silent: boolean, now: number): { expired: boolean; memory: object | undefined };
  HOLD_MS: number;
  holdSurface<T extends { word: Word }>(memory: object | undefined, raw: T, now: number, manual?: boolean): { surface: T; memory: object };
}
const model = () => import("../src/model.ts") as unknown as Promise<ModelApi>;
// A variable path: the typecheck does not resolve it, so it stays green while the module is absent.
const HOLD_MODULE = "../src/surface-hold.ts";
const holdModule = () => import(HOLD_MODULE) as Promise<HoldApi>;
const source = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

const WORDS: Word[] = ["Working", "Reconnecting", "Needs you"];
const DOT: Record<Word, Dot> = { Working: "ok", Reconnecting: "waiting", "Needs you": "problem" };
const INTERNAL = ["Starting", "Updating", "Offline", "Can't connect", "Service stopped", "Repair needed", "Not set up", "Disk full", "Sign in required"];
const BANNED = /\bbusy\b|waiting to update|will update when idle|cannot update because/i;
const UPDATE_TITLE = "Cotal is updating";
const UPDATE_SENTENCE = "Your agents keep running.";
const OWNER_SENTENCE = "Waiting for the space owner to approve this computer.";
const SPAWN_SCOPE = "The broker refused the Manager status request. This account can host the Manager, but the space owner must grant its CLI actor the spawn scope to read status.";

const team: ComputerSpace = { space: "team", desired: true, observed: "connected" };
const readyTeam = new Set(["team"]);
const noneReady = new Set<string>();
const afterExits = (exitsInARow: number): ComputerSpace => ({ space: "slow", desired: true, observed: "starting", machineService: "approval-pending", lastRefusal: "Manager is not answering", exitsInARow });
const seen = (observed: string): ComputerSpace => ({ space: "team", desired: true, observed });
/** One computer reading with the given rows. `ready` names the spaces whose Manager is launch-ready. */
const reading = (rows: ComputerSpace[], ready: ReadonlySet<string> = noneReady, more: Partial<SurfaceInput> = {}): SurfaceInput =>
  ({ rows, anyConnected: ready.size > 0, verified: ready.size > 0, accountKnown: true, readySpaces: ready, ...more });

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

// Every input the computer word takes today, its new word, and whether a person must act.
const COMPUTER: { name: string; input: SurfaceInput; word: Word; act: boolean }[] = [
  { name: "every space connected and confirmed", input: reading([team], readyTeam), word: "Working", act: false },
  { name: "nothing is switched on, the account is known", input: { rows: [], anyConnected: false, accountKnown: true }, word: "Working", act: false },
  { name: "a verified Manager and no rows", input: { rows: [], anyConnected: true, verified: true }, word: "Working", act: false },
  { name: "the only space is not wanted here", input: { rows: [{ ...team, desired: false, observed: "removed on this computer" }], anyConnected: false }, word: "Working", act: false },
  { name: "the network is off", input: reading([seen("offline")]), word: "Reconnecting", act: false },
  { name: "a space does not answer", input: reading([seen("unreachable")]), word: "Reconnecting", act: false },
  { name: "the network is off during an update", input: reading([seen("offline")], noneReady, { updating: true }), word: "Reconnecting", act: false },
  { name: "a space is starting", input: reading([seen("starting")]), word: "Reconnecting", act: false },
  { name: "a connected space whose Manager is not ready", input: reading([team], noneReady, { anyConnected: true }), word: "Reconnecting", act: false },
  { name: "the Manager is starting and no account is known", input: { rows: [], anyConnected: false, managerStarting: true }, word: "Reconnecting", act: false },
  { name: "a Manager that is not answering", input: reading([{ space: "slow", desired: true, observed: "approval-pending", lastRefusal: "Manager is not answering" }]), word: "Reconnecting", act: false },
  { name: "an agent host that keeps stopping", input: reading([afterExits(3)]), word: "Reconnecting", act: false },
  { name: "waiting for the space owner", input: reading([seen("approval-pending")]), word: "Reconnecting", act: false },
  { name: "an update beside a connected space", input: reading([team], readyTeam, { updating: true }), word: "Working", act: false },
  { name: "an update while a space is starting", input: reading([seen("starting")], noneReady, { updating: true }), word: "Working", act: false },
  { name: "an update while a Manager restarts", input: reading([seen("restarting")], noneReady, { updating: true }), word: "Working", act: false },
  { name: "sign-in is required", input: { rows: [], anyConnected: false, signInRequired: true }, word: "Needs you", act: true },
  { name: "the computer was removed", input: { rows: [], anyConnected: false, signInRequired: true, computerRemoved: true }, word: "Needs you", act: true },
  { name: "the person stopped the service", input: { rows: [], anyConnected: false, service: "stopped" }, word: "Needs you", act: true },
  { name: "the person stopped the service after signing out", input: { rows: [], anyConnected: false, signedOut: true, service: "stopped" }, word: "Needs you", act: true },
  { name: "the computer is not set up", input: { rows: [], anyConnected: false, service: "not-set-up" }, word: "Needs you", act: true },
  { name: "no account and no Manager", input: { rows: [], anyConnected: false }, word: "Needs you", act: true },
  { name: "the person signed out", input: { rows: [], anyConnected: false, signedOut: true }, word: "Needs you", act: true },
  { name: "the disk is full", input: reading([team], readyTeam, { diskFull: true }), word: "Needs you", act: true },
  { name: "a repair that cannot finish alone", input: reading([team], readyTeam, { repairNeeded: true }), word: "Needs you", act: true },
  { name: "a refused space beside a working one", input: reading([team, { space: "other", desired: true, observed: "connected", lastRefusal: "The connector could not start." }], readyTeam), word: "Needs you", act: true },
  { name: "every space refused", input: reading([{ ...team, lastRefusal: "Held by another sign-in." }, { space: "two", desired: true, observed: "connected", lastRefusal: "Held by another sign-in." }], noneReady, { anyConnected: true }), word: "Needs you", act: true },
  { name: "a space that needs a registration repair and has no Manager", input: reading([{ ...seen("not-requested"), serviceIdentityNeedsRepair: "lost" }]), word: "Needs you", act: true },
  { name: "a space whose agent host needs a repair", input: reading([{ ...seen("not-requested"), hostingNeedsRepair: true }]), word: "Needs you", act: true },
  { name: "a space that must be withdrawn", input: reading([{ ...seen("not-requested"), withdrawalNeeded: true }]), word: "Needs you", act: true },
  { name: "a removed space that another sign-in holds", input: reading([{ ...seen("removed on this computer"), custodyRecovery: { holder: "https://old.example/api/auth", candidate: "b".repeat(64) } }]), word: "Needs you", act: true },
  { name: "a space with no agent app", input: reading([{ ...seen("not-requested"), lastRefusal: "no available application" }]), word: "Needs you", act: true },
  { name: "a space the person must sign in to again", input: reading([{ ...seen("not-requested"), lastRefusal: "not-signed-in" }]), word: "Needs you", act: true },
  { name: "a refusal this app has never seen", input: reading([{ ...seen("not-requested"), lastRefusal: "NEVER_SEEN_REFUSAL" }]), word: "Needs you", act: true },
  { name: "a saved unreachable refusal", input: reading([{ ...seen("not-requested"), lastRefusal: "unreachable" }]), word: "Reconnecting", act: false },
  { name: "a space the service keeps trying to remove", input: reading([{ ...seen("not-requested"), lastRefusal: "disconnect refused; inspect daemon status before retrying" }]), word: "Reconnecting", act: false },
  // One rule: a request beside a working Manager stays on its row. The same row with no working Manager is computer-wide.
  { name: "a closed approval beside a working Manager", input: reading([{ ...team, lastRefusal: "proposal-expired" }], readyTeam), word: "Working", act: false },
  { name: "the same closed approval with no working Manager", input: reading([{ ...team, lastRefusal: "proposal-expired" }]), word: "Needs you", act: true },
  { name: "a registration repair beside a working Manager", input: reading([{ ...team, serviceIdentityNeedsRepair: "damaged" }], readyTeam), word: "Working", act: false },
  { name: "the same registration repair with no working Manager", input: reading([{ ...team, serviceIdentityNeedsRepair: "damaged" }]), word: "Needs you", act: true },
  { name: "an installed release that waits for a restart, its Manager not confirmed", input: reading([{ ...team, lastRefusal: "The installed release takes effect the next time the background service starts.", windowsActivationDeferred: true }], readyTeam), word: "Reconnecting", act: false },
];

test("every input the computer word takes today maps to one of the three words and its dot", async () => {
  const { surfaceState } = await model();
  for (const item of COMPUTER) {
    const state = surfaceState(item.input);
    assert.equal(state.word, item.word, item.name);
    assert.equal(state.dot, DOT[item.word], `${item.name}: the dot follows the word`);
    assert.equal(item.act, item.word === "Needs you", `${item.name}: Needs you only where a person acts`);
    assert.ok(state.title && state.description, `${item.name}: a title and a sentence`);
    assert.doesNotMatch(`${state.title} ${state.description}`, BANNED, item.name);
  }
});

test("an update in progress is Working, with one sentence that says nothing about waiting", async () => {
  const { surfaceState } = await model();
  for (const input of [reading([team], readyTeam, { updating: true }), reading([seen("starting")], noneReady, { updating: true }), reading([seen("connecting")], noneReady, { updating: true })]) {
    const state = surfaceState(input);
    assert.equal(state.word, "Working");
    assert.equal(state.title, UPDATE_TITLE);
    assert.equal(state.description, UPDATE_SENTENCE);
  }
});

test("a request beside a working Manager leaves the computer Working and the same request with no working Manager turns it to Needs you", async () => {
  const { surfaceState, spaceWord } = await model();
  const requests: ComputerSpace[] = [
    { ...team, lastRefusal: "proposal-expired" },
    { ...team, lastRefusal: "proposal-refused" },
    { ...team, serviceIdentityNeedsRepair: "lost" },
    { ...team, serviceIdentityNeedsRepair: "unconfirmed" },
  ];
  for (const row of requests) {
    const label = JSON.stringify(row);
    assert.equal(spaceWord(row, true), "Needs you", `${label}: the row asks for the person`);
    assert.equal(surfaceState(reading([row], readyTeam)).word, "Working", `${label}: beside a working Manager`);
    assert.equal(surfaceState(reading([team, { ...row, space: "second" }], new Set(["team", "second"]))).word, "Working", `${label}: a second space with a working Manager`);
    assert.equal(surfaceState(reading([row])).word, "Needs you", `${label}: with no working Manager`);
    assert.equal(surfaceState(reading([team, { ...row, space: "second" }], readyTeam)).word, "Needs you", `${label}: the second space has no working Manager`);
  }
});

test("a computer-wide fix is Needs you whatever the spaces say", async () => {
  const { surfaceState } = await model();
  for (const more of [{ diskFull: true }, { signInRequired: true }, { signInRequired: true, computerRemoved: true }, { service: "stopped" as const }, { service: "not-set-up" as const }, { repairNeeded: true }]) {
    assert.equal(surfaceState(reading([team], readyTeam, more)).word, "Needs you", JSON.stringify(more));
  }
});

// Every state a space row can be in, the word it gets, and the word the computer gets from that row alone.
type RowCase = { observed: string; ready?: boolean; word: Word | undefined; computer: Word };
const ROW_STATES: RowCase[] = [
  { observed: "connected", ready: true, word: "Working", computer: "Working" },
  { observed: "connected", ready: false, word: "Reconnecting", computer: "Reconnecting" },
  { observed: "not-requested", word: "Reconnecting", computer: "Reconnecting" },
  { observed: "connecting", word: "Reconnecting", computer: "Reconnecting" },
  { observed: "starting", word: "Reconnecting", computer: "Reconnecting" },
  { observed: "registering", word: "Reconnecting", computer: "Reconnecting" },
  { observed: "restarting", word: "Reconnecting", computer: "Reconnecting" },
  { observed: "stopping", word: "Reconnecting", computer: "Reconnecting" },
  { observed: "offline", word: "Reconnecting", computer: "Reconnecting" },
  { observed: "unreachable", word: "Reconnecting", computer: "Reconnecting" },
  { observed: "unavailable", word: "Reconnecting", computer: "Reconnecting" },
  { observed: "credential-not-yet-valid", word: "Reconnecting", computer: "Reconnecting" },
  { observed: "approval-pending", word: "Reconnecting", computer: "Reconnecting" },
  { observed: "refused", word: "Needs you", computer: "Needs you" },
  { observed: "conflict", word: "Needs you", computer: "Needs you" },
  { observed: "account-mismatch", word: "Needs you", computer: "Needs you" },
  { observed: "not-registered", word: "Needs you", computer: "Needs you" },
  { observed: "not-signed-in", word: "Needs you", computer: "Needs you" },
  { observed: "credential-expired", word: "Needs you", computer: "Needs you" },
  { observed: "local-state-error", word: "Needs you", computer: "Needs you" },
  { observed: "reconnect-not-saved", word: "Needs you", computer: "Needs you" },
  // Only Remove helps here. Alone, no row is Working or Reconnecting, so the computer needs the person too.
  { observed: "ended", word: "Needs you", computer: "Needs you" },
  { observed: "disconnected", word: "Needs you", computer: "Needs you" },
  { observed: "stopped", word: "Needs you", computer: "Needs you" },
  { observed: "unsupported", word: "Needs you", computer: "Needs you" },
  { observed: "removed on this computer", word: undefined, computer: "Working" },
];

test("every space state the daemon reports has a row word, and the computer takes its word from the rows", async () => {
  const { spaceWord, surfaceState } = await model();
  const protocol = source("../../bin/daemon/protocol.ts");
  const members = (declaration: RegExp) => [...(declaration.exec(protocol)?.[1] ?? "").matchAll(/"([^"]+)"/g)].map(match => match[1]!);
  const reported = new Set([
    ...members(/export type ServiceConnectionState =([^;]+);/),
    ...members(/export interface HostedManager \{[\s\S]*?\n  readonly state: ([^;]+);/).map(state => state === "answering" ? "connected" : state),
    ...members(/export interface ManagerConnection \{[\s\S]*?\n  readonly state: ([^;]+);/),
    "removed on this computer",
  ]);
  const listed = new Set(ROW_STATES.map(item => item.observed));
  assert.deepEqual([...reported].filter(state => !listed.has(state)), [], "a reported state with no decided word");
  assert.deepEqual([...listed].filter(state => !reported.has(state)), [], "a decided word for a state the daemon does not report");
  for (const item of ROW_STATES) {
    const row = seen(item.observed);
    const label = `${item.observed}${item.ready ? " (ready)" : ""}`;
    const word = spaceWord(row, item.ready === true);
    assert.equal(word, item.word, `${label}: row word`);
    const ready = item.ready ? readyTeam : noneReady;
    assert.equal(surfaceState(reading([row], ready)).word, item.computer, `${label}: computer word`);
  }
});

test("a row that only Remove can fix leaves the computer Working beside a working space and turns it to Needs you when it is the only kind of row", async () => {
  const { surfaceState } = await model();
  for (const observed of ["ended", "disconnected", "stopped", "unsupported"]) {
    const gone = { ...seen(observed), space: "gone" };
    assert.equal(surfaceState(reading([team, gone], readyTeam)).word, "Working", `${observed} beside a working space`);
    assert.equal(surfaceState(reading([gone])).word, "Needs you", `${observed} alone`);
    assert.equal(surfaceState(reading([gone, { ...gone, space: "also gone" }])).word, "Needs you", `${observed} twice`);
  }
});

test("when no row is Working or Reconnecting and a row needs the person, the computer needs the person and its one button opens that row", async () => {
  const { surfaceState, spaceWord } = await model();
  const gone: ComputerSpace = { ...seen("ended"), space: "gone" };
  const refused: ComputerSpace = { ...seen("refused"), space: "refused" };
  const open = (rows: ComputerSpace[], ready: ReadonlySet<string> = noneReady, more: Partial<SurfaceInput> = {}) => {
    const state = surfaceState(reading(rows, ready, more));
    return [state.word, state.openRow];
  };
  assert.deepEqual(open([gone]), ["Needs you", "gone"], "one row");
  assert.deepEqual(open([refused, gone]), ["Needs you", "refused"], "two rows: the first one in the list");
  assert.deepEqual(open([gone, refused]), ["Needs you", "gone"], "two rows: the first one in the list, whichever kind");
  assert.deepEqual(open([{ ...seen("starting"), space: "slow" }, gone]), ["Reconnecting", undefined], "a Reconnecting row beside it");
  assert.deepEqual(open([{ ...seen("offline"), space: "away" }, gone]), ["Reconnecting", undefined], "a lost connection beside it");
  assert.deepEqual(open([team, gone], readyTeam), ["Working", undefined], "a Working row beside it");
  // A computer-wide fix has its own button; it never opens a row.
  for (const more of [{ diskFull: true }, { signInRequired: true }, { service: "stopped" as const }, { repairNeeded: true }]) {
    assert.deepEqual(open([gone], noneReady, more), ["Needs you", undefined], JSON.stringify(more));
  }
  // Every row of the table that needs the person and is wanted here, with nothing working beside it.
  const asked = REFUSALS.filter(item => item.word === "Needs you" && item.ready !== true && item.row.desired);
  assert.ok(asked.length >= 15, "the table lists the rows");
  for (const item of asked) {
    assert.equal(spaceWord(item.row), "Needs you", item.name);
    assert.deepEqual(open([item.row]), ["Needs you", item.row.space], item.name);
  }
  for (const state of [open([team], readyTeam), open([]), open([seen("starting")])]) assert.equal(state[1], undefined, "a computer that is not Needs you opens no row");
});

// Saved refusals and flags the service reports for a row, with the word and the one button each keeps today.
const REFUSALS: { name: string; row: ComputerSpace; word: Word; ready?: boolean; label: string }[] = [
  { name: "held by another sign-in", row: { ...seen("not-requested"), lastRefusal: "The local space connection is held by https://cloud.cotal.ai/api/auth." }, word: "Needs you", label: "Remove" },
  { name: "held by an unknown account", row: { ...seen("not-requested"), lastRefusal: "The local space connection is held by an unknown account." }, word: "Needs you", label: "Remove" },
  { name: "another sign-in that can be moved", row: { ...seen("not-requested"), lastRefusal: "The local space connection is held by https://old.example/api/auth.", custodyRecovery: { holder: "https://old.example/api/auth", candidate: "b".repeat(64) } }, word: "Needs you", label: "Move to this account" },
  { name: "no agent app", row: { ...seen("not-requested"), lastRefusal: "no available application" }, word: "Needs you", label: "Set up agent apps" },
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
  { name: "space connection refused", row: { ...seen("not-requested"), lastRefusal: "space connection refused; inspect daemon status" }, word: "Needs you", label: "Repair" },
  { name: "a refusal never seen", row: { ...seen("not-requested"), lastRefusal: "NEVER_SEEN_REFUSAL: run `cotal daemon setup --space mine`" }, word: "Needs you", label: "Repair" },
  { name: "approval request expired", row: { ...seen("starting"), lastRefusal: "proposal-expired" }, word: "Needs you", label: "Ask again" },
  { name: "approval request declined", row: { ...seen("starting"), lastRefusal: "proposal-refused" }, word: "Needs you", label: "Ask again" },
  { name: "approval expired beside a working Manager", row: { ...team, lastRefusal: "proposal-expired" }, word: "Needs you", ready: true, label: "Ask again" },
  { name: "a lost registration", row: { ...seen("not-requested"), serviceIdentityNeedsRepair: "lost" }, word: "Needs you", label: "Repair" },
  { name: "a damaged registration", row: { ...seen("not-requested"), serviceIdentityNeedsRepair: "damaged" }, word: "Needs you", label: "Repair" },
  { name: "a registration the space could not confirm closed", row: { ...seen("not-requested"), serviceIdentityNeedsRepair: "unconfirmed" }, word: "Needs you", label: "Repair" },
  { name: "a registration repair beside a working Manager", row: { ...team, serviceIdentityNeedsRepair: "lost" }, word: "Needs you", ready: true, label: "Repair" },
  { name: "an agent host that needs a repair", row: { ...seen("not-requested"), hostingNeedsRepair: true }, word: "Needs you", label: "Repair" },
  { name: "a space that must be withdrawn", row: { ...seen("not-requested"), withdrawalNeeded: true }, word: "Needs you", label: "Remove" },
  { name: "a removal that needs a repair", row: { ...seen("not-requested"), desired: false, removalNeedsRepair: true }, word: "Needs you", label: "Repair" },
  { name: "a removal that failed", row: { ...seen("not-requested"), desired: false, removal: { state: "failed" } }, word: "Needs you", label: "Repair" },
  { name: "a removal that left local records unusable", row: { ...seen("local-state-error"), desired: false }, word: "Needs you", label: "Repair" },
  { name: "a space that will not reconnect after a restart", row: seen("reconnect-not-saved"), word: "Needs you", label: "Repair" },
];

test("each saved refusal and repair flag has its row word and keeps its one button", async () => {
  const { spaceWord, spaceRowRefusal } = await model();
  for (const item of REFUSALS) {
    assert.equal(spaceWord(item.row, item.ready === true), item.word, `${item.name}: row word`);
    assert.equal(spaceRowRefusal(item.row).label, item.label, `${item.name}: its one button`);
  }
});

test("a space whose removal is running is Reconnecting and a space taken off this computer has no word", async () => {
  const { spaceWord } = await model();
  assert.equal(spaceWord({ ...seen("connected"), desired: false, removal: { state: "running" } }, true), "Reconnecting");
  assert.equal(spaceWord(seen("removed on this computer")), undefined);
});

const DEFERRED = "The installed release takes effect the next time the background service starts.";
const ROW_UPDATING = "Cotal is updating. This space is connected.";

test("a deferred marker alone never makes a row Working: the Manager serving the space must be confirmed", async () => {
  const { spaceWord, computerSpaceState } = await model();
  // What the service reports: the attempted start was refused and carries the marker (bin/daemon/manager.ts, refuse and status).
  const refused: ComputerSpace = { ...team, observed: "refused", lastRefusal: DEFERRED, windowsActivationDeferred: true };
  const connectedLooking: ComputerSpace = { ...team, lastRefusal: DEFERRED, windowsActivationDeferred: true };
  for (const [name, row] of [["refused", refused], ["connected-looking", connectedLooking]] as const) {
    assert.equal(spaceWord(row, false), "Reconnecting", `${name}: the marker alone`);
    assert.equal(spaceWord(row, false, true), "Reconnecting", `${name}: the marker with an update in progress`);
    assert.equal(computerSpaceState(row, false), "Cotal is updating this space. It connects again by itself.", `${name}: the owner's sentence`);
    assert.doesNotMatch(computerSpaceState(row, false), /agents keep running|takes effect|next time|starting|is connected/i, `${name}: it claims nothing about agents, a start or a connection`);
  }
});

test("a deferred row is Working only when the Manager serving the space is confirmed now, and then its row says so with no button", async () => {
  const { spaceWord, computerSpaceState, rowFix, surfaceState } = await model();
  const row: ComputerSpace = { ...team, windowsActivationDeferred: true };
  assert.equal(spaceWord(row, true), "Working");
  assert.equal(computerSpaceState(row, true), ROW_UPDATING);
  assert.equal(rowFix(row, true), undefined, "no Restart on the row; Settings keeps it");
  assert.equal(surfaceState(reading([row], readyTeam)).word, "Working");
  assert.equal(surfaceState(reading([row], readyTeam)).description, "Your spaces can use the agent applications on this computer.", "the computer sentence is the one the owner set, unchanged here");
});

test("evidence that is not the serving Manager's own current answer never makes a deferred row Working", async () => {
  const { spaceWord, surfaceState } = await model();
  const refused: ComputerSpace = { ...team, observed: "refused", lastRefusal: DEFERRED, windowsActivationDeferred: true };
  // Readiness cached from before the update: the space is still listed as ready, the current row is the refused start.
  assert.equal(surfaceState(reading([refused], readyTeam)).word, "Reconnecting", "cached readiness beside a refused row");
  assert.equal(surfaceState(reading([{ ...team, lastRefusal: DEFERRED, windowsActivationDeferred: true }], readyTeam)).word, "Reconnecting", "cached readiness beside a row that still reads connected");
  // Another space's reply: its readiness does not carry over.
  const other: ComputerSpace = { ...team, space: "other" };
  assert.equal(surfaceState(reading([{ ...refused, space: "deferred" }, other], new Set(["other"]))).word, "Reconnecting", "another space's reply");
  assert.equal(spaceWord({ ...refused, space: "deferred" }, false), "Reconnecting");
  // The update itself, and the installation's success, are not readiness either.
  assert.equal(surfaceState(reading([{ ...refused }], noneReady, { updating: false, anyConnected: true, verified: true })).word, "Reconnecting", "an installation that went through, nothing answering");
});

test("a space that is only passing through a state while the Manager moves to a new version is Working", async () => {
  const { spaceWord } = await model();
  for (const observed of ["starting", "restarting", "connecting"]) assert.equal(spaceWord(seen(observed), false, true), "Working", observed);
  assert.equal(spaceWord(team, false, true), "Working", "connected, Manager not ready yet");
  for (const observed of ["offline", "unreachable"]) assert.equal(spaceWord(seen(observed), false, true), "Reconnecting", `${observed} stays Reconnecting`);
  assert.equal(spaceWord(seen("refused"), false, true), "Needs you");
  assert.equal(spaceWord({ ...seen("starting"), lastRefusal: "proposal-expired" }, false, true), "Needs you");
});

test("a space the service reports as unavailable says it keeps trying, and a lost connection keeps its own sentence", async () => {
  const { computerSpaceState } = await model();
  assert.equal(computerSpaceState(seen("unavailable")), "Can't reach this space. Cotal keeps trying by itself.");
  assert.equal(computerSpaceState(seen("unreachable")), "Can't reach this space", "unchanged");
});

test("a space waiting for its owner says so in one true sentence, and a working space beside that request stays Working", async () => {
  const { spaceWord, computerSpaceState } = await model();
  assert.equal(computerSpaceState(seen("approval-pending")), OWNER_SENTENCE);
  assert.equal(computerSpaceState({ ...seen("starting"), machineService: "approval-pending" }), OWNER_SENTENCE);
  const working: ComputerSpace = { ...team, machineService: "approval-pending" };
  assert.equal(spaceWord(working, true), "Working");
  assert.ok(computerSpaceState(working, true).includes(OWNER_SENTENCE));
});

test("no space row ever claims that the agents kept running", async () => {
  const { computerSpaceState } = await model();
  const rows: [ComputerSpace, boolean, boolean][] = [
    [seen("starting"), false, true], [seen("restarting"), false, true], [seen("connecting"), false, true], [team, false, true], [team, true, true],
    [{ ...team, windowsActivationDeferred: true }, true, false], [{ ...team, windowsActivationDeferred: true }, false, false], [{ ...team, windowsActivationDeferred: true }, false, true],
  ];
  for (const [row, ready, updating] of rows) assert.doesNotMatch(computerSpaceState(row, ready, updating), /agents keep running/i, JSON.stringify([row.observed, ready, updating]));
  const deferred = { ...team, windowsActivationDeferred: true as const };
  assert.equal(computerSpaceState(deferred, true, true), ROW_UPDATING, "a row while the service updates and its Manager is confirmed");
  assert.equal(computerSpaceState(deferred, false, true), "Cotal is updating this space. It connects again by itself.", "and when it is not confirmed");
  assert.equal(computerSpaceState(seen("starting"), false, true), "Cotal is updating this space. It connects again by itself.", "a passing row while the service updates");
  assert.equal(computerSpaceState(team, false, true), "Cotal is updating this space. It connects again by itself.");
});

test("no sentence a person reads is one of the internal words", async () => {
  const { computerSpaceState } = await model();
  const rows = [...ROW_STATES.map(item => [seen(item.observed), item.ready === true] as const), ...REFUSALS.map(item => [item.row, item.ready === true] as const)];
  for (const [row, ready] of rows) {
    const sentence = computerSpaceState(row, ready);
    assert.equal(INTERNAL.includes(sentence), false, `${JSON.stringify(row)} reads "${sentence}"`);
    assert.doesNotMatch(sentence, /registering/i, JSON.stringify(row));
    assert.doesNotMatch(sentence, BANNED, JSON.stringify(row));
    assert.ok(sentence.trim(), JSON.stringify(row));
  }
});

test("no sentence on the recovery screen says that an update waits for agents", async () => {
  const { refusalView } = await model();
  const view = refusalView("VERSION_MISMATCH");
  assert.doesNotMatch(`${view.title} ${view.description}`, /\bwait|\buntil\b|\bidle\b|\bbusy\b|\bbecause\b|\bwill update\b/i);
  assert.deepEqual([view.action, view.label], ["connect", "Restart background service"], "its one button stays");
});

test("a service that does not answer is Reconnecting, and its sentence says Cotal is restarting it and asks nothing of the person", async () => {
  const { SURFACE_COPY } = await import("../src/surface-copy.ts");
  const copy = SURFACE_COPY["service-unreachable"];
  assert.equal(copy.word, "Reconnecting");
  assert.equal(copy.title, "The background service is restarting");
  assert.equal(copy.description, "Cotal reconnects by itself.");
  assert.doesNotMatch(`${copy.title} ${copy.description}`, /\b(?:Start|Choose|Press|Click|Run|Repair)\b/, "nothing is asked of the person");
});

test("a Reconnecting row offers no fix button, and the other words keep the one button they have", async () => {
  const { rowFix, spaceWord, spaceRowRefusal } = await model();
  for (const item of REFUSALS) {
    const fix = rowFix(item.row, item.ready === true);
    if (item.word === "Reconnecting") assert.equal(fix, undefined, `${item.name}: Reconnecting shows no button`);
    else assert.equal(fix?.label, item.label, `${item.name}: its one button`);
  }
  for (const observed of ["starting", "restarting", "connecting", "offline", "unreachable", "approval-pending", "stopping"]) {
    assert.equal(spaceWord(seen(observed)), "Reconnecting", observed);
    assert.equal(rowFix(seen(observed)), undefined, `${observed}: no button`);
  }
  assert.equal(spaceRowRefusal({ ...seen("not-requested"), lastRefusal: "Manager is not answering" }).label, "Check again", "the label table itself is unchanged");
});

const SPAWN_SENTENCE = "The space owner needs to allow this computer to start agents in this space. Cotal starts it as soon as they do.";
const SPAWN_ROW: ComputerSpace = { space: "owner", desired: true, observed: "refused", lastRefusal: SPAWN_SCOPE };

test("a space the space owner must allow is Needs you on its row, with Check again and the Manager-start retry", async () => {
  const { spaceWord, rowFix, spaceRowRefusal, computerSpaceState } = await model();
  assert.equal(spaceWord(SPAWN_ROW, false), "Needs you");
  assert.equal(computerSpaceState(SPAWN_ROW, false), SPAWN_SENTENCE);
  assert.deepEqual(spaceRowRefusal(SPAWN_ROW), { text: SPAWN_SENTENCE, action: "retry-manager", label: "Check again" });
  assert.deepEqual(rowFix(SPAWN_ROW, false), { text: SPAWN_SENTENCE, action: "retry-manager", label: "Check again" }, "its one button stays, and it is the retry that starts the Manager");
});

test("the computer word for a space the space owner must allow follows the general rule, alone and mixed", async () => {
  const { surfaceState } = await model();
  const alone = surfaceState(reading([SPAWN_ROW]));
  assert.equal(alone.word, "Needs you", "alone: no row is Working or Reconnecting");
  assert.equal(alone.openRow, "owner", "its button opens that row");
  const starting = { ...seen("starting"), space: "slow" };
  assert.equal(surfaceState(reading([SPAWN_ROW, starting])).word, "Reconnecting", "beside a Reconnecting row");
  assert.equal(surfaceState(reading([SPAWN_ROW, starting])).openRow, undefined);
  assert.equal(surfaceState(reading([SPAWN_ROW, team], readyTeam)).word, "Working", "beside a working Manager it stays on its row");
  assert.equal(surfaceState(reading([SPAWN_ROW, { ...SPAWN_ROW, space: "second" }])).word, "Needs you", "two of them");
});

test("a Manager start that outlasts its bound needs the person unless its cause is the network", async () => {
  const { startOutcome } = await model() as unknown as { startOutcome(manager: { state: string; observedAt?: string; connection?: { state: "offline" | "unreachable"; reason: string } }, now: number): { word: Word; fix?: string } };
  const now = Date.parse("2026-12-10T12:00:00Z");
  const startedAgo = (ms: number) => new Date(now - ms).toISOString();
  assert.deepEqual(startOutcome({ state: "starting", observedAt: startedAgo(1_000) }, now), { word: "Reconnecting" }, "inside its bound");
  assert.deepEqual(startOutcome({ state: "starting", observedAt: startedAgo(89_999) }, now), { word: "Reconnecting" }, "just inside");
  assert.deepEqual(startOutcome({ state: "starting", observedAt: startedAgo(90_000) }, now), { word: "Needs you", fix: "Repair" }, "at the bound, no network cause");
  assert.deepEqual(startOutcome({ state: "starting", observedAt: startedAgo(600_000) }, now), { word: "Needs you", fix: "Repair" }, "far past it");
  for (const state of ["offline", "unreachable"] as const) {
    const connection = { state, reason: "this computer cannot look up the space" };
    assert.deepEqual(startOutcome({ state: "starting", observedAt: startedAgo(600_000), connection }, now), { word: "Reconnecting" }, `${state}: Repair cannot fix the network, however long it lasts`);
  }
  assert.deepEqual(startOutcome({ state: "starting" }, now), { word: "Reconnecting" }, "no start time means no bound has passed");
});

test("a Reconnecting row keeps Remove as its constant action and nothing else, whatever the cause", async () => {
  const { rowFix, spaceWord } = await model();
  const rows: ComputerSpace[] = [
    seen("starting"), seen("offline"), seen("unreachable"), seen("approval-pending"), afterExits(3),
    { ...seen("not-requested"), lastRefusal: "Manager is not answering" },
    { ...seen("not-requested"), lastRefusal: "unreachable" },
    { ...seen("not-requested"), lastRefusal: "disconnect refused; inspect daemon status before retrying" },
    { ...team, lastRefusal: DEFERRED, windowsActivationDeferred: true },
  ];
  for (const row of rows) {
    assert.equal(spaceWord(row, false), "Reconnecting", JSON.stringify(row));
    assert.equal(rowFix(row, false), undefined, `${JSON.stringify(row)}: no fix button, so the row shows Remove only`);
  }
});

test("the local service's silence counts from its first silent reading, lasts 2 minutes, is not restarted by later readings, and one answer ends it", async () => {
  const { SILENCE_MS, observeSilence } = await holdModule();
  assert.equal(SILENCE_MS, 120_000);
  let memory: object | undefined;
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

test("only the local service's own silence counts, and nothing else starts the 2 minutes", async () => {
  const { serviceSilence } = await model();
  for (const error of [{ code: "NOT_ANSWERING" }, { code: "DAEMON_LOST" }, { code: "NOT_RUNNING", detail: { installed: true } }, { code: "OPERATION_UNKNOWN", native: "NOT_ANSWERING" }]) assert.equal(serviceSilence(error), true, JSON.stringify(error));
  for (const error of [undefined, {}, { code: "NOT_RUNNING", detail: { installed: true, stopped: "by-you" } }, { code: "NOT_RUNNING", detail: { installed: false } }, { code: "NOT_RUNNING" }, { code: "VERSION_MISMATCH" }, { code: "DISK_FULL" }, { code: "OFFLINE" }, { code: "SPACE_UNREACHABLE" }, { code: "CONFLICT" }]) {
    assert.equal(serviceSilence(error), false, JSON.stringify(error));
  }
});

test("a silent service is Reconnecting with no button until 2 minutes, then Needs you with Repair", async () => {
  const { serviceSilenceSurface } = await model();
  const quiet = serviceSilenceSurface(false);
  assert.equal(quiet.word, "Reconnecting");
  assert.equal(quiet.dot, "waiting");
  assert.equal(quiet.title, "The background service is restarting");
  assert.equal(quiet.description, "Cotal reconnects by itself.");
  assert.equal(quiet.fix, undefined, "Reconnecting never shows a button");
  const down = serviceSilenceSurface(true);
  assert.equal(down.word, "Needs you");
  assert.equal(down.dot, "problem");
  assert.deepEqual(down.fix, { action: "repair", label: "Repair" }, "the one button that fixes it");
  assert.equal(down.title, "Can't reach the background service", "this title stays for the Needs you case only");
  assert.equal(down.description, "The background service isn't answering. Repair gets it running again.", "the app owner's sentence");
  assert.doesNotMatch(`${down.title} ${down.description}`, /restarting|by itself|\bbusy\b|waiting to update/i, "it no longer says Cotal is handling it");
  assert.ok(down.title && down.description);
});

test("a service older than the app: the word still follows the spaces' own confirmed readiness", async () => {
  const { surfaceState } = await model();
  // The app is newer than the running service. surfaceState is told nothing about it: only the spaces decide.
  const older = (rows: ComputerSpace[], ready: ReadonlySet<string>, more: Partial<SurfaceInput> = {}) => surfaceState(reading(rows, ready, more));
  assert.equal(older([team], readyTeam).word, "Working", "spaces Working");
  assert.equal(older([seen("starting")], noneReady).word, "Reconnecting", "spaces not confirmed");
  assert.equal(older([team], noneReady, { anyConnected: true }).word, "Reconnecting", "connected but its Manager is not confirmed");
  assert.equal(older([{ ...team, lastRefusal: "The connector could not start." }], noneReady, { anyConnected: true }).word, "Needs you", "a space that needs the person");
  assert.equal(older([team, { ...seen("refused"), space: "second" }], readyTeam).word, "Needs you", "a space with no working Manager of its own that needs the person turns the computer, as without an older service");
  assert.equal(older([team, { ...seen("ended"), space: "second" }], readyTeam).word, "Working", "a space only Remove helps stays on its row beside a working Manager");
  assert.equal(older([team], readyTeam, { updating: true }).word, "Working");
});

test("the window: an app newer than the running service says Cotal is updating with no card, only when the spaces are Working", async () => {
  const output = await build({ root: fileURLToPath(new URL("..", import.meta.url)), logLevel: "silent", build: { write: false } });
  assert.ok(!Array.isArray(output) && "output" in output);
  const bundle = output.output.find((file) => file.type === "chunk" && file.isEntry);
  assert.ok(bundle && "code" in bundle);
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8").replace(/<script\b[^>]*><\/script>/g, "");
  const cases: { name: string; manager: Record<string, unknown>; row: Record<string, unknown>; word: Word }[] = [
    { name: "spaces Working", manager: { state: "answering", instanceId: "m1", connectors: [{ agent: "claude", state: "available" }] }, row: { observed: "connected" }, word: "Working" },
    { name: "spaces not confirmed", manager: { state: "starting", observedAt: new Date().toISOString() }, row: { observed: "starting" }, word: "Reconnecting" },
    { name: "a space that needs the person", manager: { state: "answering", instanceId: "m1", connectors: [{ agent: "claude", state: "available" }] }, row: { observed: "connected", lastRefusal: "The connector could not start." }, word: "Needs you" },
  ];
  for (const item of cases) {
    const dom = new JSDOM(html, { url: "http://localhost/", pretendToBeVisual: true, runScripts: "outside-only" });
    const win = dom.window;
    const doc = win.document as Document;
    const callbacks = new Map<number, (frame: unknown) => void>();
    let callback = 0;
    const status = { state: "ready", version: "0.164.14", managers: [{ space: "first", ...item.manager }], account: { mode: "account", hostSupport: "supported", spaces: [{ space: "first", desired: true, ...item.row }] } };
    win.setTimeout = () => 1;
    win.clearTimeout = () => {};
    win.isTauri = true;
    win.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
    win.__TAURI_INTERNALS__ = {
      transformCallback: (fn: (frame: unknown) => void) => { callbacks.set(++callback, fn); return callback; },
      unregisterCallback() {},
      async invoke(cmd: string, args: { request?: Request; onEvent?: { id: number } } = {}) {
        if (cmd === "first_paint") return true;
        if (cmd === "set_connection_state" || cmd === "set_update_notice") return;
        if (cmd === "plugin:event|listen" || cmd === "plugin:deep-link|get_current" || cmd === "desktop_presence" || cmd === "app_update_receipt" || cmd === "app_update_check" || cmd === "app_update_apply") return cmd === "desktop_presence" ? { loginEnabled: true, relocationOffer: false, pinOffer: false, pinMessage: "" } : cmd === "app_update_check" || cmd === "app_update_apply" ? { phase: "unconfigured" } : null;
        assert.equal(cmd, "daemon_request");
        const req = args.request!;
        if (req.op === "about") return { v: 1, event: "result", ok: true, result: { machine: "test", version: "0.164.15", platform: "darwin", arch: "arm64", memoryBytes: 0 } };
        if (req.op === "status") return { v: 1, event: "result", ok: true, result: status };
        if (req.op === "service-status") return { v: 1, event: "result", ok: true, result: { space: "first", state: "connecting" } };
        if (req.op === "status-watch") return { v: 1, event: "result", ok: false, error: { code: "VERSION_MISMATCH", message: "The running daemon and this app have different versions.", native: { code: "UNKNOWN_OP", detail: { watchMode: "refused-unknown-op", appVersion: "0.164.15", daemonVersion: "0.164.14" } } }, result: { status } };
        if (req.op === "spaces") return { v: 1, event: "result", ok: true, result: { signedInProviders: ["https://cloud.cotal.ai/api/auth"], spaces: [{ space: "first", label: "First", mode: "user", idp: "https://cloud.cotal.ai/api/auth", catalogId: "sp_first", kind: "team", role: "owner" }] } };
        throw new Error(`Unexpected request ${req.op}`);
      },
    };
    const settle = async () => { for (let i = 0; i < 40; i++) await new Promise<void>((resolve) => setImmediate(resolve)); };
    try {
      win.eval(bundle.code);
      await settle();
      assert.equal(doc.getElementById("sidebar-status-word")!.textContent, item.word, item.name);
      assert.equal(doc.getElementById("recovery-panel")!.hidden, true, `${item.name}: the main screen never asks a person to act for an update`);
      if (item.word === "Working") {
        assert.equal(doc.getElementById("connection-title")!.textContent, "Cotal is updating", item.name);
        assert.equal(doc.getElementById("connection-description")!.textContent, "Your agents keep running.", item.name);
      } else {
        assert.notEqual(doc.getElementById("connection-title")!.textContent, "Cotal is updating", `${item.name}: the normal rules decide`);
      }
      doc.getElementById("view-settings")!.click();
      await settle();
      assert.equal(doc.getElementById("settings-service-row")!.hidden, false, `${item.name}: the card is in Settings`);
      assert.equal(doc.getElementById("settings-service-fix")!.textContent, "Restart background service", item.name);
    } finally { win.close(); }
  }
});

test("unknown or unconfirmed access is never Working", async () => {
  const { surfaceState, spaceWord, computerSpaceState, spaceStateKnown } = await model();
  assert.equal(spaceStateKnown("a state added later"), false);
  const refusedTeam: ComputerSpace = { ...team, lastRefusal: "The connector could not start." };
  // `confirmed` is what the window passes for the row: its Manager is launch-ready.
  const cases: { name: string; row: ComputerSpace; confirmed: boolean; input: SurfaceInput }[] = [
    { name: "a state this app has no decision for", row: seen("a state added later"), confirmed: true, input: reading([seen("a state added later")], readyTeam) },
    { name: "an empty state", row: seen(""), confirmed: true, input: reading([seen("")], readyTeam) },
    { name: "connected, but the Manager is not launch-ready", row: team, confirmed: false, input: reading([team], noneReady, { anyConnected: true }) },
    { name: "connected, but no Manager is confirmed anywhere", row: team, confirmed: false, input: reading([team], readyTeam, { anyConnected: false, verified: false }) },
    { name: "connected with a saved refusal", row: refusedTeam, confirmed: true, input: reading([refusedTeam], noneReady, { anyConnected: true }) },
    { name: "an unknown state beside a confirmed space", row: seen("a state added later"), confirmed: false, input: reading([{ ...team, space: "good" }, { ...seen("a state added later"), space: "odd" }], new Set(["good"])) },
  ];
  for (const item of cases) {
    const word = spaceWord(item.row, item.confirmed);
    assert.ok(word === undefined || WORDS.includes(word), `${item.name}: the row has one of the three words`);
    assert.notEqual(word, "Working", `${item.name}: row`);
    assert.notEqual(computerSpaceState(item.row, item.confirmed), "Connected", `${item.name}: sentence`);
    const state = surfaceState(item.input);
    assert.ok(WORDS.includes(state.word), `${item.name}: the computer has one of the three words`);
    assert.notEqual(state.word, "Working", `${item.name}: computer`);
    assert.notEqual(state.dot, "ok", `${item.name}: the dot is not green`);
  }
  assert.notEqual(surfaceState({ rows: [], anyConnected: false }).word, "Working", "no account and no verified Manager");
});

const surfaceOf = (word: Word, label = word as string): Surface => ({ word, dot: DOT[word], title: `${label} title`, description: `${label} sentence` });
const WORKING = surfaceOf("Working"), RECONNECTING = surfaceOf("Reconnecting"), NEEDS = surfaceOf("Needs you");

async function shownAt(steps: readonly (readonly [number, Surface, boolean?])[]): Promise<Word[]> {
  const { holdSurface } = await holdModule();
  let memory: object | undefined;
  return steps.map(([now, raw, manual]) => {
    const out = holdSurface(memory, raw, now, manual);
    memory = out.memory;
    return out.surface.word;
  });
}

test("a state other than Working is shown only after it has lasted 60 seconds", async () => {
  assert.equal((await holdModule()).HOLD_MS, 60_000);
  assert.deepEqual(await shownAt([[0, WORKING], [1_000, RECONNECTING], [30_000, RECONNECTING], [60_999, RECONNECTING], [61_000, RECONNECTING], [90_000, RECONNECTING]]),
    ["Working", "Working", "Working", "Working", "Reconnecting", "Reconnecting"]);
});

test("a held word keeps its own title and sentence, and the new one shows its own once shown", async () => {
  const { holdSurface } = await holdModule();
  const first = holdSurface(undefined, WORKING, 0);
  const held = holdSurface(first.memory, RECONNECTING, 10_000);
  assert.deepEqual(held.surface, WORKING);
  assert.deepEqual(holdSurface(held.memory, RECONNECTING, 70_000).surface, RECONNECTING);
});

test("asking again at the same moment, or more often, never restarts or shortens the 60 seconds", async () => {
  const { holdSurface } = await holdModule();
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

test("a Working reading in between starts the 60 seconds again", async () => {
  assert.deepEqual(await shownAt([[0, WORKING], [1_000, RECONNECTING], [40_000, RECONNECTING], [45_000, WORKING], [50_000, RECONNECTING], [109_999, RECONNECTING], [110_000, RECONNECTING]]),
    ["Working", "Working", "Working", "Working", "Working", "Working", "Reconnecting"]);
});

test("the first reading is shown at once, whatever it is", async () => {
  for (const raw of [WORKING, RECONNECTING, NEEDS]) assert.equal((await shownAt([[0, raw]]))[0], raw.word);
});

test("Needs you is not delayed, and leaving it is shown at once", async () => {
  assert.deepEqual(await shownAt([[0, WORKING], [1_000, NEEDS], [2_000, RECONNECTING], [3_000, NEEDS], [4_000, WORKING]]),
    ["Working", "Needs you", "Reconnecting", "Needs you", "Working"]);
});

test("a manual check shows the current state at once, and the state it shows stays", async () => {
  assert.deepEqual(await shownAt([[0, WORKING], [1_000, RECONNECTING], [2_000, RECONNECTING, true], [3_000, RECONNECTING]]),
    ["Working", "Working", "Reconnecting", "Reconnecting"]);
  assert.deepEqual(await shownAt([[0, WORKING], [1_000, RECONNECTING], [2_000, RECONNECTING]]), ["Working", "Working", "Working"], "the same readings without the check");
  assert.deepEqual(await shownAt([[0, RECONNECTING], [1_000, WORKING, true]]), ["Reconnecting", "Working"]);
});

test("an outage longer than 10 minutes stays Reconnecting and never becomes Needs you", async () => {
  const { surfaceState } = await model();
  for (const observed of ["offline", "unreachable"]) {
    const outage = surfaceState(reading([seen(observed)]));
    assert.equal(outage.word, "Reconnecting", observed);
    const { holdSurface } = await holdModule();
    let memory = holdSurface(undefined, surfaceState(reading([team], readyTeam)), 0).memory;
    const words: Word[] = [];
    for (let now = 1_000; now <= 12 * 60_000; now += 15_000) {
      const out = holdSurface(memory, outage, now);
      memory = out.memory;
      words.push(out.surface.word);
      assert.equal(out.surface.dot === "problem", false, `${observed} at ${now} ms`);
    }
    assert.equal(words.includes("Needs you"), false, observed);
    assert.equal(words.at(-1), "Reconnecting", `${observed} after 12 minutes`);
    assert.equal(words.slice(0, 3).every(word => word === "Working"), true, `${observed} is still held in the first 45 seconds`);
  }
});

test("each space row is held on its own clock", async () => {
  const { holdSurface } = await holdModule();
  const { spaceWord } = await model();
  const memories = new Map<string, object>();
  const show = (space: string, observed: string, now: number) => {
    const word = spaceWord(seen(observed), observed === "connected") ?? "Working";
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

test("the window and the tray show one word, hold a drop for 60 seconds, and stay Reconnecting through a long outage", async () => {
  const output = await build({ root: fileURLToPath(new URL("..", import.meta.url)), logLevel: "silent", build: { write: false } });
  assert.ok(!Array.isArray(output) && "output" in output);
  const bundle = output.output.find((file) => file.type === "chunk" && file.isEntry);
  assert.ok(bundle && "code" in bundle);
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8").replace(/<script\b[^>]*><\/script>/g, "");
  const dom = new JSDOM(html, { url: "http://localhost/", pretendToBeVisual: true, runScripts: "outside-only" });
  const win = dom.window;
  const doc = win.document as Document;
  const tray: Record<string, unknown>[] = [];
  const callbacks = new Map<number, (frame: unknown) => void>();
  let callback = 0;
  let now = 1_000_000;
  let pushStatus: ((status: Record<string, unknown>) => void) | undefined;
  const account = (observed: string) => ({ mode: "account", hostSupport: "supported", spaces: [{ space: "first", desired: true, observed }] });
  const statusFor = (observed: string) => ({ state: "ready", version: "0.164.15", managers: [{ space: "first", state: "answering", instanceId: "m1", connectors: [{ agent: "claude", state: "available" }], ...(observed === "connected" ? {} : { connection: { state: observed, reason: "this computer cannot look up cotal.cloud" } }) }], account: account(observed) });
  win.Date.now = () => now;
  win.setTimeout = () => 1;
  win.clearTimeout = () => {};
  win.isTauri = true;
  win.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
  win.__TAURI_INTERNALS__ = {
    transformCallback: (fn: (frame: unknown) => void) => { callbacks.set(++callback, fn); return callback; },
    unregisterCallback() {},
    async invoke(cmd: string, args: { request?: Request; label?: string; connected?: boolean; onEvent?: { id: number } } = {}) {
      if (cmd === "first_paint") return true;
      if (cmd === "plugin:event|listen" || cmd === "plugin:deep-link|get_current" || cmd === "desktop_presence" || cmd === "set_update_notice" || cmd === "app_update_receipt" || cmd === "app_update_check" || cmd === "app_update_apply") return cmd === "desktop_presence" ? { loginEnabled: true, relocationOffer: false, pinOffer: false, pinMessage: "" } : cmd === "app_update_check" || cmd === "app_update_apply" ? { phase: "unconfigured" } : null;
      if (cmd === "set_connection_state") { tray.push({ connected: args.connected, label: args.label }); return; }
      assert.equal(cmd, "daemon_request");
      const req = args.request!;
      if (req.op === "about") return { v: 1, event: "result", ok: true, result: { machine: "test", version: "0.164.15", platform: "darwin", arch: "arm64", memoryBytes: 0 } };
      if (req.op === "status") return { v: 1, event: "result", ok: true, result: statusFor("connected") };
      if (req.op === "status-watch") {
        let index = 0;
        pushStatus = (next) => callbacks.get(args.onEvent!.id)!({ index: index++, message: { v: 1, event: "status", ok: true, watchMode: "push", result: next } satisfies Frame });
        pushStatus(statusFor("connected"));
        return await new Promise<Frame>(() => {});
      }
      if (req.op === "spaces") return { v: 1, event: "result", ok: true, result: { signedInProviders: ["https://cloud.cotal.ai/api/auth"], spaces: [{ space: "first", label: "First", mode: "user", idp: "https://cloud.cotal.ai/api/auth", catalogId: "sp_first", kind: "team", role: "owner" }] } };
      throw new Error(`Unexpected request ${req.op}`);
    },
  };
  const settle = async () => { for (let i = 0; i < 30; i++) await new Promise<void>((resolve) => setImmediate(resolve)); };
  const sidebar = () => [doc.getElementById("sidebar-status-word")!.textContent, doc.getElementById("sidebar-status-dot")!.dataset.tone, tray.at(-1)?.label];
  const lose = async (after: number) => { now += after; pushStatus!(statusFor("offline")); await settle(); };
  try {
    win.eval(bundle.code);
    await settle();
    assert.deepEqual(sidebar(), ["Working", "ok", "Working"], "every space is connected");
    await lose(0);
    assert.deepEqual(sidebar(), ["Working", "ok", "Working"], "a drop that has just begun is invisible, in the window and the tray");
    await lose(59_000);
    assert.deepEqual(sidebar(), ["Working", "ok", "Working"], "59 seconds is still invisible");
    await lose(1_001);
    assert.deepEqual(sidebar(), ["Reconnecting", "waiting", "Reconnecting"], "after 60 seconds the window, the dot and the tray agree");
    assert.equal(doc.getElementById("connection-status")!.title.startsWith("Reconnecting"), true, "the window tooltip uses the same word");
    await lose(11 * 60_000);
    assert.deepEqual(sidebar(), ["Reconnecting", "waiting", "Reconnecting"], "an outage of more than 10 minutes is still Reconnecting, never red");
    assert.doesNotMatch(doc.body.textContent ?? "", /\bbusy\b|waiting to update|will update when idle|cannot update because/i);
    pushStatus!(statusFor("connected")); await settle();
    assert.deepEqual(sidebar(), ["Working", "ok", "Working"], "a confirmed connection is Working at once");
  } finally { win.close(); }
});

test("the window: a silent background service shows Reconnecting with no button, then Needs you with Repair after 2 minutes, and one answer ends it", async () => {
  const output = await build({ root: fileURLToPath(new URL("..", import.meta.url)), logLevel: "silent", build: { write: false } });
  assert.ok(!Array.isArray(output) && "output" in output);
  const bundle = output.output.find((file) => file.type === "chunk" && file.isEntry);
  assert.ok(bundle && "code" in bundle);
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8").replace(/<script\b[^>]*><\/script>/g, "");
  const dom = new JSDOM(html, { url: "http://localhost/", pretendToBeVisual: true, runScripts: "outside-only" });
  const win = dom.window;
  const doc = win.document as Document;
  const tray: Record<string, unknown>[] = [];
  const callbacks = new Map<number, (frame: unknown) => void>();
  let callback = 0;
  let now = 2_000_000;
  let silent = false;
  const ready = { state: "ready", version: "0.164.15", managers: [{ space: "first", state: "answering", instanceId: "m1", connectors: [{ agent: "claude", state: "available" }] }], account: { mode: "account", hostSupport: "supported", spaces: [{ space: "first", desired: true, observed: "connected" }] } };
  win.Date.now = () => now;
  win.setTimeout = () => 1;
  win.clearTimeout = () => {};
  win.isTauri = true;
  win.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
  win.__TAURI_INTERNALS__ = {
    transformCallback: (fn: (frame: unknown) => void) => { callbacks.set(++callback, fn); return callback; },
    unregisterCallback() {},
    async invoke(cmd: string, args: { request?: Request; label?: string; connected?: boolean; onEvent?: { id: number } } = {}) {
      if (cmd === "first_paint") return true;
      if (cmd === "plugin:event|listen" || cmd === "plugin:deep-link|get_current" || cmd === "desktop_presence" || cmd === "set_update_notice" || cmd === "app_update_receipt" || cmd === "app_update_check" || cmd === "app_update_apply") return cmd === "desktop_presence" ? { loginEnabled: true, relocationOffer: false, pinOffer: false, pinMessage: "" } : cmd === "app_update_check" || cmd === "app_update_apply" ? { phase: "unconfigured" } : null;
      if (cmd === "set_connection_state") { tray.push({ connected: args.connected, label: args.label }); return; }
      assert.equal(cmd, "daemon_request");
      const req = args.request!;
      if (req.op === "about") return { v: 1, event: "result", ok: true, result: { machine: "test", version: "0.164.15", platform: "darwin", arch: "arm64", memoryBytes: 0 } };
      if (req.op === "status") return silent
        ? { v: 1, event: "result", ok: false, error: { code: "NOT_ANSWERING", message: "The service did not answer." } }
        : { v: 1, event: "result", ok: true, result: ready };
      if (req.op === "status-watch") return await new Promise<Frame>(() => {});
      if (req.op === "spaces") return { v: 1, event: "result", ok: true, result: { signedInProviders: ["https://cloud.cotal.ai/api/auth"], spaces: [{ space: "first", label: "First", mode: "user", idp: "https://cloud.cotal.ai/api/auth", catalogId: "sp_first", kind: "team", role: "owner" }] } };
      throw new Error(`Unexpected request ${req.op}`);
    },
  };
  const settle = async () => { for (let i = 0; i < 40; i++) await new Promise<void>((resolve) => setImmediate(resolve)); };
  const check = async () => { doc.getElementById("refresh")!.click(); await settle(); };
  const word = () => doc.getElementById("sidebar-status-word")!.textContent;
  const buttons = () => [...doc.querySelectorAll<HTMLButtonElement>(".connection-card button")].filter(button => !button.hidden && !button.closest("[hidden]")).map(button => button.textContent);
  try {
    win.eval(bundle.code);
    await settle();
    assert.equal(word(), "Working");
    silent = true;
    await check();
    assert.equal(word(), "Reconnecting", "a manual check shows the current state at once");
    assert.equal(doc.getElementById("connection-title")!.textContent, "The background service is restarting");
    assert.equal(doc.getElementById("connection-description")!.textContent, "Cotal reconnects by itself.");
    assert.equal(doc.getElementById("recovery-panel")!.hidden, true, "Reconnecting never shows a button on the card");
    assert.equal(buttons().includes("Repair") || buttons().includes("Check again") || buttons().includes("Try again") || buttons().includes("Start service"), false, `no fix button: ${JSON.stringify(buttons())}`);
    now += 119_000;
    await check();
    assert.equal(word(), "Reconnecting", "a later manual check does not restart or shorten the 2 minutes");
    assert.equal(doc.getElementById("recovery-panel")!.hidden, true);
    now += 1_000;
    await check();
    assert.equal(word(), "Needs you", "still silent after 2 minutes from the first silent reading");
    assert.equal(doc.getElementById("connection-title")!.textContent, "Can't reach the background service");
    assert.equal(doc.getElementById("sidebar-status-dot")!.dataset.tone, "problem");
    assert.equal(doc.getElementById("recovery-panel")!.hidden, false);
    assert.equal(doc.getElementById("recover")!.textContent, "Repair", "the one button that fixes it");
    assert.deepEqual(tray.at(-1), { connected: false, label: "Needs you" });
    silent = false;
    await check();
    assert.equal(word(), "Working", "one answered reading ends it");
    assert.equal(doc.getElementById("recovery-panel")!.hidden, true);
    silent = true;
    now += 5_000;
    await check();
    assert.equal(word(), "Reconnecting", "the next silence starts its 2 minutes again");
    assert.equal(doc.getElementById("recovery-panel")!.hidden, true);
  } finally { win.close(); }
});

test("the window: a start past its 90 seconds is Needs you with Repair, but not while the network is the cause", async () => {
  const output = await build({ root: fileURLToPath(new URL("..", import.meta.url)), logLevel: "silent", build: { write: false } });
  assert.ok(!Array.isArray(output) && "output" in output);
  const bundle = output.output.find((file) => file.type === "chunk" && file.isEntry);
  assert.ok(bundle && "code" in bundle);
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8").replace(/<script\b[^>]*><\/script>/g, "");
  for (const cause of [undefined, "offline", "unreachable"] as const) {
    const dom = new JSDOM(html, { url: "http://localhost/", pretendToBeVisual: true, runScripts: "outside-only" });
    const win = dom.window;
    const doc = win.document as Document;
    const callbacks = new Map<number, (frame: unknown) => void>();
    let callback = 0;
    const now = Date.now();
    const manager = { space: "first", state: "starting", restarts: 1, hostingIntent: true, reason: "waiting for the hosted Manager to initialize and register", observedAt: new Date(now - 120_000).toISOString(), ...(cause ? { connection: { state: cause, reason: "this computer cannot reach the space" } } : {}) };
    win.setTimeout = () => 1;
    win.clearTimeout = () => {};
    win.isTauri = true;
    win.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
    win.__TAURI_INTERNALS__ = {
      transformCallback: (fn: (frame: unknown) => void) => { callbacks.set(++callback, fn); return callback; },
      unregisterCallback() {},
      async invoke(cmd: string, args: { request?: Request; onEvent?: { id: number } } = {}) {
        if (cmd === "first_paint") return true;
        if (cmd === "set_connection_state" || cmd === "set_update_notice") return;
        if (cmd === "plugin:event|listen" || cmd === "plugin:deep-link|get_current" || cmd === "desktop_presence" || cmd === "app_update_receipt" || cmd === "app_update_check" || cmd === "app_update_apply") return cmd === "desktop_presence" ? { loginEnabled: true, relocationOffer: false, pinOffer: false, pinMessage: "" } : cmd === "app_update_check" || cmd === "app_update_apply" ? { phase: "unconfigured" } : null;
        assert.equal(cmd, "daemon_request");
        const req = args.request!;
        if (req.op === "about") return { v: 1, event: "result", ok: true, result: { machine: "test", version: "0.164.15", platform: "darwin", arch: "arm64", memoryBytes: 0 } };
        if (req.op === "status") return { v: 1, event: "result", ok: true, result: { state: "ready", version: "0.164.15", managers: [manager], account: { mode: "account", hostSupport: "supported", spaces: [{ space: "first", desired: true, observed: "starting" }] } } };
        if (req.op === "status-watch") return await new Promise<Frame>(() => {});
        if (req.op === "service-status") return { v: 1, event: "result", ok: true, result: { space: "first", state: "connecting" } };
        if (req.op === "spaces") return { v: 1, event: "result", ok: true, result: { signedInProviders: ["https://cloud.cotal.ai/api/auth"], spaces: [{ space: "first", label: "First", mode: "user", idp: "https://cloud.cotal.ai/api/auth", catalogId: "sp_first", kind: "team", role: "owner" }] } };
        throw new Error(`Unexpected request ${req.op}`);
      },
    };
    const settle = async () => { for (let i = 0; i < 40; i++) await new Promise<void>((resolve) => setImmediate(resolve)); };
    try {
      win.eval(bundle.code);
      await settle();
      const word = doc.getElementById("sidebar-status-word")!.textContent;
      const panel = doc.getElementById("recovery-panel")!.hidden;
      if (cause === undefined) {
        assert.equal(word, "Needs you", "past its bound with no network cause");
        assert.equal(panel, false);
        assert.equal(doc.getElementById("connection-title")!.textContent, "This space didn't start");
        assert.equal(doc.getElementById("recover")!.textContent, "Repair");
      } else {
        assert.equal(word, "Reconnecting", `${cause}: Repair cannot fix the network`);
        assert.equal(panel, true, `${cause}: no button under Reconnecting`);
      }
    } finally { win.close(); }
  }
});

test("a start that outlasted its bound says the space did not start, with the sentence it had", async () => {
  const { SURFACE_COPY } = await import("../src/surface-copy.ts") as unknown as { SURFACE_COPY: Record<string, { word: Word; title: string; description: string }> };
  assert.deepEqual(SURFACE_COPY["start-stuck"], { word: "Needs you", title: "This space didn't start", description: "Repair checks it and starts it again if it can." });
});

test("the window: a failure inside the window shows its card with Try again under any word, and the word does not change", async () => {
  const output = await build({ root: fileURLToPath(new URL("..", import.meta.url)), logLevel: "silent", build: { write: false } });
  assert.ok(!Array.isArray(output) && "output" in output);
  const bundle = output.output.find((file) => file.type === "chunk" && file.isEntry);
  assert.ok(bundle && "code" in bundle);
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8").replace(/<script\b[^>]*><\/script>/g, "");
  const dom = new JSDOM(html, { url: "http://localhost/", pretendToBeVisual: true, runScripts: "outside-only" });
  const win = dom.window;
  const doc = win.document as Document;
  const callbacks = new Map<number, (frame: unknown) => void>();
  const listeners = new Map<string, number>();
  let callback = 0;
  let now = 3_000_000;
  let silent = false;
  const ready = { state: "ready", version: "0.164.15", managers: [{ space: "first", state: "answering", instanceId: "m1", connectors: [{ agent: "claude", state: "available" }] }], account: { mode: "account", hostSupport: "supported", spaces: [{ space: "first", desired: true, observed: "connected" }] } };
  win.Date.now = () => now;
  win.setTimeout = () => 1;
  win.clearTimeout = () => {};
  win.isTauri = true;
  win.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
  win.__TAURI_INTERNALS__ = {
    transformCallback: (fn: (frame: unknown) => void) => { callbacks.set(++callback, fn); return callback; },
    unregisterCallback() {},
    async invoke(cmd: string, args: { request?: Request; event?: string; handler?: number; onEvent?: { id: number } } = {}) {
      if (cmd === "first_paint") return true;
      if (cmd === "plugin:event|listen") { listeners.set(args.event!, args.handler!); return ++callback; }
      if (cmd === "set_connection_state" || cmd === "set_update_notice") return;
      if (cmd === "plugin:deep-link|get_current" || cmd === "desktop_presence" || cmd === "app_update_receipt" || cmd === "app_update_check" || cmd === "app_update_apply") return cmd === "desktop_presence" ? { loginEnabled: true, relocationOffer: false, pinOffer: false, pinMessage: "" } : cmd === "app_update_check" || cmd === "app_update_apply" ? { phase: "unconfigured" } : null;
      assert.equal(cmd, "daemon_request");
      const req = args.request!;
      if (req.op === "about") return { v: 1, event: "result", ok: true, result: { machine: "test", version: "0.164.15", platform: "darwin", arch: "arm64", memoryBytes: 0 } };
      if (req.op === "status") return silent ? { v: 1, event: "result", ok: false, error: { code: "NOT_ANSWERING", message: "The service did not answer." } } : { v: 1, event: "result", ok: true, result: ready };
      if (req.op === "status-watch") return await new Promise<Frame>(() => {});
      if (req.op === "spaces") return { v: 1, event: "result", ok: true, result: { signedInProviders: ["https://cloud.cotal.ai/api/auth"], spaces: [{ space: "first", label: "First", mode: "user", idp: "https://cloud.cotal.ai/api/auth", catalogId: "sp_first", kind: "team", role: "owner" }] } };
      throw new Error(`Unexpected request ${req.op}`);
    },
  };
  const settle = async () => { for (let i = 0; i < 40; i++) await new Promise<void>((resolve) => setImmediate(resolve)); };
  const word = () => doc.getElementById("sidebar-status-word")!.textContent;
  const openLinks = async () => { callbacks.get(listeners.get("deep-link://new-url")!)!({ event: "deep-link://new-url", payload: ["cotal://one", "cotal://two"] }); await settle(); };
  try {
    win.eval(bundle.code);
    await settle();
    assert.equal(word(), "Working");
    await openLinks();
    assert.equal(doc.getElementById("connection-title")!.textContent, "That didn't finish", "under Working");
    assert.equal(doc.getElementById("recover")!.textContent, "Try again");
    assert.equal(word(), "Working", "the word does not change");
    // Under Reconnecting: the service goes silent for less than 2 minutes, then the same failure is raised.
    silent = true;
    doc.getElementById("refresh")!.click();
    await settle();
    assert.equal(word(), "Reconnecting");
    await openLinks();
    assert.equal(word(), "Reconnecting", "the word does not change");
    assert.equal(doc.getElementById("connection-title")!.textContent, "That didn't finish", "under Reconnecting the card still shows");
    assert.equal(doc.getElementById("recovery-panel")!.hidden, false);
    assert.equal(doc.getElementById("recover")!.textContent, "Try again");
  } finally { win.close(); }
});
