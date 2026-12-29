// Trial, not for merge: the app is updated on Windows while `cotal` commands run. Short ones must only hold the update up, a long one must still
// refuse it by name. CASE: short | long. OLD is installed, then NEXT is run as the app itself runs a downloaded update.
import { execFile, spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const execute = promisify(execFile), { OLD, NEXT, CASE, WANT, NEXT_VERSION } = process.env;
const root = join(process.env.LOCALAPPDATA, "Cotal"), node = join(root, "node.exe"), entry = join(root, "runtime", "dist", "cotal.js"), records = join(process.env.LOCALAPPDATA, "CotalSetup");
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^COTAL_/i.test(name))), begun = Date.now(), at = () => `${((Date.now() - begun) / 1000).toFixed(1)}s`;
let bad = 0;
const say = (...all) => console.log(at(), ...all), check = (ok, text) => { if (!ok) bad++; say(ok ? "ok  " : "BAD ", text); };
const parsed = text => { try { return JSON.parse(text); } catch { return undefined; } };
const cotal = async args => { try { return { code: 0, ...(await execute(node, [entry, ...args], { env, timeout: 240_000, windowsHide: true, maxBuffer: 8e6 })) }; } catch (error) { return { code: error.code ?? "none", stdout: error.stdout ?? "", stderr: error.stderr ?? "" }; } };
const disk = () => { try { return parsed(readFileSync(join(root, "runtime", "package.json"), "utf8"))?.version; } catch { return "none"; } };
const setup = (file, args) => { const from = Date.now(), run = spawn(file, args, { env, stdio: "ignore" }); return new Promise(done => run.once("exit", code => done({ code, ms: Date.now() - from }))); };
/** Setup has unpacked its helper: its first look follows within a few seconds. */
const unpacked = () => { try { return readdirSync(process.env.TEMP).some(name => /^ns.*\.tmp$/i.test(name) && existsSync(join(process.env.TEMP, name, "service-update.mjs"))); } catch { return false; } };
const answer = async () => { const said = parsed((await cotal(["daemon", "status", "--json"])).stdout); return `${said?.outcome ?? "no answer"} version=${said?.result?.version ?? "?"}`; };
try {
  const first = await setup(OLD, ["/S"]); say("the old version is installed:", first.code, disk());
  const made = await cotal(["daemon", "install", "--json"]); say("daemon install:", made.code);
  let there = ""; for (let i = 0; i < 40 && !/version=\d/.test(there); i++) { there = await answer(); if (!/version=\d/.test(there)) await delay(3_000); }
  say("before:", there); if (!/version=\d/.test(there)) throw new Error("the background service of the old version doesn't answer");
  const old = disk();

  const update = setup(NEXT, ["/P", "/R", "/UPDATE"]); let ended; void update.then(value => { ended = value; });
  for (let i = 0; i < 300 && !unpacked() && !ended; i++) await delay(100);
  say("setup has unpacked its helper"); const from = Date.now();
  let long;
  if (CASE === "long") { long = spawn(node, ["-e", "setTimeout(() => {}, 240000)"], { env, stdio: "ignore", windowsHide: true }); say("a program that stays was started:", long.pid); }
  else {
    // One command after the other, each as a person types it, until four seconds after setup began to look at the running programs.
    const looks = () => { try { return readFileSync(join(records, "helper.log"), "utf8").split("\n").filter(line => line.includes('"action":"census","step":"start"')).length; } catch { return 0; } };
    const before = looks(); let seen;
    while (Date.now() - from < 90_000 && !ended && !(seen && Date.now() - seen > 4_000)) { if (!seen && looks() > before) { seen = Date.now(); say("setup looks at the running programs"); } const one = Date.now(), got = await cotal(["daemon", "status", "--json"]); say(`   cotal daemon status ran from +${((one - from) / 1000).toFixed(1)}s for ${((Date.now() - one) / 1000).toFixed(1)}s: ${got.code}`); }
  }
  const got = await update; say(`setup ended with ${got.code} after ${(got.ms / 1000).toFixed(1)}s, ${((Date.now() - from) / 1000).toFixed(1)}s after it unpacked its helper`);
  const result = parsed(readFileSync(join(records, "result.json"), "utf8")); say("setup's result:", JSON.stringify(result).slice(0, 700));
  for (const line of readFileSync(join(records, "helper.log"), "utf8").trim().split("\n").slice(-5)) say("   helper", line);
  if (WANT === "installed") {
    check(got.code === 0 && disk() === NEXT_VERSION, `the update went through: ${disk()}`);
    let now = ""; for (let i = 0; i < 40 && !now.includes(NEXT_VERSION); i++) { now = await answer(); if (!now.includes(NEXT_VERSION)) await delay(3_000); }
    check(now.includes(NEXT_VERSION), `the background service of the new version answers: ${now}`);
  } else {
    check(got.code === 21 && /^Close programs using this installation before retrying: node\.exe \(\d+\)/.test(result?.message ?? ""), "the update was refused and names the program");
    if (long) check(result?.message?.includes(`(${long.pid})`) && long.exitCode === null, `it names the program that stayed, which still runs: ${long.pid}`);
    check(disk() === old, `the old version stays: ${disk()}`);
    const now = await answer(); check(now.includes(old), `its background service still answers: ${now}`);
  }
  long?.kill();
} catch (error) { bad++; say("BAD ", error.message); }
say("RESULT", CASE, WANT, bad ? `${bad} BAD` : "all ok"); process.exit(bad ? 1 : 0);
