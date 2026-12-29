/**
 * The skill packages on this computer: the ones Cotal ships, and the ones a person added. A package an
 * agent uses is always a copy in the store, in a folder named by its version and checksum, so neither
 * an edit of the source folder nor an update of Cotal changes text under a running agent.
 */
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readSync, renameSync, rmSync, writeFileSync, type Dirent } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { acquireLock, acquireLockAsync, ensureDirNoSymlink, realDirNoSymlink, rejectionText, writeSecretFileAtomic } from "@cotal-ai/core";
import { MAX_PACKAGE_BYTES, MAX_PACKAGE_FILE_BYTES, MAX_PACKAGE_FILES, readSkillPackage, type PackageProblem, type SkillPackage } from "@cotal-ai/core/skill-package";
import type { PackagePin } from "@cotal-ai/core/agent-selection";
import { homeCotalDir } from "./cotal-home.js";
import { readLocalRecordSource } from "./local-record-source.js";
import { prepareCotalHomeForWrite } from "./protected-records.js";

const semver = createRequire(import.meta.url)("semver") as {
  valid(version: string): string | null;
  validRange(range: string): string | null;
  satisfies(version: string, range: string): boolean;
  maxSatisfying(versions: readonly string[], range: string, options?: { includePrerelease?: boolean }): string | null;
};

const SHIPPED = resolve(fileURLToPath(new URL("..", import.meta.url)));
const CHECKSUM = /^sha256:[0-9a-f]{64}$/;
const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** A package with the folder it was read from. */
export interface LocalPackage {
  package: SkillPackage;
  root: string;
  source: "shipped" | "added";
}

/** A package of this library that cannot be used, and why. */
export interface RefusedPackage {
  name: string;
  /** Known for an added package only. */
  version?: string;
  root: string;
  source: "shipped" | "added";
  problems: PackageProblem[];
}

/** A package that cannot be used, with every problem found in it. */
export class SkillPackageError extends Error {
  constructor(readonly root: string, readonly problems: PackageProblem[]) {
    super(`${root} is not a skill package Cotal can use: ${problems.map(({ path, problem }) => path === undefined ? problem : `${path}: ${problem}`).join("; ")}`);
  }
}

/** Read a folder's files without following a link or opening anything that is not a regular file. */
function scanPackageFolder(root: string): { files: Map<string, Uint8Array>; problems: PackageProblem[] } {
  const files = new Map<string, Uint8Array>();
  const problems: PackageProblem[] = [];
  let bytes = 0;
  let count = 0;
  const walk = (folder: string, prefix: string) => {
    let entries: Dirent[];
    try { entries = readdirSync(folder, { withFileTypes: true }); }
    catch (error) { problems.push({ ...(prefix ? { path: prefix } : {}), problem: `cannot read the folder: ${rejectionText(error)}` }); return; }
    for (const entry of entries) {
      const path = prefix + entry.name;
      if (entry.isDirectory()) { walk(join(folder, entry.name), `${path}/`); continue; }
      if (!entry.isFile()) { problems.push({ path, problem: "links and special files are not accepted" }); continue; }
      if (++count > MAX_PACKAGE_FILES) { problems.push({ path, problem: `the package may have at most ${MAX_PACKAGE_FILES} files` }); continue; }
      let fd: number;
      try { fd = openSync(join(folder, entry.name), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)); }
      catch (error) { problems.push({ path, problem: `cannot open the file: ${rejectionText(error)}` }); continue; }
      try {
        const stat = fstatSync(fd);
        if (!stat.isFile()) { problems.push({ path, problem: "it is not a regular file" }); continue; }
        if (process.platform !== "win32" && stat.mode & 0o111) problems.push({ path, problem: "an executable file is not accepted" });
        if (stat.size > MAX_PACKAGE_FILE_BYTES) { problems.push({ path, problem: `it is larger than ${MAX_PACKAGE_FILE_BYTES / 1024} KiB` }); continue; }
        bytes += stat.size;
        if (bytes > MAX_PACKAGE_BYTES) { problems.push({ path, problem: `the package may be at most ${MAX_PACKAGE_BYTES / 1024} KiB` }); continue; }
        const content = Buffer.alloc(stat.size + 1);
        let length = 0;
        while (length < content.length) {
          const next = readSync(fd, content, length, content.length - length, null);
          if (!next) break;
          length += next;
        }
        const after = fstatSync(fd);
        if (length !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs)
          problems.push({ path, problem: "the file changed while it was read" });
        else files.set(path, content.subarray(0, length));
      } catch (error) {
        problems.push({ path, problem: `cannot read the file: ${rejectionText(error)}` });
      } finally { closeSync(fd); }
    }
  };
  if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) throw new SkillPackageError(root, [{ problem: "it is not a folder" }]);
  walk(root, "");
  return { files, problems };
}

