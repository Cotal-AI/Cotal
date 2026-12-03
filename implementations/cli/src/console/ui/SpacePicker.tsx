import { useEffect, useState } from "react";
import { Box, Text, useApp, useInput, useStdout } from "ink";
import { listSpaces, deleteSpace, type SpaceAuth, type SpaceInfo } from "@cotal-ai/core";
import { findMesh, getSpaceAuth, workspaceSecretStore } from "@cotal-ai/workspace";
import { displayRemedy } from "../../lib/self-exec.js";
import { agentColor } from "./theme.js";
import { Confirm } from "./Confirm.js";
import { useListCursor } from "./useListCursor.js";

/** The trust material of a space this host registered as a static-auth mesh on `server`. Deleting a
 *  space needs a teardown that names each of its resume transfer streams, and a carried `--creds`
 *  file names only those that existed when it was minted, so deletion mints its own from this. */
async function teardownAuth(server: string, space: string): Promise<SpaceAuth | undefined> {
  const m = findMesh(space);
  return m?.mode === "auth" && m.server === server ? getSpaceAuth(workspaceSecretStore(m.root), space) : undefined;
}

/** The admin landing view: an overview of every space on the server (agents present, channels,
 *  messages) with a selection cursor. Enter drops into that space's console; `r` re-enumerates.
 *  Self-sizing (mirrors App) so the command just renders it. See docs/watch-a-mesh.mdx. */
export function SpacePicker({
  server,
  mesh,
  tls,
  creds,
  canWrite,
  onSelect,
}: {
  server: string;
  mesh?: string;
  tls?: boolean;
  creds?: string;
  canWrite?: boolean;
  onSelect: (space: string) => void;
}) {
  const { exit } = useApp();
  const { stdout } = useStdout();
  const [size, setSize] = useState({ cols: stdout.columns || 80, rows: stdout.rows || 24 });
  useEffect(() => {
    const onResize = () => setSize({ cols: stdout.columns || 80, rows: stdout.rows || 24 });
    stdout.on("resize", onResize);
    return () => {
      stdout.off("resize", onResize);
    };
  }, [stdout]);

  const [spaces, setSpaces] = useState<SpaceInfo[] | null>(null); // null = loading
  const [error, setError] = useState<string | undefined>();
  const [nonce, setNonce] = useState(0); // bump to re-enumerate
  const [del, setDel] = useState<SpaceInfo | null>(null); // space pending deletion

  useEffect(() => {
    let alive = true;
    setSpaces(null);
    setError(undefined);
    listSpaces({ servers: server, space: mesh, tls, creds })
      .then((s) => alive && setSpaces(s))
      .catch((e) => {
        if (!alive) return;
        setSpaces([]);
        setError((e as Error).message);
      });
    return () => {
      alive = false;
    };
  }, [server, mesh, tls, creds, nonce]);

  const list = spaces ?? [];
  const { index: selClamped, up, down } = useListCursor(list.length);

  useInput(
    (input, key) => {
      if (input === "q") return exit();
      if (input === "r") return setNonce((n) => n + 1);
      if (input === "D" && canWrite && list.length) return setDel(list[selClamped]);
      if (key.upArrow || input === "k") return up();
      if (key.downArrow || input === "j") return down();
      if (key.return && list.length) return onSelect(list[selClamped].space);
    },
    { isActive: !del }, // the Confirm overlay owns input while a deletion is pending
  );

  if (del)
    return (
      <Confirm
        target={{ kind: "deleteSpace", space: del.space }}
        width={size.cols}
        height={size.rows}
        onConfirm={() => {
          const space = del.space;
          setDel(null);
          void teardownAuth(server, space)
            .then((auth) => deleteSpace({ servers: server, tls, ...(auth ? { auth } : { creds }), space }))
            .then(() => setNonce((n) => n + 1), (e: Error) => setError(e.message));
        }}
        onCancel={() => setDel(null)}
      />
    );

  const capacity = Math.max(1, size.rows - 4); // border (2) + title (1) + footer (1)
  let start = 0;
  if (list.length > capacity)
    start = Math.min(Math.max(0, selClamped - Math.floor(capacity / 2)), list.length - capacity);
  const visible = list.slice(start, start + capacity);

  return (
    <Box
      flexDirection="column"
      width={size.cols}
      height={size.rows}
      borderStyle="round"
      borderColor="cyan"
      paddingX={2}
    >
      <Text wrap="truncate-end">
        <Text bold color="cyan">spaces</Text>
        <Text dimColor>{" · " + server}</Text>
        {spaces && list.length ? <Text dimColor>{"  · " + list.length}</Text> : null}
      </Text>
      <Box flexDirection="column" flexGrow={1}>
        {spaces === null ? (
          <Text dimColor>loading spaces…</Text>
        ) : error ? (
          <Text color="red">{"! " + error}</Text>
        ) : list.length === 0 ? (
          <Text dimColor>{displayRemedy("no spaces found on this server. For a local mesh, run `cotal up` and connect to the address it reports.")}</Text>
        ) : (
          visible.map((s, i) => <Row key={s.space} s={s} selected={start + i === selClamped} />)
        )}
      </Box>
      <Text dimColor wrap="truncate-end">
        ↑↓ select · Enter open · r refresh{canWrite ? " · D delete" : ""} · q quit
      </Text>
    </Box>
  );
}

function Row({ s, selected }: { s: SpaceInfo; selected: boolean }) {
  const stats = s.agents + " agents · " + s.channels + " ch · " + s.messages + " msgs";
  if (selected)
    return (
      <Text inverse bold color="cyan" wrap="truncate-end">
        {"▸ " + s.space + "   " + stats}
      </Text>
    );
  return (
    <Text wrap="truncate-end">
      <Text dimColor>{"  "}</Text>
      <Text color={agentColor(s.space)}>{s.space}</Text>
      <Text dimColor>{"   " + stats}</Text>
    </Text>
  );
}
