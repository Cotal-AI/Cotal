import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import type { LaunchSkillStack } from "@cotal-ai/core";

const MANIFEST_FILE = "stack.json";
const FORMAT = "cotal-skill-stack/v1";
const VERSION = /^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;

type StackManifest = { format: typeof FORMAT; name: string; version: string; digest: string };

const refusal = (harness: string, name: string, reason: string): Error =>
  new Error(`the ${harness} connector cannot load the ${JSON.stringify(name)} skill stack for this launch: ${reason}`);

function manifestOf(harness: string, name: string, root: string): StackManifest {
  const path = join(root, MANIFEST_FILE);
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) throw refusal(harness, name, "bundle manifest is missing");
  if (!info.isFile()) throw refusal(harness, name, "bundle contains a non-regular entry");
  let value: unknown;
  try { value = JSON.parse(readFileSync(path, "utf8")); }
  catch { throw refusal(harness, name, "bundle manifest is malformed"); }
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw refusal(harness, name, "bundle manifest is malformed");
  const manifest = value as Record<string, unknown>;
  if (!VERSION.test(String(manifest.version ?? "")))
    throw refusal(harness, name, "bundle manifest version is malformed");
  if (Object.keys(manifest).sort().join() !== "digest,format,name,version" || manifest.format !== FORMAT || manifest.name !== name || !DIGEST.test(String(manifest.digest ?? "")))
    throw refusal(harness, name, "bundle manifest is malformed");
  return { format: FORMAT, name, version: manifest.version as string, digest: manifest.digest as string };
}

function bundleFiles(harness: string, name: string, root: string): string[] {
  const files: string[] = [];
  const visit = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (entry.isFile() && path !== join(root, MANIFEST_FILE)) files.push(path);
      else if (!entry.isFile()) throw refusal(harness, name, "bundle contains a non-regular entry");
    }
  };
  visit(root);
  return files.sort((a, b) => Buffer.compare(Buffer.from(relative(root, a).split(sep).join("/")), Buffer.from(relative(root, b).split(sep).join("/"))));
}

/** SHA-256 over UTF-8 listing lines `<file sha256>  <relative path>\n`, ordered by path bytes. */
export function skillStackDigest(harness: string, name: string, root: string): string {
  const listing = createHash("sha256");
  for (const file of bundleFiles(harness, name, root)) {
    const path = relative(root, file).split(sep).join("/");
    const fileDigest = createHash("sha256").update(readFileSync(file)).digest("hex");
    listing.update(`${fileDigest}  ${path}\n`, "utf8");
  }
  return `sha256:${listing.digest("hex")}`;
}

function verifySkills(harness: string, name: string, root: string): void {
  const skills = join(root, "skills");
  const declared = new Set<string>();
  let entries;
  try { entries = readdirSync(skills, { withFileTypes: true }); }
  catch { throw refusal(harness, name, "bundle has a skill without SKILL.md"); }
  for (const entry of entries.filter((candidate) => candidate.isDirectory())) {
    const body = join(skills, entry.name, "SKILL.md");
    if (!lstatSync(body, { throwIfNoEntry: false })?.isFile())
      throw refusal(harness, name, "bundle has a skill without SKILL.md");
    const front = /^---\n([\s\S]*?)\n---/.exec(readFileSync(body, "utf8"))?.[1] ?? "";
    const skillName = /^name:[ \t]*(.+)$/m.exec(front)?.[1]?.trim();
    if (skillName && declared.has(skillName)) throw refusal(harness, name, "bundle contains a duplicate skill");
    if (skillName) declared.add(skillName);
  }
}

/** Verify one stock bundle selected by the closed composition-root map. Not exported by the package. */
export function verifySkillStackBundle(harness: string, name: string, root: string): LaunchSkillStack {
  const manifest = manifestOf(harness, name, root);
  verifySkills(harness, name, root);
  const digest = skillStackDigest(harness, name, root);
  if (digest !== manifest.digest) throw refusal(harness, name, "bundle digest does not match its manifest");
  return { name, version: manifest.version, digest, root };
}
