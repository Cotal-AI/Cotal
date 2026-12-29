/** A hosted run's channel reads on a user-auth mesh (SPEC 14.8). The issuing host reads the channel. The Manager asks it
 *  and holds no broker right for the channel itself. */
import { rejectionText, RunReadRefused, type RunChannelRead, type RunChannelReads } from "@cotal-ai/core";

/** The issuing host's channel reads, for any run this Manager hosts. */
export interface HostedChannelReads {
  listed(): boolean;
  read(read: RunChannelRead & { readonly runId: string }): ReturnType<RunChannelReads["read"]>;
}

/** The reads of one run. The log gets one line when the host stops answering for the run and one when it answers again.
 *  Neither holds anything of a message. */
export function runChannelReads(runId: string, host: HostedChannelReads | undefined, log: (line: string) => void): RunChannelReads {
  let silentSince: number | undefined;
  const answered = (): void => {
    if (silentSince === undefined) return;
    log(`run ${runId}: the sign-in service answers its channel reads again after ${Math.round((Date.now() - silentSince) / 1000)} s`);
    silentSince = undefined;
  };
  return {
    listed: () => host?.listed() ?? false,
    async read(read) {
      if (host === undefined) throw new Error("this manager has no sign-in service that reads channels for workflow runs");
      try {
        const answer = await host.read({ ...read, runId });
        answered();
        return answer;
      } catch (error) {
        if (error instanceof RunReadRefused) answered();
        else if (silentSince === undefined) {
          silentSince = Date.now();
          log(`run ${runId}: the sign-in service does not answer its channel reads, so its waits keep their place and ask again: ${rejectionText(error)}`);
        }
        throw error;
      }
    },
  };
}
