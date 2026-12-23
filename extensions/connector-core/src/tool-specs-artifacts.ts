/**
 * `cotal_artifact_fetch`: read an artifact attached in a channel, or sent to this session in a direct
 * message, and save it in the session's workspace.
 *
 * The bytes come through `fetchArtifact`, which verifies them against the digest asked for, so a file
 * is never written for bytes that do not match. The file goes to
 * `<workspace root>/.cotal/attachments/<digest hex>/<name>` through the private writer: mode 0600, and
 * a symbolic link or another user's file at the target is refused. The directories are made one at a
 * time, 0700, refusing a link or a non-directory on the way (`ensureDirNoSymlink`), and right before
 * each write the directory's real path must still be that path under the real workspace root. The
 * attachments folder holds an ignore file for everything in it, so a fetched file never shows in the
 * workspace's commits.
 *
 * Narrow by design, as `ensureDirNoSymlink` is: this closes a pre-planted link and any link present at
 * the final check. A process of the same user that swaps a directory for a link between that check
 * and the no-follow open of the file can still redirect the write; Node has no `openat`, and the
 * directories are private to that user under the user's own workspace.
 *
 * The workspace root is the one the launcher passes in `COTAL_WORKSPACE_ROOT`, an absolute path. A
 * session started outside a manager has none, and the tool refuses rather than writing under whatever
 * directory the session happens to run in.
 *
 * A personal app conversation has two folders, which its host names ({@link AttachmentFolders}): it
 * saves under its Cotal home, so its attachments go to `~/.cotal/.cotal/attachments/` and never into the
 * person's project, and it sends from the folder the conversation works in.
 */
import { createHash } from "node:crypto";
import { constants, realpathSync } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import { z } from "zod";
import {
  AGENT_TURN_IMAGE_TYPES, ARTIFACT_MAX_BYTES, ARTIFACTS_CAPABILITY, assertValidChannel, channelInAllow,
  confirmAttach, createPrivateRecord, ensureDirNoSymlink, EpEnvelopeError, fetchArtifact, hardenPrivate, isConcreteChannel,
  putArtifact, shareArtifact, ShareUnconfirmed, unshareArtifact, writeSecretFile, type ArtifactsCaller, type ArtifactsShareRecipient, type Part,
} from "@cotal-ai/core";
import type { MeshAgent } from "./agent.js";
import { err, type CotalToolSpecDecl, type ToolResult } from "./tool-specs-shared.js";

/** The largest image `cotal_artifact_fetch` also returns as image content; a larger one is saved only. Its
 *  base64 with the reply text stays under the 4 MiB a host relay carries in one reply. */
export const ARTIFACT_FETCH_IMAGE_MAX_BYTES = 2 * 1024 * 1024;

const DIGEST = /^sha256:([0-9a-f]{64})$/;
const REF = /^[0-9a-f]{32}$/;
/** The session's workspace root, read from `env` on each call. Throws when there is none, or when it
 *  is not an absolute path. */
export function attachmentsRoot(env: { COTAL_WORKSPACE_ROOT?: string | undefined }): string {
  const root = workspaceRoot(env);
  if (root === undefined)
    throw new Error("this session was started outside a manager, so it has no workspace root to save attachments to");
  return root;
}

function workspaceRoot(env: { COTAL_WORKSPACE_ROOT?: string | undefined }): string | undefined {
  const root = env.COTAL_WORKSPACE_ROOT;
  return typeof root === "string" && root.trim() !== "" && isAbsolute(root) ? root : undefined;
}

/** Where a personal app conversation's file tools work, both absolute paths. `save` is the Cotal home,
 *  which also holds the person's sign-in, so only the attachments saved there can be sent from it.
 *  `send` is the folder the conversation works in. */
export interface AttachmentFolders { readonly save: string; readonly send: string }

/** The longest saved file name, in code points, well inside every file system's name limit. */
const NAME_MAX = 200;
/** A file name Windows reserves for a device, whatever its case and extension. */
const WINDOWS_DEVICE = /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\..*)?$/i;
/** An extension kept whole when a long name is cut. */
const EXTENSION = /\.[A-Za-z0-9]{1,16}$/;
/** Trailing dots and spaces, which Windows drops from a name. */
const TRAILING = /[. ]+$/;

