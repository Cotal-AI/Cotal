/**
 * A turn's images, held in memory for the one conversation that runs that turn.
 *
 * A harness whose prompt carries text only, and whose connector can put the bytes nowhere that
 * harness reads, submits a reference in place of the images: the owner's words, then a line saying
 * how many images came with them and which reference returns them. The conversation reads them with
 * `cotal_turn_images` on its own connection, and no image byte is written to a disk.
 */
import { randomBytes } from "node:crypto";
import type { TurnImage } from "@cotal-ai/core";
import { CommandRefused } from "./agent-commands.js";

/** The tool a conversation reads a held turn's images with. */
export const TURN_IMAGES_TOOL = "cotal_turn_images";

/** How long one turn's images stay in memory whatever else happens. A turn whose end is never
 *  reported, and a conversation that never reads its reference, free their bytes at this bound. */
export const TURN_IMAGES_MAX_MS = 15 * 60_000;

/** The most image text one connection holds at once, counted as the base64 it was given. A turn
 *  over it is refused and nothing is submitted. The bound also keeps one reply of this many images
 *  inside the 4 MiB a host relay carries. */
export const TURN_IMAGES_MAX_BYTES = 3 * 1024 * 1024;

/** What a conversation is told for a reference this store does not hold: another connection's, one
 *  it never had, and one whose turn ended or passed {@link TURN_IMAGES_MAX_MS}. It names no count
 *  and no other turn, so a refusal says nothing about what another conversation holds. */
export const TURN_IMAGES_NOT_HELD =
  "no images are held under that reference on this connection. A turn's images are held while that turn runs and dropped when it ends.";

const REFERENCE_PREFIX = "turn-images-";

interface Held {
  images: readonly TurnImage[];
  bytes: number;
  timer: NodeJS.Timeout;
}

/** The bounds one store holds to. Both default to the shipped constants. */
export interface TurnImageBounds {
  maxBytes?: number;
  ttlMs?: number;
}

/** One connection's held turn images. A connector makes one per connection and hands it to the
 *  dispatcher, which is how the host knows to offer {@link TURN_IMAGES_TOOL} there. */
export class TurnImageStore {
  private readonly held = new Map<string, Held>();
  private readonly maxBytes: number;
  private readonly ttlMs: number;
  private bytes = 0;

  constructor(bounds: TurnImageBounds = {}) {
    this.maxBytes = bounds.maxBytes ?? TURN_IMAGES_MAX_BYTES;
    this.ttlMs = bounds.ttlMs ?? TURN_IMAGES_MAX_MS;
  }

  /** Hold one turn's images and return the reference its prompt names. Refuses, with nothing held
   *  and nothing to submit, when they would take this connection past its byte bound. */
  hold(images: readonly TurnImage[]): string {
    const bytes = images.reduce((total, image) => total + image.data.length, 0);
    if (this.bytes + bytes > this.maxBytes)
      throw new CommandRefused(
        "failed-precondition",
        `this conversation holds a turn's images in memory, at most ${this.maxBytes} bytes and ${this.bytes} now; these ${images.length} would take it past that bound. Nothing was submitted.`,
      );
    const reference = this.mint();
    const timer = setTimeout(() => this.release(reference), this.ttlMs);
    timer.unref();
    this.held.set(reference, { images, bytes, timer });
    this.bytes += bytes;
    return reference;
  }

  /** The images held under `reference`, or undefined when this store holds none. */
  read(reference: string): readonly TurnImage[] | undefined {
    return this.held.get(reference)?.images;
  }

  /** Drop one turn's images: its prompt was never submitted, or its time bound passed. */
  release(reference: string): void {
    const entry = this.held.get(reference);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.held.delete(reference);
    this.bytes -= entry.bytes;
  }

  /** Drop every turn held now. A host calls it when its harness reads idle, where no turn it holds
   *  images for is still running, and when the connection closes. */
  clear(): void {
    for (const reference of [...this.held.keys()]) this.release(reference);
  }

  private mint(): string {
    for (;;) {
      const reference = `${REFERENCE_PREFIX}${randomBytes(16).toString("hex")}`;
      if (!this.held.has(reference)) return reference;
    }
  }
}

/** The prompt a harness takes for a turn it cannot be handed images with: the owner's words, then
 *  how many images came with them and the reference {@link TURN_IMAGES_TOOL} returns them for. */
export function turnImagesPrompt(text: string, count: number, reference: string): string {
  const one = count === 1;
  return [
    ...(text ? [text] : []),
    `${count} ${one ? "image" : "images"} came with this message. Read ${one ? "it" : "them"} with the ${TURN_IMAGES_TOOL} tool on this conversation's own connection, reference ${reference}.`,
  ].join("\n\n");
}

/** The last line {@link turnImagesPrompt} writes, read for its count and its reference. */
const HANDOFF_LINE = new RegExp(`^(\\d{1,2}) images? came with this message\\. .* reference (${REFERENCE_PREFIX}[0-9a-f]{32})\\.$`);

/**
 * The owner's words and the image count of a prompt {@link turnImagesPrompt} built, or undefined for
 * any other text. The prompt is rebuilt from what was read and compared, so only that function's
 * own output is taken apart. A connector that publishes a turn's prompt uses this to publish the
 * owner's words and not the line it wrote under them.
 */
export function splitTurnImagesPrompt(prompt: string): { text: string; count: number } | undefined {
  const at = prompt.lastIndexOf("\n\n");
  const text = at < 0 ? "" : prompt.slice(0, at);
  const found = HANDOFF_LINE.exec(at < 0 ? prompt : prompt.slice(at + 2));
  if (!found) return undefined;
  const count = Number(found[1]);
  return count >= 1 && turnImagesPrompt(text, count, found[2]!) === prompt ? { text, count } : undefined;
}
