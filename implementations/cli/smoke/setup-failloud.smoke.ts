/**
 * Fail-loud smoke for guided setup's connector discovery and its connector-owned setup seam (no
 * NATS). Both boundaries are driven through the SHIPPED functions `cotal setup` itself calls.
 *
 * Discovery: a genuinely REMOVED connector (absent from the manifest) simply leaves the setup
 * surface; a PRESENT-but-broken one (in the manifest, but broken/missing on disk) must fail loud
 * with the real repair diagnostic, never be silently dropped or misreported as a removal.
 *
 * Setup seam: a connector that declares no provider has none (setup narrates it as ready);
 * a connector that DECLARES a provider which cannot be materialized fails loud, because the base
 * CLI never substitutes a built-in harness implementation.
 *
 * Run: pnpm smoke:setup-failloud
 */
import nodeAssert from "node:assert/strict";
import { countedAssert, emitSentinel } from "@cotal-ai/smoke-kit";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registry, type ClientSetupProvider, type Connector, type ConnectorSetupProvider } from "@cotal-ai/core";
import { ChatNodeRefused } from "@cotal-ai/workspace";
import { setInstalledExtensionsEnabled } from "../src/ext-loader.js";
import { connectorSetupProvider, refreshClientInstalls, refreshConnectorInstalls, setupConnectorSurface } from "../src/commands/setup.js";
const counted = countedAssert(nodeAssert);
const assert: typeof nodeAssert = counted.assert;
const cells = counted.cells;

const tmp = mkdtempSync(join(tmpdir(), "cotal-setup-failloud-"));
process.env.XDG_CONFIG_HOME = tmp;
process.env.COTAL_HOME = join(tmp, "home");
setInstalledExtensionsEnabled(true); // published-binary posture: an unregistered connector materializes from the manifest

const manifestPath = join(tmp, "cotal", "extensions", "extensions.json");
mkdirSync(join(tmp, "cotal", "extensions"), { recursive: true });
const writeManifest = (extensions: unknown[]) => writeFileSync(manifestPath, JSON.stringify({ extensions }));
const launch = () => ({ command: "true", args: [] });

type Deferral = { connector: string; reason: string; message: string };
/** The pass's result as the deferral contract defines it; read through `unknown` so this file typechecks on either side of it. */
const passOf = (result: unknown) => result as { lines: string[]; deferred: Deferral[] };

function unregisterRefresh(name: string): void {
  registry.unregister("connector", name);
  registry.unregister("connector-setup", name);
}

function registerRefresh(name: string, run: () => Promise<string> | string): void {
  const connector: Connector = { kind: "connector", name, setup: { kind: "connector-setup", name }, buildLaunch: launch };
  const provider: ConnectorSetupProvider = {
    kind: "connector-setup", name,
    available: () => false,
    refresh: { name: "refresh", title: `Refresh ${name}`, explain: "Refresh the test integration", run },
  };
  registry.register(connector, provider);
}

