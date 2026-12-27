/** The delegation bound: a grant is tested against the spawner's evidence at the spawner's own
 *  coordinate, and each part it does not hold is named. Each ceiling here is the evidence an agent
 *  mint records (provision.ts imports the minted permissions verbatim). No broker. */
import { createSpaceAuth, mintConnectionEvictorCreds, mintCreds, mintPublicUserJwt, permissionsFor, provisionAgent, provisionAgentDurables, type DurableProvisioner, type MintOpts, type Profile } from "../src/provision.js";
import { mintLifecycleUid, newIdentity } from "../src/index.js";
import { decodeChannelGrantClaims, projectChannelGrants } from "../src/channel-grants.js";
import type { IssuanceSeam } from "../src/issued-authority.js";
import { importNativeSubjectPermissions, issuedPermitsPattern, issuedPermitsSubject, mintAcceptedToken, mintGeneration, type IssuedEvidence, type IssuedSubjectPermissions } from "../src/issued-authority.js";
import { capabilityWithin, grantOverreach, grantParts, issuedSpawnerStanding, type DelegatedGrant, type GrantOverreach } from "../src/grant-bound.js";
import type { IssuedCaller } from "../src/endpoint-subjects.js";
import { instanceOnlyManagerCapabilities, operatorInstrumentCapabilities, runCallerCapabilities, type EpCapability } from "../src/endpoint-grants.js";
import { CHANNEL_DEFAULTS_KEY, channelBucket, channelInAllow, chatHistDurable, chatStream, chatSubject, DEV_OWNER, resolveReadAcl, spacePrefix } from "../src/subjects.js";
import { lowerPersonaEndpoints } from "../src/persona-endpoints.js";
import { legacyPluginChannelFilters, PLUGIN_CHANNEL_ROOT, PLUGIN_FANOUT_DURABLE, pluginChannelStream, pluginChannelSubject } from "../src/plugin-channel-route.js";
import { PLUGIN_CHANNEL_PROJECTION_KEY } from "../src/plugin-channel-projection.js";
import { pluginChannelSpaceStateSubject } from "../src/plugin-channel-space-state.js";
import { withLegacyPluginChannelDeny } from "../src/provision-permission-builders.js";

let pass = 0;
let fail = 0;
const ok = (name: string, cond: boolean, extra?: unknown) => {
  if (!cond) {
    fail++;
    console.log(`  ✗ FAIL: ${name}${extra !== undefined ? ` — ${JSON.stringify(extra)}` : ""}`);
    return;
  }
  pass++;
  console.log(`  ✓ ${name}`);
};

const space = "gb";
const caller: IssuedCaller = {
  owner: "local",
  actor: "UPARENTACTOR0000000000000000000000000000000000000000000",
  uid: "u0000000000000000000000000",
  generation: mintGeneration(Math.floor(Date.now() / 1000) + 3600),
} as IssuedCaller;

/** The evidence the spawner's own mint records, for a spawner holding `opts`. */
const evidence = (opts: Omit<MintOpts, "lifecycleUid" | "issued">): IssuedSubjectPermissions =>
  importNativeSubjectPermissions(permissionsFor("agent", space,
    { owner: caller.owner, actor: caller.actor, connId: caller.actor, lifecycleUid: caller.uid },
    { ...opts, lifecycleUid: caller.uid, issued: { generation: caller.generation, acceptedToken: mintAcceptedToken() } }));

const over = (ceiling: IssuedSubjectPermissions, grant: DelegatedGrant) => grantOverreach(space, caller, ceiling, grant);
const names = (o: GrantOverreach[]) => o.map((x) => `${x.field}:${x.value}`).sort();
const same = (a: string[], b: string[]) => JSON.stringify(a) === JSON.stringify(b);

console.log("channels");
{
  const c = evidence({ allowSubscribe: ["review", "ops"], allowPublish: ["review"] });
  ok("a grant inside the spawner's channels is within", over(c, { allowSubscribe: ["review"], allowPublish: ["review"] }).length === 0);
  const o = names(over(c, { allowSubscribe: ["review"], allowPublish: ["review", "ops"] }));
  ok("posting where the spawner may only read is named", same(o, ["allowPublish:ops"]), o);
  const r = names(over(c, { allowSubscribe: ["general"] }));
  ok("reading a channel the spawner cannot read is named", same(r, ["allowSubscribe:general"]), r);
  const s = names(over(c, { subscribe: ["general"] }));
  ok("a subscribe-only grant is folded into the read ACL and bounded", same(s, ["allowSubscribe:general"]), s);
}

console.log("wildcards");
{
  const narrow = evidence({ allowSubscribe: ["review.pua"] });
  const o = names(over(narrow, { allowSubscribe: ["review.>"] }));
  ok("a wildcard wider than the spawner's concrete channel is refused", same(o, ["allowSubscribe:review.>"]), o);
  const wide = evidence({ allowSubscribe: ["review.>"], allowPublish: ["review.>"] });
  ok("a concrete channel under the spawner's wildcard is within", over(wide, { allowSubscribe: ["review.pua"], allowPublish: ["review.pua"] }).length === 0);
  const e = names(over(evidence({ allowSubscribe: ["review"] }), { allowSubscribe: ["events.>"] }));
  ok("an event-channel wildcard the spawner does not hold is refused", same(e, ["allowSubscribe:events.>"]), e);
}

