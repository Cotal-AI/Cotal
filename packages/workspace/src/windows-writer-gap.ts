/** Whether another local account could write or replace an existing entry on Windows, read from the
 *  entry's owner and access list and from every folder above it. The POSIX rule is
 *  {@link localWriterGap}; Windows has no owner or mode bits there, so this reads the real security
 *  descriptor through the shipped native binding instead of trusting the path. */

/** One access-control entry as the binding reports it. `mask` is the raw ACCESS_MASK. */
export interface WindowsAce {
  readonly sid: string;
  readonly accountName?: string;
  /** 0 ACCESS_ALLOWED, 1 ACCESS_DENIED. The home check also recognizes the other deny types. */
  readonly type: number;
  readonly mask: number;
  /** ACE header flags: OBJECT_INHERIT 0x1, CONTAINER_INHERIT 0x2, NO_PROPAGATE 0x4,
   *  INHERIT_ONLY 0x8, INHERITED 0x10. */
  readonly flags: number;
}

/** An entry's owner, access list and kind, read without following a reparse point. A null `dacl`
 *  means the entry has no access list at all, which grants everyone everything. */
export interface WindowsSecurity {
  readonly owner: string;
  readonly dacl: readonly WindowsAce[] | null;
  readonly directory: boolean;
  readonly reparse: boolean;
  /** Whether the list takes on entries of the folder above, also while it holds none. */
  readonly inherits?: boolean;
  /** DACL control flags included when checking the authority to change permissions. */
  readonly daclControl?: number;
  /** Whether this process could open the entry with WRITE_DAC, when requested and known. */
  readonly canChangePermissions?: boolean;
  /** Win32 error from the optional WRITE_DAC probe, when the open failed. */
  readonly changePermissionsError?: number;
}

/** A path another account could write or replace, and why. `wayOut` is the rest of the sentence when the cause
 *  is the access list: whose right to take away, or that there is no list. Whether this account may change the
 *  list is not checked. */
export interface WindowsWriterGap { path: string; reason: string; wayOut?: string }

const ALLOWED = 0;
const DENIED = 1;
const INHERIT_ONLY = 0x8;
/** OBJECT_INHERIT or CONTAINER_INHERIT: an inherit-only entry with neither applies to nothing. */
const PASSED_ON = 0x3;

const DELETE = 0x00010000;
const WRITE_DAC = 0x00040000;
const WRITE_OWNER = 0x00080000;
const MAXIMUM_ALLOWED = 0x02000000;
const GENERIC_ALL = 0x10000000;
const GENERIC_WRITE = 0x40000000;
const FILE_WRITE_DATA = 0x0002; // add file, on a directory
const FILE_APPEND_DATA = 0x0004; // add subdirectory, on a directory
const FILE_WRITE_EA = 0x0010;
const FILE_DELETE_CHILD = 0x0040;
const FILE_WRITE_ATTRIBUTES = 0x0100;
const FILE_ALL_ACCESS = 0x001f01ff;
// FILE_GENERIC_WRITE: STANDARD_RIGHTS_WRITE | FILE_WRITE_DATA | FILE_WRITE_ATTRIBUTES | FILE_WRITE_EA | FILE_APPEND_DATA | SYNCHRONIZE
const FILE_GENERIC_WRITE = 0x00120116;

/** The well-known accounts that already control every file on the machine. */
const SYSTEM = "S-1-5-18";
const ADMINISTRATORS = "S-1-5-32-544";
const TRUSTED_INSTALLER = "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464";
/** CREATOR OWNER applies only to entries created later, as their new owner; never to this entry. */
const CREATOR_OWNER = "S-1-3-0";

/** Groups a folder is most often open to. Windows shows them in its own language, so the SID goes with the name. */
const GROUPS: ReadonlyMap<string, string> = new Map([["S-1-1-0", "Everyone"], ["S-1-5-11", "Authenticated Users"], ["S-1-5-32-545", "Users"]]);

