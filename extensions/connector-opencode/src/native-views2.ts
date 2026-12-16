/**
 * Row mappers shared by the Manager seat's dispatcher (native2.ts) and a person-connected chat's
 * (native-connected2.ts): the same OpenCode answer shows as the same rows on both placements.
 */
import type { NativeRows } from "@cotal-ai/core";
import { oneLine } from "@cotal-ai/connector-core";
import { mcpOffers, mcpRecords } from "./native-writes2.js";
import { array, byTitle, identity, object, safeName, type NativeHeader } from "./native-rows2.js";

type Header = (kind: keyof NativeRows, key: string, title: string, scope: NativeRows[keyof NativeRows]["scope"]) => NativeHeader;

const PLAIN_LABEL = /^[\p{L}\p{N}][\p{L}\p{M}\p{N} ._-]{0,119}$/u;

export function mcpRowKey(name: string, integration: string | undefined) {
  return integration ? JSON.stringify([name, integration]) : name;
}

/** `signIn`: `offered` where the connector carries out MCP sign-in once it may (a Manager seat, which
 *  shows it locked until then), `omitted` where it never does, since SPEC 13.22 leaves out an action
 *  the connector does not carry out rather than offering it locked. */
export function mcpRows(header: Header, value: unknown, writable: boolean, credentialsOwned: boolean, credentialRefusal: string | undefined, signIn: "offered" | "omitted" = "offered"): NativeRows["mcp"][] {
  return mcpRecords(value).map(({ name, status, title, integration }): NativeRows["mcp"] => {
    const row = header("mcp", mcpRowKey(name, integration), safeName(name) ?? "MCP server", "profile");
    const connection = mcpState(status);
    const description = connection === "connected" && typeof title === "string" && title !== row.title && PLAIN_LABEL.test(title) ? title : undefined;
    const offers = writable ? mcpOffers(status, integration !== undefined && (credentialsOwned || credentialRefusal !== undefined)) : [];
    const locked = credentialRefusal ? offers.map((offer) => offer.action === "mcp-sign-in"
      ? { action: offer.action, availability: "locked" as const, reason: credentialRefusal } : offer) : offers;
    const actions = signIn === "omitted" ? locked.filter((offer) => offer.action !== "mcp-sign-in") : locked;
    return { ...row, actions, origin: "configured", transport: "other", connection, ...(description && { description }) };
  }).sort(byTitle);
}

function mcpState(value: unknown): NativeRows["mcp"]["connection"] {
  switch (value) {
    case "connected": case "disabled": case "failed": case "disconnected": return value;
    case "pending": case "connecting": return "connecting";
    case "needs_auth": case "needs-auth": return "needs-auth";
    default: return "unknown";
  }
}

const SKILL_ADDRESS_SYNTAX = /[/\\@]|\b[A-Za-z][A-Za-z0-9+.-]*:\S/u;

export function extensions(header: Header, plugins: unknown, skills: unknown): NativeRows["extensions"][] {
  const skillRows = array(object(skills).data).map((value): NativeRows["extensions"] => {
    const { id, name, path, description } = object(value);
    const key = identity(id);
    const title = typeof name === "string" && PLAIN_LABEL.test(name) ? name : safeName(key) ?? "Skill";
    const summary = typeof description === "string" && !SKILL_ADDRESS_SYNTAX.test(description)
      ? oneLine(description.replace(/\p{C}+/gu, " "), 240) : "";
    // Identify bundled skills by their native registration coordinates.
    const builtin = (key === "opencode" || key === "report" || key === "browser") && path === `skill://${key}/SKILL.md`;
    return { ...header("extensions", `skill:${key}`, title, builtin ? "managed" : "project"), category: "skill",
      ...(builtin && { origin: "builtin" }), ...(summary && { description: summary }) };
  });
  const runtime = array(object(plugins).data).map((value): NativeRows["extensions"] => {
    const { id, state, source } = object(value);
    const origin = object(source);
    const key = identity(id ?? origin.target ?? origin.path ?? origin.type);
    const status = object(state).status;
    if (status !== "active" && status !== "failed") throw new Error("OpenCode returned an invalid plugin state");
    const version = typeof origin.version === "string" && origin.version.length <= 80 && /^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(origin.version) ? origin.version : undefined;
    const scope = origin.type === "builtin" ? "managed" : origin.type === "local" ? "project" : "profile";
    return {
      ...header("extensions", `plugin:${key}`, safeName(id) ?? "Plugin", scope), category: "plugin",
      origin: origin.type === "builtin" ? "builtin" : "installed",
      ...(status === "active" ? { enabled: true } : { description: "Failed to load" }), ...(version && { version }),
    };
  });
  return [...runtime, ...skillRows].sort(byTitle);
}

export function rules(header: Header, session: Record<string, unknown>): NativeRows["rules"][] {
  if (session.permissions === undefined) return [];
  return array(session.permissions).map((raw, index): NativeRows["rules"] => {
    const rule = object(raw);
    const action = identity(rule.action);
    const resource = identity(rule.resource);
    const effect = rule.effect;
    if (effect !== "allow" && effect !== "ask" && effect !== "deny") throw new Error("OpenCode returned an invalid permission effect");
    const subject = safeName(action, 80) ?? "Permission rule";
    return { ...header("rules", JSON.stringify([session.id, action, resource, effect, index]), subject, "session"), effect, subject, editable: false };
  }).sort(byTitle);
}