console.log("routed channels");
{
  const linear = `${PLUGIN_CHANNEL_ROOT}.linear.>`;
  const resource = `${PLUGIN_CHANNEL_ROOT}.linear.one`;
  const other = `${PLUGIN_CHANNEL_ROOT}.other.one`;
  const routed = (read: string[], post = read) => evidence({ pluginChannelsEnabled: true, allowSubscribe: read, allowPublish: post });
  const requested = (channel: string) => ({ allowSubscribe: [channel], allowPublish: [channel] });
  const check = (ceiling: IssuedSubjectPermissions, channel: string) => grantOverreach(space, caller, ceiling, requested(channel), true).length;
  ok("routed chat wildcard can be delegated with the same reserved-root deny", check(routed([">"]), ">") === 0);
  ok("routed chat wildcard does not delegate plugin access", check(routed([">"]), resource) === 2);
  ok("a plugin grant delegates a covered concrete resource", check(routed([linear]), resource) === 0);
  ok("a plugin grant does not delegate access on another plugin", check(routed([linear]), other) === 2);
  ok("disabled space still treats a reserved-looking name as ordinary chat", over(evidence(requested(">")), requested(resource)).length === 0);
  ok("literal plugin identity, not a root wildcard, selects an isolated grant", channelInAllow([linear], resource, true)
    && !channelInAllow(["*.>"], resource, true) && !channelInAllow([`${PLUGIN_CHANNEL_ROOT}.*.>`], resource, true));
  ok("ordinary channel wildcard does not interfere with an explicit boot subscription", resolveReadAcl([resource], [">", linear], true).includes(linear));
  for (const invalid of [PLUGIN_CHANNEL_ROOT, `${PLUGIN_CHANNEL_ROOT}.>`, `${PLUGIN_CHANNEL_ROOT}.*.>`]) {
    let rejected = false;
    try { routed([invalid]); } catch { rejected = true; }
    ok(`routed mint refuses an unmappable grant ${invalid}`, rejected);
    ok(`the same spelling remains a legacy chat grant when routing is off: ${invalid}`, over(evidence(requested(">")), requested(invalid)).length === 0);
  }
}

console.log("profile isolation");
{
  const pr = { owner: caller.owner, actor: caller.actor, connId: caller.actor, lifecycleUid: caller.uid };
  const pluginStream = pluginChannelStream(space);
  for (const [direction, rows] of [
    ["pub", { sub: { allow: ["probe.allowed"] } }],
    ["sub", { pub: { allow: ["probe.allowed"] }, sub: { allow: [] } }],
    ["pub", { pub: { deny: [">"] }, sub: { allow: ["probe.allowed"] } }],
  ] as const) {
    let reason = "";
    try { withLegacyPluginChannelDeny(space, rows, true); } catch (e) { reason = String(e); }
    ok(`routed wrapper refuses implicit ${direction} allow`, reason.includes(`explicit nonempty ${direction}.allow`));
    ok(`off wrapper leaves ${direction} bytes alone`, withLegacyPluginChannelDeny(space, rows, false) === rows);
  }
  const routedProbe = importNativeSubjectPermissions(permissionsFor("probe", space, pr, { pluginChannelsEnabled: true }));
  ok("the routed probe still denies all publishes", !issuedPermitsSubject(routedProbe.publish, "probe.allowed"));
  const reserved = legacyPluginChannelFilters(space);
  const offName = `${PLUGIN_CHANNEL_ROOT}.*.>`;
  const disabledAgent = permissionsFor("agent", space, pr, { pluginChannelsEnabled: false, allowSubscribe: [offName], allowPublish: [offName] });
  const legacyRows = disabledAgent as { pub: { allow: string[]; deny?: string[] }; sub: { allow: string[]; deny?: string[] } };
  const legacyRead = chatSubject(space, "*", "*", offName);
  const legacyReader = chatHistDurable(pr.owner, pr.actor, pr.lifecycleUid);
  ok("off-state agent keeps the native legacy publish, subscription and filtered history rows",
    legacyRows.pub.allow.includes(chatSubject(space, pr.owner, pr.actor, offName))
    && legacyRows.sub.allow.includes(legacyRead)
    && legacyRows.pub.allow.includes(`$JS.API.CONSUMER.CREATE.${chatStream(space)}.${legacyReader}.${legacyRead}`)
    && reserved.every(row => !legacyRows.pub.deny?.includes(row) && !legacyRows.sub.deny?.includes(row)));
  for (const profile of ["agent", "observer", "admin", "operator", "supervisor", "purger", "provisioner", "delivery"] as const) {
    const off = permissionsFor(profile, space, pr, { pluginChannelsEnabled: false });
    const unspecified = permissionsFor(profile, space, pr, {});
    const on = permissionsFor(profile, space, pr, { pluginChannelsEnabled: true });
    ok(`${profile}: off-state and legacy permission rows are identical`, JSON.stringify(off) === JSON.stringify(unspecified));
    const rows = on as { pub: { allow?: string[]; deny: string[] }; sub: { allow?: string[]; deny: string[] } };
    ok(`${profile}: routed permissions explicitly deny native legacy plugin access`, reserved.every(filter => rows.pub.deny.includes(filter) && rows.sub.deny.includes(filter)));
    const issued = importNativeSubjectPermissions({ pub: rows.pub, sub: rows.sub });
    const sample = pluginChannelSubject(space, pr.owner, pr.actor, `${PLUGIN_CHANNEL_ROOT}.linear.inbox`);
    ok(`${profile}: no implicit access to a plugin publish or subscription`, !issuedPermitsSubject(issued.publish, sample) && !issuedPermitsSubject(issued.subscribe, sample));
    ok(`${profile}: only provisioner and delivery may inspect plugin stream metadata`,
      issuedPermitsSubject(issued.publish, `$JS.API.STREAM.INFO.${pluginStream}`) === (profile === "provisioner" || profile === "delivery"));
  }
  const stateSubject = pluginChannelSpaceStateSubject(space);
  const ordinary = importNativeSubjectPermissions(permissionsFor("provisioner", space, pr, {}));
  ok("ordinary off-space provisioner cannot write the protected routing key", !issuedPermitsSubject(ordinary.publish, stateSubject));

  const teardown = (transferStreams: string[]) =>
    importNativeSubjectPermissions(permissionsFor("teardown", space, pr, { transferStreams })).publish;
  const verbs = ["INFO", "DELETE"].map(verb => `$JS.API.STREAM.${verb}.${pluginStream}`);
  const scan = teardown([]);
  ok("teardown enumeration does not grant the unobserved plugin history stream",
    issuedPermitsSubject(scan, "$JS.API.STREAM.NAMES") && verbs.every(row => !issuedPermitsSubject(scan, row)));
  const observed = teardown([pluginStream]);
  ok("an observed plugin history stream grants only its exact info and delete requests",
    verbs.every(row => issuedPermitsSubject(observed, row))
    && !issuedPermitsSubject(observed, `$JS.API.STREAM.MSG.GET.${pluginStream}`)
    && !issuedPermitsSubject(observed, `$JS.API.STREAM.DELETE.${pluginChannelStream("another-space")}`));
  let refusedForeignStream = false;
  try { teardown([pluginChannelStream("another-space")]); } catch { refusedForeignStream = true; }
  ok("teardown rejects a plugin history stream belonging to another space", refusedForeignStream);

  const quiescence = (pluginChannelsEnabled: boolean) => importNativeSubjectPermissions(
    permissionsFor("space-quiescence-reader", space, pr, { pluginChannelsEnabled })).publish;
  const fanoutInfo = `$JS.API.CONSUMER.INFO.${pluginStream}.${PLUGIN_FANOUT_DURABLE}`;
  const offReader = quiescence(false), onReader = quiescence(true);
  ok("off-space quiescence does not inspect plugin history or its fan-out",
    !issuedPermitsSubject(offReader, `$JS.API.STREAM.INFO.${pluginStream}`) && !issuedPermitsSubject(offReader, fanoutInfo));
  ok("routed quiescence can inspect only plugin history and the stock fan-out, without pulling messages",
    issuedPermitsSubject(onReader, `$JS.API.STREAM.INFO.${pluginStream}`) && issuedPermitsSubject(onReader, fanoutInfo)
    && !issuedPermitsSubject(onReader, `$JS.API.CONSUMER.INFO.${pluginStream}.other`)
    && !issuedPermitsSubject(onReader, `$JS.API.CONSUMER.MSG.NEXT.${pluginStream}.${PLUGIN_FANOUT_DURABLE}`)
    && !issuedPermitsSubject(onReader, `$JS.API.STREAM.MSG.GET.${pluginStream}`));
}

