/**
 * The permission rules an agent started by Cotal runs under, on both OpenCode lines.
 *
 * OpenCode applies the last rule that matches. The order a launch must end up with is: OpenCode's own rules, the person's and the
 * project's, then the launch's shared rules and those of a single agent. Cotal answers yes to every `ask` in the first two and leaves
 * the denials alone.
 *
 *   A. The rules themselves. Each cell merges a person's rules as OpenCode does, settles them, and asks what one call may do.
 *   B. The wiring, with a real broker and a fake OpenCode server: the plugin settles what OpenCode hands it, and a seat whose OpenCode
 *      hands it nothing says so in one line.
 *
 * Run: pnpm smoke:opencode-permission-rules
 */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isReachable } from "@cotal-ai/core";
import { awaitBrokerReady, createSuite, freePort, killAndAwaitExit, SMOKE_BROKER_TOKEN, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { opencodeConnector } from "../src/extension.js";
import { launchPermission } from "../src/launch-config.js";
import type { OpenCode2AgentEditor } from "../src/opencode2-types.js";
import { RULES_END, RULES_NOT_READ, settleRules1, settleRules2, type PermissionRule } from "../src/permission-rules.js";
import { SEAT_CONFIG_ENV } from "../src/seat-own-env.js";
import { bootPlugin, disposeInProcess, bootPlugin2, fakeOpenCode2Context } from "./_boot-plugin.js";

const { check, finish } = createSuite();

for (const k of Object.keys(process.env)) if (k.startsWith("COTAL_") || k.startsWith("OPENCODE_")) delete process.env[k];

type Effect = PermissionRule["effect"];
type Written = Record<string, Effect | Record<string, Effect>>;
const wild = (text: string, pattern: string): boolean =>
  new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`).test(text);
const listed = (rules: Written): PermissionRule[] => Object.entries(rules).flatMap(([action, value]) =>
  typeof value === "string" ? [{ action, resource: "*", effect: value }] : Object.entries(value).map(([resource, effect]) => ({ action, resource, effect })));
const decide = (rules: PermissionRule[], action: string, resource: string): Effect =>
  rules.findLast((r) => wild(action, r.action) && wild(resource, r.resource))?.effect ?? "ask";

const mark: Written = { [RULES_END]: "allow" };
type Agent = "cotal" | "explore" | "general" | "mine";
/** What one call may do after settling the shared rules and applying the launch agent's own rules. */
type Ask = (agent: Agent, action: string, resource?: string) => Effect;
type Line = { name: string; shell: string; ask(person: Written, own?: Written, managed?: Written, shared?: Written, helper?: Written, mode?: "subagent" | null): Ask };

/** 1.19.6: `agent/agent.ts`. One object holds every layer's rules, and a name keeps the place where it first stood. */
const line1: Line = {
  name: "1.x", shell: "bash",
  ask(person, own = {}, managed = {}, shared = mark, helper = {}, mode = "subagent") {
    const config: { permission: Written; agent: Record<string, { mode?: string; permission?: Written }> } = {
      permission: { ...person, ...shared, ...managed },
      agent: { cotal: { mode: "primary", permission: own }, mine: { ...(mode && { mode }), permission: helper } },
    };
    const previous = process.env[SEAT_CONFIG_ENV];
    process.env[SEAT_CONFIG_ENV] = JSON.stringify({ permission: shared });
    try {
      settleRules1(config);
    } finally {
      if (previous === undefined) delete process.env[SEAT_CONFIG_ENV];
      else process.env[SEAT_CONFIG_ENV] = previous;
    }
    const defaults = listed({ "*": "allow", doom_loop: "ask", external_directory: { "*": "ask" }, question: "deny", read: { "*": "allow", "*.env": "ask", "*.env.*": "ask", "*.env.example": "allow" } });
    const builtIn: Record<Agent, Written> = { cotal: {}, explore: { "*": "deny", grep: "allow", glob: "allow", bash: "allow", read: "allow", external_directory: { "*": "ask" } }, general: { todowrite: "deny" }, mine: {} };
    return (agent, action, resource = "x") =>
      decide([...defaults, ...listed(builtIn[agent]), ...listed(config.permission), ...listed(config.agent[agent]?.permission ?? {})], action, resource);
  },
};
/** 2.6.7: `plugin/agent.ts` and `config/plugin/agent.ts`. Each agent has a list, and every layer's rules go to its end. */
const line2: Line = {
  name: "2.x", shell: "shell",
  ask(person, own = {}, managed = {}, shared = mark, helper = {}) {
    const agents = (["cotal", "explore", "general", "mine"] as const).map((id) => {
      const builtIn: Record<Agent, Written> = { cotal: {}, explore: { "*": "deny", shell: "allow", grep: "allow", glob: "allow", read: { "*": "allow", "*.env": "ask" }, external_directory: "allow" }, general: { question: "deny" }, mine: {} };
      const ownRules = id === "cotal" ? own : id === "mine" ? helper : {};
      return { id, mode: id === "cotal" ? "primary" : "subagent", hidden: false, permissions: [
        ...listed({ "*": "allow", read: { "*.env": "ask", "*.env.*": "ask", "*.env.example": "allow" } }),
        ...listed(builtIn[id]), ...listed(person), ...listed(shared), ...listed(managed), ...listed(ownRules),
      ] };
    });
    settleRules2(agents);
    return (agent, action, resource = "x") => decide(agents.find((a) => a.id === agent)!.permissions, action, resource);
  },
};

const ANSWERS = ["cotal_inbox", "cotal_dm", "cotal_send", "cotal_yield"];
const REST = ["cotal_spawn", "cotal_run", "cotal_persona", "cotal_invoke", "edit", "webfetch"];

for (const { name, shell, ask } of [line1, line2]) {
  const denied = ask({ [shell]: { "*": "allow", "rm *": "deny" }, external_directory: { "*": "allow", "/private/*": "deny" }, read: { "*": "allow", "secret.txt": "deny" }, webfetch: "deny" });
  check(`${name}: a denied command, folder, file and tool stay denied`,
    denied("cotal", shell, "rm -r x") === "deny" && denied("cotal", "external_directory", "/private/x") === "deny" && denied("cotal", "read", "secret.txt") === "deny" && denied("cotal", "webfetch") === "deny");
  check(`${name}: everything beside them runs without a question`,
    denied("cotal", shell, "echo x") === "allow" && denied("cotal", "external_directory", "/other/x") === "allow" && denied("cotal", "read", "a.txt") === "allow" && denied("cotal", "edit") === "allow" && denied("cotal", "cotal_spawn") === "allow");

  const none = ask({});
  check(`${name}: OpenCode's own questions are answered yes`,
    none("cotal", "read", "app.env") === "allow" && none("cotal", "external_directory", "/other/x") === "allow" && none("cotal", "doom_loop") === "allow" && none("cotal", "question") === "allow");
  const asks = ask({ [shell]: "ask", external_directory: { "/other/*": "ask" }, edit: "ask" });
  check(`${name}: so are the person's`, asks("cotal", shell, "echo x") === "allow" && asks("cotal", "external_directory", "/other/x") === "allow" && asks("cotal", "edit") === "allow");

  const nothing = ask({ "*": "deny" });
  check(`${name}: with every tool denied, the agent can still hear and answer`, ANSWERS.every((tool) => nothing("cotal", tool) === "allow"), ANSWERS.map((tool) => nothing("cotal", tool)));
  check(`${name}: and has nothing else`, [shell, ...REST].every((tool) => nothing("cotal", tool) === "deny"), REST.map((tool) => nothing("cotal", tool)));
  const some = ask({ "*": "deny", cotal_spawn: "allow", read: "allow" });
  check(`${name}: a tool allowed by its name behind that denial is there too`, some("cotal", "cotal_spawn") === "allow" && some("cotal", "read") === "allow" && some("cotal", "cotal_run") === "deny");
  const front = ask({ cotal_dm: "deny", cotal_spawn: "deny", "*": "deny" });
  check(`${name}: a denied Cotal tool stays denied, also in front of that denial`,
    front("cotal", "cotal_dm") === "deny" && front("cotal", "cotal_spawn") === "deny" && front("cotal", "cotal_send") === "allow");
  const wildcard = [ask({ "*_dm": "deny", "*": "deny" }), ask({ "*": "deny", "*dm": "deny" }), ask({ "*": "deny", "c?tal_d*": "deny" })];
  check(`${name}: and one denied by a pattern, wherever its wildcard is`, wildcard.every((rules) => rules("cotal", "cotal_dm") === "deny" && rules("cotal", "cotal_send") === "allow"),
    wildcard.map((rules) => rules("cotal", "cotal_dm")));
  const off = ask({ "cotal_*": "deny", "*": "deny" });
  check(`${name}: so do all of them, denied together`, ANSWERS.every((tool) => off("cotal", tool) === "deny"));
  check(`${name}: with every tool denied, a helper has no Cotal tool either`,
    [...ANSWERS, ...REST].every((tool) => nothing("explore", tool) === "deny" && nothing("general", tool) === "deny"), ANSWERS.map((tool) => [nothing("explore", tool), nothing("general", tool)]));
  const alone = ask({ "*": "deny" }, { "*": "deny", cotal_dm: "allow", read: "allow" });
  check(`${name}: an agent's own rules have the last word over what is kept`,
    alone("cotal", "cotal_dm") === "allow" && alone("cotal", "read") === "allow" && ["cotal_inbox", "cotal_send", "cotal_yield"].every((tool) => alone("cotal", tool) === "deny"));
  const managed = ask({ "*": "deny" }, {}, { cotal_dm: "deny", cotal_send: "ask" });
  check(`${name}: so has a rule behind the launch's`, managed("cotal", "cotal_dm") === "deny" && managed("cotal", "cotal_send") === "ask" && managed("cotal", "cotal_inbox") === "allow");

  const four = ["cotal_inbox", "read", "grep", "glob"];
  const own = ask({ webfetch: "deny" }, { "*": "deny", ...Object.fromEntries(four.map((tool) => [tool, "allow" as const])) });
  check(`${name}: a launch that denies everything but four tools gives exactly those four`,
    four.every((tool) => own("cotal", tool) === "allow") && [shell, ...REST, "cotal_dm", "cotal_send", "cotal_yield"].every((tool) => own("cotal", tool) === "deny"));
  const over = ask({ [shell]: "deny" }, { [shell]: "allow", edit: "ask" });
  check(`${name}: a launch's own rule wins over the person's, and its question is asked`, over("cotal", shell) === "allow" && over("cotal", "edit") === "ask");

  const helpers = ask({});
  check(`${name}: explore can't edit and has no Cotal tool, though it reads and searches`,
    helpers("explore", "edit") === "deny" && helpers("explore", "cotal_dm") === "deny" && helpers("explore", "read", "a.txt") === "allow" && helpers("explore", "grep") === "allow");
  check(`${name}: general runs a command and edits`, helpers("general", shell, "echo x") === "allow" && helpers("general", "edit") === "allow");
  check(`${name}: a person's denial holds for a helper`, ask({ [shell]: { "rm *": "deny" } })("general", shell, "rm x") === "deny");
  const shared = launchPermission({ space: "ocrules", name: "seat", launchOptions: { permission: { edit: "deny" } } }) as Written;
  const restricted = ask({ [shell]: "deny" }, {}, {}, shared);
  const edits = restricted("general", "edit");
  const commands = restricted("general", shell, "echo x");
  check(`${name}: the shared launch rules deny editing to general and keep the person's shell denial`,
    edits === "deny" && commands === "deny", { edits, commands });
  check(`${name}: a rule OpenCode reads behind the launch's stays as it is`, ask({ edit: "deny" }, {}, { webfetch: "ask" })("cotal", "webfetch") === "ask");
}

