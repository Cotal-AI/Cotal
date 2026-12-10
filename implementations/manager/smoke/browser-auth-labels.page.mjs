import { credsAuthenticator, tokenAuthenticator, wsconnect } from "@nats-io/nats-core";
import { openBrowserEndpointCaller, unansweredRequest } from "@cotal-ai/core/browser-control";
import { userInboxConnId } from "@cotal-ai/core/subjects";
import { contracts } from "virtual:auth-contracts";
import { contracts as oldContracts } from "virtual:old-auth-contracts";
import { contracts as newerContracts } from "virtual:newer-auth-contracts";
import { batchCalls } from "./browser-auth-labels-batch.page.mjs";
import { attemptRetirement } from "./browser-auth-labels-retirement.page.mjs";
import { checkOpenBudget } from "./browser-auth-labels-open.page.mjs";
import { checkClassHandoff } from "./browser-auth-labels-bind.page.mjs";
import { openWithDefaultInbox } from "./browser-auth-labels-access.page.mjs";

const violations = [];
document.addEventListener("securitypolicyviolation", event => violations.push(event.blockedURI));

async function observe(run) {
  try { return await run(); }
  catch (error) {
    return { thrown: true, code: error.code, outcome: error.outcome, message: error.message, unanswered: unansweredRequest(error) };
  }
}