/** One safe file name from an artifact's recorded name: its last path segment, with control and path
 *  characters replaced, no trailing dot or space, never `.`, `..`, empty or a Windows device name, and
 *  at most {@link NAME_MAX} code points, cut before a short extension so the extension stays. */
export function attachmentFileName(name: string): string {
  const last = name.split(/[/\\]/).filter((part) => part !== "").pop() ?? "";
  let safe = last.replace(/[\u0000-\u001f\u007f<>:"|?*]/g, "_").trim().replace(TRAILING, "");
  if (safe === "") safe = "attachment";
  const points = Array.from(safe);
  if (points.length > NAME_MAX) {
    const ext = EXTENSION.exec(safe)?.[0] ?? "";
    safe = (points.slice(0, NAME_MAX - ext.length).join("").replace(TRAILING, "") || "attachment") + ext;
  }
  return WINDOWS_DEVICE.test(safe) ? `_${safe}` : safe;
}

/** Refuse unless `dir` is, by its real path, `segments` under the real path of `root`: no link was
 *  swapped in on the way since the directories were made. Call right before a write into `dir`. */
function assertContained(root: string, dir: string, ...segments: string[]): void {
  if (realpathSync.native(dir) !== join(realpathSync.native(root), ...segments))
    throw new Error(`${dir} no longer resolves inside the workspace (a link was put on the way); nothing was written`);
}

/** Make the folders an artifact is saved in, and the attachments folder's ignore file, and return where
 *  the artifact's file goes and a check to run right before writing it. */
export function attachmentPath(root: string, digest: string, name: string): { path: string; beforeWrite: () => void } {
  const hex = DIGEST.exec(digest)?.[1];
  if (hex === undefined) throw new Error(`"${digest}" is not a sha256 artifact digest`);
  const dir = ensureDirNoSymlink(root, ".cotal", "attachments", hex);
  const attachments = join(root, ".cotal", "attachments");
  // The folders private on Windows too, where 0700 is not an access control list.
  for (const d of [join(root, ".cotal"), attachments, dir]) hardenPrivate(d, "dir");
  // An ignore file for everything in the folder, once. An existing name, a link included, is left as it is.
  assertContained(root, attachments, ".cotal", "attachments");
  try { createPrivateRecord(join(attachments, ".gitignore"), "*\n"); }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
  return { path: join(dir, attachmentFileName(name)), beforeWrite: () => assertContained(root, dir, ".cotal", "attachments", hex) };
}

/** The artifacts calls this tool makes, on the agent's own credential. */
function caller(agent: MeshAgent, space: string): ArtifactsCaller {
  return { space, invokeService: (endpoint, command, args, opts) => agent.invokeEndpoint(endpoint, command, args, opts) };
}

const FILE_TOOLS: ReadonlySet<string> = new Set(["cotal_artifact_fetch", "cotal_artifact_send", "cotal_artifact_unshare"]);

/** Whether the tool `name` is offered to `config`: file tools need the `artifacts`
 *  capability, the grant the endpoint's commands need. There is no open-mode exception: open mode
 *  serves no artifacts endpoint, so the tool would only ever refuse there. */
export function artifactsOffered(config: { capabilities?: string[] }, name: string): boolean {
  return !FILE_TOOLS.has(name) || (config.capabilities?.includes(ARTIFACTS_CAPABILITY) ?? false);
}

/** The tool. `env` is read on each call for the workspace root. */
export function artifactFetchSpec(env: NodeJS.ProcessEnv | undefined, folders?: AttachmentFolders): CotalToolSpecDecl {
  return {
    name: "cotal_artifact_fetch",
    title: "Cotal: fetch a file",
    description:
      "Fetch a file and save it in your workspace. Give its digest (`sha256:<64 hex>`) and where it came from: the channel it is attached in, which you must be able to read, " +
      "or the `ref` a direct message shows beside it. " +
      "The bytes are checked against the digest before anything is written. The file is saved private to you at `.cotal/attachments/<hex>/<name>` " +
      `under your workspace, and the reply gives its path, name, media type and size. An image (PNG, JPEG, GIF or WebP) up to ${ARTIFACT_FETCH_IMAGE_MAX_BYTES / (1024 * 1024)} MiB ` +
      "is also returned as an image where your host shows tool images; otherwise read it from the path.",
    annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: false },
    schema: {
      digest: z.string().regex(DIGEST).describe("The artifact's digest, `sha256:` and 64 lowercase hex digits."),
      channel: z.string().min(1).optional().describe("The channel the file is attached in; you must be able to read it."),
      ref: z.string().regex(REF).optional().describe("The ref of a file sent to you, or by you, in a direct message. Give a channel or a ref, not both."),
    },
    async run(agent, config, { digest, channel, ref }: { digest: string; channel?: string; ref?: string }): Promise<ToolResult> {
      const from = channel === undefined ? ref === undefined ? undefined : { ref } : ref === undefined ? channel : undefined;
      if (from === undefined) return err("cotal_artifact_fetch: give exactly one of channel and ref");
      let root: string;
      try { root = attachmentsRoot(folders ? { COTAL_WORKSPACE_ROOT: folders.save } : env ?? process.env); } catch (e) { return err(`cotal_artifact_fetch: ${(e as Error).message}`); }
      let got: Awaited<ReturnType<typeof fetchArtifact>>;
      try { got = await fetchArtifact(caller(agent, config.space), digest, from); }
      catch (e) { return err(`cotal_artifact_fetch: ${(e as Error).message}`); }
      let path: string;
      try {
        const target = attachmentPath(root, digest, got.name);
        path = target.path;
        target.beforeWrite();
        writeSecretFile(path, Buffer.from(got.bytes));
      } catch (e) {
        return err(`cotal_artifact_fetch: the artifact was fetched and verified but not saved: ${(e as Error).message}`);
      }
      const result = { path, name: got.name, mediaType: got.mediaType, size: got.bytes.byteLength };
      const image = (AGENT_TURN_IMAGE_TYPES as readonly string[]).includes(got.mediaType) && got.bytes.byteLength <= ARTIFACT_FETCH_IMAGE_MAX_BYTES;
      return {
        text: `Saved ${JSON.stringify(got.name)} (${got.mediaType}, ${result.size} bytes) to ${path}.`,
        structured: result,
        ...(image ? { images: [{ data: Buffer.from(got.bytes).toString("base64"), mimeType: got.mediaType }] } : {}),
      };
    },
  };
}

function isInside(root: string, path: string): boolean {
  const fromRoot = relative(root, path);
  return !(fromRoot === "" || fromRoot === ".." || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot));
}

