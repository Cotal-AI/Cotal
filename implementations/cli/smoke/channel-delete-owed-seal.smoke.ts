/** A channel delete in an ADOPTED earlier-release STATIC space (signing material, no Auth service) whose label seal is still owed: the CLI, the dashboard's
 *  route and the console's `deleteChannel` each delete a channel, and none of them creates the label stream or touches the journal's mark.
 *  REAL broker, REAL CLI. Needs nats-server on PATH. Run: pnpm smoke:channel-delete-owed-seal (after pnpm build). */
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeUser, fmtCreds } from "@nats-io/jwt";
import { jetstreamManager, type JetStreamManager } from "@nats-io/jetstream";
import { fromPublic, fromSeed } from "@nats-io/nkeys";
import { chatStream, chatSubject, dialerFor, displayLabelStream, isReachable, isStreamNotFound, newIdentity, readChannelRegistry, mintCreds, standaloneConnectOpts, type SpaceAuth } from "@cotal-ai/core";
import { getSpaceAuth, readMaintenanceJournal, workspaceSecretStore } from "@cotal-ai/workspace";
import { assertSmokeSandboxDown, createSuite, freePort, killAndAwaitExit, recordSmokeSandbox } from "@cotal-ai/smoke-kit";

const suite = createSuite();
const root = realpathSync(mkdtempSync(join(tmpdir(), "cotal-owed-delete-root-")));
const home = realpathSync(mkdtempSync(join(tmpdir(), "cotal-owed-delete-home-")));
const sandbox = recordSmokeSandbox({ root, cotalHome: home, xdgConfigHome: join(home, "xdg") });
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("COTAL_")));
Object.assign(env, { COTAL_HOME: home, XDG_CONFIG_HOME: join(home, "xdg"), COTAL_SKIP_CONNECTOR_SEED: "1", DO_NOT_TRACK: "1", NO_COLOR: "1" });
const space = "owed_static", label = displayLabelStream(space), chat = chatStream(space);
const server = `nats://127.0.0.1:${await freePort()}`;
const bin = join(import.meta.dirname, "../../../bin/dist/cotal.js");
const journalPath = join(root, ".cotal", "maintenance", "v1", "journal.json");
const channels = { cli: "owed-cli", web: "owed-web", console: "owed-console" } as const;
const names = Object.values(channels);
const enc = (text: string) => new TextEncoder().encode(text);

function invoke(args: string[], extra: Record<string, string> = {}) {
  const options = { cwd: root, env: { ...env, ...extra }, encoding: "utf8" as const, timeout: 120_000 };
  assertSmokeSandboxDown(sandbox, args, options);
  const result = spawnSync(process.execPath, [bin, ...args], options);
  return { code: result.status, out: `${result.stdout}${result.stderr}` };
}
function must(...args: string[]) {
  const result = invoke(args);
  assert.equal(result.code, 0, `${args.slice(0, 2).join(" ")}\n${result.out}`);
  return result.out;
}
const launchOf = () => { const journal = readMaintenanceJournal(root); return journal && "launch" in journal ? journal.launch : undefined; };

async function allAccess(auth: SpaceAuth): Promise<string> {
  const id = newIdentity();
  const jwt = await encodeUser("owed-observer", fromPublic(id.id), fromPublic(auth.account.pub), { pub: { allow: [">"] }, sub: { allow: [">"] } },
    { signer: fromSeed(enc(auth.account.signingSeed!)) });
  return new TextDecoder().decode(fmtCreds(jwt, fromSeed(enc(id.seed))));
}

/** What the broker holds now: the label stream (absent only when the broker says "stream not found"), each channel's retained messages and registry entry. */
async function observe(auth: SpaceAuth) {
  const nc = await dialerFor(server)({ servers: server, reconnect: false, ...standaloneConnectOpts({ tls: false, creds: await allAccess(auth) }) });
  try {
    const jsm: JetStreamManager = await jetstreamManager(nc);
    const stream = await jsm.streams.info(label).then(info => JSON.stringify({ sealed: info.config.sealed, state: info.state }), (error: unknown) => {
      if (isStreamNotFound(error)) return "absent";
      throw error;
    });
    const retained: Record<string, number> = {};
    for (const name of names) {
      const subjects = (await jsm.streams.info(chat, { subjects_filter: chatSubject(space, "*", "*", name) })).state.subjects ?? {};
      retained[name] = Object.values(subjects).reduce((sum, count) => sum + count, 0);
    }
    const registry = await readChannelRegistry({ servers: server, space, creds: await mintCreds(auth, newIdentity(), "operator") });
    return { stream, retained, saved: Object.fromEntries(names.map(name => [name, registry.channels?.[name] !== undefined])) };
  } finally { await nc.close(); }
}

async function webDelete(channel: string) {
  const port = await freePort();
  let output = "";
  const child: ChildProcess = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), join(import.meta.dirname, "../../web/smoke/run-web.mts"),
    "--space", space, "--port", String(port), "--no-open"], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout?.on("data", d => { output += d; });
  child.stderr?.on("data", d => { output += d; });
  try {
    let launch: string | undefined;
    for (let i = 0; i < 600 && !launch; i++) {
      launch = output.match(/http:\/\/127\.0\.0\.1:\d+\/\?k=[A-Za-z0-9_-]+/)?.[0];
      if (!launch) await new Promise(done => setTimeout(done, 100));
    }
    if (!launch) throw new Error(`the dashboard did not serve: ${output}`);
    const cookie = /(?:^|,\s*)cotal_web_session=([^;]+)/.exec((await fetch(launch, { redirect: "manual" })).headers.get("set-cookie") ?? "")?.[1];
    const response = await fetch(`http://127.0.0.1:${port}/api/channel/delete`, { method: "POST",
      headers: { cookie: `cotal_web_session=${cookie}`, "content-type": "application/json" }, body: JSON.stringify({ channel }) });
    return { status: response.status, body: await response.json() as { ok?: boolean; error?: string; purged?: number; removed?: boolean; displayLabels?: string } };
  } finally { await killAndAwaitExit(child, "SIGTERM"); }
}

