import { Box, Text } from "ink";
import type { StatusCounts } from "@cotal-ai/workspace/view";
import { STATUS, ago } from "./theme.js";

const SHOW_TILE: Record<keyof StatusCounts, (count: number) => boolean> = {
  working: () => true,
  waiting: () => true,
  idle: () => true,
  asleep: (count) => count > 0,
  offline: () => true,
};
const order = Object.keys(SHOW_TILE) as (keyof StatusCounts)[];

/** Golden-signal strip (one row): status counts + the stalest live
 *  heartbeat. That last one is a LIVENESS signal ("is a peer going quiet?"), not a
 *  blocked-duration — presence carries no status-transition time, so how long an agent has
 *  been waiting is not knowable. Label it as what it is.
 *  Pure chrome — reads mesh.signals straight, reuses STATUS colors/glyphs. */
export function Tiles({
  counts,
  stalestLiveTs,
  width,
}: {
  counts: StatusCounts;
  stalestLiveTs?: number;
  width: number;
}) {
  return (
    <Box width={width} paddingX={1}>
      <Text wrap="truncate-end">
        {order.filter((k) => SHOW_TILE[k](counts[k])).map((k, i) => (
          <Text key={k} color={STATUS[k].color}>
            {(i > 0 ? "   " : "") + STATUS[k].dot + " " + counts[k] + " " + STATUS[k].word}
          </Text>
        ))}
        <Text dimColor>{"      stalest live heartbeat "}</Text>
        <Text color={stalestLiveTs ? "yellow" : "gray"}>
          {stalestLiveTs ? ago(stalestLiveTs) : "-"}
        </Text>
      </Text>
    </Box>
  );
}
