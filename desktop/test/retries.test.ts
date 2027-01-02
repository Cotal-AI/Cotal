/** After an end that nobody saw, the button on the row only looks. What it finds is asked about or shown, and no change is sent a second time. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { AgentApp } from "../src/agent-apps-model.ts";
import { failureOf } from "../src/failures.ts";
import type { Request } from "../src/model.ts";
import { account, agent, CLOUD, connected, host, listed, nothingSetUp, refused, seats, settle, started, stoppedByYou, TAKEN, working, type Stage } from "./stage.ts";

/** The requests that leave everything as it was, as the app itself sorts them. */
const READS = (JSON.parse(readFileSync(new URL("./window-stops.json", import.meta.url), "utf8")) as { reads: Record<string, unknown>[] }).reads;
/** These two keep what they read: the accounts' lists of spaces, and where the `cotal` command is. They repeat no change of the person's. */
const KEEPS = ["spaces", "command-line"];
const reads = (body: Request): boolean => KEEPS.includes(body.op) || READS.some(form => form.op === body.op && Object.entries(body).every(([key, value]) => key in form && (typeof form[key] !== "boolean" || form[key] === value)));
const changes = (it: Stage): Request[] => it.asked.map(item => item.body).filter(body => !reads(body));

const UNSEEN = refused("OPERATION_UNKNOWN", { message: "No answer." });
const app = (state: string) => ({ name: "claude", title: "Claude Code", state, install: { source: "claude.ai" } });
const CHATS = { ...app("signed-in"), chats: { title: "Your own chats", setup: true, rows: [{ action: "connector", label: "x", state: "off", text: "" }] } };
const CODEX: AgentApp = { name: "codex", title: "Codex", state: "signed-in", update: true, remove: true, version: "1.0.0" };
const maintenance = (it: Stage) => { it.replies["agent-apps"] = { management: "service", apps: [CODEX] }; };
const one = (row: Record<string, unknown>, more: Record<string, unknown> = {}) => working({ account: account([connected("acme", row)]), managers: [host("acme", more)] });
const row = (it: Stage, space: string) => it.app.home.get().rows.find(item => item.space === space)!;
const running = working({ agents: [seats("acme", agent("writer"))] });
const plan = { digest: "a".repeat(64), steps: [{ step: "service-running", outcome: "fix", found: "The background service is stopped." }] };
const signOut = { kind: "logout-review", idp: CLOUD, mode: "ordinary", account: { kind: "signed-in", owner: "a".repeat(64) }, spaces: [] };

const NAME_TAKEN = { space: "team", label: "Team", provider: CLOUD, held: "by-hand", permit: { owner: "a".repeat(64), id: "catalog-team", entry: "b".repeat(64) } } as const;

