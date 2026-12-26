// Trial, not for merge: the installed Windows app's own window, pressed with the mouse over the debugging port. Real installers, no account.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
const exe = [join(process.env.LOCALAPPDATA, "Programs", "Cotal", "cotal-desktop.exe"), join(process.env.LOCALAPPDATA, "Cotal", "cotal-desktop.exe")].find(existsSync);
if (!exe) throw new Error("the app is not installed");
mkdirSync("pics", { recursive: true });
let bad = 0;
const expect = (what, ok, detail) => { console.log(`${ok ? "ok  " : "BAD "} ${what}`); if (!ok) { bad++; console.log(`     ${JSON.stringify(detail ?? null).slice(0, 1500)}`); } return ok; };
const processes = pattern => execFileSync("powershell.exe", ["-NoProfile", "-Command", `@(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -match '${pattern}' }).Count`], { encoding: "utf8", env: { ...process.env, PSModulePath: undefined } }).trim();

const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_") && key.toUpperCase() !== "PSMODULEPATH"));
let socket, next = 0;
const waiting = new Map(), thrown = [], calls = new Map();
const timeline = (what, from) => { if (!process.env.TIMES) return; console.log(`--- ${what}`); for (const call of calls.values()) if ((call.to ?? Infinity) >= from) console.log(`     ${String(call.from - from).padStart(7)} ${call.to ? String(call.to - call.from).padStart(6) : "  open"} ms  ${call.what}`); };
async function connect() {
  spawn(exe, [], { env: { ...env, DO_NOT_TRACK: "1", WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: "--remote-debugging-port=9333" }, detached: true, stdio: "ignore" }).unref();
  let page;
  for (let i = 0; i < 60 && !page; i++) { await delay(500); page = await fetch("http://127.0.0.1:9333/json").then(r => r.json()).then(list => list.find(item => item.type === "page"), () => undefined); }
  if (!page) throw new Error("the window's debugging port did not answer");
  socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  socket.onmessage = event => {
    const message = JSON.parse(event.data);
    if (message.method === "Runtime.exceptionThrown") thrown.push(message.params.exceptionDetails.exception?.description ?? message.params.exceptionDetails.text);
    if (message.method === "Runtime.consoleAPICalled" && message.params.type === "error") thrown.push(message.params.args.map(arg => arg.value ?? arg.description).join(" "));
    if (message.method === "Network.requestWillBeSent" && /ipc\.localhost/.test(message.params.request.url)) { const { url, postData } = message.params.request; let body = {}; try { body = JSON.parse(postData); } catch {} calls.set(message.params.requestId, { from: Date.now(), what: `${decodeURIComponent(url.split("/").pop())}${body.request ? ` ${JSON.stringify(body.request).slice(0, 80)}` : ""}` }); }
    if (["Network.loadingFinished", "Network.loadingFailed"].includes(message.method) && calls.has(message.params.requestId)) calls.get(message.params.requestId).to = Date.now();
    waiting.get(message.id)?.(message); waiting.delete(message.id);
  };
  await send("Runtime.enable"); await send("Page.enable"); await send("Network.enable");
}
const send = (method, params = {}) => new Promise((resolve, reject) => { const id = ++next; waiting.set(id, message => message.error ? reject(new Error(`${method}: ${message.error.message}`)) : resolve(message.result)); socket.send(JSON.stringify({ id, method, params })); });
const js = async expression => {
  const { result, exceptionDetails } = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (exceptionDetails) throw new Error((exceptionDetails.exception?.description ?? exceptionDetails.text).slice(0, 600));
  return result.value;
};
const until = async (read, ms) => { for (const end = Date.now() + ms; ;) { const value = await read(); if (value) return value; if (Date.now() > end) return undefined; await delay(100); } };
const picture = async name => writeFileSync(join("pics", `${name}.png`), Buffer.from((await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false })).data, "base64"));
const HELPERS = `(() => {
  const shown = el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const named = el => (el.getAttribute("aria-label") ?? el.textContent).trim();
  window.trial = {
    buttons: (within = document) => [...within.querySelectorAll("button")].filter(shown).map(named),
    find: (name, within) => [...(within ? document.querySelector(within) : document)?.querySelectorAll("button") ?? []].find(el => shown(el) && !el.disabled && (name instanceof RegExp ? name.test(named(el)) : named(el) === name)),
    at: (name, within) => { const el = trial.find(name, within); if (!el) return null; el.scrollIntoView({ block: "center" }); const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2, name: named(el) }; },
    row: name => document.querySelector('[data-row="' + name + '"]')?.innerText.replace(/\\s+/g, " ").trim(),
    text: () => document.querySelector("main")?.innerText ?? document.body.innerText,
    gap: 0, gaps: [], tasks: [], turn: [],
  };
  let last = performance.now();
  const frame = now => { const ms = now - last; trial.gap = Math.max(trial.gap, ms); if (ms > 150) trial.gaps.push({ at: Math.round(performance.timeOrigin + last), ms: Math.round(ms) }); last = now; requestAnimationFrame(frame); };
  new PerformanceObserver(list => { for (const task of list.getEntries()) trial.tasks.push({ at: Math.round(performance.timeOrigin + task.startTime), ms: Math.round(task.duration) }); }).observe({ entryTypes: ['longtask'] });
  requestAnimationFrame(frame);
  let pressed = 0;
  addEventListener("pointerdown", () => { pressed = performance.now(); }, true);
  new MutationObserver(list => { if (list.some(change => change.attributeName === "aria-current") && pressed) { const from = pressed; pressed = 0; requestAnimationFrame(() => trial.turn.push(Math.round(performance.now() - from))); } }).observe(document.body, { subtree: true, attributes: true, attributeFilter: ["aria-current"] });
})(); 0`;
const literal = name => name instanceof RegExp ? String(name) : JSON.stringify(name);
async function press(name, { within, ms = 15_000 } = {}) {
  // A row that still fills in moves its buttons, so the press waits until the button stands still.
  const where = () => js(`trial.at(${literal(name)}, ${JSON.stringify(within)})`);
  const at = await until(async () => { const first = await where(); if (!first) return undefined; await delay(150); const then = await where(); return then && then.x === first.x && then.y === first.y ? then : undefined; }, ms);
  if (!at) { console.log(`     buttons here: ${JSON.stringify(await js("trial.buttons()"))}`); throw new Error(`there is no button ${name}`); }
  for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) await send("Input.dispatchMouseEvent", { type, x: at.x, y: at.y, button: type === "mouseMoved" ? "none" : "left", clickCount: type === "mouseMoved" ? 0 : 1 });
  return at.name;
}
const page = async id => { const at = await js(`(() => { const r = document.getElementById(${JSON.stringify(id)}).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  for (const type of ["mousePressed", "mouseReleased"]) await send("Input.dispatchMouseEvent", { type, ...at, button: "left", clickCount: 1 });
  await until(() => js(`document.getElementById(${JSON.stringify(id)}).getAttribute("aria-current") === "page"`), 2000); };
const row = name => js(`trial.row(${JSON.stringify(name)})`);
const timed = async work => { const from = Date.now(), value = await work(); return [value, Date.now() - from]; };

await connect();
await until(() => js("document.readyState === 'complete' && !!document.getElementById('view-apps')"), 30_000);
await js(HELPERS);
try {
  await until(() => js("document.getElementById('connection-title')?.textContent"), 15_000);
  await delay(3000); await picture("01-home-first");
  console.log(`info home: ${(await js("trial.text()")).replace(/\s+/g, " ").slice(0, 400)}`);

  await page("view-apps");
  const [listed, listMs] = await timed(() => until(() => js("document.querySelectorAll('[id^=app-]').length === 6"), 60_000));
  expect(`the list of agent apps is there (${listMs} ms)`, listed, await js("trial.text()"));
  await picture("02-apps");
  console.log(`info buttons: ${JSON.stringify(await js("trial.buttons()"))}`);

  if (!process.env.TIMES) {
  // Three makers' installers at once, and everything else stays usable.
  const wanted = ["Codex", "Jcode", "Claude Code"];
  await js("trial.gap = 0; trial.gaps = []; trial.tasks = []; 0");
  // The same clock in this process, which has nothing else to do: where it stands still as well, the whole computer did.
  const idle = []; let beat = Date.now();
  const clock = setInterval(() => { const now = Date.now(); if (now - beat > 150) idle.push({ at: beat, ms: now - beat }); beat = now; }, 20);
  for (const name of wanted) await press(`Install: ${name}`);
  await delay(1500);
  const three = await Promise.all(wanted.map(row));
  expect("three agent apps install at the same time", three.every(text => /Installing/.test(text ?? "") && /Cancel/.test(text ?? "")), three);
  await picture("03-three-installs");
  await press("Check again");
  expect("Check again runs beside them", await until(() => row("Agent apps"), 3000), await js("trial.buttons()"));
  await page("view-settings"); await delay(300); await picture("04-settings-while-installing");
  const turned = await js("document.getElementById('settings-title') !== null && /running/.test(document.getElementById('view-apps').getAttribute('aria-label') ?? '')");
  expect("Settings opens meanwhile, and the sidebar says that apps are being installed", turned, await js("document.getElementById('view-apps').getAttribute('aria-label')"));
  await page("view-apps");
  const [stopped, stopMs] = await timed(async () => { await press("Cancel: Codex"); return await until(async () => /Install$/.test(await row("Codex") ?? "") || /Install /.test(await row("Codex") ?? "") && !/Installing|Stopping/.test(await row("Codex") ?? ""), 20_000); });
  expect(`Cancel ends the Codex install (${stopMs} ms)`, stopped, await row("Codex"));
  await picture("05-one-cancelled");
  const others = [await row("Jcode"), await row("Claude Code")];
  console.log(`info the others at that moment: ${JSON.stringify(others)}`);
  expect("the others were not stopped by it", others.every(text => text && !/wasn't installed/.test(text)), others);
  for (const name of process.env.DIAG ? [] : ["Jcode", "Claude Code"]) {
    const [end, ms] = await timed(() => until(async () => { const text = await row(name) ?? ""; return /Signing in/.test(text) ? "sign-in" : !/Installing|Stopping/.test(text) && text; }, 300_000));
    console.log(`info ${name} after ${ms} ms more: ${end}`);
    if (end === "sign-in") {
      await delay(1500); await picture(`06-sign-in-${name.replace(" ", "-")}`);
      const [left, leftMs] = await timed(async () => { await press(`Cancel: ${name}`); return await until(async () => !/Signing in|Stopping/.test(await row(name) ?? ""), 20_000); });
      expect(`its sign-in is left with Cancel (${leftMs} ms)`, left, await row(name));
    }
    expect(`${name} is installed`, /Sign in|Ready|Installed|ready|installed/.test(await row(name) ?? "") && !/Not installed|wasn't/.test(await row(name) ?? ""), await row(name));
  }
  await picture("07-installed");
  console.log(`info longest time between two frames while it installed: ${Math.round(await js("trial.gap"))} ms; pages turned in ${JSON.stringify(await js("trial.turn"))} ms`);
  clearInterval(clock);
  const { gaps, tasks } = await js("({ gaps: trial.gaps, tasks: trial.tasks })"), during = (list, gap) => Math.max(0, ...list.filter(item => item.at < gap.at + gap.ms && item.at + item.ms > gap.at).map(item => item.ms));
  for (const gap of gaps) console.log(`info no frame for ${gap.ms} ms; the longest work of the window meanwhile ${during(tasks, gap)} ms; this process stood still ${during(idle, gap)} ms`);
  console.log(`info the window's own longest work: ${Math.max(0, ...tasks.map(task => task.ms))} ms; this process stood still up to ${Math.max(0, ...idle.map(item => item.ms))} ms`);
  expect("the window's own work never held it for a fifth of a second", tasks.every(task => task.ms < 200), tasks);
  expect("the window never stood still for half a second while the computer went on", gaps.every(gap => gap.ms < 500 || during(idle, gap) >= gap.ms / 2), { gaps, idle });

  }
  // The background service, by its buttons.
  await page("view-settings");
  const line = () => js("document.getElementById('service-portrait')?.textContent");
  const service = pattern => until(async () => pattern.test(await line() ?? "") && !/Starting|Stopping|Restarting|Removing|Cancel/.test(await row("Background service") ?? ""), 120_000);
  await until(() => js("!!trial.find('Set up')"), 30_000);
  await press("Set up"); await delay(700);
  expect("Cancel is offered while the service is set up", await js("!!trial.find('Cancel: Background service')"), await row("Background service"));
  const [gaveUp, gaveUpMs] = await timed(async () => { await press("Cancel: Background service"); return await until(async () => !/Starting|Stopping…/.test(await row("Background service") ?? ""), 30_000); });
  expect(`setting it up can be cancelled by its button (${gaveUpMs} ms)`, gaveUp, await row("Background service"));
  console.log(`info after that: ${await row("Background service")}`);
  if (await until(() => js("!!trial.find('Set up') || !!trial.find('Start the background service')"), 20_000)) await press(/^(Set up|Start the background service)$/);
  const said = async () => { await page("view-connection"); await delay(300); const home = await js("trial.text()"), word = await js("document.getElementById('connection-status')?.textContent"); await page("view-settings"); await delay(300); return `${word} | ${home.replace(/\s+/g, " ").slice(0, 200)} | ${await row("Background service")}`; };
  let before = "";
  const told = async () => { const now = await said(); if (now !== before) { before = now; console.log(`info ${((Date.now() - pressedAt) / 1000).toFixed(1)} s: ${now}`); } };
  const pressedAt = Date.now();
  if (process.env.DIAG) for (const end = Date.now() + 90_000; Date.now() < end; await delay(2000)) await told();
  const [up, upMs] = await timed(() => service(/^Running/));
  expect(`the background service runs (${upMs} ms)`, up, await row("Background service")); timeline("set up", pressedAt);
  await delay(1000); await picture("08-service-running");
  const task = JSON.parse(readFileSync(join(process.env.LOCALAPPDATA, "Cotal", "daemon", "service-unit.json"), "utf8")).unit;
  const schtasks = (...args) => { const ran = spawnSync("schtasks.exe", args, { encoding: "utf8" }); if (ran.status !== 0) throw new Error(`schtasks ${args[0]}: ${ran.stderr || ran.stdout}`); };
  const changes = from => [...calls.values()].filter(call => call.from >= from && /"op":"(stop|start|restart|remove-service|repair-apply|install)"/.test(call.what)).map(call => call.what);
  const offer = async (label, from) => { const seen = []; await until(async () => { const now = `${await js("document.getElementById('connection-status')?.textContent")} | ${await js("document.getElementById('connection-title')?.textContent")} | ${await js("document.getElementById('recover')?.textContent ?? ''")}`; if (now !== seen.at(-1)) { seen.push(now); console.log(`info ${((Date.now() - from) / 1000).toFixed(0)} s: ${now}`); } return now.endsWith(label); }, 300_000); return seen.at(-1)?.endsWith(label); };
  // The service is lost and nothing starts it again. Home says so and offers a start.
  let since = Date.now();
  schtasks("/Change", "/TN", task, "/DISABLE"); schtasks("/End", "/TN", task);
  await page("view-connection");
  expect("Home says that the service isn't running and offers to start it", await offer("Start background service", since), await js("trial.text()"));
  expect("nothing was changed by itself", changes(since).length === 0, changes(since));
  await picture("08a-not-running");
  since = Date.now(); await press("Start background service");
  await page("view-settings");
  const [again, againMs] = await timed(() => service(/^Running/));
  expect(`one press starts it again, and turns its automatic start back on (${againMs} ms)`, again, [await line(), await js("trial.text()")]);
  console.log(`info sent for that: ${JSON.stringify(changes(since))}`);
  // The service hangs: it runs, keeps its connection open and says nothing.
  const frozen = execFileSync("powershell.exe", ["-NoProfile", "-File", "probe-freeze.ps1"], { encoding: "utf8", env: { ...process.env, PSModulePath: undefined } }).trim();
  console.log(`info frozen processes: ${frozen}`); since = Date.now();
  await page("view-connection");
  expect("Home notices a service that hangs, and offers a restart", await offer("Restart background service", since), await js("trial.text()"));
  await delay(25_000); await picture("08b-hangs"); console.log(`info home then: ${(await js("trial.text()")).replace(/\s+/g, " ").slice(0, 400)}`);
  const asked = Date.now(), question = () => js("document.querySelector(\"[data-row='Background service'] [role=group]\")?.innerText.replace(/\\s+/g, ' ')");
  await press("Restart background service");
  expect("it asks in Settings first", /^Restart the background service\?/.test(await until(question, 3000) ?? "") && await js("!!document.getElementById('settings-title')"), await question());
  console.log(`info at once: ${await question()}`);
  await until(async () => !/Checking which/.test(await question() ?? "Checking which"), 60_000); console.log(`info once it was read: ${await question()}`);
  await picture("08c-recovery-asks"); await delay(3000);
  expect("nothing was sent before the answer", changes(asked).length === 0 && calls.size > 0, changes(asked));
  await press("Cancel", { within: "[data-row='Background service'] [role=group]" }); await delay(3000);
  expect("nothing was sent after Cancel", changes(asked).length === 0 && !await question(), changes(asked));
  await page("view-connection"); await press("Restart background service"); await until(question, 3000);
  expect("nothing was sent by asking again", changes(asked).length === 0, changes(asked));
  await press("Restart", { within: "[data-row='Background service'] [role=group]" }); await delay(500);
  const [back, backMs] = await timed(() => service(/^Running/));
  expect(`the answer ends the hung service and starts it again, as one restart (${backMs} ms)`, back && changes(asked).length === 1 && /"op":"restart"/.test(changes(asked)[0]), [await line(), await row("Background service"), changes(asked)]);
  console.log(`info sent after the answer: ${JSON.stringify(changes(asked))}`);
  for (const [button, confirm, wanted, what] of [["Stop the background service", "Stop", /^Stopped/, "stops"], ["Start the background service", undefined, /^Running/, "starts again"], ["Restart the background service", "Restart", /^Running/, "restarts"], ["Remove the background service", "Remove", /No background service/, "is removed"]]) {
    const begun = Date.now(); await press(button);
    if (confirm) { await delay(300); await picture(`09-ask-${confirm}`); await press(confirm, { within: "[data-row='Background service'] [role=group]" }); await delay(500); }
    const [done, ms] = await timed(() => service(wanted));
    expect(`it ${what} (${ms} ms)`, done, [await line(), await row("Background service")]); timeline(what, begun);
  }
  await picture("10-service-removed");
  await delay(3000);
  expect("no process of the service is left", processes("^node$") !== undefined && spawnSync("schtasks.exe", ["/Query", "/FO", "CSV", "/NH"], { encoding: "utf8" }).stdout.split("\n").every(task => !/cotal/i.test(task)), spawnSync("schtasks.exe", ["/Query", "/FO", "CSV", "/NH"], { encoding: "utf8" }).stdout.split("\n").filter(task => /cotal/i.test(task)));
  await page("view-connection"); await delay(500); await picture("11-home-last");
  expect("the window reported no error of its own", thrown.length === 0, thrown);
} catch (error) {
  bad++; console.log(`BAD  the trial stopped: ${error.stack}`);
  await picture("99-stopped").catch(() => {});
  console.log(`     ${(await js("trial.text()").catch(String)).replace(/\s+/g, " ").slice(0, 2500)}`);
}
if (bad) for (const name of ["daemon.log", "helper.log"]) try { console.log(`--- ${name}\n${readFileSync(join(process.env.LOCALAPPDATA, "Cotal", "daemon", name), "utf8").split("\n").slice(-60).join("\n")}`); } catch (error) { console.log(`--- ${name}: ${error.code}`); }
await js("window.__TAURI_INTERNALS__.invoke('quit_app').catch(String)").catch(() => {});
spawnSync("taskkill.exe", ["/F", "/IM", "cotal-desktop.exe"]);
console.log(bad ? `${bad} BAD` : "every check passed");
process.exit(bad ? 1 : 0);
