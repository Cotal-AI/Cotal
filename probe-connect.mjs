/** Signs the installed app in to a Cotal host on this computer, turns its spaces on and off, and looks at what the window says meanwhile. The window
 *  is driven over the debugging port of its web view, as a person would use it. */
import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const out = join(dirname(fileURLToPath(import.meta.url)), "out"), exe = join(process.env.LOCALAPPDATA, "Cotal", "cotal-desktop.exe"), PORT = 9333, HOST_PORT = 18080, HOST = `http://127.0.0.1:${HOST_PORT}`, NAME = `127.0.0.1:${HOST_PORT}`;
mkdirSync(out, { recursive: true });
let failed = 0;
const begun = Date.now(), at = () => `${((Date.now() - begun) / 1000).toFixed(1)}s`;
const say = (...all) => console.log(at(), ...all);
const check = (ok, text) => { if (!ok) failed++; say(ok ? "ok  " : "BAD ", text); };
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

const root = join(homedir(), "trial-host"), hostLog = join(out, "host.log"), log = openSync(hostLog, "a");
mkdirSync(root, { recursive: true });
const host = spawn(process.execPath, ["--import", "tsx", "bin/smoke/probe-host.ts", root, String(HOST_PORT)], { cwd: process.env.GITHUB_WORKSPACE, stdio: ["ignore", log, log], windowsHide: true });
for (let i = 0; i < 240 && !existsSync(join(root, "ready")); i++) { if (host.exitCode !== null) break; await wait(500); }
if (!existsSync(join(root, "ready"))) { console.log(readFileSync(hostLog, "utf8").slice(-6000)); throw new Error("the host didn't start"); }
say("the host is ready", new Date().toISOString());
const ask = async (what = "state") => (await fetch(`${HOST}/__trial/${what}`)).json();

spawn(exe, [], { env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${PORT}` }, detached: true, stdio: "ignore" }).unref();
let browser, page;
for (let i = 0; i < 120 && !browser; i++) { try { browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`); } catch { await wait(500); } }
if (!browser) throw new Error("the web view never opened its port");
for (let i = 0; i < 60 && !page; i++) { page = browser.contexts().flatMap(context => context.pages()).find(item => !item.url().startsWith("about:")); if (!page) await wait(500); }
page.on("pageerror", error => { failed++; say("BAD  page error", error.message); });
page.on("console", message => { if (message.type() === "error") say("console", message.text()); });

let shots = 0;
const snap = async name => {
  const file = `${String(++shots).padStart(2, "0")}-${name}`;
  await page.screenshot({ path: join(out, `${file}.png`) }).catch(error => say("no picture", error.message));
  const text = await page.locator("body").ariaSnapshot();
  writeFileSync(join(out, `${file}.txt`), text);
  say(`--- ${file}\n${text}`);
};
/** When the page stood still for longer than a tenth of a second: how long, at which time, and whether anyone could see it. */
const beat = async () => (await page.evaluate(() => (window.__gaps ?? []).splice(0))).map(([ms, when, seen]) => `${ms} ms at ${((when - begun) / 1000).toFixed(1)}s (${seen})`).join(", ") || "never";
await page.evaluate(() => { let last = performance.now(); window.__gaps = []; setInterval(() => { const now = performance.now(); if (now - last > 100) window.__gaps.push([Math.round(now - last), Date.now(), document.visibilityState]); last = now; }, 20); });
const row = name => page.locator(`li[data-row="${name}"]`).first(), runs = name => page.locator(`li[data-row="${name}"][data-operation]`);
const lines = async locator => (await locator.innerText({ timeout: 300 }).catch(() => "")).replaceAll("\n", " | ");
const plain = text => text.replace(/\d+:\d\d/g, "0:00").replace(/\d+ (seconds?|minutes?)/g, "N $1");
/** Every change of what the row and the top of Home say, until nothing runs and nothing changed for `quiet` ms. Answers how long that took. */
const follow = async (name, { quiet = 6_000, limit = 240_000, done = async () => true } = {}) => {
  const from = Date.now();
  let last = "", changed = from;
  while (Date.now() - from < limit) {
    const text = `${await lines(page.locator("#connection-title"))} || ${name}: ${await lines(row(name))}`;
    if (plain(text) !== plain(last)) { last = text; changed = Date.now(); say(`   +${((changed - from) / 1000).toFixed(1)}s ${text}`); }
    if (Date.now() - changed > quiet && !await runs(name).count() && await done()) return changed - from;
    await wait(100);
  }
  say("    it never settled");
  return undefined;
};
const open = async (id, title) => { await page.locator(id).click(); await page.locator(title).waitFor({ timeout: 5_000 }); };
const HOME = ["#view-connection", "main h1"], SETTINGS = ["#view-settings", "#settings-title"];
const toggle = space => page.getByRole("switch", { name: `Use ${space} on this computer` });