console.log("removed mint option");
{
  const pr = { owner: caller.owner, actor: caller.actor, connId: caller.actor, lifecycleUid: caller.uid };
  // Typecheck half: MintOpts does not declare the option, so tsc fails here if it comes back.
  // @ts-expect-error initializePluginChannelState is not a mint option
  const declared: MintOpts = { initializePluginChannelState: true };
  // @ts-expect-error nor with no value: an own name is refused below whatever it holds
  const unset: MintOpts = { initializePluginChannelState: undefined };
  // Run half: a caller that still passes the option is refused.
  const removed = "the mint option initializePluginChannelState was removed and nothing replaces it";
  const outcome = async (call: () => unknown): Promise<string> => {
    try { await call(); return "accepted"; } catch (e) { return e instanceof Error ? e.message : String(e); }
  };
  const auth = await createSpaceAuth(space);
  let provisioned = 0;
  const reach = async () => { provisioned++; };
  const provisioner: DurableProvisioner = { provisionDmInbox: reach, provisionDlvInbox: reach, commitAcl: reach, reissueAcl: reach, provisionTaskQueue: reach };
  // Each entry with the options it needs to succeed, so that only the removed option can stop it.
  const calls: [string, MintOpts, (opts: MintOpts) => unknown][] = [
    ["permissionsFor provisioner", {}, opts => permissionsFor("provisioner", space, pr, opts)],
    ["permissionsFor channel-writer", {}, opts => permissionsFor("channel-writer", space, pr, opts)],
    ["mintCreds provisioner", {}, opts => mintCreds(auth, newIdentity(), "provisioner", opts)],
    ["mintCreds channel-writer", {}, opts => mintCreds(auth, newIdentity(), "channel-writer", opts)],
    // Builds its rows without permissionsFor, so only the check on the signing path reaches it.
    ["mintConnectionEvictorCreds", {}, opts => mintConnectionEvictorCreds(auth, newIdentity(), opts)],
    ["mintPublicUserJwt presence-keeper", { presenceKeeper: { owner: caller.owner, actor: caller.actor, lifecycleUid: caller.uid } },
      opts => mintPublicUserJwt(auth, newIdentity().id, "presence-keeper", opts)],
    ["provisionAgent", { lifecycleUid: caller.uid }, opts => provisionAgent(provisioner, auth, newIdentity(), opts)],
    ["provisionAgentDurables", {}, opts => provisionAgentDurables(provisioner, { owner: caller.owner, actor: caller.actor, lifecycleUid: caller.uid }, opts)],
  ];
  for (const [label, base, call] of calls) {
    const before = provisioned;
    const refused = await outcome(() => call(Object.assign({}, base, declared)));
    ok(`${label}: the removed mint option is refused by name`, refused === removed, refused);
    const valueless = await outcome(() => call(Object.assign({}, base, unset)));
    ok(`${label}: the removed mint option set to undefined is refused by name`, valueless === removed, valueless);
    const inherited = await outcome(() => call(Object.assign(Object.create(declared) as MintOpts, base)));
    ok(`${label}: the removed mint option inherited with a value is refused by name`, inherited === removed, inherited);
    let reads = 0;
    const vanishing = Object.defineProperty({ ...base }, "initializePluginChannelState", { configurable: true, enumerable: true,
      get() { reads++; delete (this as Record<string, unknown>).initializePluginChannelState; return undefined; } }) as MintOpts;
    const unread = await outcome(() => call(vanishing));
    ok(`${label}: an own accessor that removes itself is refused by name without being read`,
      unread === removed && reads === 0, { unread, reads });
    for (const [kind, installs] of [["would install an own value", true], ["would return undefined", false]] as const) {
      let gets = 0;
      const prototype = Object.defineProperty({}, "initializePluginChannelState", { get() {
        gets++;
        if (installs) Object.defineProperty(this, "initializePluginChannelState", { value: true });
        return undefined;
      } });
      const got = await outcome(() => call(Object.assign(Object.create(prototype) as MintOpts, base)));
      ok(`${label}: an inherited accessor that ${kind} is refused by name without being read`,
        got === removed && gets === 0, { got, gets });
    }
    const reached = provisioned - before;
    const blank = await outcome(() => call(Object.assign(Object.create(unset) as MintOpts, base)));
    ok(`${label}: control: the name inherited with no value is accepted`, blank === "accepted", blank);
    const control = await outcome(() => call({ ...base }));
    ok(`${label}: control: the same call without it is accepted`, control === "accepted", control);
    if (label.startsWith("provisionAgent"))
      ok(`${label}: the 6 refused calls reach no provisioner method, and the 2 accepted calls reach 4`,
        reached === 0 && provisioned - before === 4, { reached, total: provisioned - before });
  }
}

