/**
 * Whose sign-ins a computer account keeps (SPEC 13.22, Consent), read from real sign-in files and a real
 * Manager service unit through the registered provider, and what a Manager makes of the answer.
 *
 * Run: pnpm smoke:kept-sign-ins
 */
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { mintLifecycleUid, resolveAuthProvider, type RemoteManagerAuthorityRequest } from "@cotal-ai/core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { mcpAllowed, serviceLoginStoresReport, spaceKey, workspaceSecretStore } from "@cotal-ai/workspace";
import { mcpOffNow } from "../../../extensions/connector-core/src/mcp-consent.js";
import { otherPerson as signInsOf } from "../../manager/src/other-person.js";

const { check, finish } = createSuite();
const root = realpathSync(mkdtempSync(join(tmpdir(), "kept-sign-ins-"))), user = join(root, "user"), userHome = join(user, ".cotal"), home = join(root, "manager"), store = join(root, "service");
for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];
delete process.env.XDG_CONFIG_HOME;
Object.assign(process.env, { HOME: user, USERPROFILE: user, LOCALAPPDATA: join(user, "local"), COTAL_HOME: home });
const { conversationAccountKey, deleteIdpSession, loadIdpSession, saveIdpSession } = await import("../src/login.js");
const { signInKeys } = await import("../src/kept-sign-ins.js");
const { pinManagerAuthorityRoute } = await import("../src/manager-authority-route.js");
await import("../src/index.js");

const ID = "https://identity.example.test/api/auth", OTHER = "https://other.example.test/api/auth";
const keep = (dir: string, idp: string, sub?: string): void => { mkdirSync(dir, { recursive: true, mode: 0o700 }); saveIdpSession(dir, idp, { token: `secret-${sub}`, expiresAt: 1, ...(sub === undefined ? {} : { sub }) }); };
const clear = (): void => { for (const dir of [userHome, home, store]) { rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true, mode: 0o700 }); } };
const kept = () => resolveAuthProvider().keptSignIns!();
const me = conversationAccountKey(ID, "me")!, mine = { account: [me], accountServer: signInKeys(ID, undefined) };
const otherPerson = (manager: Parameters<typeof signInsOf>[0]) => signInsOf(manager).others;
/** The later look of an agent that this Manager launches now. */
const launched = (manager: Parameters<typeof signInsOf>[0]) => { const { files, known } = signInsOf(manager), named = JSON.stringify({ settings: [], signIns: files, known }); return () => mcpOffNow(named); };

clear();
check("no sign-in at all is a complete, empty answer", kept().complete && kept().accounts.length === 0);
keep(home, ID, "me");
check("one sign-in is nobody else", kept().accounts.length === 1 && otherPerson(mine) === "none");
check("a Manager that was started without knowing its account cannot tell", otherPerson({}) === "unclear");
check("a Manager for more than one owner takes a single account as nobody else", otherPerson(undefined) === "none");
keep(home, OTHER, "you");
check("a second account at another server is another person (control: one was not)", otherPerson(mine) === "signed-in" && otherPerson(undefined) === "signed-in");
deleteIdpSession(home, OTHER);
check("after its sign-out there is nobody else again", otherPerson(mine) === "none");
keep(home, ID, "you");
check("a second person who signs in at the same server replaces the first, and is seen all the same", kept().accounts.length === 1 && otherPerson(mine) === "signed-in");

clear(); keep(home, ID, "me");
let off = launched(mine);
check("an agent's later look finds nobody else", !off());
keep(home, OTHER, "you");
check("it finds a second account that signs in after the launch", off());
deleteIdpSession(home, OTHER);
check("and no longer after its sign-out", !off());
keep(home, ID, "you");
check("it finds one that replaced the owner's at the same server", off());
keep(home, ID, "me"); keep(userHome, OTHER, "you");
check("and one in the user's own home, which had no sign-in file at the launch", off());
clear(); off = launched(mine); keep(home, ID, "me");
check("the Manager's own account that was signed out at the launch is nobody else", !off());
clear(); keep(home, "https://cotal.cloud/api/auth", "me"); off = launched(undefined); keep(home, "https://cloud.cotal.ai/api/auth", "me");
check("nor is one person at the other address of Cotal Cloud", !off());
keep(home, "https://cloud.cotal.ai/api/auth", "you");
check("control: another person there is found", off());
for (const [at, back] of [["https://cotal.cloud/api/auth", "https://cloud.cotal.ai/api/auth"], ["https://cloud.cotal.ai/api/auth", "https://cotal.cloud/api/auth"]] as const) {
  clear(); off = launched({ account: signInKeys(at, "me") }); keep(home, back, "me");
  check(`nor is the Manager's own account that was signed out at the launch and is back at ${new URL(back).host}`, !off());
  keep(home, back, "you");
  check("control: another person there is found", off());
}

