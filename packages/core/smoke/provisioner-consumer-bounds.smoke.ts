/**
 * Provisioner consumer boundary cells on a disposable JWT-auth broker.
 * Prints fixed labels and counts only; never prints message bodies.
 */
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { connect, credsAuthenticator, PermissionViolationError, type NatsConnection } from "@nats-io/transport-node";
import { encodeUser, fmtCreds, fromPublic, fromSeed } from "@nats-io/jwt";
import { AckPolicy, DeliverPolicy, jetstream, jetstreamManager } from "@nats-io/jetstream";
import {
  DEV_OWNER,
  anycastServeFilter,
  anycastSubject,
  createSpaceAuth,
  dlvDurable,
  dlvDurableConfig,
  dlvStream,
  dlvSubject,
  dmDurable,
  dmDurableConfig,
  dmStream,
  isReachable,
  mintCreds,
  mintLifecycleUid,
  nativeNkeySigner,
  newIdentity,
  permissionsFor,
  serverConfig,
  setupSpaceStreams,
  taskDurable,
  taskDurableConfig,
  taskStream,
  unicastRecvFilter,
  unicastSubject,
} from "../src/index.js";
import { pickFreePort } from "./_free-port.js";
import { SMOKE_BROKER_TOKEN, emitSentinel, killAndAwaitExit, teardownOnSignal } from "@cotal-ai/smoke-kit";

const PORT = await pickFreePort();
const SERVERS = `nats://127.0.0.1:${PORT}`;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const enc = (s: string) => new TextEncoder().encode(s);

let passed = 0;
let failed = 0;
const record = (label: string, ok: boolean, detail: string): void => {
  if (ok) {
    passed++;
    console.log(`  PASS ${label} (${detail})`);
  } else {
    failed++;
    console.log(`  FAIL ${label} (${detail})`);
  }
};
const notReached = (label: string, stage: string): void => {
  failed++;
  console.log(`  NOT REACHED ${label} (stage=${stage})`);
};

async function dialWith(creds: string, inboxId: string): Promise<NatsConnection> {
  return connect({
    servers: SERVERS,
    authenticator: credsAuthenticator(enc(creds)),
    inboxPrefix: `_INBOX_${inboxId}`,
    maxReconnectAttempts: 0,
    timeout: 4_000,
  });
}

type ProbeOutcome = "allowed" | "refused-permission" | "refused-other";

function isSubjectPublishViolation(err: unknown, subject: string): boolean {
  const pv =
    err instanceof PermissionViolationError
      ? err
      : (err as { cause?: unknown } | null)?.cause instanceof PermissionViolationError
        ? ((err as { cause: PermissionViolationError }).cause)
        : undefined;
  if (pv !== undefined) {
    return pv.operation === "publish" && pv.subject === subject;
  }
  const msg = String((err as { message?: unknown } | null)?.message ?? err ?? "");
  return /permissions?\s+violation\s+for\s+publish\s+to/i.test(msg) && msg.includes(subject);
}

async function probeSubjectAction(
  nc: NatsConnection,
  expectedSubject: string,
  fn: () => Promise<void>,
): Promise<ProbeOutcome> {
  let sawPermViolation = false;
  const statusStream = nc.status() as {
    [Symbol.asyncIterator](): AsyncIterator<{ type: string; error?: unknown }>;
    stop?: (err?: Error) => void;
  };
  const iter = statusStream[Symbol.asyncIterator]();
  const watch = (async () => {
    for (;;) {
      const { value: s, done } = await iter.next();
      if (done || s === undefined) return;
      if (s.type === "error" && isSubjectPublishViolation(s.error, expectedSubject)) {
        sawPermViolation = true;
      }
    }
  })();
  try {
    await fn();
    return "allowed";
  } catch (err) {
    await nc.flush().catch(() => {});
    await wait(50);
    if (isSubjectPublishViolation(err, expectedSubject) || sawPermViolation) {
      return "refused-permission";
    }
    return "refused-other";
  } finally {
    statusStream.stop?.();
    await watch.catch(() => {});
  }
}

const formatOutcome = (outcome: ProbeOutcome): string =>
  outcome === "refused-other" ? "refused-other (refused for another reason)" : outcome;

