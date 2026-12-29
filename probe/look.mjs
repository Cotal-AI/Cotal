// Trial, not for merge: a press the updater doesn't confirm, and what the row says once the updater itself knows more. Nobody presses in between.
import { spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { ubuntuWindow } from "./released-ubuntu-window.mjs";
const begun = Date.now(), say = (...all) => console.log(`${((Date.now() - begun) / 1000).toFixed(1)}s`, ...all);
let bad = 0; const mark = (ok, name) => { if (!ok) bad++; say(ok ? "ok  " : "BAD ", name); return ok; };
const root = (...args) => { const r = spawnSync("sudo", ["-n", ...args], { encoding: "utf8", timeout: 400_000 }); return `${r.status} ${(r.stdout + r.stderr).trim().slice(0, 300)}`; };
const CHECK = "Cotal couldn’t check for updates.", INSTALL = "Cotal couldn’t confirm whether the update started.";
const { page, close } = await ubuntuWindow("/usr/bin/cotal-desktop", process.env);
const row = () => page.locator("#settings-update-summary").innerText({ timeout: 5_000 }).then(text => text.replace(/\s+/g, " ").trim()).catch(error => `(${error.message})`);
/** Every change of the row, until `done` says so or the time is over. */
const follow = async (seconds, done) => { const from = Date.now(); let last; while (Date.now() - from < seconds * 1000) { const text = await row(); if (text !== last) say(`   row: ${last = text}`); if (done(text)) return Math.round((Date.now() - from) / 1000); await delay(1_000); } return undefined; };
const picture = name => page.screenshot({ path: `${process.env.RUNNER_TEMP}/pics/${name}.png`, timeout: 10_000 }).catch(error => say("no picture:", error.message));
try {
  await page.locator("#view-settings").click({ timeout: 30_000 });
  await follow(60, text => text.includes("been checked"));   // the updater has said how it stands
  if (process.env.ONLY === "switch") {
    const SWITCH = "Cotal couldn’t confirm whether automatic updates are on.", policy = () => page.locator("#update-policy").innerText({ timeout: 5_000 }).then(text => text.replace(/\s+/g, " ").trim()).catch(error => `(${error.message})`);
    say("   the choice:", await policy()); await page.locator("#update-preference").click({ timeout: 20_000 }); say("pressed the switch for automatic updates");
    mark(await follow(90, text => text.includes(SWITCH)) !== undefined, `the switch that the system refused says: ${SWITCH}`); await picture("1-switch-failed");
    await delay(3_000); await page.locator("#view-connection").click(); await delay(1_000); await page.locator("#view-settings").click(); say("opened Settings again");
    const over = await follow(60, text => !text.includes(SWITCH) && text !== ""); mark(over !== undefined, `the sentence ends once the choice has been read again (${over} s)`); say("   the choice:", await policy()); await picture("2-switch-settled");
    throw undefined;
  }
  await page.locator("#check-updates").click({ timeout: 20_000 }); say("pressed Check now");
  mark(await follow(60, text => text.includes(CHECK)) !== undefined, `the check that the system refused says: ${CHECK}`); await picture("1-check-failed");
  say("the system's own check:", root("systemctl", "start", "cotal-package-update@check.service"));
  say("the updater's folder:", root("ls", "/var/lib/cotal-package-update").replace(/\s+/g, " ")); const first = await follow(420, text => !text.includes(CHECK) && !/^Checking/.test(text) && text !== "");
  mark(first !== undefined, `the sentence ends by itself once a newer check is there (${first} s)`); await picture("2-check-settled");
  if (first === undefined) { await page.locator("#check-updates").click({ timeout: 20_000 }).catch(() => {}); await delay(3_000); }
  say("the row offers:", await page.locator("#restart-update").innerText({ timeout: 400_000 }).catch(error => error.message));
  await page.locator("#restart-update").click({ timeout: 60_000 }); say("pressed the update button");
  mark(await follow(60, text => text.includes(INSTALL)) !== undefined, `the update that the system refused says: ${INSTALL}`); await picture("3-update-failed");
  say("the system's own install:", root("systemctl", "start", "cotal-package-update@install.service"), "| installed:", spawnSync("dpkg-query", ["-W", "-f=${Version}", "cotal"], { encoding: "utf8" }).stdout);
  const second = await follow(420, text => !text.includes(INSTALL) && text !== "");
  mark(second !== undefined, `the sentence ends by itself once the update's result is there (${second} s)`); await delay(3_000); say("   row at the end:", await row()); await picture("4-update-settled");
} catch (error) { if (error) bad++; if (error) { say("BAD ", error.stack); await picture("9-end"); } } finally { await close(); }
say(`RESULT ${process.env.VERSION} ${bad ? `${bad} BAD` : "OK"}`); process.exit(bad ? 1 : 0);
