/**
 * The Manager tells a launcher, before any agent exists, whether a connector's sessions serve their
 * harness's tool permissions on the agent endpoint: `status.connectors[].prompts`. It is the
 * connector's `prompts` declaration on every mesh mode, since a session serves its endpoint on each.
 * A connector that serves none may declare a limit in its place, and the row carries its cause as
 * `limits.prompts`; one that declares nothing gets no limit. The declaration is read from a
 * registered connector and from the cached inventory of an installed extension, where a manifest
 * written before either fact existed reads as false and unexplained. A malformed declaration fails
 * loudly on both paths and never reaches a row. The producer never writes a limit beside a true flag;
 * the schema adds no rule across the two, so relative to revision 64 the status output gains only
 * the optional `limits`.
 *
 * Run: pnpm smoke:status-connector-prompts
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectorLimitProblem, registry, singleDocumentClosure, type Connector } from "@cotal-ai/core";
import { cacheConnector, extensionsDir, saveExtensionsManifest, type CachedConnector } from "@cotal-ai/workspace";
import { createSuite } from "@cotal-ai/smoke-kit";
import { ConnectorInventory, servedConnectorStatuses } from "../src/connector-inventory.js";
import { MANAGER_STATUS_CONTRACT, managerBrowserContractSource, managerShippedSurface, type ManagerConnectorStatus } from "../src/manager-service-contract.js";

const { check, finish } = createSuite();

const shipped = managerShippedSurface();
check("the Manager contract retains the prompts fact at revision 65", shipped.revision === 65, shipped);

/** The `status` output digest at revision 64, read from docs/mesh-commands.mdx at main 8c92900056. */
const REVISION_64_STATUS_OUTPUT = "sha256:82d53146f22aacb20b44a14de0a0d19e979c2fc66ef345cfa7eab19dfebd4421";
{
  const source = managerBrowserContractSource();
  const digest = source.document.commands.find((c) => c.name === "status")?.outputDigest;
  const root = source.roots.find((r) => singleDocumentClosure(r).closureDigest === digest) as
    { properties: { connectors: { items: { required: string[]; properties: Record<string, unknown> } } } } | undefined;
  const without = structuredClone(root);
  if (without) delete without.properties.connectors.items.properties.limits;
  check("relative to revision 64, the status output gains only the optional limits on a connector row",
    !!root && !root.properties.connectors.items.required.includes("limits") && singleDocumentClosure(without).closureDigest === REVISION_64_STATUS_OUTPUT,
    without && singleDocumentClosure(without).closureDigest);
}

const FLAGS = ["prompts", "askPermissions", "reasoningEvents", "eventPlane"] as const;
const base = {
  instanceId: "a".repeat(26), execution: "runtime", runtime: "pty", custody: "legacy", runHosting: false,
  terminalSessions: true, agentCount: 0, uptimeMs: 1, classSpawn: true, staticReconciliation: { state: "idle", failures: [] },
};
const row = (extra: Record<string, unknown>) => ({ ...base, connectors: [{ agent: "probe", state: "available", binaries: {}, eventPlane: false, askPermissions: false, reasoningEvents: false, ...extra }] });
const limited = (limits: unknown, flags: Record<string, boolean> = {}) => row({ prompts: false, ...flags, limits });
const valid = (status: unknown) => MANAGER_STATUS_CONTRACT.output.validate(status) === true;
const LONGEST = `${"a".repeat(31)}.${"b".repeat(32)}`;
const GOOD_CAUSES = ["harness", "cotal", "com.example.no-hooks", "a.b", "0-x.y-1.z", LONGEST];
const BAD_CAUSES: unknown[] = ["", "Harness", "harness ", "nodots", "cotal.", ".cotal", "a..b", "a.b.", "under_score.x", "com.Example.x", `${LONGEST}c`, "a.b\n", 1, null];

