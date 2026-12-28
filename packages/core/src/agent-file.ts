/**
 * Agent definition files — the persisted form of an agent's identity + persona.
 *
 *   .cotal/agents/<name>.md
 *   ---
 *   name: builder              # AgentCard-shaped identity in the frontmatter
 *   role: builder
 *   description: …
 *   tags: [edit, test]
 *   subscribe: [general]       # channels this agent actively reads at boot (the live set);
 *                              #   omit ⇒ NO channels (reachable by DM only)
 *   allowSubscribe: [general]  # read ACL — channels it MAY read; omit ⇒ same as `subscribe`
 *   allowPublish: [general]    # post ACL — channels it may publish to; omit ⇒ DENY (default-deny)
 *   model: opus                # optional CLI/model override
 *   variant: high              # optional connector-defined model variant
 *   capabilities: [spawn]  # control-plane capabilities (spawn → may start/despawn others)
 *   agent: jcode           # optional connector/harness pin (flag > file > COTAL_DEFAULT_AGENT > default)
 *   theme: dark            # unmodelled, non-reserved scalar keys are kept in AgentDef.meta, so a
 *                          #   connector can read its own launcher hints without core knowing them
 *   ---
 *   <the Markdown body is the persona — an appended system prompt>
 *
 * A launcher resolves a name (or path) to one of these, hands the persona/model/variant
 * to the agent process at spawn, and passes the file through so the joined
 * session reads its own card from it. Part of the wire contract's onboarding
 * half, alongside the join link.
 */
import { accessSync, constants, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, parse, resolve } from "node:path";
import { LineCounter, isMap, isNode, isScalar, parseDocument, stringify as stringifyYaml } from "yaml";
import type { EndpointKind } from "./types.js";
import { assertValidName } from "./resolve.js";
import { createPrivateRecord, writePrivateRecord } from "./secret-fs.js";
import { utf16Problem, utf8Problem } from "./text-encoding.js";
import { assertValidChannel, assertValidRole, channelInAllow, isConcreteChannel, resolveReadAcl } from "./subjects.js";
import { classifyChannel } from "./plugin-channel-route.js";
import { assertBoundedOwner } from "./endpoint-subjects.js";
import { parsePersonaEndpoints, type PersonaEndpoint } from "./persona-endpoints.js";

export interface AgentDef {
  name: string;
  role?: string;
  kind?: EndpointKind;
  description?: string;
  tags?: string[];
  /** The connector/harness this persona pins (e.g. `claude`, `jcode`). Honored with the same
   *  precedence as {@link model}/{@link variant}: an explicit `--agent` flag wins over the file,
   *  the file wins over `COTAL_DEFAULT_AGENT`, which wins over the product default. A value
   *  naming an unregistered connector fails loud at spawn (registry resolve, no fallback). */
  agent?: string;
  /** The *active* read set: channels this agent subscribes to at boot (the live chat-durable
   *  filter; mutable at runtime via join/leave). Must be ⊆ {@link allowSubscribe}. Omitted or
   *  empty ⇒ NO channels: an agent reads exactly the channels it lists, and a file that names
   *  none joins none (it stays reachable by DM, presence and anycast). List `general` to get it. */
  subscribe?: string[];
  /** The read **ACL**: channels this agent *may* read (auth mode → minted as per-channel
   *  history-consumer create grants; the live durable's filter is also held within it). Entries
   *  may be wildcard subtrees (`team.>`). Omitted ⇒ defaults to {@link subscribe} — it can read
   *  exactly what it subscribes to. */
  allowSubscribe?: string[];
  /** The post **ACL**: channels this agent may publish to (auth mode → minted into pub-allow
   *  ACLs). Entries may be wildcard subtrees (`team.>`). Omitted ⇒ **deny** (default-deny):
   *  publishing is the dangerous capability, so it must be declared explicitly. */
  allowPublish?: string[];
  /** Resolve the read and post ACLs from the starter at launch. Never copies active subscriptions. */
  channelAccess?: "starter";
  /** Take the starter's own file permission at launch, beside the `capabilities` this persona names. A persona
   *  that names no `capabilities` takes it without this field. */
  fileAccess?: "starter";
  /** Per-channel attention DEFAULT: channels delivered but never waking this agent — per-channel
   *  `dnd`. Concrete channels within the read ACL (`allowSubscribe`). One-way operator default; the runtime toggle is
   *  connector state, never written back here (the file is a shared template). */
  quiet?: string[];
  /** Per-channel attention DEFAULT: channels dropped on receive (incl. `@`-mentions) — "don't receive
   *  this channel". Same one-way default semantics as {@link quiet}. */
  muted?: string[];
  /** Compatibility field. `stacks: [coding]` chooses the shipped coding package for a new agent. */
  stacks?: string[];
  /** Skills a new agent starts with, as package references (`skills: [brand-writing@1.3.0/write-from-a-brief]`).
   *  Read once, when the agent is created. Later changes of its list are made on the agent. */
  skills?: string[];
  /** The Operating Model and role a new agent starts with, and the answers its role needs. */
  operatingModel?: PersonaOperatingModel;
  /** Model override handed to the agent CLI (e.g. `claude --model`). */
  model?: string;
  /** Connector-defined model variant handed to the launcher (e.g. OpenCode reasoning effort). */
  variant?: string;
  /** Opaque, connector-specific launch options — an arbitrary key→value map that core never
   *  interprets. Connectors forward well-shaped keys raw into their host form (`claude` flags,
   *  OpenCode config); a connector with no option surface fails loud. `--opt k=v` on the CLI, a
   *  manifest `launchOptions:`, or a nested `launchOptions:` block here all feed the same bag. */
  launchOptions?: Record<string, unknown>;
  /** Publish tool arguments and results unless false or withheld by space policy. */
  eventPayloads?: boolean;
  /** Capabilities this agent may exercise on the control plane (auth mode → minted into the
   *  cred's publish allow-list). `spawn` grants the manager's `spawnCallerCapabilities` ep rows
   *  and `run` the `runCallerCapabilities` rows (the run commands plus the spawn set). Default-deny
   *  when absent — nats-server, not a handler, is the boundary. Granting authority is operator-level
   *  (`definePersona` is itself privileged), so no peer can self-grant via its own agent file.
   *  NOTE: because launchOptions is a raw passthrough, `spawn` is HOST-LAUNCH AUTHORITY — its holder
   *  can drive the connector's full launch surface on the manager host (Claude `--mcp-config` /
   *  `--add-dir` / permission flags, OpenCode agent-config keys). Grant it as host-launch authority,
   *  not as a narrow "add a teammate" permission. */
  capabilities?: string[];
  /** Endpoint commands this agent is handed (SPEC 13.15): `[{ endpoint, commands, instanceId? }]`,
   *  parsed by {@link parsePersonaEndpoints}. Policy like {@link capabilities}: a spawn is bounded
   *  against its spawner, an operator instrument is exempt, and omitted or `[]` grants none. */
  endpoints?: PersonaEndpoint[];
  /** Authenticated id of the agent that first defined this persona via `definePersona` (P6). A
   *  POLICY field, not content: the privileged tier may *redefine* an existing file only if its
   *  `owner` equals the caller; everyone else needs the admin tier. Fail-closed — an ownerless
   *  file (legacy / operator-written) is admin-only, and a caller can never claim ownership of an
   *  existing file. Set once at creation (owner = creator), preserved on every later redefine. */
  owner?: string;
  /** Non-reserved scalar frontmatter keys not modelled above, kept verbatim so a connector can
   *  read its own launcher hints without core knowing about each one. */
  meta?: Record<string, string>;
  /** Markdown body — the agent's persona / appended system prompt. */
  persona?: string;
}

