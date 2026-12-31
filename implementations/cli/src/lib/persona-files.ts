import { spawn, type StdioOptions } from "node:child_process";
import { accessSync, constants, existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import {
  acquireLock, assertValidName, hardenPrivate, MAX_NAME_LENGTH, mkSecretDir,
  parseAgentFileSource, personaDir, saveAgentFile, utf8Problem, writeSecretFile, writeSecretFileAtomic,
  type AgentDef,
} from "@cotal-ai/core";
import {
  cachedPreferences, codeSpan, CommandFailure, ConfirmationRequired, cotalDirLink, explicitNoInputFlag, findCotalRoot, isCommandFailure, isGenuineSpace, isWorkspaceTargetError, legacyStackOtherHome, loadMeshes, meshesForRoot, movedProject,
  localWriteFailure, personaDefinitionProblem, preparedNeverStarted, preparedSpaceAt, resolveMeshTarget, resolvePreference, retainedLegacyBroker, retainedOpenSpace, stackJournalPath, targetErrorCode, workspaceErrorParts, type Presentation,
} from "@cotal-ai/workspace";
import { localDiagnostic } from "../telemetry.js";
import { spaceInventoryCommand } from "./choose-target.js";
import { DEFAULT_AGENT_NAME } from "./default-persona.js";
import { shellWord } from "./endpoint-errors.js";
import { execWords } from "./exec-words.js";
import { exitInterrupted, INTERRUPT_SIGNALS, type InterruptSignal } from "./interrupt-notice.js";
import { catalogFolderProblem, linkTarget, personaSelectorControls } from "./personas.js";

export interface PersonaCatalog { root: string; space: string }
export interface PersonaSource { bytes: Buffer; ino: number; dev: number; mtimeMs: number }

/** Resolve the catalog without requiring a running broker or guessing which space owns the cwd. */
export function personaCatalog(values: { space?: string; server?: string }): PersonaCatalog {
  return personaCatalogContext(values).catalog;
}

export function personaCatalogContext(values: { space?: string; server?: string }, presentation?: Presentation): { catalog: PersonaCatalog; userMode: boolean; prepared?: boolean } {
  try {
    const target = resolveMeshTarget(process.cwd(), { ...values, readOnly: true });
    // A `--server` that no registration names resolves to this folder's project, as launch does.
    // Outside a project there is no catalog there, and the folder is not made into one.
    if (values.server !== undefined && values.space === undefined && !loadMeshes().some((m) => m.server === values.server) && !isGenuineSpace(target.root))
      throw new CommandFailure("refused", "TARGET_NOT_FOUND", `no space registered here is at ${values.server}, and this folder is not a space's project`, {
        remedy: "name a prepared or registered space with `--space <name>`, or run this in its project folder", target: { server: values.server },
      });
    return { catalog: catalogAt(target.root, target.space), userMode: target.mode === "user" };
  } catch (error) {
    if (!isWorkspaceTargetError(error)) throw error;
    if (error.code === "not-started" && error.details.root && error.details.space && !error.details.rootMissing &&
        (!values.server || (values.space === error.details.space && preparedNeverStarted(error.details) &&
          !existsSync(stackJournalPath(error.details.root)) && !retainedLegacyBroker(error.details.root))))
      return { catalog: catalogAt(error.details.root, error.details.space), userMode: false, prepared: preparedNeverStarted(error.details) };
    if ((error.code === "unknown-space" || error.code === "not-started" && error.details.lastRun) && values.space !== undefined && values.server === undefined) {
      const root = findCotalRoot();
      // Legacy down can drop the registration, but the rendered open config still names the space.
      if (isGenuineSpace(root) && cotalDirLink(root) === undefined && !existsSync(stackJournalPath(root)) &&
          !preparedSpaceAt(root) && meshesForRoot(root).length === 0 && retainedLegacyBroker(root)?.open &&
          retainedOpenSpace(root) === values.space && legacyStackOtherHome(root) === undefined)
        return { catalog: catalogAt(root, values.space), userMode: false };
    }
    const { message, remedy } = workspaceErrorParts({ kind: "target", error });
    // A folder whose records name no space already has its next step, including a team file there.
    // Every other no-mesh refusal is a machine with nothing selected: the catalog is read offline,
    // and some callers take no --server, so the shared remedy's `--server` would name a flag they refuse.
    const none = error.code === "no-meshes" && error.details.root === undefined;
    const next = none ? "run `cotal up` in a project, or name a prepared or registered space with `--space <name>`"
      : presentation !== undefined && error.code === "unknown-space" && values.space !== undefined && !error.details.selected
        ? `see ${spaceInventoryCommand(presentation)}` : remedy;
    throw new CommandFailure("refused", targetErrorCode(error.code), none ? "no space is selected, and this folder is not a space's project" : message, next ? { remedy: next } : {});
  }
}

function catalogAt(root: string, space: string): PersonaCatalog {
  try {
    if (!statSync(root).isDirectory()) throw new Error("not a directory");
    return { root: realpathSync(root), space };
  } catch {
    const moved = movedProject(space, root);
    if (moved) throw new CommandFailure("refused", "CONFLICT", moved.message, { target: moved.target, remedy: moved.remedy });
    throw new CommandFailure("refused", "TARGET_UNAVAILABLE", "the selected persona catalog root is unavailable");
  }
}

/** Why a new persona cannot take `name`: the seeded default's agents already launch under it, so a
 *  second definition would launch under the same name. */
export function reservedPersonaName(name: string): string | undefined {
  return name === DEFAULT_AGENT_NAME ? `'${name}' is reserved: the seeded default persona launches its agents under that name` : undefined;
}

/** Why `name` cannot name a persona, or undefined when it can. */
export function personaNameProblem(name: string): string | undefined {
  if (!/^[A-Za-z0-9_-]+$/.test(name)) return `persona names use letters, digits, '_' or '-', up to ${MAX_NAME_LENGTH} characters`;
  if (name.length > MAX_NAME_LENGTH) return `persona names are at most ${MAX_NAME_LENGTH} characters; this one has ${name.length}`;
  try { assertValidName(name); } catch (error) { return (error as Error).message; }
  return undefined;
}

export function personaNameWords(name: string, flags = ""): string {
  const word = shellWord(name);
  return name.startsWith("-") ? `${flags} -- ${word}` : ` ${word}${flags}`;
}

export function personaPath(root: string, name: string, access: "show" | "legacy-remove" | "write" = "write"): string {
  if (access === "show" && !name.trim())
    throw new CommandFailure("refused", "USAGE_INVALID", "persona show needs a nonblank catalog filename stem");
  const problem = access === "show"
    ? (/[\\/]/u.test(name) || personaSelectorControls.test(name) || (process.platform === "win32" && name.includes(":"))
      ? "persona show needs a catalog filename stem, not a path or a name with control characters" : undefined)
    : personaNameProblem(access === "legacy-remove" && name !== "." && name !== ".." ? name.replaceAll(".", "_") : name);
  if (problem) throw new CommandFailure("refused", "USAGE_INVALID", problem);
  return join(personaDir(root), `${name}.md`);
}

function personaLinkRemedy(path: string): string | undefined {
  const link = linkTarget(path);
  if (link === undefined) return undefined;
  try {
    if (statSync(path).isFile()) {
      accessSync(path, constants.R_OK);
      return `${path} is a link to ${link}; replace the link with a copy of that file`;
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR")
      return `${path} is a link to ${link}, but its target is missing. Move the link aside and put a regular persona file in its place. To use the original definition, restore the target first and copy that file into the catalog.`;
  }
  return `${path} is a link to ${link}, but its target is not a readable regular file. Move the link aside and put a regular persona file in its place.`;
}

/** Suggest a mode change only for an owned regular file missing its owner read bit. */
export function unreadablePersona(path: string, code: string | undefined, target: object = { path }): CommandFailure | undefined {
  if (code !== "EACCES" && code !== "EPERM") return undefined;
  let remedy = "check that this account can read the file and enter its parent folders, then retry";
  try {
    const stat = lstatSync(path);
    if (stat.isFile() && stat.uid === process.getuid?.() && !(stat.mode & 0o400))
      remedy = `run ${codeSpan(`chmod u+r ${shellWord(path)}`)}, then retry`;
  } catch { /* The file or a parent may not be accessible to stat. */ }
  return new CommandFailure("refused", "PERMISSION_DENIED", `cannot read persona: ${path} (${code})`, { remedy, target });
}

/** Only absence is absent. Unreadable and non-regular sources refuse rather than becoming empty. */
export function readPersonaSource(path: string): PersonaSource | undefined {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile()) {
      const remedy = stat.isSymbolicLink() ? personaLinkRemedy(path) : undefined;
      throw new CommandFailure("refused", "PERMISSION_DENIED", `persona is not a regular file: ${path}`, remedy === undefined ? {} : { remedy });
    }
    return { bytes: readFileSync(path), ino: stat.ino, dev: stat.dev, mtimeMs: stat.mtimeMs };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return undefined;
    if (error instanceof CommandFailure) throw error;
    const folder = code === "ENOTDIR" || code === "ELOOP" ? catalogFolderProblem(dirname(path)) : undefined;
    if (folder) throw folder;
    throw unreadablePersona(path, code) ?? new CommandFailure("refused", "PERMISSION_DENIED", `cannot read persona: ${path}`);
  }
}

