import nodeAssert from "node:assert/strict";
import { countedAssert, emitSentinel } from "@cotal-ai/smoke-kit";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { assertSmokeProofCoverage } from "./presence-render-proofs.js";
const counted = countedAssert(nodeAssert);
const assert: typeof nodeAssert = counted.assert;
const cells = counted.cells;

type Classification = "honest-text" | "presence-only-glyph/count" | "command-ack" | "non-render/control";
type CandidateKind = "status-token" | "derived-output" | "indexed-map" | "renderer-call";
type Entry = {
  path: string;
  kind: CandidateKind;
  anchor: string;
  class: Classification;
  rationale?: string;
  proof?: { path: string; anchor: string };
};
type Renderer = { name: string; path: string; anchor: string; rationale: string };
type Manifest = {
  expected: Record<"total" | Classification, number>;
  renderers: Renderer[];
  classRationales: Partial<Record<Classification, string>>;
  entries: Entry[];
};
type Candidate = { path: string; kind: CandidateKind; anchor: string };

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const self = fileURLToPath(import.meta.url);
const manifestPath = join(dirname(self), "fixtures", "presence-render-sinks.json");
const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Manifest;
const renderRoots = [
  join(root, "packages/core/src/resolve.ts"),
  join(root, "extensions/connector-core/src"),
  join(root, "implementations/cli/src"),
  join(root, "packages/workspace/src/view"),
  join(root, "packages/workspace/src/control"),
  join(root, "packages/workspace/src/chat"),
  join(root, "packages/workspace/src/attach"),
  join(root, "implementations/web/src"),
  join(root, "implementations/web/client/src"),
  join(root, "implementations/tui/src"),
];
const skipDirs = new Set(["dist", "smoke", "test", "tests", "fixtures", "node_modules"]);
const sourceExt = /\.(?:ts|tsx|js|mjs|mts)$/;
const typeFile = "packages/core/src/types.ts";
const statusUnion = readFileSync(join(root, typeFile), "utf8").match(/export type PresenceStatus\s*=([^;]+);/)?.[1];
assert.ok(statusUnion, `${typeFile}: missing PresenceStatus`);
const statuses = [...statusUnion.matchAll(/"([a-z]+)"/g)].map((match) => match[1]);
assert.ok(statuses.length > 0, `${typeFile}: empty PresenceStatus`);
const statusTokens = new Set(statuses);

