import { assertValidOwnerToken, assertValidRole, assertValidChannel, boundedValue, endpointToken, oneLine, type AuthProvider, type Extension, type FlagSpec, type ParsedArgs } from "@cotal-ai/core";
import { parseCommaList, spaceFlag, serverFlag } from "./flags.js";
import { CommandFailure, jsonFlag, plainFlag, SHOWN_VALUE_MAX } from "./output.js";
import { presentationOf } from "./present.js";
import { shellPath } from "./local-record-source.js";

export const privateOutputFlag = { name: "out", type: "string", value: "<private-file>", description: "private output file; required for signer export and endpoint caller issuance", completion: "files" } as const satisfies FlagSpec;
export const credentialMintFlags = [
  { name: "profile", type: "string", value: "<agent|observer|admin>", description: "existing credential profile (default agent); never an internal host profile" },
  privateOutputFlag,
  { name: "endpoint", type: "string", value: "<class>", description: "issue a standalone caller for the resolved endpoint's supported command surface; requires --out" },
  { name: "channels", type: "string", value: "<a,b>", description: "endpoint callers: explicit read/post channel ACL; omitted or empty grants none" },
  { name: "allow-subscribe", type: "string", value: "<a,b>", description: "agent: channel read ACL; empty means no entries" },
  { name: "allow-publish", type: "string", value: "<a,b>", description: "agent: channel post ACL; empty means no entries" },
  { name: "role", type: "string", value: "<role>", description: "agent: scope its role task queue" },
  { name: "no-persona", type: "boolean", description: "agent: ignore the label's persona; use only explicit or --identity grants" },
  { name: "provision", type: "boolean", description: "agent: also pre-create this new lifecycle's bind-only inbox and delivery footprint" },
  { name: "expires-in", type: "string", value: "<seconds>", description: "positive integer credential lifetime (fixed profiles default to 86400, 24 hours); never with --expires-at or --no-expiry" },
  { name: "expires-at", type: "string", value: "<unix-seconds>", description: "absolute credential expiry; never with --expires-in or --no-expiry" },
  { name: "no-expiry", type: "boolean", description: "fixed profiles: issue a credential with no expiry claim and record that choice beside its file" },
  { name: "identity", type: "string", value: "<private-creds>", description: "reuse this file's native nkey; the actual resulting lifecycle is reported", completion: "files" },
  { name: "replace", type: "boolean", description: "replace the label's standing credential when it has expired or has no expiry; never with --out" },
  spaceFlag, serverFlag, jsonFlag, plainFlag,
] as const satisfies readonly FlagSpec[];

/** A local operator action, not a wire command or a grant. Implementations communicate via registry. */
export interface CredentialAction extends Extension {
  readonly kind: "credential-action";
  readonly name: "mint" | "revoke-credential";
  validate(args: ParsedArgs): void;
  run(args: ParsedArgs): Promise<void>;
}

/** Local account binding for a resumable conversation, registered under its auth provider name. */
export interface ConversationAccount extends Extension {
  readonly kind: "conversation-account";
  /** Resolve an opaque key for the signed-in account. Resolve nothing when there is no sign-in, it
   *  names no account, or its provider rejects it. Reject when the provider had to be asked and
   *  could not be. A cached expiry decides nothing by itself. */
  key(idp: string): Promise<string | undefined>;
  /** Authenticate with the same session whose subject matches the saved key, or send nothing. */
  request(key: string, input: Parameters<NonNullable<AuthProvider["requestConversationIdentity"]>>[0]): Promise<{ status: number; body: unknown }>;
}

/** No credentials or authority responses are carried in a sign-out result. */
export type UnconfirmedConversation = { readonly label: string; readonly space: string; readonly retryAtSignIn?: true } | { readonly label?: never; readonly space?: never; readonly retryAtSignIn?: never };