console.log("plugin channel records");
{
  const pr = { owner: caller.owner, actor: caller.actor, connId: caller.actor, lifecycleUid: caller.uid };
  const record = `$KV.${channelBucket(space)}.${PLUGIN_CHANNEL_PROJECTION_KEY}`;
  const otherKey = `$KV.${channelBucket(space)}.${CHANNEL_DEFAULTS_KEY}`;
  const runMediator = { endpoint: "manager", runId: "run-gb", takeoverId: "tk000001", instanceId: "i".repeat(26), epoch: 1 };
  const profiles: [Profile, MintOpts][] = [["channel-writer", {}], ["channel-purger", {}], ["teardown", {}], ["provisioner", {}], ["run-mediator", { runMediator }]];
  let denied = 0, allowed = 0;
  for (const [profile, opts] of profiles) {
    const [off, on] = [false, true].map(pluginChannelsEnabled =>
      importNativeSubjectPermissions(permissionsFor(profile, space, pr, { ...opts, pluginChannelsEnabled })).publish);
    const denies = same([...off!.deny], [record]) && on!.deny.includes(record)
      && !issuedPermitsSubject(off!, record) && !issuedPermitsSubject(on!, record);
    const keeps = issuedPermitsSubject(off!, otherKey) && issuedPermitsSubject(on!, otherKey);
    if (denies) denied++;
    if (keeps) allowed++;
    ok(`${profile}: publish is denied on the client routing record, and off state denies that subject only`, denies, off!.deny);
    ok(`${profile}: control: another key of the channel registry stays publishable`, keeps);
  }
  ok("five profiles deny the client routing record and five keep the other key", denied === 5 && allowed === 5, { denied, allowed });
}

console.log("channel grant projection");
{
  const plugin = `${PLUGIN_CHANNEL_ROOT}.linear.>`;
  const exact = `${PLUGIN_CHANNEL_ROOT}.linear.issue`;
  const principal = { owner: caller.owner, actor: caller.actor, lifecycleUid: caller.uid };
  const scope = { space, mode: "isolated", principal } as const;
  const opts = { allowSubscribe: [">", plugin], allowPublish: [exact], pluginChannelsEnabled: true };
  const routed = evidence(opts);
  const view = projectChannelGrants(routed, scope);
  ok("issued chat and explicit plugin reads retain their distinct native filters", same(view.read.map(({ kind, channel }) => `${kind}:${channel}`), [`chat:>`, `${PLUGIN_CHANNEL_ROOT}:${plugin}`]));
  ok("the routed chat read keeps the reserved-subtree exclusions", same([...view.read[0]!.exclude], [...legacyPluginChannelFilters(space)]));
  ok("an explicit plugin post is pinned to the named principal", view.post.length === 1 && view.post[0]?.subject === pluginChannelSubject(space, principal.owner, principal.actor, exact));
  const pluginReader = view.history.find(row => row.kind === PLUGIN_CHANNEL_ROOT);
  ok("history projection retains exact stream, filter, reader, and lifecycle", pluginReader?.stream === pluginChannelStream(space)
    && pluginReader.subject === pluginChannelSubject(space, "*", "*", plugin) && pluginReader.consumer === chatHistDurable(principal.owner, principal.actor, principal.lifecycleUid)
    && pluginReader.lifecycleUid === principal.lifecycleUid);
  const legacy = projectChannelGrants(evidence({ ...opts, pluginChannelsEnabled: false }), { ...scope, mode: "legacy" });
  ok("reserved-looking names remain ordinary chat when legacy state is supplied", [...legacy.read, ...legacy.post, ...legacy.history].every(row => row.kind === "chat")
    && legacy.read.some(row => row.channel === plugin) && legacy.post.some(row => row.channel === exact));
  const wrong = projectChannelGrants(routed, { ...scope, principal: { ...principal, lifecycleUid: mintLifecycleUid() } });
  ok("an adjacent lifecycle cannot recover a history reader", wrong.history.length === 0);
  ok("static credentials recover their lifecycle from the canonical reader name",
    projectChannelGrants(routed, { ...scope, principal: { owner: principal.owner, actor: principal.actor } }).history.some(row => row.lifecycleUid === principal.lifecycleUid));
  const foreign = projectChannelGrants(routed, { ...scope, principal: { ...principal, actor: "someone-else" } });
  ok("another sender cannot recover the credential's post or history rows", foreign.post.length === 0 && foreign.history.length === 0);
  const operator = projectChannelGrants(importNativeSubjectPermissions({ pub: { allow: [">"] }, sub: { allow: [">"] } }), scope);
  ok("generic native wildcard rules synthesize no plugin or chat tap", operator.read.length === 0 && operator.post.length === 0 && operator.history.length === 0);
  const filter = pluginChannelSubject(space, "*", "*", plugin);
  const stream = pluginChannelStream(space);
  const consumer = chatHistDurable(principal.owner, principal.actor, principal.lifecycleUid);
  const create = `$JS.API.CONSUMER.CREATE.${stream}.${consumer}.${filter}`;
  const readerOps = ["INFO", "MSG.NEXT", "DELETE"].map(verb => `$JS.API.CONSUMER.${verb}.${stream}.${consumer}`);
  const raw = importNativeSubjectPermissions({
    pub: { allow: [`$JS.API.CONSUMER.CREATE.${chatStream(space)}.${consumer}.${filter}`, create, ...readerOps], deny: [`$JS.API.CONSUMER.CREATE.${stream}.>`] },
    sub: { allow: [filter], deny: [pluginChannelSubject(space, "*", "*", exact)] },
  });
  const denied = projectChannelGrants(raw, scope);
  ok("overlapping denies and a history filter from a different stream do not produce a tap", denied.read.length === 0 && denied.history.length === 0);
  const blockedFetch = importNativeSubjectPermissions({ pub: { allow: [create, ...readerOps], deny: [`$JS.API.CONSUMER.MSG.NEXT.${stream}.>`] } });
  ok("a create row without usable pull authority is not a history reader", projectChannelGrants(blockedFetch, scope).history.length === 0);
  const projectionGet = `$JS.API.STREAM.MSG.GET.KV_${channelBucket(space)}`;
  const pr = { ...principal, connId: caller.actor };
  for (const profile of ["agent", "admin", "observer", "operator", "provisioner", "delivery", "manager-caller", "agent-caller", "control-caller-admin", "purger", "supervisor"] as const) {
    const permissions = importNativeSubjectPermissions(permissionsFor(profile, space, pr,
      { ...opts, lifecycleUid: principal.lifecycleUid, managerInstanceId: principal.lifecycleUid }));
    ok(`${profile}: channel registry leader read matches the viewer projection transport`,
      issuedPermitsSubject(permissions.publish, projectionGet) === (["agent", "admin", "observer", "operator", "provisioner", "delivery"] as readonly string[]).includes(profile)
      && issuedPermitsPattern(permissions.subscribe, `_INBOX_${pr.connId}.>`));
    ok(`${profile}: only the explicitly scoped agent yields plugin history`,
      projectChannelGrants(permissions, scope).history.some(row => row.kind === PLUGIN_CHANNEL_ROOT) === (profile === "agent"));
  }
}

