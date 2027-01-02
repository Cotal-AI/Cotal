/**
 * Reads the shipped source (src of packages/*, implementations/* and extensions/*, and bin/ without the directories of BIN_EXCLUDED) with the TypeScript
 * parser and reports calls and identifier uses, so a census cell can say where a profile name can come
 * from. Nothing here restates a rule: it only collects what the files contain.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import ts from "typescript";

export interface Parsed { file: string; sf: ts.SourceFile }

/** One call: the text of its profile argument, that argument when it is a string literal, and the keys of its options object. */
export interface Site {
  file: string; callee: string; arg: string;
  /** The argument when it is a string literal. */
  literal: string | undefined;
  /** Every literal of an argument that is a literal or a conditional of literals, else undefined. */
  branches: string[] | undefined;
  keys: string[];
  /** Each `restore` or `backup` key of the options with the operation it names, or `<opaque>` where that is not a string literal. */
  scopes: string[];
}

export interface Use { file: string; name: string; kind: "import" | "export" | "declaration" | "call" | "type" | "other"; inside: string }

export const SCOPED_PROFILES: readonly string[] = ["restore", "backup"];

const SKIP_DIRS = new Set(["node_modules", "dist", ".git"]);
const SOURCE_FILE = /\.(?:[cm]?ts|tsx)$/;
const NOT_SHIPPED = /\.d\.[cm]?ts$|\.(?:smoke|test|spec|selftest)\./;

export function parseText(file: string, text: string): Parsed {
  return { file, sf: ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS) };
}

const SCRIPT_FILE = /\.(?:[cm]?js)$/;

function listFiles(dir: string, out: string[], keep: (name: string) => boolean, skip: (path: string) => boolean = () => false): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const path = join(dir, entry.name);
    if (skip(path)) continue;
    if (entry.isDirectory()) listFiles(path, out, keep, skip);
    else if (entry.isFile() && keep(entry.name)) out.push(path);
  }
}

const listSources = (dir: string, out: string[]): void => listFiles(dir, out, (name) => SOURCE_FILE.test(name) && !NOT_SHIPPED.test(name));
const parseAll = (repo: string, paths: string[]): Parsed[] =>
  paths.sort().map((path) => parseText(relative(repo, path).split(sep).join("/"), readFileSync(path, "utf8")));

/** What the walk of bin leaves out, each with its reason. Nothing else under bin is skipped (node_modules, dist and .git are skipped everywhere). */
export const BIN_EXCLUDED: ReadonlyArray<{ dir: string; reason: string }> = [
  { dir: "bin/smoke", reason: "test suites, never published" },
  { dir: "bin/seeded-connectors", reason: "generated at prepack and gitignored: a packed copy of the built extensions/*, whose sources are walked at their own paths" },
];
const excludedIn = (repo: string) => (path: string): boolean => BIN_EXCLUDED.some((e) => path === join(repo, ...e.dir.split("/")));

/** Every shipped source file under `repo`. The smoke-kit package is test-only and never shipped, so it is left out. */
export function shippedSources(repo: string): Parsed[] {
  const paths: string[] = [];
  for (const group of ["packages", "implementations", "extensions"])
    for (const pkg of readdirSync(join(repo, group), { withFileTypes: true })) {
      if (!pkg.isDirectory() || (group === "packages" && pkg.name === "smoke-kit")) continue;
      const src = join(repo, group, pkg.name, "src");
      if (statSync(src, { throwIfNoEntry: false })?.isDirectory()) listSources(src, paths);
    }
  return parseAll(repo, paths);
}

/**
 * Every TypeScript source of the published `cotal-ai` package, the composition root and the machine daemon: all
 * .ts and .tsx files under bin except bin/smoke. Nothing else is left out, test-looking names included.
 * `examples/` is not walked anywhere because it is never published.
 */
export function binSources(repo: string): Parsed[] {
  const paths: string[] = [];
  listFiles(join(repo, "bin"), paths, (name) => SOURCE_FILE.test(name), excludedIn(repo));
  return parseAll(repo, paths);
}

/** The JavaScript files under bin (outside the excluded directories): the package's install, build and pack scripts, which the TypeScript pattern does not match. They are read too. */
export function binScripts(repo: string): Parsed[] {
  const paths: string[] = [];
  listFiles(join(repo, "bin"), paths, (name) => SCRIPT_FILE.test(name), excludedIn(repo));
  return parseAll(repo, paths);
}

function each(node: ts.Node, visit: (n: ts.Node) => void): void {
  visit(node);
  ts.forEachChild(node, (child) => each(child, visit));
}

export const squash = (n: ts.Node, sf: ts.SourceFile): string => n.getText(sf).replace(/\s+/g, " ").trim();

