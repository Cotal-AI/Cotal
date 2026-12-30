import { boundedValue, mintAccountCensusCreds, newIdentity, oneLine, readAccountConnections, type AccountConnection, type AccountConnectionList } from "@cotal-ai/core";
import {
  CommandFailure, getSpaceAuth, presentationOf, recordOperationSpace, resolveMeshTarget, retainedSeedForSystemAccount, rotationAdvice,
  workspaceSecretStore, writeResult, type MeshTarget, type Report,
} from "@cotal-ai/workspace";
import { brokerStoreWrite, readStoredBytes, recordedStoreAtBroker, storeFull, type StoreWriteObservation } from "../lib/broker-store-health.js";

const OPEN_ROWS = 100, CLOSED_ROWS = 20, NAME_MAX = 80;

type Connections = { state: "read"; open: AccountConnectionList; closed: AccountConnectionList } | { state: "not-available"; reason: string };

interface BrokerReport {
  kind: "broker-report";
  space: string;
  server: string;
  root: string;
  readAt: string;
  connections: Connections;
  storage: { path: string | null; storedBytes: number | null; capBytes: number | null; full: boolean; logged: StoreWriteObservation };
}

/** `cotal doctor broker`: what the broker of a space says about its connections and its storage. It reads with a
 *  sign-in made for this one run, which lasts minutes and may ask for the connections of this one account. */
export async function doctorBroker(values: { space?: string; json?: boolean; plain?: boolean }): Promise<void> {
  const mesh = resolveMeshTarget(process.cwd(), { ...(values.space === undefined ? {} : { space: values.space }), readOnly: true });
  recordOperationSpace(mesh.space);
  const target = { space: mesh.space, server: mesh.server, root: mesh.root };
  if (mesh.userAuth?.remote)
    throw new CommandFailure("refused", "UNSUPPORTED", `the broker of space ${mesh.space} runs elsewhere, and only the computer that runs a broker can read its connections`, { target, remedy: "run this command on the computer that runs the broker" });
  const connections: Connections = mesh.mode === "open"
    ? { state: "not-available", reason: "This space is open, so its broker has no system account that could list the connections." }
    : { state: "read", ...await readConnections(mesh, target) };
  const storedBytes = await readStoredBytes(mesh, "doctor-broker");
  if (connections.state !== "read" && storedBytes === undefined) throw unanswered(target);
  const store = recordedStoreAtBroker(mesh.root, mesh.space, mesh.server);
  const result: BrokerReport = {
    kind: "broker-report", ...target, readAt: new Date().toISOString(), connections,
    storage: {
      path: store?.path ?? null, storedBytes: storedBytes ?? null, capBytes: store?.cap ?? null,
      full: storedBytes !== undefined && storeFull(mesh.root, mesh.space, storedBytes) !== undefined,
      logged: brokerStoreWrite(mesh.root, mesh.space, mesh.server),
    },
  };
  writeResult(presentationOf(values), { command: "doctor broker", target, result }, brokerView);
}

function unanswered(target: { space: string; server: string }, error?: unknown): CommandFailure {
  const why = error === undefined ? "" : `: ${oneLine(error instanceof Error ? error.message : String(error))}`;
  return new CommandFailure("refused", "TARGET_UNAVAILABLE", `the broker at ${target.server} did not answer${why}`, {
    target, ...(error === undefined ? {} : { cause: error }), remedy: `check it with \`cotal status --space ${target.space}\`, then run this again`,
  });
}

async function readConnections(mesh: MeshTarget, target: { space: string; server: string; root: string }): Promise<{ open: AccountConnectionList; closed: AccountConnectionList }> {
  const store = workspaceSecretStore(mesh.root), auth = mesh.auth ?? await getSpaceAuth(store, mesh.space);
  if (!auth) throw new CommandFailure("refused", "AUTH_REQUIRED", `this computer does not hold the keys of space ${mesh.space}`, { target, remedy: "run this command on the computer that runs the broker" });
  const signingSeed = await retainedSeedForSystemAccount(store, mesh.root, auth.sys.pub);
  if (!signingSeed)
    throw new CommandFailure("refused", "AUTH_REQUIRED", `the folder of space ${mesh.space} keeps no key for the broker's system account, which lists the connections`, { target, remedy: rotationAdvice(mesh.root) });
  const creds = await mintAccountCensusCreds({ account: { pub: auth.account.pub }, sys: { pub: auth.sys.pub, signingSeed } }, newIdentity());
  try {
    const read = await readAccountConnections({ servers: mesh.server, tls: mesh.tlsRequired, creds, accountId: auth.account.pub });
    return { open: shown(read.open), closed: shown(read.closed) };
  } catch (error) {
    throw unanswered(target, error);
  }
}

