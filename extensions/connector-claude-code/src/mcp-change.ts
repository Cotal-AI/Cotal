/**
 * MCP changes on a Claude Code seat (SPEC 13.22, revision 17).
 *
 * Saved: the server is written to the user-scope `mcpServers` of the seat's own Claude config
 * (`$CLAUDE_CONFIG_DIR/.claude.json`, else `~/.claude.json`), the store `claude mcp add --scope user`
 * writes. Claude Code reads it when it starts, so the effect is next start. The file is rewritten
 * whole through a private temporary file and a rename, then read back. Its mode is checked
 * owner-only after the write. Claude Code has no conditional write for this file, so a same-name
 * entry is replaced only after the owner confirmed its row, and nothing claims the replacement was
 * exact.
 *
 * Session (structured seat only): Claude Code's control request `mcp_set_servers` replaces the set
 * of servers this method added earlier. The seat sends that set plus the new entry, so only servers
 * Cotal added this session change. Enable and disable are not offered: Claude Code keeps those as
 * per-project lists, not a flag on one entry.
 *
 * Claude Code expands `${VAR}` in MCP config, so a value holding `${` is refused, and a `ref` becomes
 * `${NAME}`. A stdio server has no working directory field there, so `cwd` is not offered.
 */
import { chmodSync, existsSync, lstatSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import type { McpChangeCell, McpDefinition, McpEvidence, McpSlot, McpTemplate } from "@cotal-ai/core";
import { McpRefused, type McpApplyRequest, type McpDispatcher } from "@cotal-ai/connector-core";

const SAVED = { value: "saved", effect: "next-start" } as const;
const SESSION = { value: "session", effect: "now" } as const;
const NO_TOGGLE = "Claude Code keeps enable and disable per project, so they are not offered here";
const STRICT = "This seat ignores saved MCP config (exclusive MCP), so saved servers are not offered";

/** Set to `1` in an interactive seat's env when it was launched with exclusive MCP. */
export const CLAUDE_EXCLUSIVE_MCP_ENV = "COTAL_CLAUDE_EXCLUSIVE_MCP";

/** The Claude config file the seat's user-scope servers live in. */
export function claudeConfigFile(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.CLAUDE_CONFIG_DIR?.trim() || homedir(), ".claude.json");
}

/** The Claude config shape of one definition, or a refusal when a value would be expanded. */
export function claudeServerConfig(d: McpDefinition): Record<string, unknown> {
  const slot = (s: McpSlot): string => {
    if ("ref" in s) return `\${${s.ref}}`;
    if (s.value.includes("${")) throw new McpRefused("field-unsupported");
    return s.value;
  };
  const map = (m: Record<string, McpSlot> | undefined) => m && Object.fromEntries(Object.entries(m).map(([k, v]) => [k, slot(v)]));
  const s = d.server;
  if (s.transport === "stdio") {
    if (s.cwd !== undefined) throw new McpRefused("field-unsupported");
    for (const v of [s.command, ...(s.args ?? [])]) if (v.includes("${")) throw new McpRefused("field-unsupported");
    return { type: "stdio", command: s.command, args: s.args ?? [], ...(s.env ? { env: map(s.env) } : {}) };
  }
  if (s.url.includes("${")) throw new McpRefused("field-unsupported");
  return { type: s.transport, url: s.url, ...(s.headers ? { headers: map(s.headers) } : {}) };
}

function readConfig(file: string): Record<string, unknown> {
  if (!existsSync(file)) return {};
  if (lstatSync(file).isSymbolicLink()) throw new Error("the Claude config is a link");
  const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("the Claude config is not an object");
  return parsed as Record<string, unknown>;
}

function servers(config: Record<string, unknown>): Record<string, unknown> {
  const s = config.mcpServers;
  if (s === undefined) return {};
  if (typeof s !== "object" || s === null || Array.isArray(s)) throw new Error("mcpServers is not an object");
  return s as Record<string, unknown>;
}

/** Rewrite the config with `name` set to `entry`, or removed when `entry` is undefined, and read it
 *  back. Unrelated keys keep their values. */
