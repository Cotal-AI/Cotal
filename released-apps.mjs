// Trial, not for merge: what the published Windows app does with agent apps installed by npm, and with a saved copy another account can write.
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
const [setup, packages] = process.argv.slice(2);
const root = join(process.env.LOCALAPPDATA, "Cotal"), node = join(root, "node.exe"), cli = join(root, "runtime", "dist", "cotal.js"), library = join(root, "runtime", "node_modules", "@cotal-ai");
const say = (name, value) => console.log(`PROBE ${name}: ${typeof value === "string" ? value : JSON.stringify(value)}`);
const attempt = async (name, run) => { try { say(name, await run()); } catch (error) { say(name, `FAILED ${error.message.split("\n").slice(0, 2).join(" | ")}`); } };
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_") && !["NODE_OPTIONS", "NODE_PATH", "PSModulePath"].includes(key))); env.DO_NOT_TRACK = "1";
if (process.argv[4] !== "library") {
  say("setup", { exit: spawnSync(setup, ["/S"], { env, stdio: "inherit", timeout: 420_000 }).status });
  say("installed", JSON.parse(readFileSync(join(cli, "..", "..", "package.json"), "utf8")).version);
  for (const app of ["claude", "codex"]) say(`${app} on PATH`, spawnSync("where.exe", [app], { env, encoding: "utf8" }).stdout.trim().split(/\r?\n/));
  const bridge = request => new Promise(resolve => {
    const child = spawn(node, [`\\\\?\\${cli}`, "daemon", "desktop"], { env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    let out = "", err = ""; child.stdout.setEncoding("utf8").on("data", text => { out += text; }); child.stderr.setEncoding("utf8").on("data", text => { err += text; });
    const timer = setTimeout(() => child.kill(), 600_000);
    child.on("close", () => { clearTimeout(timer); const frames = out.split(/\r?\n/).filter(Boolean).map(line => { try { return JSON.parse(line); } catch { return {}; } }); resolve(frames.find(frame => frame.event === "result") ?? { none: true, out: out.slice(-800), err: err.slice(-800) }); });
    child.stdin.end(`${JSON.stringify(request)}\n`);
  });
  const seed = await new Promise(resolve => execFile(node, [cli, "ext", "seed"], { env, windowsHide: true, timeout: 900_000, maxBuffer: 1 << 24 }, (error, _out, stderr) => resolve({ exit: error ? error.code ?? null : 0, ...(error ? { tail: stderr.slice(-400) } : {}) })));
  say("connectors", seed);
  for (const name of ["claude", "codex"]) { const set = await bridge({ op: "agent-app-setup", name }); say(`${name}: Set up chats in the app`, set.ok === true ? "ok" : JSON.stringify(set).slice(0, 500)); }
  // The library part runs on the app's own Node.
  process.exit(spawnSync(node, [process.argv[1], setup, packages, "library"], { env, stdio: "inherit", timeout: 1_200_000 }).status ?? 1);
}
const temporary = realpathSync.native(mkdtempSync(join(tmpdir(), "released-")));
for (const [name, folder] of Object.entries({ CLAUDE_CONFIG_DIR: "claude", COTAL_HOME: "cotal", CODEX_HOME: "codex", XDG_CONFIG_HOME: "config" })) { process.env[name] = join(temporary, folder); mkdirSync(process.env[name], { recursive: true }); }
const found = Object.fromEntries(["claude", "codex"].map(app => [app, process.env.PATH.split(";").map(folder => join(folder, `${app}.cmd`)).find(existsSync)]));
say("npm command files", found);
const load = path => import(pathToFileURL(path).href);
await load(join(packages, "node_modules", "@cotal-ai", "connector-claude-code", "dist", "index.js")); await load(join(packages, "node_modules", "@cotal-ai", "connector-codex", "dist", "index.js"));
const { registry } = await load(join(packages, "node_modules", "@cotal-ai", "core", "dist", "index.js"));
const codex = registry.resolve("connector", "codex"), request = { resolvedBinaries: { codex: found.codex }, resolvedPath: process.env.PATH };
await attempt("codex model list", async () => `${(await codex.listModels(request)).models.length} models`);
await attempt("claude model list", async () => `${(await registry.resolve("connector", "claude").listModels({ resolvedBinaries: { claude: found.claude }, resolvedPath: process.env.PATH })).models.length} models`);
for (let round = 1; round <= 5; round++) await attempt(`codex skill list ${round}`, async () => `${(await codex.commands.list({ cwd: temporary, ...request })).commands.length} skills`);
await new Promise(done => setTimeout(done, 3000));
say("codex temporary folders left", readdirSync(tmpdir()).filter(name => name.startsWith("cotal-codex-skills-")).length);

const { claimSnapshotLocks, snapshotUpdateClosure } = await load(join(library, "cli", "dist", "lib", "update-snapshot.js")), workspace = await load(join(library, "workspace", "dist", "index.js"));
const config = join(process.env.XDG_CONFIG_HOME, "cotal"), saved = join(config, ".update-snapshot-RELEASE"), users = "*S-1-5-32-545";
const stamps = from => ["seed", "extensions"].map(name => { try { return readFileSync(join(from, name, "stamp"), "utf8"); } catch (error) { return error.code; } }).join(" ");
const restore = () => snapshotUpdateClosure(claimSnapshotLocks(saved)).restore();
for (const place of ["", "seed", join("extensions", "stamp")]) {
  for (const [from, text] of [[config, "live"], [saved, "saved"]]) for (const name of ["seed", "extensions"]) { mkdirSync(join(from, name), { recursive: true, mode: 0o700 }); writeFileSync(join(from, name, "stamp"), text); }
  workspace.writeUpdateRecovery({ previous: "1.0.0", target: "2.0.0", installed: "2.0.0", phase: "paused", snapshot: saved, reason: "trial" });
  const release = workspace.claimUpdateClosureAccess(true), open = join(saved, place);
  execFileSync("icacls", [open, "/grant", `${users}:(M)`]);
  await attempt(`restore with ${place || "the saved copy itself"} open to other accounts`, () => { restore(); return `RESTORED, live now ${stamps(config)}`; });
  say("live files after it", stamps(config));
  if (existsSync(open)) execFileSync("icacls", [open, "/remove:g", users]);
  release(); workspace.clearUpdateRecovery();
  execFileSync("cmd.exe", ["/c", "rmdir", "/s", "/q", config]);
}
process.exit(0);