check("status accepts prompts true and false with no limit, so a revision-64 row still validates", valid(row({ prompts: true })) && valid(row({ prompts: false })));
check("status requires an explicit prompts fact, so a revision-51 row is refused", !valid(row({})));
check("status keeps prompts typed as a boolean", !valid(row({ prompts: "yes" })));
check(`status accepts each cause form: ${GOOD_CAUSES.join(", ")}`, GOOD_CAUSES.every((cause) => valid(limited({ prompts: { cause } }))), GOOD_CAUSES.filter((cause) => !valid(limited({ prompts: { cause } }))));
check(`status refuses every malformed cause (${BAD_CAUSES.length})`, BAD_CAUSES.every((cause) => !valid(limited({ prompts: { cause } }))), BAD_CAUSES.filter((cause) => valid(limited({ prompts: { cause } }))));
check("status accepts a limit on each capability flag while that flag is false",
  FLAGS.every((flag) => valid(limited({ [flag]: { cause: "harness" } }, { [flag]: false }))));
check("status takes a limit beside a true flag, which a client ignores: the rule is the producer's, not the schema's",
  FLAGS.every((flag) => valid(limited({ [flag]: { cause: "harness" } }, { [flag]: true }))));
check("a limit on a false flag stands beside another flag that is true", valid(limited({ askPermissions: { cause: "cotal" } }, { prompts: true })));
check("a row carries several limits, one for each false flag, beside a true one",
  valid(limited({ prompts: { cause: "harness" }, reasoningEvents: { cause: "com.example.x" }, askPermissions: { cause: "cotal" } }, { eventPlane: true })));
check("status refuses an empty limits object", !valid(limited({})));
check("status refuses a limit keyed by anything but a capability flag", !valid(limited({ launch: { cause: "harness" } })) && !valid(limited({ reason: { cause: "harness" } })));
check("status refuses a limit with any field but cause, or with none",
  !valid(limited({ prompts: { cause: "harness", detail: "why" } })) && !valid(limited({ prompts: { reason: "why" } })) && !valid(limited({ prompts: {} })));
check("status refuses limits and entries that are not objects", !valid(limited("harness")) && !valid(limited({ prompts: "harness" })) && !valid(limited([])));
check("status refuses promptsReason", !valid(row({ prompts: false, promptsReason: "why" })));
{
  // The schema states the grammar in two patterns, the core check in two regexes: hold both to the
  // grammar's one expression over every string of up to six characters from a mixed alphabet.
  const GRAMMAR = /^(?:harness|cotal)$|^[a-z0-9-]+(\.[a-z0-9-]+)+$/;
  const corpus = ["harness", "cotal", "harness.x", "cotal.", "xcotal", "harnesss", LONGEST, `${LONGEST}c`, ".a.b", "a.b.", "a..b",
    "a.b\n", "a.b\u0000", "a.b\u2028", "caf\u00e9.x", "a.\ud800", "a.b\u202e", "\u0430.b"];
  const grow = (prefix: string, depth: number): void => {
    if (!depth) return;
    for (const c of ["a", "z", "0", "-", ".", "A", "_"]) { corpus.push(prefix + c); grow(prefix + c, depth - 1); }
  };
  grow("", 6);
  const disagree = corpus.filter((cause) => {
    const expected = GRAMMAR.test(cause) && cause.length <= 64;
    return valid(limited({ prompts: { cause } })) !== expected || (connectorLimitProblem({ cause }) === undefined) !== expected;
  });
  check(`the served schema and the core check both follow the cause grammar on ${corpus.length} strings`, disagree.length === 0, disagree.slice(0, 5));
}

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
/** Rows that carry a limit beside a flag that is true, which the producer must never write. */
const limitBesideTrue = (rows: ManagerConnectorStatus[]) =>
  servedConnectorStatuses(rows).filter((r) => FLAGS.some((flag) => r[flag] === true && r.limits?.[flag] !== undefined));
const served = (rows: ManagerConnectorStatus[], agent: string) => servedConnectorStatuses(rows).find((r) => r.agent === agent);
const json = (value: unknown) => JSON.stringify(value);