export function bare(e: ts.Expression): ts.Expression {
  let out = e;
  while (ts.isParenthesizedExpression(out) || ts.isAsExpression(out) || ts.isNonNullExpression(out) || ts.isSatisfiesExpression(out) || ts.isTypeAssertionExpression(out)) out = out.expression;
  return out;
}

/** The initializer of the first `const`/`let` of this name, inside the function of that name when one is given, without casts. */
export function constInitializer(p: Parsed, name: string, within?: string): ts.Expression | undefined {
  let root: ts.Node | undefined = p.sf;
  if (within !== undefined) {
    root = undefined;
    each(p.sf, (n) => { if (root === undefined && ts.isFunctionDeclaration(n) && n.name?.text === within) root = n; });
  }
  let found: ts.Expression | undefined;
  if (root) each(root, (n) => {
    if (found === undefined && ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === name && n.initializer) found = bare(n.initializer);
  });
  return found;
}

/** Every literal of an expression that is a string literal or a conditional of such, else undefined. */
export function literalBranches(e: ts.Expression | undefined): string[] | undefined {
  if (!e) return undefined;
  const v = bare(e);
  if (ts.isStringLiteralLike(v)) return [v.text];
  if (!ts.isConditionalExpression(v)) return undefined;
  const yes = literalBranches(v.whenTrue), no = literalBranches(v.whenFalse);
  return yes && no ? [...yes, ...no] : undefined;
}

/** The declared type text of one parameter of a function declaration. */
export function paramType(p: Parsed, fn: string, param: string): string | undefined {
  let text: string | undefined;
  each(p.sf, (n) => {
    if (!ts.isFunctionDeclaration(n) || n.name?.text !== fn) return;
    for (const prm of n.parameters) if (ts.isIdentifier(prm.name) && prm.name.text === param && prm.type) text = squash(prm.type, p.sf);
  });
  return text;
}

function propName(name: ts.PropertyName, sf: ts.SourceFile): string {
  return ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name) ? name.text : name.getText(sf);
}

/** The keys of an object literal, a spread as `...text`, and anything that is not one as `<opaque text>`. A named object is read from its `const` in the same file. */
export function keysOf(p: Parsed, arg: ts.Expression | undefined): string[] {
  if (!arg) return [];
  let e = bare(arg);
  if (ts.isIdentifier(e)) {
    const named = constInitializer(p, e.text);
    if (!named) return [`<opaque ${e.text}>`];
    e = named;
  }
  if (!ts.isObjectLiteralExpression(e)) return [`<opaque ${squash(e, p.sf)}>`];
  return e.properties.map((prop) => ts.isSpreadAssignment(prop) ? `...${squash(prop.expression, p.sf)}` : prop.name ? propName(prop.name, p.sf) : squash(prop, p.sf));
}

/** The options object of a call: an object literal, or the `const` of the same file that a name stands for. */
function optionsObject(p: Parsed, arg: ts.Expression | undefined): ts.ObjectLiteralExpression | undefined {
  const e = arg && bare(arg);
  const value = e && ts.isIdentifier(e) ? constInitializer(p, e.text) : e;
  return value && ts.isObjectLiteralExpression(value) ? value : undefined;
}

/** The scopes an options object asks for, as `restore/<operation>` or `backup/<operation>`. */
function scopesOf(p: Parsed, arg: ts.Expression | undefined): string[] {
  const scopes: string[] = [];
  for (const prop of optionsObject(p, arg)?.properties ?? []) {
    const key = prop.name ? propName(prop.name, p.sf) : "";
    if (!SCOPED_PROFILES.includes(key)) continue;
    const scope = ts.isPropertyAssignment(prop) ? bare(prop.initializer) : undefined;
    const operation = scope && ts.isObjectLiteralExpression(scope)
      ? scope.properties.find((o): o is ts.PropertyAssignment => ts.isPropertyAssignment(o) && propName(o.name, p.sf) === "operation") : undefined;
    const value = operation && bare(operation.initializer);
    scopes.push(`${key}/${value && ts.isStringLiteralLike(value) ? value.text : "<opaque>"}`);
  }
  return scopes;
}

function calleeName(fn: ts.Expression): string | undefined {
  return ts.isIdentifier(fn) ? fn.text : ts.isPropertyAccessExpression(fn) ? fn.name.text : undefined;
}

/** Every call of `callee`, with the argument at `argIndex` read as the profile and the one at `optsIndex` as the options. */
export function collectCalls(sources: readonly Parsed[], callee: string, argIndex: number, optsIndex: number): Site[] {
  const sites: Site[] = [];
  for (const p of sources)
    each(p.sf, (n) => {
      if (!ts.isCallExpression(n) || calleeName(n.expression) !== callee) return;
      const arg = n.arguments[argIndex];
      const value = arg ? bare(arg) : undefined;
      sites.push({
        file: p.file, callee, arg: arg ? squash(arg, p.sf) : "<missing>",
        literal: value && ts.isStringLiteralLike(value) ? value.text : undefined,
        branches: literalBranches(arg),
        keys: keysOf(p, n.arguments[optsIndex]),
        scopes: scopesOf(p, n.arguments[optsIndex]),
      });
    });
  return sites;
}

