/**
 * `cotal_artifact_fetch`: read an artifact attached in a channel and save it in the session's workspace.
 *
 * The bytes come through `fetchArtifactTo`, a piece at a time, into a private temporary file beside the
 * target, so a large file is never held in memory. The file gets its name only after its bytes matched the
 * digest asked for. It goes to `<workspace root>/.cotal/attachments/<digest hex>/<name>`: mode 0600, and
 * a symbolic link or another user's file at the target is refused. The directories are made one at a
 * time, 0700, refusing a link or a non-directory on the way (`ensureDirNoSymlink`), and right before the
 * temporary file is made and again before it gets its name, the directory's real path must still be that
 * path under the real workspace root. The attachments folder holds an ignore file for everything in it, so
 * a fetched file never shows in the workspace's commits.
 *
 * Narrow by design, as `ensureDirNoSymlink` is: this closes a pre-planted link and any link present at
 * the final check. A process of the same user that swaps a directory for a link between that check
 * and the open or the rename can still redirect the write; Node has no `openat`, and the
 * directories are private to that user under the user's own workspace.
 *
 * The workspace root is the one the launcher passes in `COTAL_WORKSPACE_ROOT`, an absolute path. A
 * session started outside a manager has none, and the tool refuses rather than writing under whatever
 * directory the session happens to run in.
 *
 * `cotal_artifact_send` sends a file of that workspace. An agent whose Manager started it in another
 * folder has that folder in `COTAL_SEAT_CWD` and sends from there too. Nothing goes from a `.cotal` folder
 * in either, because it can hold a sign-in, except the attachments saved under the workspace root.
 *
 * A personal app conversation has two folders, which its host names ({@link AttachmentFolders}): it
 * saves under its Cotal home, so its attachments go to `~/.cotal/.cotal/attachments/` and never into the
 * person's project, and it sends from the folder the conversation works in.
 */
import { constants, realpathSync } from "node:fs";
import { lstat, open, realpath, type FileHandle } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { z } from "zod";
import {
  AGENT_TURN_IMAGE_TYPES, ARTIFACTS_CAPABILITY, assertValidChannel, mayFetchArtifacts,
  confirmAttach, createPrivateFileParts, createPrivateRecord, ensureDirNoSymlink, fetchArtifactTo, hardenPrivate, isConcreteChannel,
  putArtifact, type ArtifactsCaller, type ArtifactSource, type Part,
} from "@cotal-ai/core";
import type { MeshAgent } from "./agent.js";
import { channelAccessNotice, outsideChannelAccess } from "./channel-access.js";
import { hasPluginRoot, ROUTING_UNKNOWN } from "./agent-channels.js";
import { logicPortOf } from "./agent-port-held.js";
import { err, type CotalToolSpecDecl, type ToolResult } from "./tool-specs-shared.js";

/** The largest image `cotal_artifact_fetch` also returns as image content; a larger one is saved only. Its
 *  base64 with the reply text stays under the 4 MiB a host relay carries in one reply. */
export const ARTIFACT_FETCH_IMAGE_MAX_BYTES = 2 * 1024 * 1024;

const DIGEST = /^sha256:([0-9a-f]{64})$/;
/** The session's workspace root, read from `env` on each call. Throws when there is none, or when it
 *  is not an absolute path. */
export function attachmentsRoot(env: { COTAL_WORKSPACE_ROOT?: string | undefined }): string {
  const root = workspaceRoot(env);
  if (root === undefined)
    throw new Error("this session was started outside a manager, so it has no workspace root to save attachments to");
  return root;
}

function workspaceRoot(env: { COTAL_WORKSPACE_ROOT?: string | undefined }): string | undefined {
  return absolute(env.COTAL_WORKSPACE_ROOT);
}

function absolute(path: string | undefined): string | undefined {
  return typeof path === "string" && path.trim() !== "" && isAbsolute(path) ? path : undefined;
}

/** Where a personal app conversation's file tools work, both absolute paths. `save` is the Cotal home,
 *  which also holds the person's sign-in, so only the attachments saved there can be sent from it.
 *  `send` is the folder the conversation works in. */
export interface AttachmentFolders { readonly save: string; readonly send: string }

