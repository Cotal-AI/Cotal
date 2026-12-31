/**
 * What a pty stream delivers when its child exited before the first read, with node-pty alone and with
 * {@link keepPtyRest}. The event loop is held until the child has exited, so every read comes after that.
 * Run: tsx packages/seat/smoke/pty-rest.smoke.ts
 */
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import pty from "@lydell/node-pty";
import { createSuite, skipSuite } from "@cotal-ai/smoke-kit";
import { keepPtyRest } from "../src/pty-rest.js";

if (process.platform !== "linux") skipSuite("pty rest: the Linux custodian only");
const { check, finish } = createSuite();
// 8400 bytes: three reads of at most 4095, and each limit cuts a four-byte character.
const text = "\u{1f642}".repeat(2100);
const [major = 0, minor = 0] = process.versions.uv.split(".").map(Number);
const early = major === 1 && minor < 52;

async function run(prepare: (proc: pty.IPty) => void): Promise<{ output: string; code: number }> {
  const proc = pty.spawn(process.execPath, ["-e", `process.stdout.write(${JSON.stringify(text)}, () => process.exit(3))`], { env: { PATH: process.env.PATH ?? "" } });
  let output = "";
  proc.onData((data) => { output += data; });
  // The output as it is when the exit is reported: what comes after that is late.
  const exited = new Promise<{ output: string; code: number }>((resolve) => proc.onExit(({ exitCode }) => resolve({ output, code: exitCode })));
  prepare(proc);
  // node-pty reaps the child from a thread of its own, so an exited child is a zombie or already gone.
  const running = (): boolean => {
    let stat: string;
    try { stat = readFileSync(`/proc/${proc.pid}/stat`, "utf8"); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ESRCH") return false;
      throw error;
    }
    return stat[stat.lastIndexOf(") ") + 2] !== "Z";
  };
  const deadline = Date.now() + 10_000;
  while (running() && Date.now() < deadline) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  check("the child has exited before the first read", !running() && output === "", { read: output.length });
  return exited;
}

const alone = await run(() => {});
// The 4095 bytes of the first read end in three bytes of a character, which the decoder may show as U+FFFD.
const firstRead = alone.output.replace(/\ufffd$/, "");
const complete = alone.output === text;
check(`libuv ${process.versions.uv}: node-pty alone delivered ${complete ? "the whole output" : "only the first read"}`,
  alone.code === 3 && (complete || (early && firstRead === "\u{1f642}".repeat(1023))), { length: alone.output.length, of: text.length });
const notes: string[] = [];
const kept = await run((proc) => keepPtyRest(proc, (line) => notes.push(line)));
check("the whole output arrives before the exit", kept.code === 3 && kept.output === text && notes.length === 0, { length: kept.output.length, of: text.length, notes });

// Even when the raw pty delivered everything, exercise EOF with a split character and two reads left.
const dir = mkdtempSync(join(tmpdir(), "pty-rest-"));
try {
  const bytes = Buffer.from(text);
  const rest = join(dir, "rest");
  writeFileSync(rest, bytes.subarray(4095));
  const fd = openSync(rest, "r");
  try {
    const stream = new Readable({ encoding: "utf8", read() {} });
    keepPtyRest({ fd, _socket: stream } as unknown as pty.IPty, line => notes.push(line));
    stream.push(bytes.subarray(0, 4095));
    stream.push(null);
    check("the drain completes the split character before EOF", stream.read() === text && notes.length === 0, notes);
  } finally { closeSync(fd); }
} finally { rmSync(dir, { recursive: true, force: true }); }

// A descriptor that cannot be read says nothing about the output, so it is reported.
const unreadable = openSync("/dev/null", "w");
const fake = { fd: unreadable, _socket: { pushed: [] as unknown[], push(chunk: unknown) { this.pushed.push(chunk); return true; } } };
keepPtyRest(fake as unknown as pty.IPty, (line) => notes.push(line));
fake._socket.push(null);
closeSync(unreadable);
check("a rest that cannot be read is noted, and the stream still ends", notes.length === 1 && /could not be read: EBADF/.test(notes[0]!) && fake._socket.pushed.length === 1 && fake._socket.pushed[0] === null, { notes, pushed: fake._socket.pushed });
let refusal = "";
try { keepPtyRest({ _socket: fake._socket } as unknown as pty.IPty, () => {}); } catch (error) { refusal = String(error); }
check("a node-pty without a descriptor is refused", /does not expose/.test(refusal), refusal);
finish();
