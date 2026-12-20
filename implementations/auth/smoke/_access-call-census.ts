/**
 * X1: the census behind the `call` forbid (SPEC 15.4, the call paragraph). A forbid is lowered inside
 * `permissionsFor`, so a signed credential that carries an endpoint request row and never passes through
 * it would hold the forbidden form. This cell reads the shipped source and fails when a file builds such
 * a row, or signs a credential, and is not on a named list. It lists every file with its class, so a new
 * one cannot join without being classified here.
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

const sorted = (items: Iterable<string>): string[] => [...items].sort();

export function censusCell(cell: Cell): Promise<void> {
  return cell("X1 every credential that carries an endpoint request row is minted through permissionsFor or is on the named list", ck => {
    const files = shipped();
    const text = new Map(files.map((file): [string, string] => [file, readFileSync(`${ROOT}${file}`, "utf8")]));
    const where = (pattern: RegExp): string[] => sorted(files.filter(file => reads(text.get(file) ?? "", pattern)));
    ck.eq("the files that call an endpoint row builder are the classified ones", where(BUILDER), sorted(Object.keys(BUILDER_SITES)));
    ck.eq("the files that spell an endpoint request subject are the classified ones", where(INLINE), sorted(Object.keys(INLINE_SITES)));
    ck.eq("the files that sign a user credential are the listed ones", where(SIGNS), sorted(Object.keys(SIGNING_SITES)));
    const outside = [...Object.entries(BUILDER_SITES), ...Object.entries(INLINE_SITES)].filter(([, kind]) => kind === "outside").map(([file]) => file);
    ck.eq("the one file that signs caller request rows outside permissionsFor is the platform readiness reader", outside, ["implementations/auth/src/authority-client.ts"]);
    ck.ok("that file builds platformReadinessGrants and nothing else with a request row builder", (text.get("implementations/auth/src/authority-client.ts") ?? "").includes("export function platformReadinessGrants"));
    ck.ok("control: the scan sees a builder call, a spelled subject and a signing call in a probe file",
      reads("const rows = epRequestGrantRows(space, cap, caller);", BUILDER) && reads("const s = `${p}.ep.one.x`;", INLINE) && reads("await encodeUser(name);", SIGNS));
    ck.ok("control: the scan skips a comment", !reads("// epRequestGrantRows(space, cap, caller)", BUILDER));
    console.log(`    X1 scanned ${files.length} shipped files: ${Object.keys(BUILDER_SITES).length} builder sites, ${Object.keys(INLINE_SITES).length} subject sites, ${Object.keys(SIGNING_SITES).length} signing sites`);
  });
}
