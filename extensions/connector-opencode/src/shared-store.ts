import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { namedSeatHomeDir } from '@cotal-ai/core/seat-store';
import { createPrivateRecord, mkSecretDir } from '@cotal-ai/core/secret-fs';

export interface StoreScope {
  workspace: string;
  space: string;
  owner?: string;
}

/** Never select the user's ordinary OpenCode database or import an existing private seat. */
export function sharedDirectory(scope: StoreScope): string {
  const key = createHash('sha256').update(JSON.stringify([scope.space, scope.owner ?? null])).digest('hex');
  return namedSeatHomeDir(scope.workspace, 'opencode-hosts', scope.space, key);
}

export function sharedSeatMarker(home: string): string {
  return join(home, 'shared-opencode');
}

/** Check before minting the private spec (which clears the quit receipt), and
 * under the launch lock in case an older spec outlives its original binding. */
export function requirePrivateSeat(home: string): void {
  if (lstatSync(sharedSeatMarker(home), {throwIfNoEntry:false}))
    throw Error('this OpenCode seat belongs to its original shared server');
}

/** An unobserved server exit leaves the store reserved. A dead parent alone cannot
 * establish that its detached server is gone. */
export function claimSharedStore(scope: StoreScope) {
  const data = sharedDirectory(scope);
  mkSecretDir(data);
  const claim = join(data, 'active');
  const nonce = randomUUID();
  createPrivateRecord(claim, nonce);
  try {
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      const st = lstatSync(join(data, `opencode.db${suffix}`), {throwIfNoEntry:false});
      if (st && (!st.isFile() || st.nlink !== 1 || st.uid !== process.getuid?.())) throw Error('invalid shared OpenCode store');
    }
  } catch (error) { unlinkSync(claim); throw error; }
  return {data, release() {
    if (readFileSync(claim, 'utf8') !== nonce) throw Error('shared OpenCode store ownership changed');
    unlinkSync(claim);
  }};
}
