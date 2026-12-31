/**
 * X1: the census behind the `call` forbid (SPEC 15.4, the call paragraph). A forbid is lowered inside
 * `permissionsFor`, so a signed credential that carries an endpoint request row and never passes through
 * it would hold the forbidden form. This cell reads the shipped source as a syntax tree, so a comment, a
 * string, an import list, a semicolon-less import or the way a function is laid out changes nothing. It pins,
 * for every file, the exact names it uses among the request row builders (the low level ones and the composite
 * profile builders), the serve row builders and the request subject functions, and the files that spell a
 * request subject or name a signing function. A new file, or a new name in a classified one, fails until it
 * is classified here. The one file that signs caller request rows outside `permissionsFor` may name them only
 * inside its one named function.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import type { Ck } from "./_access-history-live.js";

type Cell = (name: string, body: (ck: Ck) => Promise<void> | void) => Promise<void>;

/** `permissionsFor`: the rows reach a credential through it. `evidence`: compares or reads rows, signs nothing. `serve`: a serving row, no caller request row (the lowering has nothing to confine). `stream`: a stream or filter definition. `contract`: a rail name in a schema or a client. `outside`: signed outside `permissionsFor` with caller request rows. */
type Class = "permissionsFor" | "evidence" | "serve" | "stream" | "contract" | "outside";

const REQUEST_ROWS = [
  "epCallerGrantRows", "epRequestGrantRows", "epJournalGrantRow", "epDescribeAllGrantRow", "epBaselineGrantRows", "epPrincipalOwnerGrantRows", "epPrincipalGrantRows",
  "listingGrantRows", "runMediatorGrants", "environmentManagerPermissions", "managerCallerPermissions", "controlCallerPermissions", "deployerPermissions",
  "teardownPermissions", "channelPurgerPermissions", "agentCallerPermissions", "instrumentEpRows",
];
const SERVE_ROWS = ["epServeGrantRows", "epServeSubscribeRows", "epPrincipalServeGrantRows", "epServePublishRows"];
const SUBJECT_FUNCTIONS = ["epRequestSubject", "epjSubject", "epPrincipalRequestSubject"];
const SIGNING_NAMES = ["encodeUser", "openAuthorityClient"];

const REQUEST_SET: ReadonlySet<string> = new Set(REQUEST_ROWS);
const WATCHED: ReadonlySet<string> = new Set([...REQUEST_ROWS, ...SERVE_ROWS, ...SUBJECT_FUNCTIONS]);
const SIGNING_SET: ReadonlySet<string> = new Set(SIGNING_NAMES);

/** What a file is, the exact watched names it uses, and whether it spells a request subject inline. */
type Site = { readonly kind: Class; readonly uses: readonly string[]; readonly inline?: true };