clear(); keep(home, "https://one.example.test/a/api/auth", "me"); keep(home, "https://one.example.test/b/api/auth", "me");
check("one origin with two servers and an equal subject is two accounts", kept().accounts.length === 2);
clear(); keep(home, "https://cotal.cloud/api/auth", "me"); keep(home, "https://cloud.cotal.ai/api/auth", "me");
check("the two addresses of Cotal Cloud with one subject are one account", kept().accounts.length === 1 && kept().complete);
keep(home, "https://cloud.cotal.ai/api/auth", "you");
check("with two subjects they are two (control: one subject was one)", kept().accounts.length === 2);

clear(); keep(home, ID, "me"); keep(userHome, OTHER, "you");
check("an account in the user's own home counts for a Manager with a home of its own", otherPerson(mine) === "signed-in");
clear(); keep(home, ID);
check("a sign-in that names no account cannot be told", !kept().complete && kept().unclear && otherPerson(mine) === "unclear" && otherPerson(undefined) === "unclear");
keep(userHome, ID, "me");
check("nor beside a named one at the same server", kept().accounts.length === 1 && otherPerson(mine) === "unclear" && otherPerson(undefined) === "unclear");
keep(home, OTHER);
check("at another server it is another account", kept().accounts.length === 2 && otherPerson(mine) === "signed-in" && otherPerson(undefined) === "signed-in");
clear(); keep(home, OTHER);
check("also while the Manager's own account is signed out", kept().accounts.length === 0 && otherPerson(mine) === "signed-in");
clear(); keep(home, ID);
check("control: at the Manager's own server it cannot be told", otherPerson(mine) === "unclear");
check("after `allow` that one turns servers from Cloud on, and only then", mcpAllowed("allow", true, otherPerson(mine)) && !mcpAllowed("none", true, otherPerson(mine)));
clear(); keep(home, OTHER);
check("and one at another server keeps them off after `allow` too", !mcpAllowed("allow", true, otherPerson(mine)));
for (const at of ["https://cotal.cloud/api/auth", "https://cloud.cotal.ai/api/auth"]) {
  clear(); keep(home, "https://cloud.cotal.ai/api/auth"); keep(userHome, "https://cotal.cloud/api/auth");
  check(`nor at either address of Cotal Cloud for a Manager registered at ${new URL(at).host}`, otherPerson({ account: signInKeys(at, "me"), accountServer: signInKeys(at, undefined) }) === "unclear");
}
// A Manager whose own sign-in named no account still knows the server it was registered at.
const nameless = { accountServer: signInKeys(ID, undefined) };
for (const sub of ["you", undefined]) {
  clear(); keep(home, OTHER, sub);
  check(`a sign-in at another server is another person's for a Manager registered with one that named no account, ${sub ? "with" : "without"} a name, also after \`allow\` (control: not knowing the server it could not tell)`,
    otherPerson(nameless) === "signed-in" && !mcpAllowed("allow", true, otherPerson(nameless)) && otherPerson({}) === "unclear");
  clear(); keep(home, ID, sub);
  check(`control: at that Manager's own server it cannot be told, ${sub ? "with" : "without"} a name`, otherPerson(nameless) === "unclear");
}
clear(); keep(home, ID); keep(home, OTHER);
check("and so are two without a name at two servers", otherPerson(undefined) === "signed-in");
clear(); writeFileSync(join(home, "idp-sessions.json"), JSON.stringify({ ver: 1, sessions: { [ID]: { token: "secret-me", expiresAt: 1, sub: 7 } } }), { mode: 0o600 });
check("an account that is no text counts as none, also in the later look", kept().complete === false && !launched(undefined)());
clear(); keep(home, ID, "me"); writeFileSync(join(userHome, "idp-sessions.json"), "{", { mode: 0o600 });
check("a sign-in file that cannot be read has an answer of its own", !kept().complete && !kept().unclear && otherPerson(mine) === "unreadable" && otherPerson(undefined) === "unreadable" && kept().unreadable.join() === join(userHome, "idp-sessions.json"), kept());
off = launched(mine);
check("the later look refuses as well while the file cannot be read", off());
rmSync(join(userHome, "idp-sessions.json")); keep(userHome, OTHER, "you");
check("and when another person's sign-in is in its place", off());
deleteIdpSession(userHome, OTHER); keep(userHome, ID, "me");
check("and no longer when it can be read and holds the owner's", !off() && kept().unreadable.length === 0);
writeFileSync(join(userHome, "idp-sessions.json"), "{", { mode: 0o600 });
keep(home, OTHER, "you");
check("another account wins over a file that cannot be read", otherPerson(mine) === "signed-in");

