// What Windows says about symbolic links without trying one, beside what happens on a real try.
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
const sys = (name) => join(process.env.SystemRoot ?? "C:\\Windows", "System32", name);
const run = (name, args) => { const t = performance.now(); const r = spawnSync(sys(name), args, { encoding: "utf8", windowsHide: true, timeout: 10_000 }); return { status: r.status, out: r.stdout, err: r.stderr, error: r.error?.code, ms: Math.round(performance.now() - t) }; };
const dir = join(userInfo().homedir, "AppData", "Local", "Temp", `look-${process.pid}`);
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, "file"), "x");
let link; try { symlinkSync(join(dir, "file"), join(dir, "link")); link = "worked"; } catch (e) { link = `${e.code} ${e.errno} ${e.syscall}`; }
rmSync(dir, { recursive: true, force: true });
const own = run("reg.exe", ["query", "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\AppModelUnlock", "/v", "AllowDevelopmentWithoutDevLicense"]);
const policy = run("reg.exe", ["query", "HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows\\Appx", "/v", "AllowDevelopmentWithoutDevLicense"]);
const parent = run("reg.exe", ["query", "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion"]);
const whole = run("reg.exe", ["query", "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\AppModelUnlock"]);
const priv = run("whoami.exe", ["/priv", "/fo", "csv", "/nh"]);
console.log(JSON.stringify({ case: process.argv[2], account: userInfo().username, link, listed: /\\AppModelUnlock\r?$/m.test(parent.out), parent: [parent.status, parent.ms, parent.out.length], whole, policy: [policy.status, policy.out], own: own.status, right: /SeCreateSymbolicLinkPrivilege/.test(priv.out) }, null, 1));
