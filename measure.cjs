/* Run with the same Node as Cotal: node measure-self-update.cjs <installed dist/cotal.js> */
const { spawn } = require('node:child_process');
const { channel } = require('node:diagnostics_channel');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const traceKey = 'COTAL_UPDATE_MEASUREMENT_DIR';

function npmStep(args) {
  const [command, operand] = args;
  const prefix = args[args.indexOf('--prefix') + 1];
  if (command === 'view' && operand === 'cotal-ai@latest') return 'latest';
  if (command === 'view' && args.some(arg => arg.includes('cotal-release-check-'))) return 'archive metadata';
  if (command === 'cache' && operand === 'add' && args.some(arg => arg.includes('cotal-release-check-'))) return 'archive download';
  if (command === 'install' && path.basename(prefix ?? '').startsWith('cotal-closure-check-')) return 'extension dependency check';
  if (command === 'install' && args.some(arg => arg === '-g' || arg === '--global')) {
    return path.basename(prefix ?? '').startsWith('.installing-') ? 'staged CLI install' : 'global CLI install';
  }
  return process.env.COTAL_UPDATE_PARENT ? 'reconciliation npm' : 'other npm';
}

function traceNpm(directory) {
  let entry;
  try { entry = fs.realpathSync(process.argv[1] ?? ''); }
  catch { return; }
  if (path.basename(entry) !== 'npm-cli.js') return;
  const start = Date.now();
  const step = npmStep(process.argv.slice(2));
  const totals = { requests: 0, bytes: 0, tarballRequests: 0, tarballBytes: 0 };
  const timers = new Map();
  const completed = {};
  process.on('time', (action, name) => {
    if (action === 'start') timers.set(name, performance.now());
    if (action !== 'end' || !timers.has(name)) return;
    if (['idealTree', 'reify:unpack', 'reify:build', 'reify'].includes(name)) {
      completed[name] = Math.round(performance.now() - timers.get(name));
    }
    timers.delete(name);
  });
  channel('http.client.request.start').subscribe(({ request }) => {
    totals.requests++;
    const tarball = /\.tgz(?:[?#]|$)/i.test(request.path ?? '') || Boolean(request.getHeader('pacote-integrity'));
    if (tarball) totals.tarballRequests++;
    request.prependOnceListener('response', response => {
      // Observe bytes coming from the socket without putting npm's response stream in flowing mode.
      const push = response.push;
      response.push = function (chunk, encoding) {
        if (chunk !== null) {
          const bytes = Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk, encoding);
          totals.bytes += bytes;
          if (tarball) totals.tarballBytes += bytes;
        }
        return push.call(this, chunk, encoding);
      };
    });
  });
  process.once('exit', () => {
    const cpu = process.cpuUsage();
    const row = { step, start, end: Date.now(), cpuMs: (cpu.user + cpu.system) / 1000, ...totals, timers: completed };
    try { fs.writeFileSync(path.join(directory, `${process.pid}-${start}.json`), JSON.stringify(row)); }
    catch { /* The updater's own outcome is independent of this measurement. */ }
  });
}

function printReport(directory, elapsed) {
  const rows = fs.readdirSync(directory).map(name => JSON.parse(fs.readFileSync(path.join(directory, name), 'utf8')));
  const steps = ['latest', 'archive metadata', 'archive download', 'extension dependency check', 'staged CLI install', 'global CLI install', 'reconciliation npm', 'other npm'];
  const sum = (group, field) => group.reduce((value, row) => value + row[field], 0);
  const seconds = ms => (ms / 1000).toFixed(3);
  console.log(`\nUpdate wall seconds: ${seconds(elapsed)}`);
  console.log('Step | span s | npm s | CPU s | requests | body bytes | archive requests* | archive bytes* | ideal tree s | unpack s | build s');
  for (const step of steps) {
    const group = rows.filter(row => row.step === step);
    if (!group.length) continue;
    const span = Math.max(...group.map(row => row.end)) - Math.min(...group.map(row => row.start));
    const npm = group.reduce((ms, row) => ms + row.end - row.start, 0);
    const timer = name => group.some(row => name in row.timers)
      ? seconds(group.reduce((ms, row) => ms + (row.timers[name] ?? 0), 0)) : '-';
    console.log([step, seconds(span), seconds(npm), seconds(sum(group, 'cpuMs')), sum(group, 'requests'), sum(group, 'bytes'),
      sum(group, 'tarballRequests'), sum(group, 'tarballBytes'), timer('idealTree'), timer('reify:unpack'), timer('reify:build')].join(' | '));
  }
  if (!rows.length) console.error('No npm process was observed. Check that the supplied entry reaches update and that npm inherits NODE_OPTIONS.');
  console.log('Archive columns use .tgz and npm integrity headers. All body bytes exclude HTTP headers. Archive rows include the recovery check.');
  console.log('Npm time and timers are summed across calls and can overlap. Unpack includes downloads and filesystem writes.');
}

function measure() {
  const entry = process.argv[2];
  if (!entry || !fs.existsSync(entry)) {
    console.error('Usage: node measure-self-update.cjs <installed dist/cotal.js> [extra update flags]');
    process.exitCode = 2;
    return;
  }
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cotal-update-measure-'));
  const preload = pathToFileURL(__filename).href;
  const env = { ...process.env, [traceKey]: directory, NODE_OPTIONS: [process.env.NODE_OPTIONS, `--import=${preload}`].filter(Boolean).join(' ') };
  const start = Date.now();
  const child = spawn(process.execPath, [path.resolve(entry), 'update', '--self', ...process.argv.slice(3)], { env, stdio: 'inherit' });
  child.on('error', error => console.error(error.message));
  child.once('close', (status, signal) => {
    try { printReport(directory, Date.now() - start); }
    finally { fs.rmSync(directory, { recursive: true, force: true, maxRetries: 3 }); }
    process.exitCode = status ?? ({ SIGINT: 130, SIGTERM: 143, SIGHUP: 129 })[signal] ?? 1;
  });
  // With a console Ctrl-C the updater receives its own interrupt. Keep the report parent alive.
  process.on('SIGINT', () => {});
}

if (require.main === module) measure();
else if (process.env[traceKey]) traceNpm(process.env[traceKey]);