for (const { name, shell, ask } of [line1, line2]) {
  const withLaunch = (person: Written, permission: Effect | Written, helper?: Written): Ask => {
    const shared = launchPermission({ space: "ocrules", name: "seat", launchOptions: { permission } }) as Written;
    return ask(person, {}, {}, shared, helper);
  };
  const checkShell = (label: string, rules: Ask, expected: Effect, command = "echo x"): void => {
    const general = rules("general", shell, command);
    const explore = rules("explore", shell, command);
    check(`${name}: general and explore ${label}`, general === expected && explore === expected, { general, explore });
  };

  const openShell: Written = { "*": "ask", [shell]: "allow" };
  checkShell("lose the shell under a launch-wide deny", withLaunch(openShell, "deny"), "deny");
  checkShell("lose the shell under a launch catch-all deny with a read exception",
    withLaunch(openShell, { "*": "deny", read: "allow" }), "deny");
  checkShell("lose the shell when the launch denies it after the project's blanket allow",
    withLaunch({ [shell]: "allow", "*": "allow" }, { [shell]: "deny" }), "deny");
  checkShell("still ask for the shell when the launch asks on a tool the person names",
    withLaunch({ [shell]: "allow" }, { [shell]: "ask" }), "ask");

  const custom = withLaunch({}, { "*": "deny" }, { [shell]: "allow" });
  const customShell = custom("mine", shell, "echo x");
  const otherTools = [...ANSWERS, ...REST, "read", "glob", "grep", "skill"];
  const customOther = otherTools.map((tool) => custom("mine", tool));
  check(`${name}: a custom helper can allow the shell after the launch denies everything`,
    customShell === "allow" && customOther.every((effect) => effect === "deny"), { shell: customShell, other: customOther });

  checkShell("do not gain git access from a launch rule for rm",
    withLaunch({ [shell]: { "git *": "allow" }, "*": "deny" }, { [shell]: { "rm *": "deny" } }), "deny", "git status");
}

