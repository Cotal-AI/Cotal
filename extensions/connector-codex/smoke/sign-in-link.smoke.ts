/**
 * An agent's own Codex folder gets the person's sign-in through a symbolic link. Windows lets an
 * ordinary account make one only with Developer Mode on. The connector refuses early only when Windows
 * itself said no and the agent would make that same link. Every other failure keeps its own words.
 *
 * This suite calls the connector itself. That a Manager and the terminal ask it is shown by a trial on
 * Windows, and that a resume asks at its launch by preserve-state.smoke.ts.
 *
 * The answers below are the ones `reg.exe` and `whoami.exe` gave on Windows Server 2022 and 2025 to an
 * ordinary account and to an administrator, each beside a real try to make a link. On other systems the
 * suite puts them in place of the two programs. The last check asks the real system.
 *
 * Run: pnpm smoke:codex-sign-in-link
 */
import childProcess from "node:child_process";
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { discardLaunchArtifacts, type LaunchOpts } from "@cotal-ai/core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { codexConnector } from "../src/index.js";
import { linkSignIn, operatorCodexHome, signInLinkRefusal } from "../src/sign-in-link.js";

const { check, finish } = createSuite();
const root = realpathSync(mkdtempSync(join(tmpdir(), "cotal-sign-in-link-")));
const REFUSAL = "Codex agents can't run on this computer yet. Windows doesn't let this account make the link they need for the sign-in. It allows that when Developer Mode is on, a setting for the whole computer that an administrator can change in Windows Settings.";
const FULL = "HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion";

type Answer = string | undefined;
const mode = (value: string): string => `\r\n${FULL}\\AppModelUnlock\r\n    ${value}\r\n\r\n`;
const ON = mode("AllowDevelopmentWithoutDevLicense    REG_DWORD    0x1"), OFF = mode("AllowDevelopmentWithoutDevLicense    REG_DWORD    0x0");
const NO_KEY = `\r\n${FULL}\r\n    ProgramFilesDir    REG_SZ    C:\\Program Files\r\n\r\n${FULL}\\App Paths\r\n${FULL}\\AppModel\r\n`;
const WITH_KEY = `${NO_KEY}${FULL}\\AppModelUnlock\r\n`;
const ORDINARY = `"SeChangeNotifyPrivilege","Bypass traverse checking","Enabled"\r\n"SeIncreaseWorkingSetPrivilege","Increase a process working set","Disabled"\r\n`;
const HOLDS = `${ORDINARY}"SeCreateSymbolicLinkPrivilege","Create symbolic links","Disabled"\r\n`;
/** What Windows answers: the setting's key, its parent key and the account's rights. Undefined is a program that fails. */
interface Says { key?: Answer; parent?: Answer; rights?: Answer }
const REFUSES: Says = { key: OFF, parent: WITH_KEY, rights: ORDINARY };

let asked: string[] = [];
const real = { spawnSync: childProcess.spawnSync, symlinkSync: fs.symlinkSync, platform: process.platform, root: process.env.SystemRoot };
const put = (target: object, name: string, value: unknown): void => { Object.defineProperty(target, name, { value, configurable: true, enumerable: true, writable: true }); };
/** Run `body` on a Windows that says this. With `link`, making a link fails with that code. */
function onWindows<T>(says: Says, body: () => T, link?: string): T {
  asked = [];
  put(process, "platform", "win32");
  process.env.SystemRoot = "C:\\Windows";
  put(childProcess, "spawnSync", (program: string, args: string[]) => {
    asked.push([program, ...args].join(" "));
    const out = program.endsWith("\\whoami.exe") ? says.rights : args[1] === FULL ? says.parent : says.key;
    return { status: out === undefined ? 1 : 0, stdout: out ?? "", stderr: "" };
  });
  if (link) put(fs, "symlinkSync", (from: string, to: string) => { throw Object.assign(new Error(`${link}: refused by the test, symlink '${from}' -> '${to}'`), { code: link }); });
  syncBuiltinESMExports();
  try {
    return body();
  } finally {
    put(process, "platform", real.platform);
    if (real.root === undefined) delete process.env.SystemRoot; else process.env.SystemRoot = real.root;
    put(childProcess, "spawnSync", real.spawnSync);
    put(fs, "symlinkSync", real.symlinkSync);
    syncBuiltinESMExports();
  }
}
const thrown = (body: () => unknown): Error | undefined => { try { body(); return undefined; } catch (e) { return e as Error; } };
const folder = (name: string, signedIn = false): string => {
  const path = join(root, name);
  mkdirSync(path, { recursive: true });
  if (signedIn) writeFileSync(join(path, "auth.json"), "{}");
  return path;
};
const before = process.env.CODEX_HOME;
const signedIn = folder("signed-in", true), workspace = folder("workspace");
process.env.CODEX_HOME = signedIn;
const launch: LaunchOpts = { space: "s", name: "n", workspaceRoot: workspace, events: false };

