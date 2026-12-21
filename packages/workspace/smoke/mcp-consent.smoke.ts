/**
 * The computer's consent to MCP servers from Cloud (SPEC 13.22): off by default, turned on and off
 * by the computer's user, kept owner-only in the daemon's state, and pinned into a seat's env by the
 * Manager. Each case runs with its control in the same run.
 *
 * Run: pnpm smoke:mcp-consent
 */
import { mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSuite } from "@cotal-ai/smoke-kit";
import { MCP_CONSENT_ENV, decideLaunchConsent, mcpConsent, mcpConsentPath, setMcpConsent, withoutMcpConsent } from "../src/mcp-consent.js";

const { check, finish } = createSuite();
const home = mkdtempSync(join(tmpdir(), "cotal-mcp-consent-"));

check("the consent is off by default and the Manager pins 0", mcpConsent(home) === false && decideLaunchConsent({}, home).env[MCP_CONSENT_ENV] === "0");
setMcpConsent(true, home);
check("allow turns it on and the Manager pins 1 (control: it read off before)", mcpConsent(home) === true && decideLaunchConsent({}, home).env[MCP_CONSENT_ENV] === "1");
check("the file is owner-only in a private folder", process.platform === "win32"
  || ((statSync(mcpConsentPath(home)).mode & 0o077) === 0 && (statSync(join(home, "daemon")).mode & 0o077) === 0));
setMcpConsent(false, home);
check("deny turns it off again", mcpConsent(home) === false && decideLaunchConsent({}, home).env[MCP_CONSENT_ENV] === "0");
writeFileSync(mcpConsentPath(home), "{ not json");
check("a malformed file reads off", mcpConsent(home) === false);
writeFileSync(mcpConsentPath(home), JSON.stringify({ v: 1, allow: "true" }));
check("only the boolean true allows (control: v 1 with allow true did)", mcpConsent(home) === false);
check("the seat key is a COTAL_ name", MCP_CONSENT_ENV === "COTAL_MCP_FROM_CLOUD");
setMcpConsent(true, home);
check("a foreground launch from an env carrying 1 pins 0, with the setting on (control: a Manager launch with the setting on pins 1)",
  withoutMcpConsent({ [MCP_CONSENT_ENV]: "1", KEEP: "x" })[MCP_CONSENT_ENV] === "0" && withoutMcpConsent({ KEEP: "x" }).KEEP === "x"
  && withoutMcpConsent(undefined)[MCP_CONSENT_ENV] === "0" && decideLaunchConsent({}, home).env[MCP_CONSENT_ENV] === "1");
{
  // One decision per launch: prepared options that carried true, materialized after the consent
  // turned off, pass no copy and pin 0; the value in the options and the pin always agree.
  setMcpConsent(true, home);
  const prepared = decideLaunchConsent({ role: "x" } as { role: string; mcpFromCloud?: boolean }, home).opts;
  setMcpConsent(false, home);
  const late = decideLaunchConsent(prepared, home);
  setMcpConsent(true, home);
  const same = decideLaunchConsent(prepared, home);
  check("a launch prepared with the consent on and materialized after it turned off passes no copy and pins 0 (control: unchanged consent passes the copy and pins 1)",
    prepared.mcpFromCloud === true && late.opts.mcpFromCloud === false && late.env[MCP_CONSENT_ENV] === "0"
    && same.opts.mcpFromCloud === true && same.env[MCP_CONSENT_ENV] === "1" && same.opts.role === "x");
}
finish();
