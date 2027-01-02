/**
 * A seat launches with the PATH its program was found on. The Manager finds a connector's program on
 * the account's application PATH, the service's entries first and then the account's, and a seat
 * started for it must be able to find, by name, what sits beside that program. Each cell drives the
 * Manager's own launch step with a recording runtime and reads the PATH the seat would get.
 *
 *  R1  a launch after the application PATH was read gets the service entries, then the account's;
 *  R2  the same through the resume and the crash recovery launch routes (a wake calls the same
 *      method as R1, sleep-relaunch.ts, so it has no cell of its own);
 *  G1  with no application PATH reader, the seat keeps the launch's own PATH;
 *  G2  after a read that failed, the seat keeps the launch's own PATH, never the earlier read;
 *  G3  a launch whose environment names no PATH gets none;
 *  G4  a name in both a service folder and an account folder resolves to the service folder's file;
 *  L1  a login shell that is slower than a status may be: the status answers, a start of an app that isn't found yet waits for the shell
 *      and gets its PATH, one of an app that is found waits only before the shell's first answer, and a stop ends the wait;
 *  L2  what a slow shell says counts without anybody asking again, and a slow shell that fails gives the launch's own PATH;
 *  A7  a spawn request whose fields, launch options and persona name another PATH and other binaries
 *      launches with the Manager's own: the host fields are the inventory's, never the request's;
 *  H1  while an app is being signed out, no launch route starts an agent of it, and one of another app starts.
 *
 * Run: pnpm smoke:manager-seat-launch-path
 */
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { DEV_OWNER, principalKey, registry, type AgentHandle, type Connector, type LaunchOpts, type LaunchSpec } from "@cotal-ai/core";
import { holdAppStarts, resolveOnPath, trustProject, windowsAgentPath } from "@cotal-ai/workspace";
import { createSuite, skipSuite } from "@cotal-ai/smoke-kit";
import { Manager } from "../src/manager.js";
import type { ApplicationPathRead, ConnectorInventory } from "../src/connector-inventory.js";
import { preservedResumeDeps } from "../src/preserved-resume.js";
import { sessionRecoveryDeps } from "../src/session-recovery.js";

if (process.platform === "win32") skipSuite("the PATH these cells read is the POSIX form");

const { check, finish, passed, failed } = createSuite();

const root = realpathSync(mkdtempSync(join(tmpdir(), "cotal-seat-launch-path-")));
const service = join(root, "service-bin"), account = join(root, "account-bin");
for (const dir of [service, account, join(root, "home"), join(root, "cotal-home"), join(root, "config")]) mkdirSync(dir, { recursive: true, mode: 0o700 });
// The operator trust records live in this suite's own config folder.
Object.assign(process.env, { HOME: join(root, "home"), COTAL_HOME: join(root, "cotal-home"), XDG_CONFIG_HOME: join(root, "config") });
for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_") && key !== "COTAL_HOME") delete process.env[key];
// The Manager process's own PATH is the service's, as a hosted Manager's is.
process.env.PATH = service;

/** A program of the given name in a folder, so a PATH lookup can tell which folder it came from. */
const program = (dir: string, name: string): string => {
  const file = join(dir, name);
  writeFileSync(file, "#!/bin/sh\nexit 0\n");
  chmodSync(file, 0o700);
  return file;
};

type Launch = (manager: Manager, spec: LaunchSpec) => Promise<unknown>;
type Runtime = Parameters<Manager["spawnCustodied"]>[0];

/** A Manager whose launches are recorded instead of run, with the given application PATH reads in order. */
async function managerReading(reads: ApplicationPathRead[] | undefined) {
  const spawned: LaunchSpec[] = [];
  let next = 0;
  const manager = new Manager({
    space: "smoke", workspaceRoot: root, runtime: "pty",
    ...(reads ? { readApplicationPath: async () => reads[Math.min(next++, reads.length - 1)]! } : {}),
  });
  const runtime = {
    kind: "recording",
    spawn: (name: string, spec: LaunchSpec): AgentHandle => {
      spawned.push(spec);
      // The same handle start-overrides.smoke.ts gives a full start: a live, attachable seat that runs nothing.
      const session = { cols: 80, rows: 24, backlog: () => Buffer.alloc(0), onData: () => () => {}, onExit: () => () => {}, write: () => {}, resize: () => {} };
      return { name, kind: "recording", status: () => "running", stop: () => {}, interrupt: () => {}, attach: () => session } as unknown as AgentHandle;
    },
  } as unknown as Runtime;
  const inventory = (manager as unknown as { parts: { connectorInventory: ConnectorInventory } }).parts.connectorInventory;
  // The launch step re-reads the application PATH just before a spawn (seat-start.ts); this is that read.
  const read = async (): Promise<void> => { await inventory.refreshConnectors(undefined, false, true); };
  return { manager, runtime, spawned, read, inventory };
}