function checkStatusLists(): void {
  const expected = [...statuses].sort();
  const ticks = /`([a-z]+)`/g;
  const lists: [string, RegExp, RegExp][] = [
    ["SPEC.md", /\| `status` \| `PresenceStatus` \| MUST \| ([^|\n]+) \|/, ticks],
    ["docs/presence-and-delivery.mdx", /The state reports whether the peer is ([^.]+)\./, ticks],
    ["docs/embedding-endpoints.mdx", /and `status` is one of ([^.]+)\./, ticks],
    ["docs/mesh-view.mdx", /in the order ([^\n]+), then by name/, /\b(?!and\b)([a-z]+)\b/g],
    ["docs/mesh-view.mdx", /counts: \{([^}\n]+)\}/, /\b([a-z]+): number/g],
    ["docs/mesh-view.mdx", /The glyphs are ([^\n]+)/, /\bfor ([a-z]+)/g],
    ["docs/what-is-cotal.mdx", /and see whether it is ([^.]+)\./, ticks],
    ["docs/cli-agent-control.mdx", /from the roster \(([^,\n]+)/, /`(?:mesh )?([a-z]+)`/g],
    ["examples/01-lateral-coordination/README.md", /and live state\s*\(([^)]+)\)/, ticks],
  ];
  for (const [path, anchor, tokens] of lists) {
    const list = readFileSync(join(root, path), "utf8").match(anchor)?.[1];
    assert.ok(list, `${path}: missing status list (${anchor})`);
    const values = [...list.matchAll(tokens)].map((match) => match[1]);
    assert.deepEqual(values.sort(), expected, `${path}: status values differ from PresenceStatus (${anchor})`);
  }
  const schema = "spec/cotal.schema.json";
  const values = JSON.parse(readFileSync(join(root, schema), "utf8")).definitions.PresenceStatus.enum as string[];
  assert.deepEqual([...values].sort(), expected, `${schema}: status values differ from PresenceStatus`);
}
const probeDir = join(root, "implementations/cli/src/commands");
const webProbeDir = join(root, "implementations/web/src");
// A probe is [id, fileName, expectedKind, source, dir?]. expectedKind "none" marks a negative
// probe: an exemption whose tainted argument must NOT become a candidate anywhere in the file.
const PROBES = [
  ["direct-interpolation", "direct-interpolation.ts", "derived-output", 'export const probe = (p: any) => `${p.status}`;\n'],
  ["status-word", "status-word.ts", "indexed-map", 'const STATUS: any = {}; export const probe = (p: any) => STATUS[p.status].word;\n'],
  ["helper-call", "helper-call.ts", "renderer-call", 'const statusBadge = (x: any) => x; export const probe = (p: any) => statusBadge(p.status);\n'],
  ["literal-branch", "literal-branch.ts", "status-token", 'export const probe = (mesh: string) => mesh === "working" ? "working" : mesh;\n'],
  ["table-map", "table-map.ts", "indexed-map", 'const label: any = { working: "working", waiting: "waiting", idle: "idle" }; export const probe = (p: any, el: any) => { el.textContent = label[p.status]; };\n'],
  ["alias-jsx", "alias-jsx.tsx", "derived-output", 'export const probe = (p: any) => { const state = p.status; return <span>{state}</span>; };\n'],
  ["web-set-attribute", "web-probe-set-attribute.ts", "derived-output", 'export const probe = (p: any, el: any) => { el.setAttribute("data-status", p.status); };\n', webProbeDir],
  ["web-insert-adjacent-text", "web-probe-insert-adjacent-text.ts", "derived-output", 'export const probe = (p: any, el: any) => { el.insertAdjacentText("beforeend", p.status); };\n', webProbeDir],
  ["web-dataset-assignment", "web-probe-dataset-assignment.ts", "derived-output", 'export const probe = (p: any, el: any) => { el.dataset.status = p.status; };\n', webProbeDir],
  ["web-style-property", "web-probe-style-property.ts", "derived-output", 'export const probe = (p: any, el: any) => { el.style.setProperty("--peer-status", p.status); };\n', webProbeDir],
  ["negative-has", "negative-has.ts", "none", 'export const probe = (p: any, set: Set<string>) => set.has(p.status);\n'],
  ["negative-includes", "negative-includes.ts", "none", 'export const probe = (p: any, words: string[]) => words.includes(p.status);\n'],
  ["negative-starts-with", "negative-starts-with.ts", "none", 'export const probe = (p: any, label: string) => label.startsWith(p.status);\n'],
  ["negative-ends-with", "negative-ends-with.ts", "none", 'export const probe = (p: any, label: string) => label.endsWith(p.status);\n'],
  ["negative-at", "negative-at.ts", "none", 'export const probe = (p: any, words: string[]) => words.at(p.status);\n'],
  ["negative-index-of", "negative-index-of.ts", "none", 'export const probe = (p: any, words: string[]) => words.indexOf(p.status);\n'],
] as const;

/** Honest boundary: this is broad finite-syntax enumeration, not arbitrary semantic dataflow. A
 * tainted value flowing into any call argument or any assignment whose left side is a member
 * expression is a candidate unless one of the named call exemptions above applies, and each
 * exemption has a negative probe in PROBES. The scanner does not decide that a shape is not a
 * render; classification lives in the checked manifest. */
