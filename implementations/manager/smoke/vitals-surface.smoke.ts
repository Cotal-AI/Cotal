import { readFileSync } from "node:fs";
import { MANAGER_READ_COMMANDS } from "../../../packages/core/src/endpoint-grants.js";
import {
  MANAGER_CONTRACTS,
  managerClusterDocument,
  managerShippedSurface,
} from "../src/manager-service-contract.js";

let passed = 0;
let failed = 0;
const cell = (name: string, ok: boolean, seen?: unknown) => {
  if (ok) {
    passed++;
    console.log(`PASS ${name}`);
    return;
  }
  failed++;
  console.log(`FAIL ${name}${seen === undefined ? "" : ` - ${JSON.stringify(seen)}`}`);
};

const document = managerClusterDocument();
const surface = managerShippedSurface();
const vitalsCommands = document.commands.filter((command) => command.name === "vitals");
const vitalsCapabilities = document.commands.filter((command) => command.capability === "manager.vitals");
const compiledVitals = Object.keys(MANAGER_CONTRACTS).filter((name) => name === "vitals");
const managerReadVitals = MANAGER_READ_COMMANDS.filter((name) => String(name) === "vitals");

console.log(JSON.stringify({
  commandCount: surface.commandCount,
  compiledContractCount: Object.keys(MANAGER_CONTRACTS).length,
  capabilityLabelCount: new Set(document.commands.map((command) => command.capability)).size,
  vitalsCommandCount: vitalsCommands.length,
  vitalsCapabilityCount: vitalsCapabilities.length,
  compiledVitalsCount: compiledVitals.length,
  managerReadVitalsCount: managerReadVitals.length,
}));

cell("the shipped Manager surface declares one dedicated vitals command",
  vitalsCommands.length === 1 && vitalsCommands[0]?.targeted === false,
  vitalsCommands);
cell("the dedicated command uses the separate manager.vitals capability",
  vitalsCapabilities.length === 1 && vitalsCapabilities[0]?.name === "vitals",
  vitalsCapabilities);
cell("the generic caller contract table compiles the vitals command",
  compiledVitals.length === 1,
  compiledVitals);
cell("vitals does not change the existing manager.read command family",
  managerReadVitals.length === 0,
  managerReadVitals);

const validate = MANAGER_CONTRACTS.vitals!.output.validate;
const windowsSample = { sampledAt: "2026-12-28T16:00:00.000Z", cpu: { logicalCount: 8, utilisationPercent: 0, intervalMs: 250 },
  unavailable: { loadAverage: "unsupported", memory: "unmeasurable", filesystems: "unmeasurable" } };
cell("revision 75 validates partial Windows results and rejects a ratio without its window",
  document.revision === 75 && validate(windowsSample) && !validate({ ...windowsSample, cpu: { logicalCount: 8, utilisationPercent: 0 } }) &&
    !validate({ ...windowsSample, unavailable: { memory: "private error text" } }));
cell("vitals remains a one-shot command and refuses watch input",
  MANAGER_CONTRACTS.vitals!.input.validate(null) && !MANAGER_CONTRACTS.vitals!.input.validate({ watch: true }));

const spec = readFileSync(new URL("../../../SPEC.md", import.meta.url), "utf8");
const specRevision = Number(/^The Manager cluster revision is (\d+)\./m.exec(spec)?.[1]);
cell("the Manager revision agrees with SPEC, which names the revision that changed the vitals output",
  specRevision === document.revision && spec.includes("Revision 73 changes the `vitals` output"),
  { specRevision, contractRevision: document.revision });

const unavailable = { cpuCount: "unmeasurable", cpuUtilisation: "unmeasurable", ...windowsSample.unavailable };
const complete = { sampledAt: windowsSample.sampledAt,
  cpu: { ...windowsSample.cpu, load1: 0.25, load5: 0.5, load15: 0.75 },
  memory: { totalBytes: 16_000, availableBytes: 4_000 }, filesystems: [] };
cell("vitals rejects silently omitted readings", !validate({ sampledAt: windowsSample.sampledAt, cpu: {} }));
cell("vitals rejects each reading that also claims to be unavailable",
  Object.entries(unavailable).every(([name, reason]) => !validate({ ...complete, unavailable: { [name]: reason } })));
cell("vitals rejects an empty unavailable map", !validate({ ...complete, unavailable: {} }));
cell("vitals accepts complete readings or explicit unavailability",
  validate(complete) && validate({ sampledAt: windowsSample.sampledAt, cpu: {}, unavailable }));

console.log(`manager vitals surface smoke: ${passed} passed, ${failed} failed, ${passed + failed} total`);
if (failed) process.exitCode = 1;
