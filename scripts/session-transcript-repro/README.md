# Session transcript retention reproductions

Run from a built repository root with `pnpm` and `nats-server` 2.14.0 on `PATH`. Each script starts
its own loopback broker with a temporary store. The sources are fixtures, so no provider login or
credentials are needed.

```sh
bash scripts/session-transcript-repro/claude.sh
bash scripts/session-transcript-repro/connectors.sh
bash scripts/session-transcript-repro/capacity.sh
PROBE_BOUND=4194304 bash scripts/session-transcript-repro/capacity.sh
PROBE_BOUND=4194304 PROBE_PREFILL=53 bash scripts/session-transcript-repro/capacity.sh
bash scripts/session-transcript-repro/native-isolation.sh
```

The Claude fixture compares acknowledged frames with numbered native records, then checks bound
start and recovery after a one-minute broker outage. To compare with main at `6ca1664761`, save its
shell script outside the checkout and run it from that separately built checkout's root. The matrix
uses the six shipped mappers and native-format inputs with both streams set to the stock count.

The capacity probe logs native acknowledgements and refusals, account storage, and what the clear
reclaims. The 4 MiB bound by itself refuses an EVP append at the stream limit (`10077`). With the
53-message chat prefill the shared 16 MiB file store refuses writes across streams (`10023`) while
EVP is still below its limit. To see the previous clear behavior, run the same script against a
checkout of `553e5db09b`.

The native isolation probe compares two accounts on one broker with independently capped
JetStream servers. Each cell fills CHAT first, then fills EVP and checks a CHAT write, a DM write
and an issuance-shaped KV write at the point EVP refuses another message.