console.log("offline channel claims");
{
  const channel = `${PLUGIN_CHANNEL_ROOT}.linear.issue`;
  const principal = { owner: caller.owner, actor: caller.actor };
  const chatRead = chatSubject(space, "*", "*", channel);
  const pluginRead = pluginChannelSubject(space, "*", "*", channel);
  const chatPost = chatSubject(space, principal.owner, principal.actor, channel);
  const pluginPost = pluginChannelSubject(space, principal.owner, principal.actor, channel);
  const permissions = importNativeSubjectPermissions({
    pub: { allow: [chatPost, pluginPost, pluginRead], deny: [pluginPost] },
    sub: { allow: [chatRead, pluginRead, pluginRead, pluginChannelSubject("another-space", "*", "*", channel), ">"],
      deny: [...legacyPluginChannelFilters(space)] },
  });
  const claimed = decodeChannelGrantClaims(permissions, space);
  ok("offline claims keep the same logical spelling on distinct physical rails",
    same(claimed.read.map(row => `${row.kind}:${row.channel}`), [`chat:${channel}`, `${PLUGIN_CHANNEL_ROOT}:${channel}`])
    && same(claimed.read.map(row => row.subject), [chatRead, pluginRead]));
  ok("offline claims preserve publisher pins without reporting effective access",
    same(claimed.post.map(row => row.subject), [chatPost, pluginPost])
    && claimed.post.every(row => row.owner === principal.owner && row.actor === principal.actor)
    && same([...claimed.deny.publish], [pluginPost]) && same([...claimed.deny.subscribe], [...legacyPluginChannelFilters(space)]));
  const isolated = projectChannelGrants(permissions, { space, principal, mode: "isolated" });
  ok("bound projection still rejects stale chat and a denied plugin post",
    same(isolated.read.map(row => row.subject), [pluginRead]) && isolated.post.length === 0);
  const legacy = projectChannelGrants(permissions, { space, principal, mode: "legacy" });
  ok("legacy bound projection still selects only the physical chat rail and honors denies",
    legacy.read.length === 0 && same(legacy.post.map(row => row.subject), [chatPost]));
  const generic = decodeChannelGrantClaims(importNativeSubjectPermissions({}), space);
  ok("offline unrestricted rows do not invent explicit channel claims", generic.read.length === 0 && generic.post.length === 0);
  const stream = pluginChannelStream(space);
  const consumer = chatHistDurable(principal.owner, principal.actor, caller.uid);
  const create = `$JS.API.CONSUMER.CREATE.${stream}.${consumer}.${pluginRead}`;
  const unsafeCreate = importNativeSubjectPermissions({ pub: { allow: [create, `$JS.API.CONSUMER.CREATE.${stream}`, `$JS.API.CONSUMER.CREATE.${chatStream(space)}.${consumer}.${pluginRead}`], deny: [create] } });
  const hints = decodeChannelGrantClaims(unsafeCreate, space, principal).history;
  ok("plugin-only offline create claims supply a lifecycle hint even when denied", hints.length === 1
    && hints[0]?.kind === PLUGIN_CHANNEL_ROOT && hints[0].stream === stream && hints[0].consumer === consumer
    && hints[0].subject === pluginRead && hints[0].lifecycleUid === caller.uid);
  ok("offline history hints require the matching principal and optional lifecycle",
    decodeChannelGrantClaims(unsafeCreate, space).history.length === 0
    && decodeChannelGrantClaims(unsafeCreate, space, { ...principal, actor: "another-actor" }).history.length === 0
    && decodeChannelGrantClaims(unsafeCreate, space, { ...principal, lifecycleUid: mintLifecycleUid() }).history.length === 0);
  ok("a denied history hint cannot become a bound reader", projectChannelGrants(unsafeCreate, { space, principal, mode: "isolated" }).history.length === 0);
}

console.log("role");
{
  const c = evidence({ role: "reviewer" });
  ok("the spawner's own role is within", over(c, { role: "reviewer" }).length === 0);
  const o = names(over(c, { role: "worker" }));
  ok("a role the spawner was not minted is refused", same(o, ["role:worker"]), o);
  ok("role:<r> as a capability token is held when the spawner holds that role", over(c, { capabilities: ["role:reviewer"] }).length === 0);
  const t = names(over(c, { capabilities: ["role:worker"] }));
  ok("role:<r> for another role is refused", same(t, ["capabilities:role:worker"]), t);
  const tokened = evidence({ capabilities: ["role:worker"] });
  ok("a spawner minted the role:<r> token hands that role on", over(tokened, { role: "worker" }).length === 0);
  ok("and the token itself", over(tokened, { capabilities: ["role:worker"] }).length === 0);
  const o2 = names(over(tokened, { role: "reviewer" }));
  ok("but no other role", same(o2, ["role:reviewer"]), o2);
}

