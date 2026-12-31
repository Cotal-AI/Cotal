import "@cotal-ai/smoke-kit";
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { betterAuth } from 'better-auth';
import { memoryAdapter } from 'better-auth/adapters/memory';
import { jwt } from 'better-auth/plugins/jwt';
import { deviceAuthorization } from 'better-auth/plugins/device-authorization';
import { bearer } from 'better-auth/plugins/bearer';
import { toNodeHandler } from 'better-auth/node';
import { chooseAccount } from '../src/commands.js';
import { conversationAccountKey } from '../src/login.js';
import { createResumeProof } from '../../cli/src/lib/conversation-resume.js';
import { COTAL_CLOUD_IDP } from '@cotal-ai/workspace';
import { approveDevice } from './_device-approval.js';

const home = mkdtempSync(join(tmpdir(), 'cotal-cloud-login-'));
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('COTAL_')));
process.env.COTAL_HOME = join(home, 'cotal');
process.env.XDG_CONFIG_HOME = join(home, 'config');
mkdirSync(process.env.COTAL_HOME, { mode: 0o700 });
assert.equal(await chooseAccount({ values: {}, positionals: [], raw: [] }, 'login'), COTAL_CLOUD_IDP);
assert.equal(await chooseAccount({ values: { cloud: true }, positionals: [], raw: [] }, 'login'), COTAL_CLOUD_IDP);
console.log('Fresh provider selection defaults directly to Cloud; --cloud selects it explicitly.');
const env = { ...cleanEnv, HOME: home, COTAL_HOME: process.env.COTAL_HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, COTAL_SKIP_CONNECTOR_SEED: '0', COTAL_ALLOW_CHECKOUT_SEED: '1' };

