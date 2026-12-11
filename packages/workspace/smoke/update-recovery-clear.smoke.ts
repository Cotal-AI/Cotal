/** A transaction clears the update recovery record only while it is still the record that transaction last
 *  wrote. A record another transaction rewrote, or a later revision of the same owner, previous and target,
 *  is left as it is.
 *
 *  Run: pnpm smoke:update-recovery-clear */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSuite } from "@cotal-ai/smoke-kit";

const home = mkdtempSync(join(tmpdir(), "recovery-clear-"));
process.env.COTAL_HOME = home;
const { clearOwnUpdateRecovery, dropInitialActivation, markInitialActivation, ownsUpdateRecovery, readUpdateRecovery, recordRetainedPending, takeInitialActivation, writeUpdateRecovery } = await import("../src/updates.js");
const { updateActivationBlocked, waitForUpdateClosure } = await import("../src/update-closure.js");
const { check, finish } = createSuite();

const owner = { pid: process.pid, start: "start-1", nonce: "nonce-1" };
const base = { previous: "1.0.0", target: "2.0.0", installed: "1.0.0", phase: "replacing" as const, reason: "global replacement in progress", owner };
try {
  writeUpdateRecovery(base);
  const own = readUpdateRecovery()!;
  check("the record this transaction last wrote is cleared", clearOwnUpdateRecovery(own) && readUpdateRecovery() === undefined, { after: readUpdateRecovery() ?? null });

  writeUpdateRecovery(base);
  const mine = readUpdateRecovery()!;
  writeUpdateRecovery({ ...base, owner: { pid: process.pid + 1, start: "start-2", nonce: "nonce-2" } });
  const other = readUpdateRecovery();
  check("a record another transaction rewrote is left", !clearOwnUpdateRecovery(mine) && JSON.stringify(readUpdateRecovery()) === JSON.stringify(other), { after: readUpdateRecovery() ?? null });

  writeUpdateRecovery(base);
  const earlier = readUpdateRecovery()!;
  await new Promise(resolve => setTimeout(resolve, 5));
  writeUpdateRecovery({ ...base, installed: "2.0.0", phase: "verified-ready" });
  const later = readUpdateRecovery();
  check("a later revision of the same owner, previous and target is left", !clearOwnUpdateRecovery(earlier) && JSON.stringify(readUpdateRecovery()) === JSON.stringify(later), { after: readUpdateRecovery() ?? null });

  writeUpdateRecovery(base);
  const read = readUpdateRecovery()!;
  await new Promise(resolve => setTimeout(resolve, 5));
  writeUpdateRecovery({ ...read });
  check("the same content rewritten later is a later revision", !clearOwnUpdateRecovery(read), { after: readUpdateRecovery() ?? null });
  // The initial-activation marker: one child of one transaction takes it, once.
  writeUpdateRecovery(base);
  const id = markInitialActivation({ version: "2.0.0", managers: [] });
  check("the parent marks the replacing record for one initial-activation child", typeof id === "string" && readUpdateRecovery()?.initialActivation?.id === id, { record: readUpdateRecovery() ?? null });
  const taken = takeInitialActivation();
  check("the first child takes it, with its cut", taken?.id === id && JSON.stringify(taken?.cut) === JSON.stringify({ version: "2.0.0", managers: [] }));
  check("taking it removes it from the record", readUpdateRecovery()?.initialActivation === undefined, { record: readUpdateRecovery() ?? null });
  check("a second child (target retry, resume) gets nothing", takeInitialActivation() === undefined);
  writeUpdateRecovery({ ...base, phase: "restoring" });
  check("a restoring record is never marked", markInitialActivation({}) === undefined && readUpdateRecovery()?.initialActivation === undefined);
  writeUpdateRecovery({ ...base, phase: "verified-ready" });
  check("a verified-ready record is never marked (a retry after activation)", markInitialActivation({}) === undefined);
  writeUpdateRecovery({ ...base, initialActivation: { id: "c".repeat(32), cut: {}, owner: "nonce-1" } });
  writeUpdateRecovery({ ...readUpdateRecovery()!, phase: "restoring" });
  check("a marker on a record that moved on is not taken", takeInitialActivation() === undefined);
  // The bound child writes the verified revision itself before its wait (executeUpdate's bound path); the marker its
  // parent wrote for it is still its own to take then.
  writeUpdateRecovery(base);
  const childMarker = markInitialActivation({ version: "2.0.0" });
  writeUpdateRecovery({ ...readUpdateRecovery()!, installed: "2.0.0", phase: "verified-ready" });
  check("the bound child takes its marker after writing the verified revision", childMarker !== undefined && takeInitialActivation()?.id === childMarker, { record: readUpdateRecovery() ?? null });
  // A resume rewrites the owner: the marker written under the dead parent is not the resumer's to take.
  writeUpdateRecovery(base);
  markInitialActivation({ version: "2.0.0" });
  writeUpdateRecovery({ ...readUpdateRecovery()!, owner: { pid: process.pid, start: "resumer-start", nonce: "resumer-nonce" } });
  check("a marker written under another owner is not taken after a resume", takeInitialActivation() === undefined, { record: readUpdateRecovery() ?? null });
  check("and it is dropped from the record", readUpdateRecovery()?.initialActivation === undefined, { record: readUpdateRecovery() ?? null });
  // The parent removes an unspent marker once its first child returns.
  writeUpdateRecovery(base);
  markInitialActivation({ version: "2.0.0" });
  dropInitialActivation();
  check("the parent drops an unspent marker after its first child", readUpdateRecovery()?.initialActivation === undefined && takeInitialActivation() === undefined);
  writeUpdateRecovery({ ...base, initialActivation: { id: "not hex", cut: {}, owner: "nonce-1" } });
  let refused = false;
  try { readUpdateRecovery(); } catch { refused = true; }
  check("a malformed marker makes the record unreadable, never ordinary", refused);
  // Ownership is the held closure's, not only the last write's: a record under another owner nonce is never this
  // transaction's, even when this process wrote it last, and a caller holding no closure owns nothing.
  writeUpdateRecovery(base);
  check("the record this process last wrote under its own closure nonce is owned", ownsUpdateRecovery("nonce-1"));
  writeUpdateRecovery({ ...base, owner: { pid: 4242, start: "other-start", nonce: "other-nonce" } });
  check("a record under another owner nonce is not owned, even when this process wrote it last", !ownsUpdateRecovery("nonce-1"));
  writeUpdateRecovery(base);
  check("a caller holding no closure owns no record", !ownsUpdateRecovery(undefined));
  // The paused retained decision: written only into this transaction's own record, as a paused record that keeps
  // its snapshot; a malformed one makes the record unreadable, never an ordinary pause.
  const pending = { id: "d".repeat(32), transaction: "nonce-1", installation: "/prefix/lib/node_modules/cotal-ai", target: "2.0.0", cut: {}, pin: {}, line: "Cotal 2.0.0 is installed and its service is running." };
  writeUpdateRecovery({ ...base, installed: "2.0.0", phase: "verified-ready", snapshot: "/config/.update-snapshot-x" });
  check("the transaction records its paused retained decision", recordRetainedPending("nonce-1", pending));
  const paused = readUpdateRecovery();
  check("the record is paused, keeps its snapshot and carries the decision",
    paused?.phase === "paused" && paused.installed === "2.0.0" && paused.snapshot === "/config/.update-snapshot-x" && paused.retainedPending?.id === pending.id, { record: paused ?? null });
  writeUpdateRecovery({ ...base, owner: { pid: 4242, start: "other-start", nonce: "other-nonce" } });
  const foreign = readUpdateRecovery();
  check("a record under another owner nonce is not written", !recordRetainedPending("nonce-1", pending) && JSON.stringify(readUpdateRecovery()) === JSON.stringify(foreign));
  writeUpdateRecovery(base);
  check("a caller holding no closure writes nothing", !recordRetainedPending(undefined, pending) && readUpdateRecovery()?.retainedPending === undefined);
  writeUpdateRecovery({ ...base, phase: "paused", retainedPending: { ...pending, id: "short" } });
  let malformed = false;
  try { readUpdateRecovery(); } catch { malformed = true; }
  check("a malformed retained decision makes the record unreadable, never an ordinary pause", malformed);
  writeUpdateRecovery({ ...base, phase: "paused", retainedPending: { ...pending, transaction: 7 } as never });
  malformed = false;
  try { readUpdateRecovery(); } catch { malformed = true; }
  check("a retained decision without its transaction is unreadable", malformed);
  writeUpdateRecovery({ ...base, phase: "replacing", retainedPending: pending });
  malformed = false;
  try { readUpdateRecovery(); } catch { malformed = true; }
  check("a retained decision on a record that is not paused is unreadable", malformed);
  // While a paused retained decision stands, the target service runs: a new space's Manager may start and its
  // connectors may be reconciled. Any other record that is not verified still blocks activation.
  const decision = { id: "e".repeat(32), transaction: "gone-nonce", installation: "/prefix/lib/node_modules/cotal-ai", target: "2.0.0", cut: {}, pin: {}, line: "Cotal 2.0.0 is installed and its service is running." };
  writeUpdateRecovery({ ...base, installed: "2.0.0", phase: "paused", owner: { pid: 999_999_999, start: "gone", nonce: "gone-nonce" }, snapshot: "/config/.update-snapshot-y", retainedPending: decision });
  check("a paused retained decision does not block the target service's activation", !updateActivationBlocked(), { record: readUpdateRecovery() ?? null });
  writeUpdateRecovery({ ...base, installed: "2.0.0", phase: "paused", reason: "repair failed" });
  check("an ordinary paused record still blocks activation", updateActivationBlocked());
  // While a paused retained decision stands, a command that waits for the installation is not told to restore it.
  writeUpdateRecovery({ ...base, installed: "2.0.0", phase: "paused", owner: { pid: 999_999_999, start: "gone", nonce: "gone-nonce" }, snapshot: "/config/.update-snapshot-y", retainedPending: decision });
  let refusal: string | undefined;
  try { waitForUpdateClosure(); } catch (error) { refusal = (error as Error).message; }
  check("a command waiting for the installation is never told to restore or rerun an update", refusal === undefined || !/restor|cotal update/i.test(refusal), { refusal: refusal ?? null });
  writeUpdateRecovery(base);
  clearOwnUpdateRecovery(readUpdateRecovery()!);
} finally {
  rmSync(home, { recursive: true, force: true });
}
finish();