try {
  const cases: [string, Says, boolean][] = [
    ["Developer Mode on", { ...REFUSES, key: ON }, false],
    ["Developer Mode off", REFUSES, true],
    ["Developer Mode off, an account that holds the right", { ...REFUSES, rights: HOLDS }, false],
    ["a key with other values only", { ...REFUSES, key: mode("AllowAllTrustedApps    REG_DWORD    0x1") }, true],
    ["a key without any value, which Windows answers with an empty line", { ...REFUSES, key: "\r\n" }, true],
    ["an empty answer for a key that isn't listed", { key: "\r\n", parent: NO_KEY, rights: ORDINARY }, false],
    ["an empty answer, and none about the key above it", { key: "\r\n", rights: ORDINARY }, false],
    ["an answer that doesn't name the key", { ...REFUSES, key: "\r\n    AllowDevelopmentWithoutDevLicense    REG_DWORD    0x0\r\n" }, false],
    ["a computer that never had the key", { parent: NO_KEY, rights: ORDINARY }, true],
    ["a value above that ends like the key", { parent: NO_KEY.replace("C:\\Program Files", "C:\\x\\AppModelUnlock"), rights: ORDINARY }, true],
    ["an empty answer about the key above it", { parent: "\r\n", rights: ORDINARY }, false],
    ["a key that is there and can't be read", { parent: WITH_KEY, rights: ORDINARY }, false],
    ["no answer about the setting at all", { rights: ORDINARY }, false],
    ["a setting of another kind", { ...REFUSES, key: mode("AllowDevelopmentWithoutDevLicense    REG_SZ    no") }, false],
    ["no answer about the rights", { ...REFUSES, rights: undefined }, false],
    ["an empty list of rights", { ...REFUSES, rights: "\r\n" }, false],
    ["a list of rights that stops within a line", { ...REFUSES, rights: `"SeChangeNotifyPrivilege",` }, false],
    ["a list of rights with a line that is none", { ...REFUSES, rights: `${ORDINARY}"SeCreateSymb` }, false],
    ["the right's name in another right's description", { ...REFUSES, rights: `${ORDINARY}"SeShutdownPrivilege","not SeCreateSymbolicLinkPrivilege","Disabled"\r\n` }, true],
  ];
  for (const [name, says, refused] of cases) {
    const got = onWindows(says, signInLinkRefusal);
    check(`${name}: ${refused ? "refused" : "not refused"}`, got === (refused ? REFUSAL : undefined), got);
  }
  onWindows({ parent: NO_KEY, rights: ORDINARY }, signInLinkRefusal);
  check("it only reads, with Windows' own programs", asked.join("\n") === [`C:\\Windows\\System32\\reg.exe query ${FULL}\\AppModelUnlock`, `C:\\Windows\\System32\\reg.exe query ${FULL}`, "C:\\Windows\\System32\\whoami.exe /priv /fo csv /nh"].join("\n"), asked);

  check("the connector refuses the way a Manager asks, with a folder", onWindows(REFUSES, () => codexConnector.launchUnavailable!({ cwd: workspace })) === REFUSAL);
  check("and the way a start in the terminal asks, without one", onWindows(REFUSES, () => codexConnector.launchUnavailable!({ resume: undefined })) === REFUSAL);
  check("asked without a launch, as `cotal setup` does, it refuses nothing and asks Windows nothing", onWindows(REFUSES, () => codexConnector.launchUnavailable!()) === undefined && asked.length === 0);
  for (const validateOnly of [true, undefined])
    check(`the launch itself refuses with the same words (${validateOnly ? "the check before it" : "the real one"})`, onWindows(REFUSES, () => thrown(() => codexConnector.buildLaunch({ ...launch, lifecycleUid: "life", validateOnly })))?.message === REFUSAL);
  check("a refused launch wrote nothing into the workspace", readdirSync(workspace).length === 0);
  check("with Developer Mode on it does not", onWindows({ ...REFUSES, key: ON }, () => thrown(() => codexConnector.buildLaunch({ ...launch, validateOnly: true }))) === undefined);

  const signedOut = process.env.CODEX_HOME = folder("signed-out");
  check("without a sign-in there is no link to refuse, and nothing is asked", onWindows(REFUSES, signInLinkRefusal) === undefined && asked.length === 0);
  const built = codexConnector.buildLaunch(launch);
  check("the launch passes that folder on as it is written", built.env?.CODEX_HOME === signedOut && operatorCodexHome() === signedOut);
  discardLaunchArtifacts(built.artifacts);
  // The agent's host may link another sign-in than the one found here, or none at all.
  const agentsOwn = folder(join(".cotal", "codex", "s-n-0123"), true), cwd = process.cwd();
  process.chdir(root);
  try {
    for (const [name, home] of [["a relative CODEX_HOME", "signed-in"], ["a CODEX_HOME that is an agent's own folder", agentsOwn], ...(process.platform === "win32" ? [["a CODEX_HOME that names no drive", signedIn.slice(2)]] : [])] as [string, string][]) {
      process.env.CODEX_HOME = home;
      check(`${name} is left to the launch, and nothing is asked`, existsSync(join(operatorCodexHome(), "auth.json")) && onWindows(REFUSES, signInLinkRefusal) === undefined && asked.length === 0);
    }
  } finally { process.chdir(cwd); process.env.CODEX_HOME = signedOut; }
  const empty = folder("agent-signed-out");
  linkSignIn(operatorCodexHome(), empty);
  check("an agent without a sign-in gets no link", readdirSync(empty).length === 0);
  process.env.CODEX_HOME = " ";
  check("a blank CODEX_HOME is the usual folder", operatorCodexHome() === join(homedir(), ".codex"));
  process.env.CODEX_HOME = join(signedIn, "auth.json");
  check("a CODEX_HOME that is a file has no sign-in behind it", onWindows(REFUSES, signInLinkRefusal) === undefined && asked.length === 0 && thrown(() => linkSignIn(operatorCodexHome(), empty)) === undefined && readdirSync(empty).length === 0);
  if (process.platform !== "win32") { // A link that leads to itself can be neither followed nor called missing.
    const loop = process.env.CODEX_HOME = folder("loop");
    symlinkSync("auth.json", join(loop, "auth.json"));
    const unread = thrown(() => linkSignIn(operatorCodexHome(), empty));
    check("a sign-in that can't be looked at is not called missing", onWindows(REFUSES, signInLinkRefusal) === undefined && asked.length === 0 && !!unread?.message.startsWith("Cotal can't tell whether you are signed in to Codex: ELOOP"), unread?.message);
  }
  process.env.CODEX_HOME = signedIn;

  const agent = folder("agent");
  const fails = (says: Says, code: string): Error | undefined => onWindows(says, () => thrown(() => linkSignIn(signedIn, agent)), code);
  check("a link that Windows then refuses names Developer Mode when Windows confirms it", fails(REFUSES, "EPERM")?.message === REFUSAL);
  const unclear = fails({ ...REFUSES, rights: undefined }, "EPERM");
  check("without that confirmation the launch stops with Windows' own reason", !!unclear?.message.startsWith("Cotal couldn't link your Codex sign-in into this agent's own Codex folder: EPERM: refused by the test") && !unclear.message.includes("Developer Mode") && (unclear.cause as NodeJS.ErrnoException).code === "EPERM", unclear?.message);
  const full = fails(REFUSES, "ENOSPC");
  check("another failure keeps its own reason, also there", !!full?.message.includes("own Codex folder: ENOSPC:") && !full.message.includes("Developer Mode"), full?.message);
  check("a failed link leaves no copy of the sign-in", readdirSync(agent).length === 0);

  // The real system: a real try to make a link, beside what the check says.
  const tried = thrown(() => symlinkSync(join(signedIn, "auth.json"), join(root, "try"))) as NodeJS.ErrnoException | undefined;
  const denied = process.platform === "win32" && tried?.code === "EPERM";
  check(`the check agrees with this computer, where a link ${tried ? `fails with ${tried.code}` : "works"}`, signInLinkRefusal() === (denied ? REFUSAL : undefined));
  const linked = thrown(() => linkSignIn(signedIn, agent));
  if (!tried) check("the agent's folder has a link to the sign-in", !linked && readlinkSync(join(agent, "auth.json")) === join(signedIn, "auth.json") && existsSync(join(agent, "auth.json")));
  else check("the agent's link fails for the same reason", denied ? linked?.message === REFUSAL : !!linked?.message.includes(`own Codex folder: ${tried.code}:`), linked?.message);
} finally {
  if (before === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = before;
  rmSync(root, { recursive: true, force: true });
}
finish();
