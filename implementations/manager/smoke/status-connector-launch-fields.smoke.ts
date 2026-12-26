/**
 * The Manager tells a launcher, before any agent exists, whether a connector takes the opt-in launch
 * fields: `status.connectors[].askPermissions` and `.reasoningEvents`. Each is the connector's own
 * declaration, read from a registered connector and from the cached inventory of an installed
 * extension, where a manifest written before the fields existed reads as false.
 *
 * It also says where a type can't start on the Manager's own system at all, whatever is installed.
 *
 * Run: pnpm smoke:status-connector-launch-fields
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { registry, type Connector } from "@cotal-ai/core";
import { cacheConnector, extensionsDir, saveExtensionsManifest } from "@cotal-ai/workspace";
import { createSuite } from "@cotal-ai/smoke-kit";
import { ConnectorInventory, servedConnectorStatuses, type ApplicationPathRead } from "../src/connector-inventory.js";
import { HarnessResolution } from "../src/harness-resolution.js";
import { MANAGER_STATUS_CONTRACT, managerShippedSurface, type ManagerConnectorStatus } from "../src/manager-service-contract.js";

const { check, finish } = createSuite();

check("the Manager cluster is at revision 67, past the launch fields of revision 56", managerShippedSurface().revision === 67);

const base = {
  instanceId: "a".repeat(26), execution: "runtime", runtime: "pty", custody: "legacy", runHosting: false,
  terminalSessions: true, agentCount: 0, uptimeMs: 1, classSpawn: true, staticReconciliation: { state: "idle", failures: [] },
};
const row = (extra: Record<string, unknown>) => ({ ...base, connectors: [{ agent: "probe", state: "available", binaries: {}, eventPlane: true, prompts: false, ...extra }] });
const valid = (status: unknown) => MANAGER_STATUS_CONTRACT.output.validate(status) === true;
check("status accepts both facts as booleans", valid(row({ askPermissions: true, reasoningEvents: false })) && valid(row({ askPermissions: false, reasoningEvents: true })));
check("status requires both facts, so a revision-55 row is refused", !valid(row({})) && !valid(row({ askPermissions: false })) && !valid(row({ reasoningEvents: false })));
check("status keeps both facts typed as booleans", !valid(row({ askPermissions: "yes", reasoningEvents: false })) && !valid(row({ askPermissions: false, reasoningEvents: 1 })));

async function inspect(installed: boolean, startsElsewhere?: () => boolean, again?: (inventory: ConnectorInventory) => void, readApplicationPath?: () => ApplicationPathRead): Promise<ManagerConnectorStatus[]> {
  const inventory = new ConnectorInventory(
    { execution: "runtime", installedExtensions: installed, machineSetupCommand: undefined, expectedConnectorGeneration: "", ...(startsElsewhere ? { startsElsewhere } : {}), ...(readApplicationPath ? { readApplicationPath: async () => readApplicationPath() } : {}) },
    { seatLaunch: { classSpawnEnabled: () => true } } as unknown as ConstructorParameters<typeof ConnectorInventory>[1],
    () => undefined,
  );
  await inventory.inspectConnectorsAtBoot();
  again?.(inventory);
  return servedConnectorStatuses(inventory.connectorStatuses);
}
const facts = (rows: ManagerConnectorStatus[], agent: string) => {
  const r = rows.find((candidate) => candidate.agent === agent);
  return r && [r.askPermissions, r.reasoningEvents];
};
const connector = (name: string, extra: Partial<Connector> = {}): Connector =>
  ({ kind: "connector", name, requires: [], buildLaunch: () => ({ command: "true", args: [] }), ...extra }) as Connector;

registry.register(
  connector("fields-probe-both", { supportsAskPermissions: true, supportsReasoningEvents: true }),
  connector("fields-probe-reasoning", { supportsReasoningEvents: true }),
  connector("fields-probe-none"),
);
{
  const rows = await inspect(false);
  check("a registered connector's declarations reach its row on any mesh",
    JSON.stringify([facts(rows, "fields-probe-both"), facts(rows, "fields-probe-reasoning"), facts(rows, "fields-probe-none")]) ===
      JSON.stringify([[true, true], [false, true], [false, false]]), rows);
  check("the rows validate against the status contract", valid({ ...base, connectors: rows }), MANAGER_STATUS_CONTRACT.output.validate.errors);
}

// A type that can't start on this system is listed with that reason, also when its program is installed. These need none, so they always count as found.
{
  const here = process.platform as "linux", other = here === "linux" ? "win32" : "linux";
  registry.register(connector("limit-probe-never", { unmanagedOn: { [here]: "never" } }), connector("limit-probe-terminal", { unmanagedOn: { [here]: "terminal" } }), connector("limit-probe-elsewhere", { unmanagedOn: { [other]: "never" } }),
    connector("limit-probe-odd", { unmanagedOn: { [here]: "false" } as unknown as Connector["unmanagedOn"] }));
  const said = (rows: ManagerConnectorStatus[]) => rows.filter(({ agent }) => agent.startsWith("limit-probe-")).map(({ agent, state, reason }) => [agent.slice("limit-probe-".length), state, reason]);
  const system = ({ linux: "Linux", darwin: "macOS", win32: "Windows" } as Record<string, string>)[here];
  const expected = JSON.stringify([
    ["elsewhere", "available", undefined],
    ["never", "unavailable", `Cotal can't run limit-probe-never agents on ${system}`],
    ["odd", "available", undefined],
    ["terminal", "unavailable", `on ${system}, limit-probe-terminal agents run only in a terminal you start them in`],
  ]);
  const rows = await inspect(false);
  check("a type that no Manager can start here is unavailable with that reason", JSON.stringify(said(rows)) === expected, said(rows));
  const later = await inspect(false, undefined, (inventory) => { void inventory.refreshConnectors("limit-probe-never", true); });
  check("and stays so when it is looked for again", JSON.stringify(said(later)) === expected, said(later));
  const away = await inspect(false, () => true);
  check("a Manager that starts its agents on another computer says nothing of its own system", said(away).every(([, state]) => state === "available"), said(away));
}

const root = mkdtempSync(join(tmpdir(), "status-connector-launch-fields-"));

// A runtime that starts one agent on another computer still needs the program here, on the PATH that this Manager looks on for every type.
{
  const windows = process.platform === "win32", apps = join(root, "apps");
  mkdirSync(apps);
  writeFileSync(join(apps, windows ? "limit-probe-app.cmd" : "limit-probe-app"), windows ? "@exit /b 0\r\n" : "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  const limited = connector("limit-probe-path", { requires: ["limit-probe-app"], unmanagedOn: { linux: "never", darwin: "never", win32: "never" } });
  registry.register(limited);
  type Launch = ReturnType<HarnessResolution["launchHarness"]>;
  const seen: { here?: unknown; away?: Launch; unread?: Launch; absent?: Launch } = {};
  const resolution = (connectorInventory: ConnectorInventory) => new HarnessResolution({} as ConstructorParameters<typeof HarnessResolution>[0], { installedExtensions: () => false }, { connectorInventory });
  await inspect(false, undefined, (connectorInventory) => {
    const harness = resolution(connectorInventory);
    seen.here = harness.launchHarness(limited);
    seen.away = harness.launchHarness(limited, true);
  }, () => ({ path: apps }));
  const { here, away } = seen;
  check("a runtime that starts the agent on another computer finds its program there, and one here is refused",
    JSON.stringify(here).includes("Cotal can't run limit-probe-path agents") && away !== undefined && !("refusal" in away) && away.binaries?.["limit-probe-app"]?.startsWith(apps) === true && away.path?.split(delimiter).includes(apps) === true, { here, away });
  await inspect(false, undefined, (inventory) => { seen.unread = resolution(inventory).launchHarness(limited, true); }, () => ({ unavailableReason: "the login shell did not answer" }));
  await inspect(false, undefined, (inventory) => { seen.absent = resolution(inventory).launchHarness(limited, true); }, () => ({ path: join(root, "empty") }));
  const { unread, absent } = seen, missing = "limit-probe-path harness needs limit-probe-app on PATH - not found";
  check("a PATH that couldn't be read is no evidence that the program is absent", JSON.stringify([unread, absent]) === JSON.stringify([{ refusal: `${missing}; the login shell did not answer` }, { refusal: missing, notInstalled: true }]), { unread, absent });
}

const oldConfig = process.env.XDG_CONFIG_HOME;
process.env.XDG_CONFIG_HOME = join(root, "config");
try {
  mkdirSync(extensionsDir(), { recursive: true });
  const cachedBoth = cacheConnector(connector("cached-both", { supportsAskPermissions: true, supportsReasoningEvents: true }));
  const cachedNone = cacheConnector(connector("cached-none"));
  check("the extension cache records each declaration either way",
    cachedBoth.askPermissions === true && cachedBoth.reasoningEvents === true && cachedNone.askPermissions === false && cachedNone.reasoningEvents === false,
    [cachedBoth, cachedNone]);
  const cachedLimit = cacheConnector(connector("cached-limit", { unmanagedOn: { linux: "never", darwin: "never", win32: "never" } }));
  check("the extension cache records where a type can't start, and nothing when there is no such place", cachedLimit.unmanagedOn?.linux === "never" && !("unmanagedOn" in cachedNone), cachedLimit);
  saveExtensionsManifest({
    extensions: [{
      pkg: "@fixture/field-connectors", version: "1.0.0", spec: ".", commands: [],
      provides: [{ kind: "connector", name: "cached-both" }, { kind: "connector", name: "cached-none" }, { kind: "connector", name: "cached-before" }, { kind: "connector", name: "cached-limit" }],
      connectors: [cachedBoth, cachedNone, cachedLimit, { name: "cached-before", requires: [], eventPlane: true, setup: null }],
    }],
  });
  const rows = await inspect(true);
  check("an installed connector's cached declarations reach its row", JSON.stringify(facts(rows, "cached-both")) === "[true,true]", rows);
  check("one cached without them, or before they existed, reads false",
    JSON.stringify([facts(rows, "cached-none"), facts(rows, "cached-before")]) === "[[false,false],[false,false]]", rows);
  check("a cached limit reaches the row too", rows.find(({ agent }) => agent === "cached-limit")?.state === "unavailable" && facts(rows, "cached-none") !== undefined && rows.find(({ agent }) => agent === "cached-none")?.state === "available", rows);
} finally {
  if (oldConfig === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = oldConfig;
  rmSync(root, { recursive: true, force: true });
}
finish();
