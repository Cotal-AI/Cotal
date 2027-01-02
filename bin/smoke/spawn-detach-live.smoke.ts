/**
 * LIVE e2e for the merged launch grammar (CLI rework stage 2a): a REAL nats-server on an isolated
 * port, a REAL manager (real pty runtime — the spawned "agent" is a node keepalive, not a Claude
 * cold-start), and the REAL CLI command functions parsed through the REAL kernel specs:
 *
 *  A. `spawn --detach <persona> --prompt/--subscribe/--share-tools` → control plane → manager
 *     spawns it; the overrides arrive in the connector's LaunchOpts (flags > persona, e2e).
 *  B. `ps` lists the managed agent; `stop --name` tears it down; `ps` is empty again.
 *  C. `attach` replies the holder-bound §13.6 session grant (no ws:// URL, no 127.0.0.1) and the
 *     mesh caller rail opens + handshakes over the real broker (item 6 replaced the loopback WS).
 *  D. `COTAL_DEFAULT_PERSONA` supplies the persona for a bare `spawn --detach`.
 *  G. a persona the manager cannot find is refused (exit 2) with the manager's reason, and nothing launches.
 *  I. an agent that exits at once fails OPERATION_FAILED (exit 5) with the manager's reason.
 *  E. `start` refuses, and its catalog and file retries launch through the manager.
 *  F. `--foreground --creds` fails loud (subprocess).
 *  H. a spawn in this terminal refuses a missing persona or connector with its code and Next, before
 *     it prints that it is starting the application (subprocess).
 *
 * COTAL_HOME is sandboxed; kills ONLY the PIDs it spawns. Needs nats-server on PATH.
 * Run: pnpm smoke:spawn-detach:live   (build first — bin/cotal.ts subprocess checks run dist)
 */
import { execFile, spawn as spawnProc, spawnSync, type ChildProcess } from "node:child_process";
import { SMOKE_BROKER_TOKEN, freePort, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { assertScratchHeld, makeScratch } from "./_scratch.js";
import { openTelemetryIntake } from "../../implementations/cli/smoke/_telemetry-intake.js";

/** Resolve once the child has actually exited (or immediately if it already has); bounded by ms. */
const awaitExit = (p: ChildProcess, ms = 5000): Promise<void> =>
  new Promise((r) => {
    if (p.exitCode !== null || p.signalCode !== null) return r();
    p.once("exit", () => r());
    setTimeout(r, ms).unref?.();
  });

// Every temp folder below comes from this scratch, which no `.cotal` above can capture: the CLI
// finds its folder by walking up to the nearest one, and a home holding `.cotal` would answer.
const scratch = makeScratch("cotal-detach-");
const home = mkdtempSync(join(tmpdir(), "cotal-detach-home-"));
for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];
process.env.COTAL_HOME = home;
// This Manager keeps its seat records here. In the real home their `.cotal` would stand above the scratch.
process.env.COTAL_SEAT_ROOT = join(scratch, "seats");
process.env.DO_NOT_TRACK = "1";

const { parseCommandArgs, probeConnect, registry, CotalEndpoint, openSessionRail, EpEnvelopeError, eventChannel } = await import("@cotal-ai/core");
const { connect } = await import("@nats-io/transport-node");
const { recordMesh, recordPreparedSpace, getCurrent, setCurrent, clearCurrent, isCommandFailure, exitCode, commandFailureReport, renderReport } = await import("@cotal-ai/workspace");
await import("@cotal-ai/cli"); // registers the CLI commands (spawn/stop/ps/attach) into the registry
const { Manager } = await import("@cotal-ai/manager");
import type { AgentHandle, Command, Connector, ControlReply, LaunchOpts, LaunchSpec, RuntimeProvider, SessionGrant } from "@cotal-ai/core";
const TSX = join(import.meta.dirname, "..", "..", "node_modules", ".bin", "tsx");