/** How to close an entry that grants `sid` a right, or that has no access list and so grants everyone every right. */
function closing(security: WindowsSecurity, sid: string): string {
  if (security.dacl === null) return ". It has no access list: give it one that lets only your account change it, then try again";
  const group = GROUPS.get(sid);
  return `. Take that right away from ${group ? `${group} (${sid})` : sid} there and on the folders above it, then try again`;
}

/** Generic and maximum bits mapped through the file generic mapping, as the access check would. */
export function mapGeneric(mask: number): number {
  let mapped = mask & ~(GENERIC_ALL | GENERIC_WRITE | MAXIMUM_ALLOWED | 0x80000000 | 0x20000000);
  if (mask & (GENERIC_ALL | MAXIMUM_ALLOWED)) mapped |= FILE_ALL_ACCESS;
  if (mask & GENERIC_WRITE) mapped |= FILE_GENERIC_WRITE;
  return mapped >>> 0;
}

/** Rights on the entry itself that let an account write it or take it over. */
const ENTRY_RIGHTS = FILE_WRITE_DATA | FILE_APPEND_DATA | FILE_WRITE_EA | FILE_WRITE_ATTRIBUTES | DELETE | WRITE_DAC | WRITE_OWNER;
/** Rights on a folder above the entry that let an account rename it away or take it over. Adding a
 *  file or a subfolder (FILE_WRITE_DATA, FILE_APPEND_DATA) does not replace anything that exists, so
 *  it stays allowed; that is what keeps C:\, where Authenticated Users may create folders, usable. */
const ANCESTOR_RIGHTS = DELETE | WRITE_DAC | WRITE_OWNER;

function trusted(sid: string, self: string): boolean {
  return sid === self || sid === SYSTEM || sid === ADMINISTRATORS || sid === TRUSTED_INSTALLER;
}

/** Who may own a private entry: this account, or Administrators or SYSTEM. A first run from an administrator session leaves the
 *  group as owner of what the account creates. TrustedInstaller is trusted above an entry and in access lists but never owns one
 *  of Cotal's, so it is not accepted here. */
function privateOwner(owner: string, self: string): boolean {
  return owner === self || owner === ADMINISTRATORS || owner === SYSTEM;
}

function names(mask: number): string {
  const parts: string[] = [];
  if (mask & (FILE_WRITE_DATA | FILE_APPEND_DATA | FILE_WRITE_EA | FILE_WRITE_ATTRIBUTES)) parts.push("write");
  if (mask & DELETE) parts.push("delete");
  if (mask & FILE_DELETE_CHILD) parts.push("delete its contents");
  if (mask & WRITE_DAC) parts.push("change its permissions");
  if (mask & WRITE_OWNER) parts.push("take ownership");
  return parts.join(", ");
}

/** The rights untrusted accounts hold on one entry, from its explicit and inherited ACEs. A deny
 *  ACE is not credited: a broader allow for a group the account is also in, or a later ACE order,
 *  can still grant the right, and proving otherwise needs the account's tokens. An ACE type this
 *  check does not understand (object, callback, conditional) is reported as `unknown`. An inherit-only entry
 *  says nothing about the entry itself. On the Cotal `home` it opens every file made there later, so it counts as `newItems`. */
function untrustedRights(security: WindowsSecurity, self: string, rights: number, home = false): { sid: string; mask: number; unknown?: true; newItems?: true } | undefined {
  if (security.dacl === null) return { sid: "everyone (no access list)", mask: rights };
  for (const ace of security.dacl) {
    const newItems = (ace.flags & INHERIT_ONLY) !== 0;
    if (newItems && !(home && ace.flags & PASSED_ON)) continue;
    if (ace.sid === CREATOR_OWNER) continue;
    if (ace.type === DENIED || home && (ace.type === 6 || ace.type === 10 || ace.type === 12)) continue;
    if (ace.type !== ALLOWED) {
      return { sid: ace.sid, mask: rights, unknown: true };
    }
    if (home ? privateOwner(ace.sid, self) : trusted(ace.sid, self)) continue;
    const granted = mapGeneric(ace.mask) & rights;
    if (granted) return { sid: ace.sid, mask: granted, ...(newItems ? { newItems } : {}) };
  }
  return undefined;
}

