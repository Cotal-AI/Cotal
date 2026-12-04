import { createHash } from "node:crypto";
import { closeSync, lstatSync } from "node:fs";
import { dirname, join } from "node:path";
import { openPrivateAppend } from "@cotal-ai/core";
import { spaceSegment } from "@cotal-ai/workspace";
import { assertSocketPathFits, checkDir } from "./endpoint.js";
import { processBirth } from "./lifetime.js";
import type { ManagerHost } from "./manager-host.js";
import { connectUnixManager, listenUnixManager, readUnixManagerRecord, reapUnixManagerSocket } from "./manager-host-unix.js";
import { assertManagerLaunchAgentAvailable, assertManagerLaunchAgentProcess, bootoutManagerLaunchAgent, managerLaunchctl,
  managerLaunchdArgv, managerLaunchdDefinition, managerLaunchdDomain, managerLaunchdLabel, managerLaunchdReceipt,
  observeManagerLaunchAgent, reapManagerLaunchAgent, registerManagerLaunchAgent } from "./manager-launchd-definition.js";

const log = (file: string) => join(dirname(file), "manager-launchd.log");
const invocation = (unit: string, pid: number, birth: string) => createHash("sha256")
  .update(JSON.stringify([unit, pid, birth])).digest("hex").slice(0, 32);

export const darwinManagerHost: ManagerHost = {
  location(home, space, paths, ticket) {
    const file = join(home, "daemon", spaceSegment(space), "manager-unit.json");
    const tag = createHash("sha256").update(JSON.stringify([home, space])).digest("hex").slice(0, 20);
    const socket = join(paths.dir!, `m-${tag}.sock`);
    assertSocketPathFits(socket);
    return { file, identity: `${file}.pid`, socket, unit: managerLaunchdLabel(home, space, ticket?.nonce ?? "") };
  },
  readRecord: file => readUnixManagerRecord(file, 64 * 1024),
  assertAvailable: assertManagerLaunchAgentAvailable,
  async prepareLaunch(where, { node, args, root, env }) {
    await assertManagerLaunchAgentAvailable();
    checkDir(root);
    const argv = managerLaunchdArgv(node, args, root, where.unit);
    const { sha256 } = managerLaunchdDefinition(where.unit, argv, log(where.file), env);
    return { label: where.unit, argv, sha256 };
  },
  async launch(where, { env }, ticket) {
    const receipt = managerLaunchdReceipt(ticket.native, where.file, where.unit);
    closeSync(openPrivateAppend(log(where.file)));
    await registerManagerLaunchAgent(where.file, receipt, log(where.file), env);
  },
  alive(id) { return processBirth(id.pid) === id.birth; },
  async inactive(where, ticket) {
    const job = await observeManagerLaunchAgent(where.file, managerLaunchdReceipt(ticket.native, where.file, where.unit));
    // A bootstrapped job may not have acquired its PID yet. Leave its launch pending.
    return !job || job.pid === undefined && !!lstatSync(where.identity, { throwIfNoEntry: false });
  },
  async reap(where, ticket) {
    await reapManagerLaunchAgent(where.file, managerLaunchdReceipt(ticket.native, where.file, where.unit));
    reapUnixManagerSocket(where.socket);
  },
  async verify(where, id, ticket) {
    const expected = invocation(where.unit, id.pid, id.birth);
    if (id.invocation !== expected) throw new Error("The hosted Manager LaunchAgent invocation changed");
    await assertManagerLaunchAgentProcess(where.file, managerLaunchdReceipt(ticket.native, where.file, where.unit), id.pid, id.birth);
    return expected;
  },
  async signal(where, signal, id, expected, ticket) {
    if (await darwinManagerHost.verify(where, id, ticket) !== expected) throw new Error("The hosted Manager LaunchAgent changed before signal");
    await managerLaunchctl(["kill", signal, `${managerLaunchdDomain()}/${where.unit}`]);
  },
  async stop(where, id, expected, ticket) {
    if (id.invocation !== expected) throw new Error("The hosted Manager LaunchAgent changed before stop");
    const receipt = managerLaunchdReceipt(ticket.native, where.file, where.unit);
    await bootoutManagerLaunchAgent(where.file, receipt, id);
    await reapManagerLaunchAgent(where.file, receipt);
    reapUnixManagerSocket(where.socket);
  },
  connect(where, id) { return connectUnixManager(where.socket, id.pid, () => darwinManagerHost.alive(id)); },
  listen(where, receive) { return listenUnixManager(where.socket, receive); },
  async ownIdentity(where, ticket) {
    const birth = processBirth(process.pid);
    if (!birth || process.ppid !== 1) throw new Error("The hosted Manager was not started by launchd");
    await assertManagerLaunchAgentProcess(where.file, managerLaunchdReceipt(ticket.native, where.file, where.unit), process.pid, birth);
    return { invocation: invocation(where.unit, process.pid, birth) };
  },
};