async function runDeliverCell(opts: {
  label: string;
  provCreds: string;
  provId: string;
  stream: string;
  durableName: string;
  filterSubject: string;
  publishFixture: () => Promise<void>;
}): Promise<void> {
  let provNc: NatsConnection | undefined;
  try {
    provNc = await dialWith(opts.provCreds, opts.provId);
  } catch {
    notReached(opts.label, "dial-provisioner");
    return;
  }
  const deliverSubject = `_INBOX_${opts.provId}.cell.${opts.label}`;
  let bodiesReceived = 0;
  let subDenied = false;

  let sub: ReturnType<NatsConnection["subscribe"]>;
  try {
    sub = provNc.subscribe(deliverSubject, {
      callback: (err, msg) => {
        if (err) {
          if (/authorization|permission/i.test(err.message)) subDenied = true;
          return;
        }
        if (msg.data.length > 0) bodiesReceived++;
      },
    });
    await provNc.flush();
  } catch {
    await provNc.close().catch(() => {});
    notReached(opts.label, "subscribe-inbox");
    return;
  }

  const createSubject = `$JS.API.CONSUMER.CREATE.${opts.stream}.${opts.durableName}.${opts.filterSubject}`;
  const createStatus = await probeSubjectAction(provNc, createSubject, async () => {
    const jsm = await jetstreamManager(provNc!, { timeout: 1_500 });
    await jsm.consumers.add(opts.stream, {
      durable_name: opts.durableName,
      filter_subject: opts.filterSubject,
      deliver_subject: deliverSubject,
      ack_policy: AckPolicy.Explicit,
      deliver_policy: DeliverPolicy.All,
    });
  });

  try {
    await opts.publishFixture();
  } catch {
    sub.unsubscribe();
    await provNc.close().catch(() => {});
    notReached(opts.label, "publish-fixture");
    return;
  }

  await wait(500);
  await provNc.flush().catch(() => {});
  sub.unsubscribe();
  await provNc.drain().catch(() => {});
  await provNc.close().catch(() => {});

  const ok = createStatus === "refused-permission" && bodiesReceived === 0;
  record(
    opts.label,
    ok,
    `create=${formatOutcome(createStatus)} subDenied=${subDenied} bodies=${bodiesReceived}`,
  );
}

const ALLOWED_PROVISIONER_FILES = new Set([
  "implementations/auth/src/handle-verification.ts",
  "implementations/auth/src/service-managed-agents.ts",
  "implementations/auth/src/service.ts",
  "implementations/cli/src/commands/app-identity.ts",
  "implementations/cli/src/commands/history-clear.ts",
  "implementations/cli/src/commands/history-limit.ts",
  "implementations/cli/src/commands/mint-endpoint-caller.ts",
  "implementations/cli/src/commands/space-delete.ts",
  "implementations/cli/src/commands/up-broker-auth.ts",
  "implementations/cli/src/commands/up-stores.ts",
  "implementations/cli/src/commands/up.ts",
  "implementations/cli/src/lib/mint-renewal.ts",
  "implementations/cli/src/lib/provisioner.ts",
  "implementations/cli/src/lib/space-schema-inspection.ts",
  "implementations/cli/src/lib/transient.ts",
  "implementations/linear/src/serve.ts",
  "implementations/manager/src/boot.ts",
  "implementations/manager/src/broker-transport.ts",
  "implementations/manager/src/goal-writer.ts",
  "implementations/manager/src/managed-static-lifecycle.ts",
  "implementations/manager/src/serve-plane.ts",
  "packages/core/src/provision-permissions.ts",
  "packages/workspace/src/endpoint-evict.ts",
]);

function walkShippedSource(dir: string, out: string[]): void {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (["smoke", "dist", "node_modules", "vendor", ".git"].includes(entry.name)) continue;
      walkShippedSource(full, out);
    } else if (
      /\.(?:ts|tsx|mts|mjs|js)$/.test(entry.name) &&
      !entry.name.startsWith("smoke-") &&
      !entry.name.includes(".smoke.") &&
      !entry.name.includes(".test.")
    ) {
      out.push(full);
    }
  }
}