await page.locator("main").waitFor({ timeout: 60_000 });
await wait(5_000);
await snap("home");

// Signing in: cancelled once, then approved
const signIn = async () => {
  const before = await ask(), another = page.getByRole("button", { name: "Use another Cotal host" });
  if (await another.count()) await another.click();
  else { await open(...SETTINGS); await snap("settings-before-sign-in"); await page.getByRole("button", { name: /Add account|another Cotal host/i }).first().click(); }
  await page.getByLabel("Cotal host sign-in URL").fill(`${HOST}/api/auth`);
  const from = Date.now();
  await page.locator("form").getByRole("button", { name: "Sign in" }).click();
  await runs(NAME).waitFor({ timeout: 5_000 });
  say("the sign-in shows after", Date.now() - from, "ms");
  let last = "";
  for (; Date.now() - from < 240_000; await wait(100)) {
    const text = await lines(row(NAME));
    if (plain(text) !== plain(last)) { last = text; say(`   +${((Date.now() - from) / 1000).toFixed(1)}s ${text}`); }
    if ((await ask()).codes > before.codes && /TRIAL/.test(text)) break;
    if (!await runs(NAME).count()) break;
  }
  check((await ask()).codes === before.codes + 1, `the app asked for a code, ${Date.now() - from} ms after the press`);
  await wait(6_000);
  say("the browser opened the approval page:", (await ask()).pagesOpened > before.pagesOpened);
};
await signIn();
{
  const from = Date.now();
  await ask("approve");
  await open(...HOME);
  await row("Rocket").waitFor({ timeout: 120_000 }).catch(() => undefined);
  check(await row("Rocket").count() === 1, `the spaces are listed ${Date.now() - from} ms after the approval`);
  await wait(3_000);
  await snap("signed-in");
}

const wanted = async space => (await ask()).desired.includes(space);
const turnOn = async (label, id) => {
  const from = Date.now();
  await toggle(label).click();
  await wait(50);
  say(label, "shows the change after", Date.now() - from, "ms:", await toggle(label).isChecked());
  const took = await follow(label);
  check(took !== undefined && await wanted(id) && await toggle(label).isChecked(), `${label} is on, after ${took} ms`);
  await snap(`${label}-on`);
};
/** Turn a space on while the host is away for `away` ms, and press nothing after that. */
const whileAway = async (label, id, how, away) => {
  const from = Date.now(), shown = async () => `${await lines(page.locator("#connection-title"))} || ${label}: ${await lines(row(label))}`;
  await ask(how);
  say(`--- the host is ${how}, and ${label} is turned on`);
  await toggle(label).click();
  let last = "", back;
  for (; Date.now() - from < away + 300_000; await wait(100)) {
    const text = await shown().catch(() => "");
    if (plain(text) !== plain(last)) { last = text; say(`   +${((Date.now() - from) / 1000).toFixed(1)}s ${text}`); }
    if (!back && Date.now() - from > away) { await snap(`${label}-${how}`); await ask("up"); back = Date.now(); say(`   +${((Date.now() - from) / 1000).toFixed(1)}s the host answers again`); }
    if (back && / \| Connected\./.test(text)) break;
    if (back && Date.now() - back > 120_000 && !await runs(label).count()) break;
  }
  const text = await shown(), state = await ask();
  check(/ \| Connected\./.test(text), `${label} connected by itself ${Date.now() - back} ms after the host was back: ${text}`);
  say("wanted at the host:", state.desired.join(", ") || "nothing");
  await snap(`${label}-after`);
};
await whileAway("Rocket", "rocket-trial", "silent", 75_000);
await whileAway("Harbor", "harbor-trial", "down", 75_000);
say("the host saw", JSON.stringify(await ask()));
// What the service and its agent hosts wrote down, to read beside the times above
const home = join(process.env.LOCALAPPDATA, "Cotal"), logs = join(out, "logs");
for (const file of readdirSync(home, { recursive: true, withFileTypes: true })) if (file.isFile() && file.name.endsWith(".log") && !/node_modules/.test(file.parentPath)) {
  const path = join(file.parentPath, file.name), to = join(logs, path.slice(home.length + 1));
  mkdirSync(dirname(to), { recursive: true }); cpSync(path, to); say("log", path.slice(home.length + 1), statSync(path).size);
}
say(failed ? `${failed} BAD` : "nothing bad");
await browser.close().catch(() => undefined);
host.kill();
process.exit(failed ? 1 : 0);
