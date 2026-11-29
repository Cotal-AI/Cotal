import "./update-isolation.js";
import strictAssert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { assertSmokeSandboxDown, countedAssert, emitSentinel, freePort, recordSmokeSandbox } from "@cotal-ai/smoke-kit";
import { loadManagerInstanceIdentity, resolveOnPath, seatRecordPath } from "@cotal-ai/workspace";
import { writePluginFixture } from "../../../scripts/plugin-fixture.mjs";
import { shellWord } from "../src/lib/endpoint-errors.js";

const counted = countedAssert(strictAssert);
const assert: typeof strictAssert = counted.assert;
const root = mkdtempSync(join(tmpdir(), "stack-remedy-"));
const project = join(root, "project with spaces"), home = join(root, "home"), fixture = join(root, "fixture");
for (const path of [project, home, fixture, join(root, "tmp"), join(root, "rt")]) mkdirSync(path, { recursive: true, mode: 0o700 });
const repo = join(import.meta.dirname, "../../..");
const packed = process.env.COTAL_REMEDY_TEST_ENTRY;
const packedBin = packed ? resolve(dirname(packed), "../../../../bin") : undefined;
const entry = packed ?? join(repo, "bin/cotal.ts");
const env: NodeJS.ProcessEnv & { COTAL_HOME: string; XDG_CONFIG_HOME: string } = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('COTAL_'))), HOME: home, COTAL_HOME: join(root, "cotal"), XDG_CONFIG_HOME: join(root, "config"), XDG_RUNTIME_DIR: join(root, "rt"), TMPDIR: join(root, "tmp"), COTAL_NO_UPDATE_CHECK: "1", COTAL_SKIP_CONNECTOR_SEED: "1", COTAL_TELEMETRY: "off" };
const sandbox = recordSmokeSandbox({ root: project, cotalHome: env.COTAL_HOME, xdgConfigHome: env.XDG_CONFIG_HOME });
const downFlags = ["--yes", "--with-agents", "--space", "remedy-proof"];
let latest = "99.0.0";
const server = createServer(async (request, response) => {
  if (decodeURIComponent(request.url ?? "") === "/cotal-ai") response.end(JSON.stringify({ name: "cotal-ai", "dist-tags": { latest }, versions: { [latest]: { name: "cotal-ai", version: latest } } }));
  else if (packed) {
    try {
      const upstream = await fetch(`https://registry.npmjs.org${request.url}`, { headers: { accept: request.headers.accept ?? "application/json" } });
      response.writeHead(upstream.status); response.end(Buffer.from(await upstream.arrayBuffer()));
    } catch (error) { response.writeHead(502).end(String(error)); }
  } else response.writeHead(404).end("metadata only");
});
await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
const address = server.address();
if (!address || typeof address === "string") throw new Error("no private registry port");
const registry = `http://127.0.0.1:${address.port}`;
const coreDir = packed ? join(dirname(packed), "../node_modules/@cotal-ai/core") : join(repo, "packages/core");
const core = pathToFileURL(join(coreDir, "dist/index.js")).href;
const coreVersion = JSON.parse(readFileSync(join(coreDir, "package.json"), "utf8")).version as string;
const seat = join(fixture, "seat.mjs");
writeFileSync(seat, `import{CotalEndpoint}from${JSON.stringify(core)};const e=process.env;const ep=new CotalEndpoint({space:e.COTAL_SPACE,servers:e.COTAL_SERVERS,card:{id:e.COTAL_ID,name:e.COTAL_NAME,role:'worker',kind:'agent'},lifecycleUid:e.COTAL_LIFECYCLE_UID,channels:[],consume:false,registerPresence:true});await ep.start();setInterval(()=>{},1000);for(const s of['SIGINT','SIGTERM'])process.on(s,()=>ep.stop().finally(()=>process.exit(0)));`);
const connector = { kind: "connector", name: "stack-remedy-seat", requires: ["node"] };
writePluginFixture(fixture, {
  name: "cotal-stack-remedy-fixture", version: "0.0.1", core: coreVersion, provides: [connector],
  factorySource: `export default host => host.register({...${JSON.stringify(connector)},buildLaunch:o=>({command:process.execPath,args:[${JSON.stringify(seat)}],env:{...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('COTAL_'))),COTAL_SPACE:o.space,COTAL_SERVERS:String(o.servers),COTAL_ID:String(o.id),COTAL_NAME:o.name,COTAL_LIFECYCLE_UID:String(o.lifecycleUid)}})});`,
});
let started = false;
async function cli(args: string[], mode: "default" | "registry" | "replay" = "default"): Promise<{ code: number | null; output: string; stdout: string; stderr: string }> {
  const commandEnv: NodeJS.ProcessEnv = { ...env, ...(mode === "default" ? {} : { npm_config_registry: registry }) };
  const options = { cwd: project, env: commandEnv, stdio: ["ignore", "pipe", "pipe"] as ["ignore", "pipe", "pipe"] };
  let executable = process.execPath;
  if (mode === "replay") {
    assert.ok(packed && packedBin);
    commandEnv.PATH = packedBin + (env.PATH ? delimiter + env.PATH : "");
    // Check again after update, which can replace the bin link. Never use another install on PATH.
    const installed = resolveOnPath("cotal", commandEnv);
    assert.equal(installed, join(packedBin, "cotal"), "replay PATH must select the fixture's installed cotal");
    assert.equal(realpathSync.native(installed), realpathSync.native(packed), "installed cotal must resolve to the packed entry");
    executable = installed;
  }
  const argv = mode === "replay" ? args : [...(packed ? [] : ["--import", import.meta.resolve("tsx")]), entry, ...args];
  assertSmokeSandboxDown(sandbox, args, options);
  const child = spawn(executable, argv, options);
  let output = "", stdout = "", stderr = "";
  child.stdout.on("data", bytes => { stdout += bytes; output += bytes; });
  child.stderr.on("data", bytes => { stderr += bytes; output += bytes; });
  const code = await new Promise<number | null>((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
  return { code, output, stdout, stderr };
}
async function ok(args: string[], mode?: "replay"): Promise<string> { const r = await cli(args, mode); assert.equal(r.code, 0, r.output); return r.output; }
const journal = join(project, ".cotal/stack-controller.json");
function digest(path: string): string { return createHash("sha256").update(readFileSync(path)).digest("hex"); }
function records(): Record<string, string> {
  const result: Record<string, string> = { [journal]: digest(journal) };
  const walk = (path: string) => { for (const e of readdirSync(path, { withFileTypes: true })) { const p = join(path, e.name); if (e.isDirectory()) walk(p); else if (e.isFile() && e.name.endsWith(".json")) result[p] = digest(p); } };
  walk(join(env.COTAL_HOME, "services"));
  return result;
}
async function report(proven: boolean, seats: number): Promise<string> {
  const before = records();
  const r = await cli(["update", "--self", "--stop-agents"], "registry");
  assert.equal(r.code, 1, r.output);
  assert.match(r.output, new RegExp(`: ${seats} seats`));
  assert.deepEqual(records(), before, "the report changes no stack journal or service record");
  if (proven) {
    assert.match(r.output, /Recorded stack root:/);
    assert.match(r.output, /listed seats end and are not restarted/);
    assert.match(r.output, /Nothing was stopped by this command/);
    assert.match(r.output, /cotal down --yes --with-agents --space remedy-proof/);
    assert.match(r.output, /cotal update --self/);
    assert.match(r.output, /cotal up --detach --space remedy-proof --server .* --runtime pty --max-sessions 7/);
    assert.doesNotMatch(r.output, /Cannot determine this Manager's original hosting command/);
  } else {
    assert.match(r.output, /Cannot determine this Manager's original hosting command/);
    assert.doesNotMatch(r.output, /Recorded stack root:/);
  }
  return r.output;
}

async function checkDestructiveSeatRecords(): Promise<void> {
  const space = "remedy-proof";
  const instanceId = loadManagerInstanceIdentity(project, space)?.instanceId;
  assert.ok(instanceId);
  const names = ["remedy-worker", "kept-linked", "kept-asleep"];
  for (const name of names.slice(1)) await ok(["spawn", "--agent", "stack-remedy-seat", "--name", name, "--detach", "--no-events", "--space", space]);
  const ps = JSON.parse(await ok(["ps", "--space", space, "--json"]));
  const seats = ps.result.items as Array<{ name: string; id: string; lifecycleUid: string }>;
  const fixtures = names.map((name, i) => {
    const row = seats.find((seat) => seat.name === name);
    assert.ok(row?.id && row.lifecycleUid, `missing exact managed seat ${name}`);
    const path = seatRecordPath(project, space, name);
    const bytes = JSON.stringify({ version: "cotal-seat-record/v2", instanceId, crashes: [], state: i === 2 ? "asleep" : "live",
      ...(i === 1 ? { agentUid: `ag_${"a".repeat(26)}` } : {}),
      ...(i === 2 ? { sleep: { at: 10, sessionId: "saved", reopen: true } } : {}),
      agent: { space, name, identity: { mode: "open", id: row.id, lifecycleUid: row.lifecycleUid }, launch: {
        runtime: "pty", connector: "stack-remedy-seat", cwd: project, source: { kind: "persona", ref: name, configPath: "/unused", configSha256: "a".repeat(64) }, allowSubscribe: [] },
      dependencies: [], spawner: "operator", startedAt: "2026-01-01T00:00:00Z" } });
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, bytes, { mode: 0o600 });
    return { name, path, bytes };
  });
  const stopped = await cli(["down", ...downFlags, "--json"]);
  assert.equal(stopped.code, 0, stopped.output);
  const out = JSON.parse(stopped.stdout);
  assert.equal(out.outcome, "ok", JSON.stringify(out));
  assert.ok(!existsSync(fixtures[0]!.path), "down removed the exact plain live v2 record");
  assert.deepEqual(out.warnings.filter((warning: { code: string }) => warning.code === "SEAT_RECORD_KEPT").map((warning: { message: string }) => warning.message).sort(),
    fixtures.slice(1).map(({ name, path }) => `The seat record for ${name} was kept at ${path}. Upgrade this Manager to a release that can continue that agent, or start a new agent under another name.`).sort());
  for (const { name, path, bytes } of fixtures.slice(1)) {
    assert.equal(readFileSync(path, "utf8"), bytes);
    assert.ok(stopped.stderr.includes(`The seat record for ${name} was kept at`));
  }
  console.log("destructive down removed the plain live v2 record and reported both byte-identical held records");
}
try {
  await ok(["ext", "add", fixture]);
  await ok(["setup", "--destination", "local", "--harness", "stack-remedy-seat", "--project", project, "--space", "remedy-proof", "--no-input", "--configure-only"]);
  started = true;
  await ok(["up", "--detach", "--space", "remedy-proof", "--server", `nats://127.0.0.1:${await freePort()}`, "--open", "--max-sessions", "7"]);
  const beforeOffline = records();
  const registryBefore = env.npm_config_registry;
  env.npm_config_registry = "http://localhost:1";
  try {
    const start = Date.now();
    const offline = await cli(["update", "--self"]);
    assert.equal(offline.code, 0, offline.output);
    assert.equal(offline.output.trim(), "The registry cannot be reached; nothing was changed.");
    assert.ok(Date.now() - start < 10_000, "an unreachable registry finishes within seconds");
    assert.deepEqual(records(), beforeOffline, "offline update leaves stack and Manager records untouched");
    assert.match(await ok(["status", "--space", "remedy-proof"]), /Manager:.*answering/);
  } finally {
    if (registryBefore === undefined) delete env.npm_config_registry;
    else env.npm_config_registry = registryBefore;
  }
  await report(true, 0);
  await ok(["spawn", "--agent", "stack-remedy-seat", "--name", "remedy-worker", "--detach", "--no-events", "--space", "remedy-proof"]);
  const printed = await report(true, 1);
  const original = readFileSync(journal);
  for (const field of ["home", "host"] as const) {
    const wrong = JSON.parse(original.toString());
    wrong.recovery[field] = field === "home" ? join(root, "another-home") : "0".repeat(64);
    writeFileSync(journal, JSON.stringify(wrong));
    try { await report(false, 1); } finally { writeFileSync(journal, original); }
  }
  const held = `${journal}.test-held`;
  renameSync(journal, held);
  try {
    const r = await cli(["update", "--self", "--stop-agents"], "registry");
    assert.equal(r.code, 1, r.output);
    assert.match(r.output, /Cannot determine this Manager's original hosting command/);
    assert.doesNotMatch(r.output, /Recorded stack root:/);
  } finally { renameSync(held, journal); }
  const moved = JSON.parse(original.toString()); moved.root = join(root, "another-root");
  writeFileSync(journal, JSON.stringify(moved));
  try { await report(false, 1); } finally { writeFileSync(journal, original); }
  const parsed = JSON.parse(original.toString());
  const manager = parsed.members.find((m: { role: string }) => m.role === "manager");
  const instanceDir = join(env.COTAL_HOME, "services", Buffer.from("remedy-proof").toString("hex"), "instances");
  const instancePath = join(instanceDir, `${Buffer.from(manager.instanceId).toString("hex")}.json`);
  const bytes = readFileSync(instancePath), mismatch = JSON.parse(bytes.toString());
  mismatch.value.adapterReadiness.native.instanceId = "wrong-manager-instance";
  writeFileSync(instancePath, JSON.stringify(mismatch));
  try { await report(false, 1); } finally { writeFileSync(instancePath, bytes); }
  const after = await ok(["ps", "--space", "remedy-proof", "--json"]);
  assert.match(after, /remedy-worker/, "all remedy reads leave the real seat running");
  if (packed) {
    const commands = printed.split("\n").filter(line => line.startsWith("    cd ")).map(line => line.trim());
    const steps: string[][] = [
      ["down", ...downFlags],
      ["update", "--self"],
      ["up", "--detach", "--space", "remedy-proof", "--server", parsed.server, "--runtime", "pty",
        "--max-sessions", "7", "--open", "--store-dir", parsed.broker.storeDir],
    ];
    const atRoot = `cd ${shellWord(realpathSync.native(project))} && cotal `;
    assert.deepEqual(commands, steps.map(args => atRoot + args.map(shellWord).join(" ")));
    const version = await ok(["version", "--json"]);
    latest = JSON.parse(version).result.version;
    // A shell startup file can change the environment after the sandbox guard checks it.
    for (const args of steps) await ok(args, "replay");
    const final = JSON.parse(await ok(["ps", "--space", "remedy-proof", "--json"]));
    assert.equal(final.result.items.length, 0, "the exact printed sequence restarts no seats");
    assert.match(await ok(["status", "--space", "remedy-proof"]), /Manager:.*answering/);
    const manifest = JSON.parse(readFileSync(join(env.XDG_CONFIG_HOME, "cotal/extensions/extensions.json"), "utf8"));
    assert.ok(manifest.extensions.filter((entry: { pkg: string }) => entry.pkg.startsWith("@cotal-ai/")).every((entry: { version: string }) => entry.version === latest));
    const finalJournal = JSON.parse(readFileSync(journal, "utf8"));
    assert.notDeepEqual(finalJournal.members.find((row: { role: string }) => row.role === "manager").process, manager.process);
  } else await checkDestructiveSeatRecords();
} finally {
  try {
    if (started) await ok(["down", ...downFlags]);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
  if (existsSync(journal)) assert.equal(JSON.parse(readFileSync(journal, "utf8")).operation.phase, "completed");
  rmSync(root, { recursive: true, force: true });
}
emitSentinel({ passed: counted.cells(), failed: 0 });