/** The longest saved file name, in code points, and in bytes. File systems allow 255 bytes, and a device name gets one more. */
const NAME_MAX = 200, NAME_MAX_BYTES = 254;
/** A file name Windows reserves for a device, whatever its case and extension. */
const WINDOWS_DEVICE = /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\..*)?$/i;
/** An extension kept whole when a long name is cut. */
const EXTENSION = /\.[A-Za-z0-9]{1,16}$/;
/** Trailing dots and spaces, which Windows drops from a name. */
const TRAILING = /[. ]+$/;

/** One safe file name from an artifact's recorded name: its last path segment, with control and path
 *  characters replaced, no trailing dot or space, never `.`, `..`, empty or a Windows device name, and
 *  at most {@link NAME_MAX} code points and {@link NAME_MAX_BYTES} bytes, cut before a short extension so
 *  the extension stays. */
export function attachmentFileName(name: string): string {
  const last = name.split(/[/\\]/).filter((part) => part !== "").pop() ?? "";
  let safe = last.replace(/[\u0000-\u001f\u007f<>:"|?*]/g, "_").trim().replace(TRAILING, "");
  if (safe === "") safe = "attachment";
  const points = Array.from(safe);
  if (points.length > NAME_MAX || Buffer.byteLength(safe) > NAME_MAX_BYTES) {
    const ext = EXTENSION.exec(safe)?.[0] ?? "";
    const kept = points.slice(0, Math.min(NAME_MAX, points.length) - ext.length);
    while (Buffer.byteLength(kept.join("")) + ext.length > NAME_MAX_BYTES) kept.pop();
    safe = (kept.join("").replace(TRAILING, "") || "attachment") + ext;
  }
  return WINDOWS_DEVICE.test(safe) ? `_${safe}` : safe;
}

/** Refuse unless `dir` is, by its real path, `segments` under the real path of `root`: no link was
 *  swapped in on the way since the directories were made. Call right before a write into `dir`. */
function assertContained(root: string, dir: string, ...segments: string[]): void {
  if (realpathSync.native(dir) !== join(realpathSync.native(root), ...segments))
    throw new Error(`${dir} no longer resolves inside the workspace (a link was put on the way); no file was saved there`);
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

/** Whether the tool `name` is offered to `config`: each attachment tool needs the grant of the commands it
 *  calls. `artifacts` covers both, `artifacts-read` the one that opens a file. There is no open-mode exception: open mode
 *  serves no artifacts endpoint, so the tool would only ever refuse there. */
export function artifactsOffered(config: { capabilities?: string[] }, name: string): boolean {
  if (name === "cotal_artifact_fetch") return mayFetchArtifacts(config.capabilities);
  return name !== "cotal_artifact_send" || (config.capabilities?.includes(ARTIFACTS_CAPABILITY) ?? false);
}

/** The tool. `env` is read on each call for the workspace root. */
export function artifactFetchSpec(env: NodeJS.ProcessEnv | undefined, folders?: AttachmentFolders): CotalToolSpecDecl {
  return {
    name: "cotal_artifact_fetch",
    title: "Cotal: fetch an attached artifact",
    description:
      "Fetch an artifact attached in a channel you may read, and save it in your workspace. Give its digest (`sha256:<64 hex>`) and the channel. " +
      "The file is saved private to you at `.cotal/attachments/<hex>/<name>` under your workspace, once its bytes are checked against the digest. " +
      `The reply gives its path, name, media type and size. An image (PNG, JPEG, GIF or WebP) up to ${ARTIFACT_FETCH_IMAGE_MAX_BYTES / (1024 * 1024)} MiB ` +
      "is also returned as an image where your host shows tool images; otherwise read it from the path.",
    annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: false },
    schema: {
      digest: z.string().regex(DIGEST).describe("The artifact's digest, `sha256:` and 64 lowercase hex digits."),
      channel: z.string().min(1).describe("The channel the artifact is attached in; you must be able to read it."),
    },
    async run(agent, config, { digest, channel }: { digest: string; channel: string }): Promise<ToolResult> {
      let root: string;
      try { root = attachmentsRoot(folders ? { COTAL_WORKSPACE_ROOT: folders.save } : env ?? process.env); } catch (e) { return err(`cotal_artifact_fetch: ${(e as Error).message}`); }
      let saving: { path: string; beforeWrite: () => void; file: ReturnType<typeof createPrivateFileParts> } | undefined;
      const image: Uint8Array[] = [];
      let head: Awaited<ReturnType<typeof fetchArtifactTo>>;
      try {
        head = await fetchArtifactTo(caller(agent, config.space), digest, channel, ({ name, mediaType, size }) => {
          const target = attachmentPath(root, digest, name);
          target.beforeWrite();
          const file = createPrivateFileParts(target.path);
          saving = { ...target, file };
          const shown = (AGENT_TURN_IMAGE_TYPES as readonly string[]).includes(mediaType) && size <= ARTIFACT_FETCH_IMAGE_MAX_BYTES;
          return (piece) => { file.write(piece); if (shown) image.push(piece); };
        });
      } catch (e) {
        saving?.file.discard();
        return err(`cotal_artifact_fetch: ${(e as Error).message}`);
      }
      const { path, beforeWrite, file } = saving!;
      try { beforeWrite(); file.publish(); }
      catch (e) {
        file.discard();
        return err(`cotal_artifact_fetch: the artifact was fetched and verified but not saved: ${(e as Error).message}`);
      }
      return {
        text: `Saved ${JSON.stringify(head.name)} (${head.mediaType}, ${head.size} bytes) to ${path}.`,
        structured: { path, name: head.name, mediaType: head.mediaType, size: head.size },
        ...(image.length > 0 ? { images: [{ data: Buffer.concat(image).toString("base64"), mimeType: head.mediaType }] } : {}),
      };
    },
  };
}

function isInside(root: string, path: string): boolean {
  const fromRoot = relative(root, path);
  return !(fromRoot === "" || fromRoot === ".." || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot));
}

/** Where a file may be sent from, as real paths. `seat` is the folder an agent was started in. `home` is the
 *  Cotal home of a personal app conversation. */
interface SendFolders { workspace: string; seat?: string; home?: string }

/** Refuse a file outside the workspace and the seat's folder, and one in a Cotal folder, which can hold a
 *  sign-in. For an agent a Cotal folder is any `.cotal` folder, except where one above the workspace root only
 *  holds that root. For a personal app conversation it is `home`. The folder that fetched attachments are saved in is always
 *  allowed, whoever put a file there. */
function requireWorkspaceFile({ workspace, seat, home }: SendFolders, path: string): void {
  if (isInside(join(home ?? workspace, ".cotal", "attachments"), path)) return;
  const inWorkspace = isInside(workspace, path);
  if (!inWorkspace && (seat === undefined || !isInside(seat, path)))
    throw new Error(`the file must resolve inside your workspace${seat === undefined ? "" : " or the folder you were started in"}`);
  if (home !== undefined) {
    if (isInside(home, path)) throw new Error("the file is in the Cotal home, which holds the sign-in for this computer; only fetched attachments are sent from it");
    return;
  }
  if ((inWorkspace ? relative(dirname(workspace), path) : path).split(sep).includes(".cotal"))
    throw new Error("the file is in a .cotal folder, which can hold a sign-in for this computer; only files in .cotal/attachments of your workspace are sent from there");
}

/** The checked file, read through one descriptor that stays open until {@link WorkspaceFile.close}. */
interface WorkspaceFile extends ArtifactSource { close(): Promise<void> }

/** Open the file to send. A relative path starts at `seat`, or at the workspace where there is none. */
async function openWorkspaceFile(from: SendFolders, path: string): Promise<WorkspaceFile> {
  const folders: SendFolders = { workspace: await realpath(from.workspace),
    ...(from.seat === undefined ? {} : { seat: await realpath(from.seat) }), ...(from.home === undefined ? {} : { home: await realpath(from.home) }) };
  const target = await realpath(isAbsolute(path) ? path : `${folders.seat ?? folders.workspace}${sep}${path}`);
  requireWorkspaceFile(folders, target);
  const before = await lstat(target, { bigint: true });
  if (!before.isFile()) throw new Error("the path must name a regular file");
  const file = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const opened = await file.stat({ bigint: true });
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino || await realpath(target) !== target)
      throw new Error("the file changed before it could be read");
    // On Linux the descriptor's real path also detects an ancestor swapped during open.
    if (process.platform === "linux") requireWorkspaceFile(folders, await realpath(`/proc/self/fd/${file.fd}`));
    const size = Number(opened.size);
    if (size === 0) throw new Error("an artifact must hold at least one byte");
    return fileSource(file, size);
  } catch (e) {
    await file.close();
    throw e;
  }
}

