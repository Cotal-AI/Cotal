/**
 * A classified `send` refusal on a resolved space names that space. `send -t <absent>` used to print
 * its TARGET_NOT_FOUND report with no `Mesh:` line and a JSON target without `space`, although the
 * space was resolved and connected before the recipient was looked up. The same lookup serves
 * `--mention`. The refusal also says what to run next, in `error.remedy` and the human report.
 * A `--creds` credential that may not read presence used to wait out a five-second Direct Get
 * timeout and exit 3 with an unknown `timeout`; it is refused with `PERMISSION_DENIED`.
 * A broker publish denial proves nothing was stored for any destination. Explicit credential
 * refusals give a recovery command and report the channel grants known from the file (#7536).
 * A `--server` nothing answers at used to be reported as the space's mesh recorded at its root but
 * not running, with `cotal up` as the Next, and in a folder with no space as a `main` mesh recorded
 * there. `send` and `history` now name the address that did not answer and, from the space's root or
 * with `--space`, the broker recorded for it, and the space's history is unchanged.
 * A first send to an open space that runs elsewhere used to exit 3 `OPERATION_UNKNOWN` with nothing
 * stored, because the one-shot sender consumes nothing and so never created the space's streams
 * (#7045). It now creates them, as a chat session does. A space this machine started whose streams
 * are gone still refuses `TARGET_UNAVAILABLE`.
 * A restart of the broker alone keeps the stored streams and loses the presence bucket, which is kept
 * in memory. `send`, `who` and an agent name that bucket and `cotal up`, not a broken store.
 *
 * Starts one static-auth broker and one open broker owned by this suite, registers the auth space
 * under a sandboxed COTAL_HOME, and drives the built binary from the space's root.
 *
 * Run: pnpm smoke:send-refusal-mesh
 */