/** Read and check the package in a folder. */
export function readLocalPackage(root: string): { package: SkillPackage; files: Map<string, Uint8Array> } {
  const { files, problems } = scanPackageFolder(root);
  const reading = readSkillPackage(files);
  if (!reading.ok || problems.length) throw new SkillPackageError(root, [...problems, ...(!reading.ok ? reading.problems : [])]);
  return { package: reading.package, files };
}

/** The folder that holds every package copy an agent can use. */
export function skillStoreDir(): string {
  return join(homeCotalDir(), "skill-packages");
}

/** Where one exact package is stored. */
export function storedPackageDir({ package: name, version, checksum }: PackagePin): string {
  if (!CHECKSUM.test(checksum) || !NAME.test(name) || !/^[0-9A-Za-z.-]+$/.test(version)) throw new Error(`invalid package reference ${JSON.stringify(`${name}@${version}`)}`);
  return join(skillStoreDir(), name, `${version}-${checksum.slice("sha256:".length)}`);
}

/** The stored package a pin names, or why it cannot be used. */
function readStored(pin: PackagePin): SkillPackage | PackageProblem[] {
  const root = storedPackageDir(pin);
  if (!realDirNoSymlink(homeCotalDir(), "skill-packages", pin.package) || !lstatSync(root, { throwIfNoEntry: false })) return [{ problem: "its stored copy is missing" }];
  let found: SkillPackage;
  try { found = readLocalPackage(root).package; }
  catch (error) { if (error instanceof SkillPackageError) return error.problems; throw error; }
  return found.name === pin.package && found.version === pin.version && found.checksum === pin.checksum ? found : [{ problem: "its stored copy was changed" }];
}

/** The stored package a pin names, or undefined when this computer has no copy or the copy was changed. */
export function storedPackage(pin: PackagePin): SkillPackage | undefined {
  const stored = readStored(pin);
  return Array.isArray(stored) ? undefined : stored;
}

/** Put a copy of a package in the store. A copy that is already there is left alone. */
function storePackage(files: ReadonlyMap<string, Uint8Array>, found: SkillPackage): PackagePin {
  const pin: PackagePin = { package: found.name, version: found.version, checksum: found.checksum };
  const root = storedPackageDir(pin);
  if (realDirNoSymlink(homeCotalDir(), "skill-packages", found.name) && lstatSync(root, { throwIfNoEntry: false })) {
    if (!storedPackage(pin)) throw new Error(`the stored copy of ${found.name}@${found.version} was changed; remove ${root} and try again`);
    return pin;
  }
  prepareCotalHomeForWrite();
  ensureDirNoSymlink(homeCotalDir(), "skill-packages", found.name);
  const staging = mkdtempSync(join(dirname(root), ".new-"));
  try {
    for (const [path, bytes] of files) {
      const target = join(staging, ...path.split("/"));
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      writeFileSync(target, bytes, { mode: 0o600, flag: "wx" });
    }
    try { renameSync(staging, root); }
    // Another process stored the same package first. Its copy has the same checksum.
    catch (error) { if (!storedPackage(pin)) throw error; }
  } finally { rmSync(staging, { recursive: true, force: true }); }
  return pin;
}

const addedPath = () => join(skillStoreDir(), "added.json");
const addedLock = () => `${addedPath()}.lock`;
const libraryLock = { waitMs: 10_000, label: "the skill library" };

function readAdded(): PackagePin[] {
  if (!realDirNoSymlink(homeCotalDir(), "skill-packages")) return [];
  const bytes = readLocalRecordSource(addedPath(), 1024 * 1024, true);
  if (!bytes) return [];
  let value: unknown;
  try { value = JSON.parse(bytes.toString("utf8")); }
  catch { throw new Error(`${addedPath()} is not valid JSON`); }
  if (!Array.isArray(value) || !value.every((pin) => typeof pin?.package === "string" && typeof pin.version === "string" && typeof pin.checksum === "string" && CHECKSUM.test(pin.checksum)))
    throw new Error(`${addedPath()} is not a list of packages`);
  return value as PackagePin[];
}

/** Includes a recorded version even if its copy is damaged. */
export function libraryPackagePin(name: string, version: string): PackagePin | undefined {
  const added = readAdded().find((pin) => pin.package === name && pin.version === version);
  if (added) return added;
  const { packages, refused } = shippedPackages();
  const pkg = packages.find((item) => item.package.name === name && item.package.version === version)?.package;
  if (!pkg) refuseNamed(refused, name);
  return pkg && { package: name, version, checksum: pkg.checksum };
}

