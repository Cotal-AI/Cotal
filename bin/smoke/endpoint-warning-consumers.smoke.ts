import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

type Proof = "behavioral" | "structural";
type Site = {
  cell: string;
  consumer: string;
  disposition: "surface" | "ignore";
  source: string;
  dist: string;
  sourceNeedle: string;
  distNeedle: string;
  proof: Proof;
  limit: string;
};

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const compact = (text: string): string => text.replace(/\s+/g, "");
const occurrences = (text: string, needle: string): number => text.split(needle).length - 1;
const BUNDLED_MESH_AGENT_ARTIFACTS = [
  "extensions/connector-claude-code/dist/mcp-worker.cjs",
  "extensions/connector-claude-code/dist/mcp.cjs",
  "extensions/connector-claude-code/dist/structured-host.cjs",
  "extensions/connector-codex/dist/host-worker.js",
  "extensions/connector-codex/dist/personal.js",
  "extensions/connector-hermes/dist/launch.js",
  "extensions/connector-hermes/plugin/cotal/_sidecar/standalone.cjs",
  "extensions/connector-jcode/dist/host.js",
  "extensions/connector-opencode/dist/plugin/index.js",
  "extensions/pi/dist/extension.js",
  "extensions/pi/dist/standalone.js",
] as const;

/**
 * Each row names the shipped consumer's own registration in source and in the published artifact.
 * The smoke command rebuilds every affected package first, so a source mutation must disappear from
 * both sides. `behavioral` means a companion committed cell also drives the consumer-owned handler.
 * `structural` proves the registration is present in the shipped artifact, not that an inline handler
 * remains non-empty. That limit is stated per row rather than hidden behind one aggregate count.
 */