/** The Operating Model a persona chooses: `{ use: lead-run-lanes@1.0.0, role: worker, values: { lead: Ada } }`. */
export interface PersonaOperatingModel {
  use: string;
  role: string;
  values?: Record<string, string>;
  choices?: Record<string, string | number | boolean>;
}

function parseOperatingModel(raw: unknown, path: string): PersonaOperatingModel | undefined {
  if (raw === undefined) return undefined;
  const fail = (problem: string): never => { throw new Error(`agent file ${path}: "operatingModel" ${problem}`); };
  const mapping = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
  if (!mapping(raw)) return fail("must be a mapping such as { use: lead-run-lanes, role: worker }");
  const { use, role, values, choices, ...other } = raw;
  if (Object.keys(other).length) fail(`has no field ${JSON.stringify(Object.keys(other)[0])}`);
  if (typeof use !== "string" || !use.trim() || typeof role !== "string" || !role.trim()) fail("needs \"use\", the package, and \"role\"");
  if (values !== undefined && !(mapping(values) && Object.values(values).every((value) => typeof value === "string"))) fail("has \"values\" that are not text");
  if (choices !== undefined && !(mapping(choices) && Object.values(choices).every((value) => typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value)))))
    fail("has \"choices\" that are not text, a finite number or true or false");
  return { use: use as string, role: role as string, ...(values ? { values: values as Record<string, string> } : {}), ...(choices ? { choices: choices as PersonaOperatingModel["choices"] } : {}) };
}

function parseSkillRefs(key: "stacks" | "skills", path: string, entries: string[] | undefined): string[] | undefined {
  for (const [index, entry] of (entries ?? []).entries())
    if (!entry.trim()) throw new Error(`agent file ${path}: "${key}" item ${index} must not be empty`);
  return entries;
}

/** Parse the frontmatter block as YAML (the `yaml` library — spec-compliant quoting/escaping and
 *  safe scalar typing, so a value with a `:`/`#`/quote can't be misread). Must be a mapping; a
 *  sequence, scalar, or malformed block fails loud. Values keep their YAML types (string, number,
 *  boolean, nested map/list); {@link loadAgentFile} coerces the modelled scalar fields. */
function parseFrontmatter(src: string, path: string): Record<string, unknown> {
  let doc: unknown;
  try {
    const lines = new LineCounter();
    const yaml = parseDocument(src, { lineCounter: lines });
    for (const warning of yaml.warnings) {
      if (warning.code !== "TAG_RESOLVE_FAILED") {
        process.emitWarning(warning);
        continue;
      }
      const [start, end] = warning.pos;
      const { line, col } = lines.linePos(start);
      const key = isMap(yaml.contents) ? yaml.contents.items.find(({ key, value }) => {
        if (!isScalar(key) || !key.range) return false;
        const keyStart = key.range[0];
        if (key.tag && end <= keyStart && /^\s*$/.test(src.slice(end, keyStart))) return true;
        return keyStart <= start && isNode(value) && value.range && start < value.range[2];
      })?.key : undefined;
      const field = isScalar(key) && typeof key.value === "string" ? ` in ${JSON.stringify(key.value)}` : "";
      console.warn(`Warning: agent file ${JSON.stringify(path)}:${line + 1}:${col}: unresolved YAML tag ${JSON.stringify(src.slice(start, end))}${field}. Remove the tag if the value is meant to be a plain string.`);
    }
    if (yaml.errors.length > 0) throw yaml.errors[0];
    doc = yaml.toJS();
  } catch (e) {
    throw new Error(`agent file ${path}: invalid YAML frontmatter; ${(e as Error).message}`);
  }
  if (doc === null || doc === undefined) return {};
  if (typeof doc !== "object" || Array.isArray(doc))
    throw new Error(`agent file ${path}: frontmatter must be a YAML mapping (key: value pairs)`);
  return doc as Record<string, unknown>;
}

/** The frontmatter fence {@link loadAgentFile} and a frontmattered `cotal_persona` prompt share. */
const AGENT_FILE_FENCE = /^---(?:\n([\s\S]*?))?\n---[ \t]*(?:\n|$)([\s\S]*)$/;