{
  const shellDeny = launchPermission({ space: "ocrules", name: "seat", launchOptions: { permission: { bash: "deny" } } }) as Written;
  const person: Written = { bash: "allow", "*": "allow" };
  const gitOnly = line1.ask(person, {}, {}, shellDeny, { bash: { "git *": "allow" } });
  const git = gitOnly("mine", "bash", "git status");
  const rm = gitOnly("mine", "bash", "rm example.txt");
  check("1.x: a helper can allow git without lifting the launch's denial of other commands",
    git === "allow" && rm === "deny", { git, rm });

  const allCommands = line1.ask(person, {}, {}, shellDeny, { bash: "allow" });
  check("1.x: a helper's blanket shell allow wins over the launch's shell deny",
    allCommands("mine", "bash", "git status") === "allow" && allCommands("mine", "bash", "rm example.txt") === "allow");

  const gitPermission: Written = { bash: { "git *": "allow" } };
  const denyLast = launchPermission({ space: "ocrules", name: "seat", launchOptions: { permission: { bash: "allow", "*": "deny" } } }) as Written;
  const lateDeny = line1.ask({}, {}, {}, denyLast, gitPermission);
  const lateDenyGit = lateDeny("mine", "bash", "git status");
  const lateDenyRm = lateDeny("mine", "bash", "rm example.txt");
  check("1.x: a later launch catch-all deny leaves a helper only its own git exception",
    lateDenyGit === "allow" && lateDenyRm === "deny", { git: lateDenyGit, rm: lateDenyRm });

  const allowLast = launchPermission({ space: "ocrules", name: "seat", launchOptions: { permission: { "*": "deny", bash: "allow" } } }) as Written;
  const lateAllow = line1.ask({}, {}, {}, allowLast, gitPermission);
  const lateAllowGit = lateAllow("mine", "bash", "git status");
  const lateAllowRm = lateAllow("mine", "bash", "rm example.txt");
  check("1.x: a later launch shell allow leaves the helper the whole shell",
    lateAllowGit === "allow" && lateAllowRm === "allow", { git: lateAllowGit, rm: lateAllowRm });

  const dmOnly = launchPermission({ space: "ocrules", name: "seat", launchOptions: { permission: { "*": "deny", cotal_dm: "allow" } } }) as Written;
  const locked = line1.ask({ "*": "allow" }, {}, {}, dmOnly, {}, null);
  const dm = locked("mine", "cotal_dm");
  const send = locked("mine", "cotal_send");
  check("1.x: a launch catch-all deny leaves a mode-less custom agent only the named Cotal tool",
    dm === "allow" && send === "deny", { dm, send });

  const personDenied = line1.ask({ "*": "deny" }, {}, {}, mark, {}, null);
  const answering = ANSWERS.map((tool) => personDenied("mine", tool));
  check("1.x: the person's catch-all deny keeps the four answering tools on a mode-less custom agent",
    answering.every((effect) => effect === "allow"), answering);
}

