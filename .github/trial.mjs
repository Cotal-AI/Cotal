// As an ordinary Windows account: can one more name (a hard link) of the app's claude.exe serve as Cotal's own starter?
import { spawn, spawnSync } from "node:child_process";
import { existsSync, linkSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, copyFileSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
const home = userInfo().homedir;
const store = join(home, "AppData", "Roaming", "Claude", "claude-code"), bin = join(home, "AppData", "Local", "Cotal", "desktop-apps", "bin");
const say = (k, v) => console.log(`${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`);
const attempt = (f) => { try { f(); return "worked"; } catch (e) { return `refused ${e.code} ${e.syscall}`; } };
const id = (f) => { const s = statSync(f, { bigint: true }); return `${s.dev}:${s.ino} links=${s.nlink}`; };
const version = (v) => { const d = join(store, v); mkdirSync(d, { recursive: true }); copyFileSync(process.execPath, join(d, "claude.exe")); writeFileSync(join(d, ".verified"), ""); return join(d, "claude.exe"); };
const running = (exe) => new Promise((done, fail) => { const c = spawn(exe, ["-e", "console.log(process.execPath); setInterval(()=>{}, 1000)"], { stdio: ["pipe", "pipe", "inherit"] }); c.on("error", fail); c.stdout.once("data", (d) => done({ c, at: String(d).trim() })); });
const ends = (c) => new Promise((r) => { c.once("exit", r); c.kill(); });
say("account", userInfo().username);
mkdirSync(bin, { recursive: true });
const starter = join(bin, "claude.exe"), a = version("2.1.1");
say("a second name for the app's program", attempt(() => linkSync(a, starter)));
say("same file", [id(a), id(starter)]);
const multi = spawnSync(starter, ["-e", "console.log(JSON.stringify(process.argv.slice(1)))", "one\ntwo", 'a "quoted" & %PATH% ^ !x! word'], { encoding: "utf8" });
say("arguments with a line break and signs", [multi.status, multi.stdout.trim()]);
const one = await running(starter);
say("runs as", one.at);
say("the app deletes its version while an agent runs it through the starter", attempt(() => rmSync(join(store, "2.1.1"), { recursive: true })));
say("the app's program is gone", !existsSync(a));
say("the starter still runs", spawnSync(starter, ["--version"], { encoding: "utf8" }).stdout?.trim() ?? "no");
const b = version("2.1.2");
say("deleting the starter while it runs", attempt(() => unlinkSync(starter)));
if (existsSync(starter)) {
  const next = join(bin, "next.exe");
  say("next name", attempt(() => linkSync(b, next)));
  say("renaming the next over the running one", attempt(() => renameSync(next, starter)));
  if (existsSync(next)) {
    say("moving the running one aside", attempt(() => renameSync(starter, join(bin, "old-1.exe"))));
    say("then the next into place", attempt(() => renameSync(next, starter)));
  }
}
say("the starter is now the new version", [id(b), existsSync(starter) ? id(starter) : "none"]);
say("the earlier agent still runs", one.c.exitCode === null);
say("a new start", spawnSync(starter, ["--version"], { encoding: "utf8" }).stdout?.trim() ?? "no");
say("folder", readdirSync(bin));
say("deleting the one moved aside while it runs", attempt(() => rmSync(join(bin, "old-1.exe"))));
await ends(one.c);
say("deleting it afterwards", attempt(() => rmSync(join(bin, "old-1.exe"))));
// An app that runs its own copy itself while Cotal links and unlinks it.
const own = await running(b);
const c = version("2.1.3");
say("a starter beside the app's own running copy", attempt(() => { const next = join(bin, "next.exe"); linkSync(c, next); renameSync(next, starter); }));
say("removing the starter", attempt(() => unlinkSync(starter)));
say("the app's own copy still runs", own.c.exitCode === null);
await ends(own.c);
say("folder at the end", readdirSync(bin));