/** The calls that name restore or backup as the profile, or carry a `restore` or `backup` key in their options. */
export function scopedSites(sites: readonly Site[]): Site[] {
  return sites.filter((s) => (s.branches ?? []).some((b) => SCOPED_PROFILES.includes(b)) || s.keys.some((k) => SCOPED_PROFILES.includes(k)));
}

export const nonLiteralSites = (sites: readonly Site[]): Site[] => sites.filter((s) => s.literal === undefined);
export const siteLabel = (s: Site): string => `${s.callee} @ ${s.file} :: ${s.arg}`;
/** A scoped call by its file, the profile it names and the scope it asks for. */
export const scopedLabel = (s: Site): string => `${siteLabel(s)} ${s.scopes.join("+") || "<no scope>"}`;

/** The difference of two lists as multisets: what was found and not pinned, and what was pinned and not found. */
export function listDiff(found: readonly string[], pinned: readonly string[]): { added: string[]; removed: string[] } {
  const left = new Map<string, number>();
  for (const item of pinned) left.set(item, (left.get(item) ?? 0) + 1);
  const added: string[] = [];
  for (const item of found) {
    const n = left.get(item) ?? 0;
    if (n > 0) left.set(item, n - 1); else added.push(item);
  }
  return { added, removed: [...left].flatMap(([item, n]) => Array<string>(n).fill(item)) };
}

function enclosing(n: ts.Node): string {
  for (let up = n.parent; up; up = up.parent) {
    if (ts.isFunctionDeclaration(up) && up.name) return `function ${up.name.text}`;
    if (ts.isInterfaceDeclaration(up)) return `interface ${up.name.text}`;
  }
  return "<module>";
}

function useKind(n: ts.Identifier): Use["kind"] {
  const p = n.parent;
  if (ts.isTypeQueryNode(p)) return "type";
  if (ts.isImportSpecifier(p) && p.propertyName !== undefined) return "other";
  if (ts.isImportSpecifier(p) || ts.isImportClause(p)) return "import";
  if (ts.isExportSpecifier(p)) return "export";
  if (ts.isCallExpression(p) && p.expression === n) return "call";
  if (ts.isPropertyAccessExpression(p) && p.name === n && ts.isCallExpression(p.parent) && p.parent.expression === p) return "call";
  const named = ts.isFunctionDeclaration(p) || ts.isVariableDeclaration(p) || ts.isMethodDeclaration(p) || ts.isMethodSignature(p) || ts.isPropertySignature(p) || ts.isPropertyAssignment(p) || ts.isInterfaceDeclaration(p) || ts.isTypeAliasDeclaration(p);
  return named && p.name === n ? "declaration" : "other";
}

/** Every identifier of these names, by how it is used and the function or interface it sits in. */
export function usesOf(sources: readonly Parsed[], names: readonly string[]): Use[] {
  const uses: Use[] = [];
  for (const p of sources)
    each(p.sf, (n) => {
      if (ts.isIdentifier(n) && names.includes(n.text)) uses.push({ file: p.file, name: n.text, kind: useKind(n), inside: enclosing(n) });
    });
  return uses;
}

/** The identifier and property names a file holds, for a file that must not mention a family of names. */
export function namesIn(p: Parsed): Set<string> {
  const names = new Set<string>();
  each(p.sf, (n) => { if (ts.isIdentifier(n)) names.add(n.text); });
  return names;
}

function loginShapes(p: Parsed, arg: ts.Expression): string[] {
  const e = bare(arg);
  if (ts.isArrowFunction(e)) return ts.isBlock(e.body) ? [`<block ${squash(e.body, p.sf).slice(0, 40)}>`] : loginShapes(p, e.body);
  if (ts.isConditionalExpression(e)) return [...loginShapes(p, e.whenTrue), ...loginShapes(p, e.whenFalse)];
  if (!ts.isObjectLiteralExpression(e)) return [`<opaque ${squash(e, p.sf)}>`];
  const field = (name: string): ts.ObjectLiteralElementLike | undefined => e.properties.find((prop) => prop.name !== undefined && propName(prop.name, p.sf) === name);
  const text = (prop: ts.ObjectLiteralElementLike | undefined): string => {
    if (!prop) return "";
    if (ts.isShorthandPropertyAssignment(prop)) return `<${prop.name.text}>`;
    if (!ts.isPropertyAssignment(prop)) return `<${squash(prop, p.sf)}>`;
    const v = bare(prop.initializer);
    return ts.isStringLiteralLike(v) ? v.text : `<${squash(v, p.sf)}>`;
  };
  const profile = text(field("profile"));
  const scope = field("scope");
  const inner = scope && ts.isPropertyAssignment(scope) && ts.isObjectLiteralExpression(bare(scope.initializer)) ? bare(scope.initializer) as ts.ObjectLiteralExpression : undefined;
  const operation = inner?.properties.find((prop) => prop.name !== undefined && propName(prop.name, p.sf) === "operation");
  return [operation ? `${profile}/${text(operation)}` : profile];
}

