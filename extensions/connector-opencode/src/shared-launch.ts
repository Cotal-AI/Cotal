/** Internal composition for an isolated, single-workspace Manager. A request cannot
 * select a server, and a previous lifecycle cannot migrate to a fresh server. */
import { writeLaunchArtifact, type Connector, type LaunchOpts } from '@cotal-ai/core';
import { readFileSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { createPrivateRecord, mkSecretDir, writeSecretFileAtomic } from '@cotal-ai/core/secret-fs';
import { seatStoreDir } from '@cotal-ai/core/seat-store';
import { mintSessionStatePath } from './session-continuation.js';
import { sharedDirectory, sharedSeatMarker } from './shared-store.js';
import { routePath } from './shared-route-path.js';
import type { ServeRead } from './private-serve.js';
import { SHARED_SKILLS_UNAVAILABLE } from './skills.js';
import { validateOpenCodeLaunchOptions } from './launch-config.js';

/** The Manager attests the account. Neither a persona nor a caller may select it. */
export function hostPrincipal(opts: LaunchOpts, owner?: string): string | undefined {
  const auth = opts.userAuth;
  if (!auth) return owner === undefined ? opts.id : undefined;
  if (owner && auth.managerOwnerMatch === true && auth.owner === owner && auth.actor === opts.name)
    return `${owner}.${auth.actor}`;
  return undefined;
}

export function sharedLaunch(build: Connector['buildLaunch'], host: ServeRead & {
  admitting(): boolean;
  workspace: string; owner?: string; directories: readonly string[]; space: string; routes: string; routeToken: string; shim: string; model: string; bin: string; version: string;
}): Connector['buildLaunch'] {
  const directory = sharedDirectory(host);
  if (host.retainedDirectory !== directory) throw Error('shared OpenCode requires its own retained store');
  return (opts: LaunchOpts) => {
    if (opts.fromRetainedRecord !== true) validateOpenCodeLaunchOptions(opts);
    if (opts.validateOnly) return build(opts);
    const uid = opts.lifecycleUid;
    if (!uid || opts.workspaceRoot !== host.workspace || opts.space !== host.space)
      throw Error('incompatible shared OpenCode launch');
    const home = seatStoreDir(host.workspace, uid);
    const marker = sharedSeatMarker(home);
    const prior = lstatSync(marker, {throwIfNoEntry:false});
    const db = lstatSync(join(home, 'opencode.db'), {throwIfNoEntry:false});
    const target = opts.continueSession ?? opts.reopenSession;
    if (prior && db) throw Error('ambiguous OpenCode store');
    const id = hostPrincipal(opts, host.owner);
    if (!id || !opts.cwd || !host.directories.includes(opts.cwd))
      throw Error('incompatible shared OpenCode launch');
    // Admission decides only where new conversations start. Check the original
    // receipt before either launcher can clear it.
    if (!prior && !db && !host.admitting() && target === undefined) return build(opts);
    if (target !== undefined) {
      if (!prior && (!db?.isFile() || db.nlink !== 1 || db.uid !== process.getuid?.()))
        throw Error('cannot move an existing conversation into a shared host');
      const path = mintSessionStatePath({}, {...opts,validateOnly:true});
      if (!path) throw Error('missing original seat receipt');
      const state = JSON.parse(readFileSync(path, 'utf8'));
      // A hard preservation cut cannot run the quit hook. Only the Manager's
      // post-exit batch may use that checkpoint on a new, unbound shared host.
      const preserved = prior && opts.preservedExit === true && state.status === 'running' &&
        !lstatSync(routePath(host.routes, target, opts.cwd), {throwIfNoEntry:false});
      if (!target || state.version !== 1 || state.sessionId !== target || (state.status !== 'quit' && !preserved))
        throw Error('OpenCode requires the stopped original seat');
      if (!prior) return build(opts);
    }
    if (opts.capabilities?.length)
      throw Error(`a shared OpenCode host gives its agents no extra capabilities, and ${opts.name} has ${opts.capabilities.join(', ')}. Take them away from ${opts.name}, or give the work to an agent on a private host.`);
    if (host.signal.aborted || opts.resume || opts.variant || opts.model !== host.model ||
        opts.events !== false || opts.askPermissions || opts.launchOptions && Object.keys(opts.launchOptions).length)
      throw Error('incompatible shared OpenCode launch');
    if (opts.skills?.view.skills.length) throw Error(SHARED_SKILLS_UNAVAILABLE);
    // Which seat this is. Its rights are not part of it: they come from its present grant, which can
    // change while the seat is stopped.
    const hash = (...parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
    const seat = [directory, uid, id, opts.name, opts.cwd, opts.model, opts.role || undefined];
    const binding = hash(...seat);
    if (prior) {
      const marked = prior.isFile() && prior.nlink === 1 ? readFileSync(marker,'utf8') : '';
      // 0.242.0 and older also hashed the rights of the first start. A seat they marked proves itself
      // once with those rights.
      const older = marked === hash(...seat, opts.subscribe, opts.allowSubscribe, opts.allowPublish, opts.capabilities);
      if (!target || (marked !== binding && !older))
        throw Error('shared OpenCode requires the stopped original seat');
      if (older) writeSecretFileAtomic(marker, binding);
    } else {
      if (db) throw Error('existing private seat cannot change hosts');
      build({...opts,validateOnly:true});
      mkSecretDir(home);
      createPrivateRecord(marker,binding);
    }
    const spec = build(opts);
    if (!spec.env || !spec.sessionStatePath || !spec.control || !spec.artifacts) throw Error('missing managed launch material');
    const file = writeLaunchArtifact(spec.artifacts, 'cotal-host-', 'host.json', JSON.stringify({
      url:host.url, auth:host.auth, routes:host.routes, routeToken:host.routeToken, cwd:opts.cwd, version:host.version, bin:host.bin, uid,
    }));
    return {...spec, command:process.execPath, args:[host.shim], headless:true, env:{...spec.env, COTAL_SHARED_HOST_FILE:file}};
  };
}
