import {join} from 'node:path';

export function manualNpmProbeFixture({previous, target, cli, ready, before, calls, at, ok}) {
  const home = '/isolated', prefix = join(home, 'prefix');
  const isolatedCli = join(prefix, 'lib/node_modules/cotal-ai/dist/cotal.js');
  const cmd = (label, argv, reply, scoped = false) => calls.push({label,
    argv: [scoped ? isolatedCli : cli, ...argv], ...(scoped ? {home} : {}), ...reply, startedAt: at, finishedAt: at});
  const inventory = extensions => ({extensions, installedExtensions: extensions});
  const current = ['tmux', 'connector-claude-code', 'connector-opencode', 'connector-codex', 'connector-hermes', 'connector-jcode', 'pi', 'web']
    .map(name => ({pkg: `@cotal-ai/${name}`, version: target}));
  const old = current.map(row => ({...row, version: previous}));
  const cleanVersion = {...ok, stdout: `cotal-ai ${target}\n`};
  const version = {...ok, stdout: `${cleanVersion.stdout}  Reconciliation pending: Run \`cotal update\` to reconcile this home's extensions.\n`};
  const runtime = (exit, reachable, error) => ({...ok, exit, stdout: JSON.stringify({result: {items: [{name: 'tmux', state: 'installed', package: '@cotal-ai/tmux', reachable, error}]}})});
  const refused = runtime(4, null, `@cotal-ai/tmux is ${previous} and this cotal is ${target} - run \`cotal update --self\` to reconcile this installation`);
  const loaded = runtime(0, true, null);
  const absent = {...ok, exit: 2, stdout: JSON.stringify({error: {cause: {code: 'NOT_RUNNING'}}})};
  const statusArgs = ['daemon', 'status', '--daemon-home', join(home, 'daemon'), '--json'];
  const offline = {...ok, stderr: `! Could not reconcile @cotal-ai/tmux@${previous} to ${target} after npm's registry attempts. Run \`cotal update\` when the registry is reachable.\n`};
  const isolated = {home, daemonBefore: absent, daemonAfter: absent,
    stale: {version, runtimes: refused, ...inventory(old)},
    offline: {command: offline, runtimes: refused, ...inventory([old[0], ...current.slice(1)])},
    online: {command: ok, version: cleanVersion, runtimes: loaded, ...inventory(current)}};
  calls.push({label: 'isolated manual npm install target', home, argv: ['install', '-g', '--prefix', prefix, `cotal-ai@${target}`, '--no-audit', '--no-fund'], ...ok, startedAt: at, finishedAt: at});
  cmd('isolated manual npm daemon absent before probes', statusArgs, absent, true);
  cmd('isolated manual npm CLI version', ['--version'], version, true);
  cmd('isolated manual npm stale extension root', ['ext', '--json'], ok, true);
  cmd('isolated manual npm stale runtimes', ['runtimes', '--json'], refused, true);
  cmd('bare manual npm launch gate when registry unreachable', ['space', 'forget', 'manual-npm-gate-offline'], offline, true);
  cmd('bare manual npm runtimes while registry unreachable', ['runtimes', '--json'], refused, true);
  cmd('offline manual npm extension root', ['ext', '--json'], ok, true);
  cmd('bare manual npm launch gate reconciles official extensions', ['space', 'forget', 'manual-npm-gate-online'], ok, true);
  cmd('bare manual npm version after launch gate', ['--version'], cleanVersion, true);
  cmd('bare manual npm runtimes after launch gate', ['runtimes', '--json'], loaded, true);
  cmd('reconciled manual npm extension root', ['ext', '--json'], ok, true);
  cmd('isolated manual npm daemon absent after probes', statusArgs, absent, true);

  const blocked = {...ok, stdout: JSON.stringify({result: {...JSON.parse(before.stdout).result, generation: {installed: target, running: previous}}})};
  const request = {path: '@cotal-ai/tmux', at};
  cmd('native manual npm extension root before install', ['ext', '--json'], ok);
  cmd('bare manual npm extension root', ['ext', '--json'], ok);
  cmd('native manual npm status during held tmux request', ['daemon', 'status', '--json'], blocked);
  cmd('native manual npm version at daemon readiness', ['--version'], cleanVersion);
  cmd('native manual npm runtimes at daemon readiness', ['runtimes', '--json'], loaded);
  cmd('native manual npm extension root at daemon readiness', ['ext', '--json'], ok);
  cmd('reset tmux to B before scheduled reconciliation', ['ext', 'add', `@cotal-ai/tmux@${previous}`], ok);
  cmd('manual npm version before scheduled reconciliation', ['--version'], version);
  cmd('manual npm version after scheduled reconciliation', ['--version'], cleanVersion);
  cmd('manual npm runtimes after scheduled reconciliation', ['runtimes', '--json'], loaded);
  cmd('manual npm daemon status after scheduled reconciliation', ['daemon', 'status', '--json'], ready);
  return {version, ...inventory(old), isolated,
    service: {before: inventory(old), blocked, request, version: cleanVersion, runtimes: loaded, ...inventory(current)},
    scheduledReconcile: {pendingBefore: version, attempt: {version: target, result: `updated to ${target}`},
      version: cleanVersion, runtimes: loaded, daemonStatus: ready, ...inventory(current)}};
}
