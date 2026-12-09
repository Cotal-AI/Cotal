/**
 * The Manager tells a launcher, before any agent exists, whether a connector's sessions serve their
 * harness's tool permissions on the agent endpoint: `status.connectors[].prompts`. It is the
 * connector's `prompts` declaration on every mesh mode, since a session serves its endpoint on each.
 * A row whose `prompts` is false says why in `promptsReason`: the connector's own reason, or, when it
 * gives none, that it declares no prompts. The declaration is read from a registered connector and
 * from the cached inventory of an installed extension, where a manifest written before the fact
 * existed reads as false.
 *
 * Run: pnpm smoke:status-connector-prompts
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registry, type Connector } from "@cotal-ai/core";
import { cacheConnector, extensionsDir, saveExtensionsManifest } from "@cotal-ai/workspace";
import { createSuite } from "@cotal-ai/smoke-kit";
import { ConnectorInventory, servedConnectorStatuses } from "../src/connector-inventory.js";
import { MANAGER_STATUS_CONTRACT, managerShippedSurface, type ManagerConnectorStatus } from "../src/manager-service-contract.js";

const { check, finish } = createSuite();

const shipped = managerShippedSurface();
check("the Manager contract retains the prompts fact at revision 64", shipped.revision === 64, shipped);

const base = {
  instanceId: "a".repeat(26), execution: "runtime", runtime: "pty", custody: "legacy", runHosting: false,
  terminalSessions: true, agentCount: 0, uptimeMs: 1, classSpawn: true, staticReconciliation: { state: "idle", failures: [] },
};
const row = (extra: Record<string, unknown>) => ({ ...base, connectors: [{ agent: "probe", state: "available", binaries: {}, eventPlane: false, askPermissions: false, reasoningEvents: false, ...extra }] });
const valid = (status: unknown) => MANAGER_STATUS_CONTRACT.output.validate(status) === true;
check("status accepts prompts true, and false with its reason, on a connector row", valid(row({ prompts: true })) && valid(row({ prompts: false, promptsReason: "why" })));
check("status requires an explicit prompts fact, so a revision-51 row is refused", !valid(row({})));
check("status keeps prompts typed as a boolean", !valid(row({ prompts: "yes" })));
check("status refuses prompts false without a reason, so a revision-63 row is refused", !valid(row({ prompts: false })));
check("status refuses an empty reason, and a reason beside prompts true", !valid(row({ prompts: false, promptsReason: "" })) && !valid(row({ prompts: true, promptsReason: "why" })));

/** Take the inventory as boot does, with `installed` choosing the declared-inventory path. */
async function inspect(installed: boolean): Promise<ManagerConnectorStatus[]> {
  const inventory = new ConnectorInventory(
    { execution: "runtime", installedExtensions: installed, machineSetupCommand: undefined, expectedConnectorGeneration: "" },
    { seatLaunch: { classSpawnEnabled: () => true } } as unknown as ConstructorParameters<typeof ConnectorInventory>[1],
    () => undefined,
  );
  await inventory.inspectConnectorsAtBoot();
  return inventory.connectorStatuses;
}
const served = (rows: ManagerConnectorStatus[], agent: string) => servedConnectorStatuses(rows).find((r) => r.agent === agent);
const fact = (rows: ManagerConnectorStatus[], agent: string) => served(rows, agent)?.prompts;
const why = (rows: ManagerConnectorStatus[], agent: string) => served(rows, agent)?.promptsReason;
const REASON = "Probe sessions raise no tool permission requests.";

const connector = (name: string, extra: Partial<Connector> = {}): Connector =>
  ({ kind: "connector", name, requires: [], buildLaunch: () => ({ command: "true", args: [] }), ...extra }) as Connector;
const asks = connector("prompt-probe-asks", { prompts: true });
const silent = connector("prompt-probe-silent");
const explains = connector("prompt-probe-explains", { prompts: { reason: REASON } });
registry.register(asks, silent, explains);
{
  const rows = await inspect(false);
  check("a registered connector that declares prompts reads true, with no reason", fact(rows, asks.name) === true && why(rows, asks.name) === undefined, rows);
  check("a registered connector that declares nothing reads false, saying so", fact(rows, silent.name) === false && why(rows, silent.name) === "prompt-probe-silent seats serve no tool permission prompts", rows);
  check("a registered connector that gives its reason reads false with that reason", fact(rows, explains.name) === false && why(rows, explains.name) === REASON, rows);
  const withoutReason = servedConnectorStatuses(rows).filter((r) => !r.prompts && !r.promptsReason);
  check(`every one of the ${rows.filter((r) => !r.prompts).length} rows reading false carries a reason`, rows.some((r) => !r.prompts) && withoutReason.length === 0, withoutReason);
  check("the served rows are copies: changing one leaves the inventory as it was", (() => {
    const served = servedConnectorStatuses(rows);
    served[0]!.binaries.injected = "/x";
    return rows[0]!.binaries.injected === undefined;
  })());
  check("the served rows validate against the status contract", valid({ ...base, connectors: servedConnectorStatuses(rows) }), MANAGER_STATUS_CONTRACT.output.validate.errors);
}

const root = mkdtempSync(join(tmpdir(), "status-connector-prompts-"));
const oldConfig = process.env.XDG_CONFIG_HOME;
process.env.XDG_CONFIG_HOME = join(root, "config");
try {
  mkdirSync(extensionsDir(), { recursive: true });
  const cachedAsks = cacheConnector(connector("cached-asks", { prompts: true }));
  const cachedSilent = cacheConnector(connector("cached-silent"));
  const cachedExplains = cacheConnector(connector("cached-explains", { prompts: { reason: REASON } }));
  check("the extension cache records the declaration either way", cachedAsks.prompts === true && cachedSilent.prompts === false, [cachedAsks, cachedSilent]);
  check("the extension cache records a connector's reason", cachedExplains.prompts === false && cachedExplains.promptsReason === REASON && !("promptsReason" in cachedAsks), [cachedExplains, cachedAsks]);
  saveExtensionsManifest({
    extensions: [{
      pkg: "@fixture/prompt-connectors", version: "1.0.0", spec: ".", commands: [],
      provides: ["cached-asks", "cached-silent", "cached-explains", "cached-before"].map((name) => ({ kind: "connector", name })),
      connectors: [cachedAsks, cachedSilent, cachedExplains, { name: "cached-before", requires: [], eventPlane: false, setup: null }],
    }],
  });
  const rows = await inspect(true);
  check("an installed connector cached with prompts reads true", fact(rows, "cached-asks") === true, rows);
  check("one cached before the fact existed reads false", fact(rows, "cached-before") === false && fact(rows, "cached-silent") === false, rows);
  check("an installed connector's cached reason reaches its row", why(rows, "cached-explains") === REASON, rows);
  check("one cached with no reason, or before reasons were cached, says it declares no prompts",
    why(rows, "cached-before") === "cached-before seats serve no tool permission prompts" && why(rows, "cached-silent") === "cached-silent seats serve no tool permission prompts", rows);
  check("the installed rows validate against the status contract", valid({ ...base, connectors: servedConnectorStatuses(rows) }), MANAGER_STATUS_CONTRACT.output.validate.errors);
} finally {
  if (oldConfig === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = oldConfig;
  rmSync(root, { recursive: true, force: true });
}
finish();
