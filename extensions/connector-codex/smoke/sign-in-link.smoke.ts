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
 * suite puts them in place of the two programs. One check asks the real system.
 *
 * `CODEX_HOME` can lead to the agent's own folder. The last part starts the agent's real host with such
 * a name and looks at the sign-in in that folder afterwards.
 *
 * Run: pnpm smoke:codex-sign-in-link
 */
import childProcess from "node:child_process";
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { discardLaunchArtifacts, type LaunchOpts } from "@cotal-ai/core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { codexConnector } from "../src/index.js";
import { codexSeatHome } from "../src/session.js";
import { linkSignIn, operatorCodexHome, signInLinkObstacle, signInLinkRefusal } from "../src/sign-in-link.js";

const { check, finish } = createSuite();
const root = realpathSync(mkdtempSync(join(tmpdir(), "cotal-sign-in-link-")));
const REFUSAL = "Codex agents can't run on this computer yet. Windows doesn't let this account make the link they need for the sign-in. It allows that when Developer Mode is on, a setting for the whole computer that an administrator can change in Windows Settings.";
/** A start that is refused also names the other way, which an app shows beside the setting. */
const REFUSED = `${REFUSAL} An agent can also have a Codex sign-in of its own instead: https://docs.cotal.ai/docs/connect-codex/#own-sign-in`;
const UNCLEAR = "Cotal couldn't check whether Windows lets Codex agents use your sign-in. The next agent you start shows it.";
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
  const cases: [string, Says, "refused" | "allowed" | "unclear"][] = [
    ["Developer Mode on", { ...REFUSES, key: ON }, "allowed"],
    ["Developer Mode off", REFUSES, "refused"],
    ["Developer Mode off, an account that holds the right", { ...REFUSES, rights: HOLDS }, "allowed"],
    ["a key with other values only", { ...REFUSES, key: mode("AllowAllTrustedApps    REG_DWORD    0x1") }, "refused"],
    ["a key without any value, which Windows answers with an empty line", { ...REFUSES, key: "\r\n" }, "refused"],
    ["an empty answer for a key that isn't listed", { key: "\r\n", parent: NO_KEY, rights: ORDINARY }, "unclear"],
    ["an empty answer, and none about the key above it", { key: "\r\n", rights: ORDINARY }, "unclear"],
    ["an answer that doesn't name the key", { ...REFUSES, key: "\r\n    AllowDevelopmentWithoutDevLicense    REG_DWORD    0x0\r\n" }, "unclear"],
    ["a computer that never had the key", { parent: NO_KEY, rights: ORDINARY }, "refused"],
    ["a value above that ends like the key", { parent: NO_KEY.replace("C:\\Program Files", "C:\\x\\AppModelUnlock"), rights: ORDINARY }, "refused"],
    ["an empty answer about the key above it", { parent: "\r\n", rights: ORDINARY }, "unclear"],
    ["a key that is there and can't be read", { parent: WITH_KEY, rights: ORDINARY }, "unclear"],
    ["no answer about the setting at all", { rights: ORDINARY }, "unclear"],
    ["a setting of another kind", { ...REFUSES, key: mode("AllowDevelopmentWithoutDevLicense    REG_SZ    no") }, "unclear"],
    ["no answer about the rights", { ...REFUSES, rights: undefined }, "unclear"],
    ["an empty list of rights", { ...REFUSES, rights: "\r\n" }, "unclear"],
    ["a list of rights that stops within a line", { ...REFUSES, rights: `"SeChangeNotifyPrivilege",` }, "unclear"],
    ["a list of rights with a line that is none", { ...REFUSES, rights: `${ORDINARY}"SeCreateSymb` }, "unclear"],
    ["the right's name in another right's description", { ...REFUSES, rights: `${ORDINARY}"SeShutdownPrivilege","not SeCreateSymbolicLinkPrivilege","Disabled"\r\n` }, "refused"],
    ["no answer about the setting, and an account that holds the right", { rights: HOLDS }, "allowed"],
  ];
  const OBSTACLES = { refused: { reason: REFUSAL, setting: "windows-developer-mode" }, allowed: undefined, unclear: { reason: UNCLEAR } };
  for (const [name, says, meant] of cases) {
    const got = onWindows(says, signInLinkRefusal), shown = onWindows(says, () => codexConnector.launchObstacle!());
    check(`${name}: ${meant === "refused" ? "refused" : "not refused"}`, got === (meant === "refused" ? REFUSED : undefined), got);
    check(`${name}: an app shows ${meant === "refused" ? "the setting" : meant === "allowed" ? "nothing" : "that it isn't clear"}`, JSON.stringify(shown) === JSON.stringify(OBSTACLES[meant]), shown);
  }
  onWindows({ parent: NO_KEY, rights: ORDINARY }, signInLinkRefusal);
  check("it only reads, with Windows' own programs", asked.join("\n") === [`C:\\Windows\\System32\\reg.exe query ${FULL}\\AppModelUnlock`, `C:\\Windows\\System32\\reg.exe query ${FULL}`, "C:\\Windows\\System32\\whoami.exe /priv /fo csv /nh"].join("\n"), asked);

  check("the connector refuses the way a Manager asks, with a folder", onWindows(REFUSES, () => codexConnector.launchUnavailable!({ cwd: workspace })) === REFUSED);
  check("and the way a start in the terminal asks, without one", onWindows(REFUSES, () => codexConnector.launchUnavailable!({ resume: undefined })) === REFUSED);
  check("asked without a launch, as `cotal setup` does, it refuses nothing and asks Windows nothing", onWindows(REFUSES, () => codexConnector.launchUnavailable!()) === undefined && asked.length === 0);
  for (const validateOnly of [true, undefined])
    check(`the launch itself refuses with the same words (${validateOnly ? "the check before it" : "the real one"})`, onWindows(REFUSES, () => thrown(() => codexConnector.buildLaunch({ ...launch, lifecycleUid: "life", validateOnly })))?.message === REFUSED);
  check("a refused launch wrote nothing into the workspace", readdirSync(workspace).length === 0);
  check("with Developer Mode on it does not", onWindows({ ...REFUSES, key: ON }, () => thrown(() => codexConnector.buildLaunch({ ...launch, validateOnly: true }))) === undefined);

  const signedOut = process.env.CODEX_HOME = folder("signed-out");
  check("without a sign-in there is no link to refuse, and nothing is asked", onWindows(REFUSES, signInLinkRefusal) === undefined && asked.length === 0);
  check("and nothing to show", onWindows(REFUSES, signInLinkObstacle) === undefined && asked.length === 0);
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
      check(`${name} is shown as unclear, unless Windows allows every link`, onWindows(REFUSES, signInLinkObstacle)?.reason === UNCLEAR && onWindows({ ...REFUSES, key: ON }, signInLinkObstacle) === undefined);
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
    check("and an app shows that it isn't clear", onWindows(REFUSES, signInLinkObstacle)?.reason === UNCLEAR && asked.length === 0);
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
  check(`the check agrees with this computer, where a link ${tried ? `fails with ${tried.code}` : "works"}`, signInLinkRefusal() === (denied ? REFUSED : undefined));
  if (!tried || denied) check("and so does what an app shows", JSON.stringify(signInLinkObstacle()) === JSON.stringify(denied ? { reason: REFUSAL, setting: "windows-developer-mode" } : undefined));
  const linked = thrown(() => linkSignIn(signedIn, agent));
  if (!tried) check("the agent's folder has a link to the sign-in", !linked && readlinkSync(join(agent, "auth.json")) === join(signedIn, "auth.json") && existsSync(join(agent, "auth.json")));
  else check("the agent's link fails for the same reason", denied ? linked?.message === REFUSAL : !!linked?.message.includes(`own Codex folder: ${tried.code}:`), linked?.message);

  // The agent's real host. It ends by itself right after it prepared the folder: the file it is to keep its conversation in is not this agent's.
  const names = { space: "s", name: "Seat" }, seat = codexSeatHome(root, names.space, names.name), seatFile = join(seat, "auth.json");
  mkdirSync(seat, { recursive: true });
  const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_") && key !== "CODEX_HOME"));
  const PREPARED = "Codex session state path does not match this lifecycle";
  /** The last line the host wrote before it ended. */
  const host = (codexHome: string): string => childProcess.spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), fileURLToPath(new URL("../src/host-main.ts", import.meta.url))], {
    cwd: root, encoding: "utf8", timeout: 120_000, windowsHide: true,
    env: { ...clean, CODEX_HOME: codexHome, COTAL_HOME: join(root, "cotal"), COTAL_SPACE: names.space, COTAL_NAME: names.name, COTAL_LIFECYCLE_UID: "l".repeat(30), COTAL_CODEX_HOME: root, COTAL_CODEX_SESSION_STATE: join(root, "another-agent.json") },
  }).stderr.trimEnd().split(/\r?\n/).at(-1)!;
  /** Whether the agent's own sign-in is there as it was, after a host that got as far as `end`. */
  const keeps = (codexHome: string, end: string): boolean => {
    writeFileSync(seatFile, "mine");
    const said = host(codexHome), kept = existsSync(seatFile) && readFileSync(seatFile, "utf8") === "mine";
    if (!said.includes(end) || !kept) console.log(`  the host said: ${said}`);
    return said.includes(end) && kept;
  };
  check("the host leaves the sign-in in the agent's own folder when CODEX_HOME names that folder", keeps(seat, PREPARED));
  symlinkSync(root, join(root, "way"), "junction");
  check("also when CODEX_HOME leads there over a link", keeps(codexSeatHome(join(root, "way"), names.space, names.name), PREPARED));
  if (process.platform !== "win32") {
    symlinkSync("around", join(root, "around"));
    check("it stops before it removes anything when it can't tell where CODEX_HOME leads", keeps(join(root, "around"), "Cotal can't tell whether CODEX_HOME leads to this agent's own Codex folder: ELOOP"));
  }
  if (!tried) {
    const elsewhere = join(folder("elsewhere", true), "auth.json");
    rmSync(seatFile);
    symlinkSync(elsewhere, seatFile);
    check("with another CODEX_HOME the host links the sign-in in there, in place of an older link", host(signedIn).includes(PREPARED) && readlinkSync(seatFile) === join(signedIn, "auth.json") && existsSync(elsewhere));
  }
  rmSync(seatFile, { force: true });
  writeFileSync(seatFile, "old");
  check("with one that isn't there, the agent has no sign-in", host(join(root, "gone")).includes(PREPARED) && !readdirSync(seat).includes("auth.json"));
} finally {
  if (before === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = before;
  rmSync(root, { recursive: true, force: true });
}
finish();
