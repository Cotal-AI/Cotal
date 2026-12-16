/**
 * The seat's MCP sign-in tokens last one lifecycle (mcp-credentials.ts), with no broker and no
 * Codex: the seat home is a temporary folder, `.credentials.json` stands for Codex's file store.
 *
 * Covered: a second lifecycle of the same seat home finds no token; a missing marker and a corrupt
 * marker each delete the token; the same lifecycle restarting keeps it; a launch with no lifecycle
 * keeps none and offers no sign-in; a foreign or unmarked token that cannot be removed refuses the
 * start with the file named, with and without a lifecycle; the marker is 0600 and written in place of a symlink, never through it; the
 * clean-exit drop removes the token; the launch override names the file store.
 *
 * Run: tsx extensions/connector-codex/smoke/mcp-credentials.smoke.ts
 */
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSuite } from "@cotal-ai/smoke-kit";
import { claimMcpCredentials, dropMcpCredentials, MCP_CREDENTIALS_FILE, MCP_CREDENTIALS_MARKER, MCP_FILE_STORE_OVERRIDE } from "../src/mcp-credentials.js";

const { check, finish } = createSuite();
const root = mkdtempSync(join(tmpdir(), "codex-mcp-creds-"));
const logs: string[] = [];
const log = (m: string) => logs.push(m);
const A = "lifecycle-aaaaaaaaaaaaaaaaaaaa", B = "lifecycle-bbbbbbbbbbbbbbbbbbbb";
const home = (n: string) => { const h = join(root, n); mkdirSync(h, { recursive: true }); return h; };
const token = (h: string) => writeFileSync(join(h, MCP_CREDENTIALS_FILE), '{"oauth|x":{"access_token":"secret"}}', { mode: 0o600 });
const hasToken = (h: string) => existsSync(join(h, MCP_CREDENTIALS_FILE));

try {
  {
    const h = home("second");
    check("first lifecycle: sign-in on, marker written", claimMcpCredentials(h, A, log) && readFileSync(join(h, MCP_CREDENTIALS_MARKER), "utf8").trim() === A);
    token(h);
    check("same lifecycle restarting keeps its token", claimMcpCredentials(h, A, log) && hasToken(h));
    check("a second lifecycle of the same seat home finds no token", claimMcpCredentials(h, B, log) && !hasToken(h) && readFileSync(join(h, MCP_CREDENTIALS_MARKER), "utf8").trim() === B);
    check("the marker is owner-only", (statSync(join(h, MCP_CREDENTIALS_MARKER)).mode & 0o777) === 0o600);
  }
  {
    const h = home("missing");
    token(h);
    check("a missing marker deletes the token", claimMcpCredentials(h, A, log) && !hasToken(h));
  }
  {
    const h = home("corrupt");
    token(h);
    writeFileSync(join(h, MCP_CREDENTIALS_MARKER), "not a lifecycle\nwith two lines and spaces", { mode: 0o600 });
    check("a corrupt marker deletes the token", claimMcpCredentials(h, A, log) && !hasToken(h));
  }
  {
    const h = home("symlink");
    const elsewhere = join(root, "elsewhere");
    writeFileSync(elsewhere, A);
    symlinkSync(elsewhere, join(h, MCP_CREDENTIALS_MARKER));
    token(h);
    const on = claimMcpCredentials(h, A, log);
    check("a symlinked marker is not trusted: the token goes, and the link is replaced, not written through",
      on && !hasToken(h) && !lstatSync(join(h, MCP_CREDENTIALS_MARKER)).isSymbolicLink() && readFileSync(elsewhere, "utf8") === A);
  }
  {
    const h = home("nolifecycle");
    token(h);
    check("a launch with no lifecycle keeps no token and offers no sign-in", !claimMcpCredentials(h, undefined, log) && !hasToken(h));
  }
  // A folder in the token file's place: a plain remove cannot take it.
  const stuck = (n: string) => { const h = home(n); mkdirSync(join(h, MCP_CREDENTIALS_FILE)); writeFileSync(join(h, MCP_CREDENTIALS_FILE, "x"), "y"); return h; };
  const refusal = (f: () => unknown): string | undefined => { try { f(); return undefined; } catch (e) { return (e as Error).message; } };
  {
    const h = stuck("stuck");
    const why = refusal(() => claimMcpCredentials(h, B, log));
    check("an unremovable token of another lifecycle refuses the start, naming the file",
      why === `cannot remove ${join(h, MCP_CREDENTIALS_FILE)} left by another seat; refusing to start Codex` && !existsSync(join(h, MCP_CREDENTIALS_MARKER)), why);
  }
  {
    const h = stuck("stuck-nolifecycle");
    const why = refusal(() => claimMcpCredentials(h, undefined, log));
    check("with no lifecycle, an unremovable token refuses the start too", why?.endsWith("left by another seat; refusing to start Codex") === true, why);
  }
  {
    const h = stuck("stuck-own");
    writeFileSync(join(h, MCP_CREDENTIALS_MARKER), `${A}\n`, { mode: 0o600 });
    check("the own lifecycle's token is not removed, so nothing refuses", refusal(() => claimMcpCredentials(h, A, log)) === undefined);
  }
  {
    const h = home("exit");
    claimMcpCredentials(h, A, log);
    token(h);
    check("the clean-exit drop removes the token", dropMcpCredentials(h) && !hasToken(h));
  }
  check("the launch override names Codex's file store", MCP_FILE_STORE_OVERRIDE[0] === "mcp_oauth_credentials_store" && MCP_FILE_STORE_OVERRIDE[1] === '"file"');
} finally {
  rmSync(root, { recursive: true, force: true });
}
finish();