const sites: Site[] = [
  {
    cell: "MeshAgent surfaces endpoint warnings without changing readiness",
    consumer: "connector MeshAgent",
    disposition: "surface",
    source: "extensions/connector-core/src/agent.ts",
    dist: "extensions/connector-core/dist/agent.js",
    sourceNeedle: 'this.ep.on("warning", (e: Error) => this.handleEndpointWarning(e));',
    distNeedle: 'this.ep.on("warning",(e)=>this.handleEndpointWarning(e));',
    proof: "behavioral",
    limit: "orientation.smoke drives this registration and checks both the operator log and connectionIssue",
  },
  {
    cell: "registry host reader surfaces endpoint warnings through its log callback",
    consumer: "auth registry host reader",
    disposition: "surface",
    source: "implementations/auth/src/registry-host.ts",
    dist: "implementations/auth/dist/registry-host.js",
    sourceNeedle: 'reader.on("warning", (error: Error) => log(`registry reader: ${error.message}`));',
    distNeedle: 'reader.on("warning",(error)=>log(`registryreader:${error.message}`));',
    proof: "structural",
    limit: "the shipped registration is proven; the log callback is not executed by this suite",
  },
  {
    cell: "registry host serve endpoint surfaces endpoint warnings through its log callback",
    consumer: "auth registry host serve endpoint",
    disposition: "surface",
    source: "implementations/auth/src/registry-host.ts",
    dist: "implementations/auth/dist/registry-host.js",
    sourceNeedle: 'serverEndpoint.on("warning", (error: Error) => log(`registry serve: ${error.message}`));',
    distNeedle: 'serverEndpoint.on("warning",(error)=>log(`registryserve:${error.message}`));',
    proof: "structural",
    limit: "the shipped registration is proven; the log callback is not executed by this suite",
  },
  {
    cell: "manager surfaces endpoint warnings through its supervisor diagnostic",
    consumer: "manager supervisor",
    disposition: "surface",
    source: "implementations/manager/src/boot.ts",
    dist: "implementations/manager/dist/boot.js",
    sourceNeedle: 'this.ep.on("warning", reportEndpoint);',
    distNeedle: 'this.ep.on("warning",reportEndpoint);',
    proof: "structural",
    limit: "the shipped registration is proven; the console.error handler body is not executed by this suite",
  },
  {
    cell: "web surfaces endpoint warnings through its operator stderr",
    consumer: "web dashboard",
    disposition: "surface",
    source: "implementations/web/src/web.ts",
    dist: "implementations/web/dist/web.js",
    sourceNeedle: 'ep.on("warning", (e: Error) => console.error(c.yellow(lifecycle ? `! native dashboard endpoint reported a warning (${errorClassForLog(e)}); diagnostic body omitted` : "! " + e.message)));',
    distNeedle: 'ep.on("warning",(e)=>console.error(c.yellow(lifecycle?`! native dashboard endpoint reported a warning (${errorClassForLog(e)}); diagnostic body omitted`:"! "+e.message)));',
    proof: "structural",
    limit: "the shipped registration is proven; the colored stderr handler, including the service preset's redacted line, is not executed by this suite",
  },
  {
    cell: "web operator poster surfaces endpoint warnings through operator stderr",
    consumer: "web dashboard operator poster",
    disposition: "surface",
    source: "implementations/web/src/web-post.ts",
    dist: "implementations/web/dist/web-post.js",
    sourceNeedle: 'e.on("warning", (err: Error) => console.error(c.yellow("! operator: " + err.message)));',
    distNeedle: 'e.on("warning",(err)=>console.error(c.yellow("! operator: "+err.message)));',
    proof: "structural",
    limit: "the shipped registration is proven; the colored operator stderr handler is not executed by this suite",
  },
  {
    cell: "feedback intake surfaces endpoint warnings through daemon stderr",
    consumer: "feedback intake daemon",
    disposition: "surface",
    source: "implementations/delivery/src/feedback-intake.ts",
    dist: "implementations/delivery/dist/feedback-intake.js",
    sourceNeedle: 'ep.on("warning", (e: Error) => console.error(c.red(hooks ? "! Native intake transport reported a warning; secret-bearing diagnostics are omitted." : "! " + e.message)));',
    distNeedle: 'ep.on("warning",(e)=>console.error(c.red(hooks?"! Native intake transport reported a warning; secret-bearing diagnostics are omitted.":"! "+e.message)));',
    proof: "structural",
    limit: "the shipped registration is proven; the stderr handler, including its redacted native line, is not executed by this suite",
  },
  {
    cell: "transient CLI commands surface endpoint warnings",
    consumer: "CLI transient endpoint",
    disposition: "surface",
    source: "implementations/cli/src/lib/transient.ts",
    dist: "implementations/cli/dist/lib/transient.js",
    sourceNeedle: 'attempt.on("warning", (e: Error) => { if (opened) report("warning", e); else held.push(["warning", e]); });',
    distNeedle: 'attempt.on("warning",(e)=>{if(opened)report("warning",e);elseheld.push(["warning",e]);});',
    proof: "structural",
    limit: "the shipped registration is proven; individual send/endpoints/personas commands are not spawned",
  },
  {
    cell: "broker store probe deliberately ignores recoverable side-channel warnings",
    consumer: "CLI broker stored-bytes probe",
    disposition: "ignore",
    source: "implementations/cli/src/lib/broker-store-health.ts",
    dist: "implementations/cli/dist/lib/broker-store-health.js",
    sourceNeedle: 'ep.on("warning", () => {});',
    distNeedle: 'ep.on("warning",()=>{});',
    proof: "structural",
    limit: "the explicit ignore is proven; the awaited stored-bytes read owns the probe verdict",
  },
  {
    cell: "spawn manifest probe surfaces recoverable warnings without blocking deploy",
    consumer: "CLI spawn manifest probe",
    disposition: "surface",
    source: "implementations/cli/src/lib/manifest/live.ts",
    dist: "implementations/cli/dist/lib/manifest/live.js",
    sourceNeedle: 'ep.on("warning", (e: Error) => console.error(`! spawn-f probe: ${e.message}`));',
    distNeedle: 'ep.on("warning",(e)=>console.error(`!spawn-fprobe:${e.message}`));',
    proof: "structural",
    limit: "the shipped registration is proven; a long user-mode deploy is not launched by this suite",
  },
  {
    cell: "join session surfaces recoverable warnings through prompt-safe output",
    consumer: "CLI join session",
    disposition: "surface",
    source: "implementations/cli/src/commands/join.ts",
    dist: "implementations/cli/dist/commands/join.js",
    sourceNeedle: 'ep.on("warning", (e: Error) => {',
    distNeedle: 'ep.on("warning",(e)=>{',
    proof: "structural",
    limit: "the shipped registration is proven; its prompt-safe printer and conditional inbox refusal are not executed by this suite",
  },
  {
    cell: "status snapshot deliberately ignores recoverable side-channel warnings",
    consumer: "CLI status snapshot",
    disposition: "ignore",
    source: "implementations/cli/src/commands/status-meshes.ts",
    dist: "implementations/cli/dist/commands/status-meshes.js",
    sourceNeedle: 'ep.on("warning", ignoreSnapshotWarning);',
    distNeedle: 'ep.on("warning",ignoreSnapshotWarning);',
    proof: "structural",
    limit: "the explicit ignore is proven; awaited rows and their unavailable results own behavioral coverage",
  },
  {
    cell: "status responder-axis probe deliberately ignores recoverable side-channel warnings",
    consumer: "CLI status delivery-responder probe",
    disposition: "ignore",
    source: "implementations/cli/src/commands/status.ts",
    dist: "implementations/cli/dist/commands/status.js",
    sourceNeedle: 'ep.on("warning", ignoreResponderWarning);',
    distNeedle: 'ep.on("warning",ignoreResponderWarning);',
    proof: "structural",
    limit: "the explicit ignore is proven; the lease read's own three-state result owns behavioral coverage, and an unreadable lease already renders as `unchecked` rather than as health",
  },
  {
    cell: "status component probe deliberately ignores recoverable side-channel warnings",
    consumer: "CLI status component probe",
    disposition: "ignore",
    source: "implementations/cli/src/commands/status-health.ts",
    dist: "implementations/cli/dist/commands/status-health.js",
    sourceNeedle: 'ep.on("warning", ignoreComponentWarning);',
    distNeedle: 'ep.on("warning",ignoreComponentWarning);',
    proof: "structural",
    limit: "the explicit ignore is proven; the awaited manager reply owns behavioral coverage",
  },
  {
    cell: "mesh naming probe deliberately ignores recoverable advisory warnings",
    consumer: "CLI mesh naming probe (spawn, app-identity)",
    disposition: "ignore",
    source: "implementations/cli/src/lib/live-names.ts",
    dist: "implementations/cli/dist/lib/live-names.js",
    sourceNeedle: 'ep.on("warning", ignoreNameProbeWarning);',
    distNeedle: 'ep.on("warning",ignoreNameProbeWarning);',
    proof: "structural",
    limit: "the explicit ignore is proven; the advisory roster settle is not run",
  },
  {
    cell: "short-lived CLI provisioner deliberately ignores recoverable side-channel warnings",
    consumer: "CLI withProvisioner helper (join, spawn, mint, app-identity)",
    disposition: "ignore",
    source: "implementations/cli/src/lib/provisioner.ts",
    dist: "implementations/cli/dist/lib/provisioner.js",
    sourceNeedle: 'ep.on("warning", () => {});',
    distNeedle: 'ep.on("warning",()=>{});',
    proof: "structural",
    limit: "the explicit ignore is proven; the awaited provisioning calls own the verdict",
  },
  {
    cell: "MeshView consumes endpoint warnings into its shared operator model",
    consumer: "workspace MeshView",
    disposition: "surface",
    source: "packages/workspace/src/view/mesh-view.ts",
    dist: "packages/workspace/dist/view/mesh-view.js",
    sourceNeedle: 'this.ep.on("warning", this.onWarning);',
    distNeedle: 'this.ep.on("warning",this.onWarning);',
    proof: "behavioral",
    limit: "view.smoke drives this registration and checks both the snapshot and stream event",
  },
  {
    cell: "native chat session ends itself when a reconnect finds its consumer gone",
    consumer: "workspace native chat session",
    disposition: "surface",
    source: "packages/workspace/src/chat/native-session.ts",
    dist: "packages/workspace/dist/chat/native-session.js",
    sourceNeedle: 'ep.on("warning", this.onWarning);',
    distNeedle: 'ep.on("warning",this.onWarning);',
    proof: "behavioral",
    limit: "chat-stand-in drives this registration over a stand-in endpoint and checks the end reason and exit 5",
  },
  {
    cell: "plain console renders MeshView warnings",
    consumer: "CLI plain console renderer",
    disposition: "surface",
    source: "implementations/cli/src/render.ts",
    dist: "implementations/cli/dist/render.js",
    sourceNeedle: 'view.on("warning", (e: Error) => report(c.yellow("! " + oneLine(e.message))));',
    distNeedle: 'view.on("warning",(e)=>report(c.yellow("! "+oneLine(e.message))));',
    proof: "structural",
    limit: "the shipped registration is proven; console stderr is not captured by this suite",
  },
  {
    cell: "delivery daemon remains subscribed to recoverable endpoint warnings",
    consumer: "delivery daemon",
    disposition: "surface",
    source: "implementations/delivery/src/delivery.ts",
    dist: "implementations/delivery/dist/delivery.js",
    sourceNeedle: 'ep.on("warning", say);',
    distNeedle: 'ep.on("warning",say);',
    proof: "structural",
    limit: "delivery-renewal owns the daemon behavior; this census keeps the shipped registration in the full closure",
  },
  {
    cell: "a saved session's transfer writes its connection's warnings to the Manager's log",
    consumer: "Manager session transfer name",
    disposition: "surface",
    source: "implementations/manager/src/session-transfer-name.ts",
    dist: "implementations/manager/dist/session-transfer-name.js",
    sourceNeedle: 'ep.on("warning", report);',
    distNeedle: 'ep.on("warning",report);',
    proof: "structural",
    limit: "the shipped registration is proven; the Manager's stderr is not captured by this suite",
  },
  {
    cell: "Linear user-auth serve deliberately ignores recoverable side-channel warnings",
    consumer: "Linear user-auth serve endpoint",
    disposition: "ignore",
    source: "implementations/linear/src/user-auth-serve.ts",
    dist: "implementations/linear/dist/user-auth-serve.js",
    sourceNeedle: 'ep.on("warning", () => {});',
    distNeedle: 'ep.on("warning",()=>{});',
    proof: "structural",
    limit: "the explicit ignore is proven; the awaited ready confirmation and the connection handler own the serve verdict",
  },
];