/** Named error prefix when a persona prompt starts with `---` but is not a closed, valid agent file. */
export const PROMPT_FRONTMATTER = "prompt-frontmatter";

/** Frontmatter keys {@link AgentDef} models. The parser keeps them out of `meta`, and the writer
 *  refuses a `meta` entry that names one, so a hint can never overwrite a field the file models. */
const MODELED_KEYS = new Set(["name", "role", "kind", "description", "tags", "subscribe", "allowSubscribe", "allowPublish", "channelAccess", "fileAccess", "quiet", "muted", "agent", "model", "variant", "stacks", "skills", "operatingModel", "launchOptions", "eventPayloads", "capabilities", "endpoints", "owner"]);

/** The two fields that take something from the starter. Each is present or absent, never empty. */
function parseStarterAccess(fm: Record<string, unknown>, path: string): Pick<AgentDef, "channelAccess" | "fileAccess"> {
  for (const field of ["channelAccess", "fileAccess"])
    if (Object.hasOwn(fm, field) && fm[field] !== "starter") throw new Error(`agent file ${path}: "${field}" must be "starter"`);
  if (Object.hasOwn(fm, "channelAccess") && (Object.hasOwn(fm, "allowSubscribe") || Object.hasOwn(fm, "allowPublish")))
    throw new Error(`agent file ${path}: "channelAccess: starter" cannot be combined with "allowSubscribe" or "allowPublish"`);
  return { ...(Object.hasOwn(fm, "channelAccess") ? { channelAccess: "starter" } : {}), ...(Object.hasOwn(fm, "fileAccess") ? { fileAccess: "starter" } : {}) };
}

/** Whether a launch of `def` adds the starter's own file permission. An empty list of capabilities switches it off,
 *  also beside `fileAccess: starter`. */
export function takesStarterFiles(def: Pick<AgentDef, "capabilities" | "fileAccess">): boolean {
  return def.capabilities === undefined || (def.fileAccess === "starter" && def.capabilities.length > 0);
}

/** Pre-ACL field names the parser refuses outright, so the writer must never emit them from `meta`. */
const RENAMED_KEYS = ["channels", "publish"];

/** Refuse a whitespace-only `model` or `variant`. Launchers and connectors read these as set or
 *  absent, and a blank value is neither, so letting one through leaves each of them to drop, render
 *  or refuse it on its own. */
function assertLaunchSelectors(def: Pick<AgentDef, "model" | "variant">, where: string): void {
  for (const k of ["model", "variant"] as const) {
    const v = def[k];
    if (v !== undefined && !v.trim()) throw new Error(`${where}: "${k}" must not be empty`);
  }
}

/** Validate an endpoint **kind** (`card.kind`, `COTAL_KIND`, or an agent file's `kind:`): the
 *  closed `"agent" | "endpoint"` set ({@link EndpointKind}). The endpoint branches on
 *  `card.kind === "agent"` for the authed agent's `dm_` incarnation proof before presence
 *  publishes, so an unvalidated string would skip that proof. */
export function assertValidKind(kind: unknown, where?: string): EndpointKind {
  if (kind === "agent" || kind === "endpoint") return kind;
  throw new Error(
    `${where ? `${where}: ` : `invalid kind ${JSON.stringify(kind)}: `}"kind" must be "agent" or "endpoint"`,
  );
}

type AgentFileOptions = { deferRoleValidation?: boolean; pluginChannelsEnabled?: boolean };

/** Load and parse an agent definition file (Markdown + `---` frontmatter). A consumer that
 *  validates the effective role after applying its own overrides can defer role syntax checking. */
export function loadAgentFile(path: string, options?: AgentFileOptions): AgentDef {
  return parseAgentFileBytes(readFileSync(path), path, options);
}

/** Parse the bytes read from a file descriptor after the caller checks its source. */
export function parseAgentFileBytes(bytes: Buffer, path: string, options?: AgentFileOptions): AgentDef {
  const source = bytes.toString("utf8");
  const encoding = utf8Problem(bytes, source);
  if (encoding) throw new Error(`agent file ${path}: ${encoding}; save it as UTF-8`);
  return parseAgentFileSource(source, path, options);
}

/** Parse an agent-file document already in memory. `path` is only for error text. A leading UTF-8
 *  BOM and CRLF line endings, as Windows editors and git's `core.autocrlf` write them, read as LF. A
 *  file saved as UTF-16 is refused by its encoding (see {@link utf16Problem}). */