/** A client chooses its own name, so its control characters are shown as text, in JSON as well. */
function shown(list: AccountConnectionList): AccountConnectionList {
  return { total: list.total, connections: list.connections.map((row) => ({ ...row, name: oneLine(boundedValue(row.name, NAME_MAX)), ...(row.reason === undefined ? {} : { reason: oneLine(row.reason) }) })) };
}

const when = (iso: string | undefined): string => iso ? iso.replace(/\.\d+Z$/, "Z") : "not reported";
const named = (row: AccountConnection): string => row.name || "(no name)";
const reasonOf = (row: AccountConnection): string => row.reason ?? "unknown";

/** How often each reason stands in the list, the most frequent first, with the newest time. */
function byReason(rows: readonly AccountConnection[]): { reason: string; count: string; last: string }[] {
  const groups = new Map<string, { count: number; last: string }>();
  for (const row of rows) {
    const group = groups.get(reasonOf(row)) ?? { count: 0, last: "" }, closedAt = row.closedAt ?? "";
    groups.set(reasonOf(row), { count: group.count + 1, last: closedAt > group.last ? closedAt : group.last });
  }
  return [...groups].sort(([, a], [, b]) => b.count - a.count).map(([reason, { count, last }]) => ({ reason, count: String(count), last: when(last) }));
}

function loggedText(logged: StoreWriteObservation): string {
  if (logged.state === "write-failed") return `a write failed at ${logged.at}: ${oneLine(logged.cause)}${logged.jetStreamDisabled ? "; the broker disabled JetStream until it restarts" : ""}`;
  if (logged.state === "damaged") return `damage in a stored file at ${logged.at}: ${logged.warning}`;
  if (logged.state === "not-checked") return `not checked: ${logged.reason}`;
  return "no failed write and no damage since the broker started";
}

function brokerView(report: BrokerReport): Report {
  const { connections, storage } = report;
  const sections: Report["sections"][number][] = [{ title: "Broker", blocks: [
    { kind: "fields", rows: [["Space", report.space], ["Address", report.server], ["Read at", when(report.readAt)]] },
    ...(connections.state === "read" ? [] : [{ kind: "lines" as const, lines: [`${connections.reason} Only its storage is shown.`] }]),
  ] }];
  if (connections.state === "read") {
    const { open, closed } = connections;
    sections.push({ title: `Open connections: ${open.total}`, blocks: [
      { kind: "table", columns: [{ key: "name", label: "Connection" }, { key: "pending", label: "Waiting bytes" }, { key: "in", label: "Sent" }, { key: "out", label: "Received" }, { key: "active", label: "Last active" }, { key: "since", label: "Connected" }],
        rows: open.connections.slice(0, OPEN_ROWS).map((row) => ({ name: named(row), pending: String(row.pendingBytes), in: String(row.inMsgs), out: String(row.outMsgs), active: when(row.lastActivity), since: when(row.since) })) },
      ...(open.total > OPEN_ROWS ? [{ kind: "lines" as const, lines: [`The ${OPEN_ROWS} with the most waiting bytes are shown. \`--json\` lists up to 1024.`] }] : []),
    ] });
    if (closed.connections.length > 0) sections.push({ title: `Closed connections the broker remembers: ${closed.total}`, blocks: [
      { kind: "table", columns: [{ key: "reason", label: "Reason, as the broker gives it" }, { key: "count", label: "Count" }, { key: "last", label: "Last" }], rows: byReason(closed.connections) },
      ...(closed.total > closed.connections.length ? [{ kind: "lines" as const, lines: [`Counted over the newest ${closed.connections.length}.`] }] : []),
    ] }, { title: "Newest closed connections", blocks: [
      { kind: "table", columns: [{ key: "name", label: "Connection" }, { key: "closed", label: "Closed" }, { key: "since", label: "Connected" }, { key: "reason", label: "Reason" }],
        rows: closed.connections.slice(0, CLOSED_ROWS).map((row) => ({ name: named(row), closed: when(row.closedAt), since: when(row.since), reason: reasonOf(row) })) },
    ] });
  }
  sections.push({ title: "Storage", blocks: [{ kind: "fields", rows: [
    ["Folder", storage.path ?? "not recorded on this computer"],
    ["Stored", storage.storedBytes === null ? "not read" : `${storage.storedBytes} bytes${storage.full ? ", over the cap: the broker refuses every write" : ""}`],
    ["Cap", storage.capBytes === null ? "none recorded" : `${storage.capBytes} bytes`],
    ["Broker log", loggedText(storage.logged)],
  ] }] });
  return { sections };
}
