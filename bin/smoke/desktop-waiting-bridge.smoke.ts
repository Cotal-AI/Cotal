/**
 * Cotal Desktop keeps one bridge (`cotal daemon desktop`) loaded for the next request of its window. This runs the built program and shows what
 * such a waiting bridge does: an empty first line says that the request comes later, and then it waits for as long as its input is open. It
 * reads nothing of the person's before the request, so its answer is as new as that of a fresh one. Without that line the wait for a request
 * stays limited.
 *
 * Run: pnpm smoke:desktop-waiting-bridge
 */
import { spawn } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { mkSecretDir } from "@cotal-ai/core/secret-fs";
import { createSuite, smokeTelemetryEnv, withDeadline } from "@cotal-ai/smoke-kit";

const { check, finish } = createSuite();
const cli = fileURLToPath(new URL("../dist/cotal.js", import.meta.url)), root = realpathSync.native(mkdtempSync(join(tmpdir(), "waiting-"))), home = join(root, "home");
const SYSTEM = /^(path|pathext|systemroot|systemdrive|windir|comspec|temp|tmp|tmpdir|os|lang)$/i;
/** Says on the error output when the program begins to read its input: by then it has loaded. */
const LOADED = `const input = Object.getOwnPropertyDescriptor(process, "stdin"); let said = false; Object.defineProperty(process, "stdin", { ...input, get() { if (!said) { said = true; process.stderr.write("loaded\\n"); } return input.get.call(process); } });`;
const LIMIT = 60_000, WAIT = 11_000;

function bridge() {
  const child = spawn(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(LOADED)}`, cli, "daemon", "desktop"], {
    cwd: root, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
    env: smokeTelemetryEnv({ ...Object.fromEntries(Object.entries(process.env).filter(([name]) => SYSTEM.test(name))), HOME: home, USERPROFILE: home, LOCALAPPDATA: join(home, "local"), APPDATA: join(home, "roaming"), COTAL_NO_UPDATE_CHECK: "1" }),
  });
  let said = "", notes = "";
  child.stdin.on("error", () => {});
  child.stdout.setEncoding("utf8").on("data", chunk => { said += chunk; });
  const loaded = new Promise<void>(resolve => child.stderr.setEncoding("utf8").on("data", chunk => { notes += chunk; if (notes.includes("loaded\n")) resolve(); }));
  const ended = new Promise<number | null>(resolve => child.once("close", resolve));
  return {
    child, ended: withDeadline(ended, LIMIT, "the bridge did not end"), loaded: withDeadline(loaded, LIMIT, "the bridge did not load"),
    quiet: () => said === "" && notes === "loaded\n" && child.exitCode === null,
    answers: () => said.split("\n").filter(Boolean).map(line => JSON.parse(line) as { ok?: boolean; result?: Record<string, unknown>; error?: { code?: string } }),
  };
}
type Bridge = ReturnType<typeof bridge>;
async function ask(it: Bridge, request: Record<string, unknown>) {
  it.child.stdin.write(`${JSON.stringify(request)}\n`);
  const code = await it.ended, answers = it.answers();
  return { code, count: answers.length, ...answers[0] };
}
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

const running: Bridge[] = [];
const start = (first?: string) => { const it = bridge(); running.push(it); if (first) it.child.stdin.write(first); return it; };
try {
  mkSecretDir(home);
  const before = await ask(start(), { op: "update-policy", auto: false });
  check("a fresh bridge saves a choice", before.ok === true && before.result?.auto === false, before);

  const [waiting, control, abandoned, twice] = [start("\n"), start(), start("\n"), start("\n")];
  await Promise.all([waiting, control, abandoned, twice].map(it => it.loaded));
  const changed = await ask(start(), { op: "update-policy", auto: true });
  check("the choice changes while one waits", changed.ok === true && changed.result?.auto === true, changed);
  await pause(WAIT);
  check("one that was told that its request comes later still waits, and says nothing", waiting.quiet(), waiting.answers());
  const refused = control.answers();
  check("control: without that line the wait has ended", await control.ended === 0 && refused.length === 1 && refused[0]?.error?.code === "BAD_REQUEST", refused);
  const answer = await ask(waiting, { op: "update-policy" });
  check("it answers its request with what is saved by then", answer.code === 0 && answer.count === 1 && answer.ok === true && answer.result?.auto === true, answer);
  abandoned.child.stdin.end();
  check("it ends when its input does", await abandoned.ended === 0 && abandoned.answers()[0]?.error?.code === "BAD_REQUEST", abandoned.answers());
  twice.child.stdin.write("\n");
  check("a second empty line is no request", await twice.ended === 0 && twice.answers()[0]?.error?.code === "BAD_REQUEST", twice.answers());
} finally {
  for (const { child, ended } of running) { child.kill("SIGKILL"); await ended.catch(() => undefined); }
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
finish();