export function parseAgentFileSource(src: string, path: string, options?: AgentFileOptions): AgentDef {
  const encoding = utf16Problem(src);
  if (encoding) throw new Error(`agent file ${path}: ${encoding}; save it as UTF-8`);
  const normalized = src.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const m = AGENT_FILE_FENCE.exec(normalized);
  if (!m) throw new Error(`agent file ${path}: ${normalized.startsWith("---\n") ? 'missing closing "---" frontmatter fence on its own line' : 'missing "---" frontmatter block'}`);
  const fm = parseFrontmatter(m[1] ?? "", path);
  const persona = m[2].trim();

  const yamlType = (v: unknown): string => v === null ? "null" : Array.isArray(v) ? "array" : typeof v === "object" ? "mapping" : typeof v;
  const str = (k: string): string | undefined => {
    const v = fm[k];
    if (v === undefined) return undefined;
    if (typeof v !== "string") throw new Error(`agent file ${path}: "${k}" must be a string; got ${yamlType(v)}`);
    return v;
  };
  const list = (k: string): string[] | undefined => {
    const v = fm[k];
    if (v === undefined) return undefined;
    if (!Array.isArray(v)) throw new Error(`agent file ${path}: "${k}" must be an array of strings; got ${yamlType(v)}`);
    return v.map((x, index) => {
      if (typeof x !== "string") throw new Error(`agent file ${path}: "${k}" must be an array of strings; item ${index} got ${yamlType(x)}`);
      return x;
    });
  };

  const name = str("name");
  if (!name) throw new Error(`agent file ${path}: "name" is required`);
  assertValidName(name);
  const agent = str("agent");
  const model = str("model");
  const variant = str("variant");
  assertLaunchSelectors({ model, variant }, `agent file ${path}`);
  const rawKind = str("kind");
  const kind = rawKind !== undefined ? assertValidKind(rawKind, `agent file ${path}`) : undefined;

  // The pre-ACL field names were renamed (channels→subscribe, publish→allowPublish, +allowSubscribe).
  // Fail loud on the old names rather than silently sweeping them into meta and ignoring them —
  // an unmigrated file would otherwise lose its read/post scope without warning (no silent degrade).
  for (const old of RENAMED_KEYS)
    if (old in fm)
      throw new Error(
        `agent file ${path}: "${old}" was renamed - use "subscribe"/"allowSubscribe" (read) and "allowPublish" (post)`,
      );

  for (const key of ["cwd", "worktree"])
    if (key in fm)
      throw new Error(
        `agent file ${path}: "${key}" is not supported in frontmatter; the working directory comes from the spawn request (use --cwd)`,
      );

  const subscribe = list("subscribe");
  const starterAccess = parseStarterAccess(fm, path);
  const allowSubscribe = list("allowSubscribe");
  const allowPublish = list("allowPublish");
  const quiet = list("quiet");
  const muted = list("muted");
  // A policy channel must match its wire token so the ACL cannot grant access to a different channel.
  const checkChannel = (field: string, ch: string): void => {
    try {
      if (options?.pluginChannelsEnabled) classifyChannel(ch);
      else assertValidChannel(ch);
    } catch (e) {
      throw new Error(`agent file ${path}: "${field}": ${(e as Error).message}`);
    }
  };
  for (const [field, chans] of [["subscribe", subscribe], ["allowSubscribe", allowSubscribe], ["allowPublish", allowPublish]] as const)
    for (const ch of chans ?? []) checkChannel(field, ch);
  // Invariant (fail-loud at load): the active read set must be within the read ACL. Defaults:
  // subscribe ⇒ NOTHING; allowSubscribe ⇒ subscribe (read exactly what you subscribe to).
  // An omitted or empty read set means NO channels, not `general`: a file that names no channel
  // gets none, and the agent is reachable by DM/presence/anycast only. The old default put every
  // persona that forgot the field onto `general`, including DM-only reviewers and probes, and
  // minted the matching channel read row into its credential — a channel nobody chose.
  let effAllow: string[];
  try {
    effAllow = resolveReadAcl(subscribe ?? [], allowSubscribe, options?.pluginChannelsEnabled);
  } catch (e) {
    throw new Error(`agent file ${path}: ${(e as Error).message}`);
  }

  // Per-channel attention defaults (quiet/muted): concrete channels within the read ACL (allowSubscribe)
  // — silencing a channel you can't read, or with a wildcard the ingest match would never hit, is a config error. A
  // channel can't be both at once. Fail loud (no silent no-op), matching the checks above.
  const both = (quiet ?? []).filter((c) => (muted ?? []).includes(c));
  if (both.length)
    throw new Error(`agent file ${path}: channel(s) [${both.join(", ")}] are in both quiet and muted - pick one`);
  for (const [field, chans] of [["quiet", quiet], ["muted", muted]] as const)
    for (const ch of chans ?? []) {
      checkChannel(field, ch);
      if (!isConcreteChannel(ch))
        throw new Error(`agent file ${path}: ${field} channel "${ch}" must be a concrete channel (no wildcard)`);
      if (!channelInAllow(effAllow, ch, options?.pluginChannelsEnabled))
        throw new Error(`agent file ${path}: ${field} channel "${ch}" is not within your read ACL / allowSubscribe [${effAllow.join(", ")}]`);
    }

  // Opaque connector-specific launch options — a mapping core never interprets (each connector
  // reads its own keys). A scalar/sequence here is a config error (it must be `key: value` pairs).
  if (fm.eventPayloads !== undefined && typeof fm.eventPayloads !== "boolean")
    throw new Error(`agent file ${path}: "eventPayloads" must be a boolean`);
  const launchOptionsRaw = fm["launchOptions"];
  let launchOptions: Record<string, unknown> | undefined;
  if (launchOptionsRaw !== undefined) {
    if (launchOptionsRaw === null || typeof launchOptionsRaw !== "object" || Array.isArray(launchOptionsRaw))
      throw new Error(`agent file ${path}: "launchOptions" must be a mapping of key: value pairs`);
    launchOptions = launchOptionsRaw as Record<string, unknown>;
  }
  const stacks = parseSkillRefs("stacks", path, list("stacks"));
  const skills = parseSkillRefs("skills", path, list("skills"));
  const operatingModel = parseOperatingModel(fm["operatingModel"], path);
  const role = str("role");
  if (role !== undefined && !options?.deferRoleValidation) {
    try { assertValidRole(role); }
    catch { throw new Error(`agent file ${path}: "role" must be a single token using letters, digits, underscores or hyphens`); }
  }
  if (fm.endpoints === null)
    throw new Error(`agent file ${path}: "endpoints" must be a list, not null. Remove the key or supply a list such as endpoints: []`);

  // Sweep every scalar frontmatter key we don't model into meta, verbatim — connector launcher
  // hints ride here so core stays ignorant of surface-specific keys.
  const meta: Record<string, string> = {};
  for (const [k, v] of Object.entries(fm)) if (!MODELED_KEYS.has(k) && v !== null && typeof v !== "object") meta[k] = String(v);

  return {
    name,
    role,
    kind,
    description: str("description"),
    tags: list("tags"),
    agent: agent?.trim() ? agent : undefined,
    subscribe,
    allowSubscribe,
    allowPublish,
    ...starterAccess,
    quiet,
    muted,
    model,
    variant,
    stacks,
    skills,
    operatingModel,
    launchOptions,
    eventPayloads: fm.eventPayloads as boolean | undefined,
    capabilities: list("capabilities"),
    endpoints: parsePersonaEndpoints(fm["endpoints"], `agent file ${path}`),
    owner: str("owner"),
    meta: Object.keys(meta).length ? meta : undefined,
    persona: persona || undefined,
  };
}

