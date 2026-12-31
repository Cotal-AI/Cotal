import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { dirname, join } from "node:path";
import { mkSecretDir, rawDigest, writeSecretFileAtomic, type EndpointFamilyCopy, type EndpointFamilyCopyStore } from "@cotal-ai/core";
import { spaceKey, spaceSegment } from "@cotal-ai/workspace";

const MAX_BYTES = 64 * 1024 * 1024;
const DIGEST_LINE_BYTES = 72; // `sha256:` + 64 hexadecimal digits + newline

function readCopyFile(path: string): Buffer | undefined {
  if (!lstatSync(path).isFile()) return;
  const flags = process.platform === "win32" ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const fd = openSync(path, flags);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_BYTES || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0))) return;
    const bytes = Buffer.allocUnsafe(stat.size);
    for (let offset = 0; offset < bytes.length;) {
      const read = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (read === 0) return;
      offset += read;
    }
    if (readSync(fd, Buffer.allocUnsafe(1), 0, 1, null) === 0) return bytes;
  } finally { closeSync(fd); }
}

export function managerFamilyCopyFile(root: string, binding: { space: string; endpoint: string; instanceId: string }, remote = false): EndpointFamilyCopyStore {
  const path = remote
    ? join(root, ".cotal", `remote-manager.${spaceKey(binding.space)}.family-copy`)
    : join(root, ".cotal", spaceSegment(binding.space), "manager-family.copy");
  return {
    load() {
      try {
        const bytes = readCopyFile(path);
        if (!bytes) return;
        const newline = bytes.indexOf(10);
        const body = bytes.subarray(newline + 1);
        if (newline !== DIGEST_LINE_BYTES - 1 || bytes.subarray(0, newline).toString() !== rawDigest(body)) return;
        const stored = JSON.parse(body.toString());
        if (stored.v !== 1 || stored.space !== binding.space || stored.endpoint !== binding.endpoint || stored.instanceId !== binding.instanceId
          || !Array.isArray(stored.entries)) return;
        const { serverId, through, witness } = stored;
        const entries: EndpointFamilyCopy["entries"] = stored.entries.map(([key, operation, revision, value]: [string, string, number, string]) => ({
          key, operation, revision, value: Buffer.from(value, "base64"),
        }));
        return { serverId, through, witness, entries };
      } catch { /* Missing, unreadable or damaged copies are a cold read. */ }
    },
    save({ serverId, through, witness, entries }) {
      const envelope = JSON.stringify({ v: 1, ...binding, serverId, through, witness });
      const header = `${envelope.slice(0, -1)},"entries":[`;
      const parts: string[] = [];
      let size = Buffer.byteLength(header) + 2 + DIGEST_LINE_BYTES;
      for (const { key, operation, revision, value } of entries) {
        if (size + Math.ceil(value.byteLength / 3) * 4 > MAX_BYTES) return;
        const row = JSON.stringify([key, operation, revision, Buffer.from(value).toString("base64")]);
        size += Buffer.byteLength(row) + (parts.length === 0 ? 0 : 1);
        if (size > MAX_BYTES) return;
        parts.push(row);
      }
      const body = `${header}${parts.join(",")}]}`;
      const digest = rawDigest(body);
      mkSecretDir(dirname(path));
      writeSecretFileAtomic(path, `${digest}\n${body}`);
    },
  };
}