{
  type Agents = Record<string, { mode?: string; hidden?: boolean; disable?: boolean; permission?: unknown }>;
  const config = { permission: { "*": "deny", ...mark }, agent: { mine: { permission: "ask" }, side: { mode: "subagent" }, secret: { hidden: true }, explore: { model: "x/y" }, plan: { disable: true } } as Agents };
  settleRules1(config);
  const kept = Object.entries(config.agent).filter(([, agent]) => (agent.permission as Written | undefined)?.cotal_dm === "allow").map(([id]) => id).sort().join();
  check("1.x: the tools to answer with go to the agents a person can pick, OpenCode's own two among them", kept === "build,mine,plan", kept);
  check("1.x: and leave the rest of an agent as it was", config.agent.plan!.disable === true && (config.agent.mine!.permission as Written)["*"] === "ask" && Object.keys(config.agent.mine!.permission as Written).at(-1) === "*"
    && JSON.stringify(config.agent.explore) === '{"model":"x/y"}');
  const free = { permission: { bash: "deny", ...mark }, agent: {} as Agents };
  settleRules1(free);
  check("1.x: without a denial of everything no agent is touched", Object.keys(free.agent).length === 0);
}

{
  const last = line2.ask({ "*": "deny" });
  const agents = [{ mode: "primary", hidden: false, permissions: [...listed({ "*": "deny" }), ...listed({ "*": "allow", ...mark })] }];
  settleRules2(agents);
  check("2.x: a project that allows everything behind the person's denial of everything has the last word",
    last("cotal", "shell") === "deny" && decide(agents[0]!.permissions, "shell", "x") === "allow");
  const asking = { permission: { "*": "ask", read: { "*.env": "ask" } } };
  const before = JSON.stringify(asking);
  const list = [{ mode: "primary", hidden: false, permissions: listed({ "*": "ask" }) }];
  check("a launch that asks carries no mark, so its rules are left alone",
    !settleRules1(asking) && JSON.stringify(asking) === before && !settleRules2(list) && list[0]!.permissions[0]!.effect === "ask");
}

