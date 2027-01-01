/** A space of an account whose name another space on this computer already has: what the app is told about it, and what a person's yes does.
 *  The yes is for one entry added by hand, exactly as it was shown. It gives the name to one space of one account and keeps a copy of the
 *  entry. In every other case the entry stays as it is. The account's list comes from a stand-in provider, and no broker or service runs.
 *  Run: pnpm smoke:taken-space-name */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable, Writable } from "node:stream";
import { registry, type AuthProvider, type AuthSpaceCatalogResult } from "@cotal-ai/core";
import { createSuite } from "@cotal-ai/smoke-kit";
import {
  canonicalLocalProcessPath, CommandFailure, daemonManagerRoot, getCurrent, MANAGER_PIDFILE, meshFile, ProtectedRecordStore, readMesh, readMeshRegistry, recordMesh, removeMesh, seatRecordPath,
  setCurrent, spaceSegment, userAuthStateDir, type MeshEntry,
} from "@cotal-ai/workspace";
import { parseDesktopRequest, runDesktopBridge } from "../daemon/desktop.js";
import { desktopSpaces } from "../daemon/desktop-state.js";
import type { TakenName } from "../daemon/protocol.js";
import { takeName } from "../daemon/taken-name.js";

const { check, finish } = createSuite();
const sha = (text: string): string => createHash("sha256").update(text).digest("hex");
const IDP = "https://id.example.test/api/auth", ISSUER = "https://id.example.test";
const person = (sub: string) => ({ idpUrl: IDP, issuer: ISSUER, sub, ownerKey: sha(`owner ${sub}`), catalogUrl: `${ISSUER}/api/spaces` });
type Person = ReturnType<typeof person>;
const ada = person("ada"), ben = person("ben");

const served = ({ sub }: Person, slug: string) => ({
  id: `${sub}-${slug}`, slug, name: `The ${slug}`, kind: "team", role: "member",
  registration: {
    space: slug, server: "nats://192.0.2.1:4222", tlsRequired: false, sentinelCreds: `credential of ${sub}`,
    userAuth: { provider: "cotal", idp: { url: IDP, issuer: ISSUER, audience: "cotal-cli" }, endpoints: { url: `${ISSUER}/exchange` } },
  },
});
const unserved = ({ sub }: Person, slug: string) => ({ id: `${sub}-${slug}`, slug, name: `The ${slug}`, kind: "team", role: "member", unavailable: "it is being moved" });
type Row = ReturnType<typeof served> | ReturnType<typeof unserved>;
const lists = (account: Person, ...spaces: Row[]) => ({
  account, state: "updated", fetchedAt: new Date().toISOString(), snapshot: { v: 1, account: { idpUrl: account.idpUrl, issuer: account.issuer, sub: account.sub }, spaces },
}) as unknown as AuthSpaceCatalogResult;
const failed = (account: Person) => ({ account, state: "failed", error: "the server gave no answer" }) as unknown as AuthSpaceCatalogResult;

/** What the accounts answer, and how many times the provider applies each answer. */
let answers: (() => AuthSpaceCatalogResult)[] = [], times = 1;
registry.register({
  kind: "auth-provider",
  name: "taken-space-name-smoke",
  async prepareSpaceCatalogs(opts: { apply?: (result: AuthSpaceCatalogResult) => void }) {
    const results = answers.map(answer => answer());
    for (const result of results) for (let i = 0; i < times; i++) opts.apply?.(result);
    return results;
  },
} as unknown as AuthProvider);