function changeAdded<T>(change: (pins: PackagePin[]) => { pins: PackagePin[]; result: T }): T {
  prepareCotalHomeForWrite();
  ensureDirNoSymlink(homeCotalDir(), "skill-packages");
  const lock = acquireLock(addedLock(), libraryLock);
  try {
    const before = readAdded();
    const { pins, result } = change(before);
    if (pins !== before) writeSecretFileAtomic(addedPath(), `${JSON.stringify(pins, null, 2)}\n`);
    return result;
  }
  finally { lock.release(); }
}

function shippedRoots(): string[] {
  return [join(SHIPPED, "skill-packages"), join(SHIPPED, "stacks")].flatMap((folder) =>
    readdirSync(folder, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => join(folder, entry.name)));
}

/** Read the shipped packages. One that cannot be used is set aside with its problems, so it does not take the others along. */
function shippedPackages(): { packages: (LocalPackage & { files: Map<string, Uint8Array> })[]; refused: RefusedPackage[] } {
  const packages: (LocalPackage & { files: Map<string, Uint8Array> })[] = [], refused: RefusedPackage[] = [];
  for (const root of shippedRoots()) {
    try { packages.push({ ...readLocalPackage(root), root, source: "shipped" }); }
    catch (error) {
      if (!(error instanceof SkillPackageError)) throw error;
      refused.push({ name: basename(root), root, source: "shipped", problems: error.problems });
    }
  }
  return { packages, refused };
}

/** Say why a package cannot be used when it is the one that was asked for. */
function refuseNamed(refused: readonly RefusedPackage[], name: string): void {
  const found = refused.find((item) => item.name === name);
  if (found) throw new SkillPackageError(found.root, found.problems);
}

/** Read the shipped catalog entries a change asks for and hold their checked files until it can write. */
export function prepareShippedCopies(pins: readonly PackagePin[]) {
  const wanted = new Set(pins.map(storedPackageDir));
  const copies = new Map<string, { package: SkillPackage; text(path: string): string; store(): void }>();
  const { packages, refused } = shippedPackages();
  for (const { package: pkg, files } of packages) {
    const key = storedPackageDir({ package: pkg.name, version: pkg.version, checksum: pkg.checksum });
    if (wanted.has(key)) copies.set(key, {
      package: pkg,
      text: (path) => Buffer.from(files.get(path)!).toString("utf8"),
      store: () => { storePackage(files, pkg); },
    });
  }
  for (const pin of pins) if (!copies.has(storedPackageDir(pin)) && !storedPackage(pin)) refuseNamed(refused, pin.package);
  return copies;
}

/** Every package a person can choose here, shipped ones first, then added ones, and those that cannot be used. */
export function readLibrary(): { packages: LocalPackage[]; refused: RefusedPackage[] } {
  const shipped = shippedPackages();
  const packages = shipped.packages.map(({ files: _, ...item }): LocalPackage => item), refused = [...shipped.refused];
  for (const pin of readAdded()) {
    const stored = readStored(pin), root = storedPackageDir(pin);
    if (Array.isArray(stored)) refused.push({ name: pin.package, version: pin.version, root, source: "added", problems: stored });
    else packages.push({ package: stored, root, source: "added" });
  }
  return { packages, refused };
}

/** Every package a person can choose here: shipped ones first, then added ones. */
export const libraryPackages = (): LocalPackage[] => readLibrary().packages;

/** Add the package in a folder to this computer's library. */
export function addPackage(root: string): SkillPackage {
  const { package: found, files } = readLocalPackage(resolve(root));
  return changeAdded((pins) => {
    const { packages, refused } = readLibrary();
    // The version and text of an unreadable shipped package are unknown, so another one of its name is not added beside it.
    refuseNamed(refused.filter(({ source }) => source === "shipped"), found.name);
    const same = packages.find((other) => other.package.name === found.name && other.package.version === found.version);
    // A damaged stored copy is not in the list above, and its entry still holds the version.
    const held = same?.package ?? pins.find((other) => other.package === found.name && other.version === found.version);
    if (held && held.checksum !== found.checksum)
      throw new Error(`the library already has ${found.name}@${found.version} with another text; give the changed package a new version`);
    const pin = storePackage(files, found);
    return { pins: same ? pins : [...pins.filter((other) => other.checksum !== pin.checksum), pin], result: found };
  });
}

/** Record an upload through the same library and immutable store as a local add. */
export async function addPackageFiles(files: ReadonlyMap<string, Uint8Array>, found: SkillPackage, guards: {
  beforeWrite(): Promise<() => void>; writing(): void;
}): Promise<"stored" | "already-exists"> {
  prepareCotalHomeForWrite();
  ensureDirNoSymlink(homeCotalDir(), "skill-packages");
  const lock = await acquireLockAsync(addedLock(), libraryLock);
  try {
    const pins = readAdded();
    const listed = libraryPackagePin(found.name, found.version);
    if (listed && listed.checksum !== found.checksum) return "already-exists";
    if (listed && storedPackage(listed)) return "stored";
    const check = await guards.beforeWrite();
    check();
    guards.writing();
    const pin = storePackage(files, found);
    if (!listed) writeSecretFileAtomic(addedPath(), `${JSON.stringify([...pins, pin], null, 2)}\n`);
    if (!storedPackage(pin) || !libraryPackagePin(found.name, found.version)) throw new Error("The uploaded package could not be read back.");
    return "stored";
  } finally { lock.release(); }
}