export function requirePersonaSource(path: string, target = "", presentation: Presentation = "rich"): PersonaSource {
  const source = readPersonaSource(path);
  if (!source) {
    const output = presentation === "rich" ? "" : ` --${presentation}`;
    throw new CommandFailure("refused", "TARGET_NOT_FOUND", `no persona at ${path}`, { remedy: `see the personas here with ${codeSpan(`cotal persona${target}${output}`)}` });
  }
  return source;
}

/** `name` is required of a new definition only. A stored one may launch under another name: the
 *  seeded `default` persona launches as `default_agent`. */
export function validatePersona(bytes: Buffer, path: string, name?: string): AgentDef {
  // Its encoding names no value from the file, so it is the one reason given.
  const source = bytes.toString("utf8");
  const encoding = utf8Problem(bytes, source);
  if (encoding) throw new CommandFailure("refused", "SCHEMA_INVALID", `invalid persona definition: ${path}: ${encoding}`, { remedy: `save ${path} as UTF-8` });
  let def: AgentDef;
  try { def = parseAgentFileSource(source, path); }
  catch (error) { throw new CommandFailure("refused", "SCHEMA_INVALID", `invalid persona definition ${path}: ${personaDefinitionProblem(error, path)}`, { remedy: "check the agent-file frontmatter and channel declarations" }); }
  if (name !== undefined && def.name !== name) throw new CommandFailure("refused", "SCHEMA_INVALID", `persona name must match the catalog name '${name}'`);
  return def;
}

