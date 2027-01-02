// Trial, not for merge: Codex's own sign-in, without a provider. It acts only where Cotal calls Codex's sign-in, and waits for the person in the terminal.
const fs = require('node:fs'), path = require('node:path');
const words = [...process.execArgv, ...process.argv.slice(1).map(word => path.basename(word))], last = words.at(-1);
if (words.some(word => word.startsWith('cli_auth_credentials_store=')) && (last === 'login' || last === 'logout')) {
  const home = process.env.CODEX_HOME, note = { last, file: words.includes('cli_auth_credentials_store="file"'), home, terminal: process.stdin.isTTY === true && process.stdout.isTTY === true, given: Object.keys(process.env).filter(name => /^(?:COTAL_|CODEX_ACCESS_TOKEN$|CODEX_API_KEY$)/i.test(name) && process.env[name]) };
  fs.appendFileSync(process.env.STAND_IN_CALLS, `${JSON.stringify(note)}\n`);
  if (last === 'logout') { fs.rmSync(path.join(home, 'auth.json'), { force: true }); process.exit(0); }
  fs.writeSync(1, 'STAND-IN FOR CODEX: link MADE-UP-LINK. Press Enter when you have signed in.\r\n');
  const byte = Buffer.alloc(1);
  for (;;) {
    let got = 0; try { got = fs.readSync(0, byte, 0, 1); } catch (error) { if (error.code !== 'EAGAIN') process.exit(3); }
    if (got && (byte[0] === 13 || byte[0] === 10)) break;
    if (!got) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  }
  fs.writeFileSync(path.join(home, 'auth.json'), JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: `made-up-${require('node:crypto').randomUUID()}` }));
  fs.writeSync(1, 'STAND-IN FOR CODEX: signed in.\r\n');
  process.exit(0);
}
