const cp = require("node:child_process"), { syncBuiltinESMExports } = require("node:module"), { appendFileSync } = require("node:fs"), { basename } = require("node:path");
const zero = Date.now() - Math.round(performance.now());
const note = (what, from, extra) => appendFileSync(process.env.PROBE_LOG, `${String(from - zero).padStart(6)} +${String(Date.now() - from).padStart(5)} ms ${what} ${extra ?? ""}\n`);
const label = (file, args) => { const a = Array.isArray(args) ? args : []; const i = a.indexOf("-EncodedCommand"); const text = i >= 0 ? Buffer.from(a[i + 1], "base64").toString("utf16le") : a.join(" "); return `${basename(String(file))} ${/ScheduledTask|Schedule\.Service/.test(text) ? "the task" : /GetEnvironmentVariable/.test(text) ? "account PATH" : text.replace(/\s+/g, " ").slice(0, 90)}`; };
const { spawn, spawnSync, execFileSync } = cp;
cp.spawnSync = function (file, args, ...rest) { const from = Date.now(), r = spawnSync.call(this, file, args, ...rest); note("sync ", from, label(file, args)); return r; };
cp.execFileSync = function (file, args, ...rest) { const from = Date.now(); try { return execFileSync.call(this, file, args, ...rest); } finally { note("sync ", from, label(file, args)); } };
cp.spawn = function (file, args, ...rest) { const from = Date.now(), child = spawn.call(this, file, args, ...rest); child.once("exit", () => note("async", from, label(file, args))); return child; };
syncBuiltinESMExports();
const parse = JSON.parse; let read = false; JSON.parse = function (text, ...rest) { if (!read && typeof text === "string" && text.startsWith('{"op":')) { read = true; note("the request was read", Date.now()); } return parse.call(this, text, ...rest); };
process.once("exit", () => note("the process ends", Date.now()));
if (process.env.PROBE_MODULES) {
  const { registerHooks } = require("node:module"), { statSync } = require("node:fs"), { fileURLToPath } = require("node:url");
  let count = 0, bytes = 0, reading = 0; const big = [];
  registerHooks({ load(url, context, next) { const from = performance.now(), result = next(url, context); reading += performance.now() - from; count++; if (url.startsWith("file:")) { const size = statSync(fileURLToPath(url)).size; bytes += size; big.push([size, url.split("/").slice(-3).join("/")]); } return result; } });
  process.once("exit", () => note(`modules ${count}, ${Math.round(bytes / 1024)} KB, ${Math.round(reading)} ms in reading them; biggest: ${big.sort((a, b) => b[0] - a[0]).slice(0, 12).map(([size, name]) => `${name} ${Math.round(size / 1024)}K`).join(", ")}`, Date.now()));
}