import { execFile, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as wait } from "node:timers/promises";
import { chatStream, CotalEndpoint, createSpaceAuth, DEFAULT_SPACE, dmStream, isReachable, mintCreds, mintLifecycleUid, newIdentity, presenceBucket, provisionAgent, reconcileSpaceMemoryBuckets, seedChannelRegistry, serverConfig, setupSpaceStreams, taskStream } from "@cotal-ai/core";
import { SMOKE_BROKER_TOKEN, awaitBrokerReady, createSuite, freePort, killAndAwaitExit, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { authDir, recordMesh, removeMesh, saveSpaceAuth } from "@cotal-ai/workspace";
import { jetstreamManager } from "@nats-io/jetstream";
import { connect, credsAuthenticator } from "@nats-io/transport-node";
import { Kvm } from "@nats-io/kv";
import { AgentAlreadyRunning, settleHeldName } from "../src/lib/held-name.js";
import { execWords } from "../src/lib/exec-words.js";
import { openTelemetryIntake } from "./_telemetry-intake.js";

const BIN = join(import.meta.dirname, "..", "..", "..", "bin", "dist", "cotal.js");
if (!existsSync(BIN)) {
  console.error(`✗ ${BIN} missing - build first: pnpm --filter cotal-ai... build`);
  process.exit(1);
}

interface Envelope {
  schemaVersion: number;
  outcome: string;
  target: { space?: string; name?: string; post?: string[] | null; file?: string } | null;
  result?: { stored?: boolean; messageId?: string; sender?: { principal: string }; items?: { id: string; name: string; status: string }[] };
  warnings?: { code: string; message?: string }[];
  error?: { code: string; message?: string; remedy?: string; cause?: { code?: string; outcome?: string } };
}

const { check, finish } = createSuite();
const space = `sendref-${randomUUID().slice(0, 8)}`;
const absent = `nobody-${randomUUID().slice(0, 8)}`;
const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const home = join(dir, "home");
const root = join(dir, "project");
mkdirSync(join(root, ".cotal"), { recursive: true, mode: 0o700 });
mkdirSync(join(home, ".cotal"), { recursive: true, mode: 0o700 });
// Set before recordMesh: the registry is written under COTAL_HOME, never under ~/.cotal.
process.env.COTAL_HOME = join(home, ".cotal");

const auth = await createSpaceAuth(space);
saveSpaceAuth(authDir(root), auth);
const port = await freePort();
const servers = `nats://127.0.0.1:${port}`;
writeFileSync(join(dir, "server.conf"), serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port, storeDir: join(dir, "js") }));
const broker = spawn("nats-server", ["-c", join(dir, "server.conf")], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(broker, dir);
const openPort = await freePort();
const openServers = `nats://127.0.0.1:${openPort}`;
const openBroker = spawn("nats-server", ["-a", "127.0.0.1", "-p", String(openPort), "-js", "-sd", join(dir, "open-js")], { stdio: "ignore" });
const releaseOpenBroker = teardownOnSignal(openBroker, dir);

const HOST_ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("COTAL_") && k !== "FORCE_COLOR" && k !== "NO_COLOR"));
const env = { ...HOST_ENV, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, ".config"), COTAL_HOME: join(home, ".cotal"), COTAL_SKIP_CONNECTOR_SEED: "1", DO_NOT_TRACK: "1", NO_COLOR: "1" };
const run = (args: string[], cwd = root, shell = false, preload?: string, childEnv: NodeJS.ProcessEnv = env) => {
  const r = spawnSync(shell ? "sh" : process.execPath, shell ? args : [...(preload ? ["--import", pathToFileURL(preload).href] : []), BIN, ...args], { cwd, env: childEnv, encoding: "utf8", timeout: 60_000 });
  let envelope: Envelope | undefined;
  try { envelope = JSON.parse(r.stdout ?? "") as Envelope; } catch { envelope = undefined; }
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "", envelope };
};
const shown = (r: ReturnType<typeof run>) => ({ status: r.status, stdout: r.stdout.slice(0, 600), stderr: r.stderr.slice(0, 600) });
const retryBodySend = (refusal: ReturnType<typeof run>, cwd: string, body: string) => {
  const command = /`cotal (send [^`]+) "<message>"`/.exec(refusal.envelope?.error?.remedy ?? "")?.[1];
  if (!command) throw new Error(`missing send retry: ${JSON.stringify(shown(refusal))}`);
  return run(["-c", `exec "$0" "$1" ${command} "$2"`, process.execPath, BIN, body], cwd, true);
};
const firstLine = (text: string) => text.split("\n")[0];
const credsPath = (label: string) => join(dir, `${label}.creds`);

async function sleepingPresenceEvents(
  args: string[], cwd: string, write: (status: "asleep" | "idle") => Promise<unknown>,
): Promise<void> {
  const joinMode = args[0] === "join";
  const child = spawn(process.execPath, [BIN, ...args], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  let output = "", errors = "";
  child.stdout.on("data", (chunk) => { output += String(chunk); });
  child.stderr.on("data", (chunk) => { errors += String(chunk); });
  const observed = async (match: RegExp) => {
    for (const until = Date.now() + 10_000; Date.now() < until && child.exitCode === null; await wait(25)) {
      if (match.test(output)) return true;
    }
    return match.test(output);
  };
  try {
    if (!await observed(joinMode ? /holding presence/ : /watching space/)) {
      check(`${args[0]} starts its live presence reader`, false, { output, errors });
      return;
    }
    const asleepLine = joinMode ? /^• sleep-probe is asleep \(☾ asleep\)$/m : /\bstatus\s+sleep-probe is asleep \(asleep\)$/m;
    await write("asleep");
    check(`${args[0]} prints a first-seen sleeper without claiming it joined`,
      await observed(asleepLine) && !/sleep-probe joined|join\s+sleep-probe/.test(output), { output, errors });
    output = "";
    await write("idle");
    check(`${args[0]} prints wake as an idle update, not a join`,
      await observed(joinMode ? /^• sleep-probe ○ idle$/m : /\bupdate\s+sleep-probe idle$/m) && !/sleep-probe joined|join\s+sleep-probe/.test(output), { output, errors });
    output = "";
    await write("asleep");
    check(`${args[0]} prints a known peer going to sleep`, await observed(asleepLine), { output, errors });
  } finally {
    await killAndAwaitExit(child);
  }
}

let issuer: CotalEndpoint | undefined;
let recipient: CotalEndpoint | undefined;
let inspector: Awaited<ReturnType<typeof connect>> | undefined;
let restarted: ChildProcess | undefined;

try {
  await awaitBrokerReady(() => isReachable(servers), { servers, attempts: 25, delayMs: 200 });
  const provisioner = newIdentity();
  const provisionerCreds = await mintCreds(auth, provisioner, "provisioner");
  await setupSpaceStreams({ servers, space, creds: provisionerCreds });
  await seedChannelRegistry({ servers, space, creds: provisionerCreds, file: { channels: { general: {}, "--audit": {} } } });
  recordMesh({ space, server: servers, root, mode: "auth", ts: new Date().toISOString() });

  for (const style of [[], ["--plain"]]) {
    const label = style.length ? "plain" : "text";
    const r = run(["send", "-t", absent, "hello", "--space", space, ...style]);
    check(`${label}: an absent recipient is refused, exit 2`, r.status === 2 && r.stderr.includes("TARGET_NOT_FOUND"), shown(r));
    check(`${label}: the refusal begins with Mesh: <space>`, firstLine(r.stderr) === `Mesh: ${space}`, shown(r));
    check(`${label}: the refusal says what to run next`, r.stderr.includes(` who --all --space ${space}${style.length ? " --plain" : ""}\``), shown(r));
  }

  const json = run(["send", "-t", absent, "hello", "--space", space, "--json"]);
  check("json: the refusal envelope is TARGET_NOT_FOUND", json.status === 2 && json.envelope?.outcome === "refused" && json.envelope.error?.code === "TARGET_NOT_FOUND", shown(json));
  check("json: the envelope target carries the resolved space and the name", json.envelope?.target?.space === space && json.envelope.target.name === absent, json.envelope?.target);
  check("json: the envelope alone reports the refusal, with nothing on stderr", json.stderr === "", shown(json));
  check("json: the remedy names the roster and its output format", json.envelope?.error?.remedy?.includes(` who --all --space ${space} --json\``) === true, json.envelope?.error);

  const probeCreds = join(dir, "probe.creds");
  writeFileSync(probeCreds, await mintCreds(auth, newIdentity(), "probe"), { mode: 0o600 });
  const denied = run(["send", "-c", "general", "hello", "--creds", probeCreds, "--server", servers, "--space", space, "--json"]);
  check("creds: a credential that may not read presence is refused PERMISSION_DENIED before publishing", denied.status === 2 && denied.envelope?.error?.code === "PERMISSION_DENIED" && denied.envelope.target?.space === space && denied.envelope.error.message?.includes("may not read the presence") === true, shown(denied));

  // A --server nothing answers at names that address. The space's own broker still answers and is
  // only named, never tried in its place, so nothing reaches its history.
  const kept = run(["send", "-c", "general", "kept", "--space", space]);
  const history = () => (JSON.parse(run(["history", "general", "--space", space, "--json"]).stdout) as { result?: { items?: { text?: string }[] } }).result?.items?.map((m) => m.text).join("|");
  const before = history();
  const closed = `nats://127.0.0.1:${await freePort()}`;
  const unanswered = `nothing answered at ${closed}, the broker address --server named`;
  for (const args of [["send", "-c", "general", "x", "--server", closed], ["history", "general", "--server", closed], ["send", "-c", "general", "x", "--space", space, "--server", closed]]) {
    const r = run([...args, "--json"]);
    check(`${args.slice(0, 2).join(" ")}${args.includes("--space") ? " --space" : ""} --server <closed>: refused TARGET_UNAVAILABLE, exit 2, naming that address and the space's recorded broker`,
      r.status === 2 && r.envelope?.error?.code === "TARGET_UNAVAILABLE" && r.envelope.error.message === unanswered
        && r.envelope.error.remedy === `check that address, or drop --server and retry with \`--space ${space}\` to reach its recorded broker at ${servers}`, shown(r));
  }
  const empty = mkdtempSync(join(dir, "empty-"));
  const bare = run(["send", "-c", "general", "x", "--server", closed, "--json"], empty);
  check("from a folder with no space, it names that address and no recorded mesh",
    bare.status === 2 && bare.envelope?.error?.code === "TARGET_UNAVAILABLE" && bare.envelope.error.message === unanswered
      && bare.envelope.error.remedy === "check that address and that a broker runs there" && !bare.stdout.includes("recorded at"), shown(bare));
  check("the space's history is unchanged", kept.status === 0 && before === "kept" && history() === before, { kept: shown(kept), before, after: history() });

  // The CLI resolves a real direct recipient and reaches the broker's message publish ACL on all
  // three routes. Stream counts and sequence frontiers detect both stored sends and consumed ones.
  issuer = new CotalEndpoint({ servers, space, creds: provisionerCreds, channels: [], consume: false, watchPresence: false, registerPresence: false, card: { name: "issuer", kind: "endpoint" } });
  await issuer.start();
  const listener = newIdentity();
  const lifecycleUid = mintLifecycleUid();
  const listenerCreds = await provisionAgent(issuer, auth, listener, { lifecycleUid, role: "reviewer", subscribe: [], allowSubscribe: [], durableMembership: false });
  recipient = new CotalEndpoint({
    servers, space, creds: listenerCreds, lifecycleUid,
    channels: [], consume: false, watchPresence: false, registerPresence: true,
    card: { name: "alice", role: "reviewer", kind: "agent", id: listener.id },
  });
  await recipient.start();
  inspector = await connect({ servers, authenticator: credsAuthenticator(new TextEncoder().encode(provisionerCreds)), inboxPrefix: `_INBOX_${provisioner.id}` });
  const jsm = await jetstreamManager(inspector);
  const { consumer_count: presenceConsumers } = (await jsm.streams.info(`KV_${presenceBucket(space)}`)).state;
  check("the recipient fixture does not bind a presence watch", presenceConsumers === 0, { presenceConsumers });
  const state = async (stream: string) => {
    const { messages, last_seq } = (await jsm.streams.info(stream)).state;
    return { messages, last_seq };
  };
  const chat = chatStream(space);
  const withAcks = await state(chat);
  try {
    await jsm.streams.update(chat, { no_ack: true });
    const refused = run(["send", "-c", "general", "do not store", "--space", space, "--json"]);
    const after = await jsm.streams.info(chat);
    check("send refuses before publication when the destination stream disables publish acknowledgements",
      refused.status === 2 && refused.envelope?.error?.code === "UNSUPPORTED" &&
      refused.envelope.error.message?.includes("no message was sent") === true && refused.envelope.error.remedy?.includes("no_ack: false") === true &&
      after.config.no_ack === true && after.state.messages === withAcks.messages && after.state.last_seq === withAcks.last_seq, shown(refused));
  } finally {
    await jsm.streams.update(chat, { no_ack: false });
  }
  for (const [label, flags] of [
    ["observer", ["--profile", "observer"]], ["admin", ["--profile", "admin"]],
    ["readonly", ["--allow-subscribe", "general", "--no-persona"]], ["poster", ["--allow-publish", "general", "--no-persona"]],
  ] as const) {
    const r = run(["auth", "mint", label, "--space", space, ...flags, "--out", credsPath(label), "--json"]);
    if (r.status !== 0) throw new Error(`auth mint ${label} failed: ${JSON.stringify(shown(r))}`);
  }
  // Keep alice heartbeating while the sender waits on a real KV watch.
  await recipient.setActivity("fixture ready");
  for (const fault of ["unpopulated", "stale"]) {
    const name = fault === "unpopulated" ? "alice" : absent;
    for (const [flags, stream] of [[["-t", name], dmStream(space)], [["-c", "general", "--mention", name], chatStream(space)]] as const) {
      const trace = join(dir, `${fault}-${stream}.json`);
      const faultEnv = { ...env, SMOKE_WATCH_ENDPOINT: `${userInfo().username}@${hostname()}`, SMOKE_WHO_WATCH_FAULT: fault, SMOKE_WHO_WATCH_TRACE: trace };
      const args = ["--import", new URL("./fixtures/who-watch-fault.mjs", import.meta.url).href, BIN, "send", ...flags, "hello", "--space", space, "--server", servers, "--creds", credsPath("observer"), "--json"];
      const before = await state(stream);
      const { status, stdout } = await new Promise<{ status: number | string; stdout: string }>((resolve) =>
        execFile(process.execPath, args, { env: faultEnv, cwd: root, timeout: 60_000 }, (error, stdout) => resolve({ status: error ? error.code ?? "failed" : 0, stdout })));
      const reply = JSON.parse(stdout) as Envelope;
      const after = await state(stream);
      check(`${fault} roster ${flags[0]}: report that the recipient could not be confirmed and store nothing`,
        JSON.parse(readFileSync(trace, "utf8")).events.includes(`observed ${fault}`) && status === 2 && reply.error?.code === "TARGET_UNAVAILABLE"
        && reply.target?.name === name && reply.target.space === space && reply.error.message?.includes(fault) === true
        && reply.error.remedy?.includes(` who --all --space ${space} --server ${servers} --creds `) === true && reply.error.remedy.includes("observer.creds") && reply.error.remedy.includes(" --json`")
        && before.messages === after.messages && before.last_seq === after.last_seq, { status, reply, before, after });
    }
  }
  // Count actual lookups without making a slow machine fail a wall-clock assertion.
  const preload = join(dir, "count-roster.mjs"), reads = join(dir, "roster-reads");
  writeFileSync(preload, `import { CotalEndpoint } from ${JSON.stringify(import.meta.resolve("@cotal-ai/core"))};
import { appendFileSync } from 'node:fs';
const get = CotalEndpoint.prototype.getRoster;
CotalEndpoint.prototype.getRoster = function() { appendFileSync(${JSON.stringify(reads)}, '.'); return get.call(this); };`);
  const relativeCreds = "fixture observer.creds";
  copyFileSync(credsPath("observer"), join(root, relativeCreds));
  const mention = run(["send", "-c", "general", "--mention", absent, "hello", "--space", space, "--server", servers, "--creds", relativeCreds, "--json"], root, false, preload);
  check("a missing mention on a live observer watch is checked again", existsSync(reads) && readFileSync(reads, "utf8").length > 1, shown(mention));
  check("mention: the roster retry keeps the space, server and credential file",
    mention.status === 2 && mention.envelope?.error?.code === "TARGET_NOT_FOUND" && mention.envelope.target?.space === space &&
    mention.envelope.error.remedy?.includes(` who --all --space ${space} --server ${servers} --creds `) === true && mention.envelope.error.remedy.includes("observer.creds") && mention.envelope.error.remedy.includes(" --json`"), shown(mention));
  const rosterWords = / (who --all [^`]+)`/.exec(mention.envelope?.error?.remedy ?? "")?.[1];
  const rosterRead = rosterWords ? run(execWords(rosterWords), empty) : undefined;
  check("the printed roster read uses the original credential from a different folder", rosterRead?.status === 0 && rosterRead.envelope?.target?.space === space, { status: rosterRead?.status, code: rosterRead?.envelope?.error?.code });
  const generalMint = `cotal auth mint <label> --space ${space} --allow-publish general --no-persona --out <file>`;
  for (const [flag, destination, stream] of [
    ["-t", "alice", dmStream(space)], ["-r", "reviewer", taskStream(space)], ["-c", "general", chatStream(space)],
  ] as const) {
    const prior = await state(stream);
    const args = ["send", flag, destination, "acl probe", "--space", space];
    for (const label of flag === "-c" ? ["observer", "admin", "readonly"] : ["observer"]) {
      for (const style of ["text", "json"]) {
        const r = run([...args, "--creds", credsPath(label), ...(style === "json" ? ["--json"] : [])]);
        const detail = style === "json" ? r.envelope?.error : { code: r.stderr.includes("PERMISSION_DENIED") ? "PERMISSION_DENIED" : undefined, message: r.stderr, remedy: r.stderr };
        check(`${style} ${flag} with ${label}: refused exit 2 with a credential remedy`, r.status === 2 && detail?.code === "PERMISSION_DENIED"
          && detail.message?.includes("it was not stored") === true && detail.remedy?.includes("cotal send") === true && detail.remedy.includes("without --creds")
          && (style !== "json" || r.envelope?.outcome === "refused" && r.envelope.target?.space === space), shown(r));
        if (flag === "-c") {
          const profile = label === "readonly" ? "agent" : label;
          check(`${style} channel with ${label}: names its profile, empty post grant and least-privilege mint`, detail?.remedy?.includes(`Credential profile: ${profile}`) === true
            && detail.remedy.includes(`may post to no channel in ${space}`) && detail.remedy.includes(generalMint)
            && (style !== "json" || r.envelope?.target?.post?.length === 0), shown(r));
        }
        const after = await state(stream);
        check(`${style} ${flag} with ${label}: neither broker count nor sequence advanced`, after.messages === prior.messages && after.last_seq === prior.last_seq, { prior, after });
      }
    }
    const control = run([...args, ...(flag === "-c" ? ["--creds", credsPath("poster")] : []), "--json"]);
    const after = await state(stream);
    check(`authorized ${flag}: shipped send stores once and confirms storage`, control.status === 0 && control.envelope?.result?.stored === true
      && after.messages === prior.messages + 1 && after.last_seq === prior.last_seq + 1, { reply: shown(control), prior, after });
  }
  const auditSend = ["send", "--channel=--audit", "acl probe", "--space", space, "--json"];
  const chatBefore = await state(chatStream(space));
  const limited = run([...auditSend, "--creds", credsPath("poster")]);
  const chatDenied = await state(chatStream(space));
  check("a different channel grant remains visible and the mint names the attempted channel", limited.status === 2 && limited.envelope?.error?.code === "PERMISSION_DENIED"
    && limited.envelope.error.remedy?.includes("#general") === true && limited.envelope.error.remedy.includes("--allow-publish=--audit")
    && JSON.stringify(limited.envelope.target?.post) === '["general"]'
    && chatDenied.messages === chatBefore.messages && chatDenied.last_seq === chatBefore.last_seq, shown(limited));
  const minted = run(["auth", "mint", "audit_poster", "--space", space, "--allow-publish=--audit", "--no-persona", "--out", credsPath("audit_poster"), "--json"]);
  if (minted.status !== 0) throw new Error(`auth mint audit_poster failed: ${JSON.stringify(shown(minted))}`);
  const recovered = run([...auditSend, "--creds", credsPath("audit_poster")]);
  const chatAfter = await state(chatStream(space));
  check("the channel mint remedy produces a credential that stores on the requested channel", recovered.status === 0 && recovered.envelope?.result?.stored === true
    && chatAfter.messages === chatBefore.messages + 1 && chatAfter.last_seq === chatBefore.last_seq + 1, { reply: shown(recovered), chatBefore, chatAfter });
  const brokerOnlyArgs = ["send", "--channel=--audit", "registered broker with explicit creds", "--server", servers, "--creds", credsPath("audit_poster"), "--json"];
  const brokerOnly = run(brokerOnlyArgs, empty);
  check("--server with --creds and no --space stores in the broker's registered space", brokerOnly.status === 0
    && brokerOnly.envelope?.target?.space === space && brokerOnly.envelope.result?.stored === true, shown(brokerOnly));

  const extra = { space: `${space}-other`, server: servers, root: empty, mode: "auth" as const, ts: new Date().toISOString() };
  recordMesh(extra);
  try {
    const multiple = run(brokerOnlyArgs, empty);
    check("multiple registrations at the broker keep the raw credential target at main", multiple.status === 2
      && multiple.envelope?.target?.space === DEFAULT_SPACE && multiple.envelope.error?.code === "PERMISSION_DENIED", shown(multiple));
  } finally { removeMesh(extra.space); }
  removeMesh(space);
  try {
    const unregistered = run(brokerOnlyArgs, empty);
    check("no registration at the broker keeps the raw credential target at main", unregistered.status === 2
      && unregistered.envelope?.target?.space === DEFAULT_SPACE && unregistered.envelope.error?.code === "PERMISSION_DENIED", shown(unregistered));
  } finally { recordMesh({ space, server: servers, root, mode: "auth", ts: new Date().toISOString() }); }

  const quotedCreds = credsPath("poster's credential");
  copyFileSync(credsPath("poster"), quotedCreds);
  const withCreds = ["send", "-c", "general", "--space", space, "--server", servers, "--creds", quotedCreds, "--json"];
  const expectedSender = run([...withCreds, "credential control"]).envelope?.result?.sender?.principal;
  const missingWithCreds = run([...withCreds, "--file", "missing.txt"]);
  const retriedWithCreds = retryBodySend(missingWithCreds, root, "credential retry");
  check("file retry quotes the credential path and publishes as that credential", missingWithCreds.envelope?.error?.code === "TARGET_NOT_FOUND"
    && retriedWithCreds.status === 0 && retriedWithCreds.envelope?.result?.stored === true
    && expectedSender !== undefined && retriedWithCreds.envelope.result.sender?.principal === expectedSender, { refusal: shown(missingWithCreds), retry: shown(retriedWithCreds), expectedSender });

  // #7045: an open space that runs elsewhere gets its streams from its first participant, and a
  // one-shot send may be that participant. The space is not registered and its broker is open.
  await awaitBrokerReady(() => isReachable(openServers), { servers: openServers, attempts: 25, delayMs: 200 });
  const openSpace = `sendopen-${randomUUID().slice(0, 8)}`;
  const first = run(["send", "-c", "general", "first-open", "--space", openSpace, "--server", openServers, "--json"]);
  check("open: the first send to a never-used open space is stored, exit 0", first.status === 0 && first.envelope?.outcome === "ok", shown(first));
  writeFileSync(reads, "");
  const absentOpen = run(["send", "-t", absent, "hello", "--space", openSpace, "--server", openServers, "--json"], empty, false, preload);
  check("open: an absent direct recipient is looked up once in the fixed roster", existsSync(reads) && readFileSync(reads, "utf8") === ".", shown(absentOpen));
  const noGlobal = { ...env, PATH: "" };
  const missingMention = run(["send", "-c", "general", "--mention", absent, "hello", "--space", openSpace, "--server", openServers, "--json"], empty, false, undefined, noGlobal);
  const rosterCommand = /`([^`]+ who --all [^`]+)`/.exec(missingMention.envelope?.error?.remedy ?? "")?.[1];
  const roster = rosterCommand && spawnSync(rosterCommand, { shell: true, cwd: empty, env: noGlobal, encoding: "utf8", timeout: 60_000 });
  check("open: the printed roster command lists this space on this broker without a global CLI",
    absentOpen.status === 2 && absentOpen.envelope?.error?.code === "TARGET_NOT_FOUND" && missingMention.status === 2 && missingMention.envelope?.error?.code === "TARGET_NOT_FOUND" && !!roster && roster.status === 0 && JSON.parse(roster.stdout).target?.space === openSpace);
  const openHistory = run(["history", "general", "--space", openSpace, "--server", openServers, "--json"]);
  const openTexts = (JSON.parse(openHistory.stdout || "{}") as { result?: { items?: { text?: string }[] } }).result?.items?.map((m) => m.text).join("|");
  check("open: its history holds that message", openHistory.status === 0 && openTexts === "first-open", shown(openHistory));

  const openRoot = join(dir, "open-project");
  mkdirSync(join(openRoot, ".cotal"), { recursive: true, mode: 0o700 });
  recordMesh({ space: openSpace, server: openServers, root: openRoot, mode: "open", ts: new Date().toISOString() });
  const otherSpace = `${openSpace}-other`;
  const missing = run(["send", "--server", openServers, "--space", otherSpace, "-c", "general", "--file", "missing.txt", "-j"], openRoot);
  const retried = retryBodySend(missing, openRoot, "file retry");
  const emptyFile = "./message.txt";
  writeFileSync(join(openRoot, emptyFile), "");
  const emptyBody = run(["send", "--server", openServers, "--space", otherSpace, "-c", "general", "--file", emptyFile, "--json"], openRoot);
  check("an empty message file is refused with its path, explicit space and a retry",
    emptyBody.status === 1 && emptyBody.stderr === "" && emptyBody.envelope?.outcome === "refused"
      && emptyBody.envelope.target?.space === otherSpace && emptyBody.envelope.target.file === emptyFile
      && emptyBody.envelope.error?.code === "USAGE_INVALID" && emptyBody.envelope.error.message?.includes(`"${emptyFile}" is empty`) === true
      && emptyBody.envelope.error.remedy?.includes("write a nonempty message in the file") === true, shown(emptyBody));
  const emptyRetry = retryBodySend(emptyBody, openRoot, "empty file retry");
  const targetHistory = run(["history", "general", "--server", openServers, "--space", otherSpace, "--json"], openRoot);
  const folderHistory = run(["history", "general", "--json"], openRoot);
  check("each printed file retry returns a JSON storage receipt and publishes only to the explicit space", missing.status === 2 && missing.envelope?.error?.code === "TARGET_NOT_FOUND"
    && retried.status === 0 && retried.envelope?.schemaVersion === 1 && retried.envelope.target?.space === otherSpace && retried.envelope.result?.stored === true
    && emptyRetry.status === 0 && emptyRetry.envelope?.schemaVersion === 1 && emptyRetry.envelope.target?.space === otherSpace && emptyRetry.envelope.result?.stored === true
    && targetHistory.status === 0 && targetHistory.stdout.includes('"text":"file retry"') && targetHistory.stdout.includes('"text":"empty file retry"')
    && folderHistory.status === 0 && folderHistory.stdout.includes('"text":"first-open"') && !folderHistory.stdout.includes('file retry'),
    { refusal: shown(missing), retry: shown(retried), emptyRetry: shown(emptyRetry), target: shown(targetHistory), folder: shown(folderHistory) });
  const noBody = run(["send", "--server", openServers, "--space", otherSpace, "-c", "general", "--json"], openRoot);
  const bodyRetry = retryBodySend(noBody, openRoot, "missing body retry");
  check("following the printed missing-body retry returns a JSON storage receipt for the explicit space",
    noBody.status === 1 && noBody.envelope?.outcome === "refused" && noBody.envelope.error?.code === "USAGE_INVALID"
    && bodyRetry.status === 0 && bodyRetry.envelope?.schemaVersion === 1 && bodyRetry.envelope.target?.space === otherSpace
    && bodyRetry.envelope.result?.stored === true && !!bodyRetry.envelope.result.messageId,
    { refusal: shown(noBody), retry: shown(bodyRetry) });
  const invalidServer = run(["send", "--server", "nats://fixture-user:fixture-secret@127.0.0.1:4222", "-c", "general", "--json"], openRoot);
  check("body grammar remedies keep explicit targets but do not print credentials embedded in an invalid URL",
    noBody.status === 1 && noBody.envelope?.error?.remedy?.includes(`--space ${otherSpace} --server ${openServers}`) === true
    && invalidServer.status === 1 && !invalidServer.stdout.includes("fixture-secret") && !invalidServer.stderr.includes("fixture-secret"),
    { noBody: shown(noBody), invalidServer: shown(invalidServer) });
  const alias = run(["send", "-c", "general", "wrong-space", "--server", `nats://localhost:${openPort}`, "--json"], openRoot);
  const openInspector = await connect({ servers: openServers });
  try {
    const streamNames: string[] = [];
    const openJsm = await jetstreamManager(openInspector);
    for await (const name of openJsm.streams.names()) streamNames.push(name);
    check("open: an unmatched loopback host inside the registered project refuses without creating a chat stream for main",
      alias.status === 2 && alias.envelope?.error?.code === "TARGET_NOT_FOUND" && alias.envelope.error.message?.includes(`${openSpace} (${openServers})`) === true
        && streamNames.includes(chatStream(openSpace)) && !streamNames.includes(chatStream(DEFAULT_SPACE)), { reply: shown(alias), streamNames });

    await setupSpaceStreams({ servers: openServers, space: openSpace });
    const kv = await new Kvm(openInspector).open(presenceBucket(openSpace));
    const sleeper = "local.sleeper";
    const writeSleeper = () => kv.put(sleeper, JSON.stringify({ card: { id: sleeper, name: "sleeper", kind: "agent", role: "sleeper-role" }, status: "asleep", ts: Date.now() }));
    const target = ["--space", openSpace, "--server", openServers];
    const sleepAt = Date.UTC(2026, 0, 2, 3, 4, 5);
    await kv.put("local.input-sleeper", JSON.stringify({
      card: { id: "local.input-sleeper", name: "input-sleeper", kind: "agent" },
      status: "asleep", sleep: { at: sleepAt }, ts: Date.now(),
    }));
    const sleepingInput = run(["input", "input-sleeper", "do not type this", ...target, "--json"], empty);
    check("input refuses a sleeping seat before asking for a manager",
      sleepingInput.status === 2 && sleepingInput.envelope?.outcome === "refused"
      && sleepingInput.envelope.target?.space === openSpace && sleepingInput.envelope.error?.code === "LIFECYCLE_BLOCKED"
      && sleepingInput.envelope.error.cause?.code === "L4030" && sleepingInput.envelope.error.cause.outcome === "not-executed"
      && sleepingInput.envelope.error.message === `input-sleeper is asleep since ${new Date(sleepAt).toISOString()}. Ask the Manager that holds it to wake it.`, shown(sleepingInput));
    await kv.put("local.input-sleeper", JSON.stringify({
      card: { id: "local.input-sleeper", name: "input-sleeper", kind: "agent" },
      status: "asleep", sleep: { at: "invalid" }, ts: Date.now(),
    }));
    const undatedInput = run(["input", "input-sleeper", "do not stage this", ...target, "--no-enter", "--plain"], empty);
    check("input refuses to stage text for a sleeper without claiming an unknown sleep time",
      undatedInput.status === 2 && undatedInput.stderr.replace(/\s+/g, " ").includes("input-sleeper is asleep. Ask the Manager that holds it to wake it."), shown(undatedInput));
    await writeSleeper();
    const sleepingWho = run(["who", ...target, "--plain"], empty);
    check("who shows asleep as its own state", sleepingWho.status === 0 && /sleeper\/sleeper-role\s+asleep/.test(sleepingWho.stdout), shown(sleepingWho));
    await writeSleeper();
    const sleepingJson = run(["who", ...target, "--json"], empty);
    check("who JSON preserves the sleeper's identity and asleep status",
      sleepingJson.status === 0 && sleepingJson.envelope?.target?.space === openSpace &&
      sleepingJson.envelope.result?.items?.some((row) => row.id === sleeper && row.name === "sleeper" && row.status === "asleep") === true, shown(sleepingJson));

    mkdirSync(join(openRoot, ".cotal", "agents"), { recursive: true });
    for (const name of ["sleeper", "awake"])
      writeFileSync(join(openRoot, ".cotal", "agents", `${name}.md`), `---\nname: ${name}\nsubscribe: []\n---\nFixture only.\n`);
    await kv.put("local.awake", JSON.stringify({ card: { id: "local.awake", name: "awake", kind: "agent" }, status: "idle", ts: Date.now() }));
    await writeSleeper();
    const overlay = run(["personas", "list", "--running", ...target], openRoot);
    check("personas marks a sleeping persona not running and an idle persona running",
      overlay.status === 0 && /^sleeper\s+○ not running$/m.test(overlay.stdout) && /^awake\s+● running$/m.test(overlay.stdout), shown(overlay));

    await writeSleeper();
    let attempts = 0;
    let released = false;
    const collision = await settleHeldName({ space: openSpace, server: openServers }, async () => { attempts++; },
      () => ({ kind: "held", agent: "sleeper", held: { agentId: sleeper, lifecycleUid: mintLifecycleUid(), custody: { state: "absent" }, presence: "offline" }, live: true, reason: "name occupied" }),
      async () => { released = true; throw new Error("must not release a sleeper"); }).catch((error: unknown) => error);
    check("held-name settlement keeps an asleep name occupied without release or retry",
      collision instanceof AgentAlreadyRunning && collision.message === 'agent "sleeper" is asleep and still holds its name' &&
      attempts === 1 && !released, collision);
    await writeSleeper();
    const sleepingDm = run(["send", ...target, "-t", "sleeper", "hello", "--plain"], empty);
    check("send resolves an asleep agent by name and shows sleep without claiming delivery",
      sleepingDm.status === 0 && sleepingDm.stdout.includes("Message stored") && sleepingDm.stderr.includes("The recipient is asleep. Delivery is not confirmed."), shown(sleepingDm));
    await writeSleeper();
    const sleepingDmJson = run(["send", ...target, "-t", "sleeper", "hello", "--json"], empty);
    const sleepingDmWarnings = sleepingDmJson.envelope?.warnings ?? [];
    check("send JSON records storage and the asleep warning without calling the recipient offline",
      sleepingDmJson.status === 0 && sleepingDmJson.envelope?.result?.stored === true &&
        sleepingDmWarnings.some((w) => w.code === "RECIPIENT_ASLEEP" && w.message === "The recipient is asleep. Delivery is not confirmed.") &&
        !sleepingDmWarnings.some((w) => w.code === "RECIPIENT_OFFLINE"), shown(sleepingDmJson));
    await writeSleeper();
    const sleepingRole = run(["send", ...target, "--role", "sleeper-role", "hello", "--json"], empty);
    check("a sleeping seat is not an online role holder, but the task still queues",
      sleepingRole.status === 0 && sleepingRole.envelope?.result?.stored === true && sleepingRole.envelope.warnings?.some((w) =>
        w.code === "ROLE_NOT_HELD" && w.message?.endsWith("No running participant holds a role.")) === true, shown(sleepingRole));

    const sleepProbe = "local.sleep-probe";
    const writeProbe = (status: "asleep" | "idle") => kv.put(sleepProbe, JSON.stringify({ card: { id: sleepProbe, name: "sleep-probe", kind: "agent" }, status, ts: Date.now() }));
    for (const args of [["join", "--name", "join-probe"], ["console", "--plain"]]) {
      await sleepingPresenceEvents([...args, ...target], empty, writeProbe);
      await kv.delete(sleepProbe);
    }
  } finally {
    await openInspector.close();
  }

  // The distinction the remedy above depends on stays: on a space this machine started, absent
  // streams mean the space was deleted, so a send refuses rather than create them again.
  const hereSpace = `sendhere-${randomUUID().slice(0, 8)}`;
  const hereRoot = join(dir, "here");
  mkdirSync(join(hereRoot, ".cotal"), { recursive: true, mode: 0o700 });
  recordMesh({ space: hereSpace, server: openServers, root: hereRoot, mode: "open", ts: new Date().toISOString() });
  const gone = run(["send", "-c", "general", "never-stored", "--space", hereSpace, "--json"], hereRoot);
  check("open: a space this machine started whose streams are gone still refuses TARGET_UNAVAILABLE, exit 2", gone.status === 2 && gone.envelope?.error?.code === "TARGET_UNAVAILABLE" && gone.envelope.error.message?.includes(`the streams of ${hereSpace} are not on its broker`) === true, shown(gone));

  const capPort = await freePort(), capServer = `nats://127.0.0.1:${capPort}`;
  const capSpace = `${hereSpace}-cap`, capStore = join(dir, "cap-js private fixture"), capConfig = join(dir, "cap.conf");
  writeFileSync(capConfig, `jetstream {\n  store_dir: ${JSON.stringify(capStore)}\n  max_file_store: 1\n}\n`);
  const capBroker = spawn("nats-server", ["-c", capConfig, "-a", "127.0.0.1", "-p", String(capPort)], { stdio: "ignore" });
  const releaseCapBroker = teardownOnSignal(capBroker, dir);
  try {
    await awaitBrokerReady(() => isReachable(capServer), { servers: capServer, attempts: 25, delayMs: 200 });
    const sendToCap = (text: string) => run(["send", "-c", "general", text, "--space", capSpace, "--server", capServer, "--json"], hereRoot);
    const initial = sendToCap("retained fixture message");
    check("fixture stores one message on the small broker", initial.status === 0 && initial.envelope?.result?.stored === true, shown(initial));
    const local = { space: capSpace, root: hereRoot, mode: "open", origin: "up", ts: new Date().toISOString() } as const;
    const otherStore = join(dir, "other-broker-store");
    recordMesh({ ...local, server: openServers, storeDir: otherStore, maxFileStore: 12345 });
    const override = sendToCap("refused fixture message");
    check("capacity refusal for an override excludes the other broker's recorded store and cap", override.status === 2 &&
      override.envelope?.error?.code === "DEPENDENCY_UNAVAILABLE" && override.envelope.error.cause?.code === "10023" &&
      !override.envelope.error.message?.includes(otherStore) && !override.envelope.error.message?.includes("12345"), shown(override));
    recordMesh({ ...local, server: capServer, storeDir: capStore, maxFileStore: 1 });
    const intake = await openTelemetryIntake();
    try {
      const args = [BIN, "send", "-c", "general", "another refused fixture message", "--space", capSpace, "--server", capServer, "--json"];
      const telemetryEnv = { ...env, DO_NOT_TRACK: undefined, COTAL_TELEMETRY: "regular", COTAL_TELEMETRY_URL: intake.url };
      const matched = await new Promise<{ status: number | string; stdout: string }>(resolve =>
        execFile(process.execPath, args, { env: telemetryEnv, cwd: hereRoot, timeout: 60_000 }, (error, stdout) => resolve({ status: error ? error.code ?? "failed" : 0, stdout })));
      const refusal = (JSON.parse(matched.stdout) as Envelope).error;
      check("capacity refusal on the recorded broker still names its store and cap", matched.status === 2 && refusal?.cause?.code === "10023" &&
        refusal.message?.includes(`${capStore} is full at its --max-file-store cap of 1 bytes`) === true);
      await intake.waitForCommand();
      const event = intake.received.find(body => body.event === "command" && body.command === "send");
      check("the full-store refusal sends its stable code without any local path text or stack", event?.outcome === "refused" &&
        event.errorCode === "DEPENDENCY_UNAVAILABLE" && event.errorMessage === null && event.errorStack === null && !JSON.stringify(intake.received).includes("private fixture"));
    } finally { intake.server.close(); }
  } finally {
    await killAndAwaitExit(capBroker);
    releaseCapBroker();
    removeMesh(capSpace);
  }

  const late = newIdentity(), lateUid = mintLifecycleUid();
  const lateCreds = await provisionAgent(issuer, auth, late, { lifecycleUid: lateUid, subscribe: [], allowSubscribe: [], durableMembership: false });
  const register = async (): Promise<string> => {
    const agent = new CotalEndpoint({ servers, space, creds: lateCreds, lifecycleUid: lateUid, channels: [], consume: false, watchPresence: false, registerPresence: true, card: { name: "late", kind: "agent", id: late.id } });
    agent.on("error", () => {});
    try { await agent.start(); return "registered"; } catch (error) { return (error as Error).message; } finally { await agent.stop().catch(() => {}); }
  };
  recipient.on("error", () => {});
  await killAndAwaitExit(broker);
  restarted = spawn("nats-server", ["-c", join(dir, "server.conf")], { stdio: "ignore" });
  teardownOnSignal(restarted, dir);
  await awaitBrokerReady(() => isReachable(servers), { servers, attempts: 25, delayMs: 200 });
  for (const args of [["send", "-c", "general", "never stored"], ["who"]]) {
    const r = run([...args, "--space", space, "--json"]);
    check(`${args[0]} after a restart of the broker alone names the lost presence bucket and the start that creates it, exit 2`,
      r.status === 2 && r.envelope?.error?.code === "DEPENDENCY_UNAVAILABLE" && r.envelope.error.message?.startsWith(`the broker of ${space} has no presence bucket`) === true
        && r.envelope.error.remedy === `run \`cotal up\` in ${root}, which creates it again`, shown(r));
  }
  const refused = await register();
  check("an agent that registers after that restart is told the same and not that the store is broken",
    refused.startsWith("presence registration failed") && refused.includes("may have no presence bucket") && refused.includes("`cotal up`") && !refused.includes("latched"), refused);
  let failure = recipient.presenceWriteFailure();
  for (const until = Date.now() + 20_000; Date.now() < until && !failure?.error?.includes("jetstream"); await wait(250)) failure = recipient.presenceWriteFailure();
  check("an agent that was running through it names the lost bucket in its write failure", failure?.error?.includes("may have no presence bucket") === true && failure.error.includes("`cotal up`"), failure);
  await reconcileSpaceMemoryBuckets({ servers, space, creds: provisionerCreds });
  const stored = run(["send", "-c", "general", "after the restart", "--space", space, "--json"]);
  check("once the bucket is created again, a send is stored", stored.status === 0 && stored.envelope?.result?.stored === true, shown(stored));
  const registered = await register();
  check("and the same agent registers", registered === "registered", registered);
} catch (error) {
  check("scenario completed", false, (error as Error).stack ?? String(error));
} finally {
  for (const result of await Promise.allSettled([recipient?.stop(), issuer?.stop(), inspector?.close()])) {
    if (result.status === "rejected") check("fixture connections closed", false, result.reason);
  }
  await killAndAwaitExit(broker);
  if (restarted) await killAndAwaitExit(restarted);
  await killAndAwaitExit(openBroker);
  releaseBroker();
  releaseOpenBroker();
  rmSync(dir, { recursive: true, force: true });
}

finish();
process.exit(process.exitCode ?? 0);
