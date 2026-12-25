// Trial, not for merge: the background service's records were deleted by hand, but its job is still registered. Can a person set up again, and remove it?
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
const [overlay] = process.argv.slice(2);
const published = overlay === "none", name = published ? "published" : "changed";
const win = process.platform === "win32", mac = process.platform === "darwin";
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_") && key.toUpperCase() !== "PSMODULEPATH")); env.DO_NOT_TRACK = "1";
const npm = args => spawnSync("npm", args, { env, encoding: "utf8", shell: win });
const root = npm(["root", "-g"]).stdout.trim(), first = join(root, "cotal-ai");
const other = join(process.env.RUNNER_TEMP, `other-copy-${name}`);
const hide = text => text?.replace(/S-1-[0-9-]+/g, "<sid>");
const cotal = (pkg, args, input) => {
  const began = Date.now();
  const ran = spawnSync(process.execPath, [join(pkg, "dist", "cotal.js"), ...args], { env, input: input ?? "", encoding: "utf8", windowsHide: true, timeout: 300_000 });
  let reply = {}; for (const text of [ran.stdout, ran.stdout?.trim().split("\n").at(-1)]) { try { reply = JSON.parse(text); break; } catch { /* next */ } }
  return { exit: ran.status, seconds: Math.round((Date.now() - began) / 100) / 10, state: reply.result?.state ?? reply.result?.status?.state, pid: reply.result?.pid ?? reply.result?.status?.pid,
    error: reply.error && { code: reply.error.code, message: hide(reply.error.message), cause: (reply.error.cause ?? reply.error.native)?.code }, ...(ran.stderr?.trim() ? { stderr: hide(ran.stderr.trim()).slice(0, 300) } : {}) };
};
const say = (what, value) => console.log(`${name} ${process.platform} ${what}: ${JSON.stringify(value)}`);
const bad = [];
const expect = (what, ok, detail) => { console.log(`${ok ? "ok  " : published ? "SEEN" : "BAD "} ${what}`); if (!ok) { bad.push(what); say(what, detail); } };
const state = win ? join(process.env.LOCALAPPDATA, "Cotal") : join(homedir(), ".cotal");
if (!published) for (const part of ["bin", "cli"]) {
  const to = part === "bin" ? join(first, "dist") : [join(first, "node_modules", "@cotal-ai", "cli", "dist"), join(root, "@cotal-ai", "cli", "dist")].find(existsSync);
  cpSync(join(overlay, part), to, { recursive: true, force: true });
}
cpSync(first, other, { recursive: true, dereference: false });
const ps = script => spawnSync("powershell.exe", ["-NoProfile", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { env, encoding: "utf8" });
const task = () => JSON.parse(ps("$t=@(Get-ScheduledTask | Where-Object TaskName -like 'cotal-daemon-*'); if ($t.Count) { @{ name=$t[0].TaskName; state=[string]$t[0].State; execute=[string]$t[0].Actions[0].Execute } | ConvertTo-Json -Compress } else { 'null' }").stdout.trim() || "null");
const plist = join(homedir(), "Library", "LaunchAgents", "ai.cotal.daemon.plist"), label = mac ? `gui/${process.getuid()}/ai.cotal.daemon` : "";
const job = () => win ? !!task() : mac ? existsSync(plist) || spawnSync("/bin/launchctl", ["print", label]).status === 0 : existsSync(join(homedir(), ".config", "systemd", "user", "cotal-daemon.service"));
const status = pkg => cotal(pkg, ["daemon", "desktop"], '{"op":"status"}\n');
const ready = async pkg => { let last; for (let i = 0; i < 40; i++) { last = status(pkg); if (last.state === "ready") return last; await delay(2000); } return last; };
const kill = pid => { if (!pid) return; if (win) spawnSync("taskkill.exe", ["/F", "/T", "/PID", String(pid)]); else { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } } };
/** A clean computer for the next case. */
const reset = async () => {
  const pid = status(first).pid;
  if (win) ps("Get-ScheduledTask | Where-Object TaskName -like 'cotal-daemon-*' | Unregister-ScheduledTask -Confirm:$false");
  else if (mac) { spawnSync("/bin/launchctl", ["bootout", label]); rmSync(plist, { force: true }); }
  else spawnSync("sh", ["-c", "systemctl --user disable --now cotal-daemon.service; rm -f ~/.config/systemd/user/cotal-daemon.service; systemctl --user daemon-reload"]);
  kill(pid);
  for (let i = 0; i < 20; i++) { try { rmSync(state, { recursive: true, force: true }); if (!existsSync(state)) return; } catch { /* a file is still open */ } await delay(500); }
};
/** Set up with the first copy, end the service and delete Cotal's folder. The job stays. */
const lose = async (end = true) => {
  await reset();
  const installed = cotal(first, ["daemon", "install", "--json"]), up = await ready(first);
  if (installed.exit !== 0 || up.state !== "ready") throw new Error(`could not prepare: ${JSON.stringify({ installed, up })}`);
  for (let i = 0; i < 20; i++) { if (end) kill(status(first).pid ?? up.pid); try { rmSync(state, { recursive: true, force: true }); if (!existsSync(state) || !end) break; } catch { await delay(500); } }
  if (!job()) throw new Error("the job did not stay");
  return up;
};

