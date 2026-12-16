/**
 * The native controls of an OpenCode chat the person opened themselves (SPEC 13.22, revision 11). The
 * connected plugin runs inside the person's own OpenCode server and reaches it only through the plugin
 * context OpenCode hands its `setup` (OpenCode 2.4.3 `plugin/src/promise/plugin.ts` `Context`): never
 * through the server's HTTP API, whose address and password the plugin does not have. Every row is
 * about the chat's own session or its directory.
 *
 * Reads: `sessions` (the chat's own session, then the directory's saved and archived ones,
 * `session.get` and `session.list`), `history` of the chat's own session (`session.context`, which
 * holds only the messages since the latest compaction, so the first row says so), `mcp` (`mcp.list`),
 * `extensions` with plugins and skills (`plugin.list`, `skill.list`) and `rules` (the session's own
 * permissions), each read-only and mapped as the Manager seat maps them (native-views2.ts).
 *
 * Actions: `session-rename` of the chat's own session (`session.update` with a title runs
 * `Session.rename` in the person's server, one `session.renamed` event, the write the person's own
 * client makes), and `session-archive` and `session-unarchive` of the directory's other sessions
 * (`session.update` with `archived`, one event each, a no-op when already so). The chat's own session
 * is never archived, a session OpenCode reports running is not archived, and an empty title is
 * refused here, since OpenCode would ask a model to write one.
 *
 * Not served (GAP-CONNECTOR): OpenCode has each of these natively, and the connected plugin context
 * cannot reach it, or using it beside the person's own process is not shown to be safe.
 * - `checkpoints` and `checkpoint-*`: native `GET /api/session/{id}/message` and the revert routes;
 *   the context has no paged message read and no revert.
 * - History before the latest compaction, and the history of another session: native paged
 *   `GET /api/session/{id}/message`; the context has only `session.context`.
 * - `tasks` and `task-stop`: native `GET /api/experimental/job` and its cancel; the context has neither.
 * - `settings` and `setting-set`: native `GET /api/config` and `PATCH /api/experimental/config`; the
 *   context has no config read, and a config write reloads every session through OpenCode's config watch.
 * - `accounts`, `account-sign-in` and `account-sign-out`: native `/api/credential` and the integration
 *   connect routes; the context has only `credential.activate`, and the person's credentials are theirs.
 * - `mcp-sign-in`: native integration OAuth routes (mcp-sign-in2.ts); the context has only
 *   `credential.activate`. A server that needs it shows Sign in locked with the Manager seat's reason for
 *   a placement with no private credential store, and the action is refused.
 * - `limits`: native `GET /api/experimental/usage/limits`; the context has no usage read.
 * - `mcp-enable`, `mcp-disable`, `mcp-reconnect`, `mcp-remove`, `mcp-add`: native
 *   `/api/experimental/mcp/{server}` routes; the context has only `mcp.list`, and each acts on the MCP
 *   servers every session of the person's server shares.
 * - `extension-*`: native `/api/plugin/check` and `/update`; the context has only `plugin.list`, and a
 *   plugin change reloads every session.
 * - `rule-remove`, `rule-set-effect`: `session.update` with `permissions` replaces the whole ruleset,
 *   which races a rule the person's own client adds.
 * - `session-rename` of another session: it may be open in another client of the person's server.
 *
 * Not applicable: `hooks` and `hook-*`. The kind describes user-configured hooks, and OpenCode 2.4.3
 * has none: its config schema (`schema/src/config.ts` `Config.Info`, and `config/experimental.ts`
 * `ConfigExperimental.Info`) has no hook key, the 1.x `experimental.hook` is gone, and its hooks are
 * plugin code registered at runtime (`plugin/src/promise/registration.ts` `Hooks`).
 */
import { createHmac, randomBytes } from "node:crypto";
import type { NativeActionName, NativeActionOffer, NativeKind, NativeRows } from "@cotal-ai/core";
import { NativeRefused, oneLine, type NativeActRequest, type NativeActResult, type NativeDispatcher, type NativeReadQuery } from "@cotal-ai/connector-core";
import { array, identity, nativeHeaders, object, page, time } from "./native-rows2.js";
import { historyBody } from "./native-history2.js";
import { extensions, mcpRows, rules } from "./native-views2.js";

