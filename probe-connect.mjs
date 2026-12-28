/** Signs the installed app in to a Cotal host on this computer, turns its spaces on and off, and looks at what the window says meanwhile. The window
 *  is driven over the debugging port of its web view, as a person would use it. */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
// npm can't reach its registry from here on: the connection is refused, or nothing ever answers.
if (process.env.REGISTRY) writeFileSync(join(homedir(), ".npmrc"), `registry=${process.env.REGISTRY === "refuses" ? "http://127.0.0.1:4879/" : "http://10.255.255.1/"}\n`);
if (process.env.PLANTED) {
  // As 0.238.0 leaves it, before the app starts for the first time: after one npm run that failed, or after Stop during one.
  const record = process.env.PLANTED === "failed" ? { phase: "ambiguous", owner: 5924, nonce: "db433458bb74b49afc91f41d", operation: "extension npm mutation", reason: "Windows npm intermediary exited 1; descendant completion is unproved" }
    : { phase: "live", owner: 59244, pid: 59248, intermediary: true, nonce: "db433458bb74b49afc91f41d", operation: "extension npm mutation" };
  mkdirSync(join(process.env.APPDATA, "Cotal"), { recursive: true });
  writeFileSync(join(process.env.APPDATA, "Cotal", ".extensions.lock.npm-child"), `${JSON.stringify(record)}\n`);
}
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
const follow = async (name, { quiet = 6_000, limit = 480_000, done = async () => true } = {}) => {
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

// Signing in, approved ten seconds after the code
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
await wait(4_000); // With the six seconds before: a person who opens the page, looks and approves.
{
  const from = Date.now();
  await ask("approve");
  await open(...HOME);
  await row("Rocket").waitFor({ timeout: 120_000 }).catch(() => undefined);
  check(await row("Rocket").count() === 1, `the spaces are listed ${Date.now() - from} ms after the approval`);
  await wait(3_000);
  await snap("signed-in");
}

/** The mark that an earlier npm run ended in a way that nobody can prove. */
function marks() {
  const found = [];
  const walk = (dir, depth) => {
    let list = [];
    try { list = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const item of list) { if (item.name.endsWith(".npm-child")) found.push(join(dir, item.name)); else if (item.isDirectory() && depth < 4 && item.name !== "node_modules") walk(join(dir, item.name), depth + 1); }
  };
  for (const root of [process.env.LOCALAPPDATA, process.env.APPDATA, join(homedir(), ".config")]) walk(root, 0);
  return found.map(file => `${file}: ${readFileSync(file, "utf8")}`);
}

// Spaces: on, on and cancelled, on again, off
const wanted = async space => (await ask()).desired.includes(space);
const turnOn = async (label, id) => {
  const from = Date.now();
  await toggle(label).click();
  await wait(50);
  say(label, "shows the change after", Date.now() - from, "ms:", await toggle(label).isChecked());
  const took = await follow(label);
  const says = await lines(row(label));
  check(took !== undefined && await wanted(id) && await toggle(label).isChecked() && !/didn't|couldn't|can't/i.test(says), `${label} is on, after ${took} ms: ${says}`);
  await snap(`${label}-on`);
};
say("marks:", marks());
const service = page.locator('li[data-row="Background service"]').first(), working = () => runs("Background service").count(), title = () => page.locator("#service-portrait").innerText();
const act = async (label, words, asks = true) => {
  await open(...SETTINGS);
  const from = Date.now();
  await service.getByRole("button", { name: label }).first().click();
  if (asks) { const question = service.getByRole("group"); await question.waitFor({ timeout: 10_000 }); say(label, "asks:", await lines(question)); await question.getByRole("button").first().click(); }
  while (Date.now() - from < 180_000 && (await working() || !words.test(await title()))) await wait(200);
  check(words.test(await title()), `${label}: "${await title()}" after ${Date.now() - from} ms`);
  await open(...HOME);
};
/** What an npm run that didn't finish leaves in Cotal's folder. */
const left = () => { try { return readdirSync(join(process.env.APPDATA, "Cotal")).filter(name => /^\.s-|^\.extensions/.test(name)); } catch { return []; } };
/** Why, in the service's own words, and what a repair by hand says. */
const why = () => {
  const app = join(process.env.LOCALAPPDATA, "Cotal"), logs = [];
  const walk = (dir, depth) => { let list = []; try { list = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const item of list) { if (/^daemon.*\.log$/.test(item.name)) logs.push(join(dir, item.name)); else if (item.isDirectory() && depth < 5 && !["node_modules", "runtime"].includes(item.name)) walk(join(dir, item.name), depth + 1); } };
  for (const dir of [app, join(process.env.APPDATA, "Cotal"), join(process.env.APPDATA, "ai.cotal.desktop"), join(homedir(), ".cotal")]) walk(dir, 0);
  for (const file of logs) console.log(`== ${file}\n${readFileSync(file, "utf8").slice(-5000)}`);
  try { console.log("== seed", readdirSync(join(process.env.APPDATA, "Cotal", "seed")).join(" "), readFileSync(join(process.env.APPDATA, "Cotal", "seed", "reconcile.cursor.json"), "utf8")); } catch (error) { console.log(String(error)); }
  for (const flags of [[], ["--repair"]]) {
    const run = spawnSync(join(app, "node.exe"), [join(app, "runtime", "dist", "cotal.js"), "ext", "seed", ...flags], { encoding: "utf8", timeout: 240_000, windowsHide: true });
    console.log(`== ext seed ${flags}: ${run.status} ${run.signal}\n${run.stdout}\n${run.stderr}`);
  }
};
const serviceLog = () => {
  const spaces = join(process.env.LOCALAPPDATA, "Cotal", "daemon"), found = [];
  const walk = (dir, depth) => { let list = []; try { list = readdirSync(dir, { withFileTypes: true }); } catch { return; } for (const item of list) { if (item.name === "manager.log") found.push(join(dir, item.name)); else if (item.isDirectory() && depth < 4 && item.name !== "node_modules" && item.name !== "mr") walk(join(dir, item.name), depth + 1); } };
  walk(spaces, 0);
  for (const file of found) { const text = readFileSync(file, "utf8"); writeFileSync(join(out, `${file.slice(spaces.length + 1).replace(/[^a-z0-9-]+/gi, "_")}.txt`), text); console.log(`== ${file}\n${text.slice(0, 20_000)}`); }
  for (const name of ["daemon.previous.log", "daemon.log"]) { const file = join(process.env.LOCALAPPDATA, "Cotal", "daemon", name); if (existsSync(file)) { const text = readFileSync(file, "utf8"); writeFileSync(join(out, name), text); console.log(`== ${file}\n${text.slice(-60_000)}`); } }
};
process.on("uncaughtException", error => { console.log(error); try { serviceLog(); } catch {} process.exit(1); });
const end = async () => {
  say("left:", left());
  serviceLog();
  say(failed ? `${failed} BAD` : "nothing bad");
  await browser.close().catch(() => undefined);
  host.kill();
  process.exit(failed ? 1 : 0);
};
const NAMES = ["Rocket", "Harbor", "Garden", "Orbit", "Meadow"], id = name => `${name.toLowerCase()}-trial`;
/** What each of these rows says as it changes, until all of them are connected. Answers the time of each. */
const together = async (names, from, limit = 300_000) => {
  const last = new Map(), on = new Map();
  while (Date.now() - from < limit && on.size < names.length) {
    for (const name of names) {
      const text = await lines(row(name));
      if (plain(text) !== plain(last.get(name) ?? "")) { last.set(name, text); say(`   +${((Date.now() - from) / 1000).toFixed(1)}s ${name}: ${text}`); }
      if (/Connected/.test(text) && !on.has(name)) on.set(name, Date.now() - from);
    }
    await wait(100);
  }
  return on;
};
const written = async (space, enabled, since) => (await ask()).changes.find(change => change.space === id(space) && change.enabled === enabled && change.at >= since)?.at;
/** Until the account has been asked for it. */
const until = async (space, enabled, since, limit = 200_000) => { while (Date.now() - since < limit) { const at = await written(space, enabled, since); if (at) return at - since; await wait(100); } return undefined; };
await turnOn("Rocket", id("Rocket"));
const segment = name => `space.${Buffer.from(id(name)).toString("hex")}`;
/** Written when the agent host of a space has opened its control connection. It names that host's process. */
/** Written just before the service starts the agent host of a space. */
const launched = name => { try { return readFileSync(join(process.env.LOCALAPPDATA, "Cotal", "daemon", segment(name), "manager-task.json"), "utf8"); } catch { return undefined; } };
const opened = name => { try { return readFileSync(join(process.env.LOCALAPPDATA, "Cotal", "daemon", segment(name), "manager-task.json.pid"), "utf8"); } catch { return undefined; } };
await turnOn("Meadow", id("Meadow"));
{
  const from = Date.now();
  for (const name of ["Harbor", "Garden", "Orbit"]) { await toggle(name).click(); await wait(200); }
  const on = await together(["Harbor", "Garden", "Orbit"], from);
  check(on.size === 3, "all five spaces are on");
}
// During each Restart one space is turned off, a little later after its new host was launched than the one before. The press reaches the host
// some seconds later, because the window asks for the agents first and the account is told.
for (const [name, after] of [["Meadow", 0], ["Orbit", 500], ["Garden", 1000], ["Harbor", 1500], ["Meadow", 2000], ["Orbit", 2600], ["Garden", 700], ["Harbor", 200]]) {
  if (!await toggle(name).isChecked({ timeout: 5_000 }).catch(() => false)) await turnOn(name, id(name));
  await wait(3_000);
  const before = opened(name), former = launched(name), begun = Date.now();
  let at, sent, over = false;
  const watch = (async () => { while (!over && Date.now() - begun < 90_000) { const now = opened(name); if (now !== undefined && now !== before) { at = Date.now(); return; } if (sent === undefined) { const record = launched(name); if (record !== undefined && record !== former) sent = Date.now(); } await wait(10); } })();
  await open(...SETTINGS);
  await service.getByRole("button", { name: "Restart" }).first().click();
  const ask = service.getByRole("group"); await ask.waitFor({ timeout: 10_000 });
  await ask.getByRole("button").first().click();
  await open(...HOME);
  let seen = "";
  const look = async from => { const now = await lines(row(name)).catch(() => "(no row)"); if (plain(now) !== plain(seen)) { seen = now; say(`   +${((Date.now() - from) / 1000).toFixed(1)}s ${name}: ${now}`); } };
  while (sent === undefined && Date.now() - begun < 90_000) { await look(begun); await wait(20); }
  if (sent === undefined) { check(false, `${name}: its new host was never launched`); over = true; continue; }
  while (Date.now() - sent < after) await wait(10);
  const text = await lines(row(name)), question = row(name).getByRole("group");
  const clicked = await toggle(name).click({ timeout: 10_000 }).then(() => true, () => false);
  if (!clicked) { check(false, `${name}: its switch could not be pressed: ${await lines(row(name)).catch(() => "(no row)")}`); continue; }
  const pressed = Date.now();
  let confirmed;
  // Over when the row has no operation, no question and its switch is off.
  while (Date.now() - pressed < 200_000) {
    if (confirmed === undefined && await question.count()) { say(name, "asks:", await lines(question).catch(() => "")); await question.getByRole("button", { name: "Turn off" }).click({ timeout: 3_000 }).then(() => { confirmed = Date.now(); }, () => undefined); }
    await look(pressed);
    if (!await runs(name).count() && !await question.count() && !await toggle(name).isChecked({ timeout: 300 }).catch(() => true)) break;
    await wait(50);
  }
  const ended = Date.now() - (confirmed ?? pressed), last = confirmed ?? pressed;
  over = true; await watch;
  check(ended < 20_000, `${name}, turned off ${last - sent} ms after its new host was launched${confirmed ? "" : " (no question)"}, which opened its connection ${at === undefined ? "never" : `${at - last} ms after that`}: over after ${ended} ms. Before: ${text}. Now: ${await lines(row(name)).catch(() => "(no row)")}`);
  await open(...SETTINGS);
  for (const from = Date.now(); Date.now() - from < 120_000 && (await working() || !/^Running/.test(await title()));) await wait(200);
  say("the service says:", await title());
  await open(...HOME);
}
await snap("after-the-rounds");
// None of them left anything behind that keeps the space from being turned on again.
for (const name of ["Orbit", "Meadow"]) if (!await toggle(name).isChecked({ timeout: 30_000 }).catch(() => false)) await turnOn(name, id(name));
await end();