/** Write an agent definition back to disk in the form {@link loadAgentFile} reads:
 *  the set frontmatter fields followed by the persona body. Round-trips through the
 *  parser and refuses, writing nothing, a file it would not load; creates parent dirs. The runtime persona-definition path uses this to
 *  persist a peer-defined agent as config. The file is written 0o600 and never through a
 *  symlink ({@link writePrivateRecord}). `createOnly` refuses a name that already exists, a symlink
 *  included, and leaves it as it was ({@link createPrivateRecord}). */
export function saveAgentFile(path: string, def: AgentDef, opts: { createOnly?: boolean } = {}): void {
  if (!def.name) throw new Error('saveAgentFile: "name" is required');
  assertValidName(def.name);
  if (def.kind !== undefined) assertValidKind(def.kind, "saveAgentFile");
  assertLaunchSelectors(def, "saveAgentFile");
  for (const k of Object.keys(def.meta ?? {}))
    if (MODELED_KEYS.has(k) || RENAMED_KEYS.includes(k))
      throw new Error(`saveAgentFile: meta key "${k}" collides with a modeled frontmatter field`);
  // The read set must be SAID, not inferred. A persona saved without one used to inherit a channel
  // nobody chose, and the file gave a later reader no way to tell a deliberate silence from a
  // forgotten field. Refusing here rather than filling in an empty list keeps that distinction:
  // auto-filling would turn every omission into a declaration and destroy the difference for good.
  //
  // This is the writer, so it binds every caller that builds a definition and saves it, including
  // ones added later. It cannot see a file written as literal text, which is why the shipped
  // templates are asserted separately.
  if (!def.subscribe)
    throw new Error(
      `saveAgentFile: "subscribe" is required for "${def.name}" - list the channels it reads, ` +
        `or [] for none (an agent with no channels is still reachable by direct message and anycast)`,
    );
  // Build the frontmatter mapping in read order, then serialize with the `yaml` library — it owns
  // all quoting/escaping (a value with a `:`/`#`/`[`/quote round-trips safely, which the old
  // hand-rolled writer had to special-case). `lineWidth: 0` keeps scalars on one line (no folding).
  const fm: Record<string, unknown> = { name: def.name };
  if (def.eventPayloads !== undefined) {
    if (typeof def.eventPayloads !== "boolean") throw new Error('saveAgentFile: "eventPayloads" must be a boolean');
    fm.eventPayloads = def.eventPayloads;
  }
  if (def.role) fm.role = def.role;
  if (def.kind) fm.kind = def.kind;
  if (def.description) fm.description = def.description;
  if (def.tags?.length) fm.tags = def.tags;
  // The three channel-policy fields emit whenever they are SET, empty included: an empty list is a
  // declaration ("no channels"), not an absent one, and the two are different states a reader and a
  // future default can tell apart. Gating these on `.length` made a load-then-save silently rewrite
  // an explicit `subscribe: []` into an omitted field, so a persona that declined every channel came
  // back from a redefine indistinguishable from one that never named the field at all.
  if (def.subscribe) fm.subscribe = def.subscribe;
  if (def.allowSubscribe) fm.allowSubscribe = def.allowSubscribe;
  if (def.allowPublish) fm.allowPublish = def.allowPublish;
  if (def.channelAccess !== undefined) fm.channelAccess = def.channelAccess;
  if (def.fileAccess !== undefined) fm.fileAccess = def.fileAccess;
  if (def.quiet?.length) fm.quiet = def.quiet;
  if (def.muted?.length) fm.muted = def.muted;
  if (def.agent) fm.agent = def.agent;
  if (def.model) fm.model = def.model;
  if (def.variant) fm.variant = def.variant;
  if (def.stacks?.length) fm.stacks = def.stacks;
  if (def.skills?.length) fm.skills = def.skills;
  if (def.operatingModel) fm.operatingModel = def.operatingModel;
  if (def.launchOptions && Object.keys(def.launchOptions).length) fm.launchOptions = def.launchOptions;
  if (def.capabilities) fm.capabilities = def.capabilities;
  if (def.endpoints?.length)
    fm.endpoints = def.endpoints.map((e) => ({ endpoint: e.endpoint, commands: e.commands, ...(e.instanceId !== undefined ? { instanceId: e.instanceId } : {}) }));
  if (def.owner) fm.owner = def.owner;
  if (def.meta) for (const [k, v] of Object.entries(def.meta)) fm[k] = v;
  const frontmatter = stringifyYaml(fm, { lineWidth: 0 }).trimEnd();
  const body = def.persona ? `${def.persona.trim()}\n` : "";
  const text = `---\n${frontmatter}\n---\n\n${body}`;
  // A persona that saves must load. A file the reader refuses, such as one whose subscribe entry no
  // allowSubscribe entry contains, made every later load, spawn and redefine of that name fail.
  // The message reaches an agent as the reason its definition was refused, so it names the rule the
  // file broke and not this function or the path of a file that was never written.
  try {
    parseAgentFileSource(text, path);
  } catch (e) {
    const reason = (e as Error).message;
    const prefix = `agent file ${path}: `;
    throw new Error(`it would not load: ${reason.startsWith(prefix) ? reason.slice(prefix.length) : reason}`);
  }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  if (opts.createOnly) createPrivateRecord(path, text);
  else writePrivateRecord(path, text);
}

