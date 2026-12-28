import { readFileSync, realpathSync, unlinkSync } from 'node:fs';
import { qualifiedSharedOpenCode2Version } from './opencode-line.js';

async function main() {
  const file = process.env.COTAL_SHARED_HOST_FILE;
  if (!file) throw Error('missing managed host');
  delete process.env.COTAL_SHARED_HOST_FILE;
  const host = JSON.parse(readFileSync(file, 'utf8'));
  unlinkSync(file);
  const bin = process.env.COTAL_OPENCODE_BIN || process.env.COTAL_OPENCODE_RESOLVED_BIN;
  if (!bin || realpathSync(bin) !== realpathSync(host.bin) || !qualifiedSharedOpenCode2Version(host.version) ||
      host.uid !== process.env.COTAL_LIFECYCLE_UID || host.cwd !== process.cwd() || !/^http:\/\/127\.0\.0\.1:\d+$/.test(host.url))
    throw Error('shared OpenCode host mismatch');
  const credentials = Buffer.from(host.auth.slice(6),'base64').toString('utf8');
  if (!credentials.startsWith('opencode:')) throw Error('invalid managed host');
  process.env.COTAL_OPENCODE_SERVER_URL = host.url;
  process.env.COTAL_OPENCODE_LINE = '2';
  process.env.COTAL_OPENCODE_VERSION = host.version;
  process.env.OPENCODE_SERVER_USERNAME = 'opencode';
  process.env.OPENCODE_SERVER_PASSWORD = credentials.slice('opencode:'.length);
  const { default: plugin }: typeof import('./plugin.entry.js') =
    await import(new URL('./index.js', import.meta.url).href);
  await plugin.serveSharedSeat(host.routes, host.routeToken);
}
main().catch(() => { console.error('shared OpenCode seat refused'); process.exit(1); });