interface Case { readonly status?: Parameters<typeof started>[1]; readonly op: string; readonly key: string; /** What the button reads. */ readonly looks: string; readonly given?: (it: Stage) => void; readonly press: (it: Stage) => unknown; /** The whole request, where the same `op` could also be another change. */ readonly sends?: Request }
const answered = (what: "stop" | "restart" | "remove") => (it: Stage) => { it.app.ask(what); it.app.answer(); };
const CASES: Readonly<Record<string, Case>> = {
  "start the service": { status: stoppedByYou(), op: "start", key: "service", looks: "status", press: it => it.app.service.start() },
  "set the service up": { status: nothingSetUp(), op: "install", key: "service", looks: "status", press: it => it.app.service.start() },
  "bring the service up to date": { status: working({ version: "0.229.0" }), op: "install", key: "service", looks: "status", press: it => it.app.service.read() },
  "stop the service": { op: "stop", key: "service", looks: "status", press: answered("stop") },
  "restart the service": { op: "restart", key: "service", looks: "status", press: answered("restart") },
  "remove the service": { op: "remove-service", key: "service", looks: "status", press: answered("remove") },
  "put right what was found": { status: refused("LOCK_HELD", { message: "Its lock is held." }), op: "repair-apply", key: "fix", looks: "repair-plan", given: it => { it.replies["repair-plan"] = plan; }, press: it => it.app.fixes.choose() },
  "sign in": { status: working({ account: undefined }), op: "login", key: `account:${CLOUD}`, looks: "status", press: it => it.app.accounts.signIn(CLOUD) },
  "turn a space on": { op: "setup", key: "space:launch", looks: "status", press: it => it.app.spaces.add(row(it, "launch")) },
  "turn a space off": { op: "service-disconnect", key: "space:acme", looks: "service-disconnect-review", given: it => { it.replies["service-disconnect-review"] = { kind: "service-disconnect-review", space: "acme", agents: [] }; }, press: it => it.app.spaces.askRemove(row(it, "acme")) },
  "move a space to this account": { status: one({ observed: "not-requested", custodyRecovery: { holder: "https://old.example/api/auth", candidate: "b".repeat(64) } }), op: "space-recover", key: "space:acme", looks: "status", press: async it => { await it.app.spaces.fix(row(it, "acme")); await it.app.spaces.move(row(it, "acme")); } },
  "use the account's space for a name that is taken": { op: "space-replace", key: `taken:team ${CLOUD}`, looks: "spaces", given: it => { it.replies.spaces = { spaces: [listed("acme"), listed("launch")], refresh: "partial", collisions: 1, collisionSpaces: ["team"], taken: [NAME_TAKEN] }; }, press: it => it.app.spaces.take(it.app.spaces.get().taken[0]!), sends: { op: "space-replace", space: "team", ...NAME_TAKEN.permit } },
  "start a space": { status: one({ observed: "unavailable" }, { state: "stopped" }), op: "manager-start", key: "space:acme", looks: "status", press: it => it.app.spaces.start(row(it, "acme")) },
  "stop an agent": { status: running, op: "agent-stop", key: "agent:acme:uid-writer", looks: "status", press: it => it.app.agents.stop(it.app.agents.inventory()!.agents[0]!) },
  "open an agent's terminal": { status: running, op: "agent-terminal", key: "agent:acme:uid-writer", looks: "status", press: it => it.app.agents.terminal(it.app.agents.inventory()!.agents[0]!) },
  "install an app": { op: "agent-app-install", key: "app:claude", looks: "agent-apps", press: it => it.app.apps.install(app("missing") as never) },
  "update an app": { op: "agent-app-update", key: "app:codex", looks: "agent-apps", given: maintenance, press: it => it.app.apps.maintain(CODEX, "update") },
  "remove an app": { op: "agent-app-remove", key: "app:codex", looks: "agent-apps", given: maintenance, press: it => it.app.apps.maintain(CODEX, "remove") },
  "sign in to an app": { op: "agent-app-sign-in", key: "app:claude", looks: "agent-apps", press: it => it.app.apps.signIn(app("signed-out") as never) },
  "sign out of an app": { op: "agent-app-sign-out", key: "app:claude", looks: "agent-app-sign-out", press: it => it.app.apps.signOut(app("signed-in") as never, []), sends: { op: "agent-app-sign-out", name: "claude", stop: [] } },
  "set up an app's chats": { op: "agent-app-setup", key: "app:claude", looks: "agent-apps", given: it => { it.replies["agent-apps"] = { management: "service", apps: [CHATS] }; }, press: it => it.app.apps.setUpChats(CHATS as never) },
  "name this computer": { op: "name", key: "name", looks: "status", press: it => it.app.rename("studio") },
  "choose how updates install": { op: "update-policy", key: "update-policy", looks: "update-policy", given: it => { it.replies["update-policy"] = body => "notify" in body || "auto" in body ? UNSEEN : { auto: true, notify: true }; }, press: it => it.app.updates.setPolicy(false) },
  "never allow Full access": { op: "full-access", key: "full-access", looks: "full-access", given: it => { it.replies["full-access"] = body => "choice" in body ? UNSEEN : { choice: "undecided", record: "a".repeat(64) }; }, press: it => it.app.fullAccess.never(), sends: { op: "full-access", choice: "never" } },
  "take back an Allowed": { op: "full-access", key: "full-access", looks: "full-access", given: it => { it.replies["full-access"] = body => "choice" in body ? UNSEEN : { choice: "allowed", record: "b".repeat(64) }; }, press: async it => { await it.app.fullAccess.look(); await it.app.fullAccess.reset(); }, sends: { op: "full-access", choice: "undecided", record: "b".repeat(64) } },
  "choose to hear of new versions": { status: working({ update: { channel: "desktop", current: "0.230.0", lastResult: "current", automatic: true, notify: true } }), op: "update-settings", key: "update-policy", looks: "status", given: it => { it.replies.about = { version: "0.230.0", machine: "studio", platform: "linux", arch: "x64", memoryBytes: 16 * 1024 ** 3 }; it.commands.app_platform = () => "linux"; it.commands.app_update_check = () => ({ phase: "unconfigured" }); }, press: it => it.app.updates.setPolicy(false) },
};

