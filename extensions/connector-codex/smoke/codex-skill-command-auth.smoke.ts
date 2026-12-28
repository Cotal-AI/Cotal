/**
 * Codex skills through the agent endpoint (SPEC 13.22): the real Codex host, launched as a child,
 * on a JWT broker with the shipped auth callout. By default the host drives a fake app-server that
 * answers as codex-cli 0.170.0 was measured to (skill-command-app-server.mjs). With
 * `COTAL_CODEX_SKILLS_LIVE=1` it drives the installed `codex` instead, pointed at a local mock
 * Responses endpoint, so no login is needed and the cells check what reached the model.
 *
 * Covered: the owner's session lists Codex's enabled skills once each, by name and description, with
 * no path on the wire. A listed skill runs as a turn of its own that starts the skill: `turn/start`
 * carries `{ type: "skill", name, path }` with the listed path and the args as text, and live Codex
 * puts the SKILL.md body into the model request. An unknown or disabled skill ends `refused` with
 * `not-found` and starts no turn. The list leads with Codex's `compact` command. Compact (fake only)
 * sends `thread/compact/start`, which answers `{}` with no turn id, and reads started once Codex
 * marks a turn as the compaction with its `contextCompaction` item; the agent is idle after that
 * turn. Compact with arguments and an unknown command end `refused` and send nothing. A skill queued behind a turn that never ends stays queued until the
 * owner's `interrupt`, which answers `interrupted`; the stopped turn frees the thread and the skill
 * runs. With no turn running, `interrupt` answers `idle`, and so does one Codex refuses because the
 * turn ended while it was on its way (fake only). `turn-now` (fake only) stops the running turn by
 * its id, and the owner's words are the next turn, ahead of a queued skill and a waiting message. The owner's `turn` runs their words, and a PNG
 * they attach, as a turn of its own on the same thread: `turn/start` carries the text and the image as
 * a data URL, and live Codex puts both into the model request. `usage` answers no context until
 * Codex reports token usage, then the last call's total tokens in the model's window. Presence says
 * the agent serves interrupt, turn, images, usage and set-model, and reads native controls: the
 * catalog names Codex's native kinds, mcp, extensions, sessions, tasks and settings writable. The skills and the seat's Cotal MCP server read
 * with no path or URL, `checkpoints` and an action Codex does not carry out are `unimplemented`, and
 * presence carries the native controls counter.
 *
 * The `model` command and `set-model` (fake only) read every page of `model/list`, then send `thread/settings/update` with
 * the model and effort, and answers them. The next turn runs on them, and its `turn/start` names
 * neither. Without a variant it sends the model's default effort, and without a model it keeps the
 * model the thread runs, the switched one. An unlisted model is `not-found` and an unlisted effort
 * `failed-precondition`, both before Codex is asked, and an update Codex refuses is
 * `failed-precondition`. After the app-server crashes, the host sends the switch to the restarted
 * thread before any `turn/start`, and the new thread's first turn runs on it.
 *
 * `options` (fake only) lists the collaboration mode, Default or Plan, applying from the next turn,
 * and Codex's approval policy and sandbox as it reports them, both locked. `set-option` plan sends one
 * `thread/settings/update` with the mode and the model and effort the thread runs, answers plan
 * pending, moves presence `options.seq`, and the next turn runs in plan, after which plan is in force.
 * A mode Codex does not list is `bad-request`, an unknown setting `not-found` and a locked one
 * `failed-precondition`, none sent to Codex. A `set-model` keeps the mode. A mode chosen at an
 * attached TUI shows on the next read. After a crash the host sends the owner's mode to the new
 * thread before any `turn/start`.
 *
 * The `permissions` command (fake only) takes an approval policy or sandbox the launch allows,
 * sends one in `thread/settings/update`, reads the reported settings, and applies it to the
 * next turn. It queues while busy, survives an app-server restart and refuses stale runtimes,
 * unlisted values and policy-locked values before a native write.
 *
 * Run: pnpm smoke:codex-skill-command:auth   (needs `nats-server` on PATH; local-only)
 */
import { randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { connect, credsAuthenticator } from "@nats-io/transport-node";
import { SignJWT, generateKeyPair, type CryptoKey } from "jose";
import {
  AGENT_ENDPOINT, CotalEndpoint, EpEnvelopeError, createSpaceAuth, isReachable, mintCreds, mintLifecycleUid, newIdentity,
  provisionAgentDurables, serverConfig, setupSpaceStreams, writeLaunchMaterial,
  type CommandEntry, type CommandState, type EndpointReply, type EpPrincipal, type Presence,
} from "@cotal-ai/core";
import { createCalloutAuth, calloutPermissions, deriveOwnerToken, startAuthCallout, USER_TOKEN_VER, type AclResolver } from "@cotal-ai/auth";
import { SMOKE_BROKER_TOKEN, awaitBrokerReady, createSuite, freePort, killAndAwaitExit, teardownOnSignal } from "@cotal-ai/smoke-kit";

const live = /^(1|true|yes|on)$/i.test(process.env.COTAL_CODEX_SKILLS_LIVE ?? "");
const { check, finish } = createSuite();
const enc = (s: string) => new TextEncoder().encode(s);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (read: () => boolean, ms = 10_000): Promise<boolean> => {
  for (const deadline = Date.now() + ms; Date.now() < deadline; await sleep(50)) if (read()) return true;
  return read();
};
async function settled<T>(p: Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> {
  try { return { ok: true, value: await p }; } catch (error) { return { ok: false, error }; }
}
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const WAIT = 15_000;
const label = (s: CommandState): string => ("code" in s ? `${s.kind}/${s.code}` : s.kind);

const repo = fileURLToPath(new URL("../../../", import.meta.url));
const port = await freePort();
const servers = `nats://127.0.0.1:${port}`;
const space = `codexcmd-${randomUUID().slice(0, 8)}`;
const auth = await createSpaceAuth(space);
const callout = await createCalloutAuth({ space, operatorSeed: auth.operator.seed, accountPub: auth.account.pub });
const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
writeFileSync(join(dir, "server.conf"), serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port, storeDir: join(dir, "js"), extraAccounts: [{ pub: callout.account.pub, jwt: callout.account.jwt }] }));
const broker = spawn("nats-server", ["-c", join(dir, "server.conf")], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(broker, dir);

const { publicKey, privateKey } = await generateKeyPair("EdDSA");
const ISS = "https://auth.cotal.test";
const A = deriveOwnerToken("s".repeat(32), "better-auth|alice");
interface Who { owner: string; actor: string; kind: "interactive" | "managed-agent"; uid: string }
const who = (actor: string, kind: Who["kind"]): Who => ({ owner: A, actor, kind, uid: mintLifecycleUid() });
const W = { cody: who("cody", "managed-agent"), web: who("web", "interactive") };
const ledger = new Map(Object.values(W).map((w) => [w.uid, w]));
const resolveAcl: AclResolver = (t) => {
  const w = ledger.get(t.act.lifecycleUid!);
  if (!w) throw new Error(`no ledger row for ${t.owner}.${t.act.actor}`);
  return { allowSubscribe: [], allowPublish: [], lifecycleUid: w.uid, scope: [], kind: w.kind };
};
async function bearer(w: Who): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ sub: w.owner, ver: USER_TOKEN_VER, act: { owner: w.owner, actor: w.actor, scope: [], lifecycleUid: w.uid } })
    .setProtectedHeader({ alg: "EdDSA" }).setIssuer(ISS).setAudience(space).setSubject(w.owner)
    .setIssuedAt(now - 60).setNotBefore(now - 60).setExpirationTime(now + 780)
    .sign(privateKey as CryptoKey);
}

// The agent's working directory, with one repo skill. Live, HOME points here too, so only this
// skill and Codex's own system skills are found.
const work = join(dir, "work");
const SKILL_BODY = "Reply with the single word PINEAPPLE.";
for (const name of ["smoke-echo", "smoke-off"]) {
  mkdirSync(join(work, ".agents/skills", name), { recursive: true });
  writeFileSync(join(work, ".agents/skills", name, "SKILL.md"), `---\nname: ${name}\ndescription: ${name === "smoke-echo" ? "Reply with the word PINEAPPLE." : "A skill the user turned off."}\n---\n${SKILL_BODY}\n`);
}
const ECHO_PATH = join(work, ".agents/skills/smoke-echo/SKILL.md");
/** A 1×1 red PNG. */
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";

// What the harness was asked. Fake: the app-server journals each request, with a `turn/start`'s input
// and the model and effort it runs on. Live: the mock Responses endpoint records the last user text of
// each model request.
const fakeLog = join(dir, "fake.log.jsonl");
const modelTurns: string[] = [];
let usersSeen = 0;
interface FakeEntry {
  ev: string;
  pid?: number;
  method?: string;
  params?: Record<string, unknown>;
  input?: { type: string; name?: string; path?: string; text?: string }[];
  model?: string;
  effort?: string;
  runs?: { model: string; effort: string | null; mode: string };
  permissions?: { approval: string; sandbox: string };
}
const fakeEntries = (): FakeEntry[] => existsSync(fakeLog) ? readFileSync(fakeLog, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as FakeEntry) : [];
const fakeTurns = (): FakeEntry[] => fakeEntries().filter((e) => e.method === "turn/start");
const turnCount = () => (live ? modelTurns.length : fakeTurns().length);

const mock = createServer((req, res) => {
  let raw = "";
  req.on("data", (d) => (raw += d));
  req.on("end", () => {
    if (!req.url?.endsWith("/responses")) return void res.writeHead(404).end();
    const input = (JSON.parse(raw) as { input?: { type?: string; role?: string; content?: { text?: string; image_url?: string }[] }[] }).input ?? [];
    const users = input.filter((i) => i.type === "message" && i.role === "user").map((i) => (i.content ?? []).map((c) => c.text ?? (c.image_url ? `[image ${c.image_url.slice(0, 22)}]` : "")).join(""));
    // Each request carries the thread's whole history, so a turn's own input is the user messages
    // added since the previous request.
    const own = users.slice(usersSeen).join("\n");
    usersSeen = users.length;
    modelTurns.push(own);
    res.writeHead(200, { "content-type": "text/event-stream" });
    const ev = (type: string, data: Record<string, unknown>) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    ev("response.created", { response: { id: "resp" } });
    if (own.includes("HOLD-OPEN")) return; // never completes, so only an interrupt ends the turn
    ev("response.output_item.done", { item: { type: "message", role: "assistant", id: `msg_${modelTurns.length}`, content: [{ type: "output_text", text: own.includes(SKILL_BODY) ? "PINEAPPLE" : "OK" }] } });
    ev("response.completed", { response: { id: "resp", usage: { input_tokens: 1, input_tokens_details: null, output_tokens: 1, output_tokens_details: null, total_tokens: 2 } } });
    res.end();
  });
});
mock.listen(0, "127.0.0.1");
await once(mock, "listening");