function* shippedSources(path: string): Generator<string> {
  const stat = statSync(path);
  if (stat.isFile()) {
    if (sourceExt.test(path) && !/\.generated\./.test(path) && !/\.d\.ts$/.test(path)) yield path;
    return;
  }
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    if (entry.name.startsWith(".") || skipDirs.has(entry.name)) continue;
    const child = join(path, entry.name);
    if (entry.isDirectory()) yield* shippedSources(child);
    else if (sourceExt.test(entry.name) && !/\.generated\./.test(entry.name) && !/\.d\.ts$/.test(entry.name) && statSync(child).size < 2_000_000) yield child;
  }
}

function scriptKind(path: string): ts.ScriptKind {
  return /\.(tsx|jsx)$/.test(path) ? ts.ScriptKind.TSX : /\.(js|mjs)$/.test(path) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
}

function uniqueNodeAnchor(body: string, node: ts.Node): string {
  let before = 0, after = 0;
  for (let attempt = 0; attempt < 30; attempt++) {
    const start = Math.max(0, node.getStart() - before);
    const end = Math.min(body.length, node.getEnd() + after);
    const anchor = body.slice(start, end);
    if (body.split(anchor).length - 1 === 1) return anchor;
    before += 24;
    after += 24;
  }
  throw new Error(`candidate cannot be given a unique stable anchor near ${node.getText().slice(0, 80)}`);
}

const unwrap = (node: ts.Expression): ts.Expression => {
  let current = node;
  while (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isTypeAssertionExpression(current) || ts.isNonNullExpression(current) || ts.isSatisfiesExpression(current))
    current = current.expression;
  return current;
};

function directStatusSource(expr: ts.Expression): boolean {
  const node = unwrap(expr);
  if (ts.isIdentifier(node)) return node.text === "status" || node.text === "mesh";
  if (ts.isPropertyAccessExpression(node)) return node.name.text === "status" || node.name.text === "mesh";
  if (ts.isElementAccessExpression(node) && node.argumentExpression && ts.isStringLiteralLike(node.argumentExpression))
    return node.argumentExpression.text === "status" || node.argumentExpression.text === "mesh";
  return false;
}

function expressionUsesTaint(expr: ts.Expression, tainted: Set<string>): boolean {
  let found = false;
  const visit = (node: ts.Node): void => {
    if (found) return;
    if (ts.isExpression(node) && directStatusSource(node)) { found = true; return; }
    if (ts.isIdentifier(node) && tainted.has(node.text)) { found = true; return; }
    ts.forEachChild(node, visit);
  };
  visit(expr);
  return found;
}

function bindingNames(name: ts.BindingName, statusOnly = false): string[] {
  if (ts.isIdentifier(name)) return statusOnly || name.text === "status" || name.text === "mesh" ? [name.text] : [];
  const out: string[] = [];
  for (const element of name.elements) {
    if (ts.isOmittedExpression(element)) continue;
    const property = element.propertyName && (ts.isIdentifier(element.propertyName) || ts.isStringLiteralLike(element.propertyName))
      ? element.propertyName.text : undefined;
    out.push(...bindingNames(element.name, statusOnly || property === "status" || property === "mesh"));
  }
  return out;
}

function taintedNames(scope: ts.Node): Set<string> {
  const tainted = new Set(["status", "mesh"]);
  let changed = true;
  while (changed) {
    changed = false;
    const visit = (node: ts.Node): void => {
      if (node !== scope && ts.isFunctionLike(node)) return;
      if (ts.isVariableDeclaration(node) && node.initializer && expressionUsesTaint(node.initializer, tainted)) {
        for (const name of bindingNames(node.name, true)) if (!tainted.has(name)) { tainted.add(name); changed = true; }
      }
      if (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name)) {
        for (const name of bindingNames(node.name)) if (!tainted.has(name)) { tainted.add(name); changed = true; }
      }
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(node.left) && expressionUsesTaint(node.right, tainted) && !tainted.has(node.left.text)) {
        tainted.add(node.left.text); changed = true;
      }
      ts.forEachChild(node, visit);
    };
    visit(scope);
  }
  return tainted;
}

