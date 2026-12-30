import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync, type Stats } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { LocalPolicyUnix } from "./local-policy-socket.js";
import type { RequestLogPlacement, RequestLogPoint, RequestLogWitness } from "./channel-tag-log-proof.js";

type State = { v: 1; placement: RequestLogPlacement; tip: RequestLogPoint | null; pending: RequestLogPoint | null };
const unavailable = () => new Error("local policy witness is unavailable");
const privateFile = (file: Stats, uid: number) => file.isFile() && file.uid === uid && (file.mode & 0o7777) === 0o600 && file.nlink === 1;

function includesPath(parent: string, child: string): boolean {
  const suffix = relative(parent, child);
  return !isAbsolute(suffix) && suffix !== ".." && !suffix.startsWith("../");
}

function point(value: unknown, placement: RequestLogPlacement): value is RequestLogPoint {
  if (value === null || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 11) return false;
  const p = value as Partial<RequestLogPoint>;
  return p.account === placement.account && p.space === placement.space && p.incarnation === placement.incarnation
    && typeof p.stream === "string" && typeof p.created === "string" && typeof p.config === "string"
    && typeof p.seq === "number" && Number.isSafeInteger(p.seq) && p.seq > 0 && typeof p.id === "string" && p.id.startsWith(`${placement.incarnation}:`)
    && typeof p.digest === "string" && /^[a-f0-9]{64}$/.test(p.digest) && (p.revision === null || typeof p.revision === "string")
    && typeof p.floor === "number" && Number.isSafeInteger(p.floor) && p.floor >= 0;
}

function readState(path: string, uid: number, placement: RequestLogPlacement): State {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!privateFile(stat, uid) || stat.size > 16384) throw unavailable();
    const bytes = readFileSync(fd);
    const row = JSON.parse(bytes.toString("utf8")) as Partial<State> | null;
    if (!row || row.v !== 1 || Object.keys(row).length !== 4 || !isDeepStrictEqual(row.placement, placement)
      || (row.tip !== null && !point(row.tip, placement)) || (row.pending !== null && !point(row.pending, placement))
      || (row.pending && row.pending.seq !== (row.tip?.seq ?? 0) + 1)
      || !bytes.equals(Buffer.from(JSON.stringify(row)))) throw unavailable();
    return row as State;
  } catch { throw unavailable(); }
  finally { closeSync(fd); }
}

function publishState(path: string, state: State, first: boolean): void {
  const temp = first ? path : `${path}.${randomUUID()}.tmp`;
  const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    try { writeFileSync(fd, JSON.stringify(state)); fsyncSync(fd); }
    finally { closeSync(fd); }
    if (!first) renameSync(temp, path);
    const dir = openSync(dirname(path), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { fsyncSync(dir); } finally { closeSync(dir); }
  } catch (error) {
    if (!first) {
      try { unlinkSync(temp); } catch { /* The rename may already have consumed the temp name. */ }
    }
    throw error;
  }
}

/** Hold the independent witness for one auth-service lifetime. An unresolved publish requires the exact successor on read. */
export function holdLocalPolicyWitness(dir: string, brokerDir: string, placement: RequestLogPlacement, initialize: boolean, unix: LocalPolicyUnix) {
  const uid = unix.uid();
  if (dir !== resolve(dir) || realpathSync(dir) !== dir) throw unavailable();
  unix.checkDir(dir, uid);
  const broker = realpathSync(brokerDir);
  if (includesPath(broker, dir) || includesPath(dir, broker)) throw unavailable();
  const path = join(dir, "read-policy-witness.json"), lockPath = join(dir, "read-policy-witness.lock");
  if (initialize && lstatSync(path, { throwIfNoEntry: false })) throw unavailable();
  const fd = openSync(lockPath, constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK
    | (initialize ? constants.O_CREAT | constants.O_EXCL : 0), 0o600);
  let state: State | undefined;
  try {
    if (!privateFile(fstatSync(fd), uid) || !unix.lock(fd)) throw unavailable();
    if (!initialize) {
      state = readState(path, uid, placement);
      if (state.tip === null && state.pending === null) throw unavailable();
    } else if (lstatSync(path, { throwIfNoEntry: false })) throw unavailable();
  } catch (error) { closeSync(fd); throw error; }
  let closed = false, faulted = false;
  function live() {
    if (closed || faulted) return false;
    try {
      if (realpathSync(dir) !== dir) return false;
      unix.checkDir(dir, uid);
      const lock = fstatSync(fd), named = lstatSync(lockPath);
      if (!privateFile(lock, uid) || !privateFile(named, uid) || lock.dev !== named.dev || lock.ino !== named.ino) return false;
      return state === undefined ? !lstatSync(path, { throwIfNoEntry: false }) : isDeepStrictEqual(state, readState(path, uid, placement));
    } catch { return false; }
  }
  function persist(next: State, first = false): boolean {
    try { publishState(path, next, first); state = next; return true; }
    catch { faulted = true; return false; }
  }
  const witness: RequestLogWitness = {
    claim(candidate) {
      return initialize && state === undefined && isDeepStrictEqual(candidate, placement) && live()
        && persist({ v: 1, placement, tip: null, pending: null }, true);
    },
    begin(previous, next) {
      if (!live() || !state || state.pending || !isDeepStrictEqual(previous, state.tip) || !point(next, placement)
        || next.seq !== (previous?.seq ?? 0) + 1) return false;
      return persist({ ...state, pending: next });
    },
    settle(next, result) {
      if (!live() || !state || !(isDeepStrictEqual(state.pending, next)
        ? persist({ ...state, pending: null, tip: result === "landed" ? next : state.tip })
        : result === "landed" && isDeepStrictEqual(state.tip, next))) throw unavailable();
    },
    check(prefix) {
      if (!live() || !state) return false;
      const tip = prefix.at(-1);
      if (!tip) return false;
      if (state.pending) {
        if (!isDeepStrictEqual(tip, state.pending) || (state.tip && !isDeepStrictEqual(prefix.at(-2), state.tip))) return false;
        return persist({ ...state, tip, pending: null });
      }
      return isDeepStrictEqual(tip, state.tip);
    },
    external: () => false,
    excludes: () => false,
  };
  return { witness, live, close() { if (!closed) { closed = true; closeSync(fd); } } };
}