const SITES: Readonly<Record<string, Site>> = {
  "implementations/auth/src/auth-admin.ts": { kind: "serve", uses: ["epServeGrantRows"] },
  "implementations/auth/src/authority-client.ts": { kind: "outside", uses: ["epCallerGrantRows"] },
  "implementations/auth/src/checked-endpoint-caller.ts": { kind: "evidence", uses: ["epRequestGrantRows", "epRequestSubject"] },
  "implementations/auth/src/service-request-admission.ts": { kind: "evidence", uses: ["epRequestGrantRows", "epRequestSubject"] },
  "implementations/auth/src/current-capability-grant.ts": { kind: "evidence", uses: ["epRequestSubject"] },
  "implementations/auth/src/live-manager-admission.ts": { kind: "evidence", uses: ["epRequestSubject"] },
  "implementations/cli/src/lib/endpoint-scatter.ts": { kind: "evidence", uses: ["epRequestSubject"] },
  "implementations/delivery/src/endpoint-bind.ts": { kind: "serve", uses: ["epServeGrantRows"] },
  "implementations/manager/src/current-grant.ts": { kind: "evidence", uses: ["epRequestSubject"] },
  "implementations/manager/src/live-ingress.ts": { kind: "serve", uses: ["epRequestSubject"], inline: true },
  "implementations/manager/src/managed-static-lifecycle.ts": { kind: "evidence", uses: ["epPrincipalServeGrantRows", "epRequestGrantRows"] },
  "implementations/manager/src/run-hosting.ts": { kind: "contract", uses: ["epRequestSubject"] },
  "implementations/registry/src/answer.ts": { kind: "evidence", uses: ["epRequestSubject", "epjSubject"] },
  "packages/core/src/call-forbid.ts": { kind: "permissionsFor", uses: [], inline: true },
  "packages/core/src/checked-endpoint-receiver.ts": { kind: "serve", uses: ["epRequestSubject"] },
  "packages/core/src/endpoint-binding.ts": { kind: "stream", uses: [], inline: true },
  "packages/core/src/endpoint-call.ts": { kind: "contract", uses: ["epPrincipalRequestSubject", "epRequestSubject"], inline: true },
  "packages/core/src/endpoint-caller.ts": { kind: "contract", uses: ["epRequestSubject"] },
  "packages/core/src/endpoint-capability-policy.ts": { kind: "evidence", uses: ["epCallerGrantRows"] },
  "packages/core/src/endpoint-coverage.ts": { kind: "evidence", uses: ["epRequestSubject", "epjSubject"], inline: true },
  "packages/core/src/endpoint-describe-observation.ts": { kind: "contract", uses: [], inline: true },
  "packages/core/src/endpoint-discovery.ts": { kind: "evidence", uses: ["epRequestGrantRows"], inline: true },
  "packages/core/src/endpoint-grants.ts": {
    kind: "permissionsFor", inline: true,
    uses: [
      "epBaselineGrantRows", "epCallerGrantRows", "epDescribeAllGrantRow", "epJournalGrantRow", "epPrincipalGrantRows", "epPrincipalOwnerGrantRows",
      "epPrincipalServeGrantRows", "epRequestGrantRows", "epServeGrantRows", "epServePublishRows", "epServeSubscribeRows",
    ],
  },
  "packages/core/src/endpoint-principal-serve.ts": { kind: "serve", uses: [], inline: true },
  "packages/core/src/endpoint-serve.ts": { kind: "serve", uses: [], inline: true },
  "packages/core/src/endpoint-subjects.ts": { kind: "permissionsFor", uses: ["epPrincipalRequestSubject", "epRequestSubject", "epjSubject"], inline: true },
  "packages/core/src/endpoint-virtual.ts": { kind: "stream", uses: [], inline: true },
  "packages/core/src/environment-manager-grants.ts": { kind: "permissionsFor", uses: ["epCallerGrantRows", "environmentManagerPermissions"] },
  "packages/core/src/provision-permission-builders.ts": {
    kind: "permissionsFor",
    uses: [
      "agentCallerPermissions", "channelPurgerPermissions", "controlCallerPermissions", "deployerPermissions", "epCallerGrantRows", "epDescribeAllGrantRow",
      "epPrincipalOwnerGrantRows", "epRequestGrantRows", "epServeGrantRows", "instrumentEpRows", "listingGrantRows", "managerCallerPermissions", "teardownPermissions",
    ],
  },
  "packages/core/src/provision-permissions.ts": {
    kind: "permissionsFor",
    uses: [
      "agentCallerPermissions", "channelPurgerPermissions", "controlCallerPermissions", "deployerPermissions", "environmentManagerPermissions", "epBaselineGrantRows",
      "epCallerGrantRows", "epDescribeAllGrantRow", "epPrincipalOwnerGrantRows", "epPrincipalServeGrantRows", "epRequestGrantRows", "listingGrantRows",
      "managerCallerPermissions", "runMediatorGrants", "teardownPermissions",
    ],
  },
  "packages/core/src/request-account.ts": { kind: "serve", uses: ["epServeSubscribeRows"], inline: true },
  "packages/core/src/registry-contract.ts": { kind: "contract", uses: [], inline: true },
  "packages/core/src/remote-manager-capability-authorization.ts": { kind: "evidence", uses: ["epRequestSubject"] },
  "packages/core/src/run-driver-grants.ts": { kind: "permissionsFor", uses: ["epDescribeAllGrantRow", "epRequestGrantRows", "runMediatorGrants"] },
  "packages/core/src/run-submission-client.ts": { kind: "contract", uses: ["epRequestSubject"] },
  "packages/workspace/src/control-target.ts": { kind: "evidence", uses: ["epCallerGrantRows"] },
};

