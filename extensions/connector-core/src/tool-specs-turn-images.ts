/**
 * `cotal_turn_images`: the images of a turn whose prompt could carry only text.
 *
 * The connector holds them for the connection that runs the turn (`turn-image-store.ts`) and names
 * the reference in the prompt it submitted. This returns them as image content, and only to the
 * connection whose own store holds that reference: the call reads the store on the caller's
 * `MeshAgent`, so another connection's reference finds nothing here.
 */
import { z } from "zod";
import { AGENT_TURN_IMAGES_MAX } from "@cotal-ai/core";
import { err, type CotalToolSpecDecl, type ToolResult } from "./tool-specs-shared.js";
import { TURN_IMAGES_NOT_HELD, TURN_IMAGES_TOOL } from "./turn-image-store.js";

/** The longest reference the tool reads. No store holds a longer one, so it is refused unread. */
const REFERENCE_MAX = 128;

export function turnImagesSpec(): CotalToolSpecDecl {
  return {
    name: TURN_IMAGES_TOOL,
    title: "Cotal: read a turn's images",
    description:
      "Return the images your owner attached to a turn of this conversation. Pass the reference that turn's own message named. " +
      `A turn carries at most ${AGENT_TURN_IMAGES_MAX} images, and they come back as image content where your host shows tool images. ` +
      "The reference belongs to this conversation's connection and to that one turn: it returns nothing on another connection, and nothing once that turn has ended.",
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    schema: {
      reference: z.string().min(1).max(REFERENCE_MAX).describe("The reference the turn's own message named for its images."),
    },
    run(agent, _config, { reference }: { reference: string }): ToolResult {
      const images = agent.turnImages?.read(reference);
      if (!images?.length) return err(`${TURN_IMAGES_TOOL}: ${TURN_IMAGES_NOT_HELD}`);
      return {
        text: `${images.length} ${images.length === 1 ? "image" : "images"} from that turn.`,
        images: images.map((image) => ({ data: image.data, mimeType: image.mimeType })),
      };
    },
  };
}
