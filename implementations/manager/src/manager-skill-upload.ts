import { setTimeout, clearTimeout } from "node:timers";
import { EpEnvelopeError } from "@cotal-ai/core";
import { MAX_PACKAGE_BYTES, MAX_PACKAGE_FILE_BYTES, readSkillPackage } from "@cotal-ai/core/skill-package";
import { addPackageFiles, isExactVersion, libraryPackagePin, storedPackage } from "@cotal-ai/workspace";
import { SKILL_PACKAGE_REFUSED_KIND } from "./manager-skills-contract.js";

const KEEP_MS = 10 * 60_000;
const relativePath = /^(?:\.claude-plugin\/plugin\.json|[A-Za-z0-9_][A-Za-z0-9._-]*(?:\/[A-Za-z0-9_][A-Za-z0-9._-]*)*)$/;

export interface SkillUploadPart {
  name: string; version: string; checksum: string; total: number;
  files: { path: string; data: string }[];
}

interface PendingPackage {
  name: string; version: string; total: number; files: Map<string, Buffer>; expires: NodeJS.Timeout;
}

export function packageRefusal(problem: string, paths: (string | undefined)[] = [undefined]): never {
  const problems = paths.slice(0, 20).map((path) => ({
    path: path !== undefined && relativePath.test(path) && path.length <= 2048 ? path : "", problem,
  }));
  throw new EpEnvelopeError("bad-request", "This package was refused.", [{ kind: SKILL_PACKAGE_REFUSED_KIND, problems }], "not-executed");
}

function conflict(): never {
  throw new EpEnvelopeError("already-exists", "This package name and version already have different content.", undefined, "not-executed");
}

function mergeFiles(part: SkillUploadPart, previous?: PendingPackage): Map<string, Buffer> {
  const files = new Map(previous?.files);
  if (!part.files.length) packageRefusal("A part must contain at least one file.");
  for (const { path, data } of part.files) {
    if (!relativePath.test(path) || path.length > 2048) packageRefusal("Use a relative package file name.", [path]);
    const bytes = Buffer.from(data, "base64");
    if (bytes.toString("base64") !== data) packageRefusal("The file must be encoded as base64.", [path]);
    if (bytes.length > MAX_PACKAGE_FILE_BYTES) packageRefusal("The file is larger than 128 KiB.", [path]);
    const old = files.get(path);
    if (old && !old.equals(bytes)) packageRefusal("The same file arrived with different bytes.", [path]);
    files.set(path, bytes);
  }
  if (files.size > part.total) packageRefusal("More files arrived than the package declares.");
  if ([...files.values()].reduce((sum, bytes) => sum + bytes.length, 0) > MAX_PACKAGE_BYTES) packageRefusal("The package is larger than 512 KiB.");
  return files;
}

export class SkillUploads {
  private readonly pending = new Map<string, Map<string, PendingPackage>>();
  private readonly writing = new Map<string, Promise<unknown>>();

  async add(caller: string, part: SkillUploadPart, guards: { beforeWrite(): Promise<() => void>; writing(): void }): Promise<{ state: "stored" | "partial"; have: number }> {
    const operation = `${caller}:${part.checksum}`;
    for (let queued = this.writing.get(operation); queued; queued = this.writing.get(operation)) {
      await queued.catch(() => {});
      (await guards.beforeWrite())();
    }
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(part.name) || !isExactVersion(part.version) || part.name.length > 64 || part.version.length > 64)
      packageRefusal("Name a package and an exact version.");
    const exists = libraryPackagePin(part.name, part.version);
    if (exists && (exists.checksum !== part.checksum || storedPackage(exists))) {
      const unfinished = this.pending.get(caller)?.get(part.checksum);
      if (unfinished?.name === part.name && unfinished.version === part.version) this.drop(caller, part.checksum);
      if (exists.checksum !== part.checksum) conflict();
      return { state: "stored", have: part.total };
    }
    const uploads = this.pending.get(caller) ?? new Map<string, PendingPackage>();
    const previous = uploads.get(part.checksum);
    if (previous && (previous.name !== part.name || previous.version !== part.version || previous.total !== part.total))
      packageRefusal("Each part must name the same package and file count.");
    const files = mergeFiles(part, previous);
    if (files.size < part.total) {
      if (!previous && uploads.size >= 2)
        throw new EpEnvelopeError("resource-exhausted", "Finish one of your two unfinished packages first.", undefined, "not-executed");
      clearTimeout(previous?.expires);
      const expires = setTimeout(() => this.drop(caller, part.checksum), KEEP_MS).unref();
      uploads.set(part.checksum, { name: part.name, version: part.version, total: part.total, files, expires });
      this.pending.set(caller, uploads);
      return { state: "partial", have: files.size };
    }
    const reading = readSkillPackage(files);
    if (!reading.ok) {
      console.error("The uploaded skill package was refused:", reading.problems);
      packageRefusal("This file does not meet the skill package format.", reading.problems.map(({ path }) => path && files.has(path) ? path : undefined));
    }
    const found = reading.package;
    if (found.name !== part.name || found.version !== part.version) packageRefusal("The manifest names another package or version.", ["plugin.json"]);
    if (found.checksum !== part.checksum) packageRefusal("The package checksum does not match.");
    const stored = addPackageFiles(files, found, guards);
    this.writing.set(operation, stored);
    try {
      const outcome = await stored;
      this.drop(caller, part.checksum);
      if (outcome === "already-exists") conflict();
    }
    finally { this.writing.delete(operation); }
    return { state: "stored", have: files.size };
  }

  private drop(caller: string, checksum: string): void {
    const uploads = this.pending.get(caller);
    clearTimeout(uploads?.get(checksum)?.expires);
    uploads?.delete(checksum);
    if (!uploads?.size) this.pending.delete(caller);
  }
}