function calleeName(expr: ts.LeftHandSideExpression): string | undefined {
  const node = unwrap(expr as ts.Expression);
  if (ts.isIdentifier(node)) return node.text;
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  return undefined;
}

/** Exemptions from call-argument candidacy, each with a negative probe in PROBES. A call whose
 * tainted argument is exempt here is provably not a render sink; everything else that receives a
 * tainted argument is a candidate, whatever its callee name. */
const exemptCalls = new Set([
  "has", // .has(x) evaluates to a boolean membership test; it renders nothing
  "includes", // .includes(x) is a boolean substring/element test; it renders nothing
  "startsWith", // .startsWith(x) is a boolean prefix test; it renders nothing
  "endsWith", // .endsWith(x) is a boolean suffix test; it renders nothing
  "at", // .at(x) indexes a sequence; the result is data access, not a render
  "indexOf", // .indexOf(x) yields a number for comparison; it renders nothing
]);
const rendererNames = new Set(manifest.renderers.map((renderer) => renderer.name));

function collectCandidates(file: string): Candidate[] {
  const body = readFileSync(file, "utf8");
  const source = ts.createSourceFile(file, body, ts.ScriptTarget.Latest, true, scriptKind(file));
  const path = relative(root, file).split("\\").join("/");
  const out: Candidate[] = [];
  const seen = new Set<string>();
  const add = (kind: CandidateKind, node: ts.Node): void => {
    const anchor = uniqueNodeAnchor(body, node);
    const key = `${kind}\u0000${anchor}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ path, kind, anchor });
  };

  const scopes: ts.Node[] = [source];
  const findScopes = (node: ts.Node): void => {
    if (ts.isFunctionLike(node)) scopes.push(node);
    ts.forEachChild(node, findScopes);
  };
  ts.forEachChild(source, findScopes);

  const owner = new Map<ts.Node, ts.Node>();
  const markOwner = (node: ts.Node, scope: ts.Node): void => {
    owner.set(node, scope);
    ts.forEachChild(node, (child) => markOwner(child, child !== node && ts.isFunctionLike(child) ? child : scope));
  };
  markOwner(source, source);
  const taintByScope = new Map(scopes.map((scope) => [scope, taintedNames(scope)]));
  const usesTaint = (expr: ts.Expression): boolean => expressionUsesTaint(expr, taintByScope.get(owner.get(expr) ?? source) ?? new Set());

  const containsIndexedStatusMap = (expr: ts.Expression): boolean => {
    let found = false;
    const inspect = (node: ts.Node): void => {
      if (found) return;
      if (ts.isElementAccessExpression(node) && node.argumentExpression && usesTaint(node.argumentExpression)) {
        found = true;
        return;
      }
      ts.forEachChild(node, inspect);
    };
    inspect(expr);
    return found;
  };
  const directlyTainted = (expr: ts.Expression): boolean => {
    const node = unwrap(expr);
    return directStatusSource(node) || (ts.isIdentifier(node) && (taintByScope.get(owner.get(node) ?? source) ?? new Set()).has(node.text));
  };
  const registeredRendererCall = (node: ts.CallExpression): boolean => {
    const name = calleeName(node.expression);
    return Boolean(name && rendererNames.has(name));
  };

  const visit = (node: ts.Node): void => {
    if ((ts.isStringLiteralLike(node) || ts.isNoSubstitutionTemplateLiteral(node)) && statusTokens.has(node.text)) add("status-token", node);

    if (ts.isElementAccessExpression(node) && node.argumentExpression && usesTaint(node.argumentExpression)) {
      const map = unwrap(node.expression);
      const statusTable = ts.isIdentifier(map) && map.text === "STATUS";
      if (statusTable) add("indexed-map", node);
      if (!statusTable) add("indexed-map", node);
    }

    if (ts.isCallExpression(node)) {
      const name = calleeName(node.expression);
      if (registeredRendererCall(node)) add("renderer-call", node);
      else if (node.arguments.some((arg) => directlyTainted(arg)) && !(name && exemptCalls.has(name))) add("derived-output", node);
    }

    if (ts.isTemplateExpression(node) && node.templateSpans.some((span) => usesTaint(span.expression) && !containsIndexedStatusMap(span.expression))) add("derived-output", node);
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken && (!node.parent || !ts.isBinaryExpression(node.parent) || node.parent.operatorToken.kind !== ts.SyntaxKind.PlusToken) && !containsIndexedStatusMap(node) && (usesTaint(node.left) || usesTaint(node.right))) add("derived-output", node);
    if (ts.isJsxExpression(node) && node.expression && usesTaint(node.expression) && !containsIndexedStatusMap(node.expression)) add("derived-output", node);
    if (ts.isJsxAttribute(node) && node.initializer && ts.isJsxExpression(node.initializer) && node.initializer.expression && usesTaint(node.initializer.expression) && !containsIndexedStatusMap(node.initializer.expression)) add("derived-output", node);
    if (ts.isReturnStatement(node) && node.expression && directlyTainted(node.expression)) add("derived-output", node);
    if (ts.isBinaryExpression(node) && (node.operatorToken.kind === ts.SyntaxKind.EqualsToken || node.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken) && (ts.isPropertyAccessExpression(node.left) || ts.isElementAccessExpression(node.left)) && usesTaint(node.right) && !containsIndexedStatusMap(node.right)) add("derived-output", node);

    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}

// Child spawns get a COTAL_-stripped copy of the ambient env: whatever runs this suite may be a
// managed agent session, and spreading its environment would hand the probe child a live credential
// and a live broker URL (bin/smoke/suite-ambient-env.smoke.ts). The children read only their own
// COTAL_PRESENCE_RENDER_* controls, set explicitly per spawn.
const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
for (const key of Object.keys(cleanEnv)) if (key.startsWith("COTAL_")) delete cleanEnv[key];

const selectedProbe = process.env.COTAL_PRESENCE_RENDER_PROBE_CASE;
if (selectedProbe) {
  const probe = PROBES.find(([id]) => id === selectedProbe);
  assert.ok(probe, `unknown presence-render probe case: ${selectedProbe}`);
  const [, name, expectedKind, source, dir] = probe;
  const probeRoot = mkdtempSync(join(dir ?? probeDir, "presence-render-probe-"));
  const path = join(probeRoot, name);
  const rel = relative(root, path).split("\\").join("/");
  try {
    writeFileSync(path, source, { flag: "wx" });
    const scan = spawnSync("pnpm", ["exec", "tsx", self], {
      cwd: root,
      env: { ...cleanEnv, COTAL_PRESENCE_RENDER_PROBE_CASE: "", COTAL_PRESENCE_RENDER_SINGLE_PROBE: rel, COTAL_PRESENCE_RENDER_EXPECT_KIND: expectedKind },
      encoding: "utf8",
      timeout: 120_000,
    });
    const output = `${scan.stdout ?? ""}${scan.stderr ?? ""}`;
    assert.equal(scan.status, 0, output);
  } finally {
    rmSync(probeRoot, { recursive: true, force: true });
  }
  console.log(`presence-render probe case passed: ${selectedProbe}`);
  emitSentinel({ passed: cells(), failed: 0 });
  process.exit(0);
}

const probeOnly = process.env.COTAL_PRESENCE_RENDER_SINGLE_PROBE;
const probeKind = process.env.COTAL_PRESENCE_RENDER_EXPECT_KIND as CandidateKind | "none" | undefined;
if (!probeOnly) checkStatusLists();
const activeRenderRoots = probeOnly ? [join(root, probeOnly)] : renderRoots;
const candidates = activeRenderRoots.flatMap((path) => [...shippedSources(path)]).flatMap(collectCandidates);
if (probeOnly) {
  if (probeKind === "none") {
    assert.equal(candidates.length, 0, `negative presence-render probe produced a candidate; its exemption is not honoured: ${probeOnly}: ${JSON.stringify(candidates)}`);
    process.exit(0);
  }
  assert.ok(candidates.some((candidate) => candidate.kind === probeKind), `AST probe scanner missed ${probeKind} in shipped presence renderer: ${probeOnly}`);
  process.exit(0);
}
if (process.env.COTAL_DUMP_PRESENCE_RENDER_CANDIDATES === "1") {
  process.stdout.write(JSON.stringify(candidates, null, 2) + "\n");
  process.exit(0);
}
const candidateKey = (candidate: Candidate): string => `${candidate.path}\u0000${candidate.kind}\u0000${candidate.anchor}`;
const candidateKeys = new Set(candidates.map(candidateKey));
assert.equal(candidateKeys.size, candidates.length, "AST census produced a duplicate path+kind+anchor candidate");
assert.ok(candidates.length > 0, "presence render census found no shipped-source candidates; the scanner is broken");

for (const renderer of manifest.renderers) {
  assert.ok(renderer.rationale.trim().length >= 12, `renderer rationale is missing or too short: ${renderer.name}`);
  const body = readFileSync(join(root, renderer.path), "utf8");
  assert.equal(body.split(renderer.anchor).length - 1, 1, `renderer declaration anchor must exist exactly once: ${renderer.path}: ${renderer.anchor}`);
  const uses = candidates.filter((candidate) => candidate.kind === "renderer-call" && new RegExp(`\\b${renderer.name}\\s*\\(`).test(candidate.anchor));
  assert.ok(uses.length > 0, `renderer declaration has no scanned call sites: ${renderer.name}`);
}

const sharedStatusBadgeAnchor = 'return c.green(`${mark("●")}working · progress unknown`);';
const connectorHonestStatusAnchor = 'status === "working" ? "working · progress unknown" : status;';
const connectorRosterProgressAnchor = 'const progress = p.status === "working" ? `working${condition} · progress unknown` : `${p.status}${condition}`;';
const inkDetailStatusAnchor = '<Text color={s.color}>{s.dot + " " + s.word + (status === "working" ? " · progress unknown" : "")}</Text>';
const inkRosterProgressAnchor = 'return "progress unknown";';
const tuiOverviewStatusAnchor = '{ label: "status", value: `${STATUS[p.status].mark} ${STATUS[p.status].word}${p.status === "working" ? " · progress unknown" : ""}` },';
const proofAnchors = new Map<string, string>([
  ["extensions/connector-core/src/orientation.ts", connectorHonestStatusAnchor],
  ["extensions/connector-core/src/tool-specs.ts", connectorRosterProgressAnchor],
  ["implementations/cli/src/ui.ts", sharedStatusBadgeAnchor],
  ["implementations/cli/src/console/ui/Detail.tsx", inkDetailStatusAnchor],
  ["implementations/cli/src/console/ui/Roster.tsx", inkRosterProgressAnchor],
  ["implementations/tui/src/screen.ts", tuiOverviewStatusAnchor],
]);

// Entries with the same exclusion mechanics inherit their class reason. An exception
// supplies its own reason instead. Repeated wording is allowed and has no count limit.
function exclusionRationale(entry: Pick<Entry, "class" | "rationale">, defaults: Manifest["classRationales"]): string {
  const rationale = entry.rationale ?? defaults[entry.class];
  assert.ok(typeof rationale === "string" && rationale.trim().length >= 12, `manifest rationale is missing or too short for ${entry.class}`);
  return rationale;
}
const sharedReason = "Status routing does not assert human work progress.";
assert.equal(exclusionRationale({ class: "non-render/control" }, { "non-render/control": sharedReason }), sharedReason);
assert.equal(exclusionRationale({ class: "non-render/control", rationale: "HTTP response status is not peer progress." }, { "non-render/control": sharedReason }), "HTTP response status is not peer progress.");
assert.throws(() => exclusionRationale({ class: "non-render/control" }, {}), /rationale is missing or too short/);
assert.throws(() => exclusionRationale({ class: "non-render/control", rationale: " " }, { "non-render/control": sharedReason }), /rationale is missing or too short/);
assert.throws(() => exclusionRationale({ class: "non-render/control" }, { "non-render/control": "short" }), /rationale is missing or too short/);
for (const [classification, rationale] of Object.entries(manifest.classRationales)) {
  assert.ok(Object.hasOwn(manifest.expected, classification) && classification !== "total", `unknown rationale class: ${classification}`);
  exclusionRationale({ class: classification as Classification, rationale }, {});
}

const entryKeys = new Set<string>();
const counts: Record<Classification, number> = { "honest-text": 0, "presence-only-glyph/count": 0, "command-ack": 0, "non-render/control": 0 };
for (const entry of manifest.entries) {
  exclusionRationale(entry, manifest.classRationales);
  const key = candidateKey(entry);
  assert.ok(!entryKeys.has(key), `manifest duplicates candidate ${entry.path}: ${entry.anchor}`);
  entryKeys.add(key);
  const body = readFileSync(join(root, entry.path), "utf8");
  const anchorCount = body.split(entry.anchor).length - 1;
  assert.equal(anchorCount, 1, `manifest anchor must exist exactly once in ${entry.path} but occurs ${anchorCount} time(s) (an anchor that is a substring of another entry's anchor, or that a source change duplicated, reads above 1; narrow it to the minimal span unique to its site): ${entry.anchor}`);
  assert.ok(candidateKeys.has(key), `manifest entry is stale or no longer an AST census candidate: ${entry.path}: ${entry.anchor}`);
  counts[entry.class]++;
  if (entry.class === "honest-text") {
    assert.ok(entry.proof, `honest-text entry lacks output/shared-renderer proof: ${entry.path}: ${entry.anchor}`);
    if (!entry.proof!.path.includes("/smoke/")) {
      const proofBody = readFileSync(join(root, entry.proof!.path), "utf8");
      const proofCount = proofBody.split(entry.proof!.anchor).length - 1;
      assert.equal(proofCount, 1, `honest-text proof anchor must exist exactly once in ${entry.proof!.path} but occurs ${proofCount} time(s): ${entry.proof!.anchor}`);
      assert.equal(proofAnchors.get(entry.proof!.path), entry.proof!.anchor, `honest-text source proof is not a checked honest renderer: ${entry.proof!.path}: ${entry.proof!.anchor}`);
    }
  } else assert.equal(entry.proof, undefined, `${entry.class} entry must not carry honest-text proof: ${entry.path}: ${entry.anchor}`);
}

assertSmokeProofCoverage(manifest.entries, (path) => readFileSync(join(root, path), "utf8"));

const unclassified = candidates.filter((candidate) => !entryKeys.has(candidateKey(candidate)));
assert.deepEqual(unclassified, [], `unclassified shipped presence-render candidate(s):\n${unclassified.map((candidate) => `  ${candidate.path} [${candidate.kind}]`).join("\n")}\nClassify each narrow sink in ${relative(root, manifestPath)}.`);
const actual = { total: candidates.length, ...counts };
assert.deepEqual(actual, manifest.expected, "presence render census count drifted; classify every candidate before updating the reviewed totals");
console.log(`presence-render AST census: ${actual.total} candidates (${actual["honest-text"]} honest-text, ${actual["presence-only-glyph/count"]} presence-only-glyph/count, ${actual["command-ack"]} command-ack, ${actual["non-render/control"]} non-render/control)`);

if (process.env.COTAL_PRESENCE_RENDER_PROBE_CHILD !== "1") {
  // A legacy fixed probe name may belong to the caller. Both entry modes must leave it alone.
  const preservedPath = join(probeDir, "presence-render-probe-negative-ends-with.ts");
  const preserved = "// This existing file belongs to the caller, not the probe.\n";
  writeFileSync(preservedPath, preserved, { flag: "wx" });
  try {
    const selected = spawnSync("pnpm", ["exec", "tsx", self], {
      cwd: root,
      env: { ...cleanEnv, COTAL_PRESENCE_RENDER_PROBE_CASE: "negative-ends-with" },
      encoding: "utf8",
      timeout: 120_000,
    });
    assert.equal(selected.status, 0, `${selected.stdout ?? ""}${selected.stderr ?? ""}`);
    assert.equal(readFileSync(preservedPath, "utf8"), preserved, "selected probe must preserve an existing file at its old fixed name");
    for (const [, name, expectedKind, source, dir] of PROBES) {
      const probeRoot = mkdtempSync(join(dir ?? probeDir, "presence-render-probe-"));
      const path = join(probeRoot, name);
      try {
        writeFileSync(path, source, { flag: "wx" });
        const rel = relative(root, path).split("\\").join("/");
        if (expectedKind === "none") {
          // A negative probe asserts its exemption is honoured: the scan of the probe file alone
          // must find no candidate, so the full-census run below stays green with the file present.
          const scan = spawnSync("pnpm", ["exec", "tsx", self], {
            cwd: root,
            env: { ...cleanEnv, COTAL_PRESENCE_RENDER_SINGLE_PROBE: rel, COTAL_PRESENCE_RENDER_EXPECT_KIND: "none" },
            encoding: "utf8",
            timeout: 120_000,
          });
          assert.equal(scan.status, 0, `negative presence-render probe was flagged; its exemption is not honoured: ${rel}\n${scan.stdout ?? ""}${scan.stderr ?? ""}`);
          const run = spawnSync("pnpm", ["exec", "tsx", self], { cwd: root, env: { ...cleanEnv, COTAL_PRESENCE_RENDER_PROBE_CHILD: "1" }, encoding: "utf8", timeout: 120_000 });
          assert.equal(run.status, 0, `negative presence-render probe escaped into the full census and red it: ${rel}\n${run.stdout ?? ""}${run.stderr ?? ""}`);
          continue;
        }
        const scan = spawnSync("pnpm", ["exec", "tsx", self], {
          cwd: root,
          env: { ...cleanEnv, COTAL_PRESENCE_RENDER_SINGLE_PROBE: rel, COTAL_PRESENCE_RENDER_EXPECT_KIND: expectedKind },
          encoding: "utf8",
          timeout: 120_000,
        });
        assert.equal(scan.status, 0, `${scan.stdout ?? ""}${scan.stderr ?? ""}`);
        const run = spawnSync("pnpm", ["exec", "tsx", self], { cwd: root, env: { ...cleanEnv, COTAL_PRESENCE_RENDER_PROBE_CHILD: "1" }, encoding: "utf8", timeout: 120_000 });
        const output = `${run.stdout ?? ""}${run.stderr ?? ""}`;
        assert.notEqual(run.status, 0, `adversarial presence-render probe unexpectedly escaped the AST census: ${rel}`);
        assert.match(output, new RegExp(rel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), `probe failure did not name its new shipped path: ${rel}`);
      } finally {
        rmSync(probeRoot, { recursive: true, force: true });
      }
    }
    assert.equal(readFileSync(preservedPath, "utf8"), preserved, "full census must preserve an existing file at a probe's old fixed name");
  } finally {
    rmSync(preservedPath, { force: true });
  }
}
console.log("PRESENCE-RENDER-CENSUS: 17 checks passed");
emitSentinel({ passed: cells(), failed: 0 });
