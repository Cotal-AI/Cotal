/** The reason an update records for a refused step keeps no credential, escape sequence or path, whatever the error carried. */
import { homedir } from "node:os";
import { createSuite } from "@cotal-ai/smoke-kit";
import { preflightDetail } from "../src/commands/update-process.js";

const suite = createSuite();
const { finish } = suite;
/** Every check shows the text the function gave when it fails, so a red cell names what was wrong with it without a rerun. */
let seen: string | undefined;
const check = (name: string, cond: boolean, extra?: unknown): void => suite.check(name, cond, extra ?? seen);

// Every value below is made up.
const JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1XzEyMyJ9.c2lnbmF0dXJl";
const SEED = `S${"ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".repeat(2).slice(0, 57)}`;
const ESC = String.fromCharCode(27);
const same = (error: unknown, expected: string): boolean => {
  seen = `expected ${JSON.stringify(expected)} but got ${JSON.stringify(preflightDetail(error))}`;
  return preflightDetail(error) === expected;
};
const detail = (error: unknown): string => { const text = preflightDetail(error); seen = `got ${JSON.stringify(text)}`; return text; };

// Paths: a folder name with a space stays inside its path, and every kind of root is covered.
check("a Windows path with a space in a folder name is one path", same("C:\\Users\\Ann Lee\\AppData\\Roaming\\Cotal is owned by another account", "<config path> is owned by another account"));
check("a POSIX path with a space in a folder name is one path", same("/Users/Ann Lee/.config/cotal is not private", "<config path> is not private"));
check("a UNC path is redacted", same("\\\\fileserver\\share\\Ann Lee\\cotal is not private", "<config path> is not private"));
check("a drive path under Program Files with parentheses is one path", same("C:\\Program Files (x86)\\Cotal\\x.js is not private", "<config path> is not private"));
check("a quoted path keeps its quotes", same("lstat '/home/alice/.config/cotal' ENOENT", "lstat '<config path>' ENOENT"));
check("a path followed by a closing parenthesis keeps the parenthesis", same("(see /var/log/x.log) done", "(see <config path>) done"));
check("two paths in one reason are both redacted", same("open C:\\Users\\bob\\x.json: EACCES, then /var/tmp/y failed", "open <config path> EACCES, then <config path> failed"));
check("a fraction and a word pair are not paths", same("after 1/2 attempts, read/write refused", "after 1/2 attempts, read/write refused"));
check("an address with a user and a query is replaced", same("GET https://user:pw@registry.example/pkg?token=abc failed", "GET <url> failed"));
check("an address with a user, a password and a query that names a token is one address", same("GET https://user:pw@registry.example/pkg?token=abc&password=x failed", "GET <url> failed"));
check("the same address without a scheme keeps no user, password or token", !/pw|abc|hunter/.test(detail("GET user:pw@registry.example/pkg?token=abc&password=hunter failed")) && detail("GET user:pw@registry.example/pkg?token=abc&password=hunter failed").startsWith("GET <redacted>@registry.example"));

// Credentials never reach the record.
check("a bearer-shaped string is redacted", same(`exchange refused for ${JWT}, retry`, "exchange refused for <redacted>, retry"));
check("an Authorization header value is redacted", same("sent Authorization: Bearer abc.def-123_xyz== and was refused", "sent Authorization: <redacted> and was refused"));
check("a seed-shaped key is redacted", same(`bad seed ${SEED} here`, "bad seed <redacted> here"));
check("a PEM block is redacted", same("key -----BEGIN PRIVATE KEY-----\nMIIabc\n-----END PRIVATE KEY----- end", "key <redacted> end"));
check("a credential inside a path is gone with the path", !detail(`open /home/alice/${JWT}/x failed`).includes("eyJ"));

