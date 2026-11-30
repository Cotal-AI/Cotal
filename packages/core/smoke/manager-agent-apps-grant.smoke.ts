import { parseAgentFileSource } from "../src/agent-file.js";
import * as grants from "../src/endpoint-grants.js";
import { permissionsFor } from "../src/provision.js";
import { DEFAULT_AGENT } from "../../../implementations/cli/src/lib/default-persona.js";

const SPACE = "agent_apps_scope";
const OWNER = `u_${"a".repeat(26)}`;
const ACTOR = "web";
const UID = "a".repeat(26);
const IID = "b".repeat(26);
const principal = { owner: OWNER, actor: ACTOR, connId: "agentappscheck", lifecycleUid: UID };

const exportedScope = (grants as Record<string, unknown>).MANAGER_AGENT_APPS_SCOPE;
const exportedCommand = (grants as Record<string, unknown>).MANAGER_AGENT_APPS_COMMAND;
const scopeToken = typeof exportedScope === "string" ? exportedScope : "agent-apps";

const rows = (scope: string[]) => ((permissionsFor("manager-caller", SPACE, principal, {
  capabilities: scope, lifecycleUid: UID, managerInstanceId: IID,
}) as { pub?: { allow?: string[] } }).pub?.allow ?? []);

type ManagerRow = { route: "inst" | "one" | "all"; instanceId: string | undefined; command: string };
const managerPubRows = (allow: string[]): ManagerRow[] => allow.flatMap((row): ManagerRow[] => {
  const inst = /\.ep(?:\.v1)?\.inst\.manager\.([^.]+)\.([^.]+)\./.exec(row);
  if (inst) return [{ route: "inst" as const, instanceId: inst[1]!, command: inst[2]! }];
  const other = /\.ep(?:\.v1)?\.(one|all)\.manager\.([^.]+)\./.exec(row);
  if (other) return [{ route: other[1] as "one" | "all", instanceId: undefined, command: other[2]! }];
  return [];
});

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

cell(
  "C01 core exports MANAGER_AGENT_APPS_SCOPE and MANAGER_AGENT_APPS_COMMAND as agent-apps",
  exportedScope === "agent-apps" && exportedCommand === "agent-apps",
  { exportedScope, exportedCommand },
);

const granted = managerPubRows(rows([scopeToken]));
cell(
  "C02 agent-apps grants one exact pinned agent-apps row and no one or all route",
  granted.filter((row) => row.command === "agent-apps" && row.route === "inst" && row.instanceId === IID).length === 1
    && granted.every((row) => row.route === "inst" && row.instanceId === IID),
  granted,
);

cell(
  "C03 agent-apps adds no Manager command besides describe, baseline self calls and agent-apps",
  granted.some((row) => row.command === "agent-apps")
    && granted.every((row) => ["describe", "stop", "turn-participate", "turn-pending", "turn-yield", "turn-unconfirmed", "run-answer", "agent-apps"].includes(row.command)),
  granted,
);

for (const scope of [[], ["spawn"], ["run"], ["admin"], ["machine-vitals"], ["spawn", "run", "admin", "machine-vitals"]]) {
  const seen = managerPubRows(rows(scope));
  cell(
    `C04 ${scope.join("+") || "empty scope"} does not imply agent-apps`,
    seen.every((row) => row.command !== "agent-apps"),
    seen.filter((row) => row.command === "agent-apps"),
  );
}

const nonCallerProfiles = (["agent", "control-caller-privileged", "control-caller-admin", "deployer"] as const).flatMap((profile) => {
  const allow = ((permissionsFor(profile, SPACE, principal, {
    capabilities: ["spawn", "run", "admin", "agent-apps"], lifecycleUid: UID,
  }) as { pub?: { allow?: string[] } }).pub?.allow ?? []);
  return managerPubRows(allow).filter((row) => row.command === "agent-apps").map((row) => ({ profile, ...row }));
});
cell(
  "C05 standing agent and operator instrument profiles carry no agent-apps row",
  nonCallerProfiles.length === 0,
  nonCallerProfiles,
);

const parsedDefault = parseAgentFileSource(DEFAULT_AGENT, "default.md");
cell(
  "C06 the seeded default persona carries spawn, run and agent-apps",
  Array.isArray(parsedDefault.capabilities)
    && parsedDefault.capabilities.includes("spawn")
    && parsedDefault.capabilities.includes("run")
    && parsedDefault.capabilities.includes("agent-apps"),
  parsedDefault.capabilities,
);

const total = passed + failed;
console.log(`manager agent-apps grant smoke: ${passed} passed, ${failed} failed, ${total} total`);
console.log(`COTAL_SMOKE_SENTINEL cells=${total} passed=${passed} failed=${failed}`);
if (failed > 0 || total !== 11) process.exitCode = 1;
