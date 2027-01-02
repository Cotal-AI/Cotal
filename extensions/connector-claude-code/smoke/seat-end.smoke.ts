/*
 * Why a seat's connector process ended reaches the next one. This suite starts the built `dist/seat.cjs` again and again over
 * one agent's launch material, as Claude Code does after its MCP server ended, ends it in each way a seat can end, and reads what the next
 * one prints as it starts. A refusing TCP listener stands in for the broker.
 *
 * Run: pnpm smoke:claude-seat-end
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { controlCall } from "@cotal-ai/core";
import { writeLaunchMaterial } from "@cotal-ai/core/launch-material";
import { createSuite } from "@cotal-ai/smoke-kit";

const SEAT = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "seat.cjs");
const scratch = mkdtempSync(join(tmpdir(), "seat-end-"));
process.env.TMPDIR = scratch;
const { check, finish } = createSuite();
const children = new Set<ChildProcess>();
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const INITIALIZE = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "seat-end", version: "1" } } };
const SECRET = "words-that-must-not-be-kept";
const BEFORE = "the connector before this one";

const crash = join(scratch, "crash.cjs");
writeFileSync(crash, `process.on("SIGUSR2", () => { throw new TypeError(${JSON.stringify(SECRET)}); });\n`);
const key = randomBytes(32).toString("hex");
const socket = join(scratch, "control.sock");

type Seat = { child: ChildProcess; exited: Promise<unknown[]>; served: boolean; line?: string; stderr: () => string };

/** Start one connector over `env`; resolves once it serves or has ended. */
async function start(env: Record<string, string>): Promise<Seat> {
  const child = spawn(process.execPath, [SEAT], {
    cwd: scratch,
    env: { PATH: process.env.PATH!, HOME: scratch, TMPDIR: scratch, LANG: "C.UTF-8", COTAL_WORKSPACE_ROOT: scratch, NODE_OPTIONS: `--require ${crash}`, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  children.add(child);
  const exited = once(child, "exit");
  let stdout = "", stderr = "";
  child.stdout!.setEncoding("utf8").on("data", (d: string) => (stdout += d));
  child.stderr!.setEncoding("utf8").on("data", (d: string) => (stderr += d));
  child.stdin!.on("error", () => {});
  child.stdin!.write(`${JSON.stringify(INITIALIZE)}\n`);
  for (const end = Date.now() + 20_000; Date.now() < end && !stdout.includes('"id":1') && child.exitCode === null && child.signalCode === null; ) await wait(50);
  return { child, exited, served: stdout.includes('"id":1'), line: stderr.split("\n").find((l) => l.includes(BEFORE)), stderr: () => stderr };
}

async function gone(seat: Seat): Promise<unknown[]> {
  return Promise.race([seat.exited, wait(20_000).then(() => ["still running"])]);
}

const broker = createServer((s) => s.destroy());
try {
  broker.listen(0, "127.0.0.1");
  await once(broker, "listening");
  const servers = `nats://127.0.0.1:${(broker.address() as { port: number }).port}`;
  const material = writeLaunchMaterial({ servers, controlKey: key, controlVersion: 1 });
  const record = join(dirname(material), "server-end.json");
  const managed = { COTAL_NAME: "seat_end", COTAL_SPACE: "seat_end", COTAL_CHANNEL: "0", COTAL_CONTROL_SOCKET: socket, COTAL_LAUNCH_MATERIAL: material };

  const first = await start(managed);
  check("the first connector of an agent serves and names none before it", first.served && first.line === undefined, first.stderr());
  check("its record is private and names itself without an end", (process.platform === "win32" || (statSync(record).mode & 0o777) === 0o600)
    && JSON.parse(readFileSync(record, "utf8")).pid === first.child.pid && !("cause" in JSON.parse(readFileSync(record, "utf8"))), readFileSync(record, "utf8"));

  const ways: [string, string, (seat: Seat) => void][] = [
    ["Claude Code closes its input", "Claude Code closed its input", (seat) => void seat.child.stdin!.end()],
    ["the Manager asks it to stop", "the Manager asked it to stop", () => void controlCall({ path: socket, token: key, version: 1 }, { op: "shutdown" }, { timeoutMs: 5_000, maxReplyBytes: 4_096 }).catch(() => {})],
    ...(process.platform === "win32" ? [] : [
      ["it gets SIGTERM", "it got a signal (SIGTERM)", (seat) => void seat.child.kill("SIGTERM")],
      ["an unexpected error ends it", "an unexpected error ended it (TypeError)", (seat) => void seat.child.kill("SIGUSR2")],
      ["it is killed from outside", "ended without a record: it was killed from outside", (seat) => void seat.child.kill("SIGKILL")],
    ] as [string, string, (seat: Seat) => void][]),
  ];
  let seat = first;
  for (const [what, words, end] of ways) {
    const pid = seat.child.pid;
    end(seat);
    const how = await gone(seat);
    const kept = readFileSync(record, "utf8");
    seat = await start(managed);
    check(`when ${what}, the next connector says so and serves`, seat.served && seat.line?.includes(`(process ${pid}, `) === true && seat.line.includes(words), { how, kept, line: seat.line });
    check(`the record then holds no key and no error text (${what})`, !kept.includes(key) && !kept.includes(SECRET) && !seat.stderr().includes(SECRET) && !kept.includes(servers), kept);
  }

  const second = await start(managed);
  check("a second connector beside a running one says nothing about it", second.line === undefined, second.stderr());
  second.child.kill("SIGKILL");
  await gone(second);
  seat.child.kill("SIGKILL");
  await gone(seat);

  const refused = await start({ ...managed, COTAL_CONTROL_SOCKET: join(scratch, "missing", "control.sock") });
  const afterRefusal = await start(managed);
  check("a connector that could not start leaves that to the next one", !refused.served && afterRefusal.served && afterRefusal.line?.includes(`(process ${refused.child.pid}, `) === true
    && /its start failed|it exited by itself \(1\)/.test(afterRefusal.line), { refused: refused.stderr(), line: afterRefusal.line });
  afterRefusal.child.kill("SIGKILL");
  await gone(afterRefusal);

  for (const [what, text] of [["damaged", "{"], ["foreign", JSON.stringify({ pid: 2 ** 31, started: 1, ended: 2, cause: "toString", detail: SECRET + " x" })]] as const) {
    writeFileSync(record, text, { mode: 0o600 });
    const next = await start(managed);
    check(`a ${what} record stops nothing and none of its words are printed`, next.served && !next.stderr().includes(SECRET) && !next.stderr().includes("toString"), next.stderr());
    next.child.kill("SIGKILL");
    await gone(next);
  }

  if (process.platform !== "win32") {
    const other = join(scratch, "other");
    writeFileSync(other, "kept as it is");
    rmSync(record);
    symlinkSync(other, record);
    const linked = await start(managed);
    linked.child.stdin!.end();
    await gone(linked);
    check("a link in the record's place is left alone, and the seat serves", linked.served && lstatSync(record).isSymbolicLink() && readFileSync(other, "utf8") === "kept as it is", linked.stderr());
  }

  const home = join(scratch, "plain");
  mkdirSync(home);
  const plain = await start({ HOME: home, COTAL_WORKSPACE_ROOT: home });
  plain.child.stdin!.end();
  await gone(plain);
  check("a conversation that no launcher started keeps no record", plain.served && !readdirSync(home, { recursive: true }).some((f) => String(f).endsWith("server-end.json")) && !existsSync(join(scratch, "server-end.json")), plain.stderr());
} catch (e) {
  check("the suite ran to its end", false, (e as Error).stack);
} finally {
  for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  broker.close();
  rmSync(scratch, { recursive: true, force: true });
  finish();
  process.exit();
}
