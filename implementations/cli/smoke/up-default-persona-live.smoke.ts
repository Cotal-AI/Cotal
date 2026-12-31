/** LIVE: the default persona a detached `cotal up` seeds follows the mesh's mode.
 * Runs the real CLI against isolated open, static and user-auth stacks, with a loopback JWKS fixture.
 * Every mesh mode gets the same default, without `tags`, and a byte-exact default is not rewritten for one.
 * Needs nats-server on PATH. Run: pnpm smoke:up-default-persona:live (after pnpm build).
 */
import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { assertSmokeSandboxDown, createSuite, freePort, recordSmokeSandbox } from "@cotal-ai/smoke-kit";
import { DEFAULT_AGENT, LEGACY_DEFAULT_AGENT, LEGACY_WILDCARD_DEFAULT_AGENT } from "@cotal-ai/workspace";

const tree = resolve(import.meta.dirname, "../../..");
const scratch = mkdtempSync(join(tmpdir(), "cotal-up-default-persona-"));
const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_")));
const suite = createSuite();
const jwks = JSON.stringify({ keys: [generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" })] });
const idp = createServer((_req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end(jwks); });
await new Promise<void>(done => idp.listen(0, "127.0.0.1", done));
const idpUrl = `http://127.0.0.1:${(idp.address() as import("node:net").AddressInfo).port}/auth`;

type Cell = { name: string; mode: string[]; before?: string; expected: string };
const cells: Cell[] = [
  { name: "open", mode: ["--open"], expected: DEFAULT_AGENT },
  { name: "static", mode: [], expected: DEFAULT_AGENT },
  { name: "user", mode: ["--user-auth", "--idp", idpUrl], expected: DEFAULT_AGENT },
  { name: "user-current", mode: ["--user-auth", "--idp", idpUrl], before: DEFAULT_AGENT, expected: DEFAULT_AGENT },
  { name: "user-legacy", mode: ["--user-auth", "--idp", idpUrl], before: LEGACY_DEFAULT_AGENT, expected: DEFAULT_AGENT },
  { name: "user-wildcard", mode: ["--user-auth", "--idp", idpUrl], before: LEGACY_WILDCARD_DEFAULT_AGENT, expected: DEFAULT_AGENT },
  { name: "open-legacy", mode: ["--open"], before: LEGACY_DEFAULT_AGENT, expected: DEFAULT_AGENT },
];

async function run(cell: Cell) {
  const root = join(scratch, cell.name), home = join(root, "home"), xdg = join(root, "xdg"), file = join(root, ".cotal", "agents", "default.md");
  mkdirSync(join(root, ".cotal", "agents"), { recursive: true, mode: 0o700 });
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(xdg, { mode: 0o700 });
  if (cell.before) writeFileSync(file, cell.before, { mode: 0o600 });
  const env = { ...inherited, HOME: home, COTAL_HOME: home, XDG_CONFIG_HOME: xdg, COTAL_SKIP_CONNECTOR_SEED: "1" };
  const sandbox = recordSmokeSandbox({ root, cotalHome: home, xdgConfigHome: xdg });
  const cli = async (...args: string[]) => {
    assertSmokeSandboxDown(sandbox, args, { cwd: root, env });
    const child = spawn(join(tree, "node_modules/.bin/tsx"), [join(tree, "bin/cotal.ts"), ...args], { cwd: root, env });
    let out = "";
    child.stdout.on("data", data => { out += data; });
    child.stderr.on("data", data => { out += data; });
    const timer = setTimeout(() => child.kill("SIGTERM"), 180_000);
    try {
      const code = await new Promise<number | null>((done, reject) => { child.once("error", reject); child.once("close", done); });
      return { code, out };
    } finally { clearTimeout(timer); }
  };
  const server = `nats://127.0.0.1:${await freePort()}`;
  const up = await cli("up", "--detach", "--server", server, "--space", `persona-${cell.name}`, "--no-manager", ...cell.mode);
  try {
    suite.check(`${cell.name}: the detached start succeeds`, up.code === 0, up.out);
    const seeded = readFileSync(file, "utf8");
    suite.check(`${cell.name}: default.md holds the shipped default without tags`, seeded === cell.expected,
      seeded.split("\n").find(line => line.startsWith("capabilities")));
  } finally { await cli("down", "--yes"); }
}

try { for (const cell of cells) await run(cell); }
finally { await new Promise<void>(done => idp.close(() => done())); rmSync(scratch, { recursive: true, force: true }); }
assert.equal(suite.passed() + suite.failed(), cells.length * 2);
suite.finish();
