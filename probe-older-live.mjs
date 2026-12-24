// Trial, not for merge: the app's list of agent apps on a computer whose connector list an older version wrote.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync } from "node:fs";
import { join } from "node:path";
const overlay = process.argv[2], win = process.platform === "win32";
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_") && key.toUpperCase() !== "PSMODULEPATH")); env.DO_NOT_TRACK = "1";
const sh = (file, args) => spawnSync(file, args, { env, encoding: "utf8", shell: win, stdio: ["ignore", "pipe", "pipe"], timeout: 600_000 });
const root = sh("npm", ["root", "-g"]).stdout.trim(), pkg = join(root, "cotal-ai"), entry = join(pkg, "dist", "cotal.js");
const add = version => { const done = sh("npm", ["install", "-g", `cotal-ai@${version}`, "--allow-scripts=cotal-ai"]); if (done.status !== 0) throw new Error(`${version}: ${done.stderr.slice(-800)}`); };
const cotal = (args, input) => spawnSync(process.execPath, [entry, ...args], { env, encoding: "utf8", input: input ?? "", timeout: 600_000, windowsHide: true, maxBuffer: 1 << 26 });
const bad = []; const expect = (name, ok, detail) => { console.log(`${ok ? "ok  " : "BAD "} ${name}`); if (!ok) { bad.push(name); console.log(JSON.stringify(detail)); } };
const list = () => { const done = cotal(["daemon", "desktop"], '{"op":"agent-apps"}\n'); const last = JSON.parse(done.stdout.trim().split("\n").at(-1)); return { apps: last.result?.apps, management: last.result?.management, error: last.error }; };
const brief = shown => shown.apps?.map(app => `${app.title}: ${app.state}, install ${app.install?.source ?? "none"}`) ?? shown.error;

add("0.182.0");
const seeded = cotal(["ext", "seed"]);
console.log(`0.182.0 seed: exit ${seeded.status} ${seeded.stderr.slice(-300)}`);
add("0.228.0");
const before = list(); console.log("published 0.228.0:", JSON.stringify(brief(before)), before.management);
const missing = shown => (shown.apps ?? []).filter(app => app.state === "missing");
expect("reproduced: the published app offers no installer", missing(before).length >= 4 && missing(before).every(app => !app.install), before);
cpSync(join(overlay, "bin"), join(pkg, "dist"), { recursive: true, force: true });
const after = list(); console.log("with the change:", JSON.stringify(brief(after)), after.management);
expect("the app offers Codex from its maker", after.apps?.find(app => app.name === "codex")?.install?.source === "chatgpt.com", after);
expect("every other app has its title and its installer where its maker has one", missing(after).every(app => app.title !== app.name && (app.install || win)), after);
const done = cotal(["daemon", "desktop"], '{"op":"agent-app-install","name":"codex"}\n');
const last = JSON.parse(done.stdout.trim().split("\n").at(-1));
expect("Codex installs from there", last.ok === true && last.result?.app?.state !== "missing", last);
console.log(bad.length ? `BAD ${bad.length}` : "every check passed"); process.exit(bad.length ? 1 : 0);
