/** The private Node a chat runs on, made from a stand-in desktop app on a real Windows filesystem. Run only on a Windows
 *  runner. icacls, addressed by SID so its output language does not matter, sets up the folders another account can use. */
import { strict as assert } from "node:assert";
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chatNode, ChatNodeRefused } from "../src/chat-node.js";

const [, script, home, start] = process.argv;
if (home) {
  // One of several setups that publish the same copy at the same moment.
  process.env.COTAL_HOME = home;
  while (Date.now() < Number(start)) { /* start together */ }
  process.stdout.write(String(chatNode(join(home, "node.exe"), join(home, "runtime", "dist", "cotal.js"))));
  process.exit(0);
}

assert.equal(process.platform, "win32", "this suite requires a native Windows runner");
const USERS = "*S-1-5-32-545";
let checks = 0;
const check = (name: string, condition: boolean, detail?: unknown): void => {
  if (!condition) console.error(`FAIL ${name}`, detail === undefined ? "" : JSON.stringify(detail));
  assert.ok(condition, name);
  checks++;
  console.log(`PASS ${name}`);
};
const icacls = (...args: string[]) => execFileSync("icacls", args, { stdio: "pipe" });
const root = realpathSync.native(mkdtempSync(join(tmpdir(), "chat-node-")));
/** A Cotal home that is also the app's install folder, as a default installation is. */
const app = (name: string, desktop = true) => {
  const home = join(root, name), node = join(home, "node.exe"), entry = join(home, "runtime", "dist", "cotal.js");
  mkdirSync(dirname(entry), { recursive: true });
  writeFileSync(node, `MZ ${name} ${"node".repeat(4096)}`);
  writeFileSync(entry, "");
  if (desktop) writeFileSync(join(home, "runtime", "desktop-runtime.json"), "{}");
  const run = () => { process.env.COTAL_HOME = home; return chatNode(node, entry); };
  return { home, node, entry, run, store: join(home, "daemon", "mr", "chat-node") };
};
const refusal = (run: () => unknown): string => { try { run(); return ""; } catch (error) { return error instanceof ChatNodeRefused ? error.message : `another error: ${String(error)}`; } };
const leftovers = (store: string) => readdirSync(store).filter((name) => name.startsWith(".copy-"));

try {
  const first = app("first");
  const copy = first.run()!;
  check("C1 a desktop app's chats get a copy of its own Node, outside the folder an update replaces",
    copy === join(first.store, basename(dirname(copy)), "cotal-node.exe") && readFileSync(copy).equals(readFileSync(first.node)), copy);
  const made = statSync(copy).mtimeMs;
  check("C2 the next setup reuses the copy as it is", first.run() === copy && statSync(copy).mtimeMs === made && readdirSync(first.store).length === 1);

  writeFileSync(first.node, "MZ a newer Node");
  const newer = first.run()!;
  check("C3 an app update adds a copy and keeps the one an open chat still runs", newer !== copy && existsSync(copy) && readdirSync(first.store).length === 2, readdirSync(first.store));

  appendFileSync(newer, "changed");
  const changed = readFileSync(newer);
  check("C4 a changed copy is refused and left as it is", /is not the Node this Cotal app installed/.test(refusal(first.run)) && readFileSync(newer).equals(changed), refusal(first.run));

  const linked = app("linked");
  const second = linked.run()!;
  linkSync(second, join(root, "another-name.exe"));
  check("C5 a copy with a second name is refused", /one name/.test(refusal(linked.run)), refusal(linked.run));

  const shared = app("shared");
  shared.run();
  icacls(shared.store, "/grant", `${USERS}:(OI)(CI)(RX)`);
  check("C6 a store another account can open is refused", /another account can use/.test(refusal(shared.run)), refusal(shared.run));

  const moved = app("moved");
  moved.run();
  renameSync(moved.store, join(root, "elsewhere"));
  symlinkSync(join(root, "elsewhere"), moved.store, "junction");
  check("C7 a store that is a junction is refused", /can't keep a private copy/.test(refusal(moved.run)), refusal(moved.run));

  const writable = app("writable");
  icacls(writable.node, "/grant", `${USERS}:(M)`);
  check("C8 an app another account can change is refused by name, and no copy is made",
    refusal(writable.run).includes(`${writable.node} lets another account write`) && !existsSync(join(writable.home, "daemon")), refusal(writable.run));

  const command = app("command", false);
  check("C9 an installation that is not the desktop app gets no copy", command.run() === undefined && !existsSync(join(command.home, "daemon")));
  const other = app("other");
  process.env.COTAL_HOME = other.home;
  check("C10 a Cotal that runs on another Node keeps that Node", chatNode(process.execPath, other.entry) === undefined && !existsSync(join(other.home, "daemon")));

  const full = app("full");
  writeFileSync(join(full.home, "daemon"), "a file where the folder belongs");
  check("C12 a copy that can't be written is refused in the same way", /can't keep a private copy/.test(refusal(full.run)), refusal(full.run));

  const busy = app("busy");
  const at = String(Date.now() + 5_000);
  const answers = await Promise.all(Array.from({ length: 4 }, () => new Promise<string>((resolve, reject) => {
    const child = spawn(process.execPath, [...process.execArgv, script ?? fileURLToPath(import.meta.url), busy.home, at], { stdio: ["ignore", "pipe", "inherit"], windowsHide: true });
    let text = "";
    child.stdout.on("data", (data) => { text += data; });
    child.on("error", reject);
    child.on("close", (code) => code === 0 ? resolve(text) : reject(new Error(`a setup ended with ${code}`)));
  })));
  check("C11 setups at the same moment agree on one copy and leave nothing behind",
    new Set(answers).size === 1 && existsSync(answers[0]!) && readdirSync(busy.store).length === 1 && leftovers(busy.store).length === 0, { answers, left: readdirSync(busy.store) });
  console.log(`chat-node-native: ${checks} checks passed`);
} finally {
  rmSync(root, { recursive: true, force: true });
}
