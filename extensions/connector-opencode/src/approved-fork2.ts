import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync, unlinkSync } from "node:fs";
import { basename, isAbsolute } from "node:path";
import { LOCAL_FORK_SNAPSHOT_MAX_BYTES as MAX_OPENCODE_EXPORT_BYTES, type LaunchOpts } from "@cotal-ai/core";
import { object } from "./native-rows2.js";
import { qualifiedOpenCode2Version } from "./opencode-line.js";
import type { OpenCodeApi } from "./opencode2-http.js";
import { lookupSession } from "./session-continuation.js";
import { OPENCODE_FORK_FILE_ENV, FORK_FILE_NAME, OPENCODE_FORK_REVISION_ENV } from "./fork-snapshot2.js";

const ID = /^ses[a-zA-Z0-9_-]+$/;
const DIGEST = /^[a-f0-9]{64}$/;
const INVALID = "opencode connector: approved fork source does not match this launch";

function approvedExport(bytes: Uint8Array, revision: string, directory: string) {
  try {
    if (!bytes.length || bytes.length > MAX_OPENCODE_EXPORT_BYTES || !DIGEST.test(revision) ||
      createHash("sha256").update(bytes).digest("hex") !== revision) throw new Error();
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    const data = object(object(JSON.parse(text)).data);
    const info = object(data.info);
    const location = object(info.location);
    const id = info.id;
    if (typeof id !== "string" || !ID.test(id) || location.directory !== directory ||
      location.workspaceID !== undefined || info.revert != null || !Array.isArray(data.messages)) throw new Error();
    return { id, directory, data, text };
  } catch {
    throw new Error(INVALID);
  }
}

/** A raw native ID never authorizes a fork. Only launch-internal saved-session approval can stage it. */
export function approvedForkLaunch(opts: LaunchOpts): { text: string; revision: string } | undefined {
  const source = opts.resumeSource;
  if (opts.resume === undefined && source?.snapshot === undefined) return undefined;
  if (process.platform !== "linux" || !opts.resumeFromHandle || (!opts.validateOnly && !opts.lifecycleUid) || !opts.workspaceRoot ||
    !opts.cwd || !isAbsolute(opts.cwd) || source?.cwd !== opts.cwd || !(source.snapshot instanceof Uint8Array)) throw new Error(INVALID);
  const snapshot = approvedExport(source.snapshot, source.revision, opts.cwd);
  if (snapshot.id !== opts.resume) throw new Error(INVALID);
  return { text: snapshot.text, revision: source.revision };
}

/** Read and consume the one-shot private artifact. The expected digest is carried separately. */
export function takeApprovedForkSource() {
  const path = process.env[OPENCODE_FORK_FILE_ENV];
  const revision = process.env[OPENCODE_FORK_REVISION_ENV];
  delete process.env[OPENCODE_FORK_FILE_ENV];
  delete process.env[OPENCODE_FORK_REVISION_ENV];
  if (path === undefined && revision === undefined) return undefined;
  if (!path || !isAbsolute(path) || basename(path) !== FORK_FILE_NAME || !revision || process.platform !== "linux" ||
    !qualifiedOpenCode2Version(process.env.COTAL_OPENCODE_VERSION)) throw new Error(INVALID);
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || st.uid !== process.getuid!() || (st.mode & 0o777) !== 0o600 || st.nlink !== 1 ||
        st.size < 1 || st.size > MAX_OPENCODE_EXPORT_BYTES) throw new Error();
      const bytes = Buffer.alloc(st.size + 1);
      let offset = 0;
      while (offset < bytes.length) {
        const n = readSync(fd, bytes, offset, bytes.length - offset, null);
        if (n === 0) break;
        offset += n;
      }
      if (offset !== st.size) throw new Error();
      const { id, directory, data } = approvedExport(bytes.subarray(0, offset), revision, realpathSync(process.cwd()));
      unlinkSync(path);
      return { id, directory, data };
    } finally {
      closeSync(fd);
    }
  } catch {
    throw new Error(INVALID);
  }
}

/** Import only into the new seat's store, fork there, then remove the temporary imported record. */
export async function forkApprovedOpenCodeSession(api: OpenCodeApi, source: NonNullable<ReturnType<typeof takeApprovedForkSource>>) {
  const { id, directory, data } = source;
  const path = (session: string) => `/api/session/${encodeURIComponent(session)}`;
  const native = (route: string, init?: RequestInit) => api<unknown>(route, { ...init, redirect: "error" }, 10_000, MAX_OPENCODE_EXPORT_BYTES);
  const lookup = (session: string) => lookupSession((route) => native(route), path, session);
  try {
    if (await lookup(id) !== undefined) throw new Error();
    const imported = object(object(await native("/api/experimental/session/import", {
      method: "POST", body: JSON.stringify({ ...data, location: { directory } }),
    })).data);
    if (imported.id !== id) throw new Error();
    let forkId: unknown;
    try {
      forkId = object(object(await native(`${path(id)}/fork`, { method: "POST", body: "{}" })).data).id;
    } finally {
      await native(path(id), { method: "DELETE" });
    }
    if (typeof forkId !== "string" || !ID.test(forkId) || forkId === id || await lookup(id) !== undefined) throw new Error();
    const fork = object(object(await lookup(forkId)).data);
    const location = object(fork.location);
    if (fork.id !== forkId || location.directory !== directory || location.workspaceID !== undefined) throw new Error();
    return { id: forkId, directory };
  } catch {
    throw new Error("opencode connector: the approved source could not be forked in the destination store");
  }
}