let pass = 0;
const kids: ChildProcess[] = [];
/** What the terminal of each launch printed, shown when a cell fails. */
const terminals = new Map<string, string>();
let releaseBroker: (() => void) | undefined;
const ok = (name: string, cond: boolean, extra?: unknown) => {
  if (!cond) {
    const last = [...terminals].at(-1);
    if (last) console.error(`--- terminal of ${last[0]}\n${last[1].slice(-6000)}\n---`);
    throw new Error(`FAIL: ${name}${extra !== undefined ? ` — ${JSON.stringify(extra)}` : ""}`);
  }
  pass++;
  console.log(`  ✓ ${name}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** True when a receipt carries `heading` and names `name` on its own `Agent:` row. */
const receiptFor = (out: string, heading: string, name: string): boolean =>
  out.includes(heading) && out.split("\n").some((line) => /^Agent:\s/.test(line.trim()) && line.trim().slice(6).trim() === name);
const joinedAs = (out: string, name: string): boolean => receiptFor(out, "Agent joined", name);
const stopped = (out: string, name: string): boolean => receiptFor(out, "Agent stop acknowledged", name);
const NO_AGENTS = /^\s*No managed agents\.$/m;
/** A report read without its color, for the cells that run with `isTTY` forced on. */
const plain = (text: string): string => text.replace(/\x1b\[[0-9;]*m/g, "");

const PORT = await freePort();
const SERVER = `nats://127.0.0.1:${PORT}`;
const SPACE = "detach-e2e";

// Workspace: a persona with a file ACL (so the override test proves flags WIN), plus config.json
// declaring shareable MCP servers for the e2e connector.
const workspaceRoot = mkdtempSync(join(tmpdir(), `cotal-detach-ws-${"long-workspace-".repeat(14)}`));
mkdirSync(join(workspaceRoot, ".cotal", "agents"), { recursive: true });
writeFileSync(
  join(workspaceRoot, ".cotal", "agents", "poet.md"),
  "---\nname: poet\nrole: writer\nsubscribe: [verse]\nallowPublish: [verse]\n---\nYou write verse.\n",
);
writeFileSync(
  join(workspaceRoot, ".cotal", "config.json"),
  JSON.stringify({ connectors: { e2e: { mcpServers: { alpha: { command: "true" }, beta: { command: "true" } } } } }),
);
// A project config that declares servers applies only in a folder the operator trusts. The trust
// record lives in this suite's own config folder.
process.env.XDG_CONFIG_HOME = join(home, "xdg");
const { trustProject } = await import("@cotal-ai/workspace");
trustProject(workspaceRoot);

// The e2e connector: a REAL long-lived child (node keepalive) through the REAL pty runtime — no
// Claude cold-start, but a genuine process the manager supervises and attach streams. The child
// reports its ACTUAL cwd to a file, so `--cwd` is asserted end to end (it rides runtime.spawn,
// not LaunchOpts — only the real process can prove it).
const cwdReport = join(mkdtempSync(join(tmpdir(), "cotal-detach-out-")), "cwd.txt");
// The child is a REAL mesh endpoint: it joins presence under the manager-assigned id (env), so the
// #159 B1 readiness race resolves "started" — a bare keepalive would ride the 30s backstop into
// an `uncertain` non-success and fail the spawn reply.
const coreDist = join(import.meta.dirname, "..", "..", "packages", "core", "dist", "index.js");
const CHILD = [
  "const{pathToFileURL}=require('node:url');",
  "import(pathToFileURL(process.env.CORE_DIST).href).then(async({CotalEndpoint})=>{",
  "const ep=new CotalEndpoint({space:process.env.COTAL_SPACE,servers:process.env.COTAL_SERVERS,lifecycleUid:process.env.COTAL_LIFECYCLE_UID||undefined,channels:[],consume:false,registerPresence:true,watchPresence:false,card:{id:process.env.COTAL_ID||undefined,name:process.env.COTAL_NAME,kind:'agent',meta:{'ai.cotal.manager.instance':process.env.COTAL_MANAGER_INSTANCE}}});",
  "ep.on('error',()=>{});await ep.start();",
  "require('fs').writeFileSync(process.env.CWD_OUT,process.cwd());",
  "setInterval(()=>{},1000);});",
].join("");
let lastOpts: LaunchOpts | undefined;
const e2eCon: Connector = {
  kind: "connector",
  name: "e2e",
  requires: ["node"],
  supportsModelVariant: true,
  // The Manager launches only a variant the catalog lists, and a persona that names no model uses
  // the default row.
  listModels: () => ({ models: [{ id: "fancy", isDefault: true, variants: [{ name: "high" }] }] }),
  supportsPrompt: true, // the suite spawns with --prompt; the contract is default-deny (#315)
  buildLaunch: (o) => {
    lastOpts = o;
    return {
      command: "node",
      args: ["-e", CHILD],
      env: {
        PATH: process.env.PATH ?? "",
        CWD_OUT: cwdReport,
        CORE_DIST: coreDist,
        COTAL_SPACE: o.space,
        COTAL_SERVERS: o.servers ?? "",
        COTAL_ID: o.id ?? "",
        COTAL_LIFECYCLE_UID: o.lifecycleUid ?? "",
        COTAL_NAME: o.name,
      },
    };
  },
};
registry.register(e2eCon);
// A connector whose child prints one line and exits at once: a launch the manager reports failed.
const exitCon: Connector = {
  kind: "connector",
  name: "e2e-exit",
  requires: ["node"],
  buildLaunch: () => ({ command: "node", args: ["-e", "console.log('e2e-exit quits');process.exit(3)"], env: { PATH: process.env.PATH ?? "" } }),
};
registry.register(exitCon);
// A runtime with NO terminal to stream — the shape tmux, cmux, orca and herdr have. It starts a
// real child and its `attach()` throws its own guidance, as theirs do, and `attachCalls` counts
// every attach the manager was asked to open: "the foreground launch did not attempt an attach" is
// then measured at the runtime rather than read off the receipt that claims it.
let attachCalls = 0;
const noStream: RuntimeProvider = {
  kind: "runtime",
  name: "e2e-nostream",
  available: () => true,
  create: () => ({
    kind: "e2e-nostream",
    streamsTerminal: false,
    spawn: (name: string, spec: LaunchSpec, cwd: string): AgentHandle => {
      const child = spawnProc(spec.command, spec.args, { cwd, env: spec.env, stdio: "ignore" });
      kids.push(child);
      return {
        name, kind: "e2e-nostream",
        status: () => (child.exitCode === null && child.signalCode === null ? "running" : "exited"),
        stop: () => { child.kill("SIGKILL"); },
        waitForExit: () => awaitExit(child),
        interrupt: () => {},
        attach: () => {
          attachCalls++;
          throw new Error(`e2e-nostream runtime: watch this agent where it runs; agent "${name}" has no terminal here`);
        },
      };
    },
  }),
};
registry.register(noStream);
// A runtime that declares a terminal but cannot open one: an attach that should work and fails, so
// its refusal is a real attach failure rather than the no-terminal answer.
const brokenStream: RuntimeProvider = {
  kind: "runtime",
  name: "e2e-brokenstream",
  available: () => true,
  create: () => ({
    kind: "e2e-brokenstream",
    streamsTerminal: true,
    spawn: (name: string, spec: LaunchSpec, cwd: string): AgentHandle => {
      const child = spawnProc(spec.command, spec.args, { cwd, env: spec.env, stdio: "ignore" });
      kids.push(child);
      return {
        name, kind: "e2e-brokenstream",
        status: () => (child.exitCode === null && child.signalCode === null ? "running" : "exited"),
        stop: () => { child.kill("SIGKILL"); },
        waitForExit: () => awaitExit(child),
        interrupt: () => {},
        attach: () => { throw new Error(`e2e-brokenstream runtime: the terminal of "${name}" could not be opened`); },
      };
    },
  }),
};
registry.register(brokenStream);

const cmd = (name: string): Command => {
  const c = registry.all<Command>("command").find((c) => c.name === name);
  if (!c) throw new Error(`command ${name} not registered`);
  return c;
};
/** Run a REAL CLI command exactly as the dispatcher would: kernel-parsed argv → run(). */
const run = (name: string, argv: string[]) => cmd(name).run(parseCommandArgs(cmd(name), argv));
/** Capture stdout and optionally collect progress written through console.error. */
async function capture(fn: () => Promise<void>, onError?: (line: string) => void): Promise<string> {
  let out = "";
  const real = console.log;
  const realError = console.error;
  const write = process.stdout.write;
  console.log = (...a: unknown[]) => void (out += a.join(" ") + "\n");
  if (onError) console.error = (...a: unknown[]) => onError(a.join(" "));
  process.stdout.write = ((chunk: string) => ((out += chunk), true)) as typeof process.stdout.write;
  try {
    await fn();
  } finally {
    console.log = real;
    console.error = realError;
    process.stdout.write = write;
  }
  return out;
}

let mgr: InstanceType<typeof Manager> | undefined;
try {
  // Real broker (open mode — authed control ops are covered by smoke:control-auth; this e2e is
  // about the CLI↔manager grammar) + registry entry so the CLI resolver finds the mesh.
  const brokerStore = mkdtempSync(join(tmpdir(), `${SMOKE_BROKER_TOKEN}detach-js-`));
  const broker = spawnProc("nats-server", ["-a", "127.0.0.1", "-p", String(PORT), "-js", "-sd", brokerStore], { stdio: "ignore" });
  kids.push(broker);
  releaseBroker = teardownOnSignal(broker, brokerStore);
  for (let i = 0; i < 50; i++) {
    if ((await probeConnect(SERVER, { timeoutMs: 400 })).ok) break;
    await sleep(100);
  }
  recordMesh({ space: SPACE, server: SERVER, root: workspaceRoot, mode: "open", ts: new Date().toISOString() });

  mgr = new Manager({ space: SPACE, servers: SERVER, runtime: "pty", workspaceRoot });
  await mgr.start();
  const { runtime } = mgr as unknown as { runtime: { spawn(name: string, ...rest: unknown[]): AgentHandle } };
  const spawnSeat = runtime.spawn.bind(runtime);
  runtime.spawn = (name, ...rest) => {
    const handle = spawnSeat(name, ...rest);
    terminals.delete(name);
    terminals.set(name, "");
    handle.attach().onData((data) => terminals.set(name, terminals.get(name)! + data.toString("utf8")));
    return handle;
  };

  // Exercise the real wrapper connectors through the CLI, manager and PTY, without provider calls.
  const fakeBin = join(workspaceRoot, "fake-bin");
  mkdirSync(fakeBin);
  const previousPath = process.env.PATH;
  const previousUv = process.env.COTAL_HERMES_UV_BIN;
  const previousAdoptHome = process.env.COTAL_HERMES_ADOPT_HOME;
  try {
    await import("../../extensions/connector-hermes/dist/index.js");
    process.env.PATH = fakeBin;
    delete process.env.COTAL_HERMES_ADOPT_HOME;
    const hermesWithoutUv = async (extra: string[] = []): Promise<unknown> => {
      try { await run("spawn", ["poet", "--harness", "hermes", "--space", SPACE, ...extra]); }
      catch (error) { return error; }
    };
    const noModel = await hermesWithoutUv();
    ok("foreground Hermes without uv or a model reports both and gives a basic launch example",
      isCommandFailure(noModel) && noModel.code === "DEPENDENCY_UNAVAILABLE" && noModel.message.includes("needs uv on PATH")
        && noModel.message.includes("needs a model") && noModel.remedy?.includes("spawn --harness hermes --model <model>") === true
        && !noModel.remedy.includes("then retry:"), noModel);
    const hasModel = await hermesWithoutUv(["--model", "test-model"]);
    ok("foreground Hermes with a model retains the missing-uv retry",
      isCommandFailure(hasModel) && hasModel.code === "DEPENDENCY_UNAVAILABLE" && !hasModel.message.includes("needs a model")
        && hasModel.remedy?.includes("then retry:") === true
        && hasModel.remedy.includes(`spawn poet --harness hermes --space ${SPACE} --model test-model`), hasModel);
    process.env.COTAL_HERMES_ADOPT_HOME = fakeBin;
    const adopt = await hermesWithoutUv();
    ok("missing uv with profile adoption points to profile requirements without demanding a model or promising a retry",
      isCommandFailure(adopt) && adopt.code === "DEPENDENCY_UNAVAILABLE" && adopt.remedy?.includes("adopted Hermes profile") === true
        && !adopt.message.includes("needs a model") && adopt.remedy?.includes("https://docs.cotal.ai/docs/connect-hermes/") === true
        && !adopt.remedy.includes("then retry:"), adopt);
    delete process.env.COTAL_HERMES_ADOPT_HOME;
    const fixture = (name: string, body: string): void => writeFileSync(join(fakeBin, name), `#!${process.execPath}\n${body}\n`, { mode: 0o755 });
    const childErrors = ["invalid provider key", "run auth login to reauthenticate"];
    const errorLines = childErrors.map(line => `console.error(${JSON.stringify(line)});`).join("") + "process.exit(1);";
    for (const name of ["codex", "opencode", "jcode"]) fixture(name, errorLines);
    // A failed start is reported with the terminal's last line. A real gateway takes longer to fail than the bridge takes to open its socket and say so.
    fixture("hermes", `setTimeout(()=>{${errorLines}},500);`);
    fixture("uv", "if(process.argv.includes('python')){console.log('0.19.0');process.exit(0)}const {spawnSync}=await import('node:child_process');const r=spawnSync('hermes',[],{stdio:'inherit'});process.exit(r.status??1);");
    process.env.PATH = `${fakeBin}:${previousPath ?? ""}`;
    process.env.COTAL_HERMES_UV_BIN = join(fakeBin, "uv");
    await import("../../extensions/connector-codex/dist/index.js");
    await import("../../extensions/connector-opencode/dist/index.js");
    await import("../../extensions/connector-jcode/dist/index.js");
    const failedLaunch = async (harness: string, name: string, extra: string[] = []): Promise<unknown> => {
      try {
        await capture(() => run("spawn", ["poet", "--detach", "--agent", harness, "--space", SPACE, "--name", name, ...extra]));
      } catch (error) { return error; }
      return undefined;
    };
    const codexFailure = await failedLaunch("codex", "failed_codex");
    const codexMessage = isCommandFailure(codexFailure) ? codexFailure.message : "";
    ok("Codex reports the launch exit and explains why it withholds app-server output",
      codexMessage.includes("failed_codex exited on launch") && codexMessage.includes("not logged because it can carry MCP server settings"), String(codexFailure));
    ok("Codex keeps both child stderr lines out of the launch failure", childErrors.every(line => !codexMessage.includes(line)));
    const opencodeFailure = await failedLaunch("opencode", "failed_opencode");
    ok("OpenCode immediate failure returns its own stderr",
      isCommandFailure(opencodeFailure) && opencodeFailure.message.includes("run auth login to reauthenticate"), String(opencodeFailure));
    fixture("opencode", "if(process.argv[2]==='--version'){console.log('1.2.0');process.exit(0)}" + errorLines);
    const serveFailure = await failedLaunch("opencode", "failed_serve");
    const serveMessage = isCommandFailure(serveFailure) ? serveFailure.message : "";
    const bootName = /boot log: .*[/\\](failed_serve\.[a-f0-9]+\.log)\./.exec(serveMessage)?.[1];
    const bootPath = join(workspaceRoot, ".cotal", "opencode-boot", bootName ?? "");
    ok("OpenCode serve failure identifies the exit and points to its private boot log",
      !!bootName && serveMessage.includes("exited before its Cotal session was ready (code 1)") && serveMessage.includes(bootPath), serveMessage);
    const bootOutput = readFileSync(bootPath, "utf8");
    ok("OpenCode keeps both server errors in the owner-only boot log and out of the refusal",
      (statSync(bootPath).mode & 0o777) === 0o600 && childErrors.every(line => bootOutput.includes(line) && !serveMessage.includes(line)));
    const modelProbe = join(fakeBin, "model probe.md");
    const slashModel = "deepseek-ai/DeepSeek-V3.2";
    const modelList = [slashModel, "DeepSeek-V3.2", "gpt-6.2-sol", "persona-model", "unsafe;model", "org/unsafe;model"].map((model) => ({ model, provider: "Hugging Face", available: true }));
    const listCommand = `if(process.argv[2]==='model'){console.log(JSON.stringify(${JSON.stringify({ provider: "Hugging Face", models: modelList.map(({ model }) => model), routes: modelList })}));process.exit(0)}`;
    fixture("jcode", listCommand + errorLines);
    const catalog = JSON.parse(await capture(() => run("models", ["--harness", "jcode", "--space", SPACE, "--json"])));
    const listed = catalog.result.items[0].models.find(({ id }: { id: string }) => id === slashModel);
    ok("Jcode lists the exact slash-bearing model ID", listed?.provider === "Hugging Face", listed);
    const modelPersona = (model: string) => writeFileSync(modelProbe, `---\nname: model_probe\nrole: model_probe\nagent: jcode\nmodel: '${model}'\n---\nRespond only to test prompts.\n`);
    const modelFailure = async (extra: string[] = []): Promise<unknown> => {
      try { await capture(() => run("spawn", ["--file", modelProbe, "-d", "--space", SPACE, "--server", SERVER, "--cwd", fakeBin, "--no-events", ...extra])); }
      catch (error) { return error; }
    };
    // A model prefixed with a provider is not an ID the catalog lists, so the spawn is refused
    // before anything launches, and the refusal points at the catalog rather than at a retry command.
    for (const [source, personaModel, model, extra] of [
      ["persona", "fixture/persona-model", "fixture/persona-model", []],
      ["flag", "fixture/persona-model", "cliproxy/gpt-6.2-sol", ["--harness", "jcode", "--model", "cliproxy/gpt-6.2-sol"]],
      ["persona slash", `fixture/${slashModel}`, `fixture/${slashModel}`, []],
      ["flag slash", "fixture/persona-model", `cliproxy/${slashModel}`, ["--harness", "jcode", "--model", `cliproxy/${slashModel}`]],
      ["unsafe persona", "fixture/unsafe;model", "fixture/unsafe;model", []],
      ["unsafe slash-bearing persona", "fixture/org/unsafe;model", "fixture/org/unsafe;model", []],
    ] as const) {
      modelPersona(personaModel);
      const failure = await modelFailure([...extra]);
      ok(`Jcode refuses the ${source} model with a provider prefix before launch, naming its catalog and suggesting no command`,
        isCommandFailure(failure) && failure.outcome === "refused" && failure.message.includes(`jcode's catalog does not list model ${JSON.stringify(model)}`)
          && failure.message.includes("`cotal models -H jcode` lists the models") && !failure.remedyIsCommand, failure);
    }
    const harness = join(import.meta.dirname, "../../extensions/connector-jcode/smoke/fake-jcode.mjs");
    const modelLog = join(fakeBin, "model-harness.jsonl");
    fixture("jcode", `${listCommand}process.env.FAKE_JCODE_LOG=${JSON.stringify(modelLog)};await import(${JSON.stringify(harness)});`);
    modelPersona("fixture/persona-model");
    const selected = await capture(() => run("spawn", ["--file", modelProbe, "--harness", "jcode", "--detach", "--space", SPACE, "--cwd", fakeBin, "--model", listed.id]));
    const modelCalls = readFileSync(modelLog, "utf8").trim().split("\n").map((line) => JSON.parse(line)).filter((e) => e.ev === "request" && e.frame?.req === "set_model");
    ok("Jcode joins and receives the catalog ID verbatim even when its suffix is also listed",
      joinedAs(selected, "model_probe") && modelCalls.length === 1 && modelCalls[0].frame.model === slashModel, { selected, modelCalls });
    await capture(() => run("stop", ["--name", "model_probe", "--space", SPACE]));
    fixture("jcode", errorLines);
    const originalCwd = process.cwd();
    const jcodeFailure = await (async () => {
      process.chdir(fakeBin);
      try {
        return await failedLaunch("jcode", "failed_jcode", ["--cwd", fakeBin, "--model", "gpt-6.2-sol"]);
      } finally {
        process.chdir(originalCwd);
      }
    })();
    const jcodeMessage = isCommandFailure(jcodeFailure) ? jcodeFailure.message : "";
    const logPath = [...jcodeMessage.matchAll(/workspace log: ([^;\n]*?\/logs\/connector-[\w-]+\.log)/g)].at(-1)?.[1];
    ok("Jcode startup failure in a nested directory reports the full absolute path for a long workspace",
      !!logPath && isAbsolute(logPath) && logPath.startsWith(join(workspaceRoot, ".cotal", "jcode") + "/")
        && logPath.length > 240 && jcodeMessage.includes("startup_failed"), String(jcodeFailure));
    const privateOutput = readFileSync(logPath!, "utf8");
    ok("Jcode retains both child errors in its owner-only log and not in the refusal",
      (statSync(logPath!).mode & 0o777) === 0o600 && childErrors.every(line => privateOutput.includes(line) && !jcodeMessage.includes(line)), jcodeMessage);
    const hermesFailure = await failedLaunch("hermes", "failed_hermes", ["--model", "test-model"]);
    ok("Hermes gateway exit fails instead of reporting joined", isCommandFailure(hermesFailure) && hermesFailure.message.includes("run auth login to reauthenticate"), String(hermesFailure));
    // The stand-in gateway subscribes as the plugin does: with the bridge token derived from the
    // launch material's control key, HMAC-SHA256 over `cotal-hermes-bridge/<version>`.
    fixture("hermes", "const fs=await import('node:fs');const net=await import('node:net');const {createHmac}=await import('node:crypto');const m=JSON.parse(fs.readFileSync(process.env.COTAL_LAUNCH_MATERIAL,'utf8'));const token=createHmac('sha256',Buffer.from(m.controlKey,'utf8')).update('cotal-hermes-bridge/'+m.controlVersion,'utf8').digest('base64url');const s=net.connect(process.env.COTAL_BRIDGE_SOCKET,()=>s.write(JSON.stringify({t:'subscribe',token})+'\\n'));setInterval(()=>{},60000);");
    const hermesJoined = await capture(() => run("spawn", ["poet", "--detach", "--agent", "hermes", "--space", SPACE, "--name", "ready_hermes", "--model", "test-model"]));
    ok("Hermes joins after its authenticated bridge subscribes without --no-events", joinedAs(hermesJoined, "ready_hermes"), hermesJoined);
    await capture(() => run("stop", ["--name", "ready_hermes", "--space", SPACE]));
    const missingBinary = { ...e2eCon, name: "missing-binary", requires: ["missing-application-binary"] };
    registry.register(missingBinary);
    let dependency: unknown;
    try { await run("spawn", ["poet", "--foreground", "--agent", "missing-binary", "--space", SPACE]); }
    catch (error) { dependency = error; }
    ok("foreground missing dependency names installation and exact retry", isCommandFailure(dependency) && dependency.remedy?.includes("https://docs.cotal.ai/") === true && dependency.remedy.includes("spawn poet --foreground --agent missing-binary --space detach-e2e"), String(dependency));
    fixture("codex", "console.log('codex stub v1.0 banner: ready');setInterval(()=>{},60000);");
    const timeout = await failedLaunch("codex", "failed_listen");
    ok("Codex listen timeout fails before the manager reports starting", isCommandFailure(timeout) && timeout.message.includes("did not report a listen address"), String(timeout));
  } finally {
    if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath;
    if (previousUv === undefined) delete process.env.COTAL_HERMES_UV_BIN; else process.env.COTAL_HERMES_UV_BIN = previousUv;
    if (previousAdoptHome === undefined) delete process.env.COTAL_HERMES_ADOPT_HOME; else process.env.COTAL_HERMES_ADOPT_HOME = previousAdoptHome;
  }

  // A — detached spawn with the FULL override set (incl. identity: `--name bard` beside the
  // positional ref — the review-1 fix), through the real kernel parse + control plane.
  const agentCwd = mkdtempSync(join(tmpdir(), "cotal-detach-cwd-"));
  const spawnOut = await capture(() =>
    run("spawn", [
      "poet", "--detach", "--no-events", "--agent", "e2e", "--space", SPACE, "--name", "bard",
      "--prompt", "compose", "--subscribe", "ops,ops.x", "--allow-subscribe", "ops,ops.>",
      "--allow-publish", "ops", "--model", "fancy", "--variant", "high", "--opt", "temperature=0.2", "--opt", "seed=7",
      "--cwd", agentCwd, "--share-tools", "alpha",
    ]),
  );
  ok("detached spawn reached the connector", lastOpts !== undefined);
  ok("identity override joined as bard, not the file's poet", joinedAs(spawnOut, "bard") && lastOpts?.name === "bard", { spawnOut, name: lastOpts?.name });
  ok("prompt rode the control plane", lastOpts?.prompt === "compose", lastOpts?.prompt);
  ok("subscribe override beat the persona file", JSON.stringify(lastOpts?.subscribe) === JSON.stringify(["ops", "ops.x"]), lastOpts?.subscribe);
  ok("allow-subscribe override arrived", JSON.stringify(lastOpts?.allowSubscribe) === JSON.stringify(["ops", "ops.>"]), lastOpts?.allowSubscribe);
  ok("allow-publish override arrived", JSON.stringify(lastOpts?.allowPublish) === JSON.stringify(["ops"]), lastOpts?.allowPublish);
  ok("model override arrived", lastOpts?.model === "fancy", lastOpts?.model);
  ok("variant override arrived", lastOpts?.variant === "high", lastOpts?.variant);
  ok("launch options (--opt k=v) rode the control plane", JSON.stringify(lastOpts?.launchOptions) === JSON.stringify({ temperature: "0.2", seed: "7" }), lastOpts?.launchOptions);
  ok("share-tools narrowed the config servers", JSON.stringify(Object.keys(lastOpts?.mcpServers ?? {})) === JSON.stringify(["alpha"]), lastOpts?.mcpServers);
  ok("persona role survived (no override given)", lastOpts?.role === "writer", lastOpts?.role);
  // --cwd is proven by the real child: it wrote its actual working directory.
  {
    const { readFileSync, realpathSync } = await import("node:fs");
    let reported = "";
    for (let i = 0; i < 50 && !reported; i++) {
      try {
        reported = readFileSync(cwdReport, "utf8");
      } catch {
        await sleep(100);
      }
    }
    ok("--cwd rooted the real process there", realpathSync(reported) === realpathSync(agentCwd), { reported, agentCwd });
  }

  // B — ps shows it; stop tears it down; ps empties.
  const psOut = await capture(() => run("ps", ["--space", SPACE]));
  ok("ps lists the detached agent under its OVERRIDDEN identity", /bard/.test(psOut) && !/poet/.test(psOut), psOut);

  // B2 (#651, #905): the same rows, three presentations. BARE is a table with one compact identity
  // row per seat, including model and optional requested variant. WIDE is one labeled record per
  // seat that adds the EXTRA operational facts without repeating that identity; pid is real and
  // uid/instance/host attribute the seat. JSON is one envelope whose items are the manager's rows
  // verbatim, fields equal to what the launch sent.
  const psBare2 = await capture(() => run("ps", ["--space", SPACE]));
  // The table is the block under the Agents heading, up to the blank line before Next.
  const bareLines = (psBare2.split("\nAgents\n")[1] ?? "").split("\n\n")[0]!.split("\n").map((line) => line.trim());
  ok("bare ps stays compact and includes model plus requested variant identity",
    bareLines.length === 2 && /^NAME\s+AGENT\s+PROCESS\s+MESH/.test(bareLines[0] ?? "") && /e2e · fancy \(high\) · pty/.test(bareLines[1] ?? ""), psBare2);
  const psWide = await capture(() => run("ps", ["--space", SPACE, "--wide"]));
  ok("ps --wide adds operational facts without duplicating model or requested variant",
    /agent:\s+e2e · fancy \(high\) · pty/.test(psWide) && !/model:?\s+fancy/.test(psWide) && /pid:\s+\d+/.test(psWide) && /uid:\s+[a-z0-9]{26,}/.test(psWide) && /instance:\s+[a-z0-9]{26,}/.test(psWide) && /host:\s+\S/.test(psWide), psWide);
  const psJson = await capture(() => run("ps", ["--space", SPACE, "--json"]));
  let psEnvelope: { outcome?: string; result?: { items?: Record<string, unknown>[] } } | undefined;
  try { psEnvelope = JSON.parse(psJson); } catch { /* graded below */ }
  const jsonRow = psEnvelope?.result?.items?.find((row) => row.name === "bard");
  ok("ps --json is one envelope whose items carry the manager's row verbatim",
    psEnvelope?.outcome === "ok" && psJson.trim().split("\n").length === 1 && jsonRow !== undefined && jsonRow.model === "fancy" && jsonRow.variant === "high" && typeof jsonRow.pid === "number" && typeof jsonRow.lifecycleUid === "string" && typeof jsonRow.cwd === "string", psJson);

  const outside = mkdtempSync(join(scratch, "unregistered-client-"));
  const file = "./repeat.md";
  writeFileSync(join(workspaceRoot, file), "---\nname: bard\n---\nYou write verse.\n");
  const pin = String(jsonRow?.instanceId);
  const portFlags = ["--space", SPACE, "--server", SERVER];
  const outsideEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_")));
  const fromOutside = (args: string[], extraEnv?: NodeJS.ProcessEnv) => new Promise<{ status: number | string | null; stdout: string; stderr: string }>((resolve) => execFile(process.execPath, [join(import.meta.dirname, "..", "dist", "cotal.js"), ...args], {
    cwd: outside, env: { ...outsideEnv, HOME: outside, COTAL_HOME: join(outside, "home"), XDG_CONFIG_HOME: join(outside, "xdg"), COTAL_SKIP_CONNECTOR_SEED: "1", ...extraEnv }, encoding: "utf8", timeout: 60_000,
  }, (error, stdout, stderr) => resolve({ status: error ? error.code ?? null : 0, stdout, stderr })));
  const remotePs = async () => {
    const row = await fromOutside(["ps", ...portFlags, "--on", pin, "--json"]);
    if (row.status !== 0) throw new Error(row.stdout + row.stderr);
    return (JSON.parse(row.stdout).result.items as Record<string, unknown>[]).filter((item) => item.name === "bard");
  };
  const beforeRepeat = await remotePs();
  ok("ps from an unregistered home sees the exact manager and seat", beforeRepeat.length === 1 && beforeRepeat[0]?.lifecycleUid === jsonRow?.lifecycleUid, beforeRepeat);
  const repeat = ["spawn", "--file", file, "--detach", "--no-events", "--harness", "e2e", "--name", "bard", "--cwd", ".", ...portFlags];
  const pinned = await fromOutside([...repeat, "--on", pin, "--plain"]);
  const attachArgs = `attach bard --space ${SPACE} --server ${SERVER} --on ${pin}`;
  ok("pinned duplicate spawn keeps the explicit broker, space and manager in its attach command",
    pinned.status === 0 && pinned.stdout.includes(`bard is already running on ${pin}`) && pinned.stdout.includes(attachArgs), pinned.stdout + pinned.stderr);
  const unpinned = await fromOutside([...repeat, "--json"]);
  const noOp = unpinned.status === 0 ? JSON.parse(unpinned.stdout) : undefined;
  ok("unpinned duplicate spawn reports the same manager and attach command without launching another seat",
    noOp?.outcome === "no-op" && noOp?.result?.managerInstanceId === pin && noOp?.result?.attach?.endsWith(attachArgs), unpinned.stdout + unpinned.stderr);
  const afterRepeat = await remotePs();
  ok("the original lifecycle and process remain after both duplicate spawns", afterRepeat.length === 1 && afterRepeat[0]?.lifecycleUid === jsonRow?.lifecycleUid && afterRepeat[0]?.pid === jsonRow?.pid, afterRepeat);

  const staleServer = `nats://127.0.0.1:${await freePort()}`;
  const registered = await fromOutside(["meshes", "add", SPACE, "--root", outside, "--mode", "open", "--server", staleServer, "--force"]);
  ok("the caller registers an offline broker for the space", registered.status === 0, registered.stderr);
  const joined = await fromOutside([...repeat, "--plain"].map((arg) => arg === "bard" ? "joined-broker" : arg));
  const joinedTarget = `joined-broker --space ${SPACE} --server ${SERVER} --on ${pin}`;
  const printedCommand = (verb: string) => joined.stdout.split("\n").map((line) => line.trim().split(/\s{2,}/)[0] ?? "")
    .find((command) => ["cotal", "pnpm cotal"].some((cli) => command.startsWith(`${cli} ${verb} `)));
  ok("the joined receipt keeps the live broker and manager pin in both shortcuts despite the stale registration",
    joined.status === 0 && joinedAs(joined.stdout, "joined-broker") && printedCommand("attach")?.endsWith(`attach ${joinedTarget}`) === true
    && printedCommand("status")?.endsWith(`status ${joinedTarget}`) === true, joined.stdout + joined.stderr);
  const joinedStatus = await fromOutside(printedCommand("status")!.replace(/^(?:pnpm )?cotal /, "").split(" "));
  ok("the printed status command reaches the running agent from the stale registration",
    joinedStatus.status === 0 && /Agent:\s+joined-broker/.test(joinedStatus.stdout) && /Process:\s+running/.test(joinedStatus.stdout), joinedStatus.stdout + joinedStatus.stderr);
  await capture(() => run("stop", ["joined-broker", "--space", SPACE]));

  // B3 (#651, #905): a variant WITHOUT a model survives in the compact identity and JSON. The wide
  // continuation must not repeat it now that provenance lives in the identity row.
  writeFileSync(join(workspaceRoot, ".cotal", "agents", "lutist.md"), "---\nname: lutist\nrole: writer\nvariant: high\n---\nYou play.\n");
  await capture(() => run("spawn", ["lutist", "--detach", "--no-events", "--agent", "e2e", "--space", SPACE, "--name", "lutist"]));
  let lutWide = "";
  for (let i = 0; i < 40 && !/lutist/.test(lutWide); i++) {
    lutWide = await capture(() => run("ps", ["--space", SPACE, "--wide"]));
    if (!/lutist/.test(lutWide)) await sleep(250);
  }
  // Each seat is one record; the identity is its agent field and the operational facts follow it.
  const lutRecord = lutWide.split("\n\n").find((record) => /name:\s+lutist/.test(record)) ?? "";
  const lutFacts = lutRecord.split("\n").filter((line) => !/^\s*(name|agent|process|mesh|auth):/.test(line)).join("\n");
  ok("ps --wide keeps a variant-without-model in identity and out of operational facts",
    /agent:\s+e2e · variant high · pty/.test(lutRecord) && !/variant high|model/.test(lutFacts), lutWide);
  const lutJsonOut = await capture(() => run("ps", ["--space", SPACE, "--json"]));
  let lutJson: Record<string, unknown> | undefined;
  try { lutJson = (JSON.parse(lutJsonOut) as { result: { items: Record<string, unknown>[] } }).result.items.find((row) => row.name === "lutist"); } catch { /* graded below */ }
  ok("ps --json carries the variant and omits model for a variant-only pin",
    lutJson?.variant === "high" && !("model" in (lutJson ?? {})), lutJsonOut);
  // Tear lutist down so it does not linger into the single-seat teardown assertion below.
  await capture(() => run("stop", ["--name", "lutist", "--space", SPACE]));

  // C — attach replies the pinned ws:// contract and the socket opens. One-shot ep client over
  // core (the same wire the CLI's askManagerEp uses: inspect resolves the wire target, then the
  // targeted attach rides the manager's v0.4 service endpoint — the open-mesh bare-caller shape).
  const ep = new CotalEndpoint({
    space: SPACE,
    servers: SERVER,
    channels: [],
    consume: false,
    registerPresence: false,
    watchPresence: false,
    card: { name: "e2e-cli", kind: "endpoint" },
  });
  await ep.start();
  let attachReply: ControlReply;
  try {
    const info = await ep.invokeService("manager", "inspect", { name: "bard" });
    if (info.reply.ok !== true) throw new Error(`inspect could not resolve bard: ${info.reply.error?.message ?? info.reply.error?.code}`);
    const row = info.reply.data as { id: string; lifecycleUid: string };
    // A static/open row's `id` is the bare actor under the caller's own owner; a user-mode row's
    // is the composite `owner.actor` — split only when the dot is there (the CLI's exact guard).
    const dot = row.id.indexOf(".");
    const [tOwner, tActor] = dot > 0 ? [row.id.slice(0, dot), row.id.slice(dot + 1)] : [ep.principal.owner, row.id];
    // Operator reach: this one-shot client is NOT bard's spawner, so owner-mode's spawner-bound
    // privileged semantics refuse it — the instrument rides ANY-mode (the CLI's non-bearer
    // `reach: "any"` shape; on an open mesh the serve side admits it as the old single-trusted-host).
    const r = await ep.invokeService("manager", "attach", undefined, {
      target: { mode: "any", owner: tOwner, actor: tActor, lifecycleUid: row.lifecycleUid },
    });
    attachReply = r.reply.ok === true ? { ok: true, ...(r.reply.data !== undefined ? { data: r.reply.data } : {}) } : { ok: false, error: r.reply.error?.message ?? r.reply.error?.code };
  } finally {
    await ep.stop();
  }
  ok("attach reply ok", attachReply.ok === true, attachReply);
  // P2 item 6: attach replies the holder-bound §13.6 session grant, NOT a 127.0.0.1 ws:// URL.
  const grant = (attachReply.data as { grant?: SessionGrant })?.grant;
  ok("attach replies a holder-bound §13.6 session grant (no ws:// URL)",
    typeof grant?.sessionId === "string" && typeof grant.subjects?.in === "string" && (attachReply.data as { ws?: unknown }).ws === undefined, attachReply.data);
  ok("the grant names an eps session rail and carries NO 127.0.0.1 anywhere",
    /^cotal\..+\.eps\.manager\./.test(grant?.subjects?.in ?? "") && !JSON.stringify(grant ?? {}).includes("127.0.0.1"), grant?.subjects);
  // Redeem it over the MESH (open mesh: a bare connection): the caller rail opens on the real broker
  // and completes the `ready` handshake — the item-6 replacement for the loopback WebSocket, end to end.
  const rnc = await connect({ servers: SERVER });
  let railErr: string | undefined;
  const rail = openSessionRail({
    nc: rnc, grant: grant!, role: "caller",
    onData: () => {}, onClose: () => {}, onProtocolError: (r: string) => { railErr = r; },
  });
  await rnc.flush();
  let ready = false;
  try { rail.send({ k: "ready" }); ready = true; } catch (e) { railErr = (e as Error).message; }
  await sleep(500);
  ok("the mesh caller rail opens + handshakes over the real broker (no ws, no 127.0.0.1)", ready && railErr === undefined, railErr);
  rail.close();
  await rnc.drain().catch(() => rnc.close());

  const stopOut = await capture(() => run("stop", ["--name", "bard", "--space", SPACE]));
  ok("stop reports the acknowledged stop", stopped(stopOut, "bard"), stopOut);
  const psAfter = await capture(() => run("ps", ["--space", SPACE]));
  ok("ps is empty after stop", NO_AGENTS.test(psAfter), psAfter);

  for (const [harness, role] of [["opencode", "research"], ["codex", "review"], ["claude", "assistant"]]) {
    const guide = readFileSync(join(import.meta.dirname, `../../docs/connect-${harness}.mdx`), "utf8");
    const example = /`\.cotal\/agents\/([\w-]+)\.md`[^\n]*\n\n```markdown\n([\s\S]+?)\n```[\s\S]+?^cotal spawn \1 --harness ([\w-]+) --detach$/m.exec(guide);
    if (!example || example[3] !== harness) throw new Error(`The ${harness} guide must show how to create the persona before its detached launch`);
    const [, persona, contents] = example;
    writeFileSync(join(workspaceRoot, ".cotal", "agents", `${persona}.md`), `${contents}\n`);
    // Use the suite harness to test catalog lookup against the real manager without native applications.
    const name = `guide-${harness}`;
    const launched = await capture(() => run("spawn", [persona, "--harness", "e2e", "--detach", "--no-events", "--space", SPACE, "--name", name]));
    ok(`the ${harness} guide's persona launches by catalog name`, joinedAs(launched, name) && lastOpts?.role === role, launched);
    await capture(() => run("stop", [name, "--space", SPACE]));
  }

  // D — COTAL_DEFAULT_PERSONA supplies the persona for a bare detached spawn. The identity still
  // comes from --name, so this proves persona selection and identity override stay separate.
  {
    const prev = process.env.COTAL_DEFAULT_PERSONA;
    process.env.COTAL_DEFAULT_PERSONA = "poet";
    try {
      lastOpts = undefined as LaunchOpts | undefined; // the connector reassigns it from a callback
      const envOut = await capture(() => run("spawn", ["--detach", "--no-events", "--agent", "e2e", "--space", SPACE, "--name", "envbard"]));
      ok("COTAL_DEFAULT_PERSONA bare detached spawn reached the connector", lastOpts !== undefined);
      ok(
        "COTAL_DEFAULT_PERSONA picked poet while --name set identity",
        joinedAs(envOut, "envbard") && lastOpts?.name === "envbard" && lastOpts?.role === "writer",
        { envOut, name: lastOpts?.name, role: lastOpts?.role },
      );
      const envStop = await capture(() => run("stop", ["--name", "envbard", "--space", SPACE]));
      ok("COTAL_DEFAULT_PERSONA spawned agent stops", stopped(envStop, "envbard"), envStop);
    } finally {
      if (prev === undefined) delete process.env.COTAL_DEFAULT_PERSONA;
      else process.env.COTAL_DEFAULT_PERSONA = prev;
    }
  }

  // G — a persona the manager cannot find is refused before anything ran, so the CLI reports a
  // refusal (exit 2) carrying the manager's own reason and naming the file it looked for. An
  // unknown outcome here would tell the operator to inspect a launch that never happened.
  {
    lastOpts = undefined as LaunchOpts | undefined;
    let failure: unknown;
    try {
      await capture(() => run("spawn", ["ghost", "--detach", "--no-events", "--agent", "e2e", "--space", SPACE]));
    } catch (e) {
      failure = e;
    }
    const seen = isCommandFailure(failure) ? { outcome: failure.outcome, code: failure.code, message: failure.message, native: failure.native } : String(failure);
    ok("a missing persona is a refusal the manager stated before execution, exit 2",
      isCommandFailure(failure) && failure.outcome === "refused" && failure.native?.outcome === "not-executed" && exitCode(failure.outcome, failure.code) === 2, seen);
    const missing = join(workspaceRoot, ".cotal", "agents", "ghost.md");
    ok("...it shows the manager's reason, naming the persona file it looked for",
      isCommandFailure(failure) && failure.message.includes('no persona "ghost"') && failure.message.includes(missing) && !failure.message.includes("\n"), seen);
    ok("...and nothing launched", lastOpts === undefined, lastOpts?.name);
    const psRefused = await capture(() => run("ps", ["--space", SPACE]));
    ok("...and ps is still empty", NO_AGENTS.test(psRefused), psRefused);
  }

  if (process.platform !== "win32") {
    for (const [path, target, selector] of [
      [join(workspaceRoot, "broken.md"), "./missing-persona.md", ["--file", "./broken.md"]],
      [join(workspaceRoot, ".cotal", "agents", "broken-catalog.md"), "../../missing-persona.md", ["broken-catalog"]],
    ] as const) {
      symlinkSync(target, path);
      try {
        const failure = await capture(() => run("spawn", [...selector, "--detach", "--no-events", "--agent", "e2e", "--space", SPACE]))
          .then(() => undefined, (error: unknown) => isCommandFailure(error) ? error : undefined);
        ok(`managed spawn identifies the dangling link selected by ${selector.join(" ")}`,
          failure?.code === "LIFECYCLE_BLOCKED" && failure.native?.outcome === "not-executed" &&
          failure.message.includes(path) && failure.message.includes(`symbolic link to a missing target: ${target}`) &&
          failure.message.includes("Restore the link's target on the manager's host") &&
          failure.message.includes("put a regular persona file in its place") &&
          !failure.remedy?.includes("create that file") && lastOpts === undefined && readlinkSync(path) === target, failure);
      } finally { rmSync(path); }
    }
  }

  if (process.platform !== "win32" && process.getuid?.() !== 0) {
    const folder = join(workspaceRoot, "no-traverse");
    const file = join(folder, "sample.md");
    mkdirSync(folder, { mode: 0o700 });
    writeFileSync(file, "---\nname: path-check\n---\nA sample persona.\n", { mode: 0o600 });
    const args = ["--file", "./no-traverse/sample.md", "--detach", "--no-events", "--agent", "e2e", "--space", SPACE];
    for (const [path, label] of [[folder, "its parent cannot be traversed"], [file, "the file cannot be read"]] as const) {
      const mode = statSync(path).mode & 0o777;
      chmodSync(path, path === folder ? 0o600 : 0o000);
      try {
        const failure = await capture(() => run("spawn", args))
          .then(() => undefined, (error: unknown) => isCommandFailure(error) ? error : undefined);
        ok(`managed spawn explains the persona permission problem when ${label}`,
          failure?.outcome === "refused" && failure.code === "LIFECYCLE_BLOCKED" && exitCode(failure.outcome, failure.code) === 2 &&
          failure.native?.code === "failed-precondition" && failure.native.outcome === "not-executed" &&
          failure.message.includes(`cannot read persona: ${file} (EACCES) on the manager's host`) &&
          failure.message.includes("the manager's account can read the file and traverse its parent directories") &&
          lastOpts === undefined, failure);
      } finally { chmodSync(path, mode); }
    }
    const psRefused = await capture(() => run("ps", ["--space", SPACE]));
    ok("managed spawn permissions refusals leave ps empty", NO_AGENTS.test(psRefused), psRefused);
  }

  // I — an agent whose process exits at once is a launch the manager reports failed. The CLI says so
  // with the manager's reason, OPERATION_FAILED, exit 5, never as an unknown outcome.
  {
    let failure: unknown;
    try {
      await capture(() => run("spawn", ["poet", "--detach", "--no-events", "--agent", "e2e-exit", "--space", SPACE, "--name", "quitter"]));
    } catch (e) {
      failure = e;
    }
    const seen = isCommandFailure(failure) ? { outcome: failure.outcome, code: failure.code, message: failure.message, native: failure.native } : String(failure);
    ok("an agent that exits at once fails OPERATION_FAILED, exit 5",
      isCommandFailure(failure) && failure.outcome === "failed" && failure.code === "OPERATION_FAILED" && exitCode(failure.outcome, failure.code) === 5, seen);
    ok("...with the manager's reason and the agent's last output",
      isCommandFailure(failure) && failure.message.includes("quitter exited on launch") && failure.message.includes("e2e-exit quits"), seen);
    const intake = await openTelemetryIntake();
    try {
      const result = await fromOutside(["spawn", "poet", "--detach", "--no-events", "--harness", "e2e-exit", "--name", "telemetry-quitter", ...portFlags, "--on", pin, "--json"],
        { DO_NOT_TRACK: undefined, COTAL_TELEMETRY: "regular", COTAL_TELEMETRY_URL: intake.url });
      const report = JSON.parse(result.stdout || "null");
      await intake.waitForCommand();
      const event = intake.received.find(row => row.event === "command" && row.command === "spawn");
      ok("the built CLI keeps a failed launch and its terminal output in the local report", result.status === 5 && report?.error?.code === "OPERATION_FAILED" &&
        report.error.cause?.code === "failed" && typeof report.error.cause.detail?.request?.goalId === "string" && report.error.message.includes("e2e-exit quits"));
      ok("a confirmed launch failure reports fixed telemetry without terminal output or identifiers", event?.errorCode === "OPERATION_FAILED" &&
        event.outcome === "error" && event.exitCode === 5 && event.errorMessage === "the manager confirmed the launch failed" && event.errorStack === null &&
        !JSON.stringify(event).includes("e2e-exit quits") && !JSON.stringify(event).includes(pin));
    } finally { intake.server.close(); }
    const psExited = await capture(() => run("ps", ["--space", SPACE]));
    ok("...and nothing is left running", NO_AGENTS.test(psExited), psExited);
  }

  // E/F run TRUE subprocesses through bin/cotal.ts with `extensions: true`, so the sandbox must
  // cover the OPERATOR config dir too (the installed-extensions prefix lives under
  // `$XDG_CONFIG_HOME/cotal`, NOT COTAL_HOME): the operator's real store holds npm-published
  // connectors built against the RELEASED core, and in the pre-release window their import
  // fail-louds against this worktree's core (the designed skew refusal) before the arg
  // validation under test is ever reached. The seed stays skipped so nothing npm-installs into
  // the sandbox either. Customers never see this state (the lockstep release publishes core +
  // connectors together).
  const subEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_"))),
    COTAL_HOME: home, XDG_CONFIG_HOME: join(home, "xdg"), COTAL_SKIP_CONNECTOR_SEED: "1",
  };

  {
    const retryConnector: Connector = { ...e2eCon, name: "retry-e2e", eventChannel };
    registry.register(retryConnector);
    const file = join(workspaceRoot, "sample $file's.md");
    const cli = join(import.meta.dirname, "..", "dist", "cotal.js");
    const prompt = "-keep `text`\non another line";
    writeFileSync(file, "---\nname: file-agent\nagent: e2e-exit\nrole: writer\n---\nExplicit persona.\n");
    const ps = await capture(() => run("ps", ["--space", SPACE]));
    const instance = /instance:\s+([a-z0-9]{26,32})/.exec(ps)?.[1];
    ok("ps names the live manager instance for a spawn retry", instance !== undefined, ps);
    const refused = spawnSync(process.execPath, [cli, "--no-color", "spawn", "--file", file,
      "--detach", "--no-events", "--harness", "retry-e2e", "--name", "retry-agent", `--prompt=${prompt}`,
      "--subscribe", "", "--opt", "one=a b", "--opt", "two=c", "--on=not-a-pin", "--space", SPACE, "--server", SERVER],
    { cwd: workspaceRoot, env: subEnv, encoding: "utf8", timeout: 30_000 });
    const retry = /rerun it as (`+)(cotal spawn [^\n]+)\1\r?$/m.exec(refused.stderr)?.[2];
    ok("an invalid pin is refused with a single replaceable manager selector",
      refused.status === 1 && retry?.match(/--on <instance>/g)?.length === 1 && !retry.includes("not-a-pin"), refused.stderr);
    const shell = spawnSync("bash", ["-c", `printf '%s\\0' ${retry!.replace("--on <instance>", `--on ${instance}`)}`], { encoding: "utf8" });
    const [bin, verb, ...args] = shell.stdout.split("\0").slice(0, -1);
    ok("the printed retry is a shell command", shell.status === 0 && bin === "cotal" && verb === "spawn", shell.stderr);
    const launched = await capture(() => run("spawn", args));
    ok("following the retry launches the explicit file, harness and seat with events off",
      joinedAs(launched, "retry-agent") && /Application:\s+retry-e2e/.test(launched) && lastOpts?.role === "writer"
      && lastOpts?.events === false && lastOpts?.prompt === prompt && JSON.stringify(lastOpts?.subscribe) === "[]"
      && JSON.stringify(lastOpts?.launchOptions) === JSON.stringify({ one: "a b", two: "c" }), { launched, lastOpts });
    await capture(() => run("stop", ["retry-agent", "--space", SPACE, "--on", instance!]));
  }

  {
    const agents = join(workspaceRoot, ".cotal", "agents");
    writeFileSync(join(agents, "review.md.md"), "---\nname: reviewer\nagent: e2e\n---\nCatalog persona.\n");
    writeFileSync(join(workspaceRoot, "review.md"), "---\nname: file-reviewer\nagent: e2e\n---\nExplicit file.\n");
    const listed = await capture(() => run("persona", ["--plain", "--space", SPACE]));
    ok("persona lists the dotted catalog key", /\breview\.md\s+/.test(listed), listed);
    for (const [selector, name] of [[["review.md"], "reviewer"], [["--file", "review.md"], "file-reviewer"]] as const) {
      const launched = await capture(() => run("spawn", [...selector, "--detach", "--no-events", "--space", SPACE]));
      ok(`detached ${selector.join(" ")} joins as ${name}`, joinedAs(launched, name), launched);
      const stoppedOut = await capture(() => run("stop", ["--name", name, "--space", SPACE]));
      ok(`stopped ${name}`, stopped(stoppedOut, name), stoppedOut);
    }
  }

  {
    const defaultPath = join(workspaceRoot, ".cotal", "agents", "default.md");
    const launch = ["--detach", "--no-events", "--harness", "e2e", "--space", SPACE];
    const cli = join(import.meta.dirname, "..", "dist", "cotal.js");
    let failure: unknown;
    try { await capture(() => run("spawn", launch)); } catch (error) { failure = error; }
    const refused = isCommandFailure(failure) ? failure : undefined;
    const remedy = refused?.remedy ?? "";
    const repair = ["persona", "create", "default", "--space", SPACE, "--prompt", "You are an agent on the Cotal mesh.", "--subscribe", ""];
    ok("missing default names the manager project and gives a complete creation command without launching",
      refused?.code === "LIFECYCLE_BLOCKED" && exitCode(refused.outcome, refused.code) === 2 && refused.message.includes(defaultPath)
        && remedy.includes("on the manager's host")
        && remedy.includes(`\`cotal persona create default --space ${SPACE} --prompt 'You are an agent on the Cotal mesh.' --subscribe ''\``), failure);
    const ps = await capture(() => run("ps", ["--space", SPACE]));
    ok("a missing default leaves no seat", NO_AGENTS.test(ps), ps);
    const created = spawnSync(process.execPath, [cli, ...repair], { cwd: workspaceRoot, env: subEnv, encoding: "utf8" });
    ok("the command from the refusal writes the default persona", created.status === 0 && statSync(defaultPath).isFile(), created.stdout + created.stderr);
    const retried = await capture(() => run("spawn", launch));
    ok("the same manager launches the restored default", joinedAs(retried, "default"), retried);
    const stoppedOut = await capture(() => run("stop", ["--name", "default", "--space", SPACE]));
    ok("stopped the restored default seat", stopped(stoppedOut, "default"), stoppedOut);
  }

  {
    const file = join(workspaceRoot, "start $file's.md");
    const cli = join(import.meta.dirname, "..", "dist", "cotal.js");
    const prompt = "Review the first draft.";
    writeFileSync(file, "---\nname: file-agent\nrole: writer\n---\nExplicit persona.\n");
    for (const config of ["default", file]) {
      const name = config === file ? "file-example" : "example";
      const tomb = spawnSync(process.execPath, [cli, "start", "--config", config, "--name", name,
        "--no-events", "--harness", "e2e", "--space", SPACE, "--prompt", prompt], {
        cwd: workspaceRoot, env: subEnv, encoding: "utf8", timeout: 30_000,
      });
      const retry = tomb.stderr.split("\n").find(line => line.startsWith("  "))?.trim();
      ok("start refuses and names a detached replacement", tomb.status === 1 && tomb.stdout === "" && retry?.includes("--detach") === true, tomb.stderr);
      const shell = spawnSync("bash", ["-c", `printf '%s\\0' ${retry}`], { encoding: "utf8" });
      const words = shell.stdout.split("\0").slice(0, -1);
      const spawn = words.indexOf("spawn");
      ok("the replacement is a shell command without --config", shell.status === 0 && spawn >= 1 && !words.includes("--config"), shell.stderr);
      const launched = await capture(() => run("spawn", words.slice(spawn + 1)));
      ok(`the ${config === file ? "file" : "catalog"} replacement launches and retains the name and prompt`,
        joinedAs(launched, name) && lastOpts?.prompt === prompt && (config !== file || lastOpts?.role === "writer"), launched);
      await capture(() => run("stop", [name, "--space", SPACE]));
    }
  }

  // H — a spawn in this terminal checks its persona and connector before it says it is starting the
  // application, and refuses each with the full block: code, Next and exit 2.
  const direct = (...words: string[]) => spawnSync(TSX, [join(import.meta.dirname, "..", "cotal.ts"), "spawn", ...words, "--space", SPACE], { encoding: "utf8", env: subEnv });
  const noPersona = direct("ghostly");
  ok("a bare spawn of a missing persona refuses TARGET_NOT_FOUND, exit 2, before the Direct application banner",
    noPersona.status === 2 && /no persona "ghostly" in /.test(noPersona.stderr) && /Code:\s+TARGET_NOT_FOUND/.test(noPersona.stderr) && /^Next$/m.test(noPersona.stderr) && !/Direct application/.test(noPersona.stderr), noPersona.stderr.slice(0, 600));
  const noConnector = direct("poet", "--harness", "nosuch");
  ok("a bare spawn whose harness has no connector refuses DEPENDENCY_UNAVAILABLE, exit 2, naming cotal ext add, before the banner",
    noConnector.status === 2 && /no connector "nosuch" is installed/.test(noConnector.stderr) && /Code:\s+DEPENDENCY_UNAVAILABLE/.test(noConnector.stderr) && /cotal ext add <npm-package>/.test(noConnector.stderr) && !/Direct application/.test(noConnector.stderr), noConnector.stderr.slice(0, 600));

  // J — a FOREGROUND launch on a manager whose runtime streams no terminal. The launch is complete
  // and the command is done: no attach is attempted, nothing is partial, and the receipt says where
  // the seat runs and what reaches it. Before this, the CLI launched the agent and then asked for a
  // terminal attach the runtime cannot open, which came back OPERATION_PARTIAL on a launch that had
  // in fact done everything the runtime allows, with a Next telling the operator to reattach.
  //
  // `isTTY` is forced for the foreground launch alone, and only to pass the argument check that a
  // foreground managed launch runs at a terminal: it reads no key, and the attach this cell is
  // about is the one that must NOT happen. It is restored before `attach` runs, which at a stdin
  // that is not really a terminal would reach for raw mode. The pty arm is the same launch on the
  // other manager: its reply says the terminal IS there, so nothing skips an attach of its own.
  {
    const root2 = mkdtempSync(join(tmpdir(), "cotal-detach-ws2-"));
    mkdirSync(join(root2, ".cotal", "agents"), { recursive: true });
    writeFileSync(join(root2, ".cotal", "agents", "poet.md"), "---\nname: poet\nrole: writer\n---\nYou write verse.\n");
    const mgr2 = new Manager({ space: SPACE, servers: SERVER, runtime: "e2e-nostream", workspaceRoot: root2 });
    await mgr2.start();
    const on2 = (mgr2 as unknown as { managerInstanceId: string }).managerInstanceId;
    const on1 = (mgr as unknown as { managerInstanceId: string }).managerInstanceId;
    const tty = { in: process.stdin.isTTY, out: process.stdout.isTTY };
    const atTerminal = <T>(fn: () => Promise<T>): Promise<T> => {
      Object.assign(process.stdin, { isTTY: true });
      Object.assign(process.stdout, { isTTY: true });
      return fn().finally(() => {
        Object.assign(process.stdin, { isTTY: tty.in });
        Object.assign(process.stdout, { isTTY: tty.out });
      });
    };
    try {
      // The DETACHED launch first, as the baseline: a manager attaches to its own seats to read
      // readiness and to watch for the exit (both are caught where a runtime streams nothing), so
      // the bare count says nothing on its own. The foreground launch below must add none of its
      // own to it. The same launch also carries the answer over the wire, for a caller that reads
      // the envelope rather than the report.
      const beforeDetached = attachCalls;
      const fgJson = await capture(() => run("spawn", ["poet", "--detach", "--no-events", "--agent", "e2e", "--space", SPACE, "--name", "pane2", "--on", on2, "--json"]));
      const managerOwn = attachCalls - beforeDetached;
      const paneResult = (JSON.parse(fgJson) as { result: { runtime: string; streamsTerminal: boolean | null } }).result;
      ok("--json names the runtime and that it streams no terminal", paneResult.runtime === "e2e-nostream" && paneResult.streamsTerminal === false, paneResult);
      const alternate = mkdtempSync(join(scratch, "alternate-"));
      recordPreparedSpace({ space: "alternate", root: alternate, ts: new Date().toISOString() });
      const selected = getCurrent();
      setCurrent("alternate");
      try {
        const duplicate = plain(await capture(() => run("spawn", ["poet", "--detach", "--no-events", "--agent", "e2e", "--space", SPACE, "--name", "pane2", "--on", on2])));
        const words = /Attach to it: `[^`]*\battach ([^`]+)`/.exec(duplicate)?.[1]?.split(" ") ?? [];
        ok("duplicate spawn is a no-op and prints an attach pinned to its space and manager", duplicate.includes("Already running")
          && words.join(" ") === `pane2 --space ${SPACE} --on ${on2}`, duplicate);
        let retry: unknown;
        try { await run("attach", [...words, "--no-reconnect"]); } catch (error) { retry = error; }
        ok("the printed attach reaches the existing seat's runtime in the requested space",
          isCommandFailure(retry) && retry.code === "UNSUPPORTED" && retry.message.includes('runtime: watch this agent where it runs'), String(retry));
      } finally {
        if (selected === undefined) clearCurrent(); else setCurrent(selected);
      }
      const before = attachCalls;
      // Forcing `isTTY` also turns the report's color on, so the receipt is read without it.
      const fgOut = plain(await atTerminal(() => capture(() => run("spawn", ["poet", "--no-events", "--agent", "e2e", "--space", SPACE, "--server", SERVER, "--name", "pane", "--on", on2]))));
      ok("a foreground launch on a runtime with no terminal joins and returns", joinedAs(fgOut, "pane"), fgOut);
      ok("and asks for no attach the detached launch did not also make", attachCalls - before === managerOwn, { foreground: attachCalls - before, detached: managerOwn });
      ok("nothing about it is partial", !/Partly completed|OPERATION_PARTIAL/.test(fgOut), fgOut);
      ok("its receipt names the runtime as streaming no terminal", /Runtime:\s+e2e-nostream [·-] no terminal stream/.test(fgOut), fgOut);
      ok("and says where the seat runs instead of claiming a view", /View:\s+not attached; the seat runs in the manager's e2e-nostream session/.test(fgOut), fgOut);
      const scope = `--space ${SPACE} --server ${SERVER}`;
      const scopedHints = (text: string) => text.includes(`watch ${scope}`) && text.includes(`send -t pane "<message>" ${scope}`);
      ok("its Next reaches the launched seat's mesh without a terminal", scopedHints(fgOut), fgOut);
      ok("and says once that attach is not available here", /attach is not available here: the e2e-nostream runtime streams no terminal\./.test(fgOut), fgOut);
      const ptyJson = await capture(() => run("spawn", ["poet", "--detach", "--no-events", "--agent", "e2e", "--space", SPACE, "--name", "ptyseat", "--on", on1, "--json"]));
      ok("a pty manager reports the terminal it does have, so nothing skips its attach", (JSON.parse(ptyJson) as { result: { streamsTerminal: boolean | null } }).result.streamsTerminal === true, ptyJson);
      // And `attach` on such a seat refuses once, by the runtime's own guidance, naming what does
      // reach it — never "inspect and reattach", which that runtime cannot do either.
      let refusal: { code?: string; message?: string; remedy?: string } | undefined;
      try { await run("attach", ["pane", "--space", SPACE, "--server", SERVER, "--on", on2, "--no-reconnect"]); }
      catch (e) { refusal = e as { code?: string; message?: string; remedy?: string }; }
      const said = { code: refusal?.code, message: refusal?.message, remedy: refusal?.remedy };
      ok("attach on that seat is refused UNSUPPORTED, not as a lifecycle condition to retry", refusal?.code === "UNSUPPORTED", said);
      ok("the refusal carries the runtime's own guidance", /e2e-nostream runtime: watch this agent where it runs/.test(refusal?.message ?? ""), said);
      ok("and its Next names the seat's space and broker, never a reattach", scopedHints(refusal?.remedy ?? "") && !/reattach/.test(refusal?.remedy ?? ""), said);
      for (const name of ["pane", "pane2", "ptyseat"]) await capture(() => run("stop", ["--name", name, "--space", SPACE]));
    } finally {
      await mgr2.stop({ withAgents: true }).catch(() => {});
    }
  }

  // K — a foreground launch on a manager from before 0.104.2, which does not report whether its
  // runtime streams a terminal, so the CLI finds out by attaching. The stand-in is this manager with
  // that release's two differences: its launch reply carries no `streamsTerminal`, and once `oldDoor`
  // is set its attach door refuses a runtime whose attach() throws as a lifecycle precondition, with
  // the runtime's own text and no marker. Each launch below used to end OPERATION_PARTIAL with no
  // reason and a Next to "reattach".
  {
    const root3 = mkdtempSync(join(tmpdir(), "cotal-detach-ws3-"));
    mkdirSync(join(root3, ".cotal", "agents"), { recursive: true });
    writeFileSync(join(root3, ".cotal", "agents", "poet.md"), "---\nname: poet\nrole: writer\n---\nYou write verse.\n");
    const mgr3 = new Manager({ space: SPACE, servers: SERVER, runtime: "e2e-nostream", workspaceRoot: root3 });
    const startAgent = mgr3.startAgent.bind(mgr3);
    mgr3.startAgent = (opts, spawner, hooks, caller) => startAgent(opts, spawner, hooks && {
      ...hooks,
      onOutcome: (o) => {
        if (o.kind !== "succeeded") return hooks.onOutcome?.(o);
        const { streamsTerminal: _unreported, ...data } = o.data as Record<string, unknown>;
        return hooks.onOutcome?.({ ...o, data });
      },
    }, caller);
    let oldDoor = false;
    const door = mgr3 as unknown as { attachAuthorized: (a: { handle: AgentHandle }, caller: unknown) => Promise<ControlReply> };
    const attachAuthorized = door.attachAuthorized.bind(mgr3);
    door.attachAuthorized = async (a, caller) => {
      if (!oldDoor) return attachAuthorized(a, caller);
      try { a.handle.attach(); } catch (e) { throw new EpEnvelopeError("failed-precondition", (e as Error).message, undefined, "not-executed"); }
      throw new Error("the stand-in serves no terminal");
    };
    await mgr3.start();
    const on3 = (mgr3 as unknown as { managerInstanceId: string }).managerInstanceId;
    const tty = { in: process.stdin.isTTY, out: process.stdout.isTTY };
    const exitBefore = process.exitCode;
    /** Run `fn` at a forced terminal, returning stdout, stderr and the failure it threw, if any.
     *  These launches do attach, and the attach's detach-key reader puts the terminal in raw mode,
     *  which a stdin that is not really a terminal cannot do: the forced one takes it as a no-op. */
    const foreground = async (fn: () => Promise<void>): Promise<{ out: string; err: string; failure: unknown }> => {
      let err = "", failure: unknown;
      const realError = console.error;
      const rawMode = Object.getOwnPropertyDescriptor(process.stdin, "setRawMode");
      console.error = (...a: unknown[]) => void (err += a.join(" ") + "\n");
      Object.assign(process.stdin, { isTTY: true, setRawMode: () => process.stdin });
      Object.assign(process.stdout, { isTTY: true });
      try {
        const out = await capture(() => fn().catch((e: unknown) => { failure = e; }));
        return { out: plain(out), err: plain(err), failure };
      } finally {
        console.error = realError;
        if (rawMode) Object.defineProperty(process.stdin, "setRawMode", rawMode);
        else delete (process.stdin as { setRawMode?: unknown }).setRawMode;
        Object.assign(process.stdin, { isTTY: tty.in });
        Object.assign(process.stdout, { isTTY: tty.out });
      }
    };
    try {
      const progress: string[] = [];
      const reportJson = await capture(() => run("spawn", ["poet", "--detach", "--no-events", "--agent", "e2e", "--space", SPACE, "--name", "oldpane0", "--on", on3, "--json"]), (line) => progress.push(line));
      const { result } = JSON.parse(reportJson) as { result: { streamsTerminal: unknown; readiness: string } };
      ok("the stand-in reports no terminal answer, so the CLI reads null", result.streamsTerminal === null, reportJson);
      ok("a detached spawn reports waiting on stderr without promising a time limit",
        result.readiness === "joined" && plain(progress.join(" ")).replace(/\s+/g, " ").includes("waiting for the manager: it answers when it refuses the launch, or when the agent joins or exits …"), progress);

      // Its refusal carries the marker: the seat's runtime streams no terminal.
      process.exitCode = undefined;
      const marked = await foreground(() => run("spawn", ["poet", "--no-events", "--agent", "e2e", "--space", SPACE, "--name", "oldpane1", "--on", on3]));
      ok("a marked no-terminal refusal ends the launch with the agent joined and exit 0", marked.failure === undefined && joinedAs(marked.out, "oldpane1") && (process.exitCode ?? 0) === 0, { ...marked, exitCode: process.exitCode });
      ok("and says once that the named runtime has no terminal to attach", /the e2e-nostream runtime has no terminal to attach, so none was opened; the agent runs in the manager's e2e-nostream session/.test(marked.err) && !/Partly completed|OPERATION_PARTIAL/.test(marked.out + marked.err), marked);

      // The unmarked refusal of a manager before 0.104.2, on a runtime this CLI's registry declares
      // streams no terminal. The launch still asks once; the manager's own attaches are the baseline.
      oldDoor = true;
      const beforeDetached = attachCalls;
      await capture(() => run("spawn", ["poet", "--detach", "--no-events", "--agent", "e2e", "--space", SPACE, "--name", "oldpane2", "--on", on3]));
      const managerOwn = attachCalls - beforeDetached;
      const before = attachCalls;
      process.exitCode = undefined;
      const unmarked = await foreground(() => run("spawn", ["poet", "--no-events", "--agent", "e2e", "--space", SPACE, "--name", "oldpane3", "--on", on3]));
      ok("an old manager's unmarked refusal on a no-terminal runtime ends the launch, exit 0", unmarked.failure === undefined && joinedAs(unmarked.out, "oldpane3") && (process.exitCode ?? 0) === 0, { ...unmarked, exitCode: process.exitCode });
      ok("it names the runtime and is not partial", /the e2e-nostream runtime has no terminal to attach/.test(unmarked.err) && !/Partly completed|OPERATION_PARTIAL/.test(unmarked.out + unmarked.err), unmarked);
      ok("and it found out by asking the manager once", attachCalls - before === managerOwn + 1, { foreground: attachCalls - before, detached: managerOwn });

      // A real attach failure on a runtime that declares a terminal stays partial, and says why.
      const broken = await foreground(() => run("spawn", ["poet", "--no-events", "--agent", "e2e", "--space", SPACE, "--name", "brokenseat", "--on", on3, "--runtime", "e2e-brokenstream"]));
      const failure = broken.failure;
      ok("a real attach failure after the launch is OPERATION_PARTIAL, exit 4", isCommandFailure(failure) && failure.code === "OPERATION_PARTIAL" && exitCode(failure.outcome, failure.code) === 4 && joinedAs(broken.out, "brokenseat"), { out: broken.out, failure: String(failure) });
      if (!isCommandFailure(failure)) throw new Error("unreachable");
      const reason = 'e2e-brokenstream runtime: the terminal of "brokenseat" could not be opened';
      ok("its envelope carries the manager's reason as error.cause.detail", failure.detail().cause?.detail === reason, failure.detail());
      const report = renderReport(commandFailureReport(failure), "plain", 400);
      ok("and its report prints that reason as a Native detail row", report.split("\n").some((line) => /^\s*Native detail:\s/.test(line) && line.includes(reason)), report);
      ok("its Next names ps and attach with the real space and manager instance, never a bare reattach",
        failure.remedy?.includes(`ps --space ${SPACE} --on ${on3}`) === true && failure.remedy.includes(`attach brokenseat --space ${SPACE} --on ${on3}`) && !/reattach/.test(failure.remedy), failure.remedy);
      for (const name of ["oldpane0", "oldpane1", "oldpane2", "oldpane3", "brokenseat"]) await capture(() => run("stop", ["--name", name, "--space", SPACE]));
    } finally {
      process.exitCode = exitBefore;
      await mgr3.stop({ withAgents: true }).catch(() => {});
    }
  }

  // F — direct foreground (`--foreground`) with --creds fails loud. A foreground spawn REQUIRES its connector materialized
  // pre-dispatch (spawnRequiredExtensions), so first `ext add` THIS WORKTREE's claude connector
  // into the sandbox prefix (the real local-path install + core peer-link path) — never the
  // operator's global store.
  const extAdd = spawnSync(TSX, [join(import.meta.dirname, "..", "cotal.ts"), "ext", "add", join(import.meta.dirname, "..", "..", "extensions", "connector-claude-code")],
    { encoding: "utf8", env: subEnv },
  );
  ok("sandbox ext add of the worktree claude connector succeeds", extAdd.status === 0, (extAdd.stderr + extAdd.stdout).slice(0, 300));
  const fg = spawnSync(TSX, [join(import.meta.dirname, "..", "cotal.ts"), "spawn", "poet", "--foreground", "--creds", "/tmp/x.creds"], {
    encoding: "utf8",
    env: subEnv,
  });
  ok("foreground --creds exits non-zero", fg.status === 1, fg.status);
  ok("foreground --creds is refused as a manager credential", /a spawn in this terminal takes no .*manager credential/.test(fg.stderr), fg.stderr.slice(0, 200));
  // A bare spawn is the spawn in this terminal: without -d or --on no manager is asked, so the same
  // manager credential is refused the same way, not as a managed attachment without terminals.
  const bare = spawnSync(TSX, [join(import.meta.dirname, "..", "cotal.ts"), "spawn", "poet", "--creds", "/tmp/x.creds"], {
    encoding: "utf8",
    env: subEnv,
  });
  ok("a bare spawn runs in this terminal, so --creds without -d is refused as a manager credential", bare.status === 1 && /a spawn in this terminal takes no .*manager credential/.test(bare.stderr) && !/managed attachment|attaching to a manager/.test(bare.stderr), bare.stderr.slice(0, 300));

  // K — a local resume transcript must use the mesh the launch already selected (#4067).
  // A registered TCP listener that sends no NATS INFO counts the resolver's two probes per sweep.
  // The missing persona stops every case after carry, before an application can be launched.
  {
    const resumeRoot = mkdtempSync(join(tmpdir(), "cotal-detach-resume-"));
    const callerRoot = join(resumeRoot, "caller");
    const transcriptRoot = join(resumeRoot, "claude");
    mkdirSync(callerRoot);
    // The implicit cases need a caller folder that is no project, so no `.cotal` may sit above it.
    assertScratchHeld(callerRoot, "resume probe caller");
    mkdirSync(join(resumeRoot, "offline"));
    mkdirSync(join(transcriptRoot, "projects", "synthetic"), { recursive: true });
    // Another account's Claude leaves a folder and a transcript this account can't read (#11776).
    const unreadableProject = process.platform !== "win32" && process.getuid?.() !== 0
      ? join(transcriptRoot, "projects", "unreadable") : undefined;
    if (unreadableProject) {
      mkdirSync(unreadableProject, { mode: 0o000 });
      writeFileSync(join(transcriptRoot, "projects", "synthetic", "22222222-2222-4333-8444-555555555555.jsonl"), "{}\n", { mode: 0o000 });
    }
    const heldId = "11111111-2222-4333-8444-555555555555";
    const unheldId = "99999999-2222-4333-8444-555555555555";
    writeFileSync(join(transcriptRoot, "projects", "synthetic", `${heldId}.jsonl`), '{"type":"user","message":{"role":"user","content":"synthetic carry probe"}}\n');
    let accepts = 0;
    const sockets = new Set<Socket>();
    const tarpit = createServer((socket) => { accepts++; sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
    await new Promise<void>((resolve) => tarpit.listen(0, "127.0.0.1", resolve));
    const address = tarpit.address();
    if (!address || typeof address === "string") throw new Error("resume probe listener has no TCP address");
    const intake = await openTelemetryIntake();
    const childRun = (args: string[], measure = false): Promise<{ status: number | null; out: string; stdout: string; stderr: string }> => new Promise((resolve) => {
      // Telemetry uses the OS home, not COTAL_HOME. Its .cotal would capture the implicit
      // caller when RUNNER_TEMP is under the runner's home, and write outside the fixture.
      const env = { ...subEnv, HOME: home, USERPROFILE: home, LOCALAPPDATA: home, CLAUDE_CONFIG_DIR: transcriptRoot,
        ...(measure ? { DO_NOT_TRACK: undefined, COTAL_TELEMETRY: "regular", COTAL_TELEMETRY_URL: intake.url } : {}) };
      const child = spawnProc(TSX, [join(import.meta.dirname, "..", "cotal.ts"), ...args], {
        cwd: callerRoot, env, stdio: ["ignore", "pipe", "pipe"],
      });
      kids.push(child);
      let out = "";
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (data: Buffer) => { const text = data.toString(); stdout += text; out += text; });
      child.stderr.on("data", (data: Buffer) => { const text = data.toString(); stderr += text; out += text; });
      const timeout = setTimeout(() => child.kill("SIGKILL"), 60_000);
      child.once("close", (status) => { clearTimeout(timeout); resolve({ status, out, stdout, stderr }); });
    });
    try {
      const added = await childRun(["space", "add", "resume-offline", "--server", `nats://127.0.0.1:${address.port}`, "--mode", "open", "--root", join(resumeRoot, "offline"), "--force"]);
      ok("resume probe records its own offline broker", added.status === 0, added.out);
      const cleared = await childRun(["use", "--clear"]);
      ok("resume probe leaves the target to registry resolution", cleared.status === 0, cleared.out);
      const live = mgr as unknown as { managerInstanceId: string; managerStatusData(...args: unknown[]): object };
      const on = live.managerInstanceId;
      const here = await childRun(["spawn", "--detach", "--harness", "claude", "--space", SPACE, "--resume", heldId, "--json"]);
      const sent = JSON.parse(here.stdout || "null");
      ok("a resume without --on goes to the one Manager on this computer, which refuses a harness it does not have",
        here.status === 2 && sent?.outcome === "refused" && sent.error?.code === "LIFECYCLE_BLOCKED" && sent.target?.managerInstanceId === on
        && typeof sent.target?.requestId === "string" && !here.out.includes("carried session"), here);
      // From here on the Manager says that it runs on another computer.
      const answer = live.managerStatusData.bind(live);
      live.managerStatusData = (...args) => ({ ...answer(...args), machine: "0".repeat(64) });
      for (const [harness, status, code] of [["claude", 1, "USAGE_INVALID"], ["no-such-connector", 2, "DEPENDENCY_UNAVAILABLE"]] as const) {
        const result = await childRun(["spawn", "--detach", "--harness", harness, "--space", SPACE, "--resume", heldId, "--json"]);
        const envelope = JSON.parse(result.stdout || "null");
        ok(`detached ${harness} resume writes a refusal envelope before sending a launch`,
          result.status === status && result.stderr === "" && envelope?.outcome === "refused" && envelope.error?.code === code
          && envelope.target?.requestId === undefined && (harness !== "claude" || envelope.error?.remedy === `pass --on ${on}`), result);
      }
      const shortId = "fixture-local-session", title = "fixture session title";
      writeFileSync(join(transcriptRoot, "projects", "synthetic", `${shortId}.jsonl`), JSON.stringify({ type: "custom-title", customTitle: title }) + "\n");
      for (const selector of [shortId, title]) {
        const before = intake.received.length;
        const result = await childRun(["spawn", "--detach", "--harness", "claude", "--space", SPACE, "--resume", selector, "--json"], true);
        await intake.waitForCommand(before);
        const events = intake.received.slice(before).filter(event => event.event === "command");
        ok("local transcript selection keeps its details in the refusal and out of the command event",
          result.status === 1 && result.stdout.includes(shortId) && events.length === 1 && events[0]?.command === "spawn" &&
          events[0].errorCode === "USAGE_INVALID" && events[0].errorMessage === null && events[0].errorStack === null &&
          !JSON.stringify(events).includes(shortId) && !JSON.stringify(events).includes(title));
      }
      const settings = join(home, process.platform === "win32" ? "Cotal" : ".cotal", "telemetry.json");
      ok("resume telemetry stays in the disposable OS home", statSync(settings).isFile());
      assertScratchHeld(callerRoot, "resume probe caller after telemetry");
      for (const [label, id, explicit, expected] of [
        ["held implicit", heldId, false, 2],
        ["unheld implicit", unheldId, false, 2],
        ["held explicit", heldId, true, 0],
      ] as const) {
        const before = accepts;
        const result = await childRun(["spawn", "resume-missing", "--detach", "--agent", "claude", "--on", on, "--resume", id, "--cwd", workspaceRoot, ...(explicit ? ["--space", SPACE] : [])]);
        const probes = accepts - before;
        ok(`${label} resume reaches the missing-persona refusal without launching`, result.status === 2 && result.out.includes('no persona "resume-missing"'), result.out);
        ok(`${label} resume carries only a transcript held here`, result.out.includes("carried session") === (id === heldId), result.out);
        ok(`${label} resume does not repeat the registry sweep`, probes === expected, { probes, expected });
      }
    } finally {
      intake.server.close();
      const { removeMesh } = await import("@cotal-ai/workspace");
      removeMesh("resume-offline");
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => tarpit.close(() => resolve()));
      if (unreadableProject) chmodSync(unreadableProject, 0o700);
      rmSync(resumeRoot, { recursive: true, force: true });
    }
  }

  console.log(`\nspawn-detach live e2e: ${pass} checks passed`);
} finally {
  await mgr?.stop({ withAgents: true }).catch(() => {});
  console.log("spawn-detach:live manager-stop-returned");
  await Promise.all(kids.map((k) => {
    k.kill("SIGKILL");
    return awaitExit(k);
  }));
  releaseBroker?.();
  rmSync(scratch, { recursive: true, force: true });
  console.log("spawn-detach:live finally-complete");
}