/** The first `size` bytes of an open file. The first read that reaches their end refuses a file that grew. */
function fileSource(file: FileHandle, size: number): WorkspaceFile {
  let whole = false;
  const readAt = async (offset: number, length: number): Promise<Buffer> => {
    const bytes = Buffer.allocUnsafe(length);
    let got = 0;
    while (got < length) {
      const { bytesRead } = await file.read(bytes, got, length - got, offset + got);
      if (bytesRead === 0) break;
      got += bytesRead;
    }
    return bytes.subarray(0, got);
  };
  return {
    size,
    read: async (offset, length) => {
      const bytes = await readAt(offset, length);
      if (!whole && offset + length === size) {
        if ((await readAt(size, 1)).length > 0) throw new Error("the file grew while it was read");
        whole = true;
      }
      return bytes;
    },
    close: () => file.close(),
  };
}

type SendArtifactArgs = { channel: string; path: string; text?: string; name?: string; mediaType?: string };

export function artifactSendSpec(env: NodeJS.ProcessEnv | undefined, folders?: AttachmentFolders): CotalToolSpecDecl {
  return {
    name: "cotal_artifact_send",
    title: "Cotal: send a workspace file to a channel",
    description:
      "Attach one file from your workspace, or from the folder you were started in, to a channel you may post to. The tool uploads the file, posts a reference with optional text, " +
      "and confirms the attachment. The reply gives the digest, channel and chat sequence. If confirmation fails after the post, " +
      "the error includes the sequence; sending again would create another post.",
    annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false, openWorldHint: false },
    schema: {
      channel: z.string().min(1).describe("The concrete chat channel to post to. You must be able to post there."),
      path: z.string().min(1).describe("The file to send, absolute or relative to the folder you work in. It must resolve inside that folder or your workspace, and not in a `.cotal` folder, except where your fetched attachments are saved."),
      text: z.string().optional().describe("Optional text to include in the channel post."),
      name: z.string().min(1).max(256).optional().describe("The attachment name. Defaults to the file name."),
      mediaType: z.string().min(1).max(256).optional().describe("The attachment media type. Defaults to `application/octet-stream`."),
    },
    async run(agent, config, { channel, path, text, name = basename(path), mediaType = "application/octet-stream" }: SendArtifactArgs) {
      const launch = env ?? process.env;
      const workspace = folders ? workspaceRoot({ COTAL_WORKSPACE_ROOT: folders.send }) : workspaceRoot(launch);
      const seat = folders ? undefined : absolute(launch.COTAL_SEAT_CWD);
      if (workspace === undefined) return err("cotal_artifact_send: this session has no workspace root to send attachments from");
      const endpoint = caller(agent, config.space);
      let upload: Awaited<ReturnType<typeof putArtifact>>;
      let file: WorkspaceFile | undefined;
      try {
        assertValidChannel(channel);
        if (!isConcreteChannel(channel)) throw new Error("choose one concrete channel to post to");
        const checkPost = async () => {
          const access = await agent.settledChannelAccess();
          if (hasPluginRoot(channel) && access.state !== "open") {
            const route = logicPortOf(agent).read.channelRoutingMode();
            if (route === undefined) throw new Error(ROUTING_UNKNOWN);
            if (route === "isolated") throw new Error("attachments must be posted to chat channels");
          }
          if (!access.canPost(channel)) throw new Error(`you may not post to #${channel}: ${outsideChannelAccess("post", access)}.${channelAccessNotice(access)}`);
        };
        await checkPost();
        file = await openWorkspaceFile({ workspace, seat, home: folders?.save }, path);
        await checkPost();
        upload = await putArtifact(endpoint, file, { name, mediaType });
      } catch (e) {
        return err(`cotal_artifact_send: no post attempted: ${(e as Error).message}`);
      } finally {
        await file?.close();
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
        return { ...err(`Posted ${digest} to #${channel} at seq ${seq}. Do not send it again, that would create another post. Attachment confirmation failed: ${(e as Error).message}`), structured: receipt };
      }
      return { text: `Attached ${digest} to #${channel} at seq ${seq}.`, structured: receipt };
    },
  };
}