try {
  // Removed: absent from the manifest means absent from the surface setup derives membership from.
  writeManifest([]);
  assert.deepEqual(await setupConnectorSurface(), [], "a removed connector must leave the setup surface");

  // Broken-present: a connector this CLI has never heard of IS in the manifest but has no package on
  // disk. The same discovery boundary guided setup uses must propagate the real repair diagnostic
  // rather than dropping the connector or reporting a deliberate removal.
  writeManifest([
    { pkg: "@example/connector-unfamiliar", version: "9.9.9", spec: ".", provides: [{ kind: "connector", name: "unfamiliar" }], commands: [] },
  ]);
  await assert.rejects(setupConnectorSurface(), /is in the manifest but not installed/, "a broken-present unfamiliar connector must fail loud");

  // A healthy connector that declares no setup provider owns no setup: no provider, no crash.
  writeManifest([]);
  const bare: Connector = { kind: "connector", name: "failloud-bare", buildLaunch: launch };
  assert.equal(await connectorSetupProvider(bare), null, "a connector declaring no provider has no setup provider");

  // A DECLARED provider that cannot be materialized is a loud registry error, never a silent skip
  // and never a built-in harness fallback.
  const phantom: Connector = {
    kind: "connector",
    name: "failloud-phantom",
    setup: { kind: "connector-setup", name: "failloud-phantom" },
    buildLaunch: launch,
  };
  await assert.rejects(
    connectorSetupProvider(phantom),
    /no installed extension provides connector-setup/,
    "a declared-but-unresolvable setup provider must fail loud",
  );

  writeManifest([]);
  registerRefresh("rejected-refresh", async () => { throw new Error("ownership refused\nUse the owning home."); });
  let repaired = 0;
  registerRefresh("working-refresh", () => { repaired++; return "repaired"; });
  const reported: string[] = [];
  process.argv[1] = join(import.meta.dirname, "..", "..", "..", "bin", "cotal.ts");
  await assert.rejects(refreshConnectorInstalls(), { message: "ownership refused\nUse the owning home." });
  assert.equal(repaired, 0, "migration stops after a failed refresh");
  await assert.rejects(refreshConnectorInstalls((line) => reported.push(line)), {
    message: "rejected-refresh: ownership refused\nUse the owning home.",
  });
  assert.deepEqual(reported, ["Refresh working-refresh: repaired"], "a later provider still refreshes and reports its result");

  // A deferred integration refresh is neither a failure nor a refresh: it never rejects the pass, and the
  // pass returns it with its closed cause so the update can say so instead of reporting it refreshed.
  writeManifest([]);
  unregisterRefresh("rejected-refresh");
  for (const reason of ["executable-missing", "marketplace-protected", "config-protected"] as const) {
    const sentence = `Claude integration refresh deferred because of ${reason}.`;
    unregisterRefresh("deferring-refresh");
    registerRefresh("deferring-refresh", () => { throw Object.assign(new Error(sentence), { name: "ConnectorRefreshDeferredError", reason }); });
    const lines: string[] = [];
    const reportedPass = passOf(await refreshConnectorInstalls((line) => lines.push(line)));
    assert.deepEqual(reportedPass.deferred, [{ connector: "deferring-refresh", reason, message: sentence }], `${reason}: the explicit pass returns the deferral`);
    assert.ok(!lines.some((line) => line.includes(sentence)), `${reason}: the deferral is not reported as a refresh`);
    assert.ok(lines.includes("Refresh working-refresh: repaired"), `${reason}: the other provider still refreshes`);
    const migration = passOf(await refreshConnectorInstalls());
    assert.deepEqual(migration.deferred, [{ connector: "deferring-refresh", reason, message: sentence }], `${reason}: migration does not stop at a deferral`);
    assert.ok(migration.lines.includes("Refresh working-refresh: repaired"), `${reason}: migration continues past a deferral`);
  }
  // The refusal of the chats' private Node is the CLI's own error, thrown inside the provider that asked for it.
  unregisterRefresh("deferring-refresh");
  registerRefresh("deferring-refresh", () => { throw new ChatNodeRefused("the private Node was refused"); });
  for (const pass of [passOf(await refreshConnectorInstalls(() => {})), passOf(await refreshConnectorInstalls())])
    assert.deepEqual(pass.deferred, [{ connector: "deferring-refresh", reason: "chat-node-refused", message: "the private Node was refused" }], "a refused private Node defers that integration only");
  unregisterRefresh("deferring-refresh");

  // The deferral is caught per provider: a deferral before a real failure, and after one, neither skips the other nor
  // hides the failure, and each provider runs once. Providers run in name order, so the two orders are two name pairs.
  for (const [first, second] of [["a-deferring", "b-failing"], ["a-failing", "b-deferring"]] as const) {
    const calls: string[] = [];
    for (const name of [first, second]) registerRefresh(name, () => {
      calls.push(name);
      if (name.endsWith("deferring")) throw Object.assign(new Error(`${name} deferred.`), { name: "ConnectorRefreshDeferredError", reason: "executable-missing" });
      throw new Error(`${name} broke`);
    });
    const failing = first.endsWith("failing") ? first : second;
    await assert.rejects(refreshConnectorInstalls(() => {}), (error: Error) => error.message.split("\n").includes(`${failing}: ${failing} broke`),
      `${first} then ${second}: the real failure still fails the explicit pass`);
    assert.ok(calls.includes(first) && calls.includes(second), `${first} then ${second}: the explicit pass runs both providers`);
    assert.equal(calls.splice(0).length, 2, `${first} then ${second}: each provider runs once`);
    await assert.rejects(refreshConnectorInstalls(), new Error(`${failing} broke`), `${first} then ${second}: migration still stops at the real failure`);
    assert.ok(calls.includes(failing), `${first} then ${second}: migration reaches the failing provider`);
    assert.equal(new Set(calls).size, calls.length, `${first} then ${second}: no provider runs twice in migration`);
    if (first.endsWith("deferring")) assert.deepEqual(calls, [first, second], "a deferral before it does not stop migration");
    for (const name of [first, second]) unregisterRefresh(name);
  }

  // The background service's pass runs only a provider that is sure that its copy is behind.
  const ran: string[] = [];
  const answers: Record<string, boolean | undefined> = { "owed-yes": true, "owed-no": false, "owed-unknown": undefined };
  for (const [name, answer] of Object.entries(answers)) {
    registerRefresh(name, () => { ran.push(name); return "done"; });
    Object.assign(registry.resolve<ConnectorSetupProvider>("connector-setup", name), { refreshOwed: () => answer });
  }
  const owedLines: string[] = [], before = repaired;
  await refreshConnectorInstalls((line) => owedLines.push(line), true, (provider) => provider.refreshOwed?.({ version: "1.0.0", skillsRemedy: "" }) === true);
  assert.deepEqual([ran.splice(0), owedLines], [["owed-yes"], ["Refresh owed-yes: done"]], "a provider that says no, cannot tell or has no answer is left alone");
  assert.equal(repaired, before, "a provider without the check is left alone too");
  await refreshConnectorInstalls(() => {});
  assert.deepEqual(ran.sort(), ["owed-no", "owed-unknown", "owed-yes"], "control: an ordinary update refreshes all of them");
  for (const name of Object.keys(answers)) unregisterRefresh(name);

  const plain = passOf(await refreshConnectorInstalls(() => {}));
  assert.deepEqual(plain.deferred, [], "control: no deferral when every refresh finishes");

  const calls: string[] = [], problems: string[] = [];
  const invalid = new Error("invalid settings");
  for (const name of ["client-a", "client-b", "client-c"]) {
    const provider: ClientSetupProvider = { kind: "client-setup", name, refresh: {
      name: "refresh", title: name, explain: "Refresh client settings", run: () => {
        calls.push(name);
        if (name !== "client-b") throw invalid;
        return "refreshed";
      },
    } };
    registry.register(provider);
  }
  await assert.rejects(refreshClientInstalls(), { message: "invalid settings" });
  assert.deepEqual(calls.splice(0), ["client-a"], "a caller without a failure handler stops at the first failure");
  assert.deepEqual(await refreshClientInstalls((problem, error) => { assert.equal(error, invalid); problems.push(problem); }), ["client-b: refreshed"]);
  assert.deepEqual(calls, ["client-a", "client-b", "client-c"], "each client refresh runs once");
  assert.deepEqual(problems, ["client-a: invalid settings", "client-c: invalid settings"]);

  console.log("setup-failloud.smoke: all assertions passed");
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
emitSentinel({ passed: cells(), failed: 0 });