/** Refuse a file outside `workspace`. `home` is the Cotal home of a personal app conversation: nothing in
 *  it is sent, although the conversation's folder may contain it, except the attachments it fetched. */
function requireWorkspaceFile(workspace: string, path: string, home: string | undefined): void {
  if (home !== undefined && isInside(join(home, ".cotal", "attachments"), path)) return;
  if (!isInside(workspace, path)) throw new Error("the file must resolve inside your workspace");
  if (home !== undefined && isInside(home, path)) throw new Error("the file is in the Cotal home, which holds the sign-in for this computer; only fetched attachments are sent from it");
}

/** Read the checked file through one descriptor, with a bound even if it grows while read. `cotalHome` is
 *  a personal app conversation's {@link AttachmentFolders.save}. */
async function readWorkspaceFile(root: string, path: string, cotalHome?: string): Promise<Buffer> {
  const workspace = await realpath(root);
  const home = cotalHome === undefined ? undefined : await realpath(cotalHome);
  const target = await realpath(isAbsolute(path) ? path : `${workspace}${sep}${path}`);
  requireWorkspaceFile(workspace, target, home);
  const before = await lstat(target, { bigint: true });
  if (!before.isFile()) throw new Error("the path must name a regular file");
  const file = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const opened = await file.stat({ bigint: true });
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino || await realpath(target) !== target)
      throw new Error("the file changed before it could be read");
    // On Linux the descriptor's real path also detects an ancestor swapped during open.
    if (process.platform === "linux") requireWorkspaceFile(workspace, await realpath(`/proc/self/fd/${file.fd}`), home);
    if (opened.size > ARTIFACT_MAX_BYTES) throw new Error(`the file exceeds the ${ARTIFACT_MAX_BYTES}-byte artifact limit`);
    const bytes = Buffer.allocUnsafe(Number(opened.size) + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset === 0) throw new Error("an artifact must hold at least one byte");
    if (offset === bytes.length) throw new Error("the file grew while it was read");
    return bytes.subarray(0, offset);
  } finally {
    await file.close();
  }
}

