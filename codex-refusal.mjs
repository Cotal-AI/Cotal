// A real Codex agent with the real command line, with a stand-in for the model only. CODEX_SYSTEM names Codex's system-wide settings file.
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
const windows = process.platform === "win32";
const root = realpathSync.native(mkdtempSync(join(windows ? userInfo().homedir : "/tmp", "cx-")));
const home = join(root, "h"), work = join(root, "w");
for (const d of [home, work, join(home, ".codex"), join(home, "AppData", "Local"), join(home, "AppData", "Roaming"), join(root, "t")]) mkdirSync(d, { recursive: true, mode: 0o700 });
writeFileSync(join(home, ".codex", "auth.json"), JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: "sk-synthetic" }), { mode: 0o600 });
const seen = [];
const server = createServer((req, res) => {
  let text = ""; req.on("data", (c) => text += c); req.on("end", () => {
    seen.push({ url: `${req.method} ${req.url}`, text });
    if (req.method !== "POST" || !/\/responses$/.test(req.url)) { res.writeHead(404, { "content-type": "application/json" }); res.end("{}"); return; }
    const item = { type: "message", role: "assistant", id: "msg_1", status: "completed", content: [{ type: "output_text", text: "hello from the stand-in", annotations: [] }] };
    const events = [{ type: "response.created", response: { id: "resp_1" } }, { type: "response.output_item.done", output_index: 0, item }, { type: "response.completed", response: { id: "resp_1", output: [item], usage: { input_tokens: 5, input_tokens_details: null, output_tokens: 5, output_tokens_details: null, total_tokens: 10 } } }];
    res.writeHead(200, { "content-type": "text/event-stream" }); for (const e of events) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`); res.end();
  });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
mkdirSync(dirname(process.env.CODEX_SYSTEM), { recursive: true });
writeFileSync(process.env.CODEX_SYSTEM, `openai_base_url = "http://127.0.0.1:${server.address().port}/v1"\n`);
const env = {};
if (windows) Object.assign(process.env, { USERNAME: userInfo().username });
for (const [k, v] of Object.entries(process.env)) if (!/^(?:COTAL_|CODEX_|OPENAI_|GITHUB_|ACTIONS_|CI$)/.test(k)) env[k] = v;
Object.assign(env, { HOME: home, USERPROFILE: home, COTAL_HOME: join(home, ".cotal"), XDG_CONFIG_HOME: join(home, ".config"), XDG_DATA_HOME: join(home, ".local", "share"), LOCALAPPDATA: join(home, "AppData", "Local"), APPDATA: join(home, "AppData", "Roaming"), TMPDIR: join(root, "t"), TEMP: join(root, "t"), TMP: join(root, "t"), DO_NOT_TRACK: "1", COTAL_ALLOW_CHECKOUT_SEED: "1" });
const entry = join(process.cwd(), "bin", "dist", "cotal.js");
const cotal = (args, ms = 240_000) => new Promise((done) => {
  const from = Date.now(), child = spawn(process.execPath, [entry, ...args], { cwd: work, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  let out = "", err = ""; child.stdout.on("data", (d) => out += d); child.stderr.on("data", (d) => err += d);
  const timer = setTimeout(() => child.kill("SIGKILL"), ms);
  let ended; const finish = () => { if (ended) return; ended = true; clearTimeout(timer); done({ code: child.exitCode, text: (out + err).trim(), ms: Date.now() - from }); };
  child.once("close", finish); child.once("exit", () => setTimeout(finish, 3000)); child.once("error", (e) => { err += e; finish(); });
});
let bad = 0;
const say = (ok, what, more = "") => { if (!ok) bad++; console.log(`${ok ? "ok  " : "BAD "} ${what}${more ? ` | ${String(more).replace(/\s+/g, " ").slice(0, 1800)}` : ""}`); };
const until = async (test, ms) => { const end = Date.now() + ms; for (;;) { const hit = await test(); if (hit) return hit; if (Date.now() > end) return undefined; await new Promise((r) => setTimeout(r, 250)); } };
const files = (dir, depth = 7) => { try { return readdirSync(dir, { withFileTypes: true }).flatMap((e) => e.isDirectory() && depth ? files(join(dir, e.name), depth - 1) : [join(dir, e.name)]); } catch { return []; } };
console.log(`account ${userInfo().username}`);
/** Ask the administrator's side for something: 1 and 0 are Developer Mode on and off. */
const say2 = async (what) => { writeFileSync(`${process.env.TRIAL_ASK}.next`, what); renameSync(`${process.env.TRIAL_ASK}.next`, process.env.TRIAL_ASK); if (!await until(() => !existsSync(process.env.TRIAL_ASK), 60_000)) throw new Error("the administrator's side did not answer"); };
const mode = (on) => say2(on ? "1" : "0");
const REFUSAL = "Codex agents can't run on this computer yet. Windows doesn't let this account make the link they need for the sign-in. It allows that when Developer Mode is on";
const flat = (text) => text.replace(/\s+/g, " ");
const homes = () => { try { return readdirSync(join(work, ".cotal", "codex")); } catch { return []; } };
/** The repository's own suite for the check, whose last cells ask the real system. */
const suite = (what) => new Promise((done) => {
  const child = spawn(process.execPath, [join(process.cwd(), "node_modules", "tsx", "dist", "cli.mjs"), "extensions/connector-codex/smoke/sign-in-link.smoke.ts"], { env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  let out = ""; child.stdout.on("data", (d) => out += d); child.stderr.on("data", (d) => out += d);
  child.once("close", (code) => { say(code === 0, `the suite, ${what}`, out.split("\n").filter((l) => /agrees|real try|has a link|passed|✗|rror/.test(l)).join(" ; ")); done(); });
});
await suite("with Developer Mode off");
const setup = await cotal(["setup", "--destination", "local", "--harness", "codex", "--project", work, "--space", "probe", "--no-input"], 400_000);
say(setup.code === 0, `setup (${setup.ms} ms)`, setup.code === 0 ? "" : setup.text);
const up = await cotal(["up", "--root", work, "--space", "probe", "--detach"], 400_000);
say(up.code === 0, `up (${up.ms} ms)`, up.code === 0 ? "" : up.text);
const spawnOne = (name, more = []) => cotal(["spawn", "--space", "probe", "-H", "codex", "--name", name, ...more]);
let r = await spawnOne("early", ["-d"]);
say(r.code !== 0 && flat(r.text).includes(REFUSAL), `Developer Mode off: a managed start is refused (${r.ms} ms)`, r.text);
say(homes().length === 0, "no Codex folder was made for it", homes().join());
let ps = await cotal(["ps", "--space", "probe", "--json"]); say(ps.code === 0 && !ps.text.includes("early"), "and the Manager lists no such agent", ps.text.slice(0, 400));
r = await spawnOne("terminal");
say(r.code !== 0 && flat(r.text).includes(REFUSAL) && homes().length === 0, `a start in the terminal is refused the same way (${r.ms} ms)`, r.text);
await mode(true);
await suite("with Developer Mode on");
r = await spawnOne("cx", ["-d", "--prompt", "FIRST-MARK"]);
say(r.code === 0, `Developer Mode on: the same start works, with the Manager that refused (${r.ms} ms)`, r.code === 0 ? "" : r.text);
say(await until(() => seen.find((s) => s.text.includes("FIRST-MARK")), 90_000), "its first message reaches the model");
const sent = await cotal(["send", "--space", "probe", "--to", "cx", "SECOND-MARK please"]);
say(sent.code === 0 && await until(() => seen.find((s) => s.text.includes("SECOND-MARK")), 90_000), "a message from the mesh reaches the model", sent.text);
const auth = files(join(work, ".cotal")).filter((f) => f.endsWith("auth.json"));
say(auth.length === 1 && lstatSync(auth[0]).isSymbolicLink(), "its folder has a link to the sign-in, no copy", auth.map((f) => f.slice(root.length)).join());
const stop = await cotal(["stop", "cx", "--space", "probe"]); say(stop.code === 0, `the agent stops (${stop.ms} ms)`, stop.code === 0 ? "" : stop.text);
await mode(false);
r = await spawnOne("late", ["-d"]);
say(r.code !== 0 && flat(r.text).includes(REFUSAL) && homes().length === 1, `off again: the same Manager refuses again (${r.ms} ms)`, r.text);
// The key without the setting, as on a computer where it was taken out.
await say2("empty");
await suite("with the setting taken out");
r = await spawnOne("gone", ["-d"]);
say(r.code !== 0 && flat(r.text).includes(REFUSAL) && homes().length === 1, `without the setting the Manager refuses as well (${r.ms} ms)`, r.text);
// Windows gives no answer about Developer Mode: the administrator's side takes reg.exe away from this account.
await say2("reg");
r = await spawnOne("unsure", ["-d"]);
const own = "Cotal couldn't link your Codex sign-in into this agent's own Codex folder: EPERM: operation not permitted, symlink";
say(r.code !== 0 && flat(r.text).includes(own) && !r.text.includes("Developer Mode"), `without an answer the start goes on, and the link that fails stops it (${r.ms} ms)`, r.text);
const linkedNow = files(join(work, ".cotal", "codex")).filter((f) => f.endsWith("auth.json"));
say(homes().length === 2 && linkedNow.length === 1 && lstatSync(linkedNow[0]).isSymbolicLink(), "nothing was copied instead", linkedNow.map((f) => f.slice(root.length)).join());
ps = await cotal(["ps", "--space", "probe", "--json"]); say(ps.code === 0 && !ps.text.includes("unsure"), "and no such agent stays", ps.text.slice(0, 500));
if (bad) {
  console.log(`requests: ${JSON.stringify(seen.map((s) => s.url)).slice(0, 800)}`);
  for (const f of files(root).filter((f) => /\.log$|host.*\.txt$/.test(f) && !/node_modules|nats/.test(f)).slice(0, 12)) console.log(`--- ${f.slice(root.length)}\n${readFileSync(f, "utf8").slice(-2500)}`);
}
const down = await cotal(["down", "--yes"]); say(down.code === 0, "down", down.code === 0 ? "" : down.text);
server.close(); process.exit(bad ? 1 : 0);