let failures = 0;
for (const site of sites) {
  const source = compact(readFileSync(join(root, site.source), "utf8"));
  const dist = compact(readFileSync(join(root, site.dist), "utf8"));
  const sourceCount = occurrences(source, compact(site.sourceNeedle));
  const distCount = occurrences(dist, compact(site.distNeedle));
  const ok = sourceCount === 1 && distCount === 1;
  console.log(`${ok ? "✓" : "✗"} ${site.cell}${ok ? "" : ` (source=${sourceCount}, dist=${distCount})`}`);
  if (site.proof === "structural") console.log(`    residual: ${site.limit}`);
  if (!ok) failures++;
}

const sourceFiles = new Set(sites.map((site) => site.source));
const distFiles = new Set(sites.map((site) => site.dist));
const sourcePopulation = [...sourceFiles].reduce(
  (count, path) => count + occurrences(readFileSync(join(root, path), "utf8"), '.on("warning"'),
  0,
);
const distPopulation = [...distFiles].reduce(
  (count, path) => count + occurrences(readFileSync(join(root, path), "utf8"), '.on("warning"'),
  0,
);
assert.equal(sourcePopulation, sites.length, "the source census has no unnamed warning registrations");
assert.equal(distPopulation, sites.length, "the published-artifact census has no unnamed warning registrations");
assert.ok(sites.some((site) => site.disposition === "ignore"), "the census cannot silently erase all deliberate ignores");
assert.ok(sites.some((site) => site.proof === "behavioral"), "the census names its behavioral companions");