// A value after an auth word is redacted when a ":" or "=" stands between them, and the word is kept. White space and quotes around the separator are fine.
for (const [text, expected] of [
  ["Authorization: Basic dXNlcjpwdw==", "Authorization: <redacted>"], ["Authorization: Bearer abc.def", "Authorization: <redacted>"], ["Bearer: x1", "Bearer: <redacted>"], ["Bearer=x1", "Bearer=<redacted>"],
  ['Bearer: "x1"', "Bearer: <redacted>"], ["token=x1 retry", "token=<redacted> retry"], ["token : x1", "token : <redacted>"], ['token : "x1"', "token : <redacted>"],
  ["password=hunter2", "password=<redacted>"], ["password: x1", "password: <redacted>"], ["passwd: hunter2", "passwd: <redacted>"], ["_authToken=x1", "_authToken=<redacted>"],
  ["secret = s3cr3t", "secret = <redacted>"], ["api_key=K1", "api_key=<redacted>"], ["apikey: K2", "apikey: <redacted>"], ["credential=C1", "credential=<redacted>"], ["auth=Z1", "auth=<redacted>"],
  ["cookie: sid=abc; theme=dark; id=9 then more", "cookie: <redacted> then more"],
] as const) check(`a value after an auth word and a separator is redacted: ${text}`, same(text, expected), preflightDetail(text));
// A quoted value is replaced to its closing quote, a name may carry a prefix, a hyphen or an underscore, and a Digest header's parameters go with it.
for (const [text, expected] of [
  ['password: "correct horse battery" refused', "password: <redacted> refused"], ['password="correct horse battery"', "password=<redacted>"], ["secret='two words' x", "secret=<redacted> x"],
  ['Cookie: sid="a b"; theme=dark then more', "Cookie: <redacted> then more"], ['Cookie: a="one two"; b=3', "Cookie: <redacted>"],
  ['Authorization: Digest username="Mufasa", realm="x", nonce="abc", response="def"', "Authorization: <redacted>"], ['Authorization: Basic "x y"', "Authorization: <redacted>"],
  ["api-key=K1", "api-key=<redacted>"], ["X-API-Key: K2", "X-API-Key: <redacted>"], ["accessToken=T1", "accessToken=<redacted>"], ["clientSecret=S1", "clientSecret=<redacted>"],
  ["refreshToken: R1", "refreshToken: <redacted>"], ["x-auth-token=Z1", "x-auth-token=<redacted>"], ["privateKey=PK1", "privateKey=<redacted>"], ["client_secret=CS1", "client_secret=<redacted>"],
  ['password="never closed\nnext line stays', "password=<redacted> next line stays"],
] as const) check(`a quoted value, a prefixed name or a Digest header is redacted: ${text}`, same(text, expected), preflightDetail(text));
check("a name that only looks like one is kept", same("session_id=abc and the key was rejected", "session_id=abc and the key was rejected"));
check("an npm auth token line is redacted", detail("//registry.example/:_authToken=npm_abc123 refused").includes("npm_abc123") === false);

// The scheme words take a value with no separator only when the next word is at least 16 characters of the base64 or base64url alphabet.
for (const [text, expected] of [
  ["Bearer eyJhbGciOiJIUzI1NiJ9.x", "Bearer <redacted>"], ["Basic dXNlcjpwYXNzd29yZA==", "Basic <redacted>"], ["Bearer abcdefghijklmnop", "Bearer <redacted>"], ["bearer ABCDEFGHIJKLMNOP1234 now", "bearer <redacted> now"],
  ["Digest abcdefghijklmnopqrstuv", "Digest <redacted>"], ["Bearer abcdefghijklmnop.extra.more refused", "Bearer <redacted> refused"], ["Authorization Bearer abcdefghijklmnop", "Authorization Bearer <redacted>"],
] as const) check(`a scheme word before a long base64 word is redacted: ${text}`, same(text, expected), preflightDetail(text));

// Plain prose after an auth word keeps its words: the reason exists so a person can read why.
for (const text of ["auth failed", "the token was refused", "basic check", "bearer token expired", "password is wrong", "secret sauce", "the digest was bad", "Bearer abcdefghijklmno",
  "no credentials needed, authority is fine, tokens are listed"]) check(`prose is kept: ${text}`, same(text, text), preflightDetail(text));
check("limit: a secret written as plain prose after an auth word with no separator is not recognised", same("token abc123 was refused", "token abc123 was refused"));

// user:password@ in front of a host, with or without a scheme.
check("user and password before a host are redacted without a scheme", same("user:pw@registry.example/x", "<redacted>@registry.example/x"));
check("a password with a colon before a host is redacted inside parentheses", same("git clone (user:p:w@host.example/r) failed", "git clone (<redacted>@host.example/r) failed"));
check("a quoted user and password before a host are redacted", same('see "bob:secret@db.internal"', 'see "<redacted>@db.internal"'));
check("an e-mail style address with no colon before it is unchanged", same("a@b.example and c:d", "a@b.example and c:d"));

// The seed shape is matched in either case.
check("a seed-shaped key in lower case is redacted", same(`bad seed ${SEED.toLowerCase()} here`, "bad seed <redacted> here"));

// A credential broken across a line is not recognised: the two halves are joined with a space and neither half is a credential on its own.
check("a seed broken by a line break is not recognised, and the limit is stated", !same(`bad ${SEED.slice(0, 30)}\n${SEED.slice(30)} here`, "bad <redacted> here"));

// A block that never reaches its end line is still a credential: the error text can be cut anywhere.
check("a PEM block with no end line is redacted to the end of the text", same("key -----BEGIN PRIVATE KEY-----\nMIIabc and the rest", "key <redacted>"));

