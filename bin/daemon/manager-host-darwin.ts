import { createHash } from "node:crypto";
import { closeSync, lstatSync, realpathSync } from "node:fs";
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
    const receipt = { label: where.unit, argv, sha256 };
    if (Buffer.byteLength(JSON.stringify(receipt)) > 60 * 1024) throw new Error("The hosted Manager LaunchAgent receipt exceeds its bounded size");
    return receipt;
  },
  async launch(where, { env }, ticket) {
    const receipt = managerLaunchdReceipt(ticket.native, where.file, where.unit);
    closeSync(openPrivateAppend(log(where.file)));
    await registerManagerLaunchAgent(where.file, receipt, log(where.file), env);
  },
  alive(id) { return processBirth(id.pid) === id.birth; },
  async inactive(where, ticket) {
    const hasIdentity = !!lstatSync(where.identity, { throwIfNoEntry: false });
    const job = await observeManagerLaunchAgent(where.file, managerLaunchdReceipt(ticket.native, where.file, where.unit), !hasIdentity);
    return !job || job.pid === undefined && (hasIdentity || job.exited);
  },
  async reap(where, ticket) {
    const requireExit = !lstatSync(where.identity, { throwIfNoEntry: false });
    await reapManagerLaunchAgent(where.file, managerLaunchdReceipt(ticket.native, where.file, where.unit), requireExit);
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
    await managerLaunchctl(["kill", signal.slice(3), `${managerLaunchdDomain()}/${where.unit}`]);
  },
  async stop(where, id, expected, ticket, beforeForce) {
    if (id.invocation !== expected) throw new Error("The hosted Manager LaunchAgent changed before stop");
    const receipt = managerLaunchdReceipt(ticket.native, where.file, where.unit);
    await bootoutManagerLaunchAgent(where.file, receipt, id, false, beforeForce);
    await darwinManagerHost.reap(where, ticket);
  },
  connect(where, id) { return connectUnixManager(where.socket, id.pid, () => darwinManagerHost.alive(id)); },
  listen(where, receive) { return listenUnixManager(where.socket, receive); },
  async ownIdentity(where, ticket) {
    const birth = processBirth(process.pid);
    if (!birth || process.ppid !== 1) throw new Error("The hosted Manager was not started by launchd");
    const receipt = managerLaunchdReceipt(ticket.native, where.file, where.unit);
    const bootstrap = receipt.argv.findIndex(arg => arg.endsWith("/manager-launchd-entry.js"));
    const [root, entry, ...args] = receipt.argv.slice(bootstrap + 1);
    // The pinned CLI wrapper may replace argv[1] with its private runtime entry.
    if (bootstrap < 1 || !root || realpathSync(root) !== process.cwd() || !entry || JSON.stringify(args) !== JSON.stringify(process.argv.slice(2))) {
      throw new Error("The hosted Manager did not enter its recorded launch coordinates");
    }
    await assertManagerLaunchAgentProcess(where.file, receipt, process.pid, birth);
    return { invocation: invocation(where.unit, process.pid, birth) };
  },
};