console.log("capabilities");
{
  const plain = evidence({});
  const o = names(over(plain, { capabilities: ["spawn"] }));
  ok("spawn from a spawner without it is refused", same(o, ["capabilities:spawn"]), o);
  ok("spawn from a spawn holder is within", over(evidence({ capabilities: ["spawn"] }), { capabilities: ["spawn"] }).length === 0);
  ok("spawn from a run holder is within (run carries the spawn set)", over(evidence({ capabilities: ["run"] }), { capabilities: ["spawn"] }).length === 0);
  const r = names(over(evidence({ capabilities: ["spawn"] }), { capabilities: ["run"] }));
  ok("run from a spawn-only holder is refused", same(r, ["capabilities:run"]), r);
  const a = names(over(evidence({ capabilities: ["spawn", "run"] }), { capabilities: ["admin"] }));
  ok("admin from a non-admin spawner is refused", same(a, ["capabilities:admin"]), a);
  const u = names(over(evidence({ capabilities: ["spawn"] }), { capabilities: ["superuser"] }));
  ok("an unknown token is refused, never read as an empty grant", same(u, ["capabilities:superuser"]), u);
  // The `artifacts` token (A1, draft) delegates like spawn: only a spawner that holds it hands it on,
  // and holding spawn or run does not imply it.
  const art = names(over(evidence({ capabilities: ["spawn", "run"] }), { capabilities: ["artifacts"] }));
  ok("artifacts from a spawner without it is refused, even one holding spawn and run", same(art, ["capabilities:artifacts"]), art);
  ok("artifacts from an artifacts holder is within", over(evidence({ capabilities: ["artifacts"] }), { capabilities: ["artifacts"] }).length === 0);
  ok("artifacts-read from an artifacts holder is within", over(evidence({ capabilities: ["artifacts"] }), { capabilities: ["artifacts-read"] }).length === 0);
  ok("artifacts-read from an artifacts-read holder is within", over(evidence({ capabilities: ["artifacts-read"] }), { capabilities: ["artifacts-read"] }).length === 0);
  const wider = names(over(evidence({ capabilities: ["artifacts-read"] }), { capabilities: ["artifacts"] }));
  ok("artifacts from an artifacts-read holder is refused", same(wider, ["capabilities:artifacts"]), wider);
  const none = names(over(evidence({ capabilities: ["spawn", "run"] }), { capabilities: ["artifacts-read"] }));
  ok("artifacts-read from a spawner with neither token is refused", same(none, ["capabilities:artifacts-read"]), none);
  const launcher = "managerinstance000000000000001";
  const pinned = evidence({ capabilities: ["spawn"], managerInstanceId: launcher });
  ok("launcher-pinned baseline rows do not widen delegated spawn authority",
    over(pinned, { capabilities: ["spawn"] }).length === 0 && over(evidence({ capabilities: ["spawn"] }), { capabilities: ["spawn"] }).length === 0);
}

console.log("ceiling modes");
{
  const all: IssuedSubjectPermissions = { publish: { allow: { mode: "all" }, deny: [] }, subscribe: { allow: { mode: "all" }, deny: [] } };
  ok("an unrestricted ceiling holds every known part", over(all, { allowSubscribe: ["x"], allowPublish: ["x"], role: "r", capabilities: ["spawn", "run", "admin"] }).length === 0);
  const none: IssuedSubjectPermissions = { publish: { allow: { mode: "none" }, deny: [] }, subscribe: { allow: { mode: "none" }, deny: [] } };
  const n = names(over(none, { allowSubscribe: ["x"], allowPublish: ["x"] }));
  ok("a none ceiling holds nothing", same(n, ["allowPublish:x", "allowSubscribe:x"]), n);
  const denied: IssuedSubjectPermissions = { publish: { allow: { mode: "all" }, deny: [`${spacePrefix(space)}.chat.>`] }, subscribe: { allow: { mode: "all" }, deny: [] } };
  const d = names(over(denied, { allowPublish: ["x"] }));
  ok("an overlapping deny refuses", same(d, ["allowPublish:x"]), d);
  const limited = { ...denied.publish, deny: ["space.private.>"] };
  ok("a raw filter overlapping a broker deny is refused", !issuedPermitsPattern(limited, "space.>"));
  ok("a delegated grant may retain the same deny", issuedPermitsPattern(limited, "space.>", ["space.private.>"]));
  ok("a narrower exclusion cannot remove the parent's entire deny", !issuedPermitsPattern(limited, "space.>", ["space.private.one"]));
  ok("an exclusion cannot make up for a missing parent allow", !issuedPermitsPattern(none.publish, "space.>", ["space.private.>"]));
  ok("the empty grant is within any ceiling", over(none, {}).length === 0);
}

console.log("parts (no evidence)");
{
  const p = names(grantParts({ subscribe: ["review"], allowPublish: ["ops"], role: "worker", capabilities: ["spawn", "superuser"] }));
  ok("every part of a grant is named, an unknown token included", same(p, ["allowPublish:ops", "allowSubscribe:review", "capabilities:spawn", "capabilities:superuser", "role:worker"]), p);
  ok("an empty grant has no parts", grantParts({}).length === 0);
}