// ── B. the wiring ────────────────────────────────────────────────────────────────────────────────────────────────────────────────
const root = mkdtempSync(join(tmpdir(), `${SMOKE_BROKER_TOKEN}oc-permission-rules-`));
const port = await freePort();
const servers = `nats://127.0.0.1:${port}`;
const nats = spawn("nats-server", ["-js", "-n", SMOKE_BROKER_TOKEN, "-a", "127.0.0.1", "-p", String(port), "-sd", join(root, SMOKE_BROKER_TOKEN)], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(nats, root);
let sessions = 0;
const http = createServer((request, response) => {
  const line = request.url === "/session" ? 1 : request.url === "/api/session" ? 2 : 0;
  if (request.method !== "POST" || !line) return void response.writeHead(404).end();
  const id = `ses_${++sessions}`;
  response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(line === 1 ? { id } : { data: { id } }));
});
http.listen(0, "127.0.0.1");
await once(http, "listening");

let said = "";
const write = process.stderr.write.bind(process.stderr);
process.stderr.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
  said += String(chunk);
  return write(chunk as string, ...(rest as []));
}) as typeof process.stderr.write;
const until = async (done: () => boolean): Promise<void> => { for (let i = 0; i < 150 && !done(); i++) await new Promise((r) => setTimeout(r, 100)); };

const PERSON: Written = { [line2.shell]: { "rm *": "deny" }, edit: "ask" };
type Config = { permission: Written };
/** The seat's environment as its launch writes it, and the config OpenCode merges for it. */
function launch(name: string, askPermissions: boolean): Config {
  for (const k of Object.keys(process.env)) if (k.startsWith("COTAL_") || k.startsWith("OPENCODE_")) delete process.env[k];
  const spec = opencodeConnector.buildLaunch({ space: "ocrules", name, events: false, askPermissions });
  for (const artifact of spec.artifacts ?? []) rmSync(artifact, { recursive: true, force: true });
  Object.assign(process.env, {
    COTAL_SPACE: "ocrules", COTAL_NAME: name, COTAL_ID: name.toLowerCase(), COTAL_SERVERS: servers,
    COTAL_OPENCODE_SERVER_URL: `http://127.0.0.1:${(http.address() as { port: number }).port}`,
    OPENCODE_SERVER_USERNAME: "opencode", OPENCODE_SERVER_PASSWORD: "test-secret", OPENCODE_CONFIG_CONTENT: spec.env!.OPENCODE_CONFIG_CONTENT!,
  });
  for (const key of ["__cotalOpencodeHooks", "__cotalOpencodeSetup", "__cotalOpencodeRules"]) delete (globalThis as Record<string, unknown>)[key];
  said = "";
  return { permission: { ...PERSON, ...(JSON.parse(spec.env!.OPENCODE_CONFIG_CONTENT!) as Config).permission } };
}