const base = realpathSync(mkdtempSync(join(tmpdir(), "cotal-taken-name-")));
const saved = Object.fromEntries(["COTAL_HOME", "COTAL_DESKTOP_MAIN_WINDOW", "COTAL_LIFECYCLE_UID", "COTAL_MANAGER_INSTANCE"].map(key => [key, process.env[key]]));
let homes = 0;
/** A Cotal home of its own with `team` added by hand, and Ada's account that lists a space of that name. */
function fresh(more: Partial<MeshEntry> = {}): { home: string; root: string } {
  const home = join(base, `home-${++homes}`), root = join(base, `by-hand-${homes}`);
  for (const dir of [home, root]) mkdirSync(dir, { mode: 0o700 });
  process.env.COTAL_HOME = home;
  recordMesh({ space: "team", server: "nats://192.0.2.4:4222", root, mode: "open", origin: "manual", ts: new Date(0).toISOString(), ...more });
  answers = [() => lists(ada, served(ada, "team"))];
  times = 1;
  return { home, root };
}
const shown = async (home: string): Promise<readonly TakenName[]> => (await desktopSpaces(home, true)).taken ?? [];
const permitOf = (row: TakenName | undefined) => ({ space: row!.space, ...row!.permit! });
const copies = (): string[] => readdirSync(dirname(meshFile("team"))).filter(name => name.includes(".aside."));
const bytes = (): string => readFileSync(meshFile("team"), "utf8");
const refusal = async (work: Promise<unknown>): Promise<{ code?: string; message: string; output?: string }> => work.then(() => ({ message: "it went through" }), (error: unknown) => ({
  ...(error instanceof CommandFailure ? { code: error.code, output: (error.native?.detail as { output?: string } | undefined)?.output } : {}), message: String((error as Error).message),
}));
/** What the app's window gets for its request. */
async function asked(row: TakenName | undefined, resolveTarget: Parameters<typeof runDesktopBridge>[0]["resolveTarget"]): Promise<{ ok?: boolean; result?: { space?: string; kept?: string }; error?: { code: string; message: string; native?: { detail?: { output?: string } } } }> {
  let output = "";
  await runDesktopBridge({ version: "0.256.0", resolveTarget, input: Readable.from([`${JSON.stringify({ op: "space-replace", ...permitOf(row) })}\n`]), output: new Writable({ write(chunk, _, done) { output += chunk; done(); } }) });
  return JSON.parse(output) as Awaited<ReturnType<typeof asked>>;
}
/** Whatever was asked, the entry added by hand is as it was and nothing was copied. */
const untouched = (before: string): boolean => bytes() === before && copies().length === 0;