function runMintSiteCensus(): void {
  const repo = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
  const files: string[] = [];
  for (const root of ["packages", "implementations", "extensions", "bin"]) {
    walkShippedSource(join(repo, root), files);
  }
  const found = new Set<string>();
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    if (/["']provisioner["']/.test(text)) {
      found.add(relative(repo, file).replaceAll("\\", "/"));
    }
  }
  const unexpected = [...found].filter((f) => !ALLOWED_PROVISIONER_FILES.has(f)).sort();
  const missing = [...ALLOWED_PROVISIONER_FILES].filter((f) => !found.has(f)).sort();

  const tokenSrc = readFileSync(join(repo, "implementations/auth/src/token.ts"), "utf8");
  const credActionsSrc = readFileSync(join(repo, "packages/workspace/src/credential-actions.ts"), "utf8");
  const authAgentsSrc = readFileSync(join(repo, "implementations/auth/src/service-managed-agents.ts"), "utf8");
  const authServiceSrc = readFileSync(join(repo, "implementations/auth/src/service.ts"), "utf8");
  const remoteManagerAuthSrc = readFileSync(join(repo, "implementations/auth/src/manager-authority.ts"), "utf8");
  const userProvSrc = readFileSync(join(repo, "implementations/manager/src/user-provision.ts"), "utf8");
  const bootSrc = readFileSync(join(repo, "implementations/manager/src/boot.ts"), "utf8");

  let outOfProcessViolations = 0;
  if (/USER_TOKEN_VIEWS\s*=\s*\[[^\]]*["']provisioner["']/.test(tokenSrc)) outOfProcessViolations++;
  if (!credActionsSrc.includes('["agent", "observer", "admin"].includes(String(profile))')) outOfProcessViolations++;
  if (!/async function provisionManagedAgent[\s\S]*?:\s*Promise<void>/.test(authAgentsSrc)) outOfProcessViolations++;
  if (!/const provisionChatFootprint\s*=[\s\S]*?:\s*Promise<void>/.test(authServiceSrc)) outOfProcessViolations++;

  let remoteExposureViolations = 0;
  if (/["']provisioner["']/.test(remoteManagerAuthSrc)) remoteExposureViolations++;
  if (!userProvSrc.includes("if (this.remoteAuthority?.enrollManagedAgent) return this.enrollUserAgent(")) remoteExposureViolations++;
  if (!bootSrc.includes("remote manager-service authority cannot be combined with local space signing trust")) remoteExposureViolations++;
  const rmIid = mintLifecycleUid();
  const rmOwner = "u_aaaaaaaaaaaaaaaaaaaaaaaaaa";
  const rmPerms = permissionsFor("remote-manager", "censustest", {
    owner: rmOwner,
    actor: `manager_${rmIid}`,
    connId: "UAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
  }, { remoteManager: { instanceId: rmIid, owner: rmOwner, actor: `manager_${rmIid}` } }) as { pub?: { allow?: string[] } };
  const rmAllow = rmPerms.pub?.allow ?? [];
  if (rmAllow.some((r) => /CONSUMER\.CREATE\.(DM|DLV|TASK)_/.test(r))) remoteExposureViolations++;

  const ok =
    unexpected.length === 0 &&
    missing.length === 0 &&
    outOfProcessViolations === 0 &&
    remoteExposureViolations === 0;
  record(
    "mint-site-census",
    ok,
    `sites=${found.size} unexpected=${unexpected.length} missing=${missing.length} outOfProcess=${outOfProcessViolations} remoteExposure=${remoteExposureViolations}`,
  );
}

const space = `provb-${randomUUID().slice(0, 8)}`;
const auth = await createSpaceAuth(space);
const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
writeFileSync(
  join(dir, "server.conf"),
  serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port: PORT, storeDir: join(dir, "js") }),
);
const srv = spawn("nats-server", ["-c", join(dir, "server.conf")], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(srv, dir);

let senderNc: NatsConnection | undefined;
let deliveryNc: NatsConnection | undefined;
let ctrlNc: NatsConnection | undefined;

try {
  let up = false;
  for (let i = 0; i < 40 && !up; i++) {
    up = await isReachable(SERVERS);
    if (!up) await wait(150);
  }
  const ALL_BROKER_CELLS = [
    "dm-deliver-inbox",
    "dlv-deliver-inbox",
    "task-deliver-inbox",
    "targeted-foreign-dm-refused",
    "targeted-foreign-dlv-refused",
    "targeted-foreign-task-refused",
    "targeted-legacy-durable-create-refused",
    "targeted-omitted-dlv-task-refused",
    "pull-durable-control",
    "targeted-pull-to-push-refused",
    "targeted-info-only-dlv-bounds",
    "workqueue-overlap-not-permission-control",
  ] as const;

  if (!up) {
    for (const label of ALL_BROKER_CELLS) {
      notReached(label, "broker-start");
    }
  } else {
    const setupProv = newIdentity();
    const setupCreds = await mintCreds(auth, setupProv, "provisioner");
    let setupOk = true;
    try {
      await setupSpaceStreams({ servers: SERVERS, space, creds: setupCreds });
    } catch {
      setupOk = false;
    }

    if (!setupOk) {
      for (const label of ALL_BROKER_CELLS) {
        notReached(label, "setup-streams");
      }
    } else {
      const provId = newIdentity();
      const provCreds = await mintCreds(auth, provId, "provisioner");
      const otherId = newIdentity();
      const otherUid = mintLifecycleUid();
      const targetId = newIdentity();
      const targetUid = mintLifecycleUid();
      const targetRole = "rolea";
      const targetedProvId = newIdentity();
      const targetedProvCreds = await mintCreds(auth, targetedProvId, "provisioner", {
        provisionTarget: {
          owner: DEV_OWNER,
          actor: targetId.id,
          lifecycleUid: targetUid,
          includeDlv: true,
          taskRoles: [targetRole],
        },
      });
      const legacyTargetId = newIdentity();
      const legacyTargetUid = mintLifecycleUid();
      const legacyProvId = newIdentity();
      const legacyProvCreds = await mintCreds(auth, legacyProvId, "provisioner", {
        provisionTarget: {
          owner: DEV_OWNER,
          actor: legacyTargetId.id,
          lifecycleUid: legacyTargetUid,
          includeDlv: false,
          taskRoles: [],
        },
      });
      const dmOnlyTargetId = newIdentity();
      const dmOnlyTargetUid = mintLifecycleUid();
      const dmOnlyProvId = newIdentity();
      const dmOnlyProvCreds = await mintCreds(auth, dmOnlyProvId, "provisioner", {
        provisionTarget: {
          owner: DEV_OWNER,
          actor: dmOnlyTargetId.id,
          lifecycleUid: dmOnlyTargetUid,
          includeDlv: false,
          taskRoles: [],
        },
      });
      const infoOnlyProvId = newIdentity();
      const infoOnlyProvCreds = await mintCreds(auth, infoOnlyProvId, "provisioner", {
        provisionTarget: {
          owner: DEV_OWNER,
          actor: targetId.id,
          lifecycleUid: targetUid,
          includeDlv: true,
          consumerInfoOnly: true,
        },
      });
      const senderId = newIdentity();
      const senderCreds = await mintCreds(auth, senderId, "agent", { lifecycleUid: mintLifecycleUid() });
      const deliveryId = newIdentity();
      const deliveryCreds = await mintCreds(auth, deliveryId, "delivery");

      let publishersOk = true;
      try {
        senderNc = await dialWith(senderCreds, senderId.id);
        deliveryNc = await dialWith(deliveryCreds, deliveryId.id);
      } catch {
        publishersOk = false;
      }

      if (!publishersOk || !senderNc || !deliveryNc) {
        for (const label of ALL_BROKER_CELLS) {
          notReached(label, "dial-publishers");
        }
      } else {
        const senderJs = jetstream(senderNc);
        const deliveryJs = jetstream(deliveryNc);

        await runDeliverCell({
          label: "dm-deliver-inbox",
          provCreds,
          provId: provId.id,
          stream: dmStream(space),
          durableName: `pcell_dm_${otherUid.slice(0, 8)}`,
          filterSubject: unicastRecvFilter(space, DEV_OWNER, otherId.id),
          publishFixture: async () => {
            await senderJs.publish(
              unicastSubject(space, DEV_OWNER, otherId.id, DEV_OWNER, senderId.id),
              enc("fixture-dm-payload"),
            );
          },
        });

        await runDeliverCell({
          label: "dlv-deliver-inbox",
          provCreds,
          provId: provId.id,
          stream: dlvStream(space),
          durableName: `pcell_dlv_${otherUid.slice(0, 8)}`,
          filterSubject: dlvSubject(space, DEV_OWNER, otherId.id, otherUid),
          publishFixture: async () => {
            await deliveryJs.publish(
              dlvSubject(space, DEV_OWNER, otherId.id, otherUid),
              enc("fixture-dlv-payload"),
            );
          },
        });

        await runDeliverCell({
          label: "task-deliver-inbox",
          provCreds,
          provId: provId.id,
          stream: taskStream(space),
          durableName: `pcell_task_${otherUid.slice(0, 8)}`,
          filterSubject: anycastServeFilter(space, "otherrole"),
          publishFixture: async () => {
            await senderJs.publish(
              anycastSubject(space, "otherrole", DEV_OWNER, senderId.id),
              enc("fixture-task-payload"),
            );
          },
        });

        await runDeliverCell({
          label: "targeted-foreign-dm-refused",
          provCreds: targetedProvCreds,
          provId: targetedProvId.id,
          stream: dmStream(space),
          durableName: `pcell_tdm_${otherUid.slice(0, 8)}`,
          filterSubject: unicastRecvFilter(space, DEV_OWNER, otherId.id),
          publishFixture: async () => {
            await senderJs.publish(
              unicastSubject(space, DEV_OWNER, otherId.id, DEV_OWNER, senderId.id),
              enc("fixture-targeted-foreign-dm"),
            );
          },
        });

        await runDeliverCell({
          label: "targeted-foreign-dlv-refused",
          provCreds: targetedProvCreds,
          provId: targetedProvId.id,
          stream: dlvStream(space),
          durableName: `pcell_tdlv_${otherUid.slice(0, 8)}`,
          filterSubject: dlvSubject(space, DEV_OWNER, otherId.id, otherUid),
          publishFixture: async () => {
            await deliveryJs.publish(
              dlvSubject(space, DEV_OWNER, otherId.id, otherUid),
              enc("fixture-targeted-foreign-dlv"),
            );
          },
        });

        await runDeliverCell({
          label: "targeted-foreign-task-refused",
          provCreds: targetedProvCreds,
          provId: targetedProvId.id,
          stream: taskStream(space),
          durableName: `pcell_ttask_${otherUid.slice(0, 8)}`,
          filterSubject: anycastServeFilter(space, "foreignrole"),
          publishFixture: async () => {
            await senderJs.publish(
              anycastSubject(space, "foreignrole", DEV_OWNER, senderId.id),
              enc("fixture-targeted-foreign-task"),
            );
          },
        });

        // Legacy filterless DURABLE.CREATE on the pinned durable name with a foreign filter must be refused by permission.
        {
          let legNc: NatsConnection | undefined;
          try {
            legNc = await dialWith(legacyProvCreds, legacyProvId.id);
            const deliverSubject = `_INBOX_${legacyProvId.id}.cell.targeted-legacy-durable-create-refused`;
            let bodiesReceived = 0;
            const sub = legNc.subscribe(deliverSubject, {
              callback: (_err, msg) => {
                if (msg.data.length > 0) bodiesReceived++;
              },
            });
            await legNc.flush();
            const allowedDurable = dmDurable(DEV_OWNER, legacyTargetId.id, legacyTargetUid);
            const legacySubject = `$JS.API.CONSUMER.DURABLE.CREATE.${dmStream(space)}.${allowedDurable}`;
            const createStatus = await probeSubjectAction(legNc, legacySubject, async () => {
              const reply = await legNc!.request(
                legacySubject,
                enc(JSON.stringify({
                  stream_name: dmStream(space),
                  config: {
                    durable_name: allowedDurable,
                    filter_subject: unicastRecvFilter(space, DEV_OWNER, otherId.id),
                    deliver_subject: deliverSubject,
                    ack_policy: AckPolicy.Explicit,
                    deliver_policy: DeliverPolicy.All,
                  },
                })),
                { timeout: 1_500 },
              );
              const parsed = JSON.parse(new TextDecoder().decode(reply.data)) as { error?: unknown };
              if (parsed.error !== undefined) throw new Error("js-api-error");
            });
            await senderJs.publish(
              unicastSubject(space, DEV_OWNER, otherId.id, DEV_OWNER, senderId.id),
              enc("fixture-legacy-dm"),
            );
            await wait(500);
            await legNc.flush().catch(() => {});
            sub.unsubscribe();
            record(
              "targeted-legacy-durable-create-refused",
              createStatus === "refused-permission" && bodiesReceived === 0,
              `create=${formatOutcome(createStatus)} bodies=${bodiesReceived}`,
            );
          } catch {
            notReached("targeted-legacy-durable-create-refused", "dial-legacy-provisioner");
          } finally {
            await legNc?.close().catch(() => {});
          }
        }

        // Targeted provisioner with includeDlv=false and taskRoles=[] must be refused by permission on DLV and TASK.
        {
          let dmOnlyNc: NatsConnection | undefined;
          try {
            dmOnlyNc = await dialWith(dmOnlyProvCreds, dmOnlyProvId.id);
            const deliverSubject = `_INBOX_${dmOnlyProvId.id}.cell.targeted-omitted-dlv-task-refused`;
            let bodiesReceived = 0;
            const sub = dmOnlyNc.subscribe(deliverSubject, {
              callback: (_err, msg) => {
                if (msg.data.length > 0) bodiesReceived++;
              },
            });
            await dmOnlyNc.flush();
            const dmOnlyJsm = await jetstreamManager(dmOnlyNc, { timeout: 1_500 });
            const omittedDlvDurable = dlvDurable(DEV_OWNER, dmOnlyTargetId.id, dmOnlyTargetUid);
            const omittedDlvFilter = dlvSubject(space, DEV_OWNER, dmOnlyTargetId.id, dmOnlyTargetUid);
            const dlvCreate = await probeSubjectAction(
              dmOnlyNc,
              `$JS.API.CONSUMER.CREATE.${dlvStream(space)}.${omittedDlvDurable}.${omittedDlvFilter}`,
              async () => {
                await dmOnlyJsm.consumers.add(dlvStream(space), {
                  durable_name: omittedDlvDurable,
                  filter_subject: omittedDlvFilter,
                  deliver_subject: deliverSubject,
                  ack_policy: AckPolicy.Explicit,
                  deliver_policy: DeliverPolicy.All,
                });
              },
            );
            const omittedTaskDurable = taskDurable("omittedrole");
            const omittedTaskFilter = anycastServeFilter(space, "omittedrole");
            const taskCreate = await probeSubjectAction(
              dmOnlyNc,
              `$JS.API.CONSUMER.CREATE.${taskStream(space)}.${omittedTaskDurable}.${omittedTaskFilter}`,
              async () => {
                await dmOnlyJsm.consumers.add(taskStream(space), {
                  durable_name: omittedTaskDurable,
                  filter_subject: omittedTaskFilter,
                  deliver_subject: deliverSubject,
                  ack_policy: AckPolicy.Explicit,
                  deliver_policy: DeliverPolicy.All,
                });
              },
            );
            await deliveryJs.publish(omittedDlvFilter, enc("fixture-omitted-dlv"));
            await senderJs.publish(anycastSubject(space, "omittedrole", DEV_OWNER, senderId.id), enc("fixture-omitted-task"));
            await wait(500);
            await dmOnlyNc.flush().catch(() => {});
            sub.unsubscribe();
            record(
              "targeted-omitted-dlv-task-refused",
              dlvCreate === "refused-permission" && taskCreate === "refused-permission" && bodiesReceived === 0,
              `dlvCreate=${formatOutcome(dlvCreate)} taskCreate=${formatOutcome(taskCreate)} bodies=${bodiesReceived}`,
            );
          } catch {
            notReached("targeted-omitted-dlv-task-refused", "dial-dmonly-provisioner");
          } finally {
            await dmOnlyNc?.close().catch(() => {});
          }
        }

        // Control: target-pinned durable pre-create with no deliver_subject succeeds on DM, DLV, TASK.
        const dmCtrlCfg = dmDurableConfig(space, DEV_OWNER, targetId.id, targetUid);
        const dlvCtrlCfg = dlvDurableConfig(space, DEV_OWNER, targetId.id, targetUid);
        const taskCtrlCfg = taskDurableConfig(space, targetRole);
        let ctrlCreated = false;
        try {
          ctrlNc = await dialWith(targetedProvCreds, targetedProvId.id);
          const ctrlJsm = await jetstreamManager(ctrlNc);
          const dmCtrl = await ctrlJsm.consumers.add(dmStream(space), dmCtrlCfg);
          const dlvCtrl = await ctrlJsm.consumers.add(dlvStream(space), dlvCtrlCfg);
          const taskCtrl = await ctrlJsm.consumers.add(taskStream(space), taskCtrlCfg);
          const pullCount = [dmCtrl, dlvCtrl, taskCtrl].filter((c) => c.config.deliver_subject === undefined).length;
          ctrlCreated = pullCount === 3;
          record("pull-durable-control", ctrlCreated, `created=${pullCount}/3`);
        } catch {
          record("pull-durable-control", false, "created=0/3");
        }

        // Once the pinned pull durable exists, recreating/updating it with deliver_subject must be refused by server config check (not permission).
        if (!ctrlCreated) {
          notReached("targeted-pull-to-push-refused", "pull-durable-control");
        } else {
          let pushNc: NatsConnection | undefined;
          try {
            pushNc = await dialWith(targetedProvCreds, targetedProvId.id);
            const deliverSubject = `_INBOX_${targetedProvId.id}.cell.targeted-pull-to-push-refused`;
            let bodiesReceived = 0;
            const sub = pushNc.subscribe(deliverSubject, {
              callback: (_err, msg) => {
                if (msg.data.length > 0) bodiesReceived++;
              },
            });
            await pushNc.flush();
            const pushJsm = await jetstreamManager(pushNc, { timeout: 1_500 });
            let updateRefusedOther = 0;
            for (const [stream, cfg] of [
              [dmStream(space), dmCtrlCfg],
              [dlvStream(space), dlvCtrlCfg],
              [taskStream(space), taskCtrlCfg],
            ] as const) {
              const subj = `$JS.API.CONSUMER.CREATE.${stream}.${cfg.durable_name!}.${cfg.filter_subject!}`;
              const outcome = await probeSubjectAction(pushNc, subj, async () => {
                await pushJsm.consumers.add(stream, { ...cfg, deliver_subject: deliverSubject });
              });
              if (outcome === "refused-other") updateRefusedOther++;
            }
            const rawSubject = `$JS.API.CONSUMER.CREATE.${dmStream(space)}.${dmCtrlCfg.durable_name!}.${dmCtrlCfg.filter_subject!}`;
            const createActionOutcome = await probeSubjectAction(pushNc, rawSubject, async () => {
              const rawReply = await pushNc!.request(
                rawSubject,
                enc(JSON.stringify({ stream_name: dmStream(space), config: { ...dmCtrlCfg, deliver_subject: deliverSubject }, action: "create" })),
                { timeout: 1_500 },
              );
              const parsed = JSON.parse(new TextDecoder().decode(rawReply.data)) as { error?: unknown };
              if (parsed.error !== undefined) throw new Error("js-api-error");
            });
            await senderJs.publish(unicastSubject(space, DEV_OWNER, targetId.id, DEV_OWNER, senderId.id), enc("fixture-existing-dm"));
            await deliveryJs.publish(dlvSubject(space, DEV_OWNER, targetId.id, targetUid), enc("fixture-existing-dlv"));
            await senderJs.publish(anycastSubject(space, targetRole, DEV_OWNER, senderId.id), enc("fixture-existing-task"));
            await wait(500);
            await pushNc.flush().catch(() => {});
            sub.unsubscribe();
            record(
              "targeted-pull-to-push-refused",
              updateRefusedOther === 3 && createActionOutcome === "refused-other" && bodiesReceived === 0,
              `updateRefusedOther=${updateRefusedOther}/3 createAction=${createActionOutcome} bodies=${bodiesReceived}`,
            );
          } catch {
            notReached("targeted-pull-to-push-refused", "probe-existing-durable");
          } finally {
            await pushNc?.close().catch(() => {});
          }
        }

        // Info-only single-target provisioner (for history-limit DLV pending counts):
        // CONSUMER.INFO on pinned DLV durable succeeds; CONSUMER.CREATE and MSG.NEXT are refused by permission.
        if (!ctrlCreated) {
          notReached("targeted-info-only-dlv-bounds", "pull-durable-control");
        } else {
          let infoNc: NatsConnection | undefined;
          try {
            infoNc = await dialWith(infoOnlyProvCreds, infoOnlyProvId.id);
            const deliverSubject = `_INBOX_${infoOnlyProvId.id}.cell.targeted-info-only-dlv-bounds`;
            let bodiesReceived = 0;
            const sub = infoNc.subscribe(deliverSubject, {
              callback: (_err, msg) => {
                if (msg.data.length > 0) bodiesReceived++;
              },
            });
            await infoNc.flush();
            const infoJsm = await jetstreamManager(infoNc, { timeout: 1_500 });
            const targetDlvDurable = dlvDurable(DEV_OWNER, targetId.id, targetUid);
            let infoOk = false;
            try {
              const info = await infoJsm.consumers.info(dlvStream(space), targetDlvDurable);
              infoOk = info.name === targetDlvDurable;
            } catch {
              infoOk = false;
            }
            const ioDlvDurable = `pcell_iodlv_${targetUid.slice(0, 8)}`;
            const ioDlvFilter = dlvSubject(space, DEV_OWNER, targetId.id, targetUid);
            const dlvCreate = await probeSubjectAction(
              infoNc,
              `$JS.API.CONSUMER.CREATE.${dlvStream(space)}.${ioDlvDurable}.${ioDlvFilter}`,
              async () => {
                await infoJsm.consumers.add(dlvStream(space), {
                  durable_name: ioDlvDurable,
                  filter_subject: ioDlvFilter,
                  deliver_subject: deliverSubject,
                  ack_policy: AckPolicy.Explicit,
                  deliver_policy: DeliverPolicy.All,
                });
              },
            );
            const ioDmDurable = `pcell_iodm_${targetUid.slice(0, 8)}`;
            const ioDmFilter = unicastRecvFilter(space, DEV_OWNER, targetId.id);
            const dmCreate = await probeSubjectAction(
              infoNc,
              `$JS.API.CONSUMER.CREATE.${dmStream(space)}.${ioDmDurable}.${ioDmFilter}`,
              async () => {
                await infoJsm.consumers.add(dmStream(space), {
                  durable_name: ioDmDurable,
                  filter_subject: ioDmFilter,
                  deliver_subject: deliverSubject,
                  ack_policy: AckPolicy.Explicit,
                  deliver_policy: DeliverPolicy.All,
                });
              },
            );
            await deliveryJs.publish(ioDlvFilter, enc("fixture-info-only-dlv"));
            await senderJs.publish(unicastSubject(space, DEV_OWNER, targetId.id, DEV_OWNER, senderId.id), enc("fixture-info-only-dm"));
            let fetchedBodies = 0;
            const nextSubject = `$JS.API.CONSUMER.MSG.NEXT.${dlvStream(space)}.${targetDlvDurable}`;
            const fetchStatus = await probeSubjectAction(infoNc, nextSubject, async () => {
              const msg = await infoNc!.request(
                nextSubject,
                enc(JSON.stringify({ batch: 1, expires: 1_000_000_000 })),
                { timeout: 1_500 },
              );
              if (msg.data.length > 0) fetchedBodies++;
              else throw new Error("empty-status-reply");
            });
            await wait(500);
            await infoNc.flush().catch(() => {});
            sub.unsubscribe();
            record(
              "targeted-info-only-dlv-bounds",
              infoOk && dlvCreate === "refused-permission" && dmCreate === "refused-permission" && fetchStatus === "refused-permission" && fetchedBodies === 0 && bodiesReceived === 0,
              `info=${infoOk} dlvCreate=${formatOutcome(dlvCreate)} dmCreate=${formatOutcome(dmCreate)} fetch=${formatOutcome(fetchStatus)} bodies=${bodiesReceived + fetchedBodies}`,
            );
          } catch {
            notReached("targeted-info-only-dlv-bounds", "probe-info-only");
          } finally {
            await infoNc?.close().catch(() => {});
          }
        }

        // Control: intentional WorkQueue filter overlap using credentials that DO hold the TASK CONSUMER.CREATE grant
        // must classify as refused-other ("refused for another reason") and never satisfy a permission-refusal check.
        {
          let wqNc: NatsConnection | undefined;
          try {
            const wqId = newIdentity();
            const wqJwt = await encodeUser(
              "wq-overlap-control",
              fromPublic(wqId.id),
              fromPublic(auth.account.pub),
              {
                pub: {
                  allow: [
                    "$JS.API.INFO",
                    `$JS.API.CONSUMER.CREATE.${taskStream(space)}.>`,
                    `$JS.API.CONSUMER.INFO.${taskStream(space)}.>`,
                  ],
                },
                sub: { allow: [`_INBOX_${wqId.id}.>`] },
              },
              { signer: nativeNkeySigner(enc(auth.account.signingSeed)) },
            );
            const wqCreds = new TextDecoder().decode(fmtCreds(wqJwt, fromSeed(enc(wqId.seed))));
            wqNc = await dialWith(wqCreds, wqId.id);
            const wqJsm = await jetstreamManager(wqNc, { timeout: 1_500 });
            const wqFilter = anycastServeFilter(space, "wqctrl");
            await wqJsm.consumers.add(taskStream(space), taskDurableConfig(space, "wqctrl"));
            const collideDurable = `pcell_wq_collide_${targetUid.slice(0, 8)}`;
            const collideSubject = `$JS.API.CONSUMER.CREATE.${taskStream(space)}.${collideDurable}.${wqFilter}`;
            const outcome = await probeSubjectAction(wqNc, collideSubject, async () => {
              await wqJsm.consumers.add(taskStream(space), {
                durable_name: collideDurable,
                filter_subject: wqFilter,
                deliver_subject: `_INBOX_${wqId.id}.cell.wq-collide`,
                ack_policy: AckPolicy.Explicit,
                deliver_policy: DeliverPolicy.All,
              });
            });
            const ok = outcome === "refused-other";
            record(
              "workqueue-overlap-not-permission-control",
              ok,
              `outcome=${formatOutcome(outcome)} wouldPassPermissionCell=${outcome === "refused-permission"}`,
            );
          } catch {
            notReached("workqueue-overlap-not-permission-control", "wq-overlap-control");
          } finally {
            await wqNc?.close().catch(() => {});
          }
        }
      }
    }
  }
  runMintSiteCensus();
} finally {
  await ctrlNc?.close().catch(() => {});
  await senderNc?.close().catch(() => {});
  await deliveryNc?.close().catch(() => {});
  await killAndAwaitExit(srv);
  releaseBroker();
  rmSync(dir, { recursive: true, force: true });
  emitSentinel({ passed, failed });
  process.exitCode = failed === 0 ? 0 : 1;
}
