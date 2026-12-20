/**
 * X1: the census behind the `call` forbid (SPEC 15.4, the call paragraph). A forbid is lowered inside
 * `permissionsFor`, so a signed credential that carries an endpoint request row and never passes through
 * it would hold the forbidden form. This cell reads the shipped source and fails when a file builds such
 * a row, names a request subject function, or signs a credential, and is not on a named list. It lists
 * every file with its class, so a new one cannot join without being classified here. The one file that
 * signs caller request rows outside `permissionsFor` may build them only inside its one named function.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Ck } from "./_access-history-live.js";

type Cell = (name: string, body: (ck: Ck) => Promise<void> | void) => Promise<void>;

/** `permissionsFor`: the rows reach a credential through it. `evidence`: compares or reads rows, signs nothing. `serve`: a serving row, no caller request row (the lowering has nothing to confine). `stream`: a stream or filter definition. `contract`: a rail name in a schema or a client. `outside`: signed outside `permissionsFor` with caller request rows. */
type Class = "permissionsFor" | "evidence" | "serve" | "stream" | "contract" | "outside";

const BUILDER_SITES: Readonly<Record<string, Class>> = {
  "implementations/auth/src/auth-admin.ts": "serve",
  "implementations/auth/src/authority-client.ts": "outside",
  "implementations/auth/src/display-label-authority.ts": "evidence",
  "implementations/delivery/src/endpoint-bind.ts": "serve",
  "implementations/manager/src/managed-static-lifecycle.ts": "evidence",
  "packages/core/src/endpoint-capability-policy.ts": "evidence",
  "packages/core/src/endpoint-grants.ts": "permissionsFor",
  "packages/core/src/environment-manager-grants.ts": "permissionsFor",
  "packages/core/src/provision-permission-builders.ts": "permissionsFor",
  "packages/core/src/provision-permissions.ts": "permissionsFor",
  "packages/core/src/run-driver-grants.ts": "permissionsFor",
  "packages/workspace/src/control-target.ts": "evidence",
};

const INLINE_SITES: Readonly<Record<string, Class>> = {
  "packages/core/src/call-forbid.ts": "permissionsFor",
  "packages/core/src/endpoint-binding.ts": "stream",
  "packages/core/src/endpoint-call.ts": "contract",
  "packages/core/src/endpoint-coverage.ts": "contract",
  "packages/core/src/endpoint-describe-observation.ts": "contract",
  "packages/core/src/endpoint-grants.ts": "permissionsFor",
  "packages/core/src/endpoint-principal-serve.ts": "serve",
  "packages/core/src/endpoint-serve.ts": "serve",
  "packages/core/src/endpoint-subjects.ts": "permissionsFor",
  "packages/core/src/endpoint-virtual.ts": "stream",
  "packages/core/src/registry-contract.ts": "contract",
};

/** The functions that build one request subject, each with every file that names it. Today's callers are clients and filters; a new door that publishes or grants such a subject has to be classified here. */
const SUBJECT_SITES: Readonly<Record<string, Readonly<Record<string, Class>>>> = {
  epRequestSubject: {
    "implementations/cli/src/lib/endpoint-scatter.ts": "evidence",
    "implementations/manager/src/run-hosting.ts": "contract",
    "implementations/registry/src/answer.ts": "evidence",
    "packages/core/src/endpoint-call.ts": "contract",
    "packages/core/src/endpoint-caller.ts": "contract",
    "packages/core/src/endpoint-coverage.ts": "evidence",
    "packages/core/src/endpoint-subjects.ts": "permissionsFor",
    "packages/core/src/run-submission-client.ts": "contract",
  },
  epjSubject: {
    "implementations/registry/src/answer.ts": "evidence",
    "packages/core/src/endpoint-coverage.ts": "evidence",
    "packages/core/src/endpoint-subjects.ts": "permissionsFor",
  },
  epPrincipalRequestSubject: {
    "packages/core/src/endpoint-call.ts": "contract",
    "packages/core/src/endpoint-subjects.ts": "permissionsFor",
  },
};

