/**
 * The authority-owned attested managed-child write, its cuts, its exchange and its door: `pnpm smoke:managed-attested:auth`
 * (needs nats-server on PATH and a built core). Name cell ids after it to run only those.
 *
 * Before `src/managed-attested-write.ts` and `src/managed-attested-narrow.ts` exist, every cell that needs one
 * fails with "function absent" and the cells marked green pass, so the run is red for exactly that one reason.
 * The narrowing cells (group N) check ledger storage only: there is no callout and no broker connection in this rig. Exit 1 on any failure; exit 2
 * when a cell failed for a reason other than the function being absent.
 */
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Kvm } from "@nats-io/kv";
import { jetstreamManager } from "@nats-io/jetstream";
import { createEndpointStreams, createSpaceAuth, ensureAuthorityStores, isReachable, serverConfig } from "@cotal-ai/core";
import { userAuthStateDir } from "@cotal-ai/workspace";
import { openAuthorityClient } from "../src/authority-client.js";
import { openLifecycleRegistry } from "../src/lifecycle-registry.js";
import { makeLedgerScannerOverConnection } from "../src/ledger-scanner.js";
import { pickFreePort } from "../../../packages/core/smoke/_free-port.js";
import { SMOKE_BROKER_TOKEN, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { ADMISSION_OBSERVED, BLOCKED, buildRig, managedAttestedWriteCells, RESULT, runCells, TALLY } from "./managed-attested-write.cells.js";
import { managedAttestedNarrowCells, NOT_COVERED, OBSERVED } from "./managed-attested-narrow.cells.js";
import { managedAttestedExchangeCells } from "./managed-attested-exchange.cells.js";
import { managedAttestedDoorCells } from "./managed-attested-door.cells.js";
import { managedAttestedStarterCells } from "./managed-attested-starters.cells.js";

const PORT = await pickFreePort();
const SERVERS = `nats://127.0.0.1:${PORT}`;
const space = `maw-${randomUUID().slice(0, 8)}`;
const auth = await createSpaceAuth(space);
const tmp = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const dir = userAuthStateDir(tmp, space);
mkdirSync(dir, { recursive: true });
writeFileSync(join(tmp, "server.conf"), serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port: PORT, storeDir: join(tmp, "js") }));
const broker = spawn("nats-server", ["-c", join(tmp, "server.conf")], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(broker, tmp);
const exited = (): Promise<void> => new Promise(resolve => {
  if (broker.exitCode !== null || broker.signalCode !== null) return resolve();
  broker.once("exit", () => resolve());
  setTimeout(resolve, 3000);
});

let wide: Awaited<ReturnType<typeof openAuthorityClient>> | undefined;
let code = 0;
try {
  let up = false;
  for (let i = 0; i < 50 && !up; i++) { up = await isReachable(SERVERS); if (!up) await new Promise(r => setTimeout(r, 200)); }
  if (!up) throw new Error(`nats-server did not come up on ${PORT}`);
  wide = await openAuthorityClient({ server: SERVERS, space, dataAccount: { pub: auth.account.pub, signingSeed: auth.account.signingSeed },
    label: `rig:${space}`, grants: () => ({ publish: [">"], subscribe: [">"] }), log: () => {} });
  const jsm = await jetstreamManager(wide.nc);
  const kvm = new Kvm(wide.nc);
  await ensureAuthorityStores(jsm, kvm, space);
  await createEndpointStreams(jsm, kvm, space);
  const reg = await openLifecycleRegistry(wide.nc, space, makeLedgerScannerOverConnection(wide.nc, space));
  const rig = await buildRig(wide.nc, space, dir, reg, { servers: SERVERS, auth });
  const all = [...managedAttestedWriteCells(rig), ...managedAttestedNarrowCells(rig), ...managedAttestedExchangeCells(rig), ...managedAttestedStarterCells(rig), ...managedAttestedDoorCells(rig)];
  const selected = process.argv.slice(2);
  if (selected.some(id => !all.some(cell => cell.id === id))) throw new Error("Unknown attested-write cell ID.");
  const cells = selected.length ? all.filter(cell => selected.includes(cell.id)) : all;
  const { passed, failed, absent, future, unresolved, pending } = await runCells(cells, line => console.log(line));
  const green = cells.filter(c => c.green).length;
  console.log(`\nmanaged attested write rig: ${passed} passed, ${failed} failed (${absent} because the function is absent, ${unresolved} because replay is unresolved: no attempt-bound evidence, ${future} for the exchange requirement not yet implemented in the issuer, ${pending} pending product), ${cells.length} cells, ${green} rig-sanity cells`);
  console.log(`  failed cells (${[...RESULT].filter(([, result]) => result === "FAIL").length}): ${[...RESULT].filter(([, result]) => result === "FAIL").map(([id]) => id).join(", ")}`);
  const unresolvedCells = [...TALLY.unresolved].map(id => `${id} (${RESULT.get(id) ?? "not run"})`).join(", ");
  console.log(`  (a) positives through stock verification: ${TALLY.positives} rows written by a call during which a real issuer session on the rig's broker asked its source check; ${TALLY.positivesWithoutSession} written without that`);
  console.log(`  (b) refusals for an unavailable proof, with no uid claimed, no handoff consumed and no row: ${TALLY.unavailable.length}${TALLY.unavailable.map(line => `\n      ${line}`).join("")}`);
  console.log(`  (c) unresolved prior state, refused and NOT answered replays: ${TALLY.unresolved.size} cell(s): ${unresolvedCells || "none"}. A cell marked PASS here passes because a refusal was allowed, not because a replay was answered.`);
  for (const line of ADMISSION_OBSERVED) console.log(`  ${line}`);
  for (const line of BLOCKED) console.log(`  ${line}`);
  for (const line of OBSERVED) console.log(`  ${line}`);
  for (const line of NOT_COVERED) console.log(`  ${line}`);
  if (failed > 0) code = failed === absent + future + unresolved + pending ? 1 : 2;
} catch (e) {
  console.error("rig setup failed:", e);
  code = 3;
} finally {
  await wide?.close().catch(() => {});
  broker.kill("SIGTERM");
  await exited();
  rmSync(tmp, { recursive: true, force: true });
  releaseBroker();
}
process.exit(code);