interface SharedFile { digest: string; ref: string; expiresAt: number }

/** Share `bytes` with `peer`, uploading them first. With the `ref` of an earlier send, that share is asked for
 *  before anything is uploaded, and the upload comes only when the server says the sender does not hold the
 *  file. */
async function shareWithPeer(endpoint: ArtifactsCaller, peer: ArtifactsShareRecipient, bytes: Buffer, as: { name: string; mediaType: string }, digest: string, ref: string | undefined): Promise<SharedFile> {
  const share = async () => ({ digest, ...await shareArtifact(endpoint, { digest, to: peer, ref }) });
  if (ref !== undefined) {
    try { return await share(); }
    catch (e) { if (!(e instanceof EpEnvelopeError) || e.code !== "permission-denied") throw e; }
  }
  await putArtifact(endpoint, bytes, as);
  return share();
}

/** Send one peer a file: upload it once the peer is known, share it with the peer as it runs now, then send the
 *  message that names the share. The share gives access by itself, so a message that did not go out is
 *  reported beside a share that stands or may stand, with the `ref` that finishes or ends it. */
async function sendToPeer(agent: MeshAgent, endpoint: ArtifactsCaller, { to, ref, text, bytes, ...as }: { to: string; ref?: string; text?: string; bytes: Buffer; name: string; mediaType: string }): Promise<ToolResult> {
  const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
  let shared: SharedFile | undefined;
  try {
    const { recipient } = await agent.dm(to, text ?? "", { parts: async (peer) => {
      shared = await shareWithPeer(endpoint, peer, bytes, as, digest, ref);
      return [...(text === undefined ? [] : [{ kind: "text" as const, text }]), { kind: "artifact", ...as, digest, size: bytes.byteLength, ref: shared.ref }];
    } });
    return { text: `Sent ${digest} to ${recipient.name.trim() || recipient.id} (ref ${shared!.ref}, until ${new Date(shared!.expiresAt).toISOString()}).`, structured: { to: recipient.id, ...shared! } };
  } catch (e) {
    const why = (e as Error).message;
    if (shared !== undefined)
      return { ...err(`Shared ${digest} with ${to} (ref ${shared.ref}), but the direct message has no receipt. The share stands. End it with cotal_artifact_unshare, or check before you send again with this ref: ${why}`), structured: { ...shared } };
    if (e instanceof ShareUnconfirmed)
      return { ...err(`cotal_artifact_send: no message was sent, and it is not known whether ${digest} is shared with ${to} under ref ${e.share.ref}. Send the same file with this ref to finish that share, or end it with cotal_artifact_unshare: ${why}`), structured: { digest, ref: e.share.ref } };
    return err(`cotal_artifact_send: no message was sent${ref === undefined ? "" : `, and this did not finish the share with ref ${ref}`}: ${why}`);
  }
}

/** The tool that ends a share, for either of its two ends. */
export function artifactUnshareSpec(): CotalToolSpecDecl {
  return {
    name: "cotal_artifact_unshare",
    title: "Cotal: take back a file sent to a peer",
    description:
      "End the share of a file you sent to a peer in a direct message, or one a peer sent to you. Nobody can open the file with that `ref` afterwards. " +
      "The message stays, and so does a copy somebody already saved.",
    annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: false },
    schema: {
      digest: z.string().regex(DIGEST).describe("The file's digest, `sha256:` and 64 lowercase hex digits."),
      ref: z.string().regex(REF).describe("The ref of the share, from the reply to cotal_artifact_send or from the message."),
    },
    async run(agent, config, { digest, ref }: { digest: string; ref: string }): Promise<ToolResult> {
      try { await unshareArtifact(caller(agent, config.space), { digest, ref }); }
      catch (e) { return err(`cotal_artifact_unshare: ${(e as Error).message}`); }
      return { text: `Ended the share of ${digest} (ref ${ref}).`, structured: { digest, ref } };
    },
  };
}