const stops: Array<() => Promise<unknown>> = [];
let host: ChildProcess | undefined;
const hostOut: string[] = [];
const verdict = (r: { ok: true; value: EndpointReply } | { ok: false; error: unknown }): string =>
  r.ok ? (r.value.ok ? "ok" : `${r.value.error.code}/${r.value.error.outcome ?? "-"}`)
    : r.error instanceof EpEnvelopeError ? `${r.error.code}/${r.error.outcome ?? "-"}` : `threw ${(r.error as Error).message}`;

function hostEnv(bearerFile: string, sentinelFile: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith("COTAL_")) delete env[k];
  Object.assign(env, {
    COTAL_NAME: "cody", COTAL_ID: "cody", COTAL_SPACE: space, COTAL_SERVERS: servers, COTAL_LIFECYCLE_UID: W.cody.uid,
    COTAL_OWNER: A, COTAL_ACTOR: "cody", COTAL_SENTINEL_CREDS: sentinelFile, COTAL_CODEX_HOME: dir, COTAL_CODEX_TUI: "0",
    COTAL_BEARER_CMD: JSON.stringify([process.execPath, "-e", "process.stdout.write(require('node:fs').readFileSync(process.argv[1], 'utf8'))", bearerFile]),
  });
  if (live) {
    const mockUrl = `http://127.0.0.1:${(mock.address() as { port: number }).port}/v1`;
    Object.assign(env, {
      HOME: work,
      COTAL_MODEL: "mock-model",
      COTAL_CODEX_CONFIG: JSON.stringify({
        model_provider: '"mock"',
        "model_providers.mock": `{ name = "mock", base_url = "${mockUrl}", wire_api = "responses", supports_websockets = false }`,
        "skills.config": `[{ path = "${join(work, ".agents/skills/smoke-off/SKILL.md")}", enabled = false }]`,
      }),
    });
    delete env.CODEX_HOME;
    delete env.OPENAI_API_KEY;
  } else {
    const bin = join(dir, "fake-codex");
    const bearerCmd = [process.execPath, "-e", "process.stdout.write(require('node:fs').readFileSync(process.argv[1], 'utf8'))", bearerFile];
    const material = writeLaunchMaterial({
      servers,
      userAuth: { owner: A, actor: "cody", sentinelCredsPath: sentinelFile, bearerCmd },
      fixedOptions: { "approval-policy": ["never", "on-request"], sandbox: ["workspace-write", "read-only"] },
    });
    writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${join(repo, "extensions/connector-codex/smoke/skill-command-app-server.mjs")}" "$@"\n`);
    chmodSync(bin, 0o755);
    Object.assign(env, { COTAL_CODEX_BIN: bin, COTAL_LAUNCH_MATERIAL: material, FAKE_CODEX_LOG: fakeLog, COTAL_MODEL: "fake-model" });
    for (const key of ["COTAL_SERVERS", "COTAL_OWNER", "COTAL_ACTOR", "COTAL_SENTINEL_CREDS", "COTAL_BEARER_CMD"]) delete env[key];
  }
  return env;
}