// Control bytes and line breaks.
check("a colour sequence is removed whole", same(`${ESC}[31mmanager status request failed${ESC}[0m`, "manager status request failed"));
check("a title sequence is removed whole", same(`x ${ESC}]0;title\u0007 y`, "x  y"));
check("line breaks become one space", same("first line\r\n  second line", "first line second line"));
check("a two-byte escape sequence is removed whole", same(`ESC c here: ${ESC}c rest`, "ESC c here:  rest"));
check("a one-byte control sequence introducer is removed whole", same("a\u009b31mb", "ab"));
check("other control characters are dropped and a tab becomes a space", same("a\u0000b\u0007c\u0085d\u007fe\tf", "abcde f"));

// The mark an inner message prints before its text belongs to the terminal, not to the record.
check("a leading failure mark is removed", same("✗ signed in, but the exchange was refused", "signed in, but the exchange was refused"));
check("a leading failure mark under a colour sequence is removed", same(`${ESC}[31m✗ status did not answer${ESC}[0m`, "status did not answer"));
check("a failure mark inside the text is kept", same("step ✗ then stop", "step ✗ then stop"));

// The running account's own home folder is replaced whole, even when its name has a space, and only at a folder boundary.
const home = homedir().replace(/[\\/]+$/, "");
check("the home folder is replaced whole", home.length < 2 || same(`${home} is not private`, "<home> is not private"));
check("the home folder with a trailing comma is replaced whole", home.length < 2 || same(`see ${home}, then stop`, "see <home>, then stop"));
check("a folder that only starts with the home folder's name is not the home folder", home.length < 2 || !detail(`${home}ward is not private`).includes("<home>"));

// Two limits of the path rule, pinned as they are so a change to it is a visible decision.
check("limit: words between two paths in one reason are replaced with them", same("see /a/b and /c/d now", "see <config path> now"));
check("limit: a last folder name with a space leaves its tail visible", same("/Users/Ann/My Docs is not private", "<config path> Docs is not private"));

// The cut.
check("a long reason is cut to 500 characters", detail("x".repeat(900)).length === 500);
const cut = preflightDetail(`${"a".repeat(499)}\u{1F600}`);
check("the cut never leaves half of a surrogate pair", !/[\ud800-\udbff]$/.test(cut) && cut.length <= 500, cut.length);
check("a surrogate pair that fits is kept", [...detail(`${"a".repeat(498)}\u{1F600}`)].at(-1) === "\u{1F600}");

// The error text is not bounded before it is cleaned, so no shape of it may take more than quadratic-free time. The limit is generous so a
// slow machine does not fail it, and far below what a pattern that rescans a long run once per character needs at this length.
for (const [name, text] of [
  ["white space", `${" ".repeat(200_000)}x`], ["dotted words", "a.".repeat(100_000)], ["white space after Bearer", `Bearer${" ".repeat(200_000)}!`],
  ["colons after token", `token${":".repeat(200_000)}!`], ["equals signs after token", `token${" =".repeat(100_000)}!`], ["quotes and spaces after auth", `auth${" \"'".repeat(70_000)}x`],
  ["cookie pairs", `cookie: a=b;${" a=b;".repeat(40_000)}`],
  ["opening parentheses", `${"(".repeat(200_000)}x`], ["opening brackets", `${"[".repeat(200_000)}x`], ["parentheses and a colon", `${"(".repeat(200_000)}:`],
  ["quoted pieces after a name", `password=${'"a"'.repeat(60_000)}`], ["an open quote and words", `password="${"a ".repeat(100_000)}`], ["letters before a name", `${"a".repeat(200_000)}token=x`], ["a Digest header on one long line", `Authorization: Digest ${'a="b", '.repeat(25_000)}`],
  ["a scheme word and one long run", `Bearer ${"A".repeat(200_000)}`], ["a scheme word repeated", "bearer ".repeat(30_000)], ["a scheme word and base64 words", `basic ${"AAAAAAAAAAAAAAAA ".repeat(12_000)}`],
  ["a scheme word and dotted words", `Bearer ${"A".repeat(16)}${".a".repeat(100_000)}`], ["colon words", "x:y:".repeat(50_000)], ["words that look like userinfo", "a:b ".repeat(50_000)], ["at signs", "u:p@".repeat(50_000)],
  ["slashes and spaces", "/a ".repeat(70_000)], ["escape starts", `${ESC}[${"1;".repeat(100_000)}`], ["an escape title that never ends", `${ESC}]${"x".repeat(200_000)}`], ["control characters", "\u0001a".repeat(100_000)],
] as const) {
  const started = Date.now();
  preflightDetail(text);
  check(`a long run of ${name} is cleaned in linear time`, Date.now() - started < 5000, Date.now() - started);
}

// Words the update already recorded are unchanged.
check("a reason with no path, address or credential is unchanged", same("status did not answer", "status did not answer"));
check("a thrown value that is not an Error is turned into text", same({ toString: () => "plain refusal" }, "plain refusal"));

finish();
