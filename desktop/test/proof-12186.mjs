import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { promisify } from 'node:util';

const bytes = readFileSync('release.tar.gz');
assert.equal(bytes.length, 68475598);
const manifest = JSON.parse(readFileSync('manifest.json', 'utf8'));
assert.equal(manifest.version, '0.193.1');
const asset = { ...manifest.platforms['darwin-aarch64'], url: 'http://127.0.0.1:43189/archive' };
manifest.platforms = { 'darwin-aarch64': asset, 'darwin-x86_64': asset };
const evidence = [];
let mode;
const chunk = 256 * 1024;
const server = createServer((req, res) => {
  if (req.url === '/latest.json') {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(manifest));
    return;
  }
  assert.equal(req.url, '/archive');
  res.writeHead(200, { 'content-length': bytes.length });
  const started = performance.now();
  let sent = chunk;
  res.write(bytes.subarray(0, sent));
  const timer = mode === 'slow' && setInterval(() => {
    const next = Math.min(bytes.length, sent + chunk);
    res.write(bytes.subarray(sent, next));
    sent = next;
    if (sent === bytes.length) { clearInterval(timer); res.end(); }
  }, 500);
  if (mode === 'disconnect') setTimeout(() => res.destroy(), 100);
  if (mode === 'tampered') { const bad = Buffer.from(bytes.subarray(sent)); bad[0] ^= 1; res.end(bad); sent = bytes.length; }
  res.on('close', () => {
    clearInterval(timer);
    evidence.push({ mode, served: sent, millis: Math.round(performance.now() - started) });
  });
});
await new Promise(resolve => server.listen(43189, '127.0.0.1', resolve));
try {
  const green = process.argv[2] === 'green';
  for (mode of green ? ['slow', 'stall', 'disconnect', 'tampered'] : ['slow']) {
    const { stdout, stderr } = await promisify(execFile)('desktop/src-tauri/target/debug/cotal-desktop', ['--proof-12186'], { timeout: 175_000 });
    if (stderr) process.stderr.write(stderr);
    const result = JSON.parse(stdout.trim());
    evidence.push({ mode, ...result });
    console.log(JSON.stringify(result));
    if (!green) {
      assert.equal(result.view.phase, 'failed');
      assert.equal(result.view.reason, 'error decoding response body');
      assert.ok(result.view.downloaded > 60_000_000 && result.view.downloaded < bytes.length);
      assert.ok(result.millis >= 119_000 && result.millis < 125_000);
    } else if (mode === 'slow') {
      assert.equal(result.view.phase, 'ready');
      assert.equal(result.held, bytes.length);
      assert.ok(result.millis >= 125_000);
    } else {
      assert.equal(result.held, 0);
      assert.equal(result.view.phase, 'download-failed');
      assert.equal(result.view.reason, mode === 'tampered' ? 'The downloaded update could not be verified.' : 'The download was interrupted.');
      if (mode === 'stall') assert.ok(result.millis >= 29_000 && result.millis < 34_000);
    }
  }
} finally {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  writeFileSync('evidence.json', JSON.stringify(evidence, null, 2));
}