type SendArtifactArgs = { channel?: string; to?: string; ref?: string; path: string; text?: string; name?: string; mediaType?: string };

export function artifactSendSpec(env: NodeJS.ProcessEnv | undefined, folders?: AttachmentFolders): CotalToolSpecDecl {
  return {
    name: "cotal_artifact_send",
    title: "Cotal: send a workspace file",
    description:
      "Send one file from your workspace, with optional text: to a channel you may post to, or to one peer in a direct message. Give `channel` or `to`, not both. " +
      "A file for a peer is shared with that peer as it runs now: only it and you can open it, for 14 days, and only while you each hold file access. A later start of the same agent cannot. " +
      "The reply gives the digest, with the chat sequence of a channel post or the `ref` of the share. " +
      "If an error says the message was sent or may have been, check before you send again: that would create another one. " +
      "If an error gives a `ref`, send the same file to the same peer with that `ref`: it is then one share, not two.",
    annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false, openWorldHint: false },
    schema: {
      channel: z.string().min(1).optional().describe("The concrete chat channel to post to. You must be able to post there."),
      to: z.string().min(1).optional().describe("The peer to send the file to: its name or instance id, as for cotal_dm."),
      ref: z.string().regex(REF).optional().describe("With `to`: the ref that an earlier send of this file to this peer reported in its error. Leave it out for a new send."),
      path: z.string().min(1).describe("The file to send, absolute or relative to your workspace root. It must resolve inside that workspace."),
      text: z.string().optional().describe("Optional text to include in the message."),
      name: z.string().min(1).max(256).optional().describe("The attachment name. Defaults to the file name."),
      mediaType: z.string().min(1).max(256).optional().describe("The attachment media type. Defaults to `application/octet-stream`."),
    },
    async run(agent, config, { channel, to, ref, path, text, name = basename(path), mediaType = "application/octet-stream" }: SendArtifactArgs) {
      if ((channel === undefined) === (to === undefined)) return err("cotal_artifact_send: give exactly one of channel and to; nothing was sent");
      if (ref !== undefined && to === undefined) return err("cotal_artifact_send: a ref goes with to; nothing was sent");
      const root = workspaceRoot(folders ? { COTAL_WORKSPACE_ROOT: folders.send } : env ?? process.env);
      if (root === undefined) return err("cotal_artifact_send: this session has no workspace root to send attachments from");
      const endpoint = caller(agent, config.space);
      let upload: Awaited<ReturnType<typeof putArtifact>>;
      try {
        if (channel !== undefined) {
          assertValidChannel(channel);
          if (!isConcreteChannel(channel)) throw new Error("choose one concrete channel to post to");
          if (!channelInAllow(config.allowPublish, channel)) throw new Error(`you may not post to #${channel} (outside allowPublish)`);
        }
        const bytes = await readWorkspaceFile(root, path, folders?.save);
        await agent.whenConnected();
        if (channel === undefined) return await sendToPeer(agent, endpoint, { to: to!, ref, text, bytes, name, mediaType });
        upload = await putArtifact(endpoint, bytes, { name, mediaType });
      } catch (e) {
        return err(`cotal_artifact_send: no post attempted: ${(e as Error).message}`);
      }

      const { digest, size } = upload;
      const parts: Part[] = [{ kind: "artifact", name, mediaType, digest, size }];
      if (text !== undefined) parts.unshift({ kind: "text", text });
      let seq: number;
      try { seq = await agent.sendChatParts(channel, text ?? "", parts); }
      catch (e) {
        return err(`Uploaded ${digest}, but did not get a post receipt for #${channel}. Check the channel before sending again: ${(e as Error).message}`);
      }

      const receipt = { digest, channel, seq };
      try { await confirmAttach(endpoint, receipt); }
      catch (e) {
        return { ...err(`Posted ${digest} to #${channel} at seq ${seq}, but attachment confirmation failed: ${(e as Error).message}`), structured: receipt };
      }
      return { text: `Attached ${digest} to #${channel} at seq ${seq}.`, structured: receipt };
    },
  };
}
