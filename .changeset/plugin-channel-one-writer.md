---
"@cotal-ai/core": minor
---

Five credential profiles are now refused a direct publish to the key that tells clients whether plugin channels are on. The `channel-writer`, `channel-purger`, `teardown`, `provisioner` and `run-mediator` permissions deny publish on `=plugin-channel-space` in the channel registry, and keep their other registry writes. This does not make the key safe from them. Two other paths to this key remain open for these profiles and are tracked. `run-driver` has no channel registry row and is unchanged. The `initializePluginChannelState` mint option and `initializePluginChannelSpaceState` are removed, a `permissionsFor` or mint call that still passes the option now throws, and `pluginChannelSpaceStateSubject` and `PLUGIN_CHANNEL_PROJECTION_KEY` are now exported. A credential minted before this release keeps its old permissions until it is minted again.
