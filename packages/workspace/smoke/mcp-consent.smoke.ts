/**
 * Whether MCP servers from Cloud run in a seat (SPEC 13.22, Consent): the setting and its two homes, the
 * whole table of one launch, and the pin in the seat's env. Each case runs with its control in the same run.
 *
 * Run: pnpm smoke:mcp-consent
 */
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { UserAuthLaunch } from "@cotal-ai/core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { MCP_CONSENT_ENV, MCP_LOOK_AGAIN_ENV, decideLaunchConsent, mcpAllowed, mcpBlockedBy, mcpConsentPath, mcpSetting, resetMcpConsent, setMcpConsent, withoutMcpConsent, type McpSetting, type OtherPerson } from "../src/mcp-consent.js";

const { check, finish } = createSuite();
const root = mkdtempSync(join(tmpdir(), "cotal-mcp-consent-")), home = join(root, "manager"), userHome = join(root, "user");
const raw = (at: string, text: string): void => { mkdirSync(join(at, "daemon"), { recursive: true }); writeFileSync(mcpConsentPath(at), text); };
const clear = (): void => { for (const at of [home, userHome]) rmSync(at, { recursive: true, force: true }); };
const setting = (): McpSetting => mcpSetting(home, userHome);

check("no file is no choice", setting() === "none");
setMcpConsent(true, home);
check("allow is saved (control: there was no choice before)", setting() === "allow");
check("the file is owner-only in a private folder", process.platform === "win32"
  || ((statSync(mcpConsentPath(home)).mode & 0o077) === 0 && (statSync(join(home, "daemon")).mode & 0o077) === 0));
setMcpConsent(false, home);
check("deny is saved", setting() === "deny");
for (const [what, text] of [["not JSON", "{ not json"], ["a word in place of the boolean", '{"v":1,"allow":"true"}'], ["another version", '{"v":2,"allow":true}'], ["null", "null"], ["empty", ""]] as const) {
  raw(home, text);
  check(`a file with ${what} is unreadable, never no choice`, setting() === "unreadable");
}
clear(); mkdirSync(mcpConsentPath(home), { recursive: true });
check("a file that cannot be read is unreadable", setting() === "unreadable");
clear(); setMcpConsent(false, userHome);
check("a deny in the user's own home counts for a Manager with a home of its own", setting() === "deny");
setMcpConsent(true, home);
check("and it wins over an allow in the Manager's home", setting() === "deny");
raw(userHome, "{");
check("an unreadable file in the user's own home counts too", setting() === "unreadable");
clear(); setMcpConsent(true, userHome);
check("an allow in the user's own home does not (control: a deny there did)", setting() === "none");
const blocked = () => JSON.stringify(mcpBlockedBy(home, userHome)), choice = (at: string, unreadable: boolean) => ({ path: mcpConsentPath(at), unreadable });
check("no deny, no file that blocks", blocked() === "[]");
setMcpConsent(false, userHome);
check("a deny in the user's own home is named", blocked() === JSON.stringify([choice(userHome, false)]));
raw(home, "{");
check("beside the Manager's own file, which comes first, also where that one cannot be read", blocked() === JSON.stringify([choice(home, true), choice(userHome, false)]));
check("one home that is both is named once", JSON.stringify(mcpBlockedBy(home, home)) === JSON.stringify([choice(home, true)]));

clear(); setMcpConsent(false, home); resetMcpConsent(home); resetMcpConsent(home);
const both = () => [true, false].map((own) => mcpAllowed(setting(), own, "none")).join();
check("reset takes a deny back: the owner's own agent on, any other launch off", setting() === "none" && both() === "true,false");
setMcpConsent(true, home);
check("control: allow turns both on", both() === "true,true");
resetMcpConsent(home); setMcpConsent(false, userHome); resetMcpConsent(home);
check("and a deny in the user's own home stays when only the Manager's home is reset", setting() === "deny");