/** The plugin context calls the connected chat's controls make, as OpenCode 2.4.3 names them. */
export interface ConnectedOpenCode {
  session: {
    get(input: { sessionID: string }): Promise<unknown>;
    list(input: { directory: string; archived: boolean; parentID: null; order: "desc"; limit: number }): Promise<unknown>;
    context(input: { sessionID: string }): Promise<readonly unknown[]>;
    update(input: { sessionID: string; title?: string; archived?: boolean }): Promise<unknown>;
  };
  mcp: { list(input: { location: { directory: string } }): Promise<unknown> };
  plugin: { list(input: { location: { directory: string } }): Promise<unknown> };
  skill: { list(input: { location: { directory: string } }): Promise<unknown> };
}

export const CONNECTED_KINDS: ReadonlySet<NativeKind> = new Set(["mcp", "extensions", "sessions", "history", "rules"]);
export const CONNECTED_ACTIONS: ReadonlySet<NativeActionName> = new Set(["session-rename", "session-archive", "session-unarchive", "mcp-sign-in"]);
/** Why an MCP server that needs browser sign-in shows Sign in locked here: the Manager seat's reason for
 *  a placement with no private credential store (native2.ts `PRIVATE_STORE_REQUIRED`). */
const SIGN_IN_LOCKED = "needs a private credential store, which this placement does not provide";
/** How many of the directory's other sessions are listed, newest first, in each of saved and archived. */
const LISTED = 50;
const TITLE = /^[^\p{C}\u2028\u2029]{1,120}$/u;
/** The first history row when the read starts at a compaction: earlier messages are not readable here. */
const COMPACTED = "Earlier messages were compacted. Only the messages since the latest compaction are shown.";

type SessionRecord = { nativeId: string; archived: boolean; busy: boolean; own: boolean };