/** Every file that names a signing function, with where its rows come from. Only the first names a request row builder; the census pins that. */
const SIGNING_SITES: Readonly<Record<string, string>> = {
  "implementations/auth/src/authority-client.ts": "rows from the caller's grants function; the one with request rows is platformReadinessGrants",
  "implementations/auth/src/auth-admin.ts": "its serve rows, no caller request row",
  "implementations/auth/src/callout-lane.ts": "names no request row builder",
  "implementations/auth/src/callout.ts": "rows from the callout's permissionsFor hook",
  "implementations/auth/src/display-label-service.ts": "names no request row builder",
  "implementations/auth/src/drain-repair.ts": "names no request row builder",
  "implementations/auth/src/ledger-scanner.ts": "names no request row builder",
  "implementations/auth/src/manager-end.ts": "names no request row builder",
  "implementations/auth/src/manager-keys.ts": "names no request row builder",
  "implementations/auth/src/manager-transfer-store.ts": "native stream create and info only, no endpoint request row",
  "implementations/auth/src/policy-read-steps.ts": "removes one lifecycle's history readers and copies, no endpoint request row",
  "implementations/auth/src/records-scanner.ts": "names no request row builder",
  "implementations/auth/src/registry-host.ts": "names no request row builder",
  "implementations/auth/src/retirement-cleaner.ts": "names no request row builder",
  "implementations/auth/src/service-caller-payload-bootstrap.ts": "a payload observer, no endpoint request row",
  "implementations/auth/src/service-host-ops.ts": "names no request row builder",
  "implementations/auth/src/service-host.ts": "names no request row builder",
  "implementations/auth/src/service.ts": "names no request row builder",
  "implementations/auth/src/spawn-routing-observation.ts": "names no request row builder",
  "implementations/auth/src/store.ts": "the claims of an existing credential, renewed",
  "implementations/auth/src/tool-result-prerequisites.ts": "names no request row builder",
  "packages/core/src/provision-jwt.ts": "mintCreds and mintPublicUserJwt build through permissionsFor; the serve and observer mints carry no caller request row",
  "packages/core/src/request-account.ts": "its serve rows, no caller request row",
};

const INLINE = /(\.ep\.(\$\{|one\b|all\b|inst\b|prin\b|v1\b)|\.epj\.|`ep\.|"ep\.|\.epj`|\$\{[a-zA-Z.()]*\}\.ep\b|\.ep\$\{)/;
const READINESS = "platformReadinessGrants";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));

function shipped(): string[] {
  const listed = execFileSync("git", ["ls-files", "packages", "extensions", "implementations", "bin", "examples"], { cwd: ROOT, encoding: "utf8" }).split("\n");
  return listed.filter(file => /\.(ts|mts|js|mjs)$/.test(file) && !file.includes("/smoke/") && !file.includes(".smoke.") && !file.includes("/dist/") && !file.includes("CHANGELOG"));
}

const sorted = (items: Iterable<string>): string[] => [...items].sort();