// These are esbuild bundles built with `--minify-whitespace`, which also drops the parentheses
// around a single arrow parameter, so the registration reads `e=>` here and `(e) =>` in the tsc
// output the rows above name. Both spellings are the same registration; each side is matched
// against what its own builder emits. A bundler renames the parameter when another binding in
// the bundle already uses its name (`e3=>`), so the name is matched, not spelled.
for (const path of BUNDLED_MESH_AGENT_ARTIFACTS) {
  const body = compact(readFileSync(join(root, path), "utf8"));
  assert.equal(
    body.match(/this\.ep\.on\("warning",(\w+)=>this\.handleEndpointWarning\(\1\)\);/g)?.length ?? 0,
    1,
    `${path} carries the MeshAgent warning registration in the actual customer-loaded bundle`,
  );
}

const builtRoots = [join(root, "extensions"), join(root, "implementations"), join(root, "packages")];
const discovered = new Set<string>();
const walkBuilt = (path: string): void => {
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    if (entry.name === "node_modules") continue;
    const child = join(path, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "dist" || entry.name === "plugin" || path.includes("/dist") || path.includes("/plugin")) walkBuilt(child);
      else if (builtRoots.includes(path)) walkBuilt(child);
      continue;
    }
    if (!/\.(?:js|cjs)$/.test(entry.name) || statSync(child).size > 8_000_000) continue;
    if (readFileSync(child, "utf8").includes('.on("warning"')) discovered.add(child.slice(root.length + 1));
  }
};
for (const path of builtRoots) walkBuilt(path);
const expectedBuiltFiles = new Set([...distFiles, ...BUNDLED_MESH_AGENT_ARTIFACTS]);
assert.deepEqual(
  [...discovered].sort(),
  [...expectedBuiltFiles].sort(),
  "the artifact census discovers every built warning-listener file independently of the site manifest",
);

console.log(`endpoint-warning-consumers: ${sites.length} named registrations across ${sourceFiles.size} source files and ${expectedBuiltFiles.size} published artifacts`);
if (failures) process.exitCode = 1;