const connector = (name: string, prompts?: unknown): Connector =>
  ({ kind: "connector", name, requires: [], buildLaunch: () => ({ command: "true", args: [] }), ...(prompts === undefined ? {} : { prompts }) }) as Connector;
/** A cause behind a getter that answers `harness` once and `Bad` after, so a check that reads it twice
 *  passes one value and copies another. */
function flipping(): object {
  let reads = 0;
  return { get cause() { return reads++ ? "Bad" : "harness"; } };
}
const MALFORMED: unknown[] = [false, null, "yes", new String("harness"), new Boolean(true), [], ["harness"], {}, { cause: "Bad" }, { reason: "Probe sessions raise no requests." }, { cause: "harness", detail: "why" }, { cause: "a..b" }, flipping()];
const asks = connector("prompt-probe-asks", true);
const silent = connector("prompt-probe-silent");
const harness = connector("prompt-probe-harness", { cause: "harness" });
const thirdParty = connector("prompt-probe-third", { cause: "com.example.no-hooks" });
registry.register(asks, silent, harness, thirdParty);
{
  const rows = await inspect(false);
  check("a registered connector that declares prompts reads true, with no limit", served(rows, asks.name)?.prompts === true && served(rows, asks.name)?.limits === undefined, rows);
  check("a registered connector that declares nothing reads false, unexplained", served(rows, silent.name)?.prompts === false && served(rows, silent.name)?.limits === undefined, rows);
  check("a registered connector's harness limit reaches its row", served(rows, harness.name)?.prompts === false && json(served(rows, harness.name)?.limits) === json({ prompts: { cause: "harness" } }), rows);
  check("a registered third-party cause reaches its row", served(rows, thirdParty.name)?.prompts === false && json(served(rows, thirdParty.name)?.limits) === json({ prompts: { cause: "com.example.no-hooks" } }), rows);
  check("the served rows are copies: changing one leaves the inventory as it was", (() => {
    const copy = servedConnectorStatuses(rows);
    copy[0]!.binaries.injected = "/x";
    (copy.find((r) => r.agent === harness.name)!.limits!.prompts as { cause: string }).cause = "cotal";
    return rows[0]!.binaries.injected === undefined && served(rows, harness.name)?.limits?.prompts?.cause === "harness";
  })());
  check("the served rows validate against the status contract", valid({ ...base, connectors: servedConnectorStatuses(rows) }), MANAGER_STATUS_CONTRACT.output.validate.errors);
  check(`no registered row carries a limit beside a true flag (${rows.length} rows)`, rows.length >= 4 && limitBesideTrue(rows).length === 0, limitBesideTrue(rows));
}
for (const prompts of MALFORMED) {
  const bad = connector("prompt-probe-malformed", prompts);
  registry.register(bad);
  const refusal = await inspect(false).then(() => undefined, (error: unknown) => String(error));
  registry.unregister("connector", bad.name);
  check(`a registered connector declaring prompts ${json(prompts)} fails the inventory, naming it and echoing nothing it declared`,
    refusal?.includes("connector prompt-probe-malformed declares prompts") === true && !/Probe sessions|Bad|detail|reason|why|a\.\.b|yes/.test(refusal), refusal);
}