async function session(kind, cfg, use) {
  const res = await fetch(`/exchange/${kind}`, { method: "POST" });
  if (!res.ok) throw new Error(`public exchange for ${kind} answered ${res.status}`);
  const { token, owner, exp } = await res.json();
  const claims = JSON.parse(atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
  const caller = { owner, actor: claims.act.actor, uid: claims.act.lifecycleUid };
  const connId = userInboxConnId(caller.owner, caller.actor);
  const nc = await wsconnect({ servers: cfg.wsServers, name: connId, inboxPrefix: `_INBOX_${connId}`,
    authenticator: [credsAuthenticator(new TextEncoder().encode(cfg.sentinelCreds)), tokenAuthenticator(token)], maxReconnectAttempts: 0 });
  const sent = { describe: 0, label: 0, nonClassLabel: 0, binds: [] };
  const publish = nc.publish.bind(nc);
  nc.publish = (subject, data, opts) => {
    if (subject.includes(".auth.describe.")) sent.describe++;
    if (subject.includes(".auth.label-")) {
      sent.label++;
      sent.binds.push(JSON.parse(new TextDecoder().decode(data)).bind);
      if (!subject.includes(".ep.v1.one.auth.label-")) sent.nonClassLabel++;
    }
    return publish(subject, data, opts);
  };
  const options = { nc, space: cfg.space, endpoint: "auth", route: "class", caller, listing: { connId, exp }, deadlineMs: 5000 };
  try { return await use({ options, sent, auth: token }); }
  finally { await nc.close(); }
}

async function calls(caller, channel) {
  const rows = [["label-add", "status:old"], ["label-set", "status:new"], ["label-remove", "status:new"], ["label-list"]];
  const result = {};
  for (const [command, tag] of rows) {
    result[command] = await observe(async () => {
      const { reply, outcome } = await caller.invoke(command, tag === undefined ? { channel } : { channel, tag });
      return { reply, outcome, valid: reply.ok && caller.service.commands.get(command).contract.output.validate(reply.data) };
    });
  }
  return result;
}

async function fixtureReplies(cfg) {
  const { wsServers, instanceId, ...options } = cfg.replies;
  const nc = await wsconnect({ servers: wsServers, maxReconnectAttempts: 0 });
  try {
    const caller = await openBrowserEndpointCaller({ ...options, nc, endpoint: "auth", route: "class", contracts });
    const replies = [];
    for (const [command, args] of [["label-list", { channel: cfg.channel }], ["label-add", { channel: cfg.channel, tag: "triage" }],
      ...["unrequested-case", "repeated-case", "reordered-case", "omitted-case"].map(name => ["label-list-many", { channels: [name, cfg.channel] }])]) {
      replies.push(await observe(() => caller.invoke(command, args)));
    }
    const older = await Promise.all([contracts, oldContracts].map(hostContracts => observe(async () => {
      const old = await openBrowserEndpointCaller({ nc, space: options.space, endpoint: "auth", instanceId,
        caller: { ...options.caller, actor: "older_auth" }, contracts: hostContracts });
      return old.invoke("label-list", { channel: cfg.channel });
    })));
    const scopedContracts = { clusters: { ...contracts.clusters, ...oldContracts.clusters },
      validators: { ...contracts.validators, ...oldContracts.validators } };
    const scoped = await Promise.all(["partial", "overlap"].map(actor => observe(async () => {
      const handle = await openBrowserEndpointCaller({ nc, space: options.space, endpoint: "auth", instanceId,
        caller: { ...options.caller, actor }, contracts: scopedContracts });
      return { names: [...handle.service.commands.keys()].sort(), capability: handle.service.commands.get("label-list")?.capability };
    })));
    const timeout = await observe(() => caller.invoke("label-add", { channel: cfg.channel, tag: "missing-reply" }, { deadlineMs: 200 }));
    const restored = [await caller.invoke("label-list", { channel: "restored" }),
      await caller.invoke("label-list-many", { channels: ["restored"] })];
    return { replies, older, scoped, timeout, restored };
  } finally { await nc.close(); }
}

async function exercise() {
  const cfg = await (await fetch("/config")).json();
  const allowed = await observe(() => session("allowed", cfg, async ({ options, sent }) => {
    const mismatch = await observe(async () => {
      await openBrowserEndpointCaller({ ...options, contracts: newerContracts });
      return { opened: true };
    });
    // A host holding only an earlier auth revision opens on it (SPEC 13.7 "Tolerated output", rule 4).
    const fallback = await observe(async () => {
      const old = await openBrowserEndpointCaller({ ...options, contracts: oldContracts });
      const commands = [...old.service.commands.values()];
      return { opened: true, names: commands.map(c => c.command).sort(), fallback: commands.every(c => c.fallback === true),
        labelList: await observe(() => old.invoke("label-list", { channel: cfg.channel })) };
    });
    const before = { ...sent };
    const caller = await openBrowserEndpointCaller({ ...options, contracts });
    const invalidNames = [];
    for (const channel of [`.${cfg.channel}`, `${cfg.channel}.bad..name`, `${cfg.channel}.`]) {
      const before = sent.label;
      const valid = caller.service.commands.get("label-list").contract.input.validate({ channel });
      const result = await observe(() => caller.invoke("label-list", { channel }));
      invalidNames.push({ channel, valid, result, published: sent.label - before });
      sent.label = before;
    }
    const edits = await calls(caller, cfg.channel);
    const batch = await batchCalls(caller, options.nc, cfg, sent, observe);
    const retirement = await observe(() => attemptRetirement(options.nc, cfg, options.caller, caller));
    const openBudget = await checkOpenBudget({ ...options, contracts });
    return { mismatch, fallback, before, caller: caller.caller, calls: edits, sent, batch, retirement, openBudget, invalidNames, responder: caller.service.responder };
  }));
  const denied = {};
  for (const kind of ["no-tags", "no-read"]) {
    denied[kind] = await observe(() => session(kind, cfg, async ({ options, sent }) => {
      const caller = await openBrowserEndpointCaller({ ...options, contracts });
      return { calls: await calls(caller, cfg.channel), sent, responder: caller.service.responder };
    }));
  }
  const inbox = await observe(() => session("allowed", cfg, session => openWithDefaultInbox(cfg, session, contracts)));
  const release = await observe(() => session("release", cfg, async ({ options }) => {
    const caller = await openBrowserEndpointCaller({ ...options, contracts });
    return caller.invoke("label-add", { channel: cfg.release, tag: "committed" });
  }));
  const handoff = await observe(() => session("allowed", cfg, async ({ options, sent }) => {
    const caller = await openBrowserEndpointCaller({ ...options, contracts });
    return checkClassHandoff(caller, options, contracts, cfg.channel, sent, observe);
  }));
  return { allowed, denied, violations, inbox, release, handoff, fixtureReplies: await observe(() => fixtureReplies(cfg)) };
}

const result = await observe(exercise);
await fetch("/result", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(result) });