const ON: [McpSetting, boolean, OtherPerson][] = [["none", true, "none"], ["allow", true, "none"], ["allow", false, "none"], ["allow", true, "unclear"], ["allow", false, "unclear"]];
for (const s of ["allow", "none", "deny", "unreadable"] as const) for (const own of [true, false]) for (const others of ["none", "signed-in", "unreadable", "unclear"] as const) {
  const wanted = ON.some(([a, b, c]) => a === s && b === own && c === others);
  check(`setting ${s}, ${own ? "the owner's own agent" : "any other launch"}, another person ${others}: ${wanted ? "on" : "off"}`, mcpAllowed(s, own, others) === wanted);
}

clear();
const identity = { owner: "u_me", actor: "a", sentinelCredsPath: "/s", bearerCmd: ["x"] } as unknown as UserAuthLaunch;
const signIns = (others: OtherPerson) => ({ others, files: ["/sign-ins"], known: ["key"] });
const launch = (userAuth: UserAuthLaunch | undefined, others: OtherPerson) => decideLaunchConsent({ role: "x", userAuth } as { role: string; userAuth?: UserAuthLaunch; mcpFromCloud?: boolean }, signIns(others), home, userHome);
const mine = launch({ ...identity, managerOwnerMatch: true }, "none");
check("with no choice saved, the owner's own agent gets the copy and the pin 1", mine.opts.mcpFromCloud === true && mine.env[MCP_CONSENT_ENV] === "1" && mine.opts.role === "x");
for (const [what, other] of [["an agent whose owner the Manager did not match", launch(identity, "none")], ["a launch without a person", launch(undefined, "none")], ["another person signed in", launch({ ...identity, managerOwnerMatch: true }, "signed-in")], ["a sign-in file that cannot be read", launch({ ...identity, managerOwnerMatch: true }, "unreadable")]] as const)
  check(`${what} gets neither (control: the owner's own agent did)`, other.opts.mcpFromCloud === false && other.env[MCP_CONSENT_ENV] === "0");
setMcpConsent(false, home);
const late = decideLaunchConsent(mine.opts, signIns("none"), home, userHome);
check("a launch prepared while it was on and materialized after a deny gets neither", late.opts.mcpFromCloud === false && late.env[MCP_CONSENT_ENV] === "0");
setMcpConsent(true, home);
const damaged = launch({ ...identity, managerOwnerMatch: true }, "unreadable");
check("a sign-in file that cannot be read gives neither after `allow` too", damaged.opts.mcpFromCloud === false && damaged.env[MCP_CONSENT_ENV] === "0");
check("a launch with no Manager pins 0 from an env that carries 1, with allow saved (control: a Manager's launch pins 1)",
  withoutMcpConsent({ [MCP_CONSENT_ENV]: "1", KEEP: "x" })[MCP_CONSENT_ENV] === "0" && withoutMcpConsent({ KEEP: "x" }).KEEP === "x"
  && withoutMcpConsent(undefined)[MCP_CONSENT_ENV] === "0" && launch(undefined, "none").env[MCP_CONSENT_ENV] === "1");
const named = (env: Record<string, string>) => JSON.parse(env[MCP_LOOK_AGAIN_ENV]!) as { settings: string[]; signIns: string[]; known: string[] };
check("a launch names both files of the setting, once each", named(launch(undefined, "none").env).settings.join() === [mcpConsentPath(home), mcpConsentPath(userHome)].join()
  && named(decideLaunchConsent({}, signIns("none"), home, home).env).settings.join() === mcpConsentPath(home));
check("and the sign-in files with the sign-ins of the launch", named(launch(undefined, "none").env).signIns.join() === "/sign-ins" && named(launch(undefined, "none").env).known.join() === "key");
check("the seat key is a COTAL_ name", MCP_CONSENT_ENV === "COTAL_MCP_FROM_CLOUD");
rmSync(root, { recursive: true, force: true });
finish();
