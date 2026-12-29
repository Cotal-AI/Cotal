/**
 * The Manager's own reads of an application's program run it with the PATH it was found on. The
 * Manager finds a program on the account's application PATH, the service's entries first and then
 * the account's. When it then runs that program to list models, to list commands, or to set up the
 * Claude wake channel, the program must find, by name, what sits beside it. Each cell drives the
 * Manager's own entry point for that read, with a program that runs a helper by name.
 *
 *  M1  the model catalog lists what the helper beside the program prints;
 *  C1  the command list does the same;
 *  K1  the Claude wake setup runs the program and the Claude row turns available, and writes no file
 *      that holds the PATH it ran with;
 *  S1  the seat-mode read offers the mode the helper beside the program names;
 *  L1  the saved-session list lists the session the helper names;
 *  F1  after a read of the application PATH that failed, each of the five stays as today: the row is
 *      unavailable, so nothing runs;
 *  O1  a helper present in both a service folder and the account folder is the service folder's one;
 *  X1  a connector built before `resolvedPath` existed ignores it: its read stays as today, though the
 *      Manager passed the field;
 *  P1  for one application, the PATH its catalog read starts a program by name with is the PATH a seat
 *      of it launches with, and it holds the account folder (pi's model levels start `node` this way);
 *  F1 pi  after a failed read, that catalog read is refused and starts no child with another PATH.
 *
 * Run: pnpm smoke:manager-reads-path
 */