/** Take an added package out of the library, also when its stored copy is damaged or gone. Agents that
 *  use it keep their copy until they leave it. */
export function removePackage(name: string, version?: string): Pick<SkillPackage, "name" | "version" | "checksum">[] {
  return changeAdded((pins) => {
    const gone = pins.filter((pin) => pin.package === name && (version === undefined || pin.version === version));
    if (!gone.length) throw new Error(`no added package ${name}${version === undefined ? "" : `@${version}`} is in the library`);
    return { pins: pins.filter((pin) => !gone.includes(pin)), result: gone.map((pin) => storedPackage(pin) ?? { name: pin.package, version: pin.version, checksum: pin.checksum }) };
  });
}

/** Whether a reference's version names one version and not a range. */
export const isExactVersion = (version: string): boolean => semver.valid(version) === version;

/** Whether a version is in a range such as `^1.0.0`. */
export const versionInRange = (version: string, range: string): boolean => semver.satisfies(version, range);

export interface PackageReference {
  package: string;
  /** An exact version or a range such as `^1.0.0`. Absent means the newest one in the library. */
  version?: string;
  skill?: string;
  /** The Operating Model that asks for this package, when no person wrote the version. */
  neededBy?: string;
}

/** Parse `name`, `name@version` and either with `/skill`. */
export function parsePackageReference(reference: string): PackageReference {
  const match = /^([a-z0-9]+(?:-[a-z0-9]+)*)(?:@([\^~]?[0-9][0-9A-Za-z.-]*))?(?:\/([a-z0-9]+(?:-[a-z0-9]+)*))?$/.exec(reference);
  if (!match || (match[2] !== undefined && !semver.validRange(match[2]))) throw new Error(`${JSON.stringify(reference)} does not name a package; write name, name@1.0.0 or name@1.0.0/skill`);
  return { package: match[1]!, ...(match[2] !== undefined ? { version: match[2] } : {}), ...(match[3] !== undefined ? { skill: match[3] } : {}) };
}

/** Find the one package a reference means, put a copy in the store and pin it. */
export function pinPackage(reference: PackageReference): { pin: PackagePin; package: SkillPackage } {
  const { root, package: expected } = resolvePackage(reference);
  const { package: found, files } = readLocalPackage(root);
  if (found.checksum !== expected.checksum) throw new Error(`the package ${expected.name}@${expected.version} changed while it was read`);
  return { pin: storePackage(files, found), package: found };
}

/** Resolve a reference without copying a package into the store. */
export function resolvePackage({ package: name, version, neededBy }: PackageReference): LocalPackage {
  const { packages, refused } = readLibrary();
  const named = packages.filter((item) => item.package.name === name);
  if (!named.length) refuseNamed(refused, name);
  if (!named.length) throw new Error(`no package called ${name} is in the library; \`cotal library\` lists the ones that are`);
  const best = semver.maxSatisfying(named.map((item) => item.package.version), version ?? "*", { includePrerelease: version === undefined });
  if (best === null) {
    const held = named.map((item) => item.package.version).join(", ");
    throw new Error(neededBy ? `${neededBy} needs ${name} ${version}, and the library has ${held}` : `the library has ${name} in ${held}, not ${version}; leave the version out to use the newest one`);
  }
  const candidates = named.filter((item) => item.package.version === best);
  if (new Set(candidates.map((item) => item.package.checksum)).size > 1) throw new Error(`two different packages are both called ${name}@${best}: ${candidates.map((item) => item.root).join(" and ")}`);
  return candidates[0]!;
}

/** Write a package as an ordinary folder that another computer or application can use. */
export function exportPackage(reference: PackageReference, target: string): SkillPackage {
  const { root: source, package: expected } = resolvePackage(reference);
  const { package: found, files } = readLocalPackage(source);
  if (found.checksum !== expected.checksum) throw new Error(`the package ${expected.name}@${expected.version} changed while it was read`);
  const folder = resolve(target);
  const root = join(folder, found.name);
  mkdirSync(folder, { recursive: true });
  mkdirSync(root);
  try {
    for (const [path, bytes] of files) {
      const file = join(root, ...path.split("/"));
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, bytes, { flag: "wx" });
    }
  } catch (error) {
    rmSync(root, { force: true, recursive: true });
    throw error;
  }
  return found;
}