/** An agent file's text with `capabilities` as its list, for a launch that resolved the list itself and hands the
 *  text on. The other fields and the body stay, and a text that already names this list comes back unchanged. */
export function withCapabilities(src: string, path: string, capabilities: readonly string[]): string {
  const m = AGENT_FILE_FENCE.exec(src.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n"));
  if (!m) throw new Error(`agent file ${path}: missing "---" frontmatter block`);
  const frontmatter = parseDocument(m[1] ?? "");
  const named = (frontmatter.toJS() as { capabilities?: unknown } | null)?.capabilities;
  if (JSON.stringify(named) === JSON.stringify(capabilities)) return src;
  frontmatter.set("capabilities", [...capabilities]);
  return `---\n${frontmatter.toString({ lineWidth: 0 }).trimEnd()}\n---\n${m[2]}`;
}

/** An inline persona (SPEC 13.7): the helper's definition, carried on the spawn instead of read
 *  from the catalog. `prompt` is the persona body, never the first-turn kickoff. A channel field
 *  that is omitted and one that is `[]` stay apart, as in a file. `save` also writes a create-only
 *  catalog copy under the requested name. */
export interface InlinePersona {
  prompt: string;
  role?: string;
  model?: string;
  variant?: string;
  description?: string;
  subscribe?: string[];
  allowSubscribe?: string[];
  allowPublish?: string[];
  capabilities?: string[];
  endpoints?: PersonaEndpoint[];
  tags?: string[];
  save?: boolean;
}

/** What a peer may name on `define-persona`: content, plus `capabilities` and `endpoints`, which the
 *  manager bounds against the definer before it writes. `owner` has no slot. */
export type WirePersonaArgs = {
  name: string;
  /** The principal a fresh file records as its owner; absent, the file is operator-owned. */
  owner?: string;
  prompt: string;
  model?: string;
  role?: string;
  agent?: string;
  subscribe?: string[];
  allowSubscribe?: string[];
  allowPublish?: string[];
  capabilities?: string[];
  endpoints?: PersonaEndpoint[];
  tags?: string[];
};

/**
 * Split a `cotal_persona` prompt that is already a complete agent file into one frontmatter
 * block plus body. A prompt that does not start with `---` is prose. A prompt that starts with
 * `---` but is not a closed, valid block fails with {@link PROMPT_FRONTMATTER} rather than being
 * wrapped. The tool `name` wins over any `name:` inside the prompt.
 */
export function parseLeadingPromptFrontmatter(prompt: string, fallbackName: string): { body: string; def?: AgentDef } {
  if (!prompt.startsWith("---")) return { body: prompt };
  const m = AGENT_FILE_FENCE.exec(prompt);
  if (!m) throw new Error(`${PROMPT_FRONTMATTER}: prompt starts with --- but is not a closed YAML frontmatter block`);
  let fm = m[1] ?? "";
  const rest = m[2] ?? "";
  if (!/^\s*name\s*:/m.test(fm)) fm = `name: ${fallbackName}\n${fm}`;
  try {
    const def = parseAgentFileSource(`---\n${fm}\n---\n${rest}`, "<prompt>");
    def.name = fallbackName;
    return { body: rest.trim(), def };
  } catch (e) {
    const detail = (e as Error).message;
    if (detail.startsWith(`${PROMPT_FRONTMATTER}:`)) throw e;
    throw new Error(`${PROMPT_FRONTMATTER}: ${detail}`);
  }
}

function dropWireDefaultIfScoped(def: AgentDef): void {
  if (def.meta?.scope_source === "wire-default" && def.subscribe?.length) {
    const { scope_source: _dropped, ...rest } = def.meta;
    def.meta = Object.keys(rest).length ? rest : undefined;
  }
}

/**
 * Build the AgentDef `definePersona` writes. A leading frontmatter block in `prompt` is parsed
 * and merged: explicit tool arguments win; grants, role, and agent from the prompt survive;
 * `capabilities`, `endpoints` and `owner` from the prompt never do, and only an explicit
 * `capabilities` or `endpoints` argument sets that field. `launchOptions` has no wire slot: a
 * persona saved over the wire carries none, from the prompt or from the file it redefines, so
 * only the operator's own files and the spawner's own call name a connector's launch surface.
 * A fresh definition keeps the prompt's `eventPayloads` setting and skill and Operating Model choices.
 * Explicit tags override prompt tags on create. Redefines keep the stored tags unless given a list.
 * `channelAccess: starter` must be set in the saved file. Explicit wire ACLs replace a stored starter policy.
 * A redefine keeps the stored file's selection.
 * The result is always one frontmatter block once {@link saveAgentFile} writes it. On redefine,
 * prompt grants are not applied (the stored file's policy is preserved) except where an explicit
 * tool argument names a field.
 */
export function composeWirePersona(args: WirePersonaArgs, existing?: AgentDef): AgentDef {
  const parsed = parseLeadingPromptFrontmatter(args.prompt, args.name);
  const fromPrompt = parsed.def;
  if (fromPrompt?.channelAccess === "starter")
    throw new Error(`${PROMPT_FRONTMATTER}: define-persona cannot set channelAccess: starter; set it in the persona file on the Manager's host or pass explicit channel lists`);
  if (fromPrompt?.fileAccess === "starter")
    throw new Error(`${PROMPT_FRONTMATTER}: define-persona cannot set fileAccess: starter; set it in the persona file on the Manager's host or pass capabilities`);
  if (existing) {
    const def: AgentDef = { ...existing };
    if (args.tags !== undefined) def.tags = args.tags;
    if (args.model !== undefined) def.model = args.model;
    if (args.role !== undefined) def.role = args.role;
    if (args.agent !== undefined) def.agent = args.agent;
    if (args.subscribe !== undefined) def.subscribe = args.subscribe;
    if (args.allowSubscribe !== undefined) def.allowSubscribe = args.allowSubscribe;
    if (args.allowPublish !== undefined) def.allowPublish = args.allowPublish;
    if (args.allowSubscribe !== undefined || args.allowPublish !== undefined) delete def.channelAccess;
    if (args.capabilities !== undefined) {
      def.capabilities = args.capabilities;
      delete def.fileAccess;
    }
    if (args.endpoints !== undefined) def.endpoints = args.endpoints;
    delete def.launchOptions;
    def.persona = parsed.body;
    dropWireDefaultIfScoped(def);
    return def;
  }
  const authored = fromPrompt !== undefined || args.subscribe !== undefined;
  const subscribe = args.subscribe ?? fromPrompt?.subscribe ?? [];
  const def: AgentDef = {
    name: args.name,
    owner: args.owner,
    persona: parsed.body,
    model: args.model ?? fromPrompt?.model,
    role: args.role ?? fromPrompt?.role,
    agent: args.agent ?? fromPrompt?.agent,
    subscribe,
    allowSubscribe: args.allowSubscribe ?? fromPrompt?.allowSubscribe,
    allowPublish: args.allowPublish ?? fromPrompt?.allowPublish,
    capabilities: args.capabilities,
    endpoints: args.endpoints,
    description: fromPrompt?.description,
    tags: args.tags ?? fromPrompt?.tags,
    variant: fromPrompt?.variant,
    stacks: fromPrompt?.stacks,
    skills: fromPrompt?.skills,
    operatingModel: fromPrompt?.operatingModel,
    eventPayloads: fromPrompt?.eventPayloads,
    quiet: fromPrompt?.quiet,
    muted: fromPrompt?.muted,
    meta: authored ? fromPrompt?.meta : { scope_source: "wire-default" },
  };
  dropWireDefaultIfScoped(def);
  return def;
}

/** The persona catalog of a root, `<root>/.cotal/agents`. Every surface that loads, lists or names
 *  a persona derives the directory from here, so moving the catalog moves all of them together. */
export function personaDir(root: string): string {
  return join(root, ".cotal", "agents");
}

/** Resolve a name-or-path to an agent file. A path (absolute, contains a slash — `/` or, on
 *  Windows, `\` — or ends in `.md`) is used as given; a bare name maps to the directory
 *  convention `<root>/.cotal/agents/<name>.md`. */
export function agentFilePath(root: string, nameOrPath: string): string {
  if (isAbsolute(nameOrPath)) return nameOrPath;
  if (nameOrPath.includes("/") || nameOrPath.includes("\\") || nameOrPath.endsWith(".md"))
    return resolve(root, nameOrPath);
  return join(personaDir(root), `${nameOrPath}.md`);
}

/** The label an agent is enrolled with and listed by: the catalog name when `path`, the file its persona was read
 *  from, is an entry of the catalog, and otherwise the agent's own name. */
export function agentEnrollmentLabel(root: string, path: string, agentName: string): string {
  // One folder can be written in several ways. A link in the catalog is an entry, so the file itself is not resolved.
  const real = (dir: string) => { try { return realpathSync.native(dir); } catch { return undefined; } };
  const { name, ext } = parse(path), folder = real(dirname(path));
  return folder !== undefined && folder === real(personaDir(root)) && ext === ".md" && name.trim() ? name : agentName;
}

/** One local persona catalog entry. A malformed file is an error row, not a throw. */
export interface PersonaCatalogEntry {
  /** The catalog selector, taken from the filename stem in `.cotal/agents/<name>.md`. */
  name: string;
  path: string;
  /** Parsed definition, or undefined when the file failed to parse (see `error`). */
  def?: AgentDef;
  /** Why the selector or file cannot be used. */
  error?: string;
  /** The encoding problem when the file is not valid UTF-8. */
  encoding?: string;
  /** Set when the file is not a regular file, such as a FIFO, so it was not opened (see `error`). */
  notRegular?: true;
  /** The file a persona that is a symbolic link names. `persona show`, `edit` and `remove` refuse
   *  a link, so a listing warns about it. */
  link?: string;
}

/** The file `path` links to when it is a symbolic link: its resolved path, or the link's own text
 *  when that does not resolve. Undefined for anything else. */
export function personaLinkTarget(path: string): string | undefined {
  try {
    if (!lstatSync(path).isSymbolicLink()) return undefined;
  } catch {
    return undefined;
  }
  try { return realpathSync(path); } catch { /* a dangling link or a loop */ }
  try { return readlinkSync(path); } catch { return undefined; }
}

/** List the local catalog, treating absent or unreadable directories as empty. Reports that must
 *  distinguish an unreadable catalog use {@link readPersonaCatalog}. */
export function listPersonaCatalog(root: string): PersonaCatalogEntry[] {
  try {
    return readPersonaCatalog(root);
  } catch {
    return [];
  }
}

/** Read the catalog in filename order. Only an absent directory is empty; an unreadable or
 *  unsearchable directory throws. Files that fail parsing become error rows. Non-regular files
 *  are not opened, and entries retain encoding and symbolic-link details for local reports. */
export function readPersonaCatalog(root: string): PersonaCatalogEntry[] {
  const dir = personaDir(root);
  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith(".md"));
    accessSync(dir, constants.X_OK);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT" && !lstatSync(dir, { throwIfNoEntry: false })) return [];
    throw e;
  }
  return files.sort().map((f) => {
    const name = f.slice(0, -3);
    const path = join(dir, f);
    if (!name.trim()) return {
      name, path,
      error: `persona filename has a blank stem: ${path}. Rename the file or launch it with \`cotal spawn --file <persona.md>\`.`,
    };
    const link = personaLinkTarget(path);
    try {
      // A FIFO or a device would block the read, so only a regular file is opened. A link is
      // followed, as the read follows it.
      if (!statSync(path).isFile()) return { name, path, error: `persona is not a regular file: ${path}`, notRegular: true as const, ...(link !== undefined ? { link } : {}) };
      return { name, path, def: loadAgentFile(path), ...(link !== undefined ? { link } : {}) };
    } catch (e) {
      let encoding: string | undefined;
      try {
        const bytes = readFileSync(path);
        encoding = utf8Problem(bytes, bytes.toString("utf8"));
      } catch { /* unreadable: `error` says so */ }
      return { name, path, error: (e as Error).message, ...(encoding ? { encoding } : {}), ...(link !== undefined ? { link } : {}) };
    }
  });
}

