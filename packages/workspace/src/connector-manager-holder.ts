import { retainConnectorSeat } from "./connector-retention.js";

/** Record a hosted Manager occurrence as a holder of the connector set it is bound to, in the seat holder format,
 *  so the set is kept while that Manager runs even with no seat. Its custody is written at once, so a Manager that
 *  exits without removing it is proved gone by its own process identity. */
export async function retainConnectorManager(manager: string, pid: number): Promise<{ active: boolean; ended(): void }> {
  const holder = await retainConnectorSeat(manager, "", true);
  holder.launched(pid);
  return holder;
}
