// The app's own request for its list of agent apps, with the real Codex, as an ordinary Windows account. Only the sign-in is made up.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
// Codex asks Windows for the profile folder and not the environment, so the trial uses the account's own. The account is made for it.
const home = realpathSync.native(userInfo().homedir), root = mkdtempSync(join(home, "cs-")), work = join(root, "w"), auth = join(home, ".codex", "auth.json");
for (const d of [home, work, join(home, ".codex"), join(home, "AppData", "Local"), join(home, "AppData", "Roaming"), join(root, "t"), join(root, "d")]) mkdirSync(d, { recursive: true });
writeFileSync(auth, JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: "sk-synthetic" }));
Object.assign(process.env, { USERNAME: userInfo().username });
const env = {};
for (const [k, v] of Object.entries(process.env)) if (!/^(?:COTAL_|CODEX_|OPENAI_|GITHUB_|ACTIONS_|CI$)/.test(k)) env[k] = v;
Object.assign(env, { HOME: home, USERPROFILE: home, COTAL_HOME: join(home, ".cotal"), XDG_CONFIG_HOME: join(home, ".config"), XDG_DATA_HOME: join(home, ".local", "share"), LOCALAPPDATA: join(home, "AppData", "Local"), APPDATA: join(home, "AppData", "Roaming"), TEMP: join(root, "t"), TMP: join(root, "t"), DO_NOT_TRACK: "1", COTAL_ALLOW_CHECKOUT_SEED: "1" });
const entry = join(process.cwd(), "bin", "dist", "cotal.js");
const cotal = (args, input, ms = 300_000) => new Promise((done) => {
  const child = spawn(process.execPath, [entry, ...args], { cwd: work, env, windowsHide: true, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
  let out = "", err = ""; child.stdout.on("data", (d) => out += d); child.stderr.on("data", (d) => err += d);
  const timer = setTimeout(() => child.kill("SIGKILL"), ms);
  child.once("close", (code) => { clearTimeout(timer); done({ code, out: out.trim(), err: err.trim() }); });
  if (input !== undefined) child.stdin.end(input);
});
let bad = 0;
const say = (ok, what, more = "") => { if (!ok) bad++; console.log(`${ok ? "ok  " : "BAD "} ${what}${more ? ` | ${String(more).replace(/\s+/g, " ").slice(0, 1500)}` : ""}`); };
/** Ask the administrator's side for something: 1 and 0 are Developer Mode on and off, reg takes reg.exe away from this account. */
const ask = async (what) => {
  writeFileSync(`${process.env.TRIAL_ASK}.next`, what); renameSync(`${process.env.TRIAL_ASK}.next`, process.env.TRIAL_ASK);
  for (const end = Date.now() + 60_000; existsSync(process.env.TRIAL_ASK);) { if (Date.now() > end) throw new Error("the administrator's side did not answer"); await new Promise((r) => setTimeout(r, 200)); }
};
/** Codex's row in the list that the app shows. */
const row = async () => {
  const { out, err } = await cotal(["daemon", "desktop", "--daemon-home", join(root, "d")], `${JSON.stringify({ op: "agent-apps" })}\n`);
  try { const { result } = JSON.parse(out.split("\n").at(-1)); return result.apps.find(({ name }) => name === "codex") ?? { none: out }; }
  catch { return { none: `${out} ${err}` }; }
};
const show = ({ state, version, obstacle, none }) => JSON.stringify({ state, version, obstacle, none });
const CERTAIN = /^Codex agents can't run on this computer yet\. Windows doesn't let this account make the link/, UNCLEAR = /^Cotal couldn't check whether Windows lets Codex agents use your sign-in\./;
console.log(`account ${userInfo().username}`);
let codex = await row();
say(codex.state === "signed-in" && codex.obstacle?.reason === "Once you connect a space, Cotal checks whether Windows lets Codex agents use your sign-in." && codex.obstacle.setting === undefined, "before the first space the row says when Cotal checks it", show(codex));
const setup = await cotal(["setup", "--destination", "local", "--harness", "codex", "--project", work, "--space", "probe", "--no-input"]);
say(setup.code === 0, "setup", setup.code === 0 ? "" : setup.out + setup.err);
codex = await row();
say(codex.state === "signed-in" && CERTAIN.test(codex.obstacle?.reason) && codex.obstacle.setting === "windows-developer-mode", "Developer Mode off: the row names the setting", show(codex));
await ask("1"); codex = await row();
say(codex.state === "signed-in" && !codex.obstacle, "Developer Mode on: nothing is in the way", show(codex));
await ask("0"); codex = await row();
say(codex.obstacle?.setting === "windows-developer-mode", "off again: the row names it again", show(codex));
renameSync(auth, `${auth}.away`); codex = await row();
say(codex.state === "signed-out" && !codex.obstacle, "without a sign-in the row asks for that and nothing else", show(codex));
renameSync(`${auth}.away`, auth); await ask("reg"); codex = await row();
say(codex.state === "signed-in" && UNCLEAR.test(codex.obstacle?.reason) && codex.obstacle.setting === undefined, "Windows gives no answer: the row says so and names no setting", show(codex));
if (bad) console.log(readdirSync(join(home, ".cotal"), { recursive: true }).slice(0, 60).join(" "));
process.exit(bad ? 1 : 0);
