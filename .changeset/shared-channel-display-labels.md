---
"@cotal-ai/auth": minor
"@cotal-ai/cli": minor
"@cotal-ai/core": minor
"@cotal-ai/manager": minor
"@cotal-ai/web": minor
"@cotal-ai/workspace": minor
"cotal-ai": minor
---

Add shared display labels for channels on user-auth meshes. People can list and edit labels from their own signed-in web or terminal sessions. Started agents and connected chats cannot yet use these commands.

A signed-in browser can call the auth endpoint's label commands with its own session and build-time validators.
After a restore, signed-in readers see the restored labels and their recorded cut when available. The restored label store is read-only.
Channel purge checks the signed-in caller's purge right and clears labels before removing history or metadata. A restored space refuses purges of channels with saved labels.
A channel-purger credentials file minted by an earlier release must be minted again only when the purge is run without the space's signing material at hand.
While plain `cotal up` serves the live listener of a restore that an earlier release began, display labels are off for that space and refuse reads, edits and purges by name until the mesh is stopped and started once.
An embedder that calls the channel clear on a user-auth space must now pass the signed-in session bearer as `labelDiscoveryBearer`: a purge with only the channel-purger bearer refuses by name before anything is removed.
`cotal actor grant --full` now includes `tags` for people, existing rows keep their scope, and the default persona is unchanged.
A channel purge of a name that never existed on a user-auth space writes no label row: the command line refuses it as an unknown channel, the dashboard's delete answers that there were no labels to clear, and the console's delete answers success with no messages purged.