function sameSource(a: PersonaSource | undefined, b: PersonaSource | undefined): boolean {
  return a === undefined ? b === undefined : b !== undefined && a.ino === b.ino && a.dev === b.dev && a.mtimeMs === b.mtimeMs && a.bytes.equals(b.bytes);
}

/** A catalog folder its owner made read-only is refused as it is: hardening it would undo the lock. */
function assertCatalogWritable(dir: string): void {
  if (!existsSync(dir)) return;
  try { accessSync(dir, constants.W_OK); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EROFS") throw new CommandFailure("refused", "PERMISSION_DENIED", `the persona catalog ${dir} is on a read-only file system (EROFS); nothing was changed`, { remedy: "retry with the catalog on a writable file system" });
    throw new CommandFailure("refused", "PERMISSION_DENIED", `the persona catalog ${dir} is not writable; nothing was changed`, { remedy: `make it writable with \`chmod u+w ${shellWord(dir)}\` to change its personas` });
  }
}

/** The largest persona definition the CLI saves, the bound a create on a manager applies to its input. */
export const PERSONA_LIMIT = 1024 * 1024;

/** The refusal of a definition over {@link PERSONA_LIMIT}, the same for create and edit. */
function tooLarge(bytes: Buffer, remedy: string): CommandFailure | undefined {
  return bytes.length > PERSONA_LIMIT ? new CommandFailure("refused", "SCHEMA_INVALID", `the persona definition is ${bytes.length} bytes, over the 1 MiB limit, so it was not saved`, { remedy }) : undefined;
}