/** Local cleanup run before the provider session is revoked or cleared. */
export interface ConversationSignOut extends Extension {
  readonly kind: "conversation-sign-out";
  /** `dir` is the Cotal home of the login being cleared. `idp` is the validated URL's origin and
   *  path without trailing slashes. `accountKey` identifies that session's subject when known.
   *  Return one entry per candidate whose exact retirement could not be confirmed. An empty
   *  list means the scan found no unconfirmed retirements, not that other identities were stopped. */
  retire(opts: { dir: string; idp: string; accountKey?: string; pendingOnly?: true; signal?: AbortSignal; onProgress?: () => void }): Promise<readonly UnconfirmedConversation[]>;
  /** Count issued conversations at `idp` bound to `accountKey` or without a recorded account. */
  count?(opts: { dir: string; idp: string; accountKey: string }): number;
}

/** The last Unix second a JavaScript date holds (8.64e15 ms). A later expiry has no date that a
 *  receipt or a status read can show. */
const LAST_EXPIRY_SECONDS = 8_640_000_000_000;

/** Refuse an expiry later than {@link LAST_EXPIRY_SECONDS}, before anything is written. */
function assertExpiryInRange(values: ParsedArgs["values"]): void {
  const expiresAt = values["expires-at"] !== undefined ? Number(values["expires-at"])
    : values["expires-in"] !== undefined ? Math.floor(Date.now() / 1000) + Number(values["expires-in"]) : undefined;
  if (expiresAt !== undefined && expiresAt > LAST_EXPIRY_SECONDS) throw new CommandFailure("refused", "USAGE_INVALID", `the credential would expire after ${new Date(LAST_EXPIRY_SECONDS * 1000).toISOString()}, the last date Cotal can represent; nothing was written`, { remedy: "give a shorter --expires-in or an earlier --expires-at, in seconds" });
}

/** `auth revoke-credential <public-key | creds-file>`: one user key or one private creds file, and
 *  only the confirmation, space and output flags. */
export function validateCredentialRevokeArguments(args: ParsedArgs): void {
  presentationOf(args.values);
  const [subject, ...extra] = args.positionals;
  if (!subject || extra.length || Object.keys(args.values).some((key) => !["space", "yes", "json", "plain", "no-color", "no-input"].includes(key)))
    throw new CommandFailure("refused", "USAGE_INVALID", "use auth revoke-credential <public-key | creds-file> [--space <space>] [--yes]");
  if (subject.length > 4096 || /[\u0000-\u001f\u007f]/u.test(subject))
    throw new CommandFailure("refused", "USAGE_INVALID", "the credential must be a user public key or a creds file path with no terminal controls");
}

/** The refusal for a credential label or `--role` that its token grammar does not take. `other`
 *  matches one character the grammar does not allow. The refusal names the first such character, the
 *  value and the characters allowed, and its Next names the value with each such character replaced
 *  by `_`, unless the value is too long to repeat. */
function tokenRefusal(what: "credential label" | "--role", value: string, other: RegExp, allowed: string): CommandFailure {
  const noun = what === "--role" ? "a role" : "a label";
  const pass = `use ${allowed} only`;
  const found = new RegExp(other.source, "u").exec(value)?.[0];
  if (found === undefined) return new CommandFailure("refused", "USAGE_INVALID", `the ${what} is empty; ${noun} takes ${allowed}`, { remedy: pass, selfContained: true });
  const fixed = value.replace(new RegExp(other.source, "gu"), "_");
  const example = what === "--role" && fixed.startsWith("-") ? `\`--role=${fixed}\`` : fixed;
  return new CommandFailure("refused", "USAGE_INVALID", `the ${what} "${oneLine(boundedValue(value, SHOWN_VALUE_MAX))}" has "${oneLine(found)}", which ${noun} cannot hold; ${noun} takes only ${allowed}`, {
    remedy: [...fixed].length > SHOWN_VALUE_MAX ? pass : `${pass}, such as ${example}`,
    selfContained: true,
  });
}

function channelOptionExample(flag: string, pattern: string): string {
  return `${flag}${pattern.startsWith("-") ? "=" : " "}${shellPath(pattern)}`;
}

