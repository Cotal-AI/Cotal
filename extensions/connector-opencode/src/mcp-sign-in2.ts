import { setTimeout as delay } from "node:timers/promises";
import { AGENT_NATIVE_SIGN_IN_TTL_MS, AGENT_NATIVE_SIGN_IN_URL_PATTERN, AGENT_NATIVE_URL_MAX_BYTES } from "@cotal-ai/core";
import { NativeRefused, type NativeActResult, type NativeSettlement } from "@cotal-ai/connector-core";
import { openCodeLocation } from "./native-writes2.js";
import { array, object } from "./native-rows2.js";
import { OpenCodeHttpError, type OpenCodeApi } from "./opencode2-http.js";

const URL_PATTERN = new RegExp(AGENT_NATIVE_SIGN_IN_URL_PATTERN);
const ATTEMPT = /^con_[a-zA-Z0-9]+$/;

function nativeLink(value: unknown): value is string {
  if (typeof value !== "string" || Buffer.byteLength(value) > AGENT_NATIVE_URL_MAX_BYTES || !URL_PATTERN.test(value)) return false;
  try { return new URL(value).protocol === "https:"; } catch { return false; }
}

/** Use the native MCP integration's browser flow. The provider exchanges the code on the host;
 * only the authorization URL and expiry cross the owner endpoint. It runs under the MCP writer, so
 * its writes are never aborted on a timer: the writer is held until OpenCode answers them. The read
 * keeps its bound. */
export async function signInMcp(api: OpenCodeApi, signal: AbortSignal, directory: string, integration: string,
  ownsRoot: () => boolean, settle: (result: NativeSettlement) => void): Promise<NativeActResult> {
  const path = `/api/integration/${encodeURIComponent(integration)}`;
  const call = (path: string, init?: RequestInit) => api(openCodeLocation(path, directory), {
    ...init, redirect: "error", signal: init ? signal : AbortSignal.any([signal, AbortSignal.timeout(3_000)]),
  }, undefined, 256 * 1024);
  let methodID: unknown;
  try {
    const data = object(object(await call(path)).data);
    if (data.id !== integration || object(data.metadata).source !== "mcp") throw new Error("OpenCode did not confirm the MCP integration");
    const methods = array(data.methods).map(object).filter(method => method.type === "oauth" && method.form === undefined);
    if (methods.length === 1) methodID = methods[0]?.id;
  } catch {
    throw new NativeRefused("OpenCode could not confirm the selected MCP integration.", "unavailable");
  }
  if (typeof methodID !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(methodID) || !ownsRoot())
    throw new NativeRefused("The MCP integration no longer offers browser sign-in.");

  let attempt: Record<string, unknown>;
  try {
    attempt = object(object(await call(`${path}/connect/oauth`, { method: "POST", body: JSON.stringify({ methodID }) })).data);
  } catch (error) {
    if (error instanceof OpenCodeHttpError && (error.status === 401 || error.status === 403))
      throw new NativeRefused("OpenCode denied MCP sign-in.", "permission-denied");
    throw new Error("OpenCode did not confirm the OAuth hand-off.");
  }
  const { attemptID, url, mode } = attempt;
  if (typeof attemptID !== "string" || !ATTEMPT.test(attemptID)) throw new Error("OpenCode returned no valid OAuth attempt ID.");
  const statusPath = `${path}/connect/oauth/${encodeURIComponent(attemptID)}`;
  const expires = object(attempt.time).expires;
  if (typeof expires !== "number" || !Number.isSafeInteger(expires) || expires <= Date.now() || mode !== "auto" || !nativeLink(url) || !ownsRoot()) {
    // DELETE is best-effort: it is not proof the native attempt was still pending.
    await call(statusPath, { method: "DELETE" }).catch(() => undefined);
    throw new Error("OpenCode did not return a usable browser sign-in attempt.");
  }
  const expiresAt = Math.min(expires, Date.now() + AGENT_NATIVE_SIGN_IN_TTL_MS);
  void observeAttempt(statusPath, expires, call, signal, settle);
  return { status: "authorizing", url, expiresAt };
}

async function observeAttempt(path: string, expires: number, call: (path: string) => Promise<unknown>, signal: AbortSignal,
  settle: (result: NativeSettlement) => void): Promise<void> {
  // OpenCode's expiry can exceed the owner link lifetime. Observe the actual attempt long enough
  // to settle late completion or expiration, even after the endpoint hides the link.
  const end = Math.min(expires + 6_000, Date.now() + 15 * 60_000);
  while (!signal.aborted && Date.now() <= end) {
    await delay(1_000, undefined, { signal, ref: false }).catch(() => undefined);
    if (signal.aborted) return;
    let status: unknown;
    try { status = object(object(await call(path)).data).status; } catch { continue; }
    if (status === "complete") {
      settle({ status: "applied" });
      return;
    }
    if (status === "failed" || status === "expired") {
      settle({ status: "refused", code: "failed-precondition", reason: "OpenCode did not complete MCP sign-in." });
      return;
    }
  }
}
