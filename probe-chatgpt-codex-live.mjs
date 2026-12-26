// Agents of a real Manager on a computer that has only the ChatGPT desktop app, then also an installed Codex. Codex is the real one and the
// app's folder is laid out by hand: no desktop app runs here. Only the model is a stand-in. CODEX_SYSTEM names Codex's system-wide settings.
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { delimiter, dirname, join } from "node:path";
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

// The app is installed for everyone. The workflow made its folder and gave it to this account, so this script can play its installer.
const app = "/usr/lib/chatgpt", real = realpathSync(process.argv[2]), alone = join(home, ".local", "bin");
const put = (folder) => { mkdirSync(folder, { recursive: true }); cpSync(dirname(real), folder, { recursive: true }); };
mkdirSync(alone, { recursive: true, mode: 0o700 });
const path = env.PATH; env.PATH = [alone, path].join(delimiter);
/** The Codex programs that run now, by the place they were started from. Nothing else about a process is read or shown. */
const running = () => [...new Set(readdirSync("/proc").filter((p) => /^\d+$/.test(p)).flatMap((p) => {
  try { const file = realpathSync(`/proc/${p}/exe`); return file.startsWith(app + "/") ? ["app"] : file.startsWith(join(root, "standalone") + "/") ? ["standalone"] : /codex/i.test(file) ? [`elsewhere: ${file}`] : []; } catch { return []; }
}))].join();
const start = async (name) => {
  const mark = `${name.toUpperCase()}-MARK`, r = await cotal(["spawn", "--space", "probe", "-H", "codex", "-d", "--name", name, "--json", "--prompt", mark]);
  const answered = r.code === 0 && !!(await until(() => seen.find((s) => s.text.includes(mark)), 90_000));
  return { code: r.code, answered, ran: running(), said: r.text, ms: r.ms };
};
const ran = (r, what, want) => say(r.answered && r.ran === want, `${what} (${r.ms} ms)`, r.answered && r.ran === want ? r.ran : JSON.stringify(r));
const stop = async (name) => { const r = await cotal(["stop", name, "--space", "probe"]), gone = await until(() => running() === "", 20_000); say(r.code === 0 && gone, `${name} stops`, r.code === 0 ? "" : r.text); };
console.log(`info Codex running before: ${running() || "none"}`);
put(join(app, "resources"));
const seed = await cotal(["ext", "seed"], 400_000);
say(seed.code === 0, `the connectors are set up (${seed.ms} ms)`, seed.code === 0 ? "" : seed.text);
const status = await cotal(["status", "--json"]); let row; try { const s = JSON.parse(status.text); row = (s.machine ?? s.result?.machine).connectors.find((c) => c.name === "codex"); } catch { row = status.text.slice(-400); }
say(JSON.stringify(row?.missing) === '["codex"]', "cotal status looks for the installed command only", JSON.stringify(row));
const made = await cotal(["space", "create", "probe", "--root", work, "--json"]);
say(made.code === 0, "the space is prepared", made.code === 0 ? "" : made.text);
const up = await cotal(["up", "--root", work, "--space", "probe", "--detach"], 400_000);
say(up.code === 0, `the space starts with a Manager (${up.ms} ms)`, up.code === 0 ? "" : up.text);
try {
  ran(await start("first"), "with only the app, an agent runs the app's Codex", "app");
  const pids = readdirSync("/proc").filter((p) => /^\d+$/.test(p)).filter((p) => { try { return realpathSync(`/proc/${p}/exe`).startsWith(app + "/"); } catch { return false; } });
  const own = pids.map((p) => (readFileSync(`/proc/${p}/environ`, "utf8").split("\0").find((v) => v.startsWith("PATH=")) ?? "").includes(app));
  say(pids.length > 0 && !own.includes(true), "the agent's PATH doesn't have the app's folder", `${pids.length} processes`);
  const sent = await cotal(["send", "--space", "probe", "--to", "first", "SECOND-MARK please"]);
  say(sent.code === 0 && await until(() => seen.find((s) => s.text.includes("SECOND-MARK")), 90_000), "a message from the mesh reaches the model", sent.code === 0 ? "" : sent.text);
  await stop("first");
  // The app updates: its installer puts the next one at the same place.
  put(join(app, "next")); rmSync(join(app, "resources"), { recursive: true }); renameSync(join(app, "next"), join(app, "resources"));
  ran(await start("second"), "after an update of the app, the same Manager starts the new one", "app");
  await stop("second");
  put(join(root, "standalone")); symlinkSync(join(root, "standalone", "codex"), join(alone, "codex"));
  ran(await start("third"), "a Codex that was installed later wins at the next start", "standalone");
  await stop("third");
  rmSync(join(alone, "codex"));
  const gone = await start("fourth");
  say(gone.code !== 0 && running() === "", "when that install goes away, the app's Codex is not taken for it", gone.said);
} finally {
  const down = await cotal(["down", "--space", "probe", "--with-agents", "--yes"]);
  say(down.code === 0, "the space stops", down.code === 0 ? "" : down.text);
  if (bad) {
    console.log(`requests: ${JSON.stringify(seen.map((s) => s.url)).slice(0, 800)}`);
    for (const f of files(root).filter((f) => /\.log$|host.*\.txt$/.test(f) && !/node_modules|nats/.test(f)).slice(0, 12)) console.log(`--- ${f.slice(root.length)}\n${readFileSync(f, "utf8").slice(-2500)}`);
  }
  server.close();
}
console.log(bad ? `${bad} BAD` : "all ok");
process.exit(bad ? 1 : 0);
