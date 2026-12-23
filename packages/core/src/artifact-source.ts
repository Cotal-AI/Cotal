/**
 * The bytes a put sends, read where they are. An open file is one, so that a large file is never held in
 * memory. A put reads them twice, once for the digest and once to send them, and what is sent has to match
 * the digest.
 */
import { EpEnvelopeError } from "./endpoint-error.js";

export interface ArtifactSource {
  /** How many bytes there are. */
  readonly size: number;
  /** The `length` bytes from `offset`, all of them inside `size`. */
  read(offset: number, length: number): Promise<Uint8Array>;
}

/** The most bytes a put asks a source for at once. */
export const ARTIFACT_SOURCE_READ_MAX = 1024 * 1024;

/** `bytes` as a source; a source as it is, if its size is one. */
export function sourceOf(bytes: Uint8Array | ArtifactSource): ArtifactSource {
  if (bytes instanceof Uint8Array) return { size: bytes.byteLength, read: async (offset, length) => bytes.subarray(offset, offset + length) };
  if (!Number.isSafeInteger(bytes.size) || bytes.size < 0) throw new EpEnvelopeError("bad-request", `putArtifact: ${bytes.size} is not a size in bytes`);
  return bytes;
}

/** The bytes of `source` from `offset`, `length` of them. Throws when it gives another number of bytes. */
export async function readFrom(source: ArtifactSource, offset: number, length: number): Promise<Uint8Array> {
  const bytes = await source.read(offset, length);
  if (bytes.byteLength !== length)
    throw new EpEnvelopeError("failed-precondition", `putArtifact: the file changed while it was read: ${bytes.byteLength} of ${length} bytes at offset ${offset}`);
  return bytes;
}

/** All bytes of `source`, in order. */
export async function* piecesOf(source: ArtifactSource): AsyncGenerator<Uint8Array> {
  for (let offset = 0; offset < source.size; offset += ARTIFACT_SOURCE_READ_MAX)
    yield await readFrom(source, offset, Math.min(ARTIFACT_SOURCE_READ_MAX, source.size - offset));
}