console.log("standing (static spawner)");
{
  const mint = (profile: "agent" | "control-caller-privileged" | "control-caller-admin" | "deployer", opts: Omit<MintOpts, "lifecycleUid" | "issued"> = {}) =>
    importNativeSubjectPermissions(permissionsFor(profile, space,
      { owner: caller.owner, actor: caller.actor, connId: caller.actor, lifecycleUid: caller.uid },
      { ...opts, lifecycleUid: caller.uid, issued: { generation: caller.generation, acceptedToken: mintAcceptedToken() } }));
  const source = { space, bucket: "cotal_static_lifecycle_gb", key: "slot.x" };
  const ev = (permissions: IssuedSubjectPermissions, sourced: boolean): IssuedEvidence => ({
    version: 1,
    ref: { space, owner: caller.owner, actor: caller.actor, uid: caller.uid, generation: caller.generation },
    sources: sourced ? [source] : [],
    permissions,
    ...(sourced ? {} : { expiresAt: Math.floor(Date.now() / 1000) + 300 }),
  });
  ok("the privileged instrument is an instrument", issuedSpawnerStanding(ev(mint("control-caller-privileged"), false)) === "instrument");
  ok("the admin instrument is an instrument", issuedSpawnerStanding(ev(mint("control-caller-admin"), false)) === "instrument");
  ok("a source-free deployer is an instrument", issuedSpawnerStanding(ev(mint("deployer"), false)) === "instrument");
  ok("a source-free agent (fixed expiry) stays bounded: it holds its own presence key", issuedSpawnerStanding(ev(mint("agent", { allowSubscribe: ["review"] }), false)) === "bounded");
  ok("a managed agent is bounded", issuedSpawnerStanding(ev(mint("agent", { capabilities: ["spawn"] }), true)) === "bounded");
  ok("an agent holding the admin set is admin", issuedSpawnerStanding(ev(mint("agent", { capabilities: ["admin"] }), true)) === "admin");
  ok("a sourced instrument shape is not an instrument", issuedSpawnerStanding(ev(mint("control-caller-privileged"), true)) === "bounded");
  const mcPerms = importNativeSubjectPermissions(permissionsFor("manager-caller", space,
    { owner: caller.owner, actor: caller.actor, connId: caller.actor, lifecycleUid: caller.uid },
    { lifecycleUid: caller.uid, managerInstanceId: "inst0000000000000000000000a1", capabilities: ["spawn"], issued: { generation: caller.generation, acceptedToken: mintAcceptedToken() } }));
  ok("a sourced manager-caller is bounded, never an instrument", issuedSpawnerStanding(ev(mcPerms, true)) === "bounded");
}

