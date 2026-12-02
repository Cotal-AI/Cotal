/**
 * `history clear` keeps the refusal contract and its docs match the CLI.
 *
 * The `--yes` refusal suggests `history clear --dry-run`. For a space that was prepared but not
 * started, that dry run used to print a bare one-line target error and exit 1, because the `clear`
 * subcommand declared no structured output and so missed the kernel's classified refusal. It is now
 * a standard `TARGET_UNAVAILABLE` refusal, exit 2, with a JSON envelope. A registered space whose
 * broker is not running still previews, which shows the dry run connects nowhere.
 *
 * docs/cli-messaging.mdx used to document `history clear --force`, which the CLI refuses. The page and the help
 * now both name `--yes` and `--dry-run`.
 *
 * Driven through the built binary in a sandboxed COTAL_HOME, with a broker started and stopped to
 * check that the saved address still works for an offline preview.
 *
 * Run: pnpm smoke:history-clear-surface
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { chatStream, dmStream, isReachable, openServerConfig, probeServedCert } from "@cotal-ai/core";
import { assertSmokeSandboxDown, awaitBrokerReady, createSuite, freePort, killAndAwaitExit, recordSmokeSandbox, SMOKE_BROKER_TOKEN, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { recordMesh, spaceKey } from "@cotal-ai/workspace";
import { readDocument } from "@cotal-ai/docs-content";
import { execWords } from "../src/lib/exec-words.js";
import { ConsoleSession, clean } from "./_console-pty.js";

const REPO = join(import.meta.dirname, "..", "..", "..");
const BIN = join(REPO, "bin", "dist", "cotal.js");
if (!existsSync(BIN)) {
  console.error(`✗ ${BIN} missing - build first: pnpm --filter cotal-ai... build`);
  process.exit(1);
}

interface Envelope {
  outcome: string;
  target: { space?: string; broker?: string } | null;
  result: { kind?: string; streams?: string[]; items?: { channel: string; text: string }[]; purged?: boolean; acknowledged?: { stream: string; purged: number }[]; authorization?: string; retainedCounts?: string } | null;
  error?: { code: string; message: string; remedy?: string };
}

const { check, finish } = createSuite();
const home = mkdtempSync(join(tmpdir(), "cotal-history-clear-"));
const root = realpathSync(mkdtempSync(join(home, "project-")));
const otherRoot = realpathSync(mkdtempSync(join(home, "other-")));
mkdirSync(join(otherRoot, ".cotal"), { mode: 0o700 });
mkdirSync(join(home, ".cotal"), { mode: 0o700 });
mkdirSync(join(home, "runtime"), { mode: 0o700 });
process.on("exit", () => rmSync(home, { recursive: true, force: true }));
// Set before recordMesh: the registry is written under COTAL_HOME, never under ~/.cotal.
process.env.COTAL_HOME = join(home, ".cotal");

const HOST_ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("COTAL_") && k !== "FORCE_COLOR" && k !== "NO_COLOR"));
const env = { ...HOST_ENV, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, ".config"), XDG_RUNTIME_DIR: join(home, "runtime"), COTAL_HOME: join(home, ".cotal"), COTAL_SKIP_CONNECTOR_SEED: "1", DO_NOT_TRACK: "1", NO_COLOR: "1" };
const run = (args: string[], cwd = root, extraEnv: NodeJS.ProcessEnv = {}, preload?: string, timeout = 120_000) => {
  const r = spawnSync(process.execPath, [...(preload ? ["--import", preload] : []), BIN, ...args], { cwd, env: { ...env, ...extraEnv }, encoding: "utf8", timeout });
  let envelope: Envelope | undefined;
  try { envelope = JSON.parse(r.stdout ?? "") as Envelope; } catch { envelope = undefined; }
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "", envelope };
};
const shown = (r: ReturnType<typeof run>) => ({ status: r.status, stdout: r.stdout.slice(0, 900), stderr: r.stderr.slice(0, 600) });

const tlsOperations: { args: string[]; dials: number }[] = [
  { args: ["history", "clear", "--yes"], dials: 2 },
  { args: ["clean", "history", "--force"], dials: 2 },
  { args: ["channel", "set", "tls-policy", "--desc", "Compatibility fixture"], dials: 2 },
  { args: ["channel", "defaults", "--no-replay"], dials: 2 },
  // Two preflights, the registry precheck, the purge, and the registry delete.
  { args: ["channel", "remove", "tls-policy", "--purge", "--yes"], dials: 5 },
];

async function checkOperationTls(dir: string, server: string, space: string, ca: Record<string, string>): Promise<void> {
  const observed = join(dir, "tls-options");
  const hook = join(dir, "observe-dial.mjs");
  writeFileSync(hook, `
    import { registerHooks } from "node:module";
    import { appendFileSync } from "node:fs";
    globalThis[Symbol.for("cotal.smoke.observe.tls")] = (options) => {
      const servers = Array.isArray(options.servers) ? options.servers : String(options.servers).split(",");
      if (servers.some((address) => address.trim() === ${JSON.stringify(server)})) {
        const kind = options.name ? 'named' : 'bare';
        appendFileSync(${JSON.stringify(observed)}, kind + ':' + (options.tls != null ? "required" : "optional") + "\\n");
      }
    };
    registerHooks({ resolve(specifier, context, next) {
      if (specifier !== "@nats-io/transport-node") return next(specifier, context);
      const { url } = next(specifier, context);
      const source = 'export * from ' + JSON.stringify(url) + '; import { connect as realConnect } from ' + JSON.stringify(url) + ';'
        + 'export function connect(options) { globalThis[Symbol.for("cotal.smoke.observe.tls")](options); return realConnect(options); }';
      return { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true };
    } });
  `);
  const readDials = () => readFileSync(observed, "utf8").trim().split("\n").filter(Boolean);
  for (const { args, dials: count } of tlsOperations) {
    writeFileSync(observed, "");
    const reply = run([...args, "--space", space], dir, ca, hook);
    const dials = readDials();
    check(`${args.slice(0, 2).join(" ")} requires TLS on preflight and every operation dial`,
      reply.status === 0 && dials.length === count && dials.every((dial) => dial === "bare:required"), { ...shown(reply), dials, count });
  }
  writeFileSync(observed, "");
  const seeded = run(["send", "-c", "general", "console fixture", "--space", space], dir, ca, hook);
  const sendDials = readDials();
  check("send seeds the live space and uses three TLS-required dials", seeded.status === 0
    && sendDials.join() === "bare:required,named:required,bare:required", { ...shown(seeded), dials: sendDials });
  for (const { args, ready } of [
    { args: ["console", "--plain"], ready: `watching space ${space}` },
    { args: ["watch", "--json"], ready: '"connected":true' },
  ]) {
    writeFileSync(observed, "");
    const reply = run([...args, "--space", space], dir, ca, hook, 8_000);
    const dials = readDials();
    check(`${args[0]} requires recorded TLS on its preflight and observer`,
      dials.join() === "bare:required,named:required" && reply.stdout.includes(ready), { ...shown(reply), dials });
  }
  await checkConsoleTls(dir, server, space, ca, hook, observed, readDials);
}

async function checkConsoleTls(dir: string, server: string, space: string, ca: Record<string, string>, hook: string, observed: string, readDials: () => string[]): Promise<void> {
  writeFileSync(observed, "");
  const terminal = new ConsoleSession(["--server", server], env.COTAL_HOME, {
    HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: env.XDG_CONFIG_HOME,
    XDG_RUNTIME_DIR: env.XDG_RUNTIME_DIR, ...ca, NODE_OPTIONS: `--import=${pathToFileURL(hook).href}`,
  }, { cols: 140, rows: 36, cwd: dir });
  try {
    const pickerReady = await terminal.waitFor(`▸ ${space} `, 30_000);
    check("the console space picker lists the space on a TLS-required dial", pickerReady
      && readDials().join() === "bare:required,bare:required", { dials: readDials(), exit: terminal.exited, output: clean(terminal.out).slice(-600) });
    if (!pickerReady) return;
    terminal.write("\r");
    // The open fixture has no manager. The initial managed-row poll makes a preflight and
    // a control dial, then stops. Wait for its notice so neither dial races the assertions.
    const feedReady = await terminal.waitFor(`${space} · all`, 15_000)
      && await terminal.waitFor("no managed-agent rows", 15_000);
    check("selecting a space opens the TLS-required console observer", feedReady
      && readDials().join() === "bare:required,bare:required,named:required,bare:required,bare:required", { dials: readDials(), output: clean(terminal.out).slice(-600) });
    if (!feedReady) return;
    await terminal.compose("recorded TLS first send");
    const joined = await terminal.waitFor("on roster", 10_000);
    check("the console first send opens one TLS-required participant", joined
      && readDials().join() === "bare:required,bare:required,named:required,bare:required,bare:required,named:required", { dials: readDials(), output: clean(terminal.out).slice(-600) });
    await checkConsoleDeleteTls(terminal, space, readDials);
    check("the TLS-required interactive console quits cleanly", await terminal.quit());
  } finally {
    await terminal.close();
  }
}

async function checkConsoleDeleteTls(terminal: ConsoleSession, space: string, readDials: () => string[]): Promise<void> {
  const from = terminal.mark();
  terminal.write("b");
  if (!await terminal.waitFor(`▸ ${space} `, 10_000, from)) {
    check("the console returns to the picker before deleting", false, clean(terminal.out).slice(-600));
    return;
  }
  terminal.write("D");
  if (!await terminal.waitFor(`Delete space ${space}`, 5_000, from)) {
    check("the console asks for the space name before deleting", false, clean(terminal.out).slice(-600));
    return;
  }
  terminal.write(space);
  if (!await terminal.waitFor("Enter = delete", 5_000, from)) {
    check("the exact space name arms deletion", false, clean(terminal.out).slice(-600));
    return;
  }
  terminal.write("\r");
  const gone = await terminal.waitFor("no spaces found on this server", 10_000, from);
  // Returning, deleting and refreshing each use one more scoped connection.
  const dials = readDials();
  check("the picker deletes the sandbox space and refreshes on TLS-required dials", gone
    && dials.length === 9 && dials.slice(6).every((dial) => dial === "bare:required"), { dials, output: clean(terminal.out).slice(-600) });
}

async function checkRecordedTls(): Promise<void> {
  for (const transport of ["plaintext", "tls-required"] as const) {
    const dir = mkdtempSync(join(home, SMOKE_BROKER_TOKEN));
    const port = await freePort();
    const space = transport === "plaintext" ? "hcplain" : "hctls";
    const server = `${transport === "plaintext" ? "nats" : "tls"}://127.0.0.1:${port}`;
    const certFile = join(dir, "cert.pem"), keyFile = join(dir, "key.pem");
    if (transport === "tls-required") {
      const cert = spawnSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1,DNS:localhost", "-keyout", keyFile, "-out", certFile], { encoding: "utf8" });
      if (cert.status !== 0) throw new Error(`openssl could not mint a temporary certificate: ${cert.stderr}`);
    }
    const config = join(dir, "nats.conf");
    writeFileSync(config, openServerConfig({ port, storeDir: join(dir, "store"), transport: transport === "plaintext" ? { kind: transport } : { kind: transport, certFile, keyFile } }));
    const broker = spawn("nats-server", ["-c", config], { stdio: "ignore" });
    const releaseBroker = teardownOnSignal(broker, dir);
    const ca: Record<string, string> = transport === "tls-required" ? { NODE_EXTRA_CA_CERTS: certFile } : {};
    try {
      await awaitBrokerReady(() => transport === "plaintext" ? isReachable(server, { timeoutMs: 100 })
        : probeServedCert({ host: "127.0.0.1", port, timeoutMs: 100 }).then(() => true, () => false),
      { servers: server, attempts: 50, delayMs: 100 });
      recordMesh({ space, server, root: dir, origin: "manual", mode: "open", ts: new Date().toISOString(), ...(transport === "tls-required" ? { tlsRequired: true } : {}) });
      for (const { args } of tlsOperations) {
        const reply = run([...args, "--space", space], dir, ca);
        check(`${args.slice(0, 2).join(" ")} works with the ${transport} record`, reply.status === 0, shown(reply));
      }
      if (transport === "tls-required") {
        const recordedServer = `nats://127.0.0.1:${port}`;
        recordMesh({ space, server: recordedServer, root: dir, origin: "manual", mode: "open", ts: new Date().toISOString() });
        const opportunistic = run(["channel", "set", "general", "--desc", "TLS offer control", "--space", space], dir, ca);
        check("a mesh without a recorded requirement still works with a TLS-offering broker", opportunistic.status === 0, shown(opportunistic));
        recordMesh({ space, server: recordedServer, root: dir, origin: "manual", mode: "open", ts: new Date().toISOString(), tlsRequired: true });
        await checkOperationTls(dir, recordedServer, space, ca);
        continue;
      }
      recordMesh({ space, server, root: dir, origin: "manual", mode: "open", ts: new Date().toISOString(), tlsRequired: true });
      for (const { args } of tlsOperations) {
        const reply = run([...args, "--space", space], dir);
        check(`${args.slice(0, 2).join(" ")} refuses a listener without required TLS`, reply.status !== null && reply.status !== 0 && /does not offer the required TLS/i.test(reply.stderr), shown(reply));
      }
    } finally {
      await killAndAwaitExit(broker);
      releaseBroker();
    }
  }
}

function checkJsonClearRemedy(server: string): void {
  const target = ["--space", "hcdry", "--server", server];
  const clear = ["history", "clear", ...target];
  const count = (expected: number): void => {
    const read = run(["history", "general", ...target, "--json"]);
    check(`history read finds ${expected} retained posts`, read.status === 0 && read.envelope?.result?.items?.length === expected, shown(read));
  };
  count(1);
  const refusal = run([...clear, "--json"]);
  check("unconfirmed JSON clear refuses without prompting", refusal.status === 1 && refusal.stderr === ""
    && refusal.envelope?.outcome === "refused" && refusal.envelope.error?.code === "USAGE_INVALID", shown(refusal));
  count(1);
  const preview = [...clear, "--dry-run", "--json"];
  const confirm = [...clear, "--yes", "--json"];
  const printed = [...(refusal.envelope?.error?.remedy ?? "").matchAll(/`([^`]+)`/g)].map((match) => match[1]);
  const matches = printed.length === 2 && printed[0] === `cotal ${preview.join(" ")}` && printed[1] === `cotal ${confirm.join(" ")}`;
  check("both suggested commands keep the broker target and JSON format", matches, shown(refusal));
  if (!matches) return;
  const plan = run(preview);
  check("the suggested preview writes JSON without purging", plan.status === 0 && plan.envelope?.outcome === "ok"
    && plan.envelope.result?.kind === "history-clear-preview" && plan.envelope.result.purged === false, shown(plan));
  count(1);
  const receipt = run(confirm);
  const ack = receipt.envelope?.result?.acknowledged;
  check("the first confirmed purge writes the JSON acknowledgement and count", receipt.status === 0 && receipt.envelope?.outcome === "ok"
    && receipt.envelope.result?.kind === "history-clear" && ack?.length === 1 && ack[0]?.stream === chatStream("hcdry") && ack[0].purged === 1, shown(receipt));
  count(0);
}

const prepared = run(["space", "create", "hcdry", "--root", "."]);
check("fixture: the space is prepared and not started", prepared.status === 0, shown(prepared));

const plain = run(["history", "clear", "--dry-run", "--plain"]);
check("dry run on a prepared space is refused, exit 2", plain.status === 2, shown(plain));
check("the refusal is the standard report, not a bare target line", !plain.stderr.startsWith("✗") && plain.stderr.includes("Request refused") && plain.stderr.includes("TARGET_UNAVAILABLE"), shown(plain));
check("the refusal names the prepared space", plain.stderr.includes('"hcdry" is prepared but not started'), shown(plain));

const json = run(["history", "clear", "--dry-run", "--json"]);
check("json: the refusal envelope is TARGET_UNAVAILABLE", json.status === 2 && json.envelope?.outcome === "refused" && json.envelope.error?.code === "TARGET_UNAVAILABLE", shown(json));
check("json: the remedy says how to start the space", /cotal up/.test(json.envelope?.error?.remedy ?? ""), json.envelope?.error);

// A stopped direct `up --foreground` leaves no journal and no registration, only its rendered
// broker configuration. The preview reads the address from it, and no broker listens there.
const directRoot = realpathSync(mkdtempSync(join(home, "direct-")));
const directServer = `nats://127.0.0.1:${await freePort()}`;
mkdirSync(join(directRoot, ".cotal"), { mode: 0o700 });
writeFileSync(join(directRoot, ".cotal", "server-open.conf"), `# Generated by \`cotal up\` - do not edit by hand.\nhost: 127.0.0.1\nport: ${new URL(directServer).port}\n# space key: ${spaceKey("hcdirect")}\n`, { mode: 0o600 });
for (const args of [["--space", "hcdirect"], []]) {
  const direct = run(["history", "clear", "--dry-run", "--dms", "--json", ...args], directRoot);
  const e = direct.envelope;
  check(`a stopped direct up previews its retained broker and both streams offline (${args.join(" ") || "local project"})`,
    direct.status === 0 && e?.outcome === "ok" && e.target?.space === "hcdirect" && e.target.broker === directServer
      && e.result?.streams?.join(",") === [chatStream("hcdirect"), dmStream("hcdirect")].join(",") && e.result.purged === false, shown(direct));
}
const directClear = run(["history", "clear", "--dms", "--space", "hcdirect", "--yes", "--json"], directRoot);
check("the confirmed clear of a stopped direct up still refuses as not started", directClear.status === 2
  && directClear.envelope?.error?.code === "TARGET_UNAVAILABLE", shown(directClear));

const server = `nats://127.0.0.1:${await freePort()}`;
const anchor = recordSmokeSandbox({ root, cotalHome: env.COTAL_HOME, xdgConfigHome: env.XDG_CONFIG_HOME });
const stopArgs = ["down", "--space", "hcdry", "--yes", "--json"];
const stop = () => {
  assertSmokeSandboxDown(anchor, stopArgs, { cwd: root, env });
  return run(stopArgs);
};
try {
  const up = run(["up", "--open", "--no-manager", "--server", server, "--json"]);
  check("fixture: the prepared project starts a broker", up.status === 0, shown(up));
  const explicit = ["--space", "hcunregistered", "--server", server];
  const openPreview = run(["history", "clear", ...explicit, "--dry-run", "--json"]);
  check("an explicit open target can be previewed without registering it", openPreview.status === 0
    && openPreview.envelope?.target?.space === "hcunregistered" && openPreview.envelope.target.broker === server
    && openPreview.envelope.result?.streams?.join(",") === chatStream("hcunregistered")
    && openPreview.envelope.result.authorization === "not-checked" && openPreview.envelope.result.retainedCounts === "not-checked"
    && openPreview.envelope.result.purged === false, shown(openPreview));
  const openClear = run(["history", "clear", ...explicit, "--yes", "--json"]);
  check("the confirmed clear accepts the same unregistered target", openClear.status === 0 && openClear.envelope?.outcome === "no-op"
    && openClear.envelope.target?.space === openPreview.envelope?.target?.space, shown(openClear));
  const limitTarget = ["history", "limit", "--space", "hcdry", "--json"];
  const limit = run(limitTarget);
  check("history limit reads the broker address from the local space records", limit.status === 0 && limit.envelope?.target?.broker === server, shown(limit));
  for (const [flag, value] of [["--server", server], ["--creds", "unused.creds"]] as const) {
    const override = run([...limitTarget, flag, value]);
    check(`history limit refuses ${flag} even with a local space`, override.status === 1 && override.envelope?.error?.code === "USAGE_INVALID", shown(override));
  }
  const sent = run(["send", "-c", "general", "hello retained history", "--space", "hcdry", "--json"]);
  check("fixture: a channel message is stored", sent.status === 0, shown(sent));
  const read = run(["history", "general", "--space", "hcdry", "--limit", "10", "--grep", "hello", "--json"]);
  check("omitting only --force reads the requested channel with its filters intact", read.status === 0
    && read.envelope?.result?.items?.some((item) => item.channel === "general" && item.text === "hello retained history") === true, shown(read));
  checkJsonClearRemedy(server);
  const down = stop();
  check("fixture: down completes the stop", down.status === 0 && down.envelope?.outcome === "ok", shown(down));
  for (const args of [[], ["--space", "hcdry"], ["--space", "hcdry", "--server", server]]) {
    const stopped = run(["history", "clear", "--dry-run", "--dms", "--json", ...args]);
    const e = stopped.envelope;
    check(`stopped space previews its recorded broker and both streams offline (${args.join(" ") || "local project"})`,
      stopped.status === 0 && e?.target?.space === "hcdry" && e.target.broker === server
        && e.result?.streams?.join(",") === [chatStream("hcdry"), dmStream("hcdry")].join(",")
        && e.result.authorization === "not-checked" && e.result.retainedCounts === "not-checked" && e.result.purged === false, shown(stopped));
  }
} finally {
  stop();
}

// A registered space at a port with nothing listening: the preview still answers.
const port = await freePort();
recordMesh({ space: "hcother", server: `nats://127.0.0.1:${port}`, root: otherRoot, mode: "open", ts: new Date().toISOString() });
const preview = run(["history", "clear", "--dry-run", "--space", "hcother", "--json"]);
check("control: a registered space previews without a broker, exit 0", preview.status === 0 && preview.envelope?.outcome === "ok" && preview.envelope.result?.kind === "history-clear-preview", shown(preview));
check("control: the preview names its space and chat stream and purges nothing", preview.envelope?.target?.space === "hcother" && (preview.envelope.result?.streams ?? []).includes(chatStream("hcother")) && preview.envelope.result?.purged === false, preview.envelope);
const implicit = run(["history", "clear", "--dms", "--json"], otherRoot);
const suggested = [...(implicit.envelope?.error?.remedy ?? "").matchAll(/`([^`]+)`/g)].map(match => execWords(match[1]!));
const expected = ["--dry-run", "--yes"].map(action => ["cotal", "history", "clear", "--space", "hcother", "--dms", action, "--json"]);
const matches = implicit.status === 1 && JSON.stringify(suggested) === JSON.stringify(expected);
const retried = matches ? run(suggested[0]!.slice(1), root) : undefined;
check("both suggestions pin the original project and its preview reads only that space from another folder",
  matches && retried?.status === 0 && retried.envelope?.target?.space === "hcother" && retried.envelope.result?.purged === false, shown(implicit));
const previewPlain = run(["history", "clear", "--dry-run", "--space", "hcother", "--plain"]);
check("control: the plain preview begins with Mesh: <space>", previewPlain.status === 0 && previewPlain.stdout.split("\n")[0] === "Mesh: hcother", shown(previewPlain));
const plainClear = run(["history", "clear", "--space", "hcother", "--creds", "unused purger.creds", "--dms", "--plain"]);
const plainCommand = "cotal history clear --space hcother --creds 'unused purger.creds' --dms";
check("both plain suggestions keep the quoted credential path, DM scope and plain format", plainClear.status === 1
  && plainClear.stderr.includes(`\`${plainCommand} --dry-run --plain\``)
  && plainClear.stderr.includes(`\`${plainCommand} --yes --plain\``), shown(plainClear));
for (const [separator, label] of [[" ", "space"], ["\t", "tab"]] as const) {
  const clear = ["history", "clear", "--space", "hcother", `--creds=-unused${separator}purger.creds`, "--dms"];
  const refusal = run([...clear, "--json"]);
  const commands = [...(refusal.envelope?.error?.remedy ?? "").matchAll(/`([^`]+)`/g)].map((match) => execWords(match[1]!));
  const expected = ["--dry-run", "--yes"].map((action) => ["cotal", ...clear, action, "--json"]);
  const matches = refusal.status === 1 && refusal.envelope?.error?.code === "USAGE_INVALID" && JSON.stringify(commands) === JSON.stringify(expected);
  check(`both JSON suggestions preserve a dash-prefixed credential path with a ${label}`, matches, shown(refusal));
  if (matches && commands[0]) {
    const plan = run(commands[0].slice(1));
    check(`the printed preview with a ${label} in its credential path round-trips`, plan.status === 0 && plan.envelope?.outcome === "ok"
      && plan.envelope.target?.space === "hcother" && plan.envelope.result?.kind === "history-clear-preview"
      && plan.envelope.result.streams?.join(",") === [chatStream("hcother"), dmStream("hcother")].join(","), shown(plan));
  }
}

for (const [separator, label] of [["\t", "tab"], ["\u2028", "line separator"]] as const) {
  for (const format of [[], ["--plain"]]) {
    const refusal = run(["history", "clear", "--space", "hcother", `--creds=-unused${separator}purger.creds`, "--dms", ...format]);
    check(`${format[0] ?? "rich"} refusal with a ${label} keeps the original arguments without printing an altered command`,
      refusal.status === 1 && refusal.stdout === "" && refusal.stderr.includes("keep all arguments in your original command")
      && refusal.stderr.includes("`--dry-run` to preview") && refusal.stderr.includes("`--yes` instead to confirm")
      && !refusal.stderr.includes("purger.creds") && !refusal.stderr.includes(separator), shown(refusal));
  }
}
const offlineExplicit = run(["history", "clear", "--dry-run", "--space", "hcoffline", "--server", `nats://127.0.0.1:${port}`, "--dms", "--json"]);
check("an unregistered explicit target previews both streams without a reachable broker", offlineExplicit.status === 0
  && offlineExplicit.envelope?.result?.streams?.join(",") === [chatStream("hcoffline"), dmStream("hcoffline")].join(",")
  && offlineExplicit.envelope.result.purged === false, shown(offlineExplicit));
for (const flags of [["--yes", "--dry-run"], ["--dry-run", "--yes"]]) {
  const both = run(["history", "clear", ...flags, "--space", "hcoffline", "--server", `nats://127.0.0.1:${port}`, "--dms", "--json"]);
  check(`${flags.join(" ")} gives the same offline preview as --dry-run`, both.status === 0
    && both.stderr === "" && both.stdout === offlineExplicit.stdout, shown(both));
}

for (const [args, guidance] of [
  [["general"], "Omit --force"],
  [["general", "--space", "hcdry", "--limit", "10", "--grep", "hello"], "Omit --force"],
  [["clear", "--space", "hcother", "--dms"], "Replace --force with --yes"],
  [["clear", "--space", "hcother", "--dms", "--dry-run"], "Omit --force"],
  [["clear", "--space", "hcother", "--dms", "--yes"], "Omit --force"],
  [["limit", "--space", "hcother"], "Omit --force"],
  [["limit", "--space", "hcother", "--per-sender", "10"], "Replace --force with --yes"],
] as const) {
  const force = run(["history", ...args, "--force", "--json"]);
  check(`history ${args.join(" ")}: --force refuses without changing the operation`,
    force.status === 1 && force.stderr === "" && force.envelope?.outcome === "refused"
      && force.envelope.error?.code === "USAGE_INVALID"
      && force.envelope.error.message === `--force is not supported. ${guidance} and keep the other arguments.`, shown(force));
}

const plainRead = run(["history", "general", "--force", "--plain"]);
const plainRefusal = plainRead.stderr.split("\n\n", 1)[0] ?? "";
check("plain history read refusal tells the user to omit --force", plainRead.status === 1
  && plainRefusal.includes("Omit --force and keep the other arguments.") && !plainRefusal.includes("--yes"), shown(plainRead));

const scopedClear = run(["history", "clear", "general", "--force", "--json"]);
check("an invalid selective clear does not suggest confirmation", scopedClear.status === 1
  && scopedClear.envelope?.error?.message.includes("history clear takes no channel") === true
  && !scopedClear.stdout.includes("--yes"), shown(scopedClear));

for (const [args, typed, flag] of [
  [["clear", "\u2014per-sender=42", "--dry-run", "--json"], "\u2014per-sender=42", "per-sender"],
  [["clear", "\u2014per-sender", "--dry-run", "--json"], "\u2014per-sender", "per-sender"],
  [["clear", "\u2013\u2013max-age=7d", "--space", "hcother", "--dry-run", "--json"], "\u2013\u2013max-age=7d", "max-age"],
  [["\u2212\u2212dm-per-sender=10", "clear", "--space", "hcother", "--dry-run", "--json"], "\u2212\u2212dm-per-sender=10", "dm-per-sender"],
] as const) {
  const pasted = run(["history", ...args]);
  const error = pasted.envelope?.error;
  check(`history ${args.join(" ")} tells the caller to omit the pasted retention option`,
    pasted.status === 1 && pasted.stderr === "" && pasted.envelope?.outcome === "refused"
      && error?.code === "USAGE_INVALID"
      && error.message === `${typed} starts with a typographic dash, so it is not an option`
      && error.remedy === `omit --${flag} from \`history clear\` and keep the other arguments. Use it with \`history limit\` to change retention`
      && !pasted.stdout.includes("type the option with hyphens"), shown(pasted));
}
const pastedText = run(["history", "clear", "\u2014per-sender=42", "--dry-run"]);
check("stderr refusal for a pasted retention option on history clear points to omit and history limit",
  pastedText.status === 1 && pastedText.stdout === ""
    && pastedText.stderr.includes("omit --per-sender from `history clear` and keep the other arguments. Use it with `history limit` to change retention")
    && !pastedText.stderr.includes("type the option with hyphens"), shown(pastedText));
const retryWithoutRetention = run(["history", "clear", "--space", "hcother", "--dry-run", "--json"]);
check("omitting the pasted retention option lets the dry-run clear preview succeed",
  retryWithoutRetention.status === 0 && retryWithoutRetention.stderr === ""
    && retryWithoutRetention.envelope?.outcome === "ok"
    && retryWithoutRetention.envelope.result?.kind === "history-clear-preview"
    && retryWithoutRetention.envelope.result.purged === false, shown(retryWithoutRetention));
const pastedOnLimit = run(["history", "limit", "\u2014per-sender=42", "--json"]);
check("history limit still suggests the hyphenated spelling for a pasted retention option",
  pastedOnLimit.status === 1 && pastedOnLimit.stderr === ""
    && pastedOnLimit.envelope?.error?.code === "USAGE_INVALID"
    && pastedOnLimit.envelope.error.remedy === "type the option with hyphens: --per-sender=42", shown(pastedOnLimit));
const pastedDmsOnClear = run(["history", "clear", "\u2014dms", "--dry-run", "--json"]);
check("history clear still suggests the hyphenated spelling for an option it accepts",
  pastedDmsOnClear.status === 1 && pastedDmsOnClear.stderr === ""
    && pastedDmsOnClear.envelope?.error?.code === "USAGE_INVALID"
    && pastedDmsOnClear.envelope.error.remedy === "type the option with hyphens: --dms", shown(pastedDmsOnClear));
const credsWithTypographicDash = run(["history", "clear", "--creds", "\u2014per-sender=42", "--space", "hcother", "--dry-run", "--json"]);
check("a typographic retention word passed as an option value still completes",
  credsWithTypographicDash.status === 0 && credsWithTypographicDash.stderr === ""
    && credsWithTypographicDash.envelope?.outcome === "ok"
    && credsWithTypographicDash.envelope.result?.purged === false, shown(credsWithTypographicDash));

const rootHelp = run(["history", "--help"]);
const forceHelp = rootHelp.stdout.split("\n").find((line) => line.trimStart().startsWith("--force ")) ?? "";
check("history help tells reads and previews to omit --force", rootHelp.status === 0 && forceHelp.includes("Omit it from reads and previews") && !forceHelp.includes("--yes"), shown(rootHelp));

const help = run(["history", "clear", "--help"]);
check("help for history clear lists --yes, --dry-run and its structured outputs", help.status === 0 && help.stdout.includes("--yes") && help.stdout.includes("--dry-run") && help.stdout.includes("Structured output: json, plain"), help.stdout.slice(0, 1600));

const docs = (await readDocument(join(REPO, "docs", "cli-messaging.mdx"))).markdown;
const start = docs.indexOf("\n## history\n");
const section = docs.slice(start, docs.indexOf("\n## ", start + 1));
const clearLine = section.split("\n").find((line) => line.startsWith("cotal history clear")) ?? "";
check("docs: the history synopsis names --yes and --dry-run for clear", clearLine.includes("--yes") && clearLine.includes("--dry-run") && !clearLine.includes("--force"), clearLine);
check("docs: the history flag table has no --force row", !section.includes("| `--force` |"), section.slice(0, 400));
const overrideRow = section.split("\n").find((line) => line.startsWith("|") && line.includes("`--server <url>`"));
check("docs: broker and credential overrides are scoped to history reads and clear", overrideRow !== undefined && overrideRow.includes("`--creds <path>`")
  && overrideRow.includes("Reads and `clear` only"), overrideRow);

// Scripts, examples and other smokes that still pass the removed spelling would be refused at run time.
const REMOVED = [/history clear --force/, /"clear",(?:\s*\.\.\.\w+,)?\s*"--force"/];
const scanned: string[] = [];
const walk = (dir: string): void => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name.startsWith(".")) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path);
    else if (/\.(?:ts|mjs|js|sh)$/.test(entry.name) && path !== import.meta.filename) scanned.push(path);
  }
};
for (const dir of ["examples", "scripts", "bin/smoke", ...readdirSync(join(REPO, "implementations")).map((name) => `implementations/${name}/smoke`)])
  if (existsSync(join(REPO, dir))) walk(join(REPO, dir));
const stale = scanned.filter((path) => REMOVED.some((pattern) => pattern.test(readFileSync(path, "utf8")))).map((path) => path.slice(REPO.length + 1));
check("no script, example or smoke passes the removed history clear --force", scanned.length > 0 && stale.length === 0, stale);

await checkRecordedTls();
finish();
process.exit(process.exitCode ?? 0);
