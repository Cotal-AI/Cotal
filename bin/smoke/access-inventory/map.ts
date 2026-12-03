import { relative, resolve, sep } from "node:path";
import ts from "typescript";
import { repo, sourceFile, visit } from "./sources.js";

// §15.17 first column, including the draft's Markdown punctuation.
export const inventory = {
  presence: "Presence Direct Get, watch creation and consumer info",
  registry: "Registry `STREAM.MSG.GET`, Direct Get, watch creation and consumer info",
  members: "Durable channel members, by channel or family",
  registryInfo: "Presence and registry `STREAM.INFO` by subject filter",
  chatInfo: "Chat `STREAM.INFO`",
  payloadInfo: "Event payload `STREAM.INFO`",
  events: "Own-owner and concrete event channel and payload reads",
  chat: "Channel patterns on the chat rail",
  membershipFeed: "Observer and admin channel membership feed",
  membershipReply: "Daemon's boot and single-channel membership answer",
  runs: "Manager run list, `run-status` and journal",
  taskInfo: "Role holder's task `STREAM.INFO`",
  mentions: "Mention resolution, notice, wake and copy",
  anycast: "Holder list, request status and take notice",
  describe: "Wildcard endpoint `describe`",
  seats: "Manager `ps`, `inspect` and agent-targeted commands",
  managerStatus: "Manager `status`, agent count and stop impact",
  runRead: "Host reading for a run's actor",
  policy: "Preview, explanation and refusal records (pending owner decision 9)",
} as const;

// §15.13 delivery paths and §15.18 observations, kept distinct from §15.17 read rows.
export const messages = [
  "direct send", "mention's directed copy or wake", "acting command on the principal route",
  "Manager terminal input", "Manager attachment", "trusted relay", "run turn", "correlated reply or trusted notice",
] as const;
export const observations = [
  "server answers: nested references, totals, cursors, errors and before and after results",
  "a kept channel or own-owner event pattern can reveal the refusal",
  "withdrawing a row tells its former holder the grant changed",
  "a literal post can create a previously unused channel",
  "a class refusal names the answering instance and epoch in its reply subject",
  "authenticated sender on a shared post", "positions in shared streams",
  "names in user-written text", "participation by an unidentified party in a visible run",
  "mention wakes on old clients", "contention for one broker account's resources",
  "the space owner's administrative switch counts",
] as const;

export const categories = ["grants", "commands", "fields", "delivers"] as const;
export type Category = typeof categories[number];

export interface MappingGroup {
  mapsTo: string;
  items: string[];
}

export type SourceAnchor = { file: string } & (
  { symbol: string; within?: string } |
  { guard: string; within: string } |
  { property: string; within: string }
);

export interface ManualRow {
  item: string;
  mapsTo: string;
  at: SourceAnchor[];
}

export type InventoryMap = Record<Category, MappingGroup[]>;

/** Grant destinations are shared by exact subject, while the independent reach table pins which
 * fixtures have that row. A new profile receiving an existing grant still needs a review. */
export function grantReachProblems(actual: ReadonlyMap<string, ReadonlySet<string>>, expected: Record<string, string[]>): string[] {
  const problems: string[] = [];
  for (const [subject, variants] of actual) {
    const mapped = new Set(expected[subject]);
    for (const profile of variants) if (!mapped.has(profile)) problems.push(`grant reach: ${profile}: ${subject}: missing mapping`);
  }
  for (const [subject, variants] of Object.entries(expected)) {
    if (!variants.length || new Set(variants).size !== variants.length) problems.push(`grant reach: ${subject}: empty or duplicate profile list`);
    for (const profile of variants) if (!actual.get(subject)?.has(profile)) problems.push(`grant reach: ${profile}: ${subject}: stale mapping (no such fixture grant)`);
  }
  return problems;
}

function validDestination(to: string): boolean {
  return Object.values<string>(inventory).includes(to) || messages.some((path) => to === `message: ${path}`) ||
    observations.some((observation) => to === `observation: ${observation}`) || /^none: [^\s].{4,}[^\s]$/.test(to);
}

export function mappingProblems(category: Category, census: ReadonlySet<string>, groups: MappingGroup[]): string[] {
  const problems: string[] = [];
  const mapped = new Set<string>();
  for (const { mapsTo, items } of groups) {
    if (!items.length) problems.push(`${category}: empty mapping group (${mapsTo})`);
    for (const item of items) {
      if (!validDestination(mapsTo)) problems.push(`${category}: ${item}: invalid destination ${JSON.stringify(mapsTo)}`);
      if (mapped.has(item)) problems.push(`${category}: ${item}: duplicate mapping`);
      if (!census.has(item)) problems.push(`${category}: ${item}: stale mapping (no such census item)`);
      mapped.add(item);
    }
  }
  for (const item of census)
    if (!mapped.has(item)) problems.push(`${category}: ${item}: missing mapping`);
  return problems;
}

function declarationName(node: ts.Node): string | undefined {
  if (!(ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isVariableDeclaration(node) ||
        ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node) || ts.isClassDeclaration(node) ||
        ts.isPropertyDeclaration(node))) return;
  const name = node.name;
  if (name && (ts.isIdentifier(name) || ts.isStringLiteral(name))) return name.text;
}

/** A name on an unrelated object or a route string in an allowlist is not a source anchor. */
export function hasAnchor(source: ts.SourceFile, anchor: SourceAnchor): boolean {
  const flat = (expression: string) => expression.replace(/\s+/g, " ");
  let found = false;
  visit(source, (node) => {
    if (found) return;
    if ("symbol" in anchor && declarationName(node) !== anchor.symbol) return;
    if ("guard" in anchor && (!ts.isIfStatement(node) || flat(node.expression.getText(source)) !== flat(anchor.guard))) return;
    if ("property" in anchor && (!ts.isPropertyAssignment(node) ||
        !(ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)) || node.name.text !== anchor.property)) return;
    if (!anchor.within) { found = true; return; }
    for (let parent = node.parent; parent; parent = parent.parent) {
      if (declarationName(parent) === anchor.within) { found = true; return; }
    }
  });
  return found;
}

export function anchorProblems(rows: ManualRow[]): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  const sources = new Map<string, ts.SourceFile | undefined>();
  for (const { item, mapsTo, at } of rows) {
    if (!item.trim() || seen.has(item)) problems.push(`notCarriedYet: ${item}: blank or duplicate item`);
    seen.add(item);
    if (!validDestination(mapsTo)) problems.push(`notCarriedYet: ${item}: invalid destination ${JSON.stringify(mapsTo)}`);
    if (!at.length) problems.push(`notCarriedYet: ${item}: no source anchors`);
    for (const anchor of at) {
      const { file, within } = anchor;
      const target = relative(repo, resolve(repo, file));
      if (!target || target === ".." || target.startsWith(`..${sep}`)) {
        problems.push(`notCarriedYet: ${item}: invalid anchor in ${file}`);
        continue;
      }
      if (!sources.has(file)) {
        try { sources.set(file, sourceFile(file)); }
        catch { sources.set(file, undefined); }
      }
      const source = sources.get(file);
      if (!source) {
        problems.push(`notCarriedYet: ${item}: source file ${file} is missing`);
        continue;
      }
      const mark = "symbol" in anchor ? anchor.symbol : "guard" in anchor ? anchor.guard : anchor.property;
      if (!hasAnchor(source, anchor))
        problems.push(`notCarriedYet: ${item}: ${file} no longer has ${mark}${within ? ` within ${within}` : ""}`);
    }
  }
  return problems;
}
