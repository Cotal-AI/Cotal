import { constants, cpSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { executionSha256, protectedExecutionEntry, type ExecutionInventoryEntry } from "../cotal.js";


/** The canonical cotal-ai instance identifies the pnpm virtual store. Never use the
 * content-addressed store, the global project directory, or an arbitrary common ancestor. */
export function pnpmRuntimeRoot(source: string): string | undefined {
  if (process.platform !== "linux" || basename(source) !== "cotal-ai" || basename(dirname(source)) !== "node_modules") return;
  const instance = dirname(dirname(source));
  const local = dirname(instance);
  if (basename(local) === ".pnpm" && basename(instance).startsWith("cotal-ai@")) return local;
  const version = dirname(instance), name = dirname(version), scope = dirname(name), links = dirname(scope);
  if (/^[a-f0-9]{64}$/.test(basename(instance)) && basename(name) === "cotal-ai" && basename(scope) === "@" &&
      basename(links) === "links" && basename(dirname(links)) === "v11" && basename(dirname(dirname(links))) === "store") return links;
}

function inside(root: string, path: string): boolean {
  const suffix = relative(root, path);
  return !isAbsolute(suffix) && suffix !== ".." && !suffix.startsWith(`..${sep}`);
}

function instanceModules(root: string, path: string): string {
  if (!inside(root, path)) throw new Error("pnpm runtime instance escapes its virtual store");
  const parts = relative(root, path).split(sep);
  // v10: <instance>/node_modules; v11: <scope>/<name>/<version>/<peer key>/node_modules.
  const depth = parts[1] === "node_modules" ? 1 : 4;
  if (parts[depth] === "node_modules" && depth < parts.length - 1) return join(root, ...parts.slice(0, depth + 1));
  throw new Error(`pnpm runtime link does not name a package instance: ${relative(root, path)}`);
}

function linkParents(root: string, target: string): void {
  const parts = relative(root, target).split(sep);
  let path = root;
  for (const part of parts.slice(0, -1)) {
    path = join(path, part);
    if (!lstatSync(path).isDirectory()) throw new Error(`pnpm runtime link has a non-directory or linked parent: ${relative(root, path)}`);
  }
}

function linkTargets(root: string, path: string): string[] {
  const targets: string[] = [];
  const name = relative(root, path);
  let physical: string;
  try { physical = realpathSync.native(path); }
  catch { throw new Error(`pnpm runtime link does not resolve: ${name}`); }
  if (!inside(root, physical)) throw new Error(`pnpm runtime link escapes its virtual store: ${name}`);
  for (let hops = 0; hops < 40; hops++) {
    const link = readlinkSync(path), target = resolve(dirname(path), link);
    if (isAbsolute(link) || !inside(root, target)) throw new Error(`pnpm runtime link escapes its virtual store: ${name}`);
    linkParents(root, target);
    const info = lstatSync(target, { throwIfNoEntry: false });
    if (!info) throw new Error(`pnpm runtime link does not resolve: ${name}`);
    targets.push(target);
    if (!info.isSymbolicLink()) {
      if (target !== physical) throw new Error(`pnpm runtime link does not resolve directly inside its virtual store: ${name}`);
      return targets;
    }
    path = target;
  }
  throw new Error(`pnpm runtime link chain is too long: ${name}`);
}

function checkSource(path: string): void {
  const info = lstatSync(path);
  // Match executionInventory's installed-source policy for files owned by this account.
  if (info.uid !== process.getuid?.() || (info.mode & 0o002) !== 0 || !process.getgroups?.().includes(info.gid)) protectedExecutionEntry(path);
}

// A removed link is not visible during the walk. Check the CLI's required bindings.
function checkBindings(source: string): void {
  const manifestPath = join(source, "package.json");
  if (!lstatSync(manifestPath).isFile()) throw new Error("pnpm runtime has no regular CLI manifest");
  checkSource(manifestPath);
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { dependencies?: Record<string, string> };
  for (const name of Object.keys(manifest.dependencies ?? {})) {
    if (!/^(?:@[a-z0-9][a-z0-9_.-]*\/)?[a-z0-9][a-z0-9_.-]*$/i.test(name)) throw new Error("pnpm runtime has an invalid CLI dependency name");
    const local = join(source, "node_modules", name), sibling = join(dirname(source), name);
    if (!lstatSync(local, { throwIfNoEntry: false }) && !lstatSync(sibling, { throwIfNoEntry: false }))
      throw new Error(`pnpm runtime is missing its ${name} binding`);
  }
}

/** Follow pnpm's existing directory links. Keep instance paths and link bytes intact so
 * Node sees the same peer contexts without Cotal reconstructing package resolution. */
export function readPnpmRuntime(root: string, source: string): { instances: string[]; inventory: string } {
  if (!inside(root, source) || realpathSync.native(root) !== root || realpathSync.native(source) !== source)
    throw new Error("pnpm virtual store does not contain the installed CLI");
  checkSource(root);
  checkBindings(source);
  const instances = [instanceModules(root, source)];
  const seen = new Set(instances);
  const rows: ExecutionInventoryEntry[] = [];
  const walk = (dir: string): void => {
    checkSource(dir);
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, item.name), name = relative(root, path);
      checkSource(path);
      if (item.isDirectory()) walk(path);
      else if (item.isFile()) rows.push({ path: name, sha256: executionSha256(readFileSync(path)) });
      else if (item.isSymbolicLink()) {
        for (const target of linkTargets(root, path)) {
          const selected = instanceModules(root, target);
          if (!seen.has(selected)) { seen.add(selected); instances.push(selected); }
        }
        rows.push({ path: name, link: readlinkSync(path) });
      } else throw new Error(`unsupported pnpm runtime entry: ${name}`);
    }
  };
  for (const instance of instances) {
    if (realpathSync.native(instance) !== instance) throw new Error(`pnpm runtime instance has a linked parent: ${relative(root, instance)}`);
    // The updater may also keep its .cotal-generations store beside this node_modules.
    for (let parent = dirname(instance); parent !== root; parent = dirname(parent)) checkSource(parent);
    walk(instance);
  }
  rows.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  return { instances, inventory: JSON.stringify(rows) };
}

/** Clone files where the file system can and copy them elsewhere. Never hard links: each copy has to stay as it was made.
 *  The filter is there because Node's copy without one ignores the clone mode. */
export function cloneTree(source: string, target: string): void {
  cpSync(source, target, { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE, filter: () => true });
}

export function copyPnpmRuntime(root: string, target: string, instances: readonly string[]): void {
  mkdirSync(target, { mode: 0o700 });
  for (const instance of instances) {
    const destination = join(target, relative(root, instance));
    mkdirSync(dirname(destination), { recursive: true });
    cloneTree(instance, destination);
  }
}