const spec = (env: Record<string, string>): LaunchSpec => ({ command: join(account, "proof-app"), args: [], env });
const pathOf = (launched: LaunchSpec | undefined): string[] | undefined => launched?.env?.PATH?.split(delimiter);

/** The Manager's own launch step, and the two launch routes that reach it through their own deps. */
const routes: Array<[string, (m: Manager, runtime: Runtime) => Launch]> = [
  ["a fresh launch", (_m, runtime) => (m, s) => (m as unknown as { spawnCustodied(...a: Parameters<Manager["spawnCustodied"]>): Promise<AgentHandle> }).spawnCustodied(runtime, "proof", s, root, undefined, "proof")],
  ["a resume", (m, runtime) => (_m, s) => preservedResumeDeps(m).spawnCustodied(runtime, "proof", s, root, undefined, "proof")],
  ["a crash recovery", (m, runtime) => (_m, s) => sessionRecoveryDeps(m).spawnCustodied(runtime, "proof", s, root, undefined, "proof")],
];

try {
  {
    const installed = "C:\\Users\\owner\\AppData\\Local\\Cotal";
    const manager = { installed, node: `${installed}\\daemon\\mr\\0123456789abcdef01234567` };
    const accountNode = "C:\\Tools\\Node";
    const system = "C:\\Windows\\System32";
    const realpath = (dir: string) => dir === "C:\\CotalAlias" ? installed : dir;
    check("a seat without an account Node gets the Manager's copy, and the app's folder in no spelling",
      windowsAgentPath(`${installed};${system};C:\\CotalAlias;"${installed.toUpperCase()}\\"`, manager, realpath) === `${system};${manager.node}`);
    check("the account's Node stays before the Manager's copy, also when the service listed both Cotal folders first",
      windowsAgentPath(`${installed};${manager.node};${system};${accountNode}`, manager, realpath) === `${system};${accountNode};${manager.node}`);
    check("a path without the app's folder, and a Manager the service doesn't host, change nothing",
      windowsAgentPath(`${system};${accountNode}`, manager, realpath) === `${system};${accountNode}` && windowsAgentPath(`${installed};${system}`, undefined, realpath) === `${installed};${system}`);
  }
  program(account, "proof-app");
  for (const [label, route] of routes) {
    const { manager, runtime, spawned, read } = await managerReading([{ path: account }]);
    await read();
    await route(manager, runtime)(manager, spec({ PATH: service, HOME: join(root, "home") }));
    check(`${label === "a fresh launch" ? "R1" : "R2"}: ${label} after the application PATH was read gets the service entries, then the account's`,
      JSON.stringify(pathOf(spawned[0])) === JSON.stringify([service, account]), { path: pathOf(spawned[0]) });
  }

  for (const [label, route] of routes) {
    const { manager, runtime, spawned } = await managerReading(undefined), launch = () => route(manager, runtime)(manager, spec({ PATH: service })).then(() => "started", (error: Error) => error.message);
    const other = holdAppStarts("another-app"), beside = await launch();
    other();
    const release = holdAppStarts("proof"), refused = await launch();
    release();
    check(`H1: ${label} of an app that is being signed out is refused, before and after it another starts`,
      beside === "started" && /^proof is being signed out on this computer/.test(refused) && await launch() === "started" && spawned.length === 2, { beside, refused, spawned: spawned.length });
  }

  for (const key of ["Path", "PATH"]) {
    const { manager, runtime, spawned, read } = await managerReading([{ path: account }]);
    await read();
    await routes[0]![1](manager, runtime)(manager, { ...spec({ [key]: service }), ...(key === "Path" ? { headless: true as const } : {}) });
    const env = spawned[0]?.env ?? {};
    check(`the ${key} seat gets the refreshed path under its existing key`,
      env[key] === [service, account].join(delimiter) && Object.keys(env).filter(name => name.toLowerCase() === "path").join() === key,
      { env });
  }

  {
    const { manager, runtime, spawned } = await managerReading(undefined);
    await routes[0]![1](manager, runtime)(manager, spec({ PATH: service }));
    check("G1: with no application PATH reader, the seat keeps the launch's own PATH",
      JSON.stringify(pathOf(spawned[0])) === JSON.stringify([service]), { path: pathOf(spawned[0]) });
  }

  {
    const { manager, runtime, spawned, read } = await managerReading([{ path: account }, { unavailableReason: "the read failed" }]);
    await read();
    await read();
    await routes[0]![1](manager, runtime)(manager, spec({ PATH: service }));
    check("G2: after a read that failed, the seat keeps the launch's own PATH, never the earlier read",
      JSON.stringify(pathOf(spawned[0])) === JSON.stringify([service]), { path: pathOf(spawned[0]) });
  }

  {
    const { manager, runtime, spawned, read } = await managerReading([{ path: account }]);
    await read();
    await routes[0]![1](manager, runtime)(manager, spec({ HOME: join(root, "home") }));
    check("G3: a launch whose environment names no PATH gets none", spawned[0] !== undefined && !("PATH" in (spawned[0].env ?? {})), { env: spawned[0]?.env });
  }

  {
    const inService = program(service, "proof-both");
    program(account, "proof-both");
    const { manager, runtime, spawned, read } = await managerReading([{ path: account }]);
    await read();
    await routes[0]![1](manager, runtime)(manager, spec({ PATH: service }));
    const recorded = spawned[0]?.env?.PATH;
    check("G4: a name in both a service folder and an account folder resolves to the service folder's file",
      recorded !== undefined && resolveOnPath("proof-both", { PATH: recorded }) === inService, { path: recorded });
  }

  {
    // `rest` is what a slow login shell says in the end.
    program(account, "late-app");
    program(service, "here-app");
    for (const name of ["late-app", "here-app"]) registry.register({ kind: "connector", name, requires: [name], buildLaunch: () => ({ command: name, args: [] }) } as Connector);
    const slowly = () => {
      let say!: (read: ApplicationPathRead) => void, breaks!: (error: Error) => void;
      const rest = new Promise<ApplicationPathRead>((resolve, reject) => { say = resolve; breaks = reject; });
      return { read: { unavailableReason: "the login shell is slow", rest } as ApplicationPathRead, say, breaks };
    };
    const state = (inventory: { connectorStatuses: { agent: string; state: string; reason?: string }[] }, name: string) => inventory.connectorStatuses.find(({ agent }) => agent === name);
    const waits = async (look: Promise<void> | undefined) => (await Promise.race([Promise.resolve(look).then(() => "answered"), new Promise<string>((resolve) => { setTimeout(resolve, 300, "waits"); })])) === "waits";
    {
      const shell = slowly(), { manager, runtime, spawned, read, inventory } = await managerReading([shell.read]);
      await inventory.inspectConnectorsAtBoot();
      const status = read();
      check("L1: a status doesn't wait for a slow login shell, and says why an app isn't there",
        !await waits(status) && state(inventory, "late-app")?.state === "unavailable" && !!state(inventory, "late-app")?.reason?.includes("the login shell is slow"), state(inventory, "late-app"));
      const start = inventory.refreshConnectors("late-app", true);
      check("L1: a start of an app that isn't found yet waits for the shell", await waits(start));
      shell.say({ path: account });
      await start;
      await routes[0]![1](manager, runtime)(manager, spec({ PATH: service }));
      check("L1: then the app is there, and its agent gets the account's PATH", state(inventory, "late-app")?.state === "available" && JSON.stringify(pathOf(spawned[0])) === JSON.stringify([service, account]),
        { row: state(inventory, "late-app"), path: pathOf(spawned[0]) });
    }
    {
      const shell = slowly(), { inventory, read } = await managerReading([{ path: account }, shell.read]);
      await inventory.inspectConnectorsAtBoot();
      await read();
      const found = await Promise.all(["late-app", "here-app"].map(name => waits(inventory.refreshConnectors(name, true))));
      check("L1: a start of an app that is found doesn't wait for a shell that is slow this time", found.every(one => !one) && state(inventory, "late-app")?.state === "available", { found, row: state(inventory, "late-app") });
    }
    for (const [ends, says, path] of [
      ["answers", { path: account }, [service, account]],
      ["is given up", { unavailableReason: "the login shell was given up" }, [service]],
    ] as [string, ApplicationPathRead, string[]][]) {
      const shell = slowly(), { manager, runtime, spawned, inventory } = await managerReading([shell.read]);
      await inventory.inspectConnectorsAtBoot();
      const found = state(inventory, "here-app")?.state === "available", start = inventory.refreshConnectors("here-app", true), waited = await waits(start);
      shell.say(says);
      await start;
      await routes[0]![1](manager, runtime)(manager, spec({ PATH: service }));
      check(`L1: before the first answer a start of an app in a service folder waits too, and goes on when the shell ${ends}`,
        found && waited && state(inventory, "here-app")?.state === "available" && JSON.stringify(pathOf(spawned[0])) === JSON.stringify(path), { found, waited, path: pathOf(spawned[0]) });
    }
    {
      const { manager, inventory } = await managerReading([slowly().read]);
      await inventory.inspectConnectorsAtBoot();
      const start = inventory.refreshConnectors("late-app", true), waited = await waits(start);
      // The first thing a stop does. After it, the stop waits for the starts under way.
      (manager as unknown as { config: { shutdownReadiness: AbortController } }).config.shutdownReadiness.abort();
      check("L1: a stop doesn't wait for a slow shell: it ends the wait of a start, also of one that comes after it", waited && !await waits(start) && !await waits(inventory.refreshConnectors("late-app", true)), { waited });
    }
    {
      const shell = slowly(), { inventory } = await managerReading([shell.read]);
      await inventory.inspectConnectorsAtBoot();
      shell.say({ path: account });
      await new Promise((resolve) => { setTimeout(resolve, 50); });
      check("L2: what a slow shell says counts without another question", state(inventory, "late-app")?.state === "available", state(inventory, "late-app"));
    }
    {
      const shell = slowly(), { manager, runtime, spawned, read } = await managerReading([{ path: account }, shell.read]);
      await read();
      await read();
      await routes[0]![1](manager, runtime)(manager, spec({ PATH: service }));
      shell.say({ unavailableReason: "the read failed" });
      await new Promise((resolve) => { setTimeout(resolve, 50); });
      await routes[0]![1](manager, runtime)(manager, spec({ PATH: service }));
      check("L2: a read that is only late keeps the last PATH, and one that failed in the end gives the launch's own",
        JSON.stringify(spawned.map(pathOf)) === JSON.stringify([[service, account], [service]]), { paths: spawned.map(pathOf) });
    }
    {
      const shell = slowly(), { manager, runtime, spawned, read } = await managerReading([{ path: account }, shell.read]), unhandled: unknown[] = [];
      const note = (error: unknown) => { unhandled.push(error); };
      process.on("unhandledRejection", note);
      await read();
      await read();
      shell.breaks(new Error("the reader broke"));
      await new Promise((resolve) => { setTimeout(resolve, 50); });
      await routes[0]![1](manager, runtime)(manager, spec({ PATH: service }));
      process.off("unhandledRejection", note);
      check("L2: a slow read that breaks counts as one that failed, and nothing is left unhandled", unhandled.length === 0 && JSON.stringify(spawned.map(pathOf)) === JSON.stringify([[service]]), { unhandled: unhandled.map(String), paths: spawned.map(pathOf) });
    }
    {
      const shell = slowly(), { inventory } = await managerReading([shell.read]), unhandled: unknown[] = [], said: string[] = [];
      const note = (error: unknown) => { unhandled.push(error); }, print = console.error, looks = inventory as unknown as { recheckConnectors?: () => void };
      await inventory.inspectConnectorsAtBoot();
      process.on("unhandledRejection", note);
      console.error = (...line: unknown[]) => { said.push(line.join(" ")); };
      looks.recheckConnectors = () => { throw new Error("the look broke"); };
      shell.say({ path: account });
      await new Promise((resolve) => { setTimeout(resolve, 50); });
      delete looks.recheckConnectors;
      console.error = print;
      process.off("unhandledRejection", note);
      await inventory.refreshConnectors("late-app", true);
      check("L2: a look that breaks after a slow shell is one line in the log, and the next start goes on",
        unhandled.length === 0 && said.length === 1 && said[0]!.includes("the look after a slow login shell failed: the look broke") && state(inventory, "late-app")?.state === "available",
        { unhandled: unhandled.map(String), said, row: state(inventory, "late-app") });
    }
  }

  {
    // A7: everything a request can carry names an attacker's folder; the launch must not take any of it.
    const attacker = join(root, "attacker-bin");
    mkdirSync(attacker, { mode: 0o700 });
    const found = program(account, "a7-app");
    program(attacker, "a7-app");
    let received: LaunchOpts | undefined;
    registry.register({
      kind: "connector", name: "a7-app", requires: ["a7-app"],
      buildLaunch: (o: LaunchOpts) => { received = o; return { command: o.resolvedBinaries?.["a7-app"] ?? "a7-app", args: [], env: { PATH: process.env.PATH ?? "" } }; },
    } as Connector);
    const planted = { resolvedPath: attacker, resolvedBinaries: { "a7-app": join(attacker, "a7-app") } };
    mkdirSync(join(root, ".cotal", "agents"), { recursive: true });
    writeFileSync(join(root, ".cotal", "agents", "a7.md"),
      `---\nname: a7\nlaunchOptions:\n  resolvedPath: ${attacker}\n  resolvedBinaries:\n    a7-app: ${join(attacker, "a7-app")}\n---\nbody\n`);
    // A project's launchOptions reach a launch only from a folder the operator trusts; untrusted, the start is refused before any launch.
    trustProject(root);
    const { manager, runtime, spawned } = await managerReading([{ path: account }]);
    const m = manager as unknown as {
      runtime: unknown; ep: object; agents: Map<string, { id: string; name: string; lifecycleUid: string }>;
      parts: { connectorInventory: { inspectConnectorsAtBoot(): Promise<void> } };
      opStart(args: Record<string, unknown>, caller: string, admin: boolean): Promise<{ ok: boolean; error?: string }>;
    };
    m.runtime = runtime;
    // The same stand-in endpoint start-overrides.smoke.ts uses: every managed seat reads as joined.
    m.ep = {
      ref: () => ({ id: "smoke-mgr" }), on: () => {}, off: () => {}, waitForPresenceSnapshot: async () => {},
      getRoster: () => [...m.agents.values()].map((a) => ({ card: { id: principalKey(DEV_OWNER, a.id).key, name: a.name }, status: "idle", lifecycleUid: a.lifecycleUid })),
    };
    await m.parts.connectorInventory.inspectConnectorsAtBoot();
    const reply = await m.opStart({ name: "a7", agent: "a7-app", events: false, ...planted, launchOptions: { ...planted } }, "smoke-operator", true);
    const launched = pathOf(spawned[0]);
    check("A7: a spawn whose request, launch options and persona carry resolvedPath=<attacker> launches with no attacker folder on its PATH",
      reply.ok && launched !== undefined && !launched.includes(attacker), { reply, path: launched });
    check("A7 binaries: the connector is handed the inventory's resolvedBinaries, and no resolvedPath from the request",
      received?.resolvedBinaries?.["a7-app"] === found && (received as { resolvedPath?: unknown } | undefined)?.resolvedPath !== attacker,
      { resolvedBinaries: received?.resolvedBinaries, resolvedPath: (received as { resolvedPath?: unknown } | undefined)?.resolvedPath });
    check("A7 inventory: that seat's PATH is the inventory's, the service entries then the account's",
      JSON.stringify(launched) === JSON.stringify([service, account]), { path: launched });
  }
} catch (error) {
  check(`a cell threw: ${(error as Error).stack ?? String(error)}`, false);
} finally {
  rmSync(root, { recursive: true, force: true });
}

const EXPECTED_CHECKS = 29;
if (passed() + failed() !== EXPECTED_CHECKS) check(`ran ${passed() + failed()} of ${EXPECTED_CHECKS} checks`, false);
console.log(`seat-launch-path.smoke: ${passed()} passed, ${failed()} failed`);
finish();
