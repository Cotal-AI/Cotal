/** Protocol version this process speaks. v2 adds the claim generation (one controller per custodian);
 *  a v1 `hello` is still served until the first claim. */
export const PROTOCOL_VERSION = 2;

export const DEFAULT_COLS = 120;
export const DEFAULT_ROWS = 32;
/** How many rows of history the attach-time screen mirror retains, so a late attach still sees
 *  output that scrolled past. */
export const SCROLLBACK_ROWS = 1000;
/** How long a connector-declared startup prompt may take to appear before the seat fails loud. */
export const CONFIRM_TIMEOUT_MS = 15_000;
/** Grace window for a clean exit before a graceful stop escalates to SIGKILL. */
export const GRACE_MS = 3_000;
/**
 * How long a custodian stays up with NO authenticated controller before it stops its child and
 * exits. A custodian is meant to outlive the manager that adopted it only until a successor adopts
 * or reaps it; one whose manager and broker are both gone has nobody left to answer and holds ~65 MB
 * for nothing. Ten minutes is long enough for a manager restart to re-adopt a detached seat and for
 * a successor's reap to arrive, and short enough that a host running review lanes does not
 * accumulate orphans across a day (#1648).
 *
 * The child is stopped rather than abandoned: the custodian owns the only reader of that PTY, so an
 * exit that left the child running would trade a 65 MB orphan for a blocked one nobody can address.
 */
export const UNATTENDED_MS = 10 * 60_000;
/** How long a protocol v2 socket may stay connected after `hello` without claiming the seat. An
 *  authenticated socket keeps the unattended bound disarmed, so a stray or half-started controller
 *  must not be able to hold it off for ever. */
export const CLAIM_WINDOW_MS = 5_000;
/** How long a confirmed release waits for the custodian's answer before it reads as no reply. */
export const RELEASE_REPLY_MS = 2_000;

/** {@link UNATTENDED_MS}, or the override in `COTAL_SEAT_UNATTENDED_MS` (milliseconds, > 0). A
 *  malformed or non-positive value throws rather than silently restoring the default: a test or
 *  operator that asks for a bound and gets the ten-minute one instead would wait on the wrong clock. */
export function unattendedMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.COTAL_SEAT_UNATTENDED_MS;
  if (raw === undefined || raw === "") return UNATTENDED_MS;
  const ms = Number(raw);
  if (!Number.isFinite(ms) || ms <= 0)
    throw new Error(`COTAL_SEAT_UNATTENDED_MS must be a positive number of milliseconds; got ${JSON.stringify(raw)}`);
  return ms;
}
/**
 * Max JSON body the local protocol accepts in one frame.
 * A 1000-row, 120-col 16-color serialize is ~744 KiB, and JSON-escaping that
 * snapshot is 1_365_109 bytes. Truecolor fg+bg per cell is 4_876_998. 8 MiB
 * covers both so adopt can return scrollback; a 500 MiB claimed length still
 * fails the per-frame check.
 */
export const MAX_FRAME_SIZE = 8 * 1024 * 1024;
/** Max undecoded residual AFTER complete frames have been drained. */
export const MAX_BUFFER_SIZE = MAX_FRAME_SIZE + 4;

export type StopMode = "graceful" | "hard";

/**
 * Longest filesystem socket path this transport accepts.
 *
 * `sun_path` in `struct sockaddr_un` is 108 bytes on Linux. Whether the last byte may hold a path
 * character or must be the NUL is the kind of detail that is easy to assert and easy to get wrong,
 * so it was measured rather than reasoned about: a 108-byte path binds and the exact file appears on
 * disk; 109 creates `seat.soc`, 110 creates `seat.so`, 111 creates `seat.s`. So 108 is usable and
 * truncation begins at 109.
 *
 * What makes this worth a named refusal is that nothing below reports the overflow: libuv copies the
 * path into that fixed buffer and TRUNCATES it, then `listen` SUCCEEDS on the shortened name. The
 * custodian then chmods and unlinks the path it MEANT to bind, gets ENOENT, and dies; the launcher,
 * which only sees a pid that went away, reports `custodian exited before ready` and names nothing.
 *
 * That is not hypothetical. Two independent reviews of this issue set TMPDIR inside their review
 * worktree, whose deeper path pushed the seat socket to 121 bytes, and every gate run they attempted
 * died this way before reaching a single assertion. Both concluded the fix was unproven; the fix was
 * fine and the transport was lying about why it could not start.
 */
export const MAX_SOCKET_PATH = 108;

/** Refuse a socket path the kernel cannot hold, naming the limit, the overage and the cure. Called
 *  before any process is spawned, so an unusable custody root fails at the launch that asked for it
 *  rather than inside a detached process that cannot tell anyone. */
export function assertSocketPathFits(socket: string): string {
  const bytes = Buffer.byteLength(socket, "utf8");
  if (bytes > MAX_SOCKET_PATH)
    throw new Error(
      `seat socket path is ${bytes} bytes, over the ${MAX_SOCKET_PATH}-byte limit for a Unix socket: ${socket}. ` +
        `The kernel would truncate it silently and the custodian would bind a different name than it cleans up. ` +
        `Use a shorter custody root (a deep TMPDIR inside a worktree is the usual cause).`,
    );
  return socket;
}