const root = mkdtempSync(join(tmpdir(), "status-connector-prompts-"));
const oldConfig = process.env.XDG_CONFIG_HOME;
process.env.XDG_CONFIG_HOME = join(root, "config");
const install = (connectors: CachedConnector[]) => saveExtensionsManifest({
  extensions: [{
    pkg: "@fixture/prompt-connectors", version: "1.0.0", spec: ".", commands: [],
    provides: connectors.map(({ name }) => ({ kind: "connector", name })),
    connectors,
  }],
});
try {
  mkdirSync(extensionsDir(), { recursive: true });
  const cachedAsks = cacheConnector(connector("cached-asks", true));
  const cachedSilent = cacheConnector(connector("cached-silent"));
  const cachedLimited = cacheConnector(connector("cached-limited", { cause: "harness" }));
  check("the extension cache records the declaration either way", cachedAsks.prompts === true && cachedSilent.prompts === false, [cachedAsks, cachedSilent]);
  check("the extension cache records a declared limit, and none where there is none",
    cachedLimited.prompts === false && json(cachedLimited.promptsLimit) === json({ cause: "harness" }) && !("promptsLimit" in cachedAsks) && !("promptsLimit" in cachedSilent), [cachedLimited, cachedAsks, cachedSilent]);
  const refused = MALFORMED.filter((prompts) => {
    try { cacheConnector(connector("cached-malformed", prompts)); return false; } catch (error) { return String(error).includes("connector cached-malformed declares prompts"); }
  });
  check(`the extension cache refuses every malformed declaration (${MALFORMED.length}), so cotal ext add fails`, refused.length === MALFORMED.length, MALFORMED.filter((p) => !refused.includes(p)));
  check("a 1 MB cause is refused with a message that stays short and carries none of it",
    (() => { try { cacheConnector(connector("cached-huge", { cause: `a.${"b".repeat(1 << 20)}` })); return false; } catch (error) { return String(error).length < 300 && !String(error).includes("bbbb"); } })());
  check("the declaration check reads a cause once, and refuses one behind a getter",
    (() => { try { cacheConnector(connector("cached-getter", flipping())); return false; } catch { return true; } })());
  check("the extension cache refuses a limit whose cause is only inherited",
    (() => { try { cacheConnector(connector("cached-inherited", Object.create({ cause: "harness" }))); return false; } catch { return true; } })());

  const prerelease = { name: "cached-prerelease", requires: [], eventPlane: false, prompts: false, promptsReason: "Probe sessions raise no requests.", setup: null } as CachedConnector;
  install([cachedAsks, cachedSilent, cachedLimited, { name: "cached-before", requires: [], eventPlane: false, setup: null }, prerelease]);
  const rows = await inspect(true);
  check("an installed connector cached with prompts reads true, with no limit", served(rows, "cached-asks")?.prompts === true && served(rows, "cached-asks")?.limits === undefined, rows);
  check("one cached before the facts existed, with none, or with only a sentence, reads false and unexplained",
    ["cached-before", "cached-silent", "cached-prerelease"].every((name) => served(rows, name)?.prompts === false && served(rows, name)?.limits === undefined), rows);
  check("an installed connector's cached limit reaches its row", json(served(rows, "cached-limited")?.limits) === json({ prompts: { cause: "harness" } }), rows);
  check("the installed rows validate against the status contract", valid({ ...base, connectors: servedConnectorStatuses(rows) }), MANAGER_STATUS_CONTRACT.output.validate.errors);
  check(`no installed row carries a limit beside a true flag (${rows.length} rows)`, rows.length >= 5 && limitBesideTrue(rows).length === 0, limitBesideTrue(rows));

  const tampered: Array<Record<string, unknown>> = [
    { prompts: false, promptsLimit: { cause: "Bad" } },
    { prompts: false, promptsLimit: { cause: "harness", detail: "why" } },
    { prompts: true, promptsLimit: { cause: "harness" } },
    { promptsLimit: { cause: "harness" } },
    { prompts: "false", promptsLimit: { cause: "harness" } },
  ];
  for (const fields of tampered) {
    install([cachedAsks, { name: "cached-tampered", requires: [], eventPlane: false, setup: null, ...fields } as CachedConnector]);
    const failed = await inspect(true);
    check(`a cache tampered to ${json(fields)} gives the inventory-failure row, with no limit`,
      failed.length === 1 && failed[0]!.agent === "(inventory)" && failed[0]!.prompts === false && failed[0]!.limits === undefined
        && /connector cached-tampered has an invalid cached prompts limit/.test(failed[0]!.reason ?? "") && !/Bad|detail|why/.test(failed[0]!.reason ?? "")
        && valid({ ...base, connectors: servedConnectorStatuses(failed) }), failed);
  }
} finally {
  if (oldConfig === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = oldConfig;
  rmSync(root, { recursive: true, force: true });
}
finish();