export function writeUserServer(file: string, name: string, entry: Record<string, unknown> | undefined, mustExist: boolean): McpEvidence {
  const config = readConfig(file);
  const current = { ...servers(config) };
  if (mustExist && !Object.hasOwn(current, name)) throw new McpRefused("not-found");
  if (entry === undefined) delete current[name];
  else current[name] = entry;
  const next = { ...config, mcpServers: current };
  const temp = join(dirname(file), `.claude.json.${randomBytes(6).toString("hex")}.tmp`);
  writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  renameSync(temp, file);
  if (process.platform !== "win32") {
    chmodSync(file, 0o600);
    if ((statSync(file).mode & 0o077) !== 0) return { durable: "unknown", live: "next-start" };
  }
  const back = servers(readConfig(file));
  const durable = entry === undefined
    ? (Object.hasOwn(back, name) ? "unknown" : "proved")
    : (JSON.stringify(back[name]) === JSON.stringify(entry) ? "proved" : "unknown");
  return { durable, live: "next-start" };
}

/** The name of an MCP row of the seat's latest view, or undefined. */
export type RowName = (resourceId: string) => string | undefined;

export interface ClaudeMcpOptions {
  /** The seat ignores saved MCP config: `--strict-mcp-config`. */
  readonly exclusive: boolean;
  /** The structured seat's control request, which offers session changes. */
  readonly ask?: (request: { subtype: string } & Record<string, unknown>) => Promise<Record<string, unknown>>;
  readonly rowName: RowName;
  /** Names the seat's live MCP set holds now. */
  readonly liveNames?: () => Promise<Set<string>>;
  readonly file?: () => string;
}

/** The MCP dispatcher of a Claude Code seat. */
export function claudeMcp(o: ClaudeMcpOptions): McpDispatcher & { added(): ReadonlySet<string> } {
  const file = o.file ?? (() => claudeConfigFile());
  const added = new Map<string, Record<string, unknown>>();
  const persistence = [...(o.ask ? [SESSION] : []), ...(o.exclusive ? [] : [SAVED])];
  const availability = persistence.length ? "enabled" as const : { locked: STRICT };
  const template = (transport: McpTemplate["transport"]): McpTemplate =>
    ({ transport, persistence, fields: { cwd: false, env: true, headers: true, ref: true }, availability });
  const toggle = (op: "enable" | "disable"): McpChangeCell => ({ op, persistence: [], availability: { locked: NO_TOGGLE } });
  const setSession = async (): Promise<McpEvidence> => {
    await o.ask!({ subtype: "mcp_set_servers", servers: Object.fromEntries(added) });
    const live = await o.liveNames?.();
    return { durable: "not-applicable", live: live ? "proved" : "unknown" };
  };
  return {
    added: () => new Set(added.keys()),
    cells: () => ({
      templates: [template("stdio"), template("http"), template("sse")],
      changes: [toggle("enable"), toggle("disable"), { op: "remove", persistence, availability }],
    }),
    async apply(r: McpApplyRequest): Promise<McpEvidence> {
      if (r.op === "enable" || r.op === "disable") throw new McpRefused("locked");
      if (r.op === "create") {
        const d = r.definition!.reveal();
        const entry = claudeServerConfig(d);
        const known = r.replace === undefined ? undefined : o.rowName(r.replace);
        if (r.replace !== undefined && known !== d.name) throw new McpRefused("stale-replace");
        if (r.persistence === "saved") {
          if (r.replace === undefined && Object.hasOwn(servers(readConfig(file())), d.name)) throw new McpRefused("exists");
          return writeUserServer(file(), d.name, entry, false);
        }
        if (r.replace === undefined && ((await o.liveNames?.())?.has(d.name) || added.has(d.name))) throw new McpRefused("exists");
        added.set(d.name, entry);
        const evidence = await setSession();
        return { ...evidence, live: (await o.liveNames?.())?.has(d.name) ? "proved" : "unknown" };
      }
      const name = o.rowName(r.resourceId!);
      if (name === undefined) throw new McpRefused("not-found");
      if (r.persistence === "saved") return writeUserServer(file(), name, undefined, true);
      if (!added.has(name)) throw new McpRefused("not-found");
      added.delete(name);
      await o.ask!({ subtype: "mcp_set_servers", servers: Object.fromEntries(added) });
      const live = await o.liveNames?.();
      return { durable: "not-applicable", live: live === undefined ? "unknown" : live.has(name) ? "unknown" : "proved" };
    },
  };
}