function channelPatternRefusal(flag: "--allow-subscribe" | "--allow-publish", entry: string, error: unknown): CommandFailure {
  const shown = oneLine(boundedValue(entry, SHOWN_VALUE_MAX));
  if (entry.startsWith("#")) {
    const stripped = entry.replace(/^#+/, "");
    let validStripped = false;
    try { assertValidChannel(stripped); validStripped = [...stripped].length <= SHOWN_VALUE_MAX; } catch { validStripped = false; }
    return new CommandFailure(
      "refused",
      "USAGE_INVALID",
      `the ${flag} channel "${shown}" starts with "#", which is not part of a channel name`,
      {
        remedy: validStripped
          ? `drop the leading "#", for example \`${channelOptionExample(flag, stripped)}\``
          : `pass channel names or patterns without a leading "#", such as \`${flag} general\` or \`${flag} 'team.>'\``,
        selfContained: true,
      },
    );
  }
  const fixed = entry
    .replace(/\.{2,}/g, ".")
    .replace(/^\.+|\.+$/g, "")
    .split(".")
    .map((seg, idx, arr) => (seg === "*" || (seg === ">" && idx === arr.length - 1) ? seg : seg.replace(/[^A-Za-z0-9_-]/gu, "_")))
    .join(".");
  let validFixed = false;
  try { assertValidChannel(fixed); validFixed = [...fixed].length <= SHOWN_VALUE_MAX; } catch { validFixed = false; }
  const reason = (error as Error).message.replace(/^invalid channel "[^"]*":\s*/, "");
  return new CommandFailure(
    "refused",
    "USAGE_INVALID",
    `the ${flag} channel "${shown}" is not a valid channel pattern: ${oneLine(boundedValue(reason, SHOWN_VALUE_MAX))}`,
    {
      remedy: validFixed
        ? `use dot-separated channel tokens of letters, digits, _ and - (or * and a trailing > for wildcards), such as \`${channelOptionExample(flag, fixed)}\``
        : `use dot-separated channel tokens of letters, digits, _ and - (or * and a trailing > for wildcards), such as \`${flag} general\` or \`${flag} 'team.>'\``,
      selfContained: true,
    },
  );
}

export function validateCredentialMintArguments(args: ParsedArgs): void {
  presentationOf(args.values);
  if (args.positionals.length !== 1) throw new CommandFailure("refused", "USAGE_INVALID", "auth mint needs one credential label");
  const values = args.values;
  if (values.signer !== undefined || values.force !== undefined) throw new CommandFailure("refused", "USAGE_INVALID", "signing material and its replacement flag belong to auth signer", { remedy: "use `cotal auth signer --out <private-file> [--force]`" });
  const allowed = new Set(credentialMintFlags.map((flag) => flag.name));
  if (Object.keys(values).some((key) => !allowed.has(key as typeof credentialMintFlags[number]["name"]))) throw new CommandFailure("refused", "USAGE_INVALID", "a flag does not belong to credential minting");
  const label = args.positionals[0]!;
  try { assertValidOwnerToken(label); } catch { throw tokenRefusal("credential label", label, /[^A-Za-z0-9_]/, "letters, digits and _"); }
  if (values.role !== undefined) {
    const role = String(values.role);
    try { assertValidRole(role); } catch { throw tokenRefusal("--role", role, /[^A-Za-z0-9_-]/, "letters, digits, _ and -"); }
  }
  if (values.endpoint !== undefined) {
    if (typeof values.endpoint !== "string" || values.channels !== undefined && (typeof values.channels !== "string" || values.channels.length > 16384)) throw new CommandFailure("refused", "USAGE_INVALID", "endpoint and channel selectors must be bounded text; no input coercion was used");
    const own = new Set(["endpoint", "channels", "out", "expires-in", "space", "server", "json", "plain"]);
    if (Object.keys(values).some((key) => !own.has(key))) throw new CommandFailure("refused", "USAGE_INVALID", "endpoint caller minting does not combine with fixed profiles, identity reuse, provisioning or agent ACL flags");
    try { endpointToken(String(values.endpoint)); for (const channel of String(values.channels ?? "").split(",").map((item) => item.trim()).filter(Boolean)) assertValidChannel(channel); }
    catch { throw new CommandFailure("refused", "USAGE_INVALID", "endpoint caller minting needs one native endpoint class and valid explicit channel patterns"); }
    if (typeof values.out !== "string" || !values.out.trim() || values.out.length > 4096 || /[\u0000-\u001f\u007f]/u.test(values.out)) throw new CommandFailure("refused", "USAGE_INVALID", "endpoint caller minting needs --out with a bounded private file path");
    if (values["expires-in"] !== undefined && (typeof values["expires-in"] !== "string" || !/^[0-9]+$/.test(values["expires-in"]) || !Number.isSafeInteger(Number(values["expires-in"])) || Number(values["expires-in"]) < 1)) throw new CommandFailure("refused", "USAGE_INVALID", "endpoint caller expiry needs a positive integer of native seconds");
    assertExpiryInRange(values);
    return;
  }
  if (values.channels !== undefined) throw new CommandFailure("refused", "USAGE_INVALID", "--channels belongs to auth mint --endpoint; it was not ignored for a fixed profile");
  const profile = values.profile ?? "agent";
  if (!["agent", "observer", "admin"].includes(String(profile))) throw new CommandFailure("refused", "USAGE_INVALID", "auth mint supports agent, observer or admin; internal service profiles are not exposed");
  if (profile !== "agent" && ["allow-subscribe", "allow-publish", "role", "provision", "no-persona"].some((key) => values[key] !== undefined)) throw new CommandFailure("refused", "USAGE_INVALID", "channel ACL, role and provisioning inputs belong only to the agent profile; a fixed profile was not silently widened");
  for (const key of ["allow-subscribe", "allow-publish"] as const) {
    const raw = values[key];
    if (raw === undefined) continue;
    if (typeof raw !== "string" || raw.length > 16384) throw new CommandFailure("refused", "USAGE_INVALID", `--${key} must be bounded text; no input coercion was used`);
    for (const channel of parseCommaList(raw)) {
      try { assertValidChannel(channel); }
      catch (error) { throw channelPatternRefusal(`--${key}`, channel, error); }
    }
  }
  if (values["expires-in"] !== undefined && values["expires-at"] !== undefined) throw new CommandFailure("refused", "USAGE_INVALID", "choose --expires-in or --expires-at, not both");
  if (values["no-expiry"] !== undefined && (values["expires-in"] !== undefined || values["expires-at"] !== undefined)) throw new CommandFailure("refused", "USAGE_INVALID", "--no-expiry issues a credential with no expiry, so it takes no --expires-in or --expires-at", { remedy: "pass one of --expires-in, --expires-at or --no-expiry" });
  for (const key of ["expires-in", "expires-at"] as const) if (values[key] !== undefined && (typeof values[key] !== "string" || !/^[0-9]+$/.test(values[key]) || !Number.isSafeInteger(Number(values[key])))) throw new CommandFailure("refused", "USAGE_INVALID", "credential expiry needs an integer in native seconds; the supplied value was not echoed");
  // The provisioning path already checks its own minimum before resolving the root.
  if (!values.provision && Number(values["expires-in"]) === 0) throw new CommandFailure("refused", "USAGE_INVALID", "--expires-in must be at least 1 second for a file-only mint", {
    remedy: "use --expires-in 1 or a larger whole number, or use --no-expiry instead to mint without an expiry",
    selfContained: true,
  });
  assertExpiryInRange(values);
  // A past or present expiry writes a credential the broker already refuses, under a label that is
  // then taken.
  if (values["expires-at"] !== undefined && Number(values["expires-at"]) <= Math.floor(Date.now() / 1000)) throw new CommandFailure("refused", "USAGE_INVALID", "--expires-at is not in the future, so the credential would already be expired; nothing was written", { remedy: "give a later Unix time in seconds, or a lifetime with --expires-in <seconds>" });
  if (values.replace !== undefined && values.out !== undefined) throw new CommandFailure("refused", "USAGE_INVALID", "--replace replaces the label's standing credential, so it takes no --out", {
    remedy: "drop --out to replace the standing credential, or drop --replace to re-mint an existing export using the same file for --out and --identity",
  });
  for (const key of ["identity", "out"] as const) if (values[key] !== undefined && (typeof values[key] !== "string" || !values[key].trim() || /[\u0000-\u001f\u007f]/u.test(values[key]))) throw new CommandFailure("refused", "USAGE_INVALID", "credential paths must be nonempty and contain no terminal controls");
}
