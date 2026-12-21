/**
 * The `call` forbids an issuer hands the mint, lowered to broker rows (SPEC 15.4, the call paragraph).
 * Plain data in, plain data out: core knows no rule, tag or evaluator. With none given, `permissionsFor`
 * returns the rows its profile built, untouched.
 *
 * A forbid names one endpoint instance and 1 to 16 of its commands. For each command the credential
 * gets a publish deny on every request form that can reach that instance: the class rail `one`, the
 * scatter rail `all`, the instance rail `inst` for that instance, each on the legacy and the versioned
 * rail, and the journal subject `epj`. A deny closes a form whatever broader allow a builder adds.
 * The allow rows those denies wholly cover are dropped as well. The class forms cannot be confined to
 * one instance, because the queue group routes them to any instance and scatter reaches every one, so
 * for them the deny covers the endpoint and command as a whole.
 */
import { assertCommandToken, endpointToken, EP_RAIL_V1 } from "./endpoint-subjects.js";
import { assertLifecycleToken, spacePrefix, subjectPatternCovers } from "./subjects.js";

export interface CallForbid {
  /** The endpoint name, as the request rails spell it. */
  readonly endpoint: string;
  readonly instanceId: string;
  /** 1 to 16 distinct command names. */
  readonly commands: readonly string[];
}

const MAX_COMMANDS = 16;

function denyPatterns(space: string, forbid: CallForbid): string[] {
  const endpoint = endpointToken(forbid.endpoint);
  const instance = assertLifecycleToken(forbid.instanceId, "instanceId");
  const { commands } = forbid;
  if (commands.length < 1 || commands.length > MAX_COMMANDS || new Set(commands).size !== commands.length)
    throw new Error(`permissionsFor: a call forbid on "${forbid.endpoint}" names 1 to ${MAX_COMMANDS} distinct commands`);
  const prefix = spacePrefix(space);
  return commands.flatMap((command) => {
    const cmd = assertCommandToken(command);
    return [
      ...["ep", `ep.${EP_RAIL_V1}`].flatMap((rail) => [
        `${prefix}.${rail}.one.${endpoint}.${cmd}.>`,
        `${prefix}.${rail}.all.${endpoint}.${cmd}.>`,
        `${prefix}.${rail}.inst.${endpoint}.${instance}.${cmd}.>`,
      ]),
      `${prefix}.epj.${endpoint}.${cmd}.>`,
    ];
  });
}

function strings(value: unknown, what: string): string[] {
  if (!Array.isArray(value) || !value.every((row): row is string => typeof row === "string"))
    throw new Error(`permissionsFor: call forbids need ${what} to be a list of strings`);
  return value;
}

function forbidList(value: unknown): readonly CallForbid[] {
  if (!Array.isArray(value) || !value.every((item): item is CallForbid => typeof item === "object" && item !== null))
    throw new Error("permissionsFor: callForbids must be an array of call forbids");
  return value;
}

/**
 * The permissions with every call forbid lowered into the publish side: denies added, the allow rows they cover dropped.
 * Throws whenever no publish allow row is left, an empty `pub.allow` on the way in included. NATS reads an empty `pub.allow` as
 * no allow restriction, so a credential left with none would publish anywhere a deny does not name (SPEC 15.4: an empty allow list
 * MUST NOT become an unrestricted grant).
 */
export function lowerCallForbids(space: string, permissions: Record<string, unknown>, forbids: unknown): Record<string, unknown> {
  const list = forbidList(forbids);
  const denied = list.flatMap((forbid) => denyPatterns(space, forbid));
  const pub = permissions.pub;
  if (typeof pub !== "object" || pub === null) throw new Error("permissionsFor: call forbids need a publish row set to lower into");
  const allow = strings(Reflect.get(pub, "allow"), "pub.allow");
  const deny = Reflect.get(pub, "deny") === undefined ? [] : strings(Reflect.get(pub, "deny"), "pub.deny");
  const kept = allow.filter((row) => !denied.some((pattern) => subjectPatternCovers(pattern, row)));
  if (kept.length === 0)
    throw new Error("permissionsFor: callForbids leave no publish allow row, and an empty allow list would be read as no restriction (SPEC 15.4)");
  if (list.length === 0) return permissions;
  return { ...permissions, pub: { ...pub, allow: kept, deny: [...new Set([...deny, ...denied])] } };
}