export type ClientRequest =
  | { id: number; op: "hello"; token: string; seat?: string; space?: string; managerInstanceId?: string }
  | { id: number; op: "claim"; gen: number }
  | { id: number; op: "release"; gen: number }
  | { id: number; op: "snapshot" }
  | { id: number; op: "subscribe-output" }
  | { id: number; op: "unsubscribe-output"; sub: number }
  | { id: number; op: "write"; data: string }
  | { id: number; op: "resize"; cols: number; rows: number }
  | { id: number; op: "interrupt" }
  | { id: number; op: "stop"; mode: StopMode }
  | { id: number; op: "wait-exit" }
  | { id: number; op: "health" }
  // A person ends a held seat without claiming it. Admitted only while the seat is held.
  | { id: number; op: "stop-held" };

/** How the child ended, as the custodian observed it: node-pty's exit code and signal, and as its
 *  diagnostic either the custodian's own reason when it stopped the child (a startup confirmation
 *  that never appeared) or the last line the child printed under a connector's `[cotal-<name>]` or
 *  `[cotal-<name>/<part>]` prefix, if it printed one. Only a line that starts with that prefix is
 *  kept, so a harness's own output never leaves the seat through this field. */
export type SeatExit = { code?: number; signal?: number; diagnostic?: string };

export type ServerEvent =
  | { event: "output"; sub: number; data: string }
  // `exit` is the status the custodian reaped, so a reader learns how the child ended from the
  // event itself rather than only from a later hello or wait-exit round trip.
  | { event: "exit"; sub?: number; exit?: SeatExit }
  // Sent once to every other socket when a claim takes the seat, before the custodian closes it.
  | { event: "superseded"; gen: number };

export type ServerReply =
  | {
      id: number;
      ok: true;
      op: "hello";
      name: string;
      pid: number;
      cols: number;
      rows: number;
      status: "running" | "exited";
      exit?: SeatExit;
      /** Present on a v2 hello only. */
      gen?: number;
      protocol?: number;
    }
  | { id: number; ok: true; op: "claim"; gen: number }
  // `held` is true when the release left the seat held for the next claim. A custodian that predates the
  // hold leaves it out, which a reader takes as not held.
  | { id: number; ok: true; op: "release"; gen: number; held?: boolean }
  | { id: number; ok: true; op: "snapshot"; data: string; cols: number; rows: number }
  | { id: number; ok: true; op: "subscribe-output"; sub: number }
  | { id: number; ok: true; op: "unsubscribe-output" }
  | { id: number; ok: true; op: "write"; bytes: number }
  | { id: number; ok: true; op: "resize" }
  | { id: number; ok: true; op: "interrupt" }
  | { id: number; ok: true; op: "stop" }
  | { id: number; ok: true; op: "stop-held" }
  | { id: number; ok: true; op: "wait-exit"; exit?: SeatExit }
  | {
      id: number;
      ok: true;
      op: "health";
      pid: number;
      status: "running" | "exited";
      protocol: number;
    }
  | { id: number; ok: false; error: string };

export type ServerMessage = ServerReply | ServerEvent;

export function encodeFrame(value: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(value), "utf8");
  if (body.length > MAX_FRAME_SIZE) {
    throw new Error(`frame length ${body.length} exceeds ${MAX_FRAME_SIZE} bytes`);
  }
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32BE(body.length, 0);
  return Buffer.concat([header, body]);
}

/** The most UTF-16 code units one output event carries: at most 1 MiB of base64, far below {@link MAX_FRAME_SIZE}. */
export const OUTPUT_PART = 256 * 1024;

/** `text` as the `data` of the output events that carry it, in order. Output kept for a later attach can be too long for
 *  one frame. No character is split between two events, so each of them is valid UTF-8 on its own. */
export function* outputParts(text: string): Generator<string> {
  for (let at = 0; at < text.length; ) {
    let end = Math.min(at + OUTPUT_PART, text.length);
    const last = text.charCodeAt(end - 1);
    if (end < text.length && last >= 0xd800 && last <= 0xdbff) end--;
    yield Buffer.from(text.slice(at, end), "utf8").toString("base64");
    at = end;
  }
}

export class FrameReader {
  private buf: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): unknown[] {
    this.buf = Buffer.concat([this.buf, chunk]);
    const out: unknown[] = [];
    while (this.buf.length >= 4) {
      const size = this.buf.readUInt32BE(0);
      if (size > MAX_FRAME_SIZE) {
        this.buf = Buffer.alloc(0);
        throw new Error(`frame length ${size} exceeds ${MAX_FRAME_SIZE} bytes`);
      }
      if (this.buf.length < 4 + size) break;
      const body = this.buf.subarray(4, 4 + size);
      this.buf = this.buf.subarray(4 + size);
      out.push(JSON.parse(body.toString("utf8")));
    }
    if (this.buf.length > MAX_BUFFER_SIZE) {
      this.buf = Buffer.alloc(0);
      throw new Error(`frame buffer exceeds ${MAX_BUFFER_SIZE} bytes`);
    }
    return out;
  }
}

export function unsupportedTransport(platform: string = process.platform): Error {
  return new Error(`custody transport unsupported on ${platform}`);
}
