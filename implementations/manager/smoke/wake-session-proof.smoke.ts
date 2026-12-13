/**
 * The session proof of a woken seat, against the deadline its wake started with.
 *
 * A child process serves a real authenticated control endpoint and answers the session query with
 * the right session id. Its code is fixed, and it reads the endpoint, token included, from a private
 * stdin pipe, so the endpoint is in no argument and no environment variable. The suite pauses that
 * child (SIGSTOP) before the Manager asks, and resumes it (SIGCONT) either after the deadline, while
 * the first query is still waiting on its reply, or before the deadline. A valid answer that arrives
 * after the deadline must not prove the session; the same answer before it must.
 *
 * The output is closed: labels, booleans and timings. No reply text, error or stack is printed.
 *
 * Run: pnpm smoke:manager-wake-session-proof
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { skipSuite } from "@cotal-ai/smoke-kit";
import { controlEndpoint } from "@cotal-ai/connector-core";
import type { ControlEndpoint } from "@cotal-ai/core";
import { Manager } from "../dist/index.js";

if (process.platform === "win32") skipSuite("SIGSTOP and SIGCONT are POSIX signals");

const SESSION = "01999999-9999-7999-8999-000000000617";
let passed = 0, failed = 0;
const check = (label: string, condition: boolean, shown?: Record<string, boolean | number | null>): void => {
  console.log(`${condition ? "PASS" : "FAIL"} ${label}${shown === undefined ? "" : ` ${JSON.stringify(shown)}`}`);
  if (condition) passed++; else failed++;
};
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The child's fixed code: read one line from stdin (the endpoint), serve it, answer SESSION, and
 *  say LISTENING once bound. */
const CHILD = `
import { createInterface } from "node:readline";
const { startControlServer } = await import("@cotal-ai/connector-core");
const line = await new Promise((resolve) => createInterface({ input: process.stdin }).once("line", resolve));
const endpoint = JSON.parse(line);
const server = startControlServer({}, endpoint, async () => ({}), { onSession: () => "${SESSION}" });
server.on("listening", () => process.stdout.write("LISTENING\\n"));
setInterval(() => {}, 1 << 30);
`;

/** A child that serves `endpoint` and answers the session query with SESSION; resolves once listening.
 *  Its stderr is discarded, so nothing it reports reaches the suite's output. */
async function serveSession(endpoint: ControlEndpoint): Promise<ChildProcess> {
  const child = spawn(process.execPath, ["--input-type=module", "-e", CHILD], { cwd: import.meta.dirname, stdio: ["pipe", "pipe", "ignore"] });
  child.stdin!.end(`${JSON.stringify(endpoint)}\n`);
  await new Promise<void>((resolve, reject) => {
    createInterface({ input: child.stdout! }).on("line", (line) => { if (line === "LISTENING") resolve(); });
    child.once("exit", () => reject(new Error("the session server exited before it listened")));
  });
  return child;
}

/** Stop a child and wait until it has exited. */
async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  child.kill("SIGKILL");
  await exited;
}

type Proof = (a: unknown, expected: string, handle: unknown, control: ControlEndpoint, deadline: number) => Promise<void>;
const root = mkdtempSync(join(tmpdir(), "cotal-wake-proof-"));
const manager = new Manager({ space: "smoke", workspaceRoot: root, runtime: "pty" });
const proof: Proof = (...args) => (manager as unknown as { sessionRecovery: { awaitRecoveredSession: Proof } }).sessionRecovery.awaitRecoveredSession(...args);
const runningHandle = { status: () => "running" };
const dirs: string[] = [];

/** Pause the server, ask for the proof with a deadline `deadlineMs` away, and resume the server at
 *  `resumeMs`. Returns whether the proof held, whether a refusal was the proof's own, and when it
 *  settled. */
async function proveWithResume(name: string, deadlineMs: number, resumeMs: number) {
  const endpoint = controlEndpoint("smoke", name, dirs);
  const child = await serveSession(endpoint);
  try {
    process.kill(child.pid!, "SIGSTOP");
    // The Manager's deadlines are on the monotonic clock.
    const started = performance.now();
    const settled = proof({ name }, SESSION, runningHandle, endpoint, started + deadlineMs)
      .then(() => ({ proved: true, refusedAsUnproved: false }), (error: Error) => ({ proved: false, refusedAsUnproved: error.message.includes("did not prove session") }));
    await wait(resumeMs);
    process.kill(child.pid!, "SIGCONT");
    const result = await settled;
    return { ...result, settledAfterMs: Math.round(performance.now() - started) };
  } finally {
    await stopChild(child);
  }
}

try {
  // The first query starts at once and waits up to 2 s for its reply; the server answers when it is
  // resumed at 800 ms, after the 500 ms deadline, while that query is still waiting.
  const late = await proveWithResume("late-reply", 500, 800);
  check("a valid session reply that arrives after the deadline does not prove the session", !late.proved && late.refusedAsUnproved, late);
  // Control: the same server resumed at 200 ms, before the deadline, proves the session.
  const early = await proveWithResume("early-reply", 500, 200);
  check("control: the same reply before the deadline proves the session", early.proved, early);
} catch {
  check("scenario threw", false);
} finally {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
}

const EXPECTED_CHECKS = 2;
if (passed + failed !== EXPECTED_CHECKS) {
  console.log(`SUITE INCOMPLETE: ran ${passed + failed} of ${EXPECTED_CHECKS} checks`);
  failed++;
}
console.log(`wake-session-proof.smoke: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