/** Every file that signs a user credential, with where its rows come from. */
const SIGNING_SITES: Readonly<Record<string, string>> = {
  "implementations/auth/src/authority-client.ts": "rows from the caller's grants function; the one with request rows is platformReadinessGrants",
  "implementations/auth/src/callout.ts": "rows from the callout's permissionsFor hook",
  "implementations/auth/src/service-caller-payload-bootstrap.ts": "a payload observer, no endpoint request row",
  "implementations/auth/src/store.ts": "the claims of an existing credential, renewed",
  "packages/core/src/provision-jwt.ts": "mintCreds and mintPublicUserJwt build through permissionsFor; the serve and observer mints carry no caller request row",
};

const BUILDER = /\b(epCallerGrantRows|epRequestGrantRows|epJournalGrantRow|epDescribeAllGrantRow|epBaselineGrantRows|epPrincipalOwnerGrantRows|epPrincipalGrantRows|epPrincipalServeGrantRows|epServeGrantRows|epServeSubscribeRows)\b/;
const INLINE = /(\.ep\.(\$\{|one\b|all\b|inst\b|prin\b|v1\b)|\.epj\.|`ep\.|"ep\.|\.epj`|\$\{[a-zA-Z.()]*\}\.ep\b|\.ep\$\{)/;
const SIGNS = /\bencodeUser\(/;
const named = (name: string): RegExp => new RegExp(`\\b${name}\\b`);

const isCode = (line: string): boolean => {
  const text = line.trim();
  return !(text.startsWith("//") || text.startsWith("*") || text.startsWith("/*"));
};

/** Does any code line of `text` match? */
const reads = (text: string, pattern: RegExp): boolean => text.split("\n").some(line => isCode(line) && pattern.test(line));

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));

function shipped(): string[] {
  const listed = execFileSync("git", ["ls-files", "packages", "extensions", "implementations", "bin", "examples"], { cwd: ROOT, encoding: "utf8" }).split("\n");
  return listed.filter(file => /\.(ts|mts|js|mjs)$/.test(file) && !file.includes("/smoke/") && !file.includes(".smoke.") && !file.includes("/dist/") && !file.includes("CHANGELOG"));
}

/** The 1-based lines of `text` that hold code matching `pattern`, split by whether they sit inside the top-level function whose declaration starts with `header` (it ends at the first closing brace in column 0). An import statement names a builder without calling it, so its lines are blanked. */
function linesByScope(text: string, header: string, pattern: RegExp): { inside: number[]; outside: number[] } {
  const lines = text.replace(/^import\b[^;]*;/gm, statement => statement.replace(/[^\n]/g, "")).split("\n");
  const starts = lines.flatMap((line, index) => (line.startsWith(header) ? [index] : []));
  const start = starts[0];
  if (starts.length !== 1 || start === undefined) throw new Error(`expected exactly one declaration starting with ${header}, found ${starts.length}`);
  const end = lines.findIndex((line, index) => index > start && line === "}");
  if (end < 0) throw new Error(`the function ${header} has no closing brace in column 0`);
  const hits = lines.flatMap((line, index) => (isCode(line) && pattern.test(line) ? [index] : []));
  return { inside: hits.filter(index => index >= start && index <= end).map(index => index + 1), outside: hits.filter(index => index < start || index > end).map(index => index + 1) };
}

const sorted = (items: Iterable<string>): string[] => [...items].sort();

export function censusCell(cell: Cell): Promise<void> {
  return cell("X1 every credential that carries an endpoint request row is minted through permissionsFor or is on the named list", ck => {
    const files = shipped();
    const text = new Map(files.map((file): [string, string] => [file, readFileSync(`${ROOT}${file}`, "utf8")]));
    const where = (pattern: RegExp): string[] => sorted(files.filter(file => reads(text.get(file) ?? "", pattern)));
    ck.eq("the files that call an endpoint row builder are the classified ones", where(BUILDER), sorted(Object.keys(BUILDER_SITES)));
    ck.eq("the files that spell an endpoint request subject are the classified ones", where(INLINE), sorted(Object.keys(INLINE_SITES)));
    for (const [name, sites] of Object.entries(SUBJECT_SITES)) {
      ck.eq(`the files that name ${name} are the classified ones`, where(named(name)), sorted(Object.keys(sites)));
    }
    ck.eq("the files that sign a user credential are the listed ones", where(SIGNS), sorted(Object.keys(SIGNING_SITES)));
    const outside = [...Object.entries(BUILDER_SITES), ...Object.entries(INLINE_SITES), ...Object.values(SUBJECT_SITES).flatMap(sites => Object.entries(sites))].filter(([, kind]) => kind === "outside").map(([file]) => file);
    ck.eq("the one file that signs caller request rows outside permissionsFor is the platform readiness reader", outside, ["implementations/auth/src/authority-client.ts"]);
    const readiness = linesByScope(text.get("implementations/auth/src/authority-client.ts") ?? "", "export function platformReadinessGrants(", BUILDER);
    ck.ok("that file calls a request row builder inside platformReadinessGrants", readiness.inside.length > 0);
    ck.eq("and no request row builder call in that file sits outside platformReadinessGrants", readiness.outside, []);
    const probe = ["import { epRequestGrantRows, epCallerGrantRows } from \"x\";", "function a() {", "  return epRequestGrantRows(s, c, k);", "}", "", "export function platformReadinessGrants(s) {", "  const r = epCallerGrantRows(s, c, k);", "  return r;", "}", ""];
    const inScope = linesByScope(probe.join("\n"), "export function platformReadinessGrants(", BUILDER);
    ck.eq("control: a builder call inside the function is inside, one before it is outside and an import is neither", [inScope.inside, inScope.outside], [[7], [3]]);
    const after = linesByScope([...probe, "function b() {", "  return epServeGrantRows(s);", "}"].join("\n"), "export function platformReadinessGrants(", BUILDER);
    ck.eq("control: a builder call after the function is outside", after.outside, [3, 12]);
    const commented = linesByScope([...probe, "// epServeGrantRows(s)"].join("\n"), "export function platformReadinessGrants(", BUILDER);
    ck.eq("control: a commented call outside the function is skipped", commented.outside, [3]);
    ck.ok("control: a missing declaration is refused", (() => { try { linesByScope(probe.slice(0, 4).join("\n"), "export function platformReadinessGrants(", BUILDER); return false; } catch { return true; } })());
    ck.ok("control: the scan sees a builder call, a spelled subject and a signing call in a probe file",
      reads("const rows = epRequestGrantRows(space, cap, caller);", BUILDER) && reads("const s = `${p}.ep.one.x`;", INLINE) && reads("await encodeUser(name);", SIGNS));
    ck.ok("control: the scan skips a comment", !reads("// epRequestGrantRows(space, cap, caller)", BUILDER));
    ck.ok("control: the scan sees each request subject function in a probe file and skips a comment",
      reads("const s = epRequestSubject(space, op);", named("epRequestSubject")) && reads("const j = epjSubject(space, op);", named("epjSubject"))
      && reads("const p = epPrincipalRequestSubject(space, op);", named("epPrincipalRequestSubject")) && !reads("// epjSubject(space, op)", named("epjSubject")));
    ck.ok("control: a subject function name does not match a longer name", !reads("const s = epRequestSubjectOf(space, op);", named("epRequestSubject")));
    const subjectSites = Object.values(SUBJECT_SITES).reduce((count, sites) => count + Object.keys(sites).length, 0);
    console.log(`    X1 scanned ${files.length} shipped files: ${Object.keys(BUILDER_SITES).length} builder sites, ${Object.keys(INLINE_SITES).length} subject sites, ${subjectSites} subject function sites, ${Object.keys(SIGNING_SITES).length} signing sites`);
  });
}