try {
  {
    const { home, root } = fresh(), before = bytes(), own = join(userAuthStateDir(root, "team"), "sentinel.creds");
    mkdirSync(dirname(own), { recursive: true });
    writeFileSync(own, "credential added by hand");
    const [row, ...others] = await shown(home);
    check("the app is told which name is taken, by what, and where that points", others.length === 0 && row?.space === "team" && row.label === "The team" && row.provider === IDP && row.held === "by-hand" && row.server === "nats://192.0.2.4:4222"
      && row.selected === undefined && row.permit?.owner === ada.ownerKey && row.permit.id === "ada-team" && row.permit.entry === sha(before), row);
    check("looking changes nothing", untouched(before));
    const answer = await takeName(home, permitOf(row)), now = readMesh("team");
    check("a yes gives the name to the account's space", answer.space === "team" && now?.origin === "catalog" && now.catalogOwner === ada.ownerKey && now.catalogId === "ada-team" && now.server === "nats://192.0.2.1:4222", now);
    const kept = join(dirname(meshFile("team")), copies()[0] ?? "no copy");
    check("the entry added by hand is kept beside the list, and the answer names its file", copies().length === 1 && answer.kept === kept && readFileSync(kept, "utf8") === before, { answer, copies: copies() });
    check("the account's credential is saved in the account's own folder", now?.userAuth?.sentinelCredsPath?.startsWith(join(home, "catalog", ada.ownerKey)) === true && readFileSync(now.userAuth.sentinelCredsPath, "utf8").trim() === "credential of ada"
      && readFileSync(own, "utf8") === "credential added by hand", now?.userAuth?.sentinelCredsPath);
    check("the list shows one space of that name", (await shown(home)).length === 0 && (await desktopSpaces(home, false)).spaces.map(item => item.space).join() === "team");
    const again = await takeName(home, permitOf(row));
    check("the same yes a second time changes nothing more", readMesh("team")?.catalogId === "ada-team" && copies().length === 1 && again.kept === undefined, { again, copies: copies() });
    // An older version's file under the same name, so that the clean-up of those has something to remove.
    const old = join(dirname(kept), "team.json");
    writeFileSync(old, before, { mode: 0o600 });
    recordMesh(readMesh("team")!);
    const swept = !existsSync(old), { entries, unusable } = readMeshRegistry();
    check("no list shows the copy, and the clean-up of older file names leaves it", swept && entries.map(entry => entry.space).join() === "team" && entries[0]?.origin === "catalog" && unusable.length === 0 && readFileSync(kept, "utf8") === before, { swept, entries, unusable });
    writeFileSync(old, before, { mode: 0o600 });
    removeMesh("team");
    check("and so does taking the space off this computer", !existsSync(old) && readMesh("team") === undefined && readMeshRegistry().entries.length === 0 && readFileSync(kept, "utf8") === before, readdirSync(dirname(kept)));
  }

  {
    const { home } = fresh(), [row] = await shown(home);
    times = 2;
    await takeName(home, permitOf(row));
    check("a provider that applies its list twice leaves one copy", readMesh("team")?.origin === "catalog" && copies().length === 1, copies());
  }

  {
    const { home } = fresh(), [row] = await shown(home);
    recordMesh({ ...readMesh("team")!, server: "nats://192.0.2.9:4222" });
    const before = bytes(), said = await refusal(takeName(home, permitOf(row)));
    check("an entry that changed after it was shown stays", said.code === "CONFLICT" && untouched(before), said);
    answers = [() => { recordMesh({ ...readMesh("team")!, server: "nats://192.0.2.10:4222" }); return lists(ada, served(ada, "team")); }];
    const again = await refusal(takeName(home, { ...permitOf(row), entry: sha(before) }));
    check("an entry that changes while the list is read stays too", again.code === "CONFLICT" && readMesh("team")?.server === "nats://192.0.2.10:4222" && copies().length === 0, again);
  }

  {
    const { home } = fresh(), [row] = await shown(home), before = bytes();
    for (const [name, answer] of [["a list that couldn't be read", () => failed(ada)], ["a space that is no longer listed", () => lists(ada)], ["a space that the account can't serve now", () => lists(ada, unserved(ada, "team"))],
      ["another space of that name in the same account", () => lists(ada, { ...served(ada, "team"), id: "made-anew" })], ["another person's account", () => lists(ben, served(ben, "team"))]] as const) {
      answers = [answer];
      const said = await refusal(takeName(home, permitOf(row)));
      check(`${name} leaves the entry where it is`, said.code === "TARGET_UNAVAILABLE" && untouched(before), said);
    }
    answers = [() => { throw new Error("no connection"); }];
    const said = await refusal(takeName(home, permitOf(row)));
    check("a provider that fails leaves the entry where it is", said.message === "no connection" && untouched(before), said);
    answers = [() => lists(ada, unserved(ada, "team"))];
    const [waiting] = await shown(home);
    check("a space that the account can't serve now gets no button", waiting?.held === "by-hand" && waiting.permit === undefined && untouched(before), waiting);
  }

  {
    const { home } = fresh();
    answers = [() => lists(ben, served(ben, "team")), () => lists(ada, served(ada, "team"))];
    const rows = await shown(home), its = rows.find(row => row.permit?.owner === ada.ownerKey);
    check("two accounts that list the name are two rows", rows.length === 2 && rows.every(row => row.held === "by-hand"), rows);
    await takeName(home, permitOf(its));
    check("the yes names one account, whichever comes first", readMesh("team")?.catalogOwner === ada.ownerKey, readMesh("team")?.catalogOwner);
    const [left, ...more] = await shown(home);
    check("the other account's space then has no button", more.length === 0 && left?.held === "account" && left.permit === undefined && left.server === undefined, left);
  }

  for (const [origin, held] of [["up", "here"], ["catalog", "account"]] as const) {
    const { home } = fresh({ origin, ...(origin === "catalog" ? { catalogOwner: ben.ownerKey, catalogId: "ben-team" } : {}) }), before = bytes(), [row] = await shown(home);
    check(`an entry of origin "${origin}" gets no button`, row?.held === held && row.permit === undefined && row.server === undefined, row);
    const said = await refusal(takeName(home, { space: "team", owner: ada.ownerKey, id: "ada-team", entry: sha(before) }));
    check(`an entry of origin "${origin}" isn't replaced by a yes made up for it`, said.code === "CONFLICT" && untouched(before), said);
  }

  {
    const { home } = fresh(), file = meshFile("team"), old = join(dirname(file), "team.json"), before = bytes();
    renameSync(file, old);
    const [row] = await shown(home);
    await takeName(home, permitOf(row));
    check("an entry in a file named as older versions did is copied before that file goes", !existsSync(old) && readMesh("team")?.origin === "catalog" && copies().length === 1 && readFileSync(join(dirname(file), copies()[0]!), "utf8") === before, copies());
  }
  {
    const { home } = fresh(), old = join(dirname(meshFile("team")), "team.json"), before = bytes(), other = before.replace("192.0.2.4", "192.0.2.5");
    writeFileSync(old, other, { mode: 0o600 });
    const [row] = await shown(home);
    check("two files that record the name and differ get no button", row?.held === "by-hand" && row.permit === undefined, row);
    for (const entry of [before, other]) {
      const said = await refusal(takeName(home, { space: "team", owner: ada.ownerKey, id: "ada-team", entry: sha(entry) }));
      check("and neither is replaced", said.code === "CONFLICT" && untouched(before) && readFileSync(old, "utf8") === other, said);
    }
  }

  {
    const { home } = fresh();
    setCurrent("team");
    const [row] = await shown(home);
    check("the app is told that the terminal uses this space", row?.selected === true, row);
    await takeName(home, permitOf(row));
    check("the terminal's choice doesn't go over to the account's space", getCurrent() === undefined, getCurrent());
  }
  {
    const { home } = fresh();
    recordMesh({ space: "lab", server: "nats://192.0.2.6:4222", root: join(base, "by-hand-1"), mode: "open", origin: "manual", ts: new Date(0).toISOString() });
    setCurrent("lab");
    const [row] = await shown(home);
    await takeName(home, permitOf(row));
    check("a choice of another space stays", row?.selected === undefined && getCurrent() === "lab", getCurrent());
  }

  // Everything that this computer keeps for a space is saved by its name, so it would go on in the account's space.
  const kept: Record<string, (home: string, root: string) => void> = {
    "a space that is on in the background service": home => { const dir = join(home, "daemon", spaceSegment("team")); mkdirSync(dir, { recursive: true, mode: 0o700 }); writeFileSync(join(dir, "service-connect.json"), "{}"); },
    "a Manager in a terminal whose end nobody can confirm": (_, root) => { const file = canonicalLocalProcessPath(MANAGER_PIDFILE, { root, space: "team" }); mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, "unreadable identity"); },
    "an agent that was started from a terminal": (_, root) => { const file = seatRecordPath(root, "team", "writer"); mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, "{}"); },
    "an agent that the background service keeps": home => { const file = seatRecordPath(daemonManagerRoot("team", home), "team", "writer"); mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, "{}"); },
    "agents that can't be read": (_, root) => { const dir = dirname(seatRecordPath(root, "team", "writer")); mkdirSync(dirname(dir), { recursive: true }); writeFileSync(dir, "not a folder"); },
    "a saved service": () => { new ProtectedRecordStore("services", "team", value => value, "definitions").commit("mail", undefined, {}); },
  };
  const records = (root: string): string => dirname(seatRecordPath(root, "team", "writer"));
  /** What stands under the sentence: who it is and the folder that says so. */
  const where: Record<string, (home: string, root: string) => string> = {
    "a Manager in a terminal whose end nobody can confirm": (_, root) => root,
    "an agent that was started from a terminal": (_, root) => `writer: ${records(root)}`,
    "an agent that the background service keeps": home => `writer: ${records(daemonManagerRoot("team", home))}`,
    "agents that can't be read": (_, root) => records(root),
  };
  const says: Record<string, RegExp> = {
    "a space that is on in the background service": /^"team" is still on for this computer\. Turn it off first\. Nothing was changed\.$/,
    "a Manager in a terminal whose end nobody can confirm": /^Agents may be running in "team", which was started in a terminal\./,
    "an agent that was started from a terminal": /^This computer still keeps agents of the other "team": writer\./,
    "an agent that the background service keeps": /^This computer still keeps agents of the other "team": writer\./,
    "agents that can't be read": /^Cotal couldn't read which agents this computer keeps of the other "team"\./,
    "a saved service": /^This computer still keeps services of the other "team"\./,
  };
  for (const [name, leave] of Object.entries(kept)) {
    const { home, root } = fresh();
    setCurrent("team");
    leave(home, root);
    const before = bytes(), [row] = await shown(home), said = await refusal(takeName(home, permitOf(row)));
    check(`${name} keeps the name`, said.code === "LIFECYCLE_BLOCKED" && says[name]!.test(said.message) && said.output === where[name]?.(home, root) && untouched(before) && getCurrent() === "team", said);
  }

  const ask = { op: "space-replace", space: "team", owner: "a".repeat(64), id: "ada-team", entry: "b".repeat(64) } as const;
  const parses = (body: object): boolean => { try { parseDesktopRequest({ ...ask, ...body }); return true; } catch { return false; } };
  check("the app's request carries exactly what was shown", JSON.stringify(parseDesktopRequest(ask)) === JSON.stringify(ask)
    && ![{ owner: "A".repeat(64) }, { entry: "b" }, { id: "" }, { id: "x".repeat(257) }, { space: "" }, { force: true }].some(parses));
  for (const [name, marker, words] of [["outside the app's main window", undefined, /Home in Cotal's main window/], ["in an agent's session", "COTAL_LIFECYCLE_UID", /agent's session/], ["in a Manager's session", "COTAL_MANAGER_INSTANCE", /agent's session/]] as const) {
    const { home } = fresh(), before = bytes(), [row] = await shown(home);
    for (const key of ["COTAL_DESKTOP_MAIN_WINDOW", "COTAL_LIFECYCLE_UID", "COTAL_MANAGER_INSTANCE"]) delete process.env[key];
    if (marker) Object.assign(process.env, { COTAL_DESKTOP_MAIN_WINDOW: "1", [marker]: "fixture" });
    const answer = await asked(row, () => { throw new Error("refused before looking up the service"); }), { error } = answer;
    check(`the request is refused ${name}`, error?.code === "USAGE_INVALID" && words.test(error.message) && untouched(before), answer);
    if (marker) delete process.env[marker];
  }
  {
    const { home, root } = fresh(), before = bytes(), [row] = await shown(home), file = seatRecordPath(root, "team", "writer"), target = () => ({ paths: { socket: join(home, "no.sock"), lock: join(home, "no.lock"), state: join(home, "daemon") }, home });
    process.env.COTAL_DESKTOP_MAIN_WINDOW = "1";
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "{}");
    const blocked = await asked(row, target);
    check("the window gets the reason, and under it the folder", blocked.error?.code === "LIFECYCLE_BLOCKED" && /^This computer still keeps agents of the other "team": writer\. .* Nothing was changed\.$/.test(blocked.error.message)
      && blocked.error.native?.detail?.output === `writer: ${dirname(file)}` && untouched(before), blocked);
    rmSync(file);
    answers = [() => lists(ada)];
    const gone = await asked(row, target);
    check("it also gets the reason why the account's space didn't come", gone.error?.code === "TARGET_UNAVAILABLE" && gone.error.message === "Your account didn't give this space just now. Nothing was changed." && untouched(before), gone);
    answers = [() => lists(ada, served(ada, "team"))];
    const done = await asked(row, target);
    check("a yes in the window gives the name, and the window is told where the copy is", done.ok === true && done.result?.space === "team" && done.result.kept === join(dirname(meshFile("team")), copies()[0] ?? "no copy") && readMesh("team")?.origin === "catalog", done);
  }
} finally {
  registry.unregister("auth-provider", "taken-space-name-smoke");
  for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  rmSync(base, { recursive: true, force: true });
}
finish();
