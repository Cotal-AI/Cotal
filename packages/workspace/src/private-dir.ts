import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { resolve, toNamespacedPath } from "node:path";
import { mkSecretDir, writeSecretFileAtomic } from "@cotal-ai/core";
import { installedBindingMayLoad, readWindowsBinding, win32ProcessBinding } from "./win32-process.js";
import { windowsHomeWriter, type WindowsSecurity } from "./windows-writer-gap.js";
import { CommandFailure, type OutputWarning } from "./output.js";

const SYSTEM = "S-1-5-18";
const ADMINISTRATORS = "S-1-5-32-544";
const FILE_ALL_ACCESS = 0x001f01ff;
const FILES_AND_FOLDERS = 0x3;

/** Whether a folder has the very access list that core's `hardenPrivate` gives one: `self`, the system and administrators, each with every
 *  right and passed on to files and folders, nobody else, and nothing taken on from the folder above. An owner can change the list, so it
 *  has to be one of the three. A link, a list that says more or less, or a reader that leaves something out is a no. */
export function exactlyPrivateDir(security: WindowsSecurity, self: string): boolean {
  return security.directory === true && onlyForThese(security, self, FILES_AND_FOLDERS);
}

/** The same for a file, whose entries pass nothing on. */
export function exactlyPrivateFile(security: WindowsSecurity, self: string): boolean {
  return security.directory === false && onlyForThese(security, self, 0);
}

function onlyForThese({ reparse, owner, inherits, dacl }: WindowsSecurity, self: string, flags: number): boolean {
  const all = [...new Set([self, SYSTEM, ADMINISTRATORS])];
  return reparse === false && inherits === false && all.includes(owner) && dacl !== null && dacl.length === all.length
    && all.every(sid => dacl.some(ace => ace.sid === sid && ace.type === 0 && ace.mask === FILE_ALL_ACCESS && ace.flags === flags));
}

/** Refuse an observed unsafe Windows home. A failed read leaves the caller's hardening in place. */
export function assertWindowsHomeWriters(path: string, look = readHomeSecurity): void {
  let observed: ReturnType<typeof look>;
  try {
    observed = look(path);
  } catch {
    let entry;
    try { entry = lstatSync(path, { throwIfNoEntry: false }); } catch { return; }
    if (entry?.isSymbolicLink()) refuseHomeKind(path, true);
    if (entry && !entry.isDirectory()) refuseHomeKind(path, false);
    return;
  }
  const { security, self } = observed;
  if (security.reparse || !security.directory) refuseHomeKind(path, security.reparse);
  if (!self) return;
  const foreignOwner = ![self, SYSTEM, ADMINISTRATORS].includes(security.owner);
  const reason = foreignOwner ? `is owned by another account (${security.owner})` : windowsHomeWriter(security, self);
  if (!reason) return;
  // Administrators can be missing from the list too, so whoever runs the command takes the ownership first.
  const elevated = foreignOwner || security.canChangePermissions === false;
  const remedy = windowsAclCommand(path, windowsAclQuote(windowsHomeAcl(self)), elevated);
  const instruction = elevated
    ? "An administrator must run the command in elevated PowerShell." : "Run the command in PowerShell.";
  throw new CommandFailure("refused", "PERMISSION_DENIED",
    `the Cotal home ${path} ${reason}; nothing was written. ${instruction} Afterwards only this account, Windows itself and administrators have access to the folder and items that inherit its permissions. Files and folders already inside keep their own access entries.`,
    { remedy, remedyIsCommand: true, target: { path }, native: { code: "HOME_WRITE_PROTECTION" } });
}

/** The protected DACL for the Cotal home, with full control inherited by files and folders. */
export function windowsHomeAcl(self: string): string {
  return `D:P${[...new Set([self, SYSTEM, ADMINISTRATORS])].map(sid => `(A;OICI;FA;;;${sid})`).join("")}`;
}

/** One PowerShell line that replaces a folder's access list in one write. `list` is a PowerShell expression for the new list, so the line needs no administrator, unlike `icacls /restore`. */
export function windowsAclCommand(path: string, list: string, takeOwnership = false): string {
  const commands = [
    "$ErrorActionPreference = 'Stop'",
    `$folder = Get-Item -LiteralPath ${windowsAclQuote(resolve(path))} -Force`,
    "if ($folder -isnot [System.IO.DirectoryInfo] -or ($folder.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) { throw 'Choose a real Cotal folder' }",
    "$acl = [System.Security.AccessControl.DirectorySecurity]::new()",
    `$acl.SetSecurityDescriptorSddlForm(${list}, [System.Security.AccessControl.AccessControlSections]::Access)`,
  ];
  if (takeOwnership) commands.push("& ([IO.Path]::Combine([Environment]::SystemDirectory, 'takeown.exe')) /F $folder.FullName /A", "if ($LASTEXITCODE -ne 0) { throw 'Could not give ownership to Administrators' }");
  // Persist just the DACL. Windows PowerShell exposes an instance method; PowerShell 7 uses the .NET extension.
  commands.push("if ($PSVersionTable.PSEdition -eq 'Desktop') { $folder.SetAccessControl($acl) } else { [System.IO.FileSystemAclExtensions]::SetAccessControl($folder, $acl) }");
  return `& { ${commands.join("; ")} }`;
}