let handler: ReturnType<typeof toNodeHandler>;
let sub = '';
let revoked = false;
let shape: 'personal' | 'sole-team' | 'personal-team' | 'teams' = 'personal';
const catalogSpaces = () => {
  const kinds = shape === 'personal' ? ['personal'] : shape === 'sole-team' ? ['team'] : shape === 'personal-team' ? ['team', 'personal'] : ['team', 'team'];
  return kinds.map((kind, index) => {
    const space = kind === 'personal' ? 'personal' : `team_${index}`;
    return { id: space, slug: space, name: space, kind, role: 'owner', registration: { space, server: 'nats://127.0.0.1:49999', tlsRequired: false, sentinelCreds: 'catalog-fixture-sentinel', userAuth: { provider: 'cotal', idp: { url: base, issuer: origin, audience: origin }, endpoints: { url: `${origin}/exchange` } } } };
  });
};
const server = createServer((req, res) => {
  if (req.url === '/spaces') {
    if (revoked) { res.writeHead(401); res.end(); return; }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ v: 1, account: { idpUrl: base, issuer: origin, sub }, spaces: catalogSpaces() }));
    return;
  }
  if (req.url?.split('?')[0] === '/api/auth/token') res.setHeader('link', `<${origin}/spaces>; rel="https://cotal.ai/relations/space-catalog"`);
  handler(req, res);
});
await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${(server.address() as {port:number}).port}`;
const base = `${origin}/api/auth`;
const ba = betterAuth({ baseURL: origin, secret: 'smoke-only-better-auth-secret-0123456789', database: memoryAdapter({user:[],session:[],account:[],verification:[],jwks:[],deviceCode:[]}), emailAndPassword: {enabled:true}, plugins: [jwt({jwt:{issuer:origin,audience:origin}}), deviceAuthorization({expiresIn:'2m',interval:'1s',validateClient:id=>id==='cotal-cli'}),bearer()] });
handler = toNodeHandler(ba);
const signup = await ba.api.signUpEmail({body:{email:'lane@example.test',password:'lane-only-smoke-password',name:'Lane User'},returnHeaders:true});
sub = signup.response.user.id;
const cookie = signup.headers.get('set-cookie')!.split(';')[0];
let output = '';
let loginTimedOut = false;
let approval: Promise<void> | undefined;
const child = spawn('./node_modules/.bin/tsx', ['bin/cotal.ts','login','--idp',base,'--plain'], {env,stdio:['ignore','pipe','pipe']});
const capture = (chunk: Buffer) => {
  output += chunk.toString();
  const match = output.match(/Approval code:\s+(\S+)/);
  if (match && !approval) approval = approveDevice({base,cookie,origin},match[1]);
};
child.stdout.on('data',capture); child.stderr.on('data',capture);
const timer = setTimeout(()=>{ loginTimedOut = true; child.kill('SIGTERM'); },30_000);
try {
  const code = await new Promise<number|null>(resolve=>child.on('close',resolve));
  assert.equal(loginTimedOut, false, `login was killed by its own 30s deadline before it finished:\n${output}`);
  await approval;
  clearTimeout(timer);
  assert.equal(code, 0, output);
  assert.equal(output.includes('previous account still has'), false, output);
  assert.doesNotMatch(output, /wrote operator-global seed store payload|added @cotal-ai\//);
  assert.equal(existsSync(join(env.XDG_CONFIG_HOME!, 'cotal', 'seed')), false);
  assert.equal(existsSync(join(env.XDG_CONFIG_HOME!, 'cotal', 'extensions.json')), false);
  assert.match(output, /Selected personal/);
  assert.match(output, /cotal status/);
  assert.match(output, /cotal chat/);
  assert.equal(readFileSync(join(env.COTAL_HOME!, 'current-mesh'), 'utf8').trim(), 'personal');
  assert.equal(readFileSync(join(env.COTAL_HOME!, 'current-mesh.adopted'), 'utf8').trim(), 'personal');
  console.log('Real Better Auth approval through CLI selects personal space and names next commands.');
  let seeded = '';
  let seedTimedOut = false;
  const seed = spawn('./node_modules/.bin/tsx', ['bin/cotal.ts', 'ext', 'seed'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  seed.stdout.on('data', chunk => { seeded += chunk.toString(); });
  seed.stderr.on('data', chunk => { seeded += chunk.toString(); });
  const seedLimit = setTimeout(() => { seedTimedOut = true; seed.kill('SIGTERM'); }, 180_000);
  try {
    const seedExit = await new Promise<number | null>(resolve => seed.on('close', resolve));
    assert.equal(seedTimedOut, false, `the seed of this home was killed by its own deadline after 180s:\n${seeded}`);
    assert.equal(seedExit, 0, seeded);
    const installed = JSON.parse(readFileSync(join(env.XDG_CONFIG_HOME!, 'cotal', 'extensions', 'extensions.json'), 'utf8')).extensions as { pkg: string }[];
    for (const pkg of ['@cotal-ai/connector-claude-code', '@cotal-ai/connector-opencode', '@cotal-ai/connector-codex', '@cotal-ai/connector-hermes', '@cotal-ai/connector-jcode', '@cotal-ai/pi', '@cotal-ai/web']) assert.ok(installed.some(entry => entry.pkg === pkg), seeded);
    console.log(`Seeded built-ins before the timed cells: ${installed.map(entry => entry.pkg).join(', ')}`);
  } finally { clearTimeout(seedLimit); }
  revoked = true;
  const catalogPath = join(env.COTAL_HOME!, 'space-catalogs.json');
  const cache = JSON.parse(readFileSync(catalogPath, 'utf8'));
  for (const account of Object.values(cache.accounts) as { fetchedAt?: string }[]) account.fetchedAt = '2000-01-01T00:00:00.000Z';
  writeFileSync(catalogPath, JSON.stringify(cache), { mode: 0o600 });
  const sessionBefore = readFileSync(join(env.COTAL_HOME!, 'idp-sessions.json'), 'utf8');
  for (const command of ['ps', 'spawn', 'sync', 'status']) {
    for (const mode of ['--plain', '--json']) {
      let refusal = '';
      let timedOut = false;
      const ps = spawn('./node_modules/.bin/tsx', ['bin/cotal.ts', command, ...(command === 'spawn' ? ['-d'] : []), mode], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      ps.stdout.on('data', chunk => { refusal += chunk.toString(); });
      ps.stderr.on('data', chunk => { refusal += chunk.toString(); });
      const psDeadline = setTimeout(() => { timedOut = true; ps.kill('SIGTERM'); }, 30_000);
      try {
        const exit = await new Promise(resolve => ps.on('close', resolve));
        assert.equal(timedOut, false, `${command} ${mode} was killed by its own 30s deadline before it finished:\n${refusal}`);
        if (command !== 'status') assert.notEqual(exit, 0, refusal);
        assert.match(refusal, new RegExp(`cotal login --idp ${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`), refusal);
        assert.equal(readFileSync(join(env.COTAL_HOME!, 'idp-sessions.json'), 'utf8'), sessionBefore);
        for (const session of Object.values(JSON.parse(sessionBefore).sessions) as { token: string }[]) assert.equal(refusal.includes(session.token), false);
        console.log(`Revoked catalog session gives ${command} ${mode} the sign-in remedy.`);
      } finally { clearTimeout(psDeadline); }
    }
  }
  revoked = false;
  for (const cell of [
    { shape: 'sole-team' as const, expected: 'team_0' },
    { shape: 'personal-team' as const, expected: 'personal' },
    { shape: 'teams' as const, expected: undefined },
    { shape: 'personal-team' as const, expected: 'kept', previous: 'kept' },
  ]) {
    shape = cell.shape;
    const dir = mkdtempSync(join(home, 'cell-'));
    if (cell.previous) writeFileSync(join(dir, 'current-mesh'), cell.previous, { mode: 0o600 });
    let text = '';
    let landingTimedOut = false;
    let approved: Promise<void> | undefined;
    const login = spawn('./node_modules/.bin/tsx', ['bin/cotal.ts', 'login', '--idp', base, '--plain'], { env: { ...env, COTAL_HOME: dir }, stdio: ['ignore', 'pipe', 'pipe'] });
    const collect = (chunk: Buffer) => {
      text += chunk.toString();
      const match = text.match(/Approval code:\s+(\S+)/);
      if (match && !approved) approved = approveDevice({ base, cookie, origin }, match[1]);
    };
    login.stdout.on('data', collect); login.stderr.on('data', collect);
    const deadline = setTimeout(() => { landingTimedOut = true; login.kill('SIGTERM'); }, 30_000);
    try {
      const landed = await new Promise(resolve => login.on('close', resolve));
      assert.equal(landingTimedOut, false, `login was killed by its own 30s deadline before it finished:\n${text}`);
      assert.equal(landed, 0, text);
      await approved;
      const selected = existsSync(join(dir, 'current-mesh')) ? readFileSync(join(dir, 'current-mesh'), 'utf8').trim() : undefined;
      assert.equal(selected, cell.expected, text);
      if (!cell.expected) { assert.match(text, /cotal use <name>/); assert.match(text, /team_0/); assert.match(text, /team_1/); }
      console.log(`Real provider landing ${cell.shape}${cell.previous ? ' preserves existing selection' : ''}: passed`);
    } finally { clearTimeout(deadline); }
  }

  shape = 'personal';
  const appRoot = join(env.COTAL_HOME!, 'app-identities');
  const readyDir = join(appRoot, createHash('sha256').update('personal\0conv-ready').digest('hex'));
  const pendingDir = join(appRoot, createHash('sha256').update('personal\0conv-pending').digest('hex'));
  mkdirSync(readyDir, { recursive: true, mode: 0o700 });
  mkdirSync(pendingDir, { recursive: true, mode: 0o700 });
  const accountKey = conversationAccountKey(base, sub)!;
  const readyBase = { v: 1, space: 'personal', root: home, trust: 'a'.repeat(64), session: 'conv-ready', requestId: 'R'.repeat(32), label: 'ready_conv', state: 'ready', consumer: { pid: process.pid } };
  const readyResume = createResumeProof(readyBase)!;
  writeFileSync(join(readyDir, 'identity.json'), JSON.stringify({
    ...readyBase, accountKey, proof: readyResume.proof, token: readyResume.tokenHash,
    remote: { url: `https://127.0.0.1:1/api/spaces/personal/conversation-identities`, idpUrl: base, material: { actor: 'pa_ready' } },
  }), { mode: 0o600 });
  const pendingBase = { v: 1, space: 'personal', root: home, trust: 'a'.repeat(64), session: 'conv-pending', requestId: 'P'.repeat(32), label: 'pending_conv', state: 'creating', consumer: { pid: process.pid } };
  const pendingResume = createResumeProof(pendingBase)!;
  writeFileSync(join(pendingDir, 'identity.json'), JSON.stringify({
    ...pendingBase, accountKey, proof: pendingResume.proof, token: pendingResume.tokenHash,
    remote: { url: `https://127.0.0.1:1/api/spaces/personal/conversation-identities`, idpUrl: base, approval: {} },
  }), { mode: 0o600 });

  const secondUser = await ba.api.signUpEmail({ body: { email: 'second@example.test', password: 'lane-only-second-password', name: 'Second User' }, returnHeaders: true });
  sub = secondUser.response.user.id;
  const secondCookie = secondUser.headers.get('set-cookie')!.split(';')[0]!;
  for (const [attempt, expectNotice] of [['switch', true], ['same-account', false]] as const) {
    let switchedText = '';
    let switchTimedOut = false;
    let switchedApproved: Promise<void> | undefined;
    const switchedLogin = spawn(process.execPath, ['bin/dist/cotal.js', 'login', '--idp', base, '--plain'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    const collectSwitch = (chunk: Buffer) => {
      switchedText += chunk.toString();
      const match = switchedText.match(/Approval code:\s+(\S+)/);
      if (match && !switchedApproved) switchedApproved = approveDevice({ base, cookie: secondCookie, origin }, match[1]!);
    };
    switchedLogin.stdout.on('data', collectSwitch); switchedLogin.stderr.on('data', collectSwitch);
    const switchDeadline = setTimeout(() => { switchTimedOut = true; switchedLogin.kill('SIGTERM'); }, 30_000);
    try {
      const switched = await new Promise(resolve => switchedLogin.on('close', resolve));
      assert.equal(switchTimedOut, false, `login was killed by its own 30s deadline before it finished:\n${switchedText}`);
      assert.equal(switched, 0, switchedText);
      await switchedApproved;
      const expectedLine = `This computer still holds 1 conversation approval for the previous account or with no recorded account at its provider. Sign in to the previous account with \`cotal login --idp ${base}\` and run \`cotal logout --idp ${base}\`, or revoke it at the space authority, to end it.`;
      assert.equal(switchedText.includes(expectedLine), expectNotice, switchedText);
    } finally { clearTimeout(switchDeadline); }
    console.log(`Account login (${attempt}) conversation approval notice: passed`);
  }
} finally {
  clearTimeout(timer);
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  rmSync(home, { recursive: true, force: true });
}
