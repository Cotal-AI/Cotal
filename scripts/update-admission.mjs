/** How an update treated the agents that ran, read from what it left on disk and printed. Only fixed words leave it. */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const workflowWaitPrefix = 'The new Cotal version is waiting for ';
const parsed = file => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return undefined; } };

/** The word for an update that waits. Its reason is free text, so only a fixed beginning counts. */
export function deferredWord(reason) {
  if (typeof reason !== 'string' || reason === '') return 'unread';
  return reason.startsWith(workflowWaitPrefix) ? 'deferred-workflow' : 'deferred-other';
}

/** A deferred activation leaves its reason on disk; a consented stop prints one fixed line per seat.
 *  A completed update of a cell holding one seat that printed no stop line kept the hosted Manager. */
export function readAdmission({ cotalHome, target, updateStdout, space, seatName }) {
  const records = existsSync(cotalHome) ? readdirSync(cotalHome).filter(name => /^update-activation-[0-9a-f]{64}\.json$/.test(name)) : [];
  const deferred = records.map(name => parsed(join(cotalHome, name))).find(record => record?.v === 1 && record.target === target);
  if (deferred) return deferredWord(deferred.reason);
  if (updateStdout.split('\n').includes(`stopping ${seatName} in ${space}`)) return 'consent-stop';
  return parsed(join(cotalHome, 'update-attempt.json'))?.result === `updated to ${target}` ? 'retain-hosted' : 'unread';
}