for (const [name, { status, op, key, looks, given, press, sends }] of Object.entries(CASES)) test(`${name}: Check again looks and sends no second change`, async context => {
  const it = await started(context, status, it => {
    it.replies.spaces = { spaces: [listed("acme"), listed("launch")] };
    it.replies["agent-apps"] = { management: "service", apps: [app("missing")] };
    it.replies[op] = UNSEEN;
    given?.(it);
  });
  await press(it);
  await settle();
  const sent = changes(it), { state, error, failure } = it.app.operations.of(key) ?? {};
  assert.deepEqual([state, sent.map(body => body.op)], ["failed", [op]]);
  if (sends) assert.deepEqual(sent, [sends]);
  assert.deepEqual([failureOf(error, failure!).next, failureOf(error, failure!).label], ["check", "Check again"]);
  const before = it.asked.length;
  assert.equal(it.app.window.get().ask, undefined, "no question is open yet");
  it.app.operations.again(key);
  await settle();
  const asked = it.asked.slice(before).map(item => item.body);
  assert.ok(asked.some(body => body.op === looks), `it reads ${looks}, and not only ${asked.map(body => body.op).join(", ") || "nothing"}`);
  assert.deepEqual(asked.filter(body => !reads(body)), [], "and nothing it sends can change anything");
  assert.deepEqual(changes(it), sent);
  assert.notEqual(it.state(key), "running");
});

test("signing out of an app: a refusal is asked again as it was, and a look that is stopped settles nothing", async context => {
  const it = await started(context, undefined, it => { it.replies["agent-apps"] = { management: "service", apps: [app("signed-in")] }; });
  const key = "app:claude", stop = [{ space: "acme", lifecycleUid: "uid-writer" }], asked = { op: "agent-app-sign-out", name: "claude", stop };
  const again = async (reply?: Stage["replies"][string]) => {
    if (reply === undefined) delete it.replies["agent-app-sign-out"]; else it.replies["agent-app-sign-out"] = reply;
    it.app.operations.again(key);
    await settle();
  };
  it.replies["agent-app-sign-out"] = refused("LIFECYCLE_BLOCKED", { message: "Wait for the current change to finish, then try again." });
  await it.app.apps.signOut(app("signed-in") as never, stop);
  const { error, failure } = it.app.operations.of(key)!;
  assert.equal(failureOf(error, failure).label, "Try again");
  await again(UNSEEN);
  assert.deepEqual(it.sent("agent-app-sign-out"), [asked, asked], "nothing ran, so the same is asked again");
  await again();
  assert.deepEqual(it.sent("agent-app-sign-out").slice(2), [{ op: "agent-app-sign-out", name: "claude", check: true }], "nobody saw how it ended, so it only looks");
  assert.deepEqual([it.state(key), it.app.operations.of(key)?.unseen], ["running", true]);
  it.app.operations.end(key);
  await settle();
  assert.deepEqual([it.state(key), it.app.operations.of(key)?.unseen, it.app.apps.get().signedOut], ["failed", true, {}], "and the open question comes back");
});

test("signing out: an end that nobody saw leaves a button that reads what signing out would stop now", async context => {
  const it = await started(context, undefined, it => { it.replies["logout-review"] = signOut; it.replies.logout = UNSEEN; });
  await it.app.accounts.askSignOut(CLOUD);
  await it.app.accounts.confirm(CLOUD);
  assert.deepEqual([it.sent("logout").length, it.state(`account:${CLOUD}`)], [1, undefined]);
  assert.ok(it.app.accounts.get().outcomes[CLOUD]?.problem);
  it.app.accounts.next(CLOUD);
  await settle();
  assert.deepEqual([it.sent("logout").length, it.sent("logout-review").length, it.app.accounts.get().questions[CLOUD]?.kind], [1, 2, "sign-out"]);
});

test("every change the window can send is one of these", () => {
  const covered = new Set([...Object.values(CASES).map(item => item.op), "logout"]);
  // Giving an account its own files back ends in one of the cells above: its button sends nothing itself.
  covered.add("logout-repair");
  assert.deepEqual(TAKEN.filter(body => !reads(body) && !covered.has(body.op)), []);
  assert.equal(Object.keys(CASES).length, 26);
});