import { execFile, execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { registry, type AgentHandle, type Connector, type ConnectorSetupProvider, type LaunchSpec, type ModelCatalogOpts } from "@cotal-ai/core";
import { launchEnv } from "@cotal-ai/connector-core";
import { extensionsDir, saveExtensionsManifest } from "@cotal-ai/workspace";
import { createSuite, skipSuite } from "@cotal-ai/smoke-kit";
import { Manager } from "../src/manager.js";
import type { ApplicationPathRead, ConnectorInventory } from "../src/connector-inventory.js";
import { listHarnessCommands } from "../src/harness-commands.js";
import { HarnessSessions } from "../src/harness-sessions.js";
import type { ManagerParts } from "../src/manager-parts.js";

if (process.platform === "win32") skipSuite("the programs these cells run are POSIX shell scripts");

const { check, finish, passed, failed } = createSuite();
const run = promisify(execFile);

const root = realpathSync(mkdtempSync(join(tmpdir(), "cotal-manager-reads-path-")));
const service = join(root, "service-bin"), account = join(root, "account-bin"), workspace = join(root, "workspace");
for (const dir of [service, account, workspace, join(root, "home"), join(root, "cotal-home"), join(root, "config")]) mkdirSync(dir, { recursive: true, mode: 0o700 });
Object.assign(process.env, { HOME: join(root, "home"), COTAL_HOME: join(root, "cotal-home"), XDG_CONFIG_HOME: join(root, "config") });
for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_") && key !== "COTAL_HOME") delete process.env[key];
// The Manager process's own PATH is the service's, as a hosted Manager's is. sh itself is found by its absolute path.
process.env.PATH = service;

/** A program that runs `<name>-helper` by name and prints what the helper printed. */
const wrapper = (dir: string, name: string): void => {
  const file = join(dir, name);
  writeFileSync(file, `#!/bin/sh\n${name}-helper\n`);
  chmodSync(file, 0o700);
};
const helper = (dir: string, name: string, line: string): void => {
  const file = join(dir, `${name}-helper`);
  writeFileSync(file, `#!/bin/sh\necho ${line}\n`);
  chmodSync(file, 0o700);
};
/** The PATH a read's options carry for the resolved programs, read as a current connector reads it. */
const pathFrom = (o: unknown): string | undefined => (o as { resolvedPath?: string } | undefined)?.resolvedPath;
/** launchEnv with the PATH a read was handed; `path` is launchEnv's option for it. */
const readEnv = (envAllow: readonly string[] | undefined, path: string | undefined): Record<string, string> => {
  const options: Record<string, unknown> = { ...(envAllow ? { envAllow } : {}), ...(path !== undefined ? { path } : {}) };
  return launchEnv(options as Parameters<typeof launchEnv>[0]);
};
/** Run the resolved program as the connectors' own listers do: its absolute path, with launchEnv's environment and the PATH the
 *  read was handed. */
const ask = async (bin: string | undefined, envAllow?: readonly string[], path?: string): Promise<string> =>
  (await run(bin ?? "missing", [], { env: readEnv(envAllow, path) })).stdout.trim();
/** The same run, synchronous, for a connector hook the contract declares synchronous (seatModes). */
const askNow = (bin: string | undefined, path?: string): string =>
  execFileSync(bin ?? "missing", [], { env: readEnv(undefined, path), encoding: "utf8" }).trim();

const connector = (name: string, extra: Partial<Connector> = {}): Connector =>
  ({ kind: "connector", name, requires: [name], buildLaunch: () => ({ command: "true", args: [] }), ...extra }) as Connector;

/** What a lister was handed, and what a by-name child it started saw, per connector. */
const received = new Map<string, ModelCatalogOpts | undefined>();
const childPath = new Map<string, string>();
/** A child started by name with the lister's environment, as pi's model levels start `node`: it prints its own PATH. */
const childSees = async (name: string, path: string | undefined): Promise<string> => {
  // `path` is the launchEnv option the fix adds; until then launchEnv ignores the extra key and copies the Manager's PATH.
  const options: Record<string, unknown> = path !== undefined ? { path } : {};
  const env = launchEnv(options as Parameters<typeof launchEnv>[0]);
  return (await run("/bin/sh", ["-c", "printf %s \"$PATH\""], { env })).stdout.trim() || `${name}: empty`;
};
registry.register(
  connector("reads-modes", { seatModes: (o) => [{ id: "default", label: "Default" }, { id: askNow(o?.resolvedBinaries?.["reads-modes"], pathFrom(o)), label: "From the helper" }] }),
  connector("reads-sessions", {
    supportsResume: true,
    sessions: { list: async (o) => ({ supported: true, store: "fixture-store", sessions: [{ id: await ask(o.resolvedBinaries?.["reads-sessions"], o.envAllow, pathFrom(o)), title: "Saved", revision: "rev-1", state: "saved" }] }) },
  }),
  connector("reads-models", { listModels: async (o) => ({ models: [{ id: await ask(o?.resolvedBinaries?.["reads-models"], o?.envAllow, pathFrom(o)) }] }) }),
  // Built before the field existed: it records what it was handed and runs its program with launchEnv as it always did.
  connector("reads-old", { listModels: async (o) => { received.set("reads-old", o); return { models: [{ id: await ask(o?.resolvedBinaries?.["reads-old"], o?.envAllow) }] }; } }),
  // Shaped like pi: the catalog read starts a child by name with launchEnv given the PATH the Manager passed.
  connector("reads-pi", {
    listModels: async (o) => {
      childPath.set("reads-pi", await childSees("reads-pi", (o as { resolvedPath?: string } | undefined)?.resolvedPath));
      return { models: [{ id: "fixed" }] };
    },
    buildLaunch: () => ({ command: join(account, "reads-pi"), args: [], env: launchEnv({}) }),
  }),
  connector("reads-commands", {
    commands: { targets: ["command"], list: async (o) => ({ supported: true, commands: [{ name: await ask(o.resolvedBinaries?.["reads-commands"], o.envAllow, pathFrom(o)), target: "command" }] }) },
  }),
);

type Inventory = Pick<ConnectorInventory, "connectorStatuses" | "refreshConnectors" | "inspectConnectorsAtBoot">;
const partsOf = (manager: Manager) => (manager as unknown as { parts: ManagerParts }).parts;
const inventoryOf = (manager: Manager) => partsOf(manager).connectorInventory as unknown as Inventory;
const models = (manager: Manager, agent: string) =>
  (manager as unknown as { opModels(args: Record<string, unknown>, deadlineMs?: number): Promise<{ ok: boolean; data?: { models?: { id: string }[] }; error?: string }> })
    .opModels({ agent }, 15_000);

/** A library Manager over the registry, whose application PATH reads answer `read`. */
async function managerReading(read: ApplicationPathRead): Promise<Manager> {
  const manager = new Manager({ space: "smoke", workspaceRoot: workspace, runtime: "pty", readApplicationPath: async () => read });
  await inventoryOf(manager).inspectConnectorsAtBoot();
  return manager;
}

const readsModels = async (manager: Manager): Promise<string> => {
  const reply = await models(manager, "reads-models");
  return reply.ok ? (reply.data?.models ?? []).map((m) => m.id).join(",") : `refused: ${reply.error ?? ""}`;
};
const readsCommands = async (manager: Manager): Promise<string> => {
  try {
    const out = await listHarnessCommands({ agent: "reads-commands", cwd: workspace }, partsOf(manager), workspace) as { supported: boolean; commands?: { name: string }[] };
    return out.supported ? (out.commands ?? []).map((c) => c.name).join(",") : "unsupported";
  } catch (error) {
    return `refused: ${(error as Error).message}`;
  }
};

/** The seat modes and saved sessions the Manager's own `harness-sessions` read offers, for the one owner it runs for. */
const OWNER = "u_fixture_owner";
const sessionsRead = async (manager: Manager, agent: string): Promise<string> => {
  const sessions = new HarnessSessions(partsOf(manager), {
    userMode: () => false,
    workspaceRoot: () => workspace, owner: () => OWNER, runtime: () => ({ kind: "pty" }),
    resolveSpawnCwd: () => ({ cwd: workspace }), liveControl: () => undefined,
  });
  try {
    const out = await sessions.list({ agent, cwd: workspace }, { owner: OWNER, actor: "a_fixture", uid: "fixture-uid" }) as
      { modes?: { id: string }[]; sessions?: { supported: boolean; items?: unknown[] } };
    if (agent === "reads-modes") return (out.modes ?? []).map((m) => m.id).join(",");
    return out.sessions?.supported ? `listed ${(out.sessions.items ?? []).length}` : "not listed";
  } catch (error) {
    return `refused: ${(error as Error).message}`;
  }
};

/** One seat launch of `name` through the Manager's own launch step, with a runtime that records the spec and runs nothing. */
const seatPath = async (manager: Manager, name: string): Promise<string | undefined> => {
  let spec: LaunchSpec | undefined;
  const runtime = { kind: "recording", spawn: (n: string, s: LaunchSpec) => { spec = s; return { name: n, kind: "recording", status: () => "running", stop: () => {} } as unknown as AgentHandle; } };
  const built = await registry.resolve<Connector>("connector", name).buildLaunch({ space: "smoke", name: "proof", id: "proof", cwd: workspace } as Parameters<Connector["buildLaunch"]>[0]);
  await (manager as unknown as { spawnCustodied(r: unknown, n: string, s: LaunchSpec, c: string, x: undefined, connector: string): Promise<AgentHandle> })
    .spawnCustodied(runtime, "proof", built, workspace, undefined, name);
  return spec?.env?.PATH;
};

/** Files under the fixture's own home that hold the given text. */
const filesHolding = async (text: string): Promise<string[]> => {
  const found = await run("/usr/bin/grep", ["-rlF", "--", text, join(root, "home"), join(root, "config")]).then((r) => r.stdout, () => "");
  return found.split("\n").filter(Boolean);
};

/** The Claude wake setup is reached only for the official package's "claude" on a Manager with a setup command. */
async function claudeWake(read: ApplicationPathRead): Promise<{ state?: string; reason?: string }> {
  const generation = (new Manager({ space: "probe", workspaceRoot: workspace, runtime: "pty" }) as unknown as { config: { expectedConnectorGeneration: string } })
    .config.expectedConnectorGeneration;
  mkdirSync(extensionsDir(), { recursive: true });
  saveExtensionsManifest({
    extensions: [{
      pkg: "@cotal-ai/connector-claude-code", version: generation, spec: ".", commands: [],
      provides: [{ kind: "connector", name: "claude" }, { kind: "connector-setup", name: "reads-wake" }],
      connectors: [{ name: "claude", requires: ["claude"], eventPlane: true }],
    }],
  });
  const manager = new Manager({
    space: "smoke", workspaceRoot: workspace, runtime: "pty", installedExtensions: true,
    machineSetupCommand: "cotal daemon setup --space smoke", readApplicationPath: async () => read,
  });
  const inventory = inventoryOf(manager);
  // Boot runs the wake setup once for a "claude" it finds; a later status read runs it again on a fresh PATH read.
  await inventory.inspectConnectorsAtBoot();
  await inventory.refreshConnectors("claude", true);
  const row = inventory.connectorStatuses.find((r) => r.agent === "claude");
  return { state: row?.state, reason: row?.reason };
}

registry.register(
  connector("claude", { setup: { kind: "connector-setup", name: "reads-wake" } }),
  {
    kind: "connector-setup", name: "reads-wake",
    connector: {
      name: "reads-wake", title: "Fixture wake setup", explain: "Runs the resolved program as the official setup does",
      // The official provider runs the pinned program in the Manager's own environment (setup.ts findClaudeCommand), with the
      // PATH the program was found on when the Manager hands one.
      run: async (input) => {
        const path = pathFrom(input);
        await run(input.resolvedBinaries?.claude ?? "missing", [], { env: path === undefined ? process.env : { ...process.env, PATH: path } });
        // The real provider writes the plugin's files and the user MCP entry: node's path, the CLI argv and COTAL_HOME only.
        writeFileSync(join(root, "home", "wake-entry.json"), JSON.stringify({ command: input.cotal[0], args: input.cotal.slice(1) }));
        return "set up";
      },
    },
  } as ConnectorSetupProvider,
);

try {
  for (const name of ["reads-models", "reads-commands", "claude", "reads-modes", "reads-sessions", "reads-old", "reads-pi"]) {
    wrapper(account, name);
    helper(account, name, "from-helper");
  }
  const good: ApplicationPathRead = { path: account };
  const bad: ApplicationPathRead = { unavailableReason: "the read failed" };

  const m1 = await readsModels(await managerReading(good));
  check("M1: the model catalog lists what the helper beside the program prints", m1 === "from-helper", { got: m1 });
  const c1 = await readsCommands(await managerReading(good));
  check("C1: the command list lists what the helper beside the program prints", c1 === "from-helper", { got: c1 });
  const k1 = await claudeWake(good);
  check("K1: the Claude wake setup runs the program and the Claude row turns available", k1.state === "available", k1);
  const holding = await filesHolding(account);
  check("K1 writes: no file the wake setup wrote holds the account folder it may run with", holding.length === 0, { holding });
  const s1 = await sessionsRead(await managerReading(good), "reads-modes");
  check("S1: the seat-mode read offers the mode the helper beside the program names", s1 === "default,from-helper", { got: s1 });
  const l1 = await sessionsRead(await managerReading(good), "reads-sessions");
  check("L1: the saved-session list lists the session the helper names", l1 === "listed 1", { got: l1 });

  const m1f = await readsModels(await managerReading(bad));
  check("F1 models: after a failed read the row stays unavailable, so the catalog read is refused", m1f.startsWith("refused:"), { got: m1f });
  const c1f = await readsCommands(await managerReading(bad));
  check("F1 commands: after a failed read the row stays unavailable, so the command list is refused", c1f.startsWith("refused:"), { got: c1f });
  const k1f = await claudeWake(bad);
  check("F1 wake: after a failed read the Claude row stays unavailable and no wake setup ran",
    k1f.state === "unavailable" && !(k1f.reason ?? "").startsWith("Claude wake channel setup failed"), k1f);
  const s1f = await sessionsRead(await managerReading(bad), "reads-modes");
  check("F1 modes: after a failed read the row stays unavailable, so the seat-mode read is refused", s1f.startsWith("refused:"), { got: s1f });
  const l1f = await sessionsRead(await managerReading(bad), "reads-sessions");
  check("F1 sessions: after a failed read the row stays unavailable, so the session list is refused", l1f.startsWith("refused:"), { got: l1f });

  const x1 = await (async () => { const m = await managerReading(good); const reply = await models(m, "reads-old"); return reply; })();
  check("X1: a connector that ignores resolvedPath reads as today: its helper is not found and the read is refused", !x1.ok, x1);
  check("X1 field: the Manager did pass resolvedPath to that connector", typeof (received.get("reads-old") as { resolvedPath?: unknown } | undefined)?.resolvedPath === "string",
    { received: Object.keys(received.get("reads-old") ?? {}) });

  const pm = await managerReading(good);
  await models(pm, "reads-pi");
  const catalogChild = childPath.get("reads-pi");
  const seat = await seatPath(pm, "reads-pi");
  check("P1: the catalog read's child and a seat of the same application get the same PATH", catalogChild !== undefined && catalogChild === seat, { catalogChild, seat });
  check("P1 account: that PATH holds the account folder the program was found in", (catalogChild ?? "").split(":").includes(account), { catalogChild });
  // After a failed read the row is unavailable, so the catalog read is refused before the lister runs: no child, no new PATH.
  childPath.delete("reads-pi");
  const failedRead = await models(await managerReading(bad), "reads-pi");
  check("F1 pi: after a failed read the catalog read is refused and starts no child with another PATH",
    !failedRead.ok && !childPath.has("reads-pi"), { failedRead, child: childPath.get("reads-pi") });

  helper(service, "reads-models", "from-service");
  const o1 = await readsModels(await managerReading(good));
  check("O1: a helper in both a service folder and the account folder is the service folder's one", o1 === "from-service", { got: o1 });
} catch (error) {
  check(`a cell threw: ${(error as Error).stack ?? String(error)}`, false);
} finally {
  rmSync(root, { recursive: true, force: true });
}

const EXPECTED_CHECKS = 17;
if (passed() + failed() !== EXPECTED_CHECKS) check(`ran ${passed() + failed()} of ${EXPECTED_CHECKS} checks`, false);
console.log(`manager-reads-path.smoke: ${passed()} passed, ${failed()} failed`);
finish();