function refuseHomeKind(path: string, link: boolean): never {
  const reason = link ? "is a link, junction or other reparse point" : "is not a folder";
  throw new CommandFailure("refused", "PERMISSION_DENIED", `the Cotal home ${path} ${reason}; nothing was written`, {
    remedy: "Choose a real Cotal folder that you own, then try again.", target: { path },
    native: { code: "HOME_WRITE_PROTECTION" },
  });
}

function readHomeSecurity(path: string): { security: WindowsSecurity; self: string } {
  return readWindowsBinding((binding, target) => ({ security: binding.securityInfo(target, true), self: binding.userSid() }), toNamespacedPath(resolve(path)));
}

/** Quote a literal argument for PowerShell's single-quoted strings. */
export function windowsAclQuote(value: string): string {
  return `'${value.replace(/['‘’‚‛]/g, "$&$&")}'`;
}

/** The current Windows home refusal, if any, without attempting to write or repair the folder. */
export function windowsHomeWriteProblem(path: string): OutputWarning | undefined {
  if (process.platform !== "win32") return;
  try { assertWindowsHomeWriters(path); }
  catch (error) {
    if (error instanceof CommandFailure && error.code === "PERMISSION_DENIED") {
      const { remedy, remedyIsCommand, message } = error;
      // Whoever shows this offers its second line to be copied, so only a command stands there.
      return { code: "HOME_WRITE_PROTECTION", target: { path }, message: `Cotal's folder needs repair: ${message}${remedy ? `${remedyIsCommand ? "\n" : ". "}${remedy}` : ""}` };
    }
    throw error;
  }
}

let looksFirst = false;

/** Let {@link keepPrivateDir} and {@link keepSecretFile} look at an access list before they set it, in this process and on Windows only. The look loads the
 *  installed native reader, and Windows keeps that file in use until the process ends. So a process that may replace its own installation
 *  doesn't ask for it. */
export function lookBeforeHardening(): void { looksFirst = process.platform === "win32"; }

/** Core's `mkSecretDir` for a folder that is written to often, like the Cotal home. On Windows every setting of the access list writes the
 *  list of everything below the folder again, while the process stands still. After {@link lookBeforeHardening} a folder that already has
 *  exactly that list is left as it is. Anything that was moved into it then keeps the list it came with, so what has to be private is
 *  protected by itself, as core's `writeSecretFile` does. */
export function keepPrivateDir(path: string): void {
  if (!passes(path, exactlyPrivateDir)) mkSecretDir(path);
}

/** Core's `writeSecretFileAtomic` for a file that is written to often with the same content. See {@link holdsPrivately}. */
export function keepSecretFile(path: string, data: string): void {
  if (!holdsPrivately(path, data)) writeSecretFileAtomic(path, data);
}

/** Whether a file holds exactly `data` and is private to this account right now, so that writing it again would change nothing. Linux tells the
 *  latter by the file's owner and mode, Windows by its access list after {@link lookBeforeHardening}. On macOS a file can have an access list
 *  that its mode doesn't show, so the answer there is always no. */
export function holdsPrivately(path: string, data: string): boolean {
  const linux = process.platform === "linux";
  if (!linux && !passes(path, exactlyPrivateFile)) return false;
  let fd: number | undefined;
  try {
    // Never through a link, and never waiting where it is no file.
    fd = openSync(path, constants.O_RDONLY | (linux ? constants.O_NOFOLLOW | constants.O_NONBLOCK : 0));
    const file = fstatSync(fd);
    if (!file.isFile() || linux && (file.uid !== process.getuid!() || (file.mode & 0o7777) !== 0o600)) return false;
    return readFileSync(fd).equals(Buffer.from(data));
  } catch { return false; /* It isn't there or can't be read: the write makes it or says what is in the way. */ }
  finally { if (fd !== undefined) closeSync(fd); }
}

/** Whether the access list of what is at a path is right, as far as this process may look. */
function passes(path: string, right: (security: WindowsSecurity, self: string) => boolean): boolean {
  // An empty path means nothing, and must not become the folder the process works in.
  if (!looksFirst || !path || !installedBindingMayLoad()) return false;
  try {
    const native = win32ProcessBinding();
    return right(native.securityInfo(toNamespacedPath(resolve(path))), native.userSid());
  } catch { return false; /* It isn't there or can't be read: core makes it private or says what is in the way. */ }
}