/** Each `addLogin(...)` argument and each `initialScope: ...` value as `file :: profile/operation`. */
export function loginSites(sources: readonly Parsed[]): { added: string[]; initial: string[] } {
  const added: string[] = [], initial: string[] = [];
  for (const p of sources)
    each(p.sf, (n) => {
      if (ts.isCallExpression(n) && calleeName(n.expression) === "addLogin" && n.arguments[0])
        for (const shape of loginShapes(p, n.arguments[0])) added.push(`${p.file} :: ${shape}`);
      if (ts.isPropertyAssignment(n) && ts.isIdentifier(n.name) && n.name.text === "initialScope")
        for (const shape of loginShapes(p, n.initializer)) initial.push(`${p.file} :: ${shape}`);
    });
  return { added, initial };
}

/** Each `addLogin(...)` whose object argument has this key, as `file :: argument text`. */
export function loginsWithKey(sources: readonly Parsed[], key: string): string[] {
  const out: string[] = [];
  for (const p of sources)
    each(p.sf, (n) => {
      if (!ts.isCallExpression(n) || calleeName(n.expression) !== "addLogin" || !n.arguments[0]) return;
      const arg = bare(n.arguments[0]);
      if (ts.isObjectLiteralExpression(arg) && arg.properties.some((prop) => prop.name !== undefined && propName(prop.name, p.sf) === key)) out.push(`${p.file} :: ${squash(arg, p.sf)}`);
    });
  return out;
}

/** The argument at `index` of each call of `callee`, as `file :: argument text`. */
export function argumentsAt(sources: readonly Parsed[], callee: string, index: number): string[] {
  const out: string[] = [];
  for (const p of sources)
    each(p.sf, (n) => {
      if (ts.isCallExpression(n) && calleeName(n.expression) === callee && n.arguments[index]) out.push(`${p.file} :: ${squash(n.arguments[index]!, p.sf)}`);
    });
  return out;
}

/** The source text of the function declaration of this name in the file. */
export function functionText(p: Parsed, name: string): string | undefined {
  let text: string | undefined;
  each(p.sf, (n) => { if (text === undefined && ts.isFunctionDeclaration(n) && n.name?.text === name) text = n.getText(p.sf); });
  return text;
}

/** Reads of `<object>.<name>` for these property names, as `file :: text`. */
export function propertyReads(sources: readonly Parsed[], object: string, names: readonly string[]): string[] {
  const out: string[] = [];
  for (const p of sources)
    each(p.sf, (n) => {
      if (ts.isPropertyAccessExpression(n) && names.includes(n.name.text) && n.expression.getText(p.sf) === object) out.push(`${p.file} :: ${squash(n, p.sf)}`);
    });
  return out;
}

/** The files holding an object literal with all of these property names, as `file`. */
export function objectsWithKeys(sources: readonly Parsed[], keys: readonly string[]): string[] {
  const out: string[] = [];
  for (const p of sources)
    each(p.sf, (n) => {
      if (!ts.isObjectLiteralExpression(n)) return;
      const names = new Set(n.properties.flatMap((prop) => prop.name !== undefined ? [propName(prop.name, p.sf)] : []));
      if (keys.every((k) => names.has(k))) out.push(p.file);
    });
  return out;
}

/** The text each call of `method` is made on, as `file :: receiver`. */
export function receivers(sources: readonly Parsed[], method: string): string[] {
  const out: string[] = [];
  for (const p of sources)
    each(p.sf, (n) => {
      if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === method) out.push(`${p.file} :: ${squash(n.expression.expression, p.sf)}`);
    });
  return out;
}

/** The property names an object literal or declaration of the file uses, and the text of every string and template literal in it. */
export function configVocabulary(p: Parsed): { names: Set<string>; text: string } {
  const names = new Set<string>(), text: string[] = [];
  each(p.sf, (n) => {
    if ((ts.isPropertyAssignment(n) || ts.isShorthandPropertyAssignment(n) || ts.isPropertySignature(n)) && n.name) names.add(propName(n.name, p.sf));
    if (ts.isStringLiteralLike(n) || ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n)) text.push(n.text);
  });
  return { names, text: text.join("\n") };
}