function consoleDelete(channel: string) {
  const result = spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), join(import.meta.dirname, "run-console-delete-resolved.mts"), space, channel],
    { cwd: root, env, encoding: "utf8", timeout: 60_000 });
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
  return JSON.parse(result.stdout.trim().split("\n").at(-1)!) as { ok: boolean; error?: string; purged?: number };
}

try {
  must("up", "--detach", "--server", server, "--space", space);
  for (const name of names) {
    must("channel", "set", name, "--desc", `owed seal fixture ${name}`, "--space", space);
    must("send", "--channel", name, `retained one ${name}`, "--space", space);
    must("send", "--channel", name, `retained two ${name}`, "--space", space);
  }
  must("down", "--preserve-state");
  const artifact = join(root, "owed-artifact");
  must("backup", "create", artifact);
  const first = invoke(["up", "--restore", artifact, "--detach"], { COTAL_SMOKE_EXIT_AFTER_RESTORE_LISTENER_BIND: "1" });
  assert.equal(first.code, 86, first.out);
  const bound = readMaintenanceJournal(root);
  assert.ok(bound && "launch" in bound);
  const earlier: Record<string, unknown> = { ...bound.launch };
  for (const key of ["displayLabelCut", "displayLabelState", "previousLabelsEmpty"]) delete earlier[key];
  writeFileSync(journalPath, JSON.stringify({ ...JSON.parse(readFileSync(journalPath, "utf8")), launch: earlier }));
  const auth = await getSpaceAuth(workspaceSecretStore(root), space);
  assert.ok(auth?.account.signingSeed, "the restored root holds the space's signing material");
  const listener = await dialerFor(server)({ servers: server, reconnect: false, ...standaloneConnectOpts({ tls: false, creds: await allAccess(auth) }) });
  try {
    const jsm = await jetstreamManager(listener);
    if ((await jsm.streams.names().next()).includes(label)) assert.equal(await jsm.streams.delete(label), true);
  } finally { await listener.close(); }
  const adopted = invoke(["up"]);
  assert.equal(adopted.code, 0, adopted.out);
  const owed = launchOf();
  const before = await observe(auth);
  const mark = readFileSync(journalPath);
  suite.check("an earlier release's live static listener is adopted, the journal records the owed seal, the listener serves and the broker says the label stream is not found", readMaintenanceJournal(root)?.state === "active" &&
    owed?.displayLabelSealOwed === true && owed.displayLabelCut === undefined && await isReachable(server) && before.stream === "absent" &&
    names.every(name => before.retained[name] === 2 && before.saved[name]), { owed, before });

  const driven: string[] = [];
  const gone: string[] = [];
  const check = async (caller: string, channel: string, deleted: boolean, answer: unknown) => {
    driven.push(caller);
    gone.push(channel);
    const after = await observe(auth);
    const expected = { stream: "absent", retained: { ...before.retained }, saved: { ...before.saved } };
    for (const name of gone) { expected.retained[name] = 0; expected.saved[name] = false; }
    suite.check(`${caller}: the delete succeeds, removes only that channel's history and registry entry, the label stream stays absent and the journal's mark is byte for byte the same`,
      deleted && JSON.stringify(after) === JSON.stringify(expected) && readFileSync(journalPath).equals(mark), { answer, after, expected });
  };
  const viaCli = invoke(["channel", "remove", channels.cli, "--purge", "--yes", "--plain", "--space", space]);
  await check("the CLI", channels.cli, viaCli.code === 0 && /History:\s+2 retained messages purged/.test(viaCli.out) && /Metadata:\s+removed/.test(viaCli.out), viaCli);
  const viaWeb = await webDelete(channels.web);
  await check("the dashboard's route", channels.web, viaWeb.status === 200 && viaWeb.body.ok === true && viaWeb.body.purged === 2 && viaWeb.body.removed === true && viaWeb.body.displayLabels === "not-present", viaWeb);
  const viaConsole = consoleDelete(channels.console);
  await check("the console's deleteChannel", channels.console, viaConsole.ok === true && viaConsole.purged === 2, viaConsole);
  suite.check("three callers were driven, each on its own channel", driven.length === 3 && new Set(driven).size === 3 && names.length === 3, driven);

  must("down", "--yes");
  must("up", "--detach");
  const sealed = launchOf();
  const cold = await observe(auth);
  const state = cold.stream === "absent" ? undefined : JSON.parse(cold.stream) as { sealed: boolean; state: { messages: number } };
  suite.check("the next cold start seals the label stream empty, records the cut and removes the mark", sealed?.displayLabelSealOwed === undefined && sealed?.displayLabelCut === null &&
    state?.sealed === true && state.state.messages === 0, { sealed, cold });
  assert.equal(suite.passed() + suite.failed(), 6);
} finally {
  invoke(["down", "--yes"]);
  rmSync(root, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
}
suite.finish();