/** The one-line description `cotal personas list` prints: `description:` if set, else the
 *  first non-empty persona line. Truncated to 100 characters, matching the CLI. */
export function personaCatalogDescription(def: AgentDef): string | undefined {
  const raw = def.description ?? def.persona?.split("\n").find((l) => l.trim())?.trim();
  if (!raw) return undefined;
  return raw.length > 100 ? `${raw.slice(0, 99)}…` : raw;
}

/** Same ownership as `definePersona` redefine: the creator, or admin. Ownerless files
 *  (legacy / operator-written) are admin-only. Used by the mesh catalog read so a peer
 *  cannot pull role/model/description/body of a card it could not rewrite. */
export function personaCatalogReadable(owner: string | undefined, caller: string, admin: boolean): boolean {
  return admin || owner === caller;
}

/** The separator the auto-numbering scheme appends a counter with. `_`, NOT `-`: in user mode the
 *  allocated name IS the mesh actor, and {@link assertValidOwnerToken} rejects `-` because it is the
 *  sole separator of `principalKey`'s JetStream-name form. A `-` here made every name past the first
 *  unmintable — spawn a persona twice and the second peer could not be granted at all. The failure
 *  was invisible in static/open mode, which keys the actor on the minted nkey rather than the name,
 *  so it fired only where per-user auth is on. Kept adjacent to the name rule below so the two
 *  cannot drift: whatever this scheme can PRODUCE, that rule must ACCEPT. */