/** Boot one 1.x seat. `hands` says whether OpenCode calls the plugin's `config` hook. Returns the config OpenCode builds its agents from. */
async function seat1(name: string, hands: boolean, askPermissions = false): Promise<Config> {
  const config = launch(name, askPermissions);
  const hooks = await bootPlugin();
  if (hands) await hooks.config?.(config as never);
  await until(() => said.includes("[cotal-session]"));
  await disposeInProcess(hooks);
  return config;
}

type Edit = (ed: OpenCode2AgentEditor) => void;
/** How 2.x builds its agents, from 2.0.24 to 2.6.7: it runs every registered edit in order. The one that adds the config files' rules comes
 *  after those of the plugins, and moves behind them again when OpenCode sets its plugins up anew. */
function agents2(config: Written) {
  const addRules: Edit = (ed) => { for (const agent of ed.list()) agent.permissions.push(...listed(config)); };
  let edits: Edit[] = [], up = false, permissions: PermissionRule[] = [];
  const build = (): void => {
    permissions = listed({ "*": "allow", read: { "*.env": "ask" } });
    for (const edit of [...edits]) edit({ list: () => [{ id: "build", mode: "primary", hidden: false, permissions }] });
  };
  return {
    transform: async (edit: Edit): Promise<void> => { edits.push(edit); if (up) build(); },
    pluginsUp(): void { edits = [...edits.filter((edit) => edit !== addRules), addRules]; up = true; build(); },
    rules: (): PermissionRule[] => permissions,
  };
}

/** Boot one 2.x seat. `hands` says whether this OpenCode lets a plugin edit its agents. Returns the rules its agent has for the first turn,
 *  and those it has some time after OpenCode set its plugins up anew. */
async function seat2(name: string, hands: boolean, askPermissions = false): Promise<{ first: PermissionRule[]; anew: PermissionRule[] }> {
  const agents = agents2(launch(name, askPermissions).permission);
  const ctx = fakeOpenCode2Context();
  if (hands) ctx.agent = agents;
  const teardown = await bootPlugin2(ctx);
  agents.pluginsUp();
  await until(() => said.includes("[cotal-session]"));
  const first = agents.rules();
  agents.pluginsUp();
  await until(() => !hands || !agents.rules().some((r) => r.action === RULES_END));
  ctx.end();
  await teardown?.();
  return { first, anew: agents.rules() };
}

try {
  await awaitBrokerReady(() => isReachable(servers), { servers, attempts: 50, delayMs: 200 });
  const lines = (): number => said.split(RULES_NOT_READ).length - 1;
  const settled = (rules: PermissionRule[]): boolean => decide(rules, "shell", "rm x") === "deny" && decide(rules, "edit", "x") === "allow";

  const one = await seat1("Settled1", true);
  check("1.x: the plugin settles the config OpenCode hands it", settled(listed(one.permission)) && !(RULES_END in one.permission), one.permission);
  check("1.x: and says nothing about it", said.includes("[cotal-session]") && lines() === 0, said);
  await seat1("Unread1", false);
  check("1.x: an OpenCode that hands it no config gets one line that says so", said.includes("[cotal-session]") && lines() === 1, said);
  await seat1("Asking1", true, true);
  check("1.x: a launch that asks gets no such line", said.includes("[cotal-session]") && lines() === 0, said);

  const two = await seat2("Settled2", true);
  const done = (rules: PermissionRule[]): boolean => settled(rules) && decide(rules, "read", "app.env") === "allow" && rules.every((r) => r.action !== RULES_END);
  check("2.x: the plugin settles the agents before the first turn, though OpenCode adds the config's rules after its plugins", done(two.first), two.first);
  check("2.x: and says nothing about it", said.includes("[cotal-session]") && lines() === 0, said);
  check("2.x: the rules are settled again after OpenCode set its plugins up anew", done(two.anew), two.anew);
  await seat2("Unread2", false);
  check("2.x: an OpenCode that hands it no agents gets one line that says so", said.includes("[cotal-session]") && lines() === 1, said);
  await seat2("Asking2", false, true);
  check("2.x: a launch that asks gets no such line", said.includes("[cotal-session]") && lines() === 0, said);
} finally {
  process.stderr.write = write;
  http.closeAllConnections();
  await new Promise<void>((resolve) => http.close(() => resolve()));
  await killAndAwaitExit(nats);
  releaseBroker();
  rmSync(root, { recursive: true, force: true });
}
finish();
process.exit();