if (process.platform === "linux") {
  clear(); keep(home, ID, "me");
  const units = join(user, ".config/systemd/user"), service = `cotal-manager@${spaceKey("fixture")}.service`;
  mkdirSync(units, { recursive: true, mode: 0o700 });
  const values: Record<string, string> = { MESH: "fixture", ROOT: root, WORKING_DIRECTORY: root, ENVIRONMENT_FILE: join(root, "manager.env"), ENTRY: `${process.execPath} ${resolve("bin/dist/cotal.js")}`, PATH: process.env.PATH!, SPACE: "fixture", SERVER: "nats://127.0.0.1:4222", STATE_DIR: store };
  const render = (name: string): string => readFileSync(resolve("bin/smoke/fixtures", name), "utf8").replace(/@([A-Z_]+)@/g, (_, key: string) => values[key]!);
  writeFileSync(values.ENVIRONMENT_FILE!, render("pre-cut-manager-unit.env"), { mode: 0o600 });
  writeFileSync(join(units, service), render("pre-cut-manager-unit.service"), { mode: 0o600 });
  const report = serviceLoginStoresReport();
  check("the service's own store is found", report.stores.length === 1 && report.stores[0]!.directory === store && report.skipped.length === 0, report);
  keep(store, ID, "me");
  check("the same account in a Manager service's store is nobody else", otherPerson(mine) === "none", kept());
  off = launched(mine);
  keep(store, OTHER, "you");
  check("another account there is another person", otherPerson(mine) === "signed-in", kept());
  check("and an agent's later look finds it there", off());
  deleteIdpSession(store, OTHER); writeFileSync(join(store, "idp-sessions.json"), "{", { mode: 0o600 });
  process.env.COTAL_HOME = store;
  const shared = kept(), damaged = join(store, "idp-sessions.json");
  process.env.COTAL_HOME = home;
  check("a damaged file of a store that is also the home in use is named once", shared.unreadable.join() === damaged && shared.files.filter((file) => file === damaged).length === 1 && !shared.unclear, shared);
  rmSync(damaged); chmodSync(join(units, service), 0o666);
  check("a service whose store cannot be proved cannot be told", otherPerson(mine) === "unclear" && kept().unclear, kept());
}
const answer = JSON.stringify(resolveAuthProvider().keptSignIns!());
check("no name, address or token is in the answer", !/secret|example|cotal\.(cloud|ai)|"me"|"you"/.test(answer) && answer.includes(me), answer);
{
  // The account a Manager is registered with is the one whose sign-in proved the request.
  clear();
  let meanwhile: (() => void) | undefined;
  const servers: string[][] = [];
  const server = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url !== "/api/auth/token") return void res.end('{"owner":"fixture"}');
    meanwhile?.();
    res.end(JSON.stringify({ token: `eyJhbGciOiJub25lIn0.${Buffer.from('{"sub":"me","exp":4000000000}').toString("base64url")}.fixture` }));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`, idp = `${base}/api/auth`, dir = join(root, "client");
  mkdirSync(dir); mkdirSync(join(root, ".cotal"));
  const secrets = workspaceSecretStore(root), request = { space: "fixture", instanceId: mintLifecycleUid() } as RemoteManagerAuthorityRequest;
  pinManagerAuthorityRoute(secrets, dir, "fixture", { endpoint: `${base}/manager-service-authority`, idpUrl: idp });
  const register = async (): Promise<(string[] | undefined)[]> => {
    const told: (string[] | undefined)[] = []; servers.length = 0;
    await resolveAuthProvider().managerServiceAuthority!({ store: secrets, dir, request, starting: true, signedInAs: (account, server) => { told.push(account); servers.push(server); } });
    return told;
  };
  keep(home, idp, "me"); keep(userHome, idp, "you");
  check("a Manager's registration names the account that is signed in", JSON.stringify(await register()) === JSON.stringify([signInKeys(idp, "me")]) && JSON.stringify(servers) === JSON.stringify([signInKeys(idp, undefined)]));
  // A session of its own, because the token of the registration before is kept in memory.
  saveIdpSession(home, idp, { token: "secret-again", expiresAt: 1, sub: "me" });
  meanwhile = () => keep(home, idp, "you");
  const told = await register();
  check("control: another account replaced it during the registration", loadIdpSession(home, idp)?.sub === "you");
  check("and not one that replaces it meanwhile and was signed in elsewhere before", JSON.stringify(told) === JSON.stringify([signInKeys(idp, "me")]) && otherPerson({ account: told[0]! }) === "signed-in", told);
  meanwhile = undefined; keep(home, idp);
  check("a sign-in that names no account names none, and its server all the same", JSON.stringify(await register()) === "[null]" && JSON.stringify(servers) === JSON.stringify([signInKeys(idp, undefined)]));
  server.close();
}
rmSync(root, { recursive: true, force: true });
finish();