const NUMBER_SEPARATOR = "_";

/** The rail bound an actor token must fit, the same bound {@link assertBoundedOwner} enforces. The
 *  auto-numbering below appends `_<n>` to a base that has already passed the name door, so a base of
 *  63 or 64 characters would otherwise be numbered into a name the exchange can never serve. */
const ACTOR_TOKEN_MAX = 64;

/** First free name in the series `base`, `base_2`, `base_3`, … — the first candidate for which
 *  `taken` returns false. The single source of the spawn auto-numbering scheme, shared by the
 *  manager's funnel (checked against its live + reserved slots) and `cotal spawn` (checked against
 *  the live mesh roster), so a colliding name numbers up identically whichever path spawns it.
 *
 *  `actorBound` caps a numbered candidate at {@link ACTOR_TOKEN_MAX}. Only a user-mode caller passes
 *  it, because only there is the name the actor: past the bound the exchange can never serve it, so
 *  the series ends rather than handing one out. Static and open mode key the actor on the minted
 *  nkey, so a numbered name there has no length to fit and the cap would refuse a spawn that works.
 *  The requested base is returned even when it is longer, because the name door judges a base on its
 *  own and this function only resolves collisions. Throws when every candidate that fits is taken. */
export function firstFreeName(base: string, taken: (name: string) => boolean, opts?: { actorBound?: boolean }): string {
  if (!taken(base)) return base;
  for (let n = 2; ; n++) {
    const candidate = `${base}${NUMBER_SEPARATOR}${n}`;
    if (opts?.actorBound && candidate.length > ACTOR_TOKEN_MAX)
      throw new Error(
        `no free name for ${JSON.stringify(base)} fits the ${ACTOR_TOKEN_MAX}-character actor bound: ` +
        `numbering it would name an actor the exchange refuses`,
      );
    if (!taken(candidate)) return candidate;
  }
}

/** THE agent-name rule, in one place, for every door that accepts a model- or operator-supplied
 *  name (the manager's spawn ref, identity, roster entry and persona-define; the CLI's `--name`).
 *
 *  Two constraints, and they are not the same constraint:
 *   - ALWAYS: the name becomes a `.cotal/agents/<name>.md` path and a CLI positional/flag target,
 *     so it must be a bare token without a leading `-`, never a path, and within {@link assertValidName}'s
 *     128-character transport bound in every mode.
 *   - USER MODE ONLY: the name is additionally the mesh ACTOR, so it must be one the exchange can
 *     serve: the principal grammar (no `-`) AND the 64-character rail bound. Static/open mode keys
 *     the actor on the freshly minted nkey instead of the name, so the narrow rule does not apply
 *     there and an existing `my-agent` persona keeps spawning across an upgrade.
 *
 *  The narrow half DELEGATES to {@link assertBoundedOwner}, the validator the exchange's permission
 *  rows are built through, rather than restating its alphabet or its bound. A copy of an authority's
 *  rule drifts silently, and the copy that drifts is the one on the door nobody is reading. The door
 *  and the exchange then refuse the same names, and a name the exchange can never serve is refused
 *  here, before a spawn enrolls it.
 *  Returns undefined when the name is acceptable, else the refusal to show the caller. */
export function spawnNameError(name: string, opts: { userMode: boolean }): string | undefined {
  if (!/^[A-Za-z0-9_-]+$/.test(name))
    return `unsafe name ${JSON.stringify(name)} (allowed: letters, digits, _ -)`;
  if (name.startsWith("-"))
    return `name ${JSON.stringify(name)} cannot start with "-" (choose a name that starts with a letter, digit or _)`;
  try {
    assertValidName(name);
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
  if (!opts.userMode) return undefined;
  try {
    assertBoundedOwner(name, "actor");
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    return (
      `name ${JSON.stringify(name)} cannot be a mesh identity in user mode: the name becomes this ` +
      `agent's actor token, and the exchange refuses it (${why})`
    );
  }
  return undefined;
}