try {
  await awaitBrokerReady(() => isReachable(servers), { servers, attempts: 50, delayMs: 100 });
  const provisionerCreds = await mintCreds(auth, newIdentity(), "provisioner");
  await setupSpaceStreams({ servers, space, creds: provisionerCreds });
  const provisioner = new CotalEndpoint({ space, servers, creds: provisionerCreds, card: { name: "provisioner", kind: "endpoint" }, consume: false, registerPresence: false, watchPresence: false });
  provisioner.on("error", () => {});
  stops.push(() => provisioner.stop());
  await provisioner.start();
  await provisionAgentDurables(provisioner, { owner: A, actor: "cody", lifecycleUid: W.cody.uid }, { durableMembership: false });
  const calloutNc = await connect({ servers, authenticator: credsAuthenticator(enc(callout.calloutCreds)) });
  stops.push(() => calloutNc.close());
  startAuthCallout(calloutNc as never, {
    xkeySeed: callout.xkey.seed,
    authAccount: { pub: callout.account.pub, signingSeed: callout.account.signingSeed },
    dataAccount: { pub: auth.account.pub, signingSeed: auth.account.signingSeed },
    space,
    token: { key: publicKey as never, issuer: ISS },
    recordIssuance: async () => {},
    authorizeActor: () => {},
    permissionsFor: calloutPermissions(resolveAcl, async () => {}),
    log: () => {},
  });
  const webEp = new CotalEndpoint({ space, servers, bearer: () => bearer(W.web), sentinelCreds: callout.sentinelCreds, lifecycleUid: W.web.uid,
    card: { owner: A, actor: "web", name: "web", kind: "agent" }, channels: [], consume: false, watchChannels: false, registerPresence: false, watchPresence: true });
  webEp.on("error", () => {});
  stops.push(() => webEp.stop());
  await webEp.start();
  // The host is its own process, so its runtime id is the one its presence carries.
  let cody: EpPrincipal | undefined;
  const call = (command: string, args: Record<string, unknown> = {}) =>
    settled(webEp.callPrincipal({ endpoint: AGENT_ENDPOINT, principal: cody!, command, authority: "owner", args, deadlineMs: WAIT }));
  const queue = async (args: Record<string, unknown>): Promise<{ verdict: string; id?: string }> => {
    const r = await call("command", args);
    const id = r.ok && r.value.ok ? (r.value.data as { id?: unknown }).id : undefined;
    return { verdict: verdict(r), ...(typeof id === "string" ? { id } : {}) };
  };
  const readState = async (id: string | undefined): Promise<string> => {
    const r = await call("command-state", { id });
    return r.ok && r.value.ok ? label((r.value.data as { state: CommandState }).state) : verdict(r);
  };
  const commandState = async (id: string | undefined): Promise<CommandState | undefined> => {
    const r = await call("command-state", { id });
    return r.ok && r.value.ok ? (r.value.data as { state: CommandState }).state : undefined;
  };
  const settle = async (id: string | undefined, ms = 10_000): Promise<string> => {
    let s = await readState(id);
    for (const end = Date.now() + ms; (s === "queued" || s === "taken") && Date.now() < end; s = await readState(id)) await sleep(25);
    return s;
  };
  const run = async (args: Record<string, unknown>) => {
    const q = await queue(args);
    return { ...q, label: await settle(q.id) };
  };

  const bearerFile = join(dir, "bearer"), sentinelFile = join(dir, "sentinel.creds");
  writeFileSync(bearerFile, await bearer(W.cody), { mode: 0o600 });
  writeFileSync(sentinelFile, callout.sentinelCreds, { mode: 0o600 });
  const tsx = join(repo, "node_modules/.bin/tsx");
  host = spawn(tsx, [join(repo, "extensions/connector-codex/src/host-main.ts")], { cwd: work, env: hostEnv(bearerFile, sentinelFile), stdio: ["ignore", "pipe", "pipe"] });
  host.stdout?.on("data", (c) => hostOut.push(String(c)));
  host.stderr?.on("data", (c) => hostOut.push(String(c)));
  const served = await until(() => webEp.getRoster().some((p: Presence) => p.card.id === `${A}.cody` && p.status === "idle" && p.prompts !== undefined), live ? 60_000 : 20_000);
  const presence = webEp.getRoster().find((p) => p.card.id === `${A}.cody`);
  if (presence?.runtime) cody = { owner: A, actor: "cody", uid: W.cody.uid, runtimeId: presence.runtime.id };
  check(`the host came online${live ? " on the installed codex" : ""}`, served && cody !== undefined, served ? undefined : hostOut.join("").slice(-3000));
  check("presence says the agent serves interrupt, turn, images, usage, set-model, sent, options, set-option, native controls, native actions and turn-now",
    same(presence?.agentEndpoint, { interrupt: true, turn: true, images: true, usage: true, setModel: true, sent: true, steer: false, options: true, setOption: true, nativeControls: true, nativeActions: true, turnNow: true }), presence?.agentEndpoint);
  const fresh = await call("usage");
  // Revision 11 over the shipped principal route: the catalog, one kind's rows, an unserved kind, and
  // an action the seat does not carry out.
  const runtimeId = cody?.runtimeId;
  const nativeCatalog = await call("native-controls", { runtimeId, kind: "catalog" });
  const catalogKinds = nativeCatalog.ok && nativeCatalog.value.ok ? (nativeCatalog.value.data as { items: { kind: string; writable: boolean }[] }).items : undefined;
  check("native-controls lists Codex's nine kinds, mcp, extensions, sessions, tasks and settings writable",
    same(catalogKinds?.map((r) => r.kind), ["mcp", "extensions", "sessions", "history", "tasks", "accounts", "limits", "hooks", "settings"]) && same(catalogKinds?.filter((r) => r.writable).map((r) => r.kind), ["mcp", "extensions", "sessions", "tasks", "settings"]), nativeCatalog.ok ? nativeCatalog.value : verdict(nativeCatalog));
  const skillRows = await call("native-controls", { runtimeId, kind: "extensions" });
  const skillTitles = skillRows.ok && skillRows.value.ok ? (skillRows.value.data as { items: { title: string; category: string; enabled?: boolean }[] }).items : undefined;
  // Every entry `skills/list` names is a row, a disabled and a shadowed skill included.
  check("native-controls extensions reads the skills Codex lists, with no path on the wire",
    (live ? (skillTitles?.length ?? 0) > 0 : skillTitles?.filter((r) => r.category === "skill").length === 4) && !JSON.stringify(skillRows).includes("SKILL.md"), skillRows.ok ? skillRows.value : verdict(skillRows));
  const mcpRows = await call("native-controls", { runtimeId, kind: "mcp" });
  const cotalRow = mcpRows.ok && mcpRows.value.ok ? (mcpRows.value.data as { items: Record<string, unknown>[] }).items.find((r) => r.title === "cotal") : undefined;
  check("native-controls mcp reads the seat's Cotal server connected over http, with no URL",
    cotalRow?.connection === "connected" && cotalRow.transport === "http" && (live || cotalRow.tools === 2) && !JSON.stringify(mcpRows).includes("127.0.0.1"), mcpRows.ok ? mcpRows.value : verdict(mcpRows));
  const checkpoints = await call("native-controls", { runtimeId, kind: "checkpoints" });
  check("native-controls checkpoints is unimplemented", verdict(checkpoints).startsWith("unimplemented"), verdict(checkpoints));
  const act = await call("native-action", { runtimeId, revision: "AAAAAAAAAAAAAAAA", key: "codex-native-action-1", action: "mcp-reconnect", resourceId: "AAAAAAAAAAAAAAAA", args: {} });
  check("native-action for an action Codex does not carry out is unimplemented, not-executed", verdict(act) === "unimplemented/not-executed", verdict(act));
  check("presence carries the native controls counter", typeof webEp.getRoster().find((p) => p.card.id === `${A}.cody`)?.nativeControls?.seq === "number");
  check("before Codex reports token usage, usage answers supported with no context",
    fresh.ok && fresh.value.ok && same(fresh.value.data, { supported: true }), fresh.ok ? fresh.value : verdict(fresh));

  const listed = await call("commands");
  const catalog = listed.ok && listed.value.ok ? (listed.value.data as { supported: boolean; commands?: CommandEntry[] }) : undefined;
  const echo = catalog?.commands?.find((e) => e.name === "smoke-echo");
  const names = catalog?.commands?.map((e) => e.name) ?? [];
  const modelCommand = catalog?.commands?.find((e) => e.name === "model");
  const permissionsCommand = catalog?.commands?.find((e) => e.name === "permissions");
  check("commands lists Codex's compact, model and permissions commands first, then its enabled skills as skills, once each, the repo skill first under its name and description, and leaves out the disabled one",
    catalog?.supported === true && same(echo, { name: "smoke-echo", target: "skill", description: "Reply with the word PINEAPPLE." })
    && names.filter((n) => n === "smoke-echo").length === 1 && !names.includes("smoke-off") && names.includes("imagegen")
    && catalog.commands![0]?.target === "command" && catalog.commands![0]?.name === "compact"
    && same(modelCommand, { name: "model", target: "command", description: "Switch this Codex thread to a listed model and optional reasoning effort.", inputHint: "<model> [effort]" })
    && same(permissionsCommand, { name: "permissions", target: "command", description: "Set one Codex permission within its launch limits.", inputHint: "<approval-policy|sandbox> <value>" })
    && catalog.commands!.slice(3).every((e) => e.target === "skill"), catalog ?? verdict(listed));
  check("the reply carries no skill path", !JSON.stringify(catalog ?? {}).includes("SKILL.md"), catalog);
  check("listing ran nothing", turnCount() === 0, turnCount());

  const ran = await run({ target: "skill", name: "smoke-echo", args: "go" });
  check("a listed skill is accepted and reads started", ran.verdict === "ok" && ran.label === "started", ran);
  await until(() => turnCount() >= 1);
  if (live) {
    check("Codex put the SKILL.md body into the model request beside the args, so the skill ran as a skill",
      modelTurns.length === 1 && modelTurns[0].includes("<skill>") && modelTurns[0].includes(SKILL_BODY) && modelTurns[0].includes("go"), modelTurns);
  } else {
    check("turn/start started the skill by its listed path, with the args as text",
      same(fakeTurns()[0]?.input, [{ type: "skill", name: "smoke-echo", path: ECHO_PATH }, { type: "text", text: "go", text_elements: [] }]), fakeTurns());
  }
  await until(() => webEp.getRoster().some((p) => p.card.id === `${A}.cody` && p.status === "idle"));

  const before = turnCount();
  const unknown = await run({ target: "skill", name: "nope" });
  const off = await run({ target: "skill", name: "smoke-off" });
  const unsupported = await Promise.all(["context", "clear", "reload", "mcp"].map(async (name) => {
    const ran = await run({ target: "command", name });
    return { name, ran, state: await commandState(ran.id) };
  }));
  const compactArgs = await run({ target: "command", name: "compact", args: "now" });
  check("context, clear, reload and mcp retain the exact no-native-method refusal",
    unsupported.every(({ name, ran, state }) => ran.label === "refused/not-found" && state?.kind === "refused"
      && state.message === `Codex runs no command named "${name}" through its app-server`), unsupported);
  check("an unknown and a disabled skill, and compact with arguments are accepted and end refused",
    unknown.label === "refused/not-found" && off.label === "refused/not-found" && compactArgs.label === "refused/failed-precondition",
    [unknown, off, compactArgs]);
  await sleep(500);
  check("none of them started a turn", turnCount() === before, turnCount() - before);
  if (!live) {
    check("none of them sent a compaction", fakeEntries().every((e) => e.method !== "thread/compact/start"));
    const compacted = await run({ target: "command", name: "compact" });
    const sent = fakeEntries().filter((e) => e.method === "thread/compact/start");
    check("compact reads started once Codex marked the compaction's turn, after one thread/compact/start for the seat's thread",
      compacted.label === "started" && sent.length === 1 && same(sent[0]?.params, { threadId: "t_skills" }), [compacted, sent]);
    check("after the compaction's turn the agent is idle, and it started no turn/start",
      await until(() => webEp.getRoster().some((p) => p.card.id === `${A}.cody` && p.status === "idle")) && turnCount() === before, turnCount() - before);
  }

  const said = await call("turn", { text: "OWNER-WORDS" });
  const saidId = said.ok && said.value.ok ? (said.value.data as { id?: string }).id : undefined;
  check("the owner's turn is accepted and reads started", verdict(said) === "ok" && (await settle(saidId)) === "started", verdict(said));
  await until(() => turnCount() >= before + 1);
  check("it runs their words as typed", live ? modelTurns.at(-1)?.includes("OWNER-WORDS") === true
    : same(fakeTurns().at(-1)?.input, [{ type: "text", text: "OWNER-WORDS", text_elements: [] }]), live ? modelTurns.at(-1) : fakeTurns().at(-1));
  await until(() => webEp.getRoster().some((p) => p.card.id === `${A}.cody` && p.status === "idle"));
  const shown = await call("turn", { text: "LOOK", images: [{ mimeType: "image/png", data: PNG }] });
  const shownId = shown.ok && shown.value.ok ? (shown.value.data as { id?: string }).id : undefined;
  check("a turn with a PNG is accepted and reads started", verdict(shown) === "ok" && (await settle(shownId)) === "started", verdict(shown));
  await until(() => turnCount() >= before + 2);
  check("the image goes with the text as a data URL", live ? ["LOOK", "[image data:image/png;base64,"].every((part) => modelTurns.at(-1)?.includes(part))
    : same(fakeTurns().at(-1)?.input, [{ type: "text", text: "LOOK", text_elements: [] }, { type: "image", url: `data:image/png;base64,${PNG}` }]), live ? modelTurns.at(-1) : fakeTurns().at(-1));
  await until(() => webEp.getRoster().some((p) => p.card.id === `${A}.cody` && p.status === "idle"));
  const used = await call("usage");
  const context = used.ok && used.value.ok ? (used.value.data as { context?: { used: number; size: number } }).context : undefined;
  check("after a turn, usage answers the last call's total tokens in the model's window",
    live ? (context?.used ?? 0) > 0 && (context?.size ?? 0) > 0 : same(context, { used: 1000 + before + 2, size: 258400 }), used.ok ? used.value : verdict(used));
  const ownerTurns = 2;

  const idle = await call("interrupt");
  check("with no turn running, interrupt answers idle", idle.ok && idle.value.ok && same(idle.value.data, { state: "idle" }), idle.ok ? idle.value : verdict(idle));

  await webEp.unicast(`${A}.cody`, "HOLD-OPEN until interrupted");
  const holding = await until(() => turnCount() > before + ownerTurns);
  const stuck = await queue({ target: "skill", name: "smoke-echo" });
  await sleep(3000);
  const behind = await readState(stuck.id);
  check("a skill sent while a turn that never ends runs still reads queued 3 s later, and starts no turn",
    holding && stuck.verdict === "ok" && behind === "queued" && turnCount() === before + ownerTurns + 1, [holding, stuck.verdict, behind, turnCount() - before]);
  const stop = await call("interrupt");
  const freed = await settle(stuck.id);
  check("the owner's interrupt answers interrupted, and the queued skill then runs: it reads started",
    stop.ok && stop.value.ok && same(stop.value.data, { state: "interrupted" }) && freed === "started", [verdict(stop), stop.ok && stop.value.ok ? stop.value.data : undefined, freed]);
  await until(() => turnCount() >= before + ownerTurns + 2);
  const last = live ? modelTurns.at(-1) ?? "" : JSON.stringify(fakeTurns().at(-1)?.input ?? []);
  check("that turn is the skill", live ? last.includes(SKILL_BODY) && !last.includes("HOLD-OPEN") : last.includes('"type":"skill"'), last);

  if (!live) {
    // A turn can end while the interrupt is on its way. Codex then refuses it, and nothing was stopped.
    await until(() => webEp.getRoster().some((p) => p.card.id === `${A}.cody` && p.status === "idle"));
    const raced = turnCount();
    await webEp.unicast(`${A}.cody`, "RACE-END");
    await until(() => turnCount() > raced);
    const late = await call("interrupt");
    check("an interrupt that reaches Codex after the turn ended answers idle",
      late.ok && late.value.ok && same(late.value.data, { state: "idle" }), late.ok ? late.value : verdict(late));

    // turn-now: the stop names the running turn's id, and the owner's words start next, ahead of a
    // queued skill and of a waiting message.
    await until(() => webEp.getRoster().some((p) => p.card.id === `${A}.cody` && p.status === "idle"));
    const heldAt = turnCount();
    await webEp.unicast(`${A}.cody`, "HOLD-OPEN for turn-now");
    await until(() => turnCount() > heldAt);
    const heldId = `turn_${turnCount()}`;
    const waitingSkill = await queue({ target: "skill", name: "smoke-echo" });
    await webEp.unicast(`${A}.cody`, "PEER-WAITING");
    const nowReply = await call("turn-now", { text: "NOW-WORDS", key: "codex-turn-now-key-1" });
    const nowData = nowReply.ok && nowReply.value.ok ? nowReply.value.data as { id: string; stopped: string; as: string } : undefined;
    check("turn-now stops the running turn and answers interrupted, as user", nowData?.stopped === "interrupted" && nowData.as === "user", nowReply.ok ? nowReply.value : verdict(nowReply));
    const stopsSent = fakeEntries().filter((e) => e.method === "turn/interrupt").map((e) => e.params?.turnId);
    check("the stop names the running turn's id", stopsSent.at(-1) === heldId, stopsSent);
    await settle(nowData?.id);
    await until(() => turnCount() > heldAt + 1);
    check("the owner's words are the next turn, before the queued skill and the waiting message",
      JSON.stringify(fakeTurns()[heldAt + 1]?.input ?? []).includes("NOW-WORDS"), fakeTurns().slice(heldAt).map((t) => t.input));
    await settle(waitingSkill.id);

    // model command and set-model: checked against model/list, then thread/settings/update, from the next turn on.
    await until(() => webEp.getRoster().some((p) => p.card.id === `${A}.cody` && p.status === "idle"));
    const updates = () => fakeEntries().filter((e) => e.method === "thread/settings/update").map((e) => e.params);
    const answer = (r: Awaited<ReturnType<typeof call>>) => (r.ok && r.value.ok ? r.value.data : verdict(r));
    const ownerTurn = async (text: string): Promise<FakeEntry | undefined> => {
      const r = await call("turn", { text });
      const state = await settle(r.ok && r.value.ok ? (r.value.data as { id?: string }).id : undefined, 20_000);
      const find = () => fakeTurns().find((t) => JSON.stringify(t.input).includes(text));
      await until(() => find() !== undefined);
      return find() ?? ({ ev: `the turn did not run: ${verdict(r)} ${state}` } as FakeEntry);
    };
    const commandStart = updates().length;
    const modelRan = await run({ target: "command", name: "model", args: "fake-next low" });
    check("the model command reads started and reports the native selection",
      modelRan.verdict === "ok" && modelRan.label === "started", modelRan);
    const commandLists = fakeEntries().filter((e) => e.method === "model/list").map((e) => e.params);
    check("the model command read both model/list pages and sent thread/settings/update for this thread",
      same(commandLists, [{ includeHidden: true }, { includeHidden: true, cursor: "page-2" }])
      && same(updates().slice(commandStart), [{ threadId: "t_skills", model: "fake-next", effort: "low" }]), [commandLists, updates().slice(commandStart)]);
    check("the model command completed without a harness turn and left the seat idle",
      fakeTurns().every((turn) => !JSON.stringify(turn.input).includes("fake-next low"))
      && webEp.getRoster().find((p) => p.card.id === `${A}.cody`)?.status === "idle");
    const switchedCard = webEp.getRoster().find((p) => p.card.id === `${A}.cody`)?.card.meta;
    check("the model command records its selection on the agent card",
      switchedCard?.model === "fake-next" && switchedCard.variant === "low"
      && same(switchedCard["ai.cotal.model-set"], { model: "fake-next", variant: "low" }), switchedCard);
    const commandTurn = await ownerTurn("AFTER-MODEL-COMMAND");
    check("the next turn runs on the model command's model and effort",
      same(commandTurn?.runs, { model: "fake-next", effort: "low", mode: "default" }), commandTurn);
    await until(() => webEp.getRoster().some((p) => p.card.id === `${A}.cody` && p.status === "idle"));
    const beforeStale = updates().length;
    const stale = await settled(webEp.callPrincipal({ endpoint: AGENT_ENDPOINT, principal: { ...cody!, runtimeId: `${cody!.runtimeId}-stale` }, command: "command", authority: "owner", args: { target: "command", name: "model", args: "fake-model high" }, deadlineMs: 1000 }));
    check("a model command sent to a stale runtime is unavailable and sends no native write",
      verdict(stale) === "unavailable/not-executed" && updates().length === beforeStale, [verdict(stale), updates().slice(beforeStale)]);
    const beforeBadCommand = updates().length;
    const noModel = await run({ target: "command", name: "model", args: "gpt-nope" });
    const noEffort = await run({ target: "command", name: "model", args: "fake-next medium" });
    const badShape = await run({ target: "command", name: "model", args: "" });
    check("the model command refuses an unlisted model, an unlisted effort and missing input before a native write",
      noModel.label === "refused/failed-precondition" && noEffort.label === "refused/failed-precondition"
      && badShape.label === "refused/failed-precondition" && updates().length === beforeBadCommand,
      [noModel, noEffort, badShape, updates().slice(beforeBadCommand)]);
    writeFileSync(`${fakeLog}.late-model`, "");
    const lateStartedAt = Date.now();
    const lateQueued = await queue({ target: "command", name: "model", args: "fake-late low" });
    const lateModel = { ...lateQueued, label: await settle(lateQueued.id, 20_000) };
    const lateElapsed = Date.now() - lateStartedAt;
    check("a native model command gives up after 10 seconds instead of holding the command lane for 60",
      lateModel.label === "unknown/internal" && lateElapsed >= 9_000 && lateElapsed < 20_000, { lateModel, lateElapsed });
    await sleep(1_000);
    const lateRestartAt = fakeEntries().length;
    writeFileSync(`${fakeLog}.crash`, "");
    await until(() => fakeEntries().slice(lateRestartAt).some((e) => e.method === "thread/settings/update"), 30_000);
    check("a late successful model write remains the restart selection",
      fakeEntries().slice(lateRestartAt).some((e) => e.method === "thread/settings/update" && e.params?.model === "fake-late" && e.params?.effort === "low"),
      fakeEntries().slice(lateRestartAt).map((e) => ({ method: e.method, params: e.params })));
    await until(() => webEp.getRoster().some((p) => p.card.id === `${A}.cody` && p.status === "idle"), 20_000);

    const beforeQueuedModel = updates().length;
    await webEp.unicast(`${A}.cody`, "HOLD-OPEN model command");
    await until(() => fakeTurns().some((t) => JSON.stringify(t.input).includes("HOLD-OPEN model command")));
    const queuedModel = await queue({ target: "command", name: "model", args: "fake-model high" });
    await sleep(300);
    check("a model command sent while a turn runs stays queued and sends no settings update",
      queuedModel.verdict === "ok" && await readState(queuedModel.id) === "queued" && updates().length === beforeQueuedModel,
      [queuedModel, await readState(queuedModel.id), updates().slice(beforeQueuedModel)]);
    await call("interrupt");
    const queuedModelState = await settle(queuedModel.id);
    check("after the turn ends, the queued model command sends its native switch and reads started",
      queuedModelState === "started" && same(updates().at(-1), { threadId: "t_skills", model: "fake-model", effort: "high" }),
      [queuedModelState, updates().at(-1)]);

    writeFileSync(`${fakeLog}.hold-settings`, "");
    const serialStart = updates().length;
    const serialCommand = await queue({ target: "command", name: "model", args: "fake-next low" });
    await until(() => updates().length === serialStart + 1);
    const serialSetModel = call("set-model", { model: "fake-model", variant: "medium" });
    await sleep(300);
    check("a set-model call waits behind an in-flight model command on the shared option lane",
      updates().length === serialStart + 1, updates().slice(serialStart));
    rmSync(`${fakeLog}.hold-settings`, { force: true });
    const serialSetModelAnswer = await serialSetModel;
    check("the shared option lane sends the command and set-model writes in arrival order",
      await settle(serialCommand.id) === "started" && verdict(serialSetModelAnswer) === "ok"
      && same(updates().slice(serialStart), [
        { threadId: "t_skills", model: "fake-next", effort: "low" },
        { threadId: "t_skills", model: "fake-model", effort: "medium" },
      ]), [updates().slice(serialStart), verdict(serialSetModelAnswer)]);

    const setModelStart = updates().length;
    const listStart = fakeEntries().filter((e) => e.method === "model/list").length;
    const next = await call("set-model", { model: "fake-next", variant: "low" });
    check("set-model to a listed model and effort answers the model and effort Codex runs",
      same(answer(next), { model: "fake-next", variant: "low" }), answer(next));
    const lists = fakeEntries().filter((e) => e.method === "model/list").slice(listStart).map((e) => e.params);
    check("the host read both pages of model/list with hidden models, then sent thread/settings/update with that model and effort",
      same(lists, [{ includeHidden: true }, { includeHidden: true, cursor: "page-2" }]) && same(updates().slice(setModelStart), [{ threadId: "t_skills", model: "fake-next", effort: "low" }]), [lists, updates().slice(setModelStart)]);
    const switched = await ownerTurn("AFTER-SWITCH");
    check("the next turn runs on fake-next at low effort, and its turn/start names neither, so the thread's setting decides",
      same(switched?.runs, { model: "fake-next", effort: "low", mode: "default" }) && switched?.model === undefined && switched?.effort === undefined, switched);
    await until(() => webEp.getRoster().some((p) => p.card.id === `${A}.cody` && p.status === "idle"));

    const effortOnly = await call("set-model", { variant: "high" });
    check("set-model with only a variant keeps the model the thread runs, the switched one, and changes the effort",
      same(answer(effortOnly), { model: "fake-next", variant: "high" }) && same(updates().at(-1), { threadId: "t_skills", model: "fake-next", effort: "high" }), [answer(effortOnly), updates().at(-1)]);
    const modelOnly = await call("set-model", { model: "fake-model" });
    check("set-model with only a model sends that model's default effort from model/list",
      same(answer(modelOnly), { model: "fake-model", variant: "medium" }) && same(updates().at(-1), { threadId: "t_skills", model: "fake-model", effort: "medium" }), [answer(modelOnly), updates().at(-1)]);

    const sent = updates().length;
    const unlisted = await call("set-model", { model: "gpt-nope" });
    const effortOff = await call("set-model", { variant: "xhigh" });
    const pairOff = await call("set-model", { model: "fake-next", variant: "medium" });
    check("an unlisted model is not-found, and an effort the model does not list is failed-precondition, both before Codex is asked",
      verdict(unlisted) === "not-found/not-executed" && verdict(effortOff) === "failed-precondition/not-executed"
      && verdict(pairOff) === "failed-precondition/not-executed" && updates().length === sent, [verdict(unlisted), verdict(effortOff), verdict(pairOff), updates().length - sent]);
    const codexSaidNo = await call("set-model", { model: "fake-refused" });
    check("a switch Codex refuses with an error answer is failed-precondition",
      verdict(codexSaidNo) === "failed-precondition/not-executed" && updates().length === sent + 1 && updates().at(-1)?.model === "fake-refused", [verdict(codexSaidNo), updates().slice(sent)]);

    // The restarted app-server resumes the thread and reapplies the switch before taking a turn.
    const kept = await call("set-model", { model: "fake-next", variant: "low" });
    const mark = fakeEntries().length;
    writeFileSync(`${fakeLog}.crash`, "");
    await until(() => fakeEntries().slice(mark).some((e) => e.method === "thread/settings/update"), 30_000);
    const tail = fakeEntries().slice(mark);
    const died = tail.findIndex((e) => e.ev === "died");
    const restarted = tail.findIndex((e, i) => i > died && e.method === "thread/resume" && e.params?.threadId === "t_skills");
    const reapplied = tail.findIndex((e, i) => i > restarted && e.method === "thread/settings/update");
    const firstTurn = tail.findIndex((e, i) => i > restarted && e.method === "turn/start");
    check("after the app-server crashes, the host sends the switch to the restarted thread before any turn/start",
      same(answer(kept), { model: "fake-next", variant: "low" }) && died >= 0 && restarted > died && reapplied > restarted && (firstTurn < 0 || firstTurn > reapplied)
      && same(tail[reapplied]?.params, { threadId: "t_skills", model: "fake-next", effort: "low" }), { tail: tail.map((e) => e.method ?? e.ev), host: hostOut.join("").slice(-1500) });
    const reborn = await ownerTurn("AFTER-RESTART");
    check("the restarted thread's first turn runs on fake-next at low effort",
      same(reborn?.runs, { model: "fake-next", effort: "low", mode: "default" }), reborn);
    await until(() => webEp.getRoster().some((p) => p.card.id === `${A}.cody` && p.status === "idle"));

    // options and set-option: the collaboration mode, written with thread/settings/update.
    type Opt = { id: string; value: unknown; pending?: unknown; unsettled?: unknown; locked?: string; applies?: string; choices?: { value: string }[] };
    const optionsNow = async (): Promise<{ seq: number; options: Opt[] } | string> => {
      const r = await call("options");
      return r.ok && r.value.ok ? (r.value.data as { seq: number; options: Opt[] }) : verdict(r);
    };
    const opt = (o: { options: Opt[] } | string, id: string): Opt | undefined => (typeof o === "string" ? undefined : o.options.find((x) => x.id === id));
    const seqOf = () => webEp.getRoster().find((p) => p.card.id === `${A}.cody`)?.options?.seq;
    const first = await optionsNow();
    const mode0 = opt(first, "collaboration-mode");
    check("options lists the collaboration mode, Default or Plan, in force default, applying from the next turn, with nothing pending",
      mode0?.value === "default" && mode0.applies === "next-turn" && mode0.pending === undefined && mode0.locked === undefined
      && same(mode0.choices?.map((c) => c.value), ["default", "plan"]), first);
    check("approvals and sandbox are listed as Codex reports them, with the launch's allowed choices",
      opt(first, "approval-policy")?.value === "never" && opt(first, "sandbox")?.value === "workspace-write"
      && opt(first, "approval-policy")?.locked === undefined && opt(first, "sandbox")?.locked === undefined
      && same(opt(first, "approval-policy")?.choices?.map((c) => c.value), ["on-request", "never"])
      && same(opt(first, "sandbox")?.choices?.map((c) => c.value), ["read-only", "workspace-write"]), first);
    const seq0 = seqOf();
    const sentBefore = updates().length;
    const planned = await call("set-option", { id: "collaboration-mode", value: "plan" });
    const written = planned.ok && planned.value.ok ? (planned.value.data as { written: string; options: Opt[] }) : undefined;
    check("set-option plan answers with plan pending for the next turn, and default still in force",
      written?.written === "collaboration-mode" && opt(written, "collaboration-mode")?.value === "default" && opt(written, "collaboration-mode")?.pending === "plan", written ?? verdict(planned));
    check("the host sent one thread/settings/update with the mode and the model and effort the thread runs, so the mode changes nothing else",
      updates().length === sentBefore + 1 && same(updates().at(-1), { threadId: "t_skills", collaborationMode: { mode: "plan", settings: { model: "fake-next", reasoning_effort: "low", developer_instructions: null } } }), updates().slice(sentBefore));
    check("presence options.seq moved", await until(() => (seqOf() ?? -1) > (seq0 ?? -1)), [seq0, seqOf()]);
    const planTurn = await ownerTurn("IN-PLAN");
    check("the next turn runs in plan mode, on the same model and effort", same(planTurn?.runs, { model: "fake-next", effort: "low", mode: "plan" }), planTurn);
    await until(() => webEp.getRoster().some((p) => p.card.id === `${A}.cody` && p.status === "idle"));
    const after = await optionsNow();
    check("once a turn started in plan, plan is in force and nothing is pending", opt(after, "collaboration-mode")?.value === "plan" && opt(after, "collaboration-mode")?.pending === undefined, after);

    const sentNow = updates().length;
    const bad = await call("set-option", { id: "collaboration-mode", value: "execute" });
    const unknownId = await call("set-option", { id: "nope", value: "x" });
    const lockedWrite = await call("set-option", { id: "approval-policy", value: "untrusted" });
    const sandboxWrite = await call("set-option", { id: "sandbox", value: "danger-full-access" });
    check("a mode Codex does not list is bad-request, an unknown setting not-found, and a locked one failed-precondition, all before Codex is asked",
      verdict(bad) === "bad-request/not-executed" && verdict(unknownId) === "not-found/not-executed"
      && verdict(lockedWrite) === "failed-precondition/not-executed" && verdict(sandboxWrite) === "failed-precondition/not-executed" && updates().length === sentNow,
      [verdict(bad), verdict(unknownId), verdict(lockedWrite), verdict(sandboxWrite), updates().length - sentNow]);

    // A set-model after plan keeps plan: Codex's model write leaves the mode alone.
    const remodel = await call("set-model", { model: "fake-model", variant: "high" });
    const keptMode = await optionsNow();
    check("set-model after plan answers, and the mode stays plan", verdict(remodel) === "ok" && opt(keptMode, "collaboration-mode")?.value === "plan", [verdict(remodel), keptMode]);

    // A change at an attached TUI arrives as thread/settings/updated alone, and shows on the next read.
    await call("set-option", { id: "collaboration-mode", value: "default" });
    await ownerTurn("BACK-TO-DEFAULT");
    await until(() => webEp.getRoster().some((p) => p.card.id === `${A}.cody` && p.status === "idle"));
    const seqBeforeTui = seqOf();
    await ownerTurn("TUI-PLAN from the terminal");
    await until(() => webEp.getRoster().some((p) => p.card.id === `${A}.cody` && p.status === "idle"));
    const tui = await optionsNow();
    check("a mode chosen at the TUI shows as pending plan on the next read, and moves options.seq",
      opt(tui, "collaboration-mode")?.pending === "plan" && (seqOf() ?? -1) > (seqBeforeTui ?? -1), [tui, seqBeforeTui, seqOf()]);

    // Keep plan selected for the later restart, which also proves permissions survive it.
    await call("set-option", { id: "collaboration-mode", value: "plan" });

    // permissions command: one bounded setting per native write, queued while busy.
    const permissionsBefore = updates().length;
    const approvalCommand = await run({ target: "command", name: "permissions", args: "approval-policy on-request" });
    const sandboxCommand = await run({ target: "command", name: "permissions", args: "sandbox read-only" });
    check("the permissions commands each send one per-thread native update and read started",
      approvalCommand.label === "started" && sandboxCommand.label === "started"
      && same(updates().slice(permissionsBefore), [{ threadId: "t_skills", approvalPolicy: "on-request" }, { threadId: "t_skills", sandboxPolicy: { type: "readOnly" } }]),
      [approvalCommand, sandboxCommand, updates().slice(permissionsBefore)]);
    const singlePermissionAt = updates().length;
    const singlePermission = await run({ target: "command", name: "permissions", args: "approval-policy never" });
    check("the endpoint permissions command changes one launch-named setting without a sandbox argument",
      singlePermission.label === "started" && same(updates().slice(singlePermissionAt), [{ threadId: "t_skills", approvalPolicy: "never" }]),
      [singlePermission, updates().slice(singlePermissionAt)]);
    await run({ target: "command", name: "permissions", args: "approval-policy on-request" });
    writeFileSync(`${fakeLog}.late-permission`, "");
    const latePermissionAt = Date.now();
    const latePermissionQueued = await queue({ target: "command", name: "permissions", args: "approval-policy never" });
    const latePermission = await settle(latePermissionQueued.id, 20_000);
    const latePermissionElapsed = Date.now() - latePermissionAt;
    check("a native permissions command gives up after 10 seconds instead of holding the command lane for 60",
      latePermission === "unknown/internal" && latePermissionElapsed >= 9_000 && latePermissionElapsed < 20_000, { latePermission, elapsed: latePermissionElapsed });
    const permissionWriteCount = updates().length;
    const blockedSetOption = await call("set-option", { id: "approval-policy", value: "on-request" });
    const blockedSetOptionError = blockedSetOption.ok && !blockedSetOption.value.ok ? blockedSetOption.value.error : undefined;
    const whileApprovalHeld = await run({ target: "command", name: "permissions", args: "sandbox workspace-write" });
    check("an unanswered permissions write is unsettled, blocks set-option on the same setting with its detail, and leaves sandbox free",
      opt(await optionsNow(), "approval-policy")?.unsettled === "never"
      && blockedSetOptionError?.code === "failed-precondition" && blockedSetOptionError.outcome === "not-executed"
      && same(blockedSetOptionError.details, [{ kind: "ai.cotal.agent.option-unsettled", id: "approval-policy", value: "never" }])
      && whileApprovalHeld.label === "started"
      && same(updates().slice(permissionWriteCount), [{ threadId: "t_skills", sandboxPolicy: { type: "workspaceWrite" } }]),
      [blockedSetOptionError, whileApprovalHeld, updates().slice(permissionWriteCount)]);
    const restoreSandboxAt = updates().length;
    const restoreSandbox = await run({ target: "command", name: "permissions", args: "sandbox read-only" });
    check("the unrelated-setting control restores the sandbox state it found",
      restoreSandbox.label === "started"
      && same(updates().slice(restoreSandboxAt), [{ threadId: "t_skills", sandboxPolicy: { type: "readOnly" } }]),
      [restoreSandbox, updates().slice(restoreSandboxAt)]);
    await sleep(1_000);
    const afterLateSuccess = await run({ target: "command", name: "permissions", args: "approval-policy on-request" });
    check("a permissions write's own late success releases its setting", afterLateSuccess.label === "started", afterLateSuccess);

    const permissionsOptions = await optionsNow();
    check("Codex's settings event proves the permissions command changed approvals and sandbox",
      opt(permissionsOptions, "approval-policy")?.value === "on-request" && opt(permissionsOptions, "sandbox")?.value === "read-only", permissionsOptions);
    const permissionsStaleAt = updates().length;
    const stalePermissions = await settled(webEp.callPrincipal({ endpoint: AGENT_ENDPOINT, principal: { ...cody!, runtimeId: `${cody!.runtimeId}-stale` }, command: "command", authority: "owner", args: { target: "command", name: "permissions", args: "approval-policy never" }, deadlineMs: 1000 }));
    check("a permissions command sent to a stale runtime is unavailable and sends no native update",
      verdict(stalePermissions) === "unavailable/not-executed" && updates().length === permissionsStaleAt,
      [verdict(stalePermissions), updates().slice(permissionsStaleAt)]);
    const permissionsTurn = await ownerTurn("AFTER-PERMISSIONS");
    check("the next turn runs with the permissions command's approval policy and sandbox",
      permissionsTurn?.permissions?.approval === "on-request" && permissionsTurn.permissions.sandbox === "readOnly", permissionsTurn);
    await until(() => webEp.getRoster().some((p) => p.card.id === `${A}.cody` && p.status === "idle"));
    const permissionsRestartAt = fakeEntries().length;
    writeFileSync(`${fakeLog}.crash`, "");
    const permissionsReapplied = await until(() => {
      const tail = fakeEntries().slice(permissionsRestartAt);
      const resumed = tail.findIndex((entry) => entry.method === "thread/resume");
      return resumed >= 0
        && tail.some((entry, index) => index > resumed && entry.method === "thread/settings/update" && entry.params?.approvalPolicy === "on-request")
        && tail.some((entry, index) => index > resumed && entry.method === "thread/settings/update" && same(entry.params?.sandboxPolicy, { type: "readOnly" }));
    }, 30_000);
    const permissionsRestart = fakeEntries().slice(permissionsRestartAt);
    const permissionsResume = permissionsRestart.findIndex((e) => e.method === "thread/resume");
    const permissionsWrites = permissionsRestart
      .map((e, i) => ({ e, i }))
      .filter(({ e, i }) => i > permissionsResume && e.method === "thread/settings/update");
    const modeAgain = permissionsWrites.find(({ e }) => e.params?.collaborationMode !== undefined);
    const reborn2 = await optionsNow();
    const resumedTurn = await ownerTurn("AFTER-PERMISSIONS-RESTART");
    const permissionsAfterTurn = fakeEntries().slice(permissionsRestartAt);
    const firstResumedTurn = permissionsAfterTurn.findIndex((e, i) => i > permissionsResume && e.method === "turn/start");
    check("after a restart, the host sends the plan mode to the resumed thread before any turn/start",
      permissionsResume >= 0 && modeAgain !== undefined && firstResumedTurn >= 0 && modeAgain.i < firstResumedTurn,
      permissionsAfterTurn.map((e) => ({ method: e.method, params: e.params })));
    check("after a restart, the host reapplies both permissions settings before any turn starts",
      permissionsReapplied && permissionsResume >= 0 && permissionsWrites.some(({ e }) => e.params?.approvalPolicy === "on-request")
      && permissionsWrites.some(({ e }) => same(e.params?.sandboxPolicy, { type: "readOnly" }))
      && firstResumedTurn >= 0 && permissionsWrites.every(({ i }) => i < firstResumedTurn)
      && opt(reborn2, "approval-policy")?.value === "on-request" && opt(reborn2, "sandbox")?.value === "read-only"
      && resumedTurn?.permissions?.approval === "on-request" && resumedTurn.permissions.sandbox === "readOnly",
      [permissionsAfterTurn.map((e) => ({ method: e.method, params: e.params })), reborn2, resumedTurn]);
    await until(() => webEp.getRoster().some((p) => p.card.id === `${A}.cody` && p.status === "idle"), 20_000);
    check("and the restarted thread reads plan in force", opt(reborn2, "collaboration-mode")?.value === "plan", reborn2);
    const ordinaryRestartPermissionWindow = async () => {
      const currentRow = (row: Presence) => row.card.id === `${A}.cody` && row.lifecycleUid === relaunchedUid
        && row.runtime?.id === cody?.runtimeId;
      const beforeRow = webEp.getRoster().find(currentRow);
      const approvalBefore = opt(await optionsNow(), "approval-policy")?.value;
      const hostAt = hostOut.join("").length;
      writeFileSync(`${fakeLog}.hold-mcp-ready`, "");
      writeFileSync(`${fakeLog}.hold-permission-write`, "");
      const releaseReady = setTimeout(() => rmSync(`${fakeLog}.hold-mcp-ready`, { force: true }), 12_000);
      releaseReady.unref();
      const at = fakeEntries().length;
      writeFileSync(`${fakeLog}.crash`, "");
      const resumed = await until(() => fakeEntries().slice(at).some((entry) => entry.method === "thread/resume"), 12_000);
      let optionsDuring: Awaited<ReturnType<typeof call>> | undefined;
      let writeDuring: Promise<Awaited<ReturnType<typeof call>>> | undefined;
      let writeSent = false;
      let concurrentOptions: Awaited<ReturnType<typeof call>> | undefined;
      let otherWrite: Promise<Awaited<ReturnType<typeof call>>> | undefined;
      if (resumed) {
        optionsDuring = await call("options");
        writeDuring = call("set-option", { id: "approval-policy", value: "never" });
        writeSent = await until(() => fakeEntries().slice(at).some((entry) => entry.method === "thread/settings/update" && entry.params?.approvalPolicy === "never"), 5_000);
        concurrentOptions = await call("options");
        otherWrite = call("set-option", { id: "sandbox", value: "workspace-write" });
        await until(() => fakeEntries().slice(at).some((entry) => entry.method === "thread/settings/update" && same(entry.params?.sandboxPolicy, { type: "workspaceWrite" })), 5_000);
      }
      const heldReason = (answer: Awaited<ReturnType<typeof call>> | undefined) => answer?.ok === true && !answer.value.ok
        && answer.value.error.message.includes("this Codex runtime is held because a permission write has no definitive answer");
      const optionsHeld = heldReason(concurrentOptions);
      const traceBeforeLift = fakeEntries().slice(at).filter((entry) => entry.method !== undefined).map((entry) => ({ method: entry.method,
        ...(entry.params?.approvalPolicy !== undefined ? { approval: String(entry.params.approvalPolicy) } : {}),
        ...(entry.params?.sandboxPolicy !== undefined ? { sandbox: String((entry.params.sandboxPolicy as { type?: unknown }).type ?? "none") } : {}) }));
      clearTimeout(releaseReady);
      rmSync(`${fakeLog}.hold-mcp-ready`, { force: true });
      const replacementLive = resumed && await until(() => {
        const tail = fakeEntries().slice(at);
        const resumed = tail.findIndex((entry) => entry.method === "thread/resume");
        return resumed >= 0
          && tail.some((entry, index) => index > resumed && entry.method === "thread/settings/update" && entry.params?.approvalPolicy === "on-request")
          && tail.some((entry, index) => index > resumed && entry.method === "thread/settings/update" && same(entry.params?.sandboxPolicy, { type: "readOnly" }));
      }, 20_000);
      const during = webEp.getRoster().find(currentRow);
      rmSync(`${fakeLog}.hold-permission-write`, { force: true });
      const writeAnswer = writeDuring ? await writeDuring : undefined;
      const otherWriteAnswer = otherWrite ? await otherWrite : undefined;
      const otherWriteHeld = heldReason(otherWriteAnswer);
      const writeDuringUnknown = writeAnswer !== undefined && verdict(writeAnswer) === "internal/unknown";
      const restartLine = await until(() => hostOut.join("").slice(hostAt).includes("app-server restarted — thread"), 20_000);
      const completed = restartLine && await until(() => webEp.getRoster().some((row) => currentRow(row) && row.status === "idle"), 20_000);
      const after = webEp.getRoster().find(currentRow);
      const sameRow = beforeRow !== undefined && after?.card.id === beforeRow.card.id && after.lifecycleUid === beforeRow.lifecycleUid;
      const settingsAfter = completed && sameRow ? await call("options") : undefined;
      const freshMarker = `permission-restart-fresh-${randomUUID().slice(0, 8)}`;
      const freshTurnAnswer = settingsAfter && verdict(settingsAfter) === "ok" ? await call("turn", { text: freshMarker }) : undefined;
      const freshTurnStarted = freshTurnAnswer !== undefined && await until(() => fakeTurns().some((turn) => JSON.stringify(turn.input).includes(freshMarker)), 10_000);
      const traceFinal = fakeEntries().slice(at).filter((entry) => entry.method !== undefined).map((entry) => ({ method: entry.method,
        ...(entry.params?.approvalPolicy !== undefined ? { approval: String(entry.params.approvalPolicy) } : {}),
        ...(entry.params?.sandboxPolicy !== undefined ? { sandbox: String((entry.params.sandboxPolicy as { type?: unknown }).type ?? "none") } : {}) }));
      const approvalWrites = fakeEntries().slice(at).filter((entry) => entry.method === "thread/settings/update" && entry.params?.approvalPolicy !== undefined);
      check("an ordinary restart serves permission operations while one write is in flight and republishes capabilities after recovery",
        approvalBefore === "on-request" && resumed && replacementLive && writeSent
        && approvalWrites.filter((entry) => entry.params?.approvalPolicy === "never").length === 1
        && optionsDuring !== undefined && verdict(optionsDuring) === "ok" && !optionsHeld
        && concurrentOptions !== undefined && verdict(concurrentOptions) === "ok"
        && otherWriteAnswer !== undefined && verdict(otherWriteAnswer) === "ok" && !otherWriteHeld
        && writeDuringUnknown && during !== undefined && during.condition === undefined && restartLine && completed && sameRow && after?.status === "idle"
        && after.agentEndpoint?.options === true && after.agentEndpoint?.setOption === true
        && after.agentEndpoint?.turn === true && after.agentEndpoint?.interrupt === true
        && after.options !== undefined && settingsAfter !== undefined && verdict(settingsAfter) === "ok"
        && freshTurnAnswer !== undefined && verdict(freshTurnAnswer) === "ok" && freshTurnStarted,
        { approvalBefore, approvalWrites: approvalWrites.length, resumed, replacementLive, writeSent,
          traceBeforeLift, traceFinal, optionsDuring: optionsDuring ? verdict(optionsDuring) : "not-called",
          writeDuring: writeAnswer ? verdict(writeAnswer) : "not-called", writeDuringUnknown,
          optionsHeld, otherWriteHeld, restartLine, completed, sameRow,
          settingsAfter: settingsAfter ? verdict(settingsAfter) : "not-called", freshTurnStarted,
          condition: during?.condition, endpoint: after?.agentEndpoint, presenceOptions: after?.options !== undefined });
    };
    const badPermissionsAt = updates().length;
    const badPermissions = await run({ target: "command", name: "permissions", args: "anything everywhere" });
    check("the permissions command refuses an unlisted profile before Codex is asked",
      badPermissions.label === "refused/failed-precondition" && updates().length === badPermissionsAt, [badPermissions, updates().slice(badPermissionsAt)]);
    await webEp.unicast(`${A}.cody`, "HOLD-OPEN permissions command");
    await until(() => fakeTurns().some((t) => JSON.stringify(t.input).includes("HOLD-OPEN permissions command")));
    const queuedPermissionAt = updates().length;
    const queuedPermissions = await queue({ target: "command", name: "permissions", args: "approval-policy never" });
    await sleep(300);
    check("a permissions command sent while a turn runs stays queued and sends no native update",
      await readState(queuedPermissions.id) === "queued" && updates().length === queuedPermissionAt,
      [await readState(queuedPermissions.id), updates().slice(queuedPermissionAt)]);
    await call("interrupt");
    check("after the turn ends, the queued permissions command sends its native update and reads started",
      await settle(queuedPermissions.id) === "started" && same(updates().at(-1), { threadId: "t_skills", approvalPolicy: "never" }),
      updates().at(-1));
    const holdRuntimeWrites = updates().length;
    const holdRuntimeTurns = fakeTurns().length;
    const holdRuntimeChildren = fakeEntries().filter((entry) => entry.ev === "child-start").length;
    writeFileSync(`${fakeLog}.die-permission-after-bound`, "");
    const heldRuntime = await run({ target: "command", name: "permissions", args: "approval-policy on-request" });
    const heldObserved = await until(() => {
      const row = webEp.getRoster().find((p) => p.card.id === `${A}.cody`);
      return row?.status === "waiting" && row.condition?.source === "permission-write-unresolved";
    }, 20_000);
    const heldPresence = webEp.getRoster().find((p) => p.card.id === `${A}.cody` && p.status === "waiting" && p.condition?.source === "permission-write-unresolved");
    await sleep(11_000);
    const heldAfterTimeout = webEp.getRoster().find((p) => p.card.id === `${A}.cody`);
    const heldOptions = await call("options");
    const heldCommand = await call("command", { target: "command", name: "permissions", args: "approval-policy never" });
    await webEp.reconnect();
    const heldReconnected = await until(() => {
      const row = webEp.getRoster().find((p) => p.card.id === `${A}.cody`);
      return row?.condition?.source === "permission-write-unresolved";
    }, 10_000);
    const heldAfterReconnect = webEp.getRoster().find((p) => p.card.id === `${A}.cody` && p.condition?.source === "permission-write-unresolved");
    check("a real host holds this runtime after an unanswered permission write kills the app-server",
      heldRuntime.label === "unknown/internal" && heldObserved && heldPresence !== undefined
      && heldAfterTimeout?.condition?.code === "failed" && heldReconnected && heldAfterReconnect !== undefined
      && heldPresence.options === undefined && heldAfterReconnect.runtime?.id === cody!.runtimeId
      && verdict(heldOptions) === "unimplemented/not-executed" && verdict(heldCommand) === "unimplemented/not-executed"
      && updates().length === holdRuntimeWrites + 1 && fakeTurns().length === holdRuntimeTurns
      && holdRuntimeChildren > 0 && fakeEntries().filter((entry) => entry.ev === "child-start").length === holdRuntimeChildren,
      [heldRuntime, heldPresence, heldAfterTimeout, verdict(heldOptions), verdict(heldCommand), updates().slice(holdRuntimeWrites)]);
    check("the post-timeout child loss also holds before any replacement child, turn or replay",
      fakeEntries().some((entry) => entry.ev === "diedPermissionAfterBound")
      && holdRuntimeChildren > 0 && fakeEntries().filter((entry) => entry.ev === "child-start").length === holdRuntimeChildren
      && fakeTurns().length === holdRuntimeTurns && updates().length === holdRuntimeWrites + 1,
      fakeEntries().slice(-8));
    check("the recovery-required presence discloses no permission value",
      !JSON.stringify(heldPresence?.condition).includes("never") && !JSON.stringify(heldPresence?.condition).includes("on-request"), heldPresence?.condition);
    const heldUid = cody!.uid;
    const child = host!;
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    child.kill("SIGTERM");
    await Promise.race([exited, sleep(5_000)]);
    if (child.exitCode === null && child.signalCode === null) { child.kill("SIGKILL"); await exited; }
    check("the deliberate stop of the held host was accepted",
      child.exitCode !== null || child.signalCode !== null,
      { stopped: child.exitCode !== null || child.signalCode !== null });
    const relaunchedUid = mintLifecycleUid();
    const relaunchedWho = { ...W.cody, uid: relaunchedUid };
    ledger.set(relaunchedUid, relaunchedWho);
    await provisionAgentDurables(provisioner, { owner: A, actor: "cody", lifecycleUid: relaunchedUid }, { durableMembership: false });
    writeFileSync(bearerFile, await bearer(relaunchedWho), { mode: 0o600 });
    const relaunchedEnv = hostEnv(bearerFile, sentinelFile);
    const relaunchedMaterial = writeLaunchMaterial({
      servers, userAuth: { owner: A, actor: "cody", sentinelCredsPath: sentinelFile,
        bearerCmd: [process.execPath, "-e", "process.stdout.write(require('node:fs').readFileSync(process.argv[1], 'utf8'))", bearerFile] },
      fixedOptions: { "approval-policy": ["never", "on-request"], sandbox: ["workspace-write", "read-only"] },
    });
    Object.assign(relaunchedEnv, { COTAL_LAUNCH_MATERIAL: relaunchedMaterial, COTAL_LIFECYCLE_UID: relaunchedUid });
    const relaunchedChildrenAt = fakeEntries().filter((entry) => entry.ev === "child-start").length;
    host = spawn(tsx, [join(repo, "extensions/connector-codex/src/host-main.ts")], { cwd: work, env: relaunchedEnv, stdio: ["ignore", "pipe", "pipe"] });
    host.stdout?.on("data", (c) => hostOut.push(String(c)));
    host.stderr?.on("data", (c) => hostOut.push(String(c)));
    cody = undefined;
    const relaunchObserved = await until(() => webEp.getRoster().some((p) => p.card.id === `${A}.cody`
      && p.lifecycleUid === relaunchedUid && p.status === "idle"), 20_000);
    const relaunched = webEp.getRoster().find((p) => p.card.id === `${A}.cody`
      && p.lifecycleUid === relaunchedUid && p.status === "idle");
    if (relaunched?.runtime) cody = { owner: A, actor: "cody", uid: relaunchedUid, runtimeId: relaunched.runtime.id };
    let relaunchedOptions: Awaited<ReturnType<typeof call>> | undefined;
    if (cody) for (const end = Date.now() + 20_000; Date.now() < end; await sleep(50)) {
      relaunchedOptions = await call("options");
      if (verdict(relaunchedOptions) === "ok") break;
      if (verdict(relaunchedOptions) !== "unavailable/not-executed") break;
    }
    const relaunchedPid = fakeEntries().filter((entry) => entry.ev === "child-start").slice(relaunchedChildrenAt).at(-1)?.pid;
    const relaunchedMethods = fakeEntries().filter((entry) => entry.pid === relaunchedPid).map((entry) => entry.method);
    const heldRuntimeId = heldPresence?.runtime?.id;
    const relaunchedRuntimeId = relaunched?.runtime?.id;
    check("the deliberate relaunch came up on a fresh runtime",
      relaunchObserved && heldUid !== relaunchedUid && cody !== undefined
      && heldRuntimeId !== undefined && relaunchedRuntimeId !== undefined && relaunchedRuntimeId !== heldRuntimeId,
      { relaunchObserved, heldRuntimeDefined: heldRuntimeId !== undefined, relaunchedRuntimeDefined: relaunchedRuntimeId !== undefined,
        runtimeChanged: heldRuntimeId !== undefined && relaunchedRuntimeId !== undefined && relaunchedRuntimeId !== heldRuntimeId });
    check("the fresh runtime serves options after deliberate relaunch",
      relaunchedOptions !== undefined && verdict(relaunchedOptions) === "ok",
      { prompts: relaunched?.prompts !== undefined, threadStart: relaunchedMethods.includes("thread/start"),
        threadResume: relaunchedMethods.includes("thread/resume"), options: relaunchedOptions === undefined ? "not-reached" : verdict(relaunchedOptions) });
    check("the manually relaunched fresh runtime does not inherit the held condition",
      relaunched !== undefined && heldUid !== relaunchedUid && relaunched.condition?.source !== "permission-write-unresolved", relaunched);
    const restartApproval = await call("set-option", { id: "approval-policy", value: "on-request" });
    const restartSandbox = await call("set-option", { id: "sandbox", value: "read-only" });
    check("the fresh runtime prepares the permission choices the ordinary restart must replay",
      verdict(restartApproval) === "ok" && verdict(restartSandbox) === "ok",
      { approval: verdict(restartApproval), sandbox: verdict(restartSandbox) });
    const preparedOptions = await optionsNow();
    check("the prepared fresh runtime reads the permission choices before its ordinary restart",
      typeof preparedOptions !== "string"
      && opt(preparedOptions, "approval-policy")?.value === "on-request"
      && opt(preparedOptions, "sandbox")?.value === "read-only", preparedOptions);
    await ordinaryRestartPermissionWindow();
    const isolatedUid = mintLifecycleUid();
    const isolatedWho = { ...W.cody, uid: isolatedUid };
    ledger.set(isolatedUid, isolatedWho);
    const currentHost = host!;
    const currentExited = new Promise<void>((resolve) => currentHost.once("exit", () => resolve()));
    currentHost.kill("SIGTERM");
    await Promise.race([currentExited, sleep(5_000)]);
    if (currentHost.exitCode === null && currentHost.signalCode === null) { currentHost.kill("SIGKILL"); await currentExited; }
    await provisionAgentDurables(provisioner, { owner: A, actor: "cody", lifecycleUid: isolatedUid }, { durableMembership: false });
    writeFileSync(bearerFile, await bearer(isolatedWho), { mode: 0o600 });
    const isolatedEnv = hostEnv(bearerFile, sentinelFile);
    const isolatedMaterial = writeLaunchMaterial({
      servers, userAuth: { owner: A, actor: "cody", sentinelCredsPath: sentinelFile,
        bearerCmd: [process.execPath, "-e", "process.stdout.write(require('node:fs').readFileSync(process.argv[1], 'utf8'))", bearerFile] },
      fixedOptions: { "approval-policy": ["never", "on-request"], sandbox: ["workspace-write", "read-only"] },
    });
    Object.assign(isolatedEnv, { COTAL_LAUNCH_MATERIAL: isolatedMaterial, COTAL_LIFECYCLE_UID: isolatedUid });
    host = spawn(tsx, [join(repo, "extensions/connector-codex/src/host-main.ts")], { cwd: work, env: isolatedEnv, stdio: ["ignore", "pipe", "pipe"] });
    host.stdout?.on("data", (c) => hostOut.push(String(c)));
    host.stderr?.on("data", (c) => hostOut.push(String(c)));
    cody = undefined;
    const isolatedReady = await until(() => webEp.getRoster().some((p) => p.card.id === `${A}.cody` && p.lifecycleUid === isolatedUid && p.status === "idle" && p.runtime !== undefined), 20_000);
    const isolatedPresence = webEp.getRoster().find((p) => p.card.id === `${A}.cody` && p.lifecycleUid === isolatedUid && p.status === "idle");
    if (isolatedReady && isolatedPresence?.runtime) cody = { owner: A, actor: "cody", uid: isolatedUid, runtimeId: isolatedPresence.runtime.id };
    let earlyOptions: Awaited<ReturnType<typeof optionsNow>> = "unavailable/not-executed";
    if (cody) for (const end = Date.now() + 20_000; Date.now() < end; await sleep(50)) {
      earlyOptions = await optionsNow();
      if (typeof earlyOptions !== "string" || earlyOptions !== "unavailable/not-executed") break;
    }
    const earlyPending = typeof earlyOptions === "string" ? -1 : earlyOptions.options.filter((option) => option.unsettled !== undefined).length;
    check("the isolated pre-timeout loss starts on a fresh runtime with no pending permission write",
      isolatedReady && earlyPending === 0, { isolatedReady, pending: earlyPending });
    const earlyWrites = updates().length;
    const earlyTurns = fakeTurns().length;
    const earlyChildren = fakeEntries().filter((entry) => entry.ev === "child-start").length;
    writeFileSync(`${fakeLog}.die-permission`, "");
    const earlyHeld = await run({ target: "command", name: "permissions", args: "approval-policy on-request" });
    check("the pre-timeout permission command was acknowledged as unknown",
      earlyHeld.label === "unknown/internal", { code: earlyHeld.label });
    const earlyObserved = await until(() => {
       const row = webEp.getRoster().find((p) => p.card.id === `${A}.cody` && p.lifecycleUid === isolatedUid);
      return row?.condition?.source === "permission-write-unresolved";
    }, 20_000);
    const earlyPresence = webEp.getRoster().find((p) => p.card.id === `${A}.cody` && p.lifecycleUid === isolatedUid && p.condition?.source === "permission-write-unresolved");
    check("a real host also holds before the write timeout without a replacement child, turn or replay",
      earlyObserved && earlyPresence !== undefined
      && updates().length === earlyWrites + 1 && fakeTurns().length === earlyTurns
      && earlyChildren > 0 && fakeEntries().filter((entry) => entry.ev === "child-start").length === earlyChildren,
      { held: earlyObserved && earlyPresence !== undefined, permissionUpdates: updates().length - earlyWrites,
        turns: fakeTurns().length - earlyTurns, childStarts: fakeEntries().filter((entry) => entry.ev === "child-start").length - earlyChildren });
    // A write Codex never answers (unknown, unsettled) is the option lane's, covered with a fake
    // dispatcher in smoke:option-lane.

  }
  if (!live && host && host.exitCode === null && host.signalCode === null) {
    const child = host;
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    child.kill("SIGTERM");
    await Promise.race([exited, sleep(5_000)]);
    if (child.exitCode === null && child.signalCode === null) { child.kill("SIGKILL"); await exited; }
    const lockedUid = mintLifecycleUid();
    const lockedWho = { ...W.cody, uid: lockedUid };
    ledger.set(lockedUid, lockedWho);
    await provisionAgentDurables(provisioner, { owner: A, actor: "cody", lifecycleUid: lockedUid }, { durableMembership: false });
    writeFileSync(bearerFile, await bearer(lockedWho), { mode: 0o600 });
    const lockedEnv = hostEnv(bearerFile, sentinelFile);
    const lockedMaterial = writeLaunchMaterial({
      servers,
      userAuth: { owner: A, actor: "cody", sentinelCredsPath: sentinelFile, bearerCmd: [process.execPath, "-e", "process.stdout.write(require('node:fs').readFileSync(process.argv[1], 'utf8'))", bearerFile] },
      fixedOptions: { "approval-policy": ["never", "on-request"], sandbox: ["workspace-write", "read-only"] },
    });
    Object.assign(lockedEnv, { COTAL_LAUNCH_MATERIAL: lockedMaterial, COTAL_LIFECYCLE_UID: lockedUid, COTAL_MODEL_POLICY: "reviewer" });
    host = spawn(tsx, [join(repo, "extensions/connector-codex/src/host-main.ts")], { cwd: work, env: lockedEnv, stdio: ["ignore", "pipe", "pipe"] });
    host.stdout?.on("data", (c) => hostOut.push(String(c)));
    host.stderr?.on("data", (c) => hostOut.push(String(c)));
    cody = undefined;
    const lockedServed = await until(() => webEp.getRoster().some((p) => p.card.id === `${A}.cody` && p.lifecycleUid === lockedUid && p.status === "idle" && p.runtime !== undefined && p.prompts !== undefined), 20_000);
    const lockedPresence = webEp.getRoster().find((p) => p.card.id === `${A}.cody` && p.lifecycleUid === lockedUid && p.status === "idle" && p.prompts !== undefined);
    if (lockedServed && lockedPresence?.runtime) cody = { owner: A, actor: "cody", uid: lockedUid, runtimeId: lockedPresence.runtime.id };
    const lockedList = cody ? await call("commands") : undefined;
    const lockedCommands = lockedList?.ok && lockedList.value.ok ? (lockedList.value.data as { commands?: CommandEntry[] }).commands : undefined;
    check("a modelPolicy seat's real commands endpoint does not advertise model or permissions",
      lockedCommands?.some((entry) => entry.target === "command" && entry.name === "compact") === true
        && lockedCommands.every((entry) => entry.name !== "model" && entry.name !== "permissions"),
      lockedCommands ?? (lockedList ? verdict(lockedList) : "the new lifecycle did not serve a runtime"));
  }
} catch (e) {
  check(`scenario threw: ${(e as Error).stack ?? (e as Error).message}`, false);
} finally {
  if (host && host.exitCode === null && host.signalCode === null) {
    const child = host;
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    child.kill("SIGTERM");
    await Promise.race([exited, sleep(5_000)]);
    if (child.exitCode === null && child.signalCode === null) { child.kill("SIGKILL"); await exited; }
  }
  for (const stop of stops.reverse()) await stop().catch(() => {});
  mock.closeAllConnections();
  await new Promise<void>((resolve) => mock.close(() => resolve()));
  await killAndAwaitExit(broker);
  rmSync(dir, { recursive: true, force: true });
  releaseBroker();
  finish();
}
process.exit(process.exitCode ?? 0);