const later = mac || !win; // launchd and systemd start the service again by themselves
await lose();
let ran = cotal(first, ["daemon", "install", "--json"]), after = await ready(first);
say("the same copy, from the terminal", { ran, after });
expect("records deleted, the same copy sets up again from the terminal", ran.exit === 0 && after.state === "ready", { ran, after });
expect("  and it can be stopped and removed as usual", cotal(first, ["daemon", "stop", "--yes", "--json"]).exit === 0 && cotal(first, ["daemon", "uninstall", "--yes", "--json"]).exit === 0 && !job(), { job: job() });

await lose();
ran = cotal(other, ["daemon", "desktop"], '{"op":"install"}\n'); after = await ready(other);
say("another copy, from the app", { ran, after });
if (later && !mac) console.log("     Linux restores only the same copy's service");
else {
  expect("records deleted, another copy sets up from the app", ran.state === "ready" && after.state === "ready", { ran, after });
  expect("  and it can be stopped and removed as usual", cotal(other, ["daemon", "stop", "--yes", "--json"]).exit === 0 && cotal(other, ["daemon", "uninstall", "--yes", "--json"]).exit === 0 && !job(), { job: job() });

  await lose();
  const dry = cotal(first, ["daemon", "uninstall", "--dry-run", "--json"]), kept = job();
  ran = cotal(first, ["daemon", "uninstall", "--yes", "--json"]);
  say("uninstall", { dry, kept, ran, job: job() });
  expect("records deleted, uninstall removes the job", dry.state === "would-remove" && kept && ran.state === "removed" && !job(), { dry, kept, ran });
}
if (mac) {
  // The running service keeps its process when only its folder goes: launchd starts it again whenever it ends.
  await lose(false);
  const viaApp = cotal(first, ["daemon", "desktop"], '{"op":"install"}\n'), viaTerminal = cotal(first, ["daemon", "install", "--json"]);
  const gone = cotal(first, ["daemon", "uninstall", "--yes", "--json"]), left = job();
  ran = cotal(first, ["daemon", "install", "--json"]); after = await ready(first);
  say("the folder deleted while the service runs", { viaApp, viaTerminal, gone, left, ran, after });
  expect("the folder deleted while the service runs, setting up refuses and names the way out", viaApp.error?.code !== undefined && viaTerminal.error?.cause === "LEFTOVER_IN_USE", { viaApp, viaTerminal });
  expect("  uninstall removes it, and then it sets up", gone.state === "removed" && !left && ran.exit === 0 && after.state === "ready", { gone, left, ran, after });
}
if (win) {
  // As found on a real computer: the job starts a Cotal app whose folder was deleted.
  await lose();
  const file = join(tmpdir(), "leftover.xml");
  ps(`Export-ScheduledTask -TaskName '${task().name}' | Out-File -Encoding unicode '${file}'`);
  const xml = readFileSync(file).toString("utf16le").replace(/<Command>[^<]*<\/Command>/, `<Command>${join(process.env.LOCALAPPDATA, "Cotal", "cotal-desktop.exe")}</Command>`).replace(/<Arguments>[^<]*<\/Arguments>/, "<Arguments>--daemon</Arguments>");
  writeFileSync(file, Buffer.from(xml, "utf16le"));
  const made = spawnSync("schtasks.exe", ["/Create", "/F", "/TN", task().name, "/XML", file], { encoding: "utf8" });
  say("a job of a deleted app", { made: made.status, task: { ...task(), name: undefined } });
  ran = cotal(first, ["daemon", "desktop"], '{"op":"install"}\n'); after = await ready(first);
  say("a job of a deleted app: result", { ran, after, execute: task()?.execute });
  expect("the job points at a deleted Cotal app, this copy sets up", made.status === 0 && ran.state === "ready" && after.state === "ready" && !/cotal-desktop/.test(task()?.execute ?? ""), { ran, after });
  // The app's own installer reads the service before it replaces any file.
  const installer = (action, folder) => { const ran = spawnSync("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", join(import.meta.dirname, published ? "probe-task-published.ps1" : "desktop/src-tauri/installers/service-task.ps1"), "-Action", action],
    { env: { ...env, COTAL_SETUP_ROOT: folder, COTAL_SETUP_VERSION: "0.229.0" }, encoding: "utf8" }); return { exit: ran.status, out: ran.stdout.trim().slice(0, 300), err: hide(ran.stderr.trim()).slice(0, 300) }; };
  const appFolder = join(process.env.LOCALAPPDATA, "Cotal");
  await lose();
  spawnSync("schtasks.exe", ["/Create", "/F", "/TN", task().name, "/XML", file], { encoding: "utf8" });
  const steps = Object.fromEntries(["recover", "inspect", "disable", "enable"].map(action => [action, installer(action, appFolder)]));
  say("the app's installer, record gone", steps);
  expect("the app's installer pauses its own service whose record is gone", steps.recover.out === "none" && Object.values(steps).every(step => step.exit === 0) && JSON.parse(steps.disable.out).enabled === false && JSON.parse(steps.enable.out).enabled === true, steps);
  await reset();
  cotal(first, ["daemon", "install", "--json"]); await ready(first);
  const registered = task().name, running = status(first).pid;
  ps(`Unregister-ScheduledTask -TaskName '${registered}' -Confirm:$false`); kill(running);
  const missing = Object.fromEntries(["recover", "inspect"].map(action => [action, installer(action, appFolder)]));
  say("the app's installer, task gone", missing);
  expect("the app's installer goes on when the task is gone", missing.recover.out === "none" && missing.inspect.out === '{"installed":false}', missing);
  ran = cotal(first, ["daemon", "desktop"], '{"op":"start"}\n'); after = await ready(first);
  say("Start after that", { ran, after });
  expect("  and Start adds the task back", after.state === "ready" && !!task(), { ran, after });
  // A job of the same name that is not Cotal's.
  await lose();
  writeFileSync(file, Buffer.from(xml.replace("cotal-desktop.exe", "other-program.exe"), "utf16le"));
  spawnSync("schtasks.exe", ["/Create", "/F", "/TN", task().name, "/XML", file], { encoding: "utf8" });
  ran = cotal(first, ["daemon", "install", "--json"]); const gone = cotal(first, ["daemon", "uninstall", "--yes", "--json"]);
  say("a job that is not Cotal's", { ran, gone, execute: task()?.execute });
  expect("a job of that name that is not Cotal's is left alone", ran.error?.code === "CONFLICT" && gone.error?.code === "CONFLICT" && /other-program/.test(task()?.execute ?? ""), { ran, gone });
}
await reset();
console.log(bad.length ? `${published ? "the published version fails" : "BAD"}: ${bad.join("; ")}` : "every check passed");
process.exit(bad.length && !published ? 1 : 0);