const parse = (text: string): ts.SourceFile => ts.createSourceFile("probe.ts", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

type Mention = { readonly name: string; readonly at: number; readonly line: number };

/** An import or a re-export names a binding without using it, and a doc comment is no code. */
const skipped = (node: ts.Node): boolean =>
  ts.isImportDeclaration(node) || ts.isImportEqualsDeclaration(node) || (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined)
  || (node.kind >= ts.SyntaxKind.FirstJSDocNode && node.kind <= ts.SyntaxKind.LastJSDocNode);

/** Every identifier of the file outside an import, a re-export list and a doc comment. A comment, a string and a longer name never match. */
function mentions(source: ts.SourceFile): Mention[] {
  const found: Mention[] = [];
  const visit = (node: ts.Node): void => {
    if (skipped(node)) return;
    if (ts.isIdentifier(node)) {
      const at = node.getStart(source);
      found.push({ name: node.text, at, line: source.getLineAndCharacterOfPosition(at).line + 1 });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

const namesIn = (source: ts.SourceFile, wanted: ReadonlySet<string>): string[] => sorted(new Set(mentions(source).filter(item => wanted.has(item.name)).map(item => item.name)));

/** Does a string or a template of the file spell an endpoint request subject? */
function spells(source: ts.SourceFile): boolean {
  let found = false;
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) return;
    const literal = ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateExpression(node);
    if (literal && INLINE.test(node.getText(source))) found = true;
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** The 1-based lines of the watched names, split by whether they sit inside the one top-level function declaration named `header`, wherever it starts and ends on its lines. */
function byScope(source: ts.SourceFile, header: string, wanted: ReadonlySet<string>): { inside: number[]; outside: number[] } {
  const declared = source.statements.filter((statement): statement is ts.FunctionDeclaration => ts.isFunctionDeclaration(statement) && statement.name?.text === header);
  const [fn] = declared;
  if (declared.length !== 1 || fn === undefined) throw new Error(`expected exactly one top-level function ${header}, found ${declared.length}`);
  const hits = mentions(source).filter(item => wanted.has(item.name));
  const within = (item: Mention): boolean => item.at >= fn.getStart(source) && item.at < fn.end;
  return { inside: hits.filter(within).map(item => item.line), outside: hits.filter(item => !within(item)).map(item => item.line) };
}

type Names = ReadonlyMap<string, readonly string[]>;

/** The files whose names differ between what was found and what is classified. */
function drift(found: Names, classified: Names): string[] {
  const list = (names: readonly string[] | undefined): string => (names ?? []).join(", ");
  return sorted(new Set([...found.keys(), ...classified.keys()]))
    .filter(file => list(found.get(file)) !== list(classified.get(file)))
    .map(file => `${file}: found [${list(found.get(file))}], classified [${list(classified.get(file))}]`);
}

/** A watched or signing name imported or re-exported under another name, which would hide its uses from the scan. */
function aliased(source: ts.SourceFile): string[] {
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if ((ts.isImportSpecifier(node) || ts.isExportSpecifier(node)) && node.propertyName !== undefined && (WATCHED.has(node.propertyName.text) || SIGNING_SET.has(node.propertyName.text)))
      found.push(`${node.propertyName.text} as ${node.name.text}`);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

const signsRows = (source: ts.SourceFile): boolean => namesIn(source, SIGNING_SET).length > 0 && namesIn(source, REQUEST_SET).length > 0;

const probe = (...lines: string[]): string => lines.join("\n");
const seen = (text: string, wanted: ReadonlySet<string>): string[] => namesIn(parse(text), wanted);
const refused = (make: () => unknown): boolean => { try { make(); return false; } catch { return true; } };

type Survey = { readonly names: Map<string, string[]>; readonly spelling: string[]; readonly signing: string[]; readonly signingRows: string[]; readonly aliases: string[] };

function survey(files: readonly string[], read: (file: string) => string): Survey {
  const result: Survey = { names: new Map(), spelling: [], signing: [], signingRows: [], aliases: [] };
  for (const file of files) {
    const source = parse(read(file));
    const names = namesIn(source, WATCHED);
    if (names.length > 0) result.names.set(file, names);
    if (spells(source)) result.spelling.push(file);
    if (namesIn(source, SIGNING_SET).length > 0) result.signing.push(file);
    if (signsRows(source)) result.signingRows.push(file);
    result.aliases.push(...aliased(source).map(name => `${file}: ${name}`));
  }
  return result;
}

function classified(): Names {
  return new Map(Object.entries(SITES).filter(([, site]) => site.uses.length > 0).map(([file, site]): [string, readonly string[]] => [file, sorted(site.uses)]));
}

function controls(ck: Ck): void {
  const names = (text: string): string[] => seen(text, REQUEST_SET);
  ck.eq("control: a composite builder call is seen, and its import alone is not",
    [names(probe('import { listingGrantRows } from "x"', "export const a = listingGrantRows(s, c, k);")), names('import { listingGrantRows } from "x";')], [["listingGrantRows"], []]);
  const serve = new Map([["a.ts", ["epServeGrantRows"]]]);
  const extra = new Map([["a.ts", seen("serve(epServeGrantRows(s), epCallerGrantRows(s));", WATCHED)]]);
  ck.eq("control: a serve or evidence site that starts naming another builder drifts from its classification, and the same names do not",
    [drift(extra, serve).length, drift(new Map([["a.ts", seen("serve(epServeGrantRows(s));", WATCHED)]]), serve).length], [1, 0]);
  ck.eq("control: a call after a leading block comment is seen, and a name inside a multi-line block comment is not",
    [names("/* note */ epRequestGrantRows(space, cap, caller);"), names(probe("/*", " epRequestGrantRows(s)", " still a comment", "*/", "const a = 1;"))], [["epRequestGrantRows"], []]);
  const semicolonless = probe('import { epCallerGrantRows } from "@cotal-ai/core"', "function leak() { return epCallerGrantRows(s, c, k); }", `export function ${READINESS}(s) {`, "  return epCallerGrantRows(s, c, k);", "}");
  const leak = byScope(parse(semicolonless), READINESS, REQUEST_SET);
  ck.eq("control: after a semicolon-less import a helper's call is outside and the function's own is inside", [leak.inside, leak.outside], [[4], [2]]);
  const commented = byScope(parse(probe("/* note */ epRequestGrantRows(space, cap, caller);", `export function ${READINESS}(s) {`, "  return epCallerGrantRows(s);", "}")), READINESS, REQUEST_SET);
  ck.eq("control: a call after a leading block comment is outside", [commented.inside, commented.outside], [[3], [1]]);
  const oneLine = byScope(parse(`export function ${READINESS}(s) { return epCallerGrantRows(s); }`), READINESS, REQUEST_SET);
  const oneLineLeak = byScope(parse(`export function ${READINESS}(s) { return 1; } function leak() { return epCallerGrantRows(s); }`), READINESS, REQUEST_SET);
  ck.eq("control: on one line the call inside the function is inside and the call after it is outside", [oneLine.inside.length, oneLine.outside.length, oneLineLeak.inside.length, oneLineLeak.outside.length], [1, 0, 0, 1]);
  ck.ok("control: a missing declaration is refused", refused(() => byScope(parse("const a = 1;"), READINESS, REQUEST_SET)));
  ck.eq("control: a signing call is seen and a commented one is not", [seen("void openAuthorityClient(x); encodeUser(y);", SIGNING_SET), seen("// encodeUser(y)", SIGNING_SET)], [["encodeUser", "openAuthorityClient"], []]);
  ck.eq("control: a builder imported or re-exported under another name is reported, and one under its own name is not",
    [aliased(parse('import { epCallerGrantRows as rows } from "x";')), aliased(parse('export { encodeUser as sign } from "x";')), aliased(parse('import { epCallerGrantRows } from "x";'))],
    [["epCallerGrantRows as rows"], ["encodeUser as sign"], []]);
  ck.eq("control: a file that signs and names a composite builder signs rows, and one that names a serve builder does not",
    [signsRows(parse("openAuthorityClient(deployerPermissions(s));")), signsRows(parse("openAuthorityClient(epServeGrantRows(s));"))], [true, false]);
  ck.eq("control: a spelled request subject is seen in a template and not in a comment",
    [spells(parse("const s = `${p}.ep.one.x`;")), spells(parse("/* `${p}.ep.one.x` */ const a = 1;"))], [true, false]);
  ck.eq("control: each request subject function is seen, and a longer name is not", [
    seen("epRequestSubject(a); epjSubject(b); epPrincipalRequestSubject(c);", new Set(SUBJECT_FUNCTIONS)), seen("epRequestSubjectOf(a);", new Set(SUBJECT_FUNCTIONS)),
  ], [["epPrincipalRequestSubject", "epRequestSubject", "epjSubject"], []]);
}

export function censusCell(cell: Cell): Promise<void> {
  return cell("X1 every credential that carries an endpoint request row is minted through permissionsFor or is on the named list", ck => {
    const files = shipped();
    const text = new Map(files.map((file): [string, string] => [file, readFileSync(`${ROOT}${file}`, "utf8")]));
    const read = (file: string): string => text.get(file) ?? "";
    const found = survey(files, read);
    const outside = sorted(Object.entries(SITES).filter(([, site]) => site.kind === "outside").map(([file]) => file));
    ck.eq("every classified file is a shipped file", sorted(Object.keys(SITES).filter(file => !text.has(file))), []);
    ck.eq("the watched names each file uses are the classified ones", drift(found.names, classified()), []);
    ck.eq("the files that spell an endpoint request subject are the classified ones", sorted(found.spelling), sorted(Object.entries(SITES).filter(([, site]) => site.inline === true).map(([file]) => file)));
    ck.eq("no watched or signing name is imported or re-exported under another name", found.aliases, []);
    ck.eq("the files that name a signing function are the listed ones", sorted(found.signing), sorted(Object.keys(SIGNING_SITES)));
    ck.eq("the one file that signs and names a request row builder is the platform readiness reader", [sorted(found.signingRows), outside], [["implementations/auth/src/authority-client.ts"], ["implementations/auth/src/authority-client.ts"]]);
    const readiness = byScope(parse(read("implementations/auth/src/authority-client.ts")), READINESS, REQUEST_SET);
    ck.ok("that file names a request row builder inside platformReadinessGrants", readiness.inside.length > 0);
    ck.eq("and no request row builder is named in that file outside platformReadinessGrants", readiness.outside, []);
    controls(ck);
    console.log(`    X1 scanned ${files.length} shipped files: ${found.names.size} name sites, ${found.spelling.length} subject spellings, ${found.signing.length} signing sites`);
  });
}