/** The native dispatcher for the connected chat `session`, whose directory is `directory`. */
export function connectedOpenCodeNative(oc: ConnectedOpenCode, session: string, directory: string): NativeDispatcher {
  const header = nativeHeaders();
  const key = randomBytes(32);
  const idOf = (native: string) => createHmac("sha256", key).update(native).digest("base64url").slice(0, 32);
  const listed = new Map<string, SessionRecord>();
  const location = { location: { directory } };

  const sessionRows = async (): Promise<NativeRows["sessions"][]> => {
    const own = record(await oc.session.get({ sessionID: session }), directory);
    if (own.nativeId !== session) throw new Error("OpenCode did not confirm the chat's session");
    const others = [
      ...array(object(await oc.session.list({ directory, archived: false, parentID: null, order: "desc", limit: LISTED })).data),
      ...array(object(await oc.session.list({ directory, archived: true, parentID: null, order: "desc", limit: LISTED })).data),
    ].map((raw) => record(raw, directory)).filter((r) => r.nativeId !== session);
    listed.clear();
    const rows: NativeRows["sessions"][] = [];
    for (const [r, isOwn] of [[own.raw, true] as const, ...others.map((o) => [o.raw, false] as const)]) {
      const id = idOf(r.nativeId);
      listed.set(id, { nativeId: r.nativeId, archived: r.archived, busy: r.busy, own: isOwn });
      rows.push({
        id, title: r.title, scope: "session", state: r.archived ? "archived" : r.busy ? "active" : "saved",
        ...(isOwn ? { current: true as const } : {}), ...(r.updatedAt ? { updatedAt: r.updatedAt } : {}),
        actions: [offer(isOwn, r.archived, r.busy)],
      });
    }
    return rows;
  };

  const historyRows = async (q: NativeReadQuery): Promise<NativeRows["history"][]> => {
    const own = [...listed.entries()].find(([, r]) => r.own);
    if (!own || q.resourceId !== own[0]) throw new Error("only the chat's own session's history is read here");
    if (record(await oc.session.get({ sessionID: session }), directory).raw.busy) throw new Error("OpenCode cannot snapshot a running session's history");
    const messages = [...(await oc.session.context({ sessionID: session }))].map(object);
    messages.sort((a, b) => (String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0));
    const rows: NativeRows["history"][] = [];
    if (messages[0]?.type === "compaction") rows.push({ ...header("history", JSON.stringify([session, "compacted"]), "Compacted", "session"), role: "system", text: COMPACTED });
    for (const m of messages) {
      const role = m.type === "user" ? "user" : m.type === "assistant" ? "assistant" : undefined;
      if (!role) continue;
      const text = historyBody(m, role);
      if (!text) continue;
      const at = time(object(m.time).created);
      rows.push({ ...header("history", JSON.stringify([session, identity(m.id)]), role === "user" ? "User message" : "Assistant message", "session"),
        role, ...text, ...(at === undefined ? {} : { at }) });
    }
    return rows;
  };

  return {
    kinds: CONNECTED_KINDS,
    actions: CONNECTED_ACTIONS,
    async read(q) {
      switch (q.kind) {
        case "sessions": return page(await sessionRows(), q);
        case "history": return page(await historyRows(q), q);
        // Rows offer no write; Sign in shows locked on a server that needs it, as on a Manager seat with no private store.
        case "mcp": return page(mcpRows(header, await oc.mcp.list(location), true, false, SIGN_IN_LOCKED).map((row) => ({ ...row, actions: row.actions.filter((a) => a.action === "mcp-sign-in") })), q);
        case "extensions": {
          const [plugins, skills] = await Promise.all([oc.plugin.list(location), oc.skill.list(location)]);
          return page(extensions(header, plugins, skills), q);
        }
        case "rules": return page(rules(header, object(await oc.session.get({ sessionID: session }))), q);
        default: throw new Error("OpenCode does not serve this native view for a connected chat");
      }
    },
    async act(req: NativeActRequest): Promise<NativeActResult> {
      if (req.action === "mcp-sign-in") throw new NativeRefused("OpenCode MCP sign-in is locked.");
      const row = listed.get(req.resourceId);
      if (!row) throw new NativeRefused("the session is not one this chat listed", "not-found");
      if (req.action === "session-rename") {
        if (!row.own) throw new NativeRefused("only this chat's own session is renamed", "failed-precondition");
        const title = req.args.title;
        if (typeof title !== "string" || !title.trim() || !TITLE.test(title)) throw new NativeRefused("The title must be a non-empty single line.", "bad-request");
        await oc.session.update({ sessionID: row.nativeId, title });
        return { status: "applied" };
      }
      if (row.own) throw new NativeRefused("this chat's own session is not archived", "failed-precondition");
      const archive = req.action === "session-archive";
      const now = record(await oc.session.get({ sessionID: row.nativeId }), directory);
      if (now.raw.archived === archive) throw new NativeRefused(archive ? "the session is already archived" : "the session is not archived", "failed-precondition");
      if (archive && now.raw.busy) throw new NativeRefused("OpenCode reports the session running", "failed-precondition");
      await oc.session.update({ sessionID: row.nativeId, archived: archive });
      return { status: "applied" };
    },
  };
}

/** The one action a session row offers: rename for the chat's own, unarchive for an archived one,
 *  archive for another, locked while OpenCode reports it running. */
function offer(own: boolean, archived: boolean, busy: boolean): NativeActionOffer {
  if (own) return { action: "session-rename", availability: "enabled" };
  if (archived) return { action: "session-unarchive", availability: "enabled" };
  return busy ? { action: "session-archive", availability: "locked", reason: "OpenCode reports the session running" } : { action: "session-archive", availability: "enabled" };
}

/** One session as OpenCode answered it, checked to be in `directory`. */
function record(value: unknown, directory: string) {
  const s = object(value);
  const nativeId = identity(s.id);
  if (object(s.location).directory !== directory) throw new Error("OpenCode returned a session outside the chat's directory");
  const clock = object(s.time);
  const busy = typeof clock.busy === "number" && (typeof clock.idle !== "number" || clock.busy > clock.idle);
  const archived = time(clock.archived) !== undefined;
  const updatedAt = time(clock.updated);
  const title = typeof s.title === "string" ? oneLine(s.title.replace(/\p{C}+/gu, " "), 120) : "";
  return { nativeId, raw: { nativeId, archived, busy, title: title || "Session", ...(updatedAt ? { updatedAt } : {}) } };
}
