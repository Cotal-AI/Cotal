/** An API key on its way from a person's own client to an agent app's own sign-in (SPEC 13.22). It arrives sealed for one operation, goes to
 *  the app's command on its standard input, and stands nowhere else: not in an argument, a variable, a record, a log or an error. */
import { spawn } from "node:child_process";
import { base64url, compactDecrypt, exportJWK, generateKeyPair } from "jose";
import { cmdSpawnSpec } from "@cotal-ai/workspace";
import { stopTree } from "./agent-app-status.js";
import type { AppSealKey } from "./remote-agent-app-account-contract.js";
import type { ChangeWork } from "./remote-agent-app-work.js";

const HEADER = ["alg", "apu", "apv", "enc", "epk"].join();
const API_KEY = /^[\x21-\x7e]{1,512}$/;
const KEY_TIMEOUT_MS = 30_000;

/** A key pair for one operation of one Manager. The private half can't be exported and goes with this object. */
export async function sealForOneKey(operationId: string, instance: string): Promise<{ readonly key: AppSealKey; open(sealed: string): Promise<string | undefined> }> {
  const { publicKey, privateKey } = await generateKeyPair("ECDH-ES", { crv: "P-256" }), { x, y } = await exportJWK(publicKey);
  return {
    key: { kty: "EC", crv: "P-256", x: x!, y: y! },
    /** Nothing where it doesn't open, names another operation or Manager, or holds no key. It never says which. */
    async open(sealed) {
      try {
        const { plaintext, protectedHeader } = await compactDecrypt(sealed, privateKey, { keyManagementAlgorithms: ["ECDH-ES"], contentEncryptionAlgorithms: ["A256GCM"] });
        if (Object.keys(protectedHeader).sort().join() !== HEADER || protectedHeader.apu !== base64url.encode(operationId) || protectedHeader.apv !== base64url.encode(instance)) return undefined;
        const key = Buffer.from(plaintext).toString("latin1");
        return API_KEY.test(key) ? key : undefined;
      } catch { return undefined; }
    },
  };
}

/** Whether the app's own command took the key. What it prints is not read, because an app can repeat a part of the key. */
export function giveAppKey(executable: string, argv: readonly string[], path: string, key: string, work: ChangeWork): Promise<boolean> {
  const env = { ...process.env, PATH: path, RUST_LOG: "off" }, spec = cmdSpawnSpec(executable, argv, env);
  return new Promise(resolve => {
    work.starting();
    const child = spawn(spec.file, spec.args, { env, stdio: ["pipe", "ignore", "ignore"], detached: process.platform !== "win32", windowsHide: true, windowsVerbatimArguments: spec.windowsVerbatimArguments });
    if (child.pid !== undefined) work.started(child.pid);
    const timer = setTimeout(() => stopTree(child.pid), KEY_TIMEOUT_MS), end = (took: boolean) => { clearTimeout(timer); resolve(took); };
    child.once("error", () => end(false));
    child.once("exit", code => end(code === 0));
    // A command that ends without reading it says so with its exit.
    child.stdin.on("error", () => {});
    child.stdin.end(`${key}\n`);
  });
}
