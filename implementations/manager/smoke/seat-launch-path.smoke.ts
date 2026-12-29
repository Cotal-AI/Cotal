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
 *  A7  a spawn request whose fields, launch options and persona name another PATH and other binaries
 *      launches with the Manager's own: the host fields are the inventory's, never the request's.
 *
 * Run: pnpm smoke:manager-seat-launch-path
 */
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { DEV_OWNER, principalKey, registry, type AgentHandle, type Connector, type LaunchOpts, type LaunchSpec } from "@cotal-ai/core";
import { resolveOnPath, trustProject, windowsAgentPath } from "@cotal-ai/workspace";
import { createSuite, skipSuite } from "@cotal-ai/smoke-kit";
import { Manager } from "../src/manager.js";
import type { ApplicationPathRead } from "../src/connector-inventory.js";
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
  const inventory = (manager as unknown as { parts: { connectorInventory: { refreshConnectors(name?: string, setupClaude?: boolean, freshPath?: boolean): Promise<void> | undefined } } })
    .parts.connectorInventory;
  // The launch step re-reads the application PATH just before a spawn (seat-start.ts); this is that read.
  const read = async (): Promise<void> => { await inventory.refreshConnectors(undefined, false, true); };
  return { manager, runtime, spawned, read };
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

const EXPECTED_CHECKS = 15;
if (passed() + failed() !== EXPECTED_CHECKS) check(`ran ${passed() + failed()} of ${EXPECTED_CHECKS} checks`, false);
console.log(`seat-launch-path.smoke: ${passed()} passed, ${failed()} failed`);
finish();