/** Why another account could write or replace the entry, or undefined when it could not. `chain` is
 *  the entry first and then every folder above it up to the root, each read with
 *  {@link WindowsSecurity}. `self` is this account's SID. `requireEntryOwner` marks the entry as private: its owner must be this
 *  account, Administrators or SYSTEM, and delete-child rights on the entry itself are checked.
 *
 *  What it covers: another local account, or a group such as Users or Everyone, holding a right that
 *  writes the entry (write, append, attributes, EA, DELETE, WRITE_DAC, WRITE_OWNER), or one that
 *  replaces it from above (DELETE, WRITE_DAC or WRITE_OWNER on any ancestor, DELETE_CHILD on any
 *  element's parent). A foreign owner, a missing access list, an access entry it does not understand
 *  and any reparse point are gaps too.
 *
 *  What it does not cover:
 *  - Administrators, SYSTEM and TrustedInstaller, which are trusted.
 *  - A process of this same account at lower integrity. The mandatory label is not read, so an
 *    entry under `AppData\LocalLow`, or one labelled Low, reads clean.
 *  - The children of a directory entry, which are not read. A caller that trusts files inside a
 *    folder checks each of them.
 *  - A network share or mapped drive. The server's descriptor is judged as if local, so the server's
 *    own administrators and SYSTEM are trusted, and share permissions are not seen.
 *  - Every reparse tag is refused, not only links. That includes WOF/CompactOS-compressed files,
 *    OneDrive placeholders, dedup files, and app-execution aliases such as WinGet `Links` and Store
 *    `WindowsApps` entries, so those always report a gap. */
export function windowsWriterGap(chain: readonly { path: string; security: WindowsSecurity }[], self: string, requireEntryOwner = false): WindowsWriterGap | undefined {
  if (!chain.length) return { path: "", reason: "could not be read" };
  for (const [index, { path, security }] of chain.entries()) {
    const entry = index === 0;
    const privateEntry = entry && requireEntryOwner;
    if (security.reparse) return { path, reason: "is a link, junction or other reparse point" };
    const ownerAllowed = privateEntry ? privateOwner(security.owner, self) : trusted(security.owner, self);
    if (!ownerAllowed) return { path, reason: "is owned by another account" };
    const entryRights = privateEntry && security.directory ? ENTRY_RIGHTS | FILE_DELETE_CHILD : ENTRY_RIGHTS;
    const own = untrustedRights(security, self, entry ? entryRights : ANCESTOR_RIGHTS);
    if (own?.unknown) return { path, reason: "has an access entry this check does not understand" };
    if (own) return { path, reason: `lets another account ${names(own.mask)}`, wayOut: closing(security, own.sid) };
    // The folder above can let an account delete this entry and put another in its place.
    const above = chain[index + 1];
    if (above) {
      const child = untrustedRights(above.security, self, FILE_DELETE_CHILD);
      if (child?.unknown) return { path: above.path, reason: "has an access entry this check does not understand" };
      const refusedAnyway = above.security.reparse || !trusted(above.security.owner, self);
      if (child) return { path: above.path, reason: "lets another account delete its contents", ...(refusedAnyway ? {} : { wayOut: closing(above.security, child.sid) }) };
    }
  }
  return undefined;
}

/** A write grant or an unreadable access entry on the home itself, or one that it passes on to new items. */
export function windowsHomeWriter(security: WindowsSecurity, self: string): string | undefined {
  const found = untrustedRights(security, self, ENTRY_RIGHTS | FILE_DELETE_CHILD, true);
  if (!found) return undefined;
  if (found.unknown) return "has an access entry Cotal can't read";
  const sid = security.dacl === null ? "S-1-1-0" : found.sid;
  const group = GROUPS.get(sid) ?? security.dacl?.find(ace => ace.sid === sid)?.accountName;
  const who = group ? `${group} (${sid})` : sid;
  return found.newItems ? `gives ${who} these rights on new items in it: ${names(found.mask)}` : `lets ${who} ${names(found.mask)}`;
}