console.log("issuer invariant");
{
  // A fake evidence store whose stage (an issue) and confirm (a renewal) stop the mint, so no broker
  // is needed.
  const STAGED = "staged: the issuer reached the evidence store";
  const auth = await createSpaceAuth(space);
  const issueSourceFree = async (profile: "agent" | "control-caller-privileged" | "manager-caller", extra: Omit<MintOpts, "lifecycleUid" | "issued" | "issuance" | "expiresAt"> = {}, mode: "issue" | "renew" = "issue") => {
    const now = Math.floor(Date.now() / 1000);
    const seam = { mode, sources: [], accepted: {}, store: { stage: async () => { throw new Error(STAGED); }, confirm: async () => { throw new Error(STAGED); } } } as unknown as IssuanceSeam;
    try {
      await mintCreds(auth, newIdentity(), profile, { ...extra, lifecycleUid: mintLifecycleUid(), expiresAt: now + 300,
        issued: { generation: mintGeneration(now + 3600), acceptedToken: mintAcceptedToken() }, issuance: seam });
      return "minted";
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
  };
  ok("a source-free instrument reaches the evidence store", (await issueSourceFree("control-caller-privileged")) === STAGED);
  ok("a source-free agent reaches it too: it carries its own presence key", (await issueSourceFree("agent")) === STAGED);
  const mc = await issueSourceFree("manager-caller", { managerInstanceId: "inst0000000000000000000000a1" });
  ok("a source-free non-instrument with no presence key of its own is refused before staging", /must carry its own presence key/.test(mc), mc);
  // For third-party endpoints, an issued static agent credential carries only untargeted,
  // unjournaled commands: the static terminal has no obligation drain (SPEC 13.1). Refused on the
  // spawn's issue and on a renewal, before anything reaches the evidence store.
  const targeted: EpCapability = { endpoint: "com.example.orders", command: "cancel-order", target: { mode: "self" } };
  const journaled: EpCapability = { endpoint: "com.example.orders", command: "import", journal: true };
  for (const mode of ["issue", "renew"] as const) {
    const t = await issueSourceFree("agent", { endpointCapabilities: [targeted] }, mode);
    ok(`an issued agent ${mode} with a targeted endpoint command is refused before staging`, /for third-party endpoints, an issued static agent credential carries only untargeted, unjournaled commands; "com\.example\.orders cancel-order" is targeted/.test(t), t);
    const j = await issueSourceFree("agent", { endpointCapabilities: [journaled] }, mode);
    ok(`an issued agent ${mode} with a journaled endpoint command is refused before staging`, /"com\.example\.orders import" is journaled/.test(j), j);
  }
  ok("an issued agent with an untargeted command still reaches the evidence store",
    (await issueSourceFree("agent", { endpointCapabilities: [{ endpoint: "com.example.orders", command: "list" }] })) === STAGED);
  ok("an issued agent holding spawn, whose manager rows are targeted, still reaches the evidence store",
    (await issueSourceFree("agent", { capabilities: ["spawn"] })) === STAGED);
  // The manager's own targeted rows, passed as endpoint capabilities pinned to one instance, are the
  // rows the run and admin capabilities mint; the reference endpoint is outside the guard. A
  // third-party command beside them is still refused.
  const pinnedManager = instanceOnlyManagerCapabilities([{ endpoint: "manager", command: "describe" },
    ...runCallerCapabilities(DEV_OWNER), ...operatorInstrumentCapabilities("admin", DEV_OWNER)], "inst0000000000000000000000a1");
  ok("the pinned manager rows include a targeted command", pinnedManager.some((c) => c.target !== undefined), pinnedManager.map((c) => c.command));
  for (const mode of ["issue", "renew"] as const) {
    const m = await issueSourceFree("agent", { endpointCapabilities: pinnedManager }, mode);
    ok(`an issued agent ${mode} holding the manager's targeted rows pinned to one instance reaches the evidence store`, m === STAGED, m);
    const mixed = await issueSourceFree("agent", { endpointCapabilities: [...pinnedManager, targeted] }, mode);
    ok(`an issued agent ${mode} with those rows and a targeted third-party command is refused on the third-party command`, /"com\.example\.orders cancel-order" is targeted/.test(mixed), mixed);
  }
  let unissued = "minted";
  try { await mintCreds(auth, newIdentity(), "agent", { lifecycleUid: mintLifecycleUid(), endpointCapabilities: [targeted], expiresInSeconds: 300 }); }
  catch (e) { unissued = (e as Error).message; }
  ok("an unissued operator mint is not this guard's to refuse", unissued === "minted", unissued);
}

console.log("endpoints");
{
  const orders = (command: string, more: Partial<EpCapability> = {}): EpCapability => ({ endpoint: "com.example.orders", command, ...more });
  const held = evidence({ endpointCapabilities: [orders("list"), orders("create")] });
  ok("a command the spawner holds is within", over(held, { endpoints: [orders("list")] }).length === 0);
  const o = names(over(held, { endpoints: [orders("list"), orders("refund")] }));
  ok("a command the spawner does not hold is named, and only that one", same(o, ["endpoints:com.example.orders refund"]), o);
  const other = names(over(held, { endpoints: [{ endpoint: "com.example.billing", command: "list" }] }));
  ok("the same command on another endpoint is not held", same(other, ["endpoints:com.example.billing list"]), other);
  const none = names(over(evidence({}), { endpoints: [orders("list")] }));
  ok("a spawner with no endpoint rows holds none", same(none, ["endpoints:com.example.orders list"]), none);
  ok("an endpoint-only grant from a spawner with no evidence names the command", same(names(grantParts({ endpoints: [orders("list")] })), ["endpoints:com.example.orders list"]));
  // Class and instance rails are different subjects: a class grant never covers an instance pin, and
  // one instance never covers another.
  const pinA = orders("list", { instanceId: "ia000000000000000000000000a", instanceOnly: true });
  const pinB = orders("list", { instanceId: "ib000000000000000000000000b", instanceOnly: true });
  ok("a class grant does not cover an instance-pinned command", over(held, { endpoints: [pinA] }).length === 1);
  const heldA = evidence({ endpointCapabilities: [pinA] });
  ok("the same instance pin is within", over(heldA, { endpoints: [pinA] }).length === 0);
  ok("instance A does not cover instance B", over(heldA, { endpoints: [pinB] }).length === 1);
  ok("instance A does not cover the class rail", over(heldA, { endpoints: [orders("list")] }).length === 1);
  // A third-party command named spawn adds the caller's own goal-progress read; it is measured too.
  const spawnCmd = orders("spawn");
  const progressRow = (perms: IssuedSubjectPermissions) => JSON.stringify(perms.subscribe).includes(".goal.");
  ok("a third-party spawn command adds a goal-progress read to the mint", progressRow(evidence({ endpointCapabilities: [spawnCmd] })) && !progressRow(evidence({})));
  ok("a spawner holding that spawn command hands it on", over(evidence({ endpointCapabilities: [spawnCmd] }), { endpoints: [spawnCmd] }).length === 0);
  const spawnOver = names(over(held, { endpoints: [spawnCmd] }));
  ok("a spawner without it is refused, progress read included", same(spawnOver, ["endpoints:com.example.orders spawn"]), spawnOver);
  // A baseline command adds no row, so it cannot be shown to be held, and is refused.
  const baseline = names(over(evidence({}), { endpoints: [{ endpoint: "delivery", command: "join" }] }));
  ok("a command the baseline already grants adds no row and is refused", same(baseline, ["endpoints:delivery join"]), baseline);

  // A pinned persona entry, as the persona field lowers it: the instance rail only, plus that
  // instance's describe, each measured as its own part.
  const A = "ia000000000000000000000000a", B = "ib000000000000000000000000b";
  const pinnedA = lowerPersonaEndpoints([{ endpoint: "com.example.orders", commands: ["list"], instanceId: A }]);
  ok("a pinned entry lowers to the instance command and the instance describe, both instance-only",
    same(pinnedA.map((c) => `${c.command}@${c.instanceId}:${c.instanceOnly === true}`).sort(), [`describe@${A}:true`, `list@${A}:true`]), pinnedA);
  const minted = evidence({ endpointCapabilities: pinnedA });
  const prefix = `${spacePrefix(space)}.ep.v1`;
  const pub = minted.publish.allow.mode === "patterns" ? minted.publish.allow.patterns : [];
  ok("a pinned entry's credential has no class row for its command or its describe",
    !pub.some((r) => r.startsWith(`${prefix}.one.com_example_orders.`)) && pub.some((r) => r.startsWith(`${prefix}.inst.com_example_orders.${A}.list.`)) && pub.some((r) => r.startsWith(`${prefix}.inst.com_example_orders.${A}.describe.`)),
    pub.filter((r) => r.includes("com_example_orders")));
  ok("a spawner holding the pinned entry hands it on", over(minted, { endpoints: pinnedA }).length === 0);
  const partial = names(over(evidence({ endpointCapabilities: [pinA] }), { endpoints: pinnedA }));
  ok("a spawner with the instance command but not the instance describe is refused on the describe part",
    same(partial, [`endpoints:com.example.orders describe on instance ${A}`]), partial);
  const classOnly = names(over(held, { endpoints: pinnedA }));
  ok("a class grant covers neither part of a pinned entry", same(classOnly, [`endpoints:com.example.orders describe on instance ${A}`, `endpoints:com.example.orders list on instance ${A}`]), classOnly);
  const otherInstance = names(over(minted, { endpoints: lowerPersonaEndpoints([{ endpoint: "com.example.orders", commands: ["list"], instanceId: B }]) }));
  ok("a pin on instance A covers neither part of the same entry on instance B", same(otherInstance, [`endpoints:com.example.orders describe on instance ${B}`, `endpoints:com.example.orders list on instance ${B}`]), otherInstance);
}

console.log("token rule (ledger)");
ok("spawn is within run", capabilityWithin(["run"], "spawn"));
ok("run is not within spawn", !capabilityWithin(["spawn"], "run"));
ok("artifacts-read is within artifacts", capabilityWithin(["artifacts"], "artifacts-read"));
ok("artifacts is not within artifacts-read", !capabilityWithin(["artifacts-read"], "artifacts"));
ok("role:<r> needs the same token", capabilityWithin(["role:a"], "role:a") && !capabilityWithin(["role:a"], "role:b"));
ok("a token the parent lists is within, the ledger's open vocabulary included", capabilityWithin(["supervise"], "supervise"));
ok("a token the parent does not list is not within", !capabilityWithin(["spawn"], "supervise"));

console.log(`\nGRANT-BOUND SMOKE ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
