import { readFileSync } from "node:fs";
import { createSuite } from "@cotal-ai/smoke-kit";
import { anchorProblems, categories, grantReachProblems, mappingProblems, type InventoryMap } from "./access-inventory/map.js";
import { notCarriedYet } from "./access-inventory/not-carried.js";
import { answerFields, commands, delivers, grants, registrationProblems } from "./access-inventory/sources.js";

/**
 * The draft scoped-access census is offline and checks coverage, not policy enforcement.
 * Run: pnpm smoke:access-inventory
 *
 * Subject mappings use exact normalized direction/decision/subject/queue rows. Grant reach is
 * checked independently for every issued fixture variant. Command IDs name the exported stock
 * contract and verb. A declared answer field is a wire path, with `[]` for array items and `{*}`
 * for map values. Alternate schema branches sharing a path count once. See `sources.ts` for the
 * coordinate and delivery predicates. Content hidden by open schemas and uncontracted responses
 * is inventoried by source anchor in `not-carried.ts`, not inferred from arbitrary prose or bytes.
 */
const { check, finish } = createSuite();
const registered = commands();
const grantRows = await grants();
const reach = new Map<string, Set<string>>();
for (const { profile, row } of grantRows) {
  const profiles = reach.get(row) ?? new Set<string>();
  profiles.add(profile);
  reach.set(row, profiles);
}
const id = ({ endpoint, name }: { endpoint: string; name: string }): string => `${endpoint}:${name}`;
const census = {
  grants: new Set(reach.keys()),
  commands: new Set(registered.map(id)),
  fields: new Set(registered.flatMap((cmd) => answerFields(cmd).map((field) => `${id(cmd)}${field}`))),
  delivers: new Set(registered.filter(delivers).map(id)),
};
const load = <T>(name: string): T => JSON.parse(readFileSync(new URL(`./access-inventory/${name}.json`, import.meta.url), "utf8")) as T;
const map = load<InventoryMap>("inventory");
const mappedReach = load<Record<string, string[]>>("grant-reach");

const serveSites = registrationProblems();
check("every stock serving site belongs to a census adapter", !serveSites.length, serveSites);
check("the command adapters yield distinct and nonempty declarations", registered.length === census.commands.size && registered.length > 0);
const problems = categories.flatMap((category) => mappingProblems(category, census[category], map[category]));
problems.push(...grantReachProblems(reach, mappedReach), ...anchorProblems(notCarriedYet));
for (const problem of problems) console.error(`  ${problem}`);
check("every census item is mapped exactly once and every mapping and source anchor is live", !problems.length);

const control = {
  endpoint: "fixture", name: "answer", output: { anyOf: [
    { properties: { rows: { items: { properties: { targetPrincipal: {}, count: {} } } } } },
    { properties: { rows: { items: { properties: { targetPrincipal: {}, channel: {} } } } } },
  ] },
};
check("nested arrays and alternative branches produce distinct governed paths, not arbitrary fields",
  answerFields(control).join(", ") === ".rows[].channel, .rows[].targetPrincipal");
check("rollup counts do not hide missing per-fixture grant reach", grantReachProblems(new Map([["row", new Set(["new"])]]), { row: ["old"] }).length === 2);

if (problems.length === 0 && serveSites.length === 0) {
  const profiles = new Set(grantRows.map(({ profile }) => profile)).size;
  console.log(`  Broker grant rows: ${grantRows.length} across ${profiles} profile variants (${census.grants.size} distinct normalized rows)`);
  console.log(`  Declared commands: ${census.commands.size}`);
  console.log(`  Governed answer fields: ${census.fields.size}`);
  console.log(`  Delivering commands: ${census.delivers.size}`);
  console.log(`  Hand-kept paths: ${notCarriedYet.length}`);
}
finish();
