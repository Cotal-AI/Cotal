/** What `cotal logout --local` says: the Cotal Cloud sentences appear only for a Cotal Cloud address. */
import assert from "node:assert/strict";
import { registry, type Command } from "@cotal-ai/core";
import { renderLogoutResult } from "../src/commands.js";

const KEPT = "kept; it stays valid until it expires or is revoked at the provider";
const NOT_CONTACTED = "not contacted; it stays valid until it expires or is revoked at the provider";
const TRIED = "Cotal also tried once to sign out the Cotal Cloud pages in the desktop app. If that did not work, they may stay signed in until their session expires.";
const FLAG = "disconnect this computer's spaces locally and forget its cached login without needing the provider; the provider session and remote Manager registrations stay until they expire or are removed there. For a Cotal Cloud login it also tries once to sign out the Cotal Cloud pages in the desktop app";
const result = { kind: "logout" as const, serverRevoked: false, localLoginCleared: true, removedRegistrations: [] as string[], skippedServices: [] as string[], conversationCheck: "unavailable" as const };

function render(idp: string, local: boolean, shown: Parameters<typeof renderLogoutResult>[3] = result): string {
  const lines: string[] = [];
  const log = console.log;
  try {
    console.log = (line: string) => { lines.push(line); };
    renderLogoutResult("plain", idp, local, shown);
  } finally { console.log = log; }
  return lines.join("\n");
}

const cloud = render("https://cotal.cloud/api/auth", true);
assert.ok(cloud.includes(KEPT), cloud);
assert.ok(!cloud.includes(NOT_CONTACTED), cloud);
assert.ok(cloud.includes(TRIED), cloud);
console.log("PASS a Cotal Cloud address shows the kept row and the hint line");

const old = render("https://cloud.cotal.ai/api/auth", true);
assert.ok(old.includes(KEPT) && old.includes(TRIED), old);
console.log("PASS the older Cotal Cloud address shows them too");

const other = render("https://idp.example.com/api/auth", true);
assert.ok(other.includes(NOT_CONTACTED), other);
assert.ok(!other.includes(KEPT) && !other.includes("Cotal Cloud pages"), other);
console.log("PASS another address keeps today's sentence and has no hint line");

const ordinary = render("https://cotal.cloud/api/auth", false);
assert.ok(ordinary.includes("revoked") && !ordinary.includes(TRIED) && !ordinary.includes(KEPT), ordinary);
console.log("PASS an ordinary sign-out of Cotal Cloud is unchanged");

const newer = render("https://cotal.cloud/api/auth", true, { ...result, localLoginCleared: false });
assert.ok(newer.includes(TRIED) && !newer.includes("Sign in again to use this computer"), newer);
console.log("PASS a newer sign-in that is kept still says the call was tried, and does not ask to sign in again");

const flag = registry.resolve<Command>("command", "logout").flags?.find(item => item.name === "local");
assert.equal(flag?.description, FLAG);
console.log("PASS the --local flag text is one string for every address");