/** The persona whose file name differs from `path`'s only in case. A case-insensitive file system
 *  holds the two as one file. */
function caseTwin(path: string): string | undefined {
  const file = basename(path);
  return readdirSync(dirname(path)).find(entry => entry !== file && entry.toLowerCase() === file.toLowerCase());
}

/** Whether the `persona create` a mismatch refusal suggests for the name at `path` would itself
 *  be refused: an entry already occupies the name, a non-regular entry sits at its path, or a
 *  twin differs only in case. A missing catalog folder is free: the create would make it. */
export function personaCreateOccupied(path: string): boolean {
  try {
    if (readPersonaSource(path) !== undefined) return true;
  } catch {
    return true;
  }
  try {
    return caseTwin(path) !== undefined;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

/** Shared by canonical and legacy CLI writes only. Manager and external writers do not take this lock.
 *  A new persona whose name differs from an existing one only in case is refused. */
export function commitPersona(path: string, expected: PersonaSource | undefined, bytes: Buffer | undefined, target = ""): void {
  const oversized = bytes && tooLarge(bytes, `reduce the complete definition, including frontmatter, to ${PERSONA_LIMIT} bytes or less`);
  if (oversized) throw oversized;
  const dir = dirname(path);
  assertCatalogWritable(dir);
  let lock: ReturnType<typeof acquireLock>;
  try {
    mkSecretDir(dir);
    const lockPath = join(realpathSync(dirname(path)), `.${basename(path)}.lock`);
    lock = acquireLock(lockPath, { label: "local persona write", onTimeout: () => new CommandFailure("refused", "CONFLICT", "another local persona write holds the catalog lock") });
  } catch (error) { throw localWriteFailure(error, path); }
  try {
    const current = readPersonaSource(path);
    if (!sameSource(expected, current))
      throw new CommandFailure("refused", "CONFLICT", `persona ${current === undefined ? "was removed" : "changed"} while the operation was open: ${path}`, { remedy: current === undefined ? "list the catalog with `cotal persona` and retry" : "read the current definition and retry" });
    const twin = current === undefined && bytes !== undefined ? caseTwin(path) : undefined;
    if (twin !== undefined) {
      if (!twin.endsWith(".md")) throw new CommandFailure("refused", "CONFLICT", `catalog filename '${basename(path)}' differs from '${twin}' only in case; nothing was written`, { remedy: "choose another persona name" });
      const name = basename(twin, ".md");
      const edit = personaNameWords(name, target);
      throw new CommandFailure("refused", "CONFLICT", `persona '${basename(path, ".md")}' differs from the existing '${name}' only in case; nothing was written`, { remedy: `choose another name, or change the existing one with \`cotal persona edit${edit}\`` });
    }
    if (bytes === undefined) unlinkSync(path);
    else {
      try { writeSecretFileAtomic(path, bytes); }
      catch (error) { throw localWriteFailure(error, path); }
    }
  } finally { lock.release(); }
}

/** A new private folder for a draft in the temporary directory. A temporary directory this account
 *  cannot write, or one that is missing or not a folder, is refused by name before anything is made. */
function draftFolder(): string {
  const parent = tmpdir();
  try { return mkdtempSync(join(parent, "cotal-persona-")); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EROFS") throw new CommandFailure("refused", "PERMISSION_DENIED", `the temporary directory ${parent} is on a read-only file system (${code}), so no private draft was made; nothing was changed`, { target: { path: parent }, remedy: `set ${process.platform === "win32" ? "TEMP" : "TMPDIR"} to a writable folder you own, then retry` });
    if (code === "EACCES" || code === "EPERM")
      throw new CommandFailure("refused", "PERMISSION_DENIED", `the temporary directory ${parent} is not writable by this account (${code}), so no private draft was made; nothing was changed`, { target: { path: parent }, remedy: `make ${parent} writable by you, or set TMPDIR to a folder you own` });
    if (code === "ENOENT" || code === "ENOTDIR")
      throw new CommandFailure("refused", "TARGET_UNAVAILABLE", `the temporary directory ${parent} ${code === "ENOENT" ? "does not exist" : "is not a directory"}, so no private draft was made; nothing was changed`, { target: { path: parent }, remedy: "set TMPDIR to an existing folder you own, or unset it" });
    throw localWriteFailure(error, parent);
  }
}

/** Own a private draft and remove only that draft. A cleanup failure is not a successful operation.
 *  When `keep` says so, the draft stays in place, because it holds work that was not saved. */
async function withDraft<T>(name: string, action: (path: string) => T | Promise<T>, keep?: () => boolean): Promise<T> {
  const dir = draftFolder();
  let kept = false;
  try {
    hardenPrivate(dir, "dir");
    const value = await action(join(dir, `${name}.md`));
    kept = keep?.() === true;
    return value;
  }
  catch (error) {
    kept = keep?.() === true;
    throw error;
  }
  finally {
    if (!kept) {
      try { rmSync(dir, { recursive: true }); }
      catch { throw new CommandFailure("partial", "OPERATION_PARTIAL", `cannot remove private persona draft: ${dir}`, { changed: [{ kind: "private-draft", path: dir }], remedy: "remove the private draft after reviewing the operation outcome" }); }
    }
  }
}

/** Refuse a `--role` or `--model` that holds control characters by name, before any rule quotes it. */
export function assertLabels(values: { role?: string; model?: string }): void {
  for (const [flag, value] of [["--role", values.role], ["--model", values.model]] as const)
    if (value !== undefined && /[\u0000-\u001f\u007f]/u.test(value))
      throw new CommandFailure("refused", "USAGE_INVALID", `${flag} takes a label without control characters`);
}

/** Use the existing serializer for flag-built definitions; file inputs keep their original bytes. */
export function serializePersona(def: AgentDef): Promise<Buffer> {
  assertLabels(def);
  if (def.model !== undefined && !def.model.trim())
    throw new CommandFailure("refused", "USAGE_INVALID", "--model is empty", { remedy: "name a model, or leave --model out for the application default" });
  return withDraft(def.name, path => {
    try { writeSecretFile(path, ""); saveAgentFile(path, def); }
    catch (error) {
      // The serializer also writes a private draft. Only validation errors describe bad fields.
      if ((error as NodeJS.ErrnoException).code !== undefined) throw localWriteFailure(error, path);
      throw new CommandFailure("refused", "SCHEMA_INVALID", `invalid persona fields: ${(error as Error).message.replace(/^saveAgentFile: /, "")}`);
    }
    const bytes = readFileSync(path);
    validatePersona(bytes, path, def.name);
    return bytes;
  });
}

/** The editor value as a program, when it names an existing file by path: it runs with no shell, so a
 *  path that holds spaces needs no quoting. Any other value runs as a shell command. */
function editorProgram(editor: string): string | undefined {
  if (!editor.includes("/") && !editor.includes(sep)) return undefined;
  try { return statSync(editor).isFile() ? editor : undefined; }
  catch { return undefined; }
}

/** Silence the shell's lookup error for an absent editor, but leave the editor's own stderr live. */
function quietEditorLookup(editor: string): string {
  let command: string | undefined;
  try { [command] = execWords(editor); }
  catch { return ""; } // Shell expressions can decide at runtime which commands to run.
  // Shell negation and assignments do not name an editor program.
  if (!command || command === "!" || command.includes("=")) return "";
  return `if ! command -v -- ${shellWord(command)} >/dev/null 2>&1; then exec 2>/dev/null; fi\n`;
}

/** How the editor ended, and the first signal the CLI received while it ran. */
interface EditorExit { status: number | null; signal: NodeJS.Signals | null; error?: NodeJS.ErrnoException; received?: InterruptSignal }

/** Run the editor on the draft and wait for it to exit. A SIGINT, SIGTERM or SIGHUP the CLI receives
 *  meanwhile is passed to the editor, so the editor does not outlive the CLI. Under `--json` stdout
 *  carries only the final JSON envelope, so the editor's output goes to stderr. */
function runEditor(editor: string, program: string | undefined, draft: string, json: boolean): Promise<EditorExit> {
  const quoted = process.platform === "win32" ? `"${draft.replaceAll('"', '""')}"` : `'${draft.replaceAll("'", "'\\''")}'`;
  let received: InterruptSignal | undefined;
  // The editor starts running as soon as it is spawned, so the CLI holds the signals first.
  const pass = (signal: InterruptSignal) => { received ??= signal; child.kill(signal); };
  for (const signal of INTERRUPT_SIGNALS) process.on(signal, pass);
  const stdio: StdioOptions = json ? ["inherit", process.stderr, "inherit"] : "inherit";
  const prefix = json && !program && process.platform !== "win32" ? quietEditorLookup(editor) : "";
  const child = program ? spawn(program, [draft], { stdio }) : spawn(`${prefix}${editor} ${quoted}`, { shell: true, stdio });
  return new Promise(resolve => {
    const done = (exit: EditorExit) => {
      for (const signal of INTERRUPT_SIGNALS) process.off(signal, pass);
      resolve({ ...exit, ...(received ? { received } : {}) });
    };
    // An error after a successful start is a failed kill; the exit still follows.
    child.once("error", error => { if (child.pid === undefined) done({ status: null, signal: null, error }); });
    child.once("exit", (status, signal) => done({ status, signal }));
  });
}

/** What an edit did. An editor that exits non-zero cancels it, as vim's `:cq` does; a draft it changed
 *  is kept. A draft left as it was saves nothing. */
export type PersonaEdit = { action: "saved"; displayName: string } | { action: "unchanged" } | { action: "cancelled"; status: number; draft?: string };

/** Never expose the catalog file to an editor. Validate successful draft bytes, then compare under lock.
 *  An interrupt that stops the edit saves nothing, removes an unchanged draft, names a changed one, and
 *  exits with the signal's code. */
export async function editPersona(path: string, name: string, catalog: PersonaCatalog, target: string, presentation: Presentation = "rich"): Promise<PersonaEdit> {
  if (explicitNoInputFlag())
    throw new ConfirmationRequired("persona edit opens an editor, and --no-input forbids one", { remedy: "edit interactively without --no-input" });
  const source = requirePersonaSource(path, target, presentation);
  assertCatalogWritable(dirname(path));
  const editor = resolvePreference("editor", { preferences: cachedPreferences(), space: catalog.space }).value;
  if (!editor) throw new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", "no editor is set", { remedy: "set VISUAL or EDITOR, or run `cotal config set editor vim`" });
  const output = presentation === "rich" ? "" : ` --${presentation}`;
  const retry = `cotal persona edit${personaNameWords(name, target + output)}`;
  // A draft the editor may have changed and that was not saved is kept, and the failure names it.
  let keep = false;
  const edit = await withDraft(name, async (draft): Promise<PersonaEdit | { action: "interrupted"; signal: InterruptSignal; notice: string }> => {
    writeSecretFile(draft, source.bytes);
    const program = editorProgram(editor);
    const result = await runEditor(editor, program, draft, presentation === "json");
    // SIGTERM or SIGHUP stops the edit. Ctrl-C reaches the editor too, and stops the edit only when
    // it ends the editor, since an editor such as vim takes Ctrl-C as a key.
    const interrupted = result.received !== "SIGINT" || result.signal ? result.received : undefined;
    if (result.error?.code === "EACCES")
      throw new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", `the editor ${JSON.stringify(editor)} could not be run - not saved`, { remedy: `make ${editor} executable, or set VISUAL or EDITOR to an installed editor` });
    if (result.error) throw new CommandFailure("failed", "OPERATION_FAILED", "the editor could not be started - not saved");
    // Once the editor ran, keep its folder until readback proves cleanup is safe.
    keep = true;
    if (result.signal && !interrupted) {
      throw new CommandFailure("failed", "OPERATION_FAILED", `editor ended on ${result.signal} - not saved`, {
        remedy: `your draft is kept in ${draft}; remove ${dirname(draft)} when you are done`,
      });
    }
    let edited: Buffer;
    try {
      const file = readPersonaSource(draft);
      if (!file) throw new CommandFailure("refused", "TARGET_NOT_FOUND", `the editor left no draft at ${draft} - not saved`, {
        remedy: `check where the editor saved your file, including ${dirname(draft)}, then retry`,
      });
      edited = file.bytes;
    } catch (error) {
      if (!isCommandFailure(error)) throw error;
      if (interrupted) return { action: "interrupted", signal: interrupted, notice: `. ${error.message}. ${error.remedy ?? ""}`.trimEnd() };
      throw localDiagnostic(error);
    }
    keep = !edited.equals(source.bytes);
    if (interrupted) return { action: "interrupted", signal: interrupted, notice: keep
      ? `. Your draft is kept in ${draft}; remove ${dirname(draft)} when you are done.` : ` and ${name} is unchanged.` };
    // A changed draft proves the shell ran more than a failed editor lookup.
    if (!keep && process.platform !== "win32" && !program && (result.status === 127 || result.status === 126))
      throw new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", `the editor ${JSON.stringify(editor)} ${result.status === 127 ? "was not found" : "could not be run"} - not saved`, {
        remedy: "set VISUAL or EDITOR to an installed editor, or run `cotal config set editor vim`; a value that is not the path of an existing file runs as a shell command, so quote a path that holds spaces",
      });
    if (result.status !== 0) return { action: "cancelled", status: result.status ?? 1, ...(keep ? { draft } : {}) };
    if (!keep) return { action: "unchanged" };
    const oversized = tooLarge(edited, `your edit is kept in ${draft}; shorten it to 1 MiB or less, run \`${retry}\` again and paste it in, then remove ${dirname(draft)}`);
    if (oversized) throw oversized;
    let displayName: string;
    try {
      displayName = validatePersona(edited, draft).name;
      if (displayName.startsWith("-") && displayName !== validatePersona(source.bytes, path).name)
        throw new CommandFailure("refused", "SCHEMA_INVALID", "the new frontmatter name cannot start with \"-\"; choose one that starts with a letter, digit or `_`");
    }
    catch (error) {
      if (!isCommandFailure(error)) throw error;
      throw new CommandFailure("refused", "SCHEMA_INVALID", `${error.message} - not saved`, {
        remedy: `your edit is kept in ${draft}; correct it, run \`${retry}\` again and paste it in, then remove ${dirname(draft)}`,
      });
    }
    try { commitPersona(path, source, edited); }
    catch (error) {
      // The edit was not saved, so the failure says where the draft is.
      if (isCommandFailure(error) && error.code === "CONFLICT") {
        const removed = readPersonaSource(path) === undefined;
        const next = removed
          ? process.platform === "win32"
            ? `copy the draft to ${path} without replacing any file there`
            : `restore it with ${codeSpan(`cp -n ${shellWord(draft)} ${shellWord(dirname(path) + sep)}`)}, which leaves an existing file untouched`
          : `compare it with ${codeSpan(`cotal persona show${personaNameWords(name, target)}`)}, then edit again`;
        throw new CommandFailure("refused", "CONFLICT", error.message, {
          remedy: `your edit is kept in ${draft}; ${next}, and remove ${dirname(draft)} when you are done`,
        });
      }
      const failure = isCommandFailure(error) ? error : new CommandFailure("unknown", "OPERATION_UNKNOWN", error instanceof Error ? error.message : String(error), { cause: error });
      const kept = `your edit is kept in ${draft}, so run \`${retry}\` again and paste it in, then remove ${dirname(draft)}`;
      throw new CommandFailure(failure.outcome, failure.code, failure.message, {
        remedy: failure.remedy ? `${failure.remedy}; ${kept}` : kept, target: failure.target, changed: failure.changed, native: failure.native, cause: error,
      });
    }
    keep = false;
    return { action: "saved", displayName };
  }, () => keep);
  if (edit.action === "interrupted") exitInterrupted(edit.signal, `Interrupted while the editor was open, so nothing was saved${edit.notice}`);
  return edit;
}
