# @cotal-ai/delivery

## 0.256.0

### Patch Changes

- Updated dependencies [cf07aed]
- Updated dependencies [6c545ae]
- Updated dependencies [9a8970b]
- Updated dependencies [e467639]
  - @cotal-ai/workspace@0.256.0
  - @cotal-ai/core@0.256.0

## 0.255.1

### Patch Changes

- Updated dependencies [ffb4e79]
- Updated dependencies [78439c8]
  - @cotal-ai/workspace@0.255.1
  - @cotal-ai/core@0.255.1

## 0.255.0

### Patch Changes

- @cotal-ai/core@0.255.0
  - @cotal-ai/workspace@0.255.0

## 0.254.0

### Minor Changes

- 0a1bffd: Let an enabled service-checked agent wait for messages across its joined channels in one request. Delivery checks each channel before releasing a batch and resumes only a cursor from the same uncut membership. Hosted waiting reads remain off unless the issuer and Delivery explicitly enable them.

### Patch Changes

- 9615fe2: The npm packages no longer contain source maps. They pointed at source files that the packages don't include, and nothing read them. An installed release takes about 27 MB less disk space, and an update downloads less.
- ea18c59: The delivery service can check stored access rules before it hands anything out. Nothing uses this yet.
- 0a1bffd: Waiting channel reads on service-checked connections are off by default.
- Updated dependencies [664d6fe]
- Updated dependencies [922f300]
- Updated dependencies [fd9890b]
- Updated dependencies [fd9890b]
- Updated dependencies [fd9890b]
- Updated dependencies [08b02f1]
- Updated dependencies [0a1bffd]
- Updated dependencies [e944238]
- Updated dependencies [a69a82a]
- Updated dependencies [37cd17c]
- Updated dependencies [34f2378]
- Updated dependencies [15e48a8]
- Updated dependencies [df9ade1]
- Updated dependencies [d4fcc32]
- Updated dependencies [0a1bffd]
- Updated dependencies [bbf585b]
- Updated dependencies [9615fe2]
- Updated dependencies [56c04e5]
- Updated dependencies [842b49b]
- Updated dependencies [d5a1247]
- Updated dependencies [54fe6f9]
- Updated dependencies [6b2099b]
- Updated dependencies [0a1bffd]
- Updated dependencies [37032d6]
- Updated dependencies [ea18c59]
- Updated dependencies [fb8a1a1]
- Updated dependencies [0a1bffd]
  - @cotal-ai/core@0.254.0
  - @cotal-ai/workspace@0.254.0

## 0.253.0

### Patch Changes

- Updated dependencies [98b2e8d]
- Updated dependencies [60bd920]
- Updated dependencies [df06973]
  - @cotal-ai/core@0.253.0
  - @cotal-ai/workspace@0.253.0

## 0.252.0

### Patch Changes

- 5d489e4: Delivery logs an hourly, anonymous distribution of connections per person for the server operator.
- b03e39d: The file service no longer begins to share a file once the request's own time limit has passed. Such a request answers `deadline-exceeded` and nothing is shared. Until now a request that waited for its file could still share it long after its caller had stopped waiting.
- Updated dependencies [b210139]
- Updated dependencies [70a4e79]
- Updated dependencies [5a5debf]
- Updated dependencies [2e48fdf]
- Updated dependencies [83ca5d8]
- Updated dependencies [5d489e4]
- Updated dependencies [b75da0f]
- Updated dependencies [4d7a24f]
- Updated dependencies [5ca667a]
  - @cotal-ai/core@0.252.0
  - @cotal-ai/workspace@0.252.0

## 0.251.0

### Patch Changes

- Updated dependencies [5c7462d]
- Updated dependencies [ef47e3b]
- Updated dependencies [00f18b8]
- Updated dependencies [281b1f8]
  - @cotal-ai/core@0.251.0
  - @cotal-ai/workspace@0.251.0

## 0.250.2

### Patch Changes

- Updated dependencies [9ad7b20]
- Updated dependencies [1078a6e]
- Updated dependencies [2edca8a]
- Updated dependencies [0a5b394]
- Updated dependencies [b29a6f1]
  - @cotal-ai/workspace@0.250.2
  - @cotal-ai/core@0.250.2

## 0.250.1

### Patch Changes

- Updated dependencies [70dd847]
- Updated dependencies [5d99189]
- Updated dependencies [58a3c03]
- Updated dependencies [b2acbbb]
- Updated dependencies [24d7fb3]
  - @cotal-ai/core@0.250.1
  - @cotal-ai/workspace@0.250.1

## 0.250.0

### Minor Changes

- 8d6ff61: A file from a direct message opens by its digest alone. Versions before 0.241.0 showed the digest of such a file and not the `ref` that opens it, so after an update the file stood there and nothing opened it. `cotal_artifact_fetch` now takes the digest without a channel and without a `ref`, and finds the share that was made for the agent, or by it. The space's file service has to be of this version too. An older one refuses, and the tool says what to do instead. In `@cotal-ai/core`, `fetchArtifact` and `fetchArtifactTo` take `undefined` in place of the channel or the `ref`.

### Patch Changes

- 7034937: On a store that takes files directly and can end a link by its own clock, a download link now works for 30 seconds instead of 5 minutes, so an agent that lost the right to a file can't use an old link for long. Other stores keep up to 5 minutes, and the service's log says so. A download asks for a new link when one ran out on the way.
- Updated dependencies [85cac7c]
- Updated dependencies [ff33b5c]
- Updated dependencies [7034937]
- Updated dependencies [7ade347]
- Updated dependencies [1cae58b]
- Updated dependencies [0f56794]
- Updated dependencies [5d80926]
- Updated dependencies [5462b97]
- Updated dependencies [8d6ff61]
- Updated dependencies [7bee8f6]
- Updated dependencies [46241db]
  - @cotal-ai/workspace@0.250.0
  - @cotal-ai/core@0.250.0

## 0.249.2

### Patch Changes

- @cotal-ai/core@0.249.2
  - @cotal-ai/workspace@0.249.2

## 0.249.1

### Patch Changes

- @cotal-ai/core@0.249.1
  - @cotal-ai/workspace@0.249.1

## 0.249.0

### Minor Changes

- f7bb81d: Let an admitted agent send and open files on its existing connection after a live grant change.
  
  A channel file send can check its current post right through Delivery before uploading, even when the standing channel ACL does not allow the post.
- f7bb81d: Hosted Managers with current-grant checks enabled now require a saved grant for hand-made agent credentials on checked commands.
  
  Ask the space operator for a grant and sign in again, or use a managed agent started by the Manager. Existing operator instruments retain their independent workflow authority.
  
  Removing an agent or a person no longer ends a workflow they started. Cancel the workflow.

### Patch Changes

- 681bd75: What a cut upload of a large file left in the store is removed at the latest an hour after the upload began, plus the time its size may take, also when the file service was started again in between. A piece that reaches the store only after that is found and removed within about four days. It stayed for good before. An `ArtifactStore` of your own that has `uploads` now also needs `endsAt` there, `putBlock` gets that time, and `list` has to name an upload that has lost its first block too.
- f7bb81d: A hosted session can post to an ordinary channel after a live grant and loses that ability on its next call after removal. Delivery publishes on a broker-confined subject that preserves attributed sender identity.
- f7bb81d: Hosted sessions admitted for mediated channel access can join and read ordinary channels as their rights change on the same connection. Delivery checks the current right before releasing each page. After removal or expiry, the reader joins again with a fresh cursor.
- f7bb81d: A session can read its own current rights and wait for a later revision over its existing delivery request row. The reply contains only that session's own ask statuses.
- Updated dependencies [f7bb81d]
- Updated dependencies [681bd75]
- Updated dependencies [f7bb81d]
- Updated dependencies [f7bb81d]
- Updated dependencies [f7bb81d]
- Updated dependencies [f7bb81d]
- Updated dependencies [f7bb81d]
- Updated dependencies [f7bb81d]
- Updated dependencies [f7bb81d]
- Updated dependencies [f7bb81d]
  - @cotal-ai/core@0.249.0
  - @cotal-ai/workspace@0.249.0

## 0.248.0

### Minor Changes

- 0ef4fe4: A saved Claude Code chat can move to another of your computers. Your Manager there receives a copy through the space's file service, checks its size and SHA-256, and starts a fork of it with the permissions and the folder you pick there. The chat on the first computer stays as it is. The Manager gains `chat-receive` and `chat-send`, which only the person the Manager runs for can use. Both computers need this version and run Linux, and the person needs the file permission in the space. A transfer that is cut leaves no chat to start, and the file service removes its file soon after the transfer has ended.

### Patch Changes

- a21256e: A file upload is no longer lost when the broker does not answer at the start of its commit. The file service now refuses that commit as not executed and keeps the upload, so the same commit can be sent again. Before, the upload was gone and the answer left open whether it had been stored.
- 6e09eac: A file over 256 MiB is not reported as saved any more when its first pieces were removed while another file service held the space. The upload is refused at the next piece or at the end, and the sender begins a new one. While the store does not answer whether the pieces are still there, the upload is kept and the same request can be sent again. An `ArtifactStore` of your own that has `uploads` now also needs `holdsBlock` there.
- Updated dependencies [328af49]
- Updated dependencies [889677b]
- Updated dependencies [7eab1b4]
- Updated dependencies [5f056ae]
- Updated dependencies [0ef4fe4]
- Updated dependencies [6e09eac]
  - @cotal-ai/core@0.248.0
  - @cotal-ai/workspace@0.248.0

## 0.247.0

### Patch Changes

- Updated dependencies [272a3ec]
- Updated dependencies [69a2e01]
- Updated dependencies [936c0dd]
- Updated dependencies [0cc56d1]
- Updated dependencies [d247cb6]
- Updated dependencies [b4b70f2]
- Updated dependencies [c5faf10]
- Updated dependencies [cd5f068]
- Updated dependencies [251710a]
- Updated dependencies [a99eb07]
  - @cotal-ai/core@0.247.0
  - @cotal-ai/workspace@0.247.0

## 0.246.0

### Minor Changes

- 26e111f: The store that Cotal comes with now takes files over 256 MiB. The delivery daemon writes such an upload to the store as it arrives, so it no longer has to hold the whole file in memory. An upload that is never finished is cleaned up. The daemon now holds at most 256 MiB of uploads in memory for all agents together, and what does not fit goes to the store as it arrives. An earlier release cannot open a file that went to the store as it arrived. It keeps the file as long as any other, so the file opens again after the next update.

### Patch Changes

- 1a3fa14: Let a trusted host set an artifact serving deadline for one space. Renewal inherits the stored deadline. Bound direct download and upload links to the serving credential that signed them.
- Updated dependencies [1a3fa14]
- Updated dependencies [becdc6d]
- Updated dependencies [26e111f]
- Updated dependencies [e7600b2]
- Updated dependencies [da0babf]
- Updated dependencies [ec7fff4]
- Updated dependencies [e7600b2]
  - @cotal-ai/core@0.246.0
  - @cotal-ai/workspace@0.246.0

## 0.245.0

### Patch Changes

- Updated dependencies [5863da6]
- Updated dependencies [74f55da]
- Updated dependencies [96789c5]
- Updated dependencies [c392055]
- Updated dependencies [a3a386a]
- Updated dependencies [17fedaa]
- Updated dependencies [9b32152]
- Updated dependencies [1f36ccc]
- Updated dependencies [9d07781]
- Updated dependencies [1299f7e]
- Updated dependencies [f93b202]
- Updated dependencies [3d68c98]
- Updated dependencies [9d07781]
- Updated dependencies [9d07781]
  - @cotal-ai/core@0.245.0
  - @cotal-ai/workspace@0.245.0

## 0.244.0

### Patch Changes

- Updated dependencies [a497b36]
- Updated dependencies [7e9e256]
  - @cotal-ai/core@0.244.0
  - @cotal-ai/workspace@0.244.0

## 0.243.1

### Patch Changes

- Updated dependencies [f317653]
  - @cotal-ai/core@0.243.1
  - @cotal-ai/workspace@0.243.1

## 0.243.0

### Patch Changes

- Updated dependencies [19a1a48]
- Updated dependencies [ffbe916]
- Updated dependencies [e255f4c]
  - @cotal-ai/core@0.243.0
  - @cotal-ai/workspace@0.243.0

## 0.242.0

### Patch Changes

- Updated dependencies [342f474]
- Updated dependencies [071654a]
- Updated dependencies [a10c1f3]
- Updated dependencies [1e5db50]
- Updated dependencies [d9c6652]
  - @cotal-ai/core@0.242.0
  - @cotal-ai/workspace@0.242.0

## 0.241.0

### Minor Changes

- 76447f6: An agent can send a file to one other agent in a direct message. `cotal_artifact_send` takes a peer in `to` instead of a channel, `cotal_artifact_fetch` takes the `ref` the message shows, and `cotal_artifact_unshare` ends the share. When a send ends without a receipt and the share may stand, its error gives the `ref` that ends the share. The `artifacts` endpoint is at revision 5 with the commands `share` and `unshare`: a share opens the file for the recipient and the sender as they run now, for 14 days. **An agent whose credential already holds `artifacts` can receive such a file once its Cotal is updated, and cannot send one, or end a share, until its credential is issued again.** An agent that holds only `artifacts-read` opens a file that is sent to it as well. An endpoint can answer its caller with a file in the same way: `giveArtifact` uploads a file, shares it with one agent and returns the message part that opens it, and `ARTIFACT_PART_SCHEMA` describes that part for the command's output. In `@cotal-ai/core`, `shareArtifact`, `unshareArtifact` and `ShareUnconfirmed` are new too, and `fetchArtifact` takes a channel or `{ ref }`. A direct message that the broker did not store, because the address of an agent that is away had changed, now fails with `OfflineAddressChanged`. A call of an endpoint's command now says `not-executed` when there is no live connection, the endpoint does not serve the command, its target is missing or not wanted, or there was no time left to look the command up. A call that follows a goal, such as a spawn, keeps its own error for the last one. Without a live connection its error is an `EpEnvelopeError` with the same message.

### Patch Changes

- Updated dependencies [76447f6]
- Updated dependencies [88c7a18]
- Updated dependencies [9b9aaaf]
- Updated dependencies [23d118a]
- Updated dependencies [21eff9d]
- Updated dependencies [a2e67da]
- Updated dependencies [8013f29]
- Updated dependencies [b02cfd2]
- Updated dependencies [638843b]
- Updated dependencies [8013f29]
- Updated dependencies [e8f7224]
- Updated dependencies [fbff164]
- Updated dependencies [142ef0e]
- Updated dependencies [e5103d0]
  - @cotal-ai/core@0.241.0
  - @cotal-ai/workspace@0.241.0

## 0.240.0

### Patch Changes

- Updated dependencies [64ce5bd]
- Updated dependencies [9dd6a51]
- Updated dependencies [1e19bc4]
- Updated dependencies [6c753c6]
- Updated dependencies [64ca9a9]
- Updated dependencies [73077bd]
- Updated dependencies [4b3c546]
- Updated dependencies [7fe8f42]
- Updated dependencies [cd77ad0]
- Updated dependencies [b6dc3b4]
  - @cotal-ai/workspace@0.240.0
  - @cotal-ai/core@0.240.0

## 0.239.1

### Patch Changes

- Updated dependencies [5fc407d]
- Updated dependencies [24e3da3]
- Updated dependencies [93c79cb]
- Updated dependencies [b608a24]
- Updated dependencies [d6cb005]
  - @cotal-ai/core@0.239.1
  - @cotal-ai/workspace@0.239.1

## 0.239.0

### Patch Changes

- Updated dependencies [013ec99]
- Updated dependencies [013ec99]
- Updated dependencies [013ec99]
- Updated dependencies [013ec99]
- Updated dependencies [9d0fc8d]
- Updated dependencies [b5d5e5d]
- Updated dependencies [013ec99]
  - @cotal-ai/workspace@0.239.0
  - @cotal-ai/core@0.239.0

## 0.238.0

### Patch Changes

- Updated dependencies [5c8b17f]
- Updated dependencies [a8130b6]
- Updated dependencies [15a432d]
- Updated dependencies [de95c84]
  - @cotal-ai/workspace@0.238.0
  - @cotal-ai/core@0.238.0

## 0.237.0

### Patch Changes

- Updated dependencies [e7b2833]
- Updated dependencies [fbc869c]
- Updated dependencies [91197f6]
- Updated dependencies [d2c72bd]
- Updated dependencies [760c568]
- Updated dependencies [e910333]
- Updated dependencies [039c4e5]
  - @cotal-ai/core@0.237.0
  - @cotal-ai/workspace@0.237.0

## 0.236.1

### Patch Changes

- @cotal-ai/core@0.236.1
  - @cotal-ai/workspace@0.236.1

## 0.236.0

### Patch Changes

- Updated dependencies [e9965e6]
- Updated dependencies [a5cdbd9]
- Updated dependencies [436444d]
- Updated dependencies [90ed26d]
- Updated dependencies [3978317]
  - @cotal-ai/workspace@0.236.0
  - @cotal-ai/core@0.236.0

## 0.235.0

### Patch Changes

- Updated dependencies [db33f59]
- Updated dependencies [ea3c496]
- Updated dependencies [120f035]
- Updated dependencies [ea289f5]
- Updated dependencies [49349e7]
- Updated dependencies [6b64741]
- Updated dependencies [f4006bb]
  - @cotal-ai/core@0.235.0
  - @cotal-ai/workspace@0.235.0

## 0.234.0

### Patch Changes

- Updated dependencies [fd4f16e]
- Updated dependencies [026ce86]
- Updated dependencies [0dfd0fd]
- Updated dependencies [d5f1bfd]
  - @cotal-ai/workspace@0.234.0
  - @cotal-ai/core@0.234.0

## 0.233.0

### Patch Changes

- Updated dependencies [cafb738]
- Updated dependencies [5ad5d54]
  - @cotal-ai/core@0.233.0
  - @cotal-ai/workspace@0.233.0

## 0.232.1

### Patch Changes

- Updated dependencies [882eac8]
- Updated dependencies [ca3528d]
  - @cotal-ai/core@0.232.1
  - @cotal-ai/workspace@0.232.1

## 0.232.0

### Patch Changes

- Updated dependencies [737ed99]
- Updated dependencies [e9fdbc0]
  - @cotal-ai/core@0.232.0
  - @cotal-ai/workspace@0.232.0

## 0.231.0

### Patch Changes

- Updated dependencies [b4c93cc]
- Updated dependencies [2be9634]
  - @cotal-ai/workspace@0.231.0
  - @cotal-ai/core@0.231.0

## 0.230.0

### Patch Changes

- Updated dependencies [1575ff8]
  - @cotal-ai/workspace@0.230.0
  - @cotal-ai/core@0.230.0

## 0.229.1

### Patch Changes

- 18eb69c: `cotal who`, `ps`, `send`, `history`, `whoami`, `stop` and `input` start more than a third faster. They no longer load most of the CLI's other commands, the Manager, the delivery and feedback servers, the workflow engine or the computer service. With an installed extension that adds a command of its own, such as `linear`, they load all of these as before.
- @cotal-ai/core@0.229.1
  - @cotal-ai/workspace@0.229.1

## 0.229.0

### Patch Changes

- @cotal-ai/core@0.229.0
  - @cotal-ai/workspace@0.229.0

## 0.228.1

### Patch Changes

- 9aac466: A process with both a WebSocket and a TCP connection, for example to a Cotal Cloud space and a local one, now reconnects both after a broker restart or a network break. Before, the connection opened first redialed with the other one's transport and stayed offline for about three minutes. The NATS client packages move together from 3.4.0 to 3.5.0, which ties the transport to each connection.
- Updated dependencies [be910f8]
- Updated dependencies [9aac466]
- Updated dependencies [43fc42c]
- Updated dependencies [28f485c]
  - @cotal-ai/core@0.228.1
  - @cotal-ai/workspace@0.228.1

## 0.228.0

### Patch Changes

- Updated dependencies [ee2389d]
- Updated dependencies [f974793]
  - @cotal-ai/workspace@0.228.0
  - @cotal-ai/core@0.228.0

## 0.227.1

### Patch Changes

- @cotal-ai/core@0.227.1
  - @cotal-ai/workspace@0.227.1

## 0.227.0

### Patch Changes

- Updated dependencies [e212804]
- Updated dependencies [3dd94b1]
- Updated dependencies [0ceaf10]
- Updated dependencies [7c58647]
  - @cotal-ai/workspace@0.227.0
  - @cotal-ai/core@0.227.0

## 0.226.0

### Patch Changes

- Updated dependencies [9f4407f]
- Updated dependencies [b559c93]
  - @cotal-ai/core@0.226.0
  - @cotal-ai/workspace@0.226.0

## 0.225.0

### Patch Changes

- Updated dependencies [cb082b4]
  - @cotal-ai/workspace@0.225.0
  - @cotal-ai/core@0.225.0

## 0.224.7

### Patch Changes

- ccfecbc: The records of deleted artifact rows no longer stay for good. Each deleted row of the artifact index left a small marker behind, and nothing removed it. The markers now expire after a day, and the delivery daemon gives the markers from before a lifetime too. A new or restored space has the setting for this from the start. In a space that exists already, `cotal up` turns it on when it starts the space's broker, except where it resumes a preserved stop such as `cotal down --preserve-state` makes, and on a running mesh that no service stack manages. Until then a space works as before and its markers stay. A bucket scan also no longer waits for good when the last entry it was to read expires first.
- Updated dependencies [ccfecbc]
  - @cotal-ai/core@0.224.7
  - @cotal-ai/workspace@0.224.7

## 0.224.6

### Patch Changes

- Updated dependencies [6d074e1]
  - @cotal-ai/core@0.224.6
  - @cotal-ai/workspace@0.224.6

## 0.224.5

### Patch Changes

- Updated dependencies [98ec88b]
- Updated dependencies [e44289b]
- Updated dependencies [74d35e0]
  - @cotal-ai/core@0.224.5
  - @cotal-ai/workspace@0.224.5

## 0.224.4

### Patch Changes

- @cotal-ai/core@0.224.4
  - @cotal-ai/workspace@0.224.4

## 0.224.3

### Patch Changes

- Updated dependencies [464d1f0]
- Updated dependencies [d1556c8]
  - @cotal-ai/core@0.224.3
  - @cotal-ai/workspace@0.224.3

## 0.224.2

### Patch Changes

- @cotal-ai/core@0.224.2
  - @cotal-ai/workspace@0.224.2

## 0.224.1

### Patch Changes

- Updated dependencies [5717720]
  - @cotal-ai/core@0.224.1
  - @cotal-ai/workspace@0.224.1

## 0.224.0

### Minor Changes

- 7e0bb8b: The `artifacts` endpoint runs a command only for the member that published it, as the broker states it. Each space that serves files gets a second NATS account for the requests. Agents and their credentials do not change. A space that already serves files on a broker started by `cotal up` needs `cotal down`, then `cotal up --serve artifacts`, once after the update: until then files are not served, and everything else is. A standalone broker on the full account resolver takes the account while it runs. **A root that holds no system signing seed, as one created before 0.97 may, stops serving files: registering ends the credentials issued before, which it cannot do.** On a broker with one space, `cotal down`, then `cotal up --rotate-sys --serve artifacts` gives it one. Earlier full backups cannot be restored after that rotation, so take a new `cotal backup`. The broker has to be nats-server 2.12.6 or later. A host that writes the broker's configuration itself calls `requestAccountFor` and preloads the account it returns, and gives `bootstrapDaemonEndpoint` the system signing seed. An earlier release still serves the space, without this check.

### Patch Changes

- Updated dependencies [7e0bb8b]
  - @cotal-ai/core@0.224.0
  - @cotal-ai/workspace@0.224.0

## 0.223.1

### Patch Changes

- @cotal-ai/core@0.223.1
  - @cotal-ai/workspace@0.223.1

## 0.223.0

### Minor Changes

- ce8cd2e: A file can be as large as the space's store takes. A store that takes bytes directly declares its largest object in `ArtifactStoreDirect.maxObjectBytes`; one that declares nothing takes 256 MiB, as does the default store. The `artifacts` endpoint is at revision 4, which bounds `size` and `offset` only as whole numbers of at most 2^53 - 1. An upload of a large file is held longer than an hour, by the time its bytes take. When an upload ends, the daemon empties the uploaded copy, so a direct store needs the new `ArtifactStoreDirectAt.emptyStaged`, and the daemon does not serve a store without it. `cotal_artifact_send` and `cotal_artifact_fetch` read and write a file a piece at a time, and a fetched file gets its name only once its bytes match the digest. In `@cotal-ai/core`, `putArtifact` takes an `ArtifactSource` in place of the bytes, `fetchArtifactTo` hands on each piece as it arrives, `fetchArtifact` refuses a file of more than 256 MiB because it holds it in memory, a commit whose answer was lost is asked for again, and a part of a download that broke off is fetched again.

### Patch Changes

- Updated dependencies [ce8cd2e]
- Updated dependencies [1e6ed18]
- Updated dependencies [81f374e]
- Updated dependencies [5875ecb]
  - @cotal-ai/core@0.223.0
  - @cotal-ai/workspace@0.223.0

## 0.222.0

### Minor Changes

- 2250445: The delivery daemon now tags every row of a space's artifact index with a key only that space's secret store holds, and uses no row without a valid tag.
  
  Files sent before this release answer `unknown digest` until their sender attaches them again: put the same file and confirm the message it was sent in, or send it in a new message. An upload that is under way during the upgrade has to start again, and so does one that finished just before it if its answer was lost. The upgrade removes no stored bytes. New files work at once, on the default store and on a direct store, with no operator step. The daemon says at its start how many older values it does not use.
- 07c140d: A space can limit how many bytes of files it stores: for the whole space, for each owner, or for one owner. `put-begin` refuses a file past the limit with one sentence that carries no amount. A limit removes no file, and a commit is not checked against it. The delivery-admin read `artifactUsage` tells an operator how many files and bytes each owner keeps, and how many bytes its uploads that have begun and not ended declare.

### Patch Changes

- Updated dependencies [2250445]
- Updated dependencies [07c140d]
- Updated dependencies [bd6e946]
- Updated dependencies [fea3f61]
- Updated dependencies [34a1a54]
- Updated dependencies [0695e12]
- Updated dependencies [ebaec0a]
  - @cotal-ai/workspace@0.222.0
  - @cotal-ai/core@0.222.0

## 0.221.0

### Patch Changes

- @cotal-ai/core@0.221.0
  - @cotal-ai/workspace@0.221.0

## 0.220.0

### Patch Changes

- Updated dependencies [1f37847]
- Updated dependencies [57572ef]
- Updated dependencies [52c5bf2]
- Updated dependencies [4fd3bac]
  - @cotal-ai/workspace@0.220.0
  - @cotal-ai/core@0.220.0

## 0.219.1

### Patch Changes

- Updated dependencies [d794ac6]
- Updated dependencies [d794ac6]
  - @cotal-ai/core@0.219.1
  - @cotal-ai/workspace@0.219.1

## 0.219.0

### Patch Changes

- Updated dependencies [36573cf]
- Updated dependencies [8a68caf]
- Updated dependencies [1f58e59]
- Updated dependencies [1e6a93f]
  - @cotal-ai/core@0.219.0
  - @cotal-ai/workspace@0.219.0

## 0.218.0

### Patch Changes

- Updated dependencies [d71a2aa]
- Updated dependencies [8097574]
  - @cotal-ai/core@0.218.0
  - @cotal-ai/workspace@0.218.0

## 0.217.0

### Patch Changes

- Updated dependencies [22d0396]
  - @cotal-ai/core@0.217.0
  - @cotal-ai/workspace@0.217.0

## 0.216.0

### Patch Changes

- @cotal-ai/core@0.216.0
  - @cotal-ai/workspace@0.216.0

## 0.215.0

### Patch Changes

- Updated dependencies [d751603]
- Updated dependencies [9c0b435]
- Updated dependencies [5b65223]
- Updated dependencies [90bf2de]
- Updated dependencies [2aa2b3f]
- Updated dependencies [0455e35]
- Updated dependencies [b03dc27]
- Updated dependencies [41c1410]
  - @cotal-ai/core@0.215.0
  - @cotal-ai/workspace@0.215.0

## 0.214.0

### Patch Changes

- Updated dependencies [987541f]
  - @cotal-ai/core@0.214.0
  - @cotal-ai/workspace@0.214.0

## 0.213.2

### Patch Changes

- Updated dependencies [f1b7f41]
- Updated dependencies [d72df61]
  - @cotal-ai/core@0.213.2
  - @cotal-ai/workspace@0.213.2

## 0.213.1

### Patch Changes

- Updated dependencies [39bc23e]
- Updated dependencies [8f5e1a6]
  - @cotal-ai/core@0.213.1
  - @cotal-ai/workspace@0.213.1

## 0.213.0

### Patch Changes

- Updated dependencies [dac9ca7]
- Updated dependencies [04b545b]
- Updated dependencies [45a5a0b]
- Updated dependencies [f8873a2]
  - @cotal-ai/core@0.213.0
  - @cotal-ai/workspace@0.213.0

## 0.212.0

### Patch Changes

- Updated dependencies [beeea77]
- Updated dependencies [05252ef]
  - @cotal-ai/core@0.212.0
  - @cotal-ai/workspace@0.212.0

## 0.211.3

### Patch Changes

- Updated dependencies [933fd47]
  - @cotal-ai/core@0.211.3
  - @cotal-ai/workspace@0.211.3

## 0.211.2

### Patch Changes

- Updated dependencies [c6bea2f]
- Updated dependencies [98a28ff]
- Updated dependencies [41a52a1]
- Updated dependencies [0eff7a2]
- Updated dependencies [3eb96a9]
- Updated dependencies [d62340c]
- Updated dependencies [3fc07ff]
  - @cotal-ai/core@0.211.2
  - @cotal-ai/workspace@0.211.2

## 0.211.1

### Patch Changes

- @cotal-ai/core@0.211.1
  - @cotal-ai/workspace@0.211.1

## 0.211.0

### Patch Changes

- Updated dependencies [0a87edb]
- Updated dependencies [7a4c1be]
- Updated dependencies [e7f2c9f]
  - @cotal-ai/core@0.211.0
  - @cotal-ai/workspace@0.211.0

## 0.210.0

### Patch Changes

- Updated dependencies [7b4ee24]
- Updated dependencies [8251589]
- Updated dependencies [773f5f9]
- Updated dependencies [b7d4322]
- Updated dependencies [97eb66a]
- Updated dependencies [5c12727]
- Updated dependencies [3c38fe9]
- Updated dependencies [512a84d]
  - @cotal-ai/core@0.210.0
  - @cotal-ai/workspace@0.210.0

## 0.209.0

### Patch Changes

- Updated dependencies [10cf0e7]
  - @cotal-ai/core@0.209.0
  - @cotal-ai/workspace@0.209.0

## 0.208.0

### Patch Changes

- Updated dependencies [a9168b0]
- Updated dependencies [ba56fe0]
- Updated dependencies [9d53c6a]
- Updated dependencies [3321862]
- Updated dependencies [2dfb6eb]
- Updated dependencies [3f28695]
  - @cotal-ai/core@0.208.0
  - @cotal-ai/workspace@0.208.0

## 0.207.0

### Patch Changes

- Updated dependencies [f13a693]
- Updated dependencies [54b1997]
- Updated dependencies [5cd8aaf]
- Updated dependencies [468a21c]
- Updated dependencies [bcab779]
- Updated dependencies [8f40ec2]
- Updated dependencies [4d562ac]
- Updated dependencies [7203267]
- Updated dependencies [2eb83f3]
- Updated dependencies [2e29a61]
- Updated dependencies [d3239b7]
- Updated dependencies [4545803]
- Updated dependencies [0fd8187]
- Updated dependencies [c41bdc4]
- Updated dependencies [2f0ad18]
- Updated dependencies [462f37c]
- Updated dependencies [bb13bb7]
- Updated dependencies [abfc6d7]
- Updated dependencies [bd30212]
  - @cotal-ai/core@0.207.0
  - @cotal-ai/workspace@0.207.0

## 0.206.0

### Patch Changes

- Updated dependencies [d440d6a]
- Updated dependencies [7c4515f]
- Updated dependencies [f17d698]
- Updated dependencies [29b892a]
- Updated dependencies [719af3c]
  - @cotal-ai/workspace@0.206.0
  - @cotal-ai/core@0.206.0

## 0.205.2

### Patch Changes

- Updated dependencies [7c0e519]
- Updated dependencies [64df901]
- Updated dependencies [10f5d38]
  - @cotal-ai/workspace@0.205.2
  - @cotal-ai/core@0.205.2

## 0.205.1

### Patch Changes

- Updated dependencies [e167d8e]
- Updated dependencies [9c0ee4d]
  - @cotal-ai/core@0.205.1
  - @cotal-ai/workspace@0.205.1

## 0.205.0

### Patch Changes

- Updated dependencies [ac4e910]
  - @cotal-ai/core@0.205.0
  - @cotal-ai/workspace@0.205.0

## 0.204.0

### Patch Changes

- Updated dependencies [98e6b79]
  - @cotal-ai/core@0.204.0
  - @cotal-ai/workspace@0.204.0

## 0.203.6

### Patch Changes

- @cotal-ai/core@0.203.6
  - @cotal-ai/workspace@0.203.6

## 0.203.5

### Patch Changes

- Updated dependencies [e2b2354]
  - @cotal-ai/core@0.203.5
  - @cotal-ai/workspace@0.203.5

## 0.203.4

### Patch Changes

- Updated dependencies [e4f71bc]
  - @cotal-ai/core@0.203.4
  - @cotal-ai/workspace@0.203.4

## 0.203.3

### Patch Changes

- @cotal-ai/core@0.203.3
  - @cotal-ai/workspace@0.203.3

## 0.203.2

### Patch Changes

- Updated dependencies [7758150]
  - @cotal-ai/core@0.203.2
  - @cotal-ai/workspace@0.203.2

## 0.203.1

### Patch Changes

- Updated dependencies [0a5a392]
- Updated dependencies [397cb36]
- Updated dependencies [c7bf595]
  - @cotal-ai/core@0.203.1
  - @cotal-ai/workspace@0.203.1

## 0.203.0

### Patch Changes

- Updated dependencies [a4a0469]
- Updated dependencies [0c14c06]
  - @cotal-ai/workspace@0.203.0
  - @cotal-ai/core@0.203.0

## 0.202.8

### Patch Changes

- Updated dependencies [3132fa1]
  - @cotal-ai/core@0.202.8
  - @cotal-ai/workspace@0.202.8

## 0.202.7

### Patch Changes

- Updated dependencies [4644446]
  - @cotal-ai/core@0.202.7
  - @cotal-ai/workspace@0.202.7

## 0.202.6

### Patch Changes

- Updated dependencies [1d05ce5]
  - @cotal-ai/core@0.202.6
  - @cotal-ai/workspace@0.202.6

## 0.202.5

### Patch Changes

- @cotal-ai/core@0.202.5
  - @cotal-ai/workspace@0.202.5

## 0.202.4

### Patch Changes

- Updated dependencies [892f704]
- Updated dependencies [bb14cb5]
- Updated dependencies [76998d2]
  - @cotal-ai/core@0.202.4
  - @cotal-ai/workspace@0.202.4

## 0.202.3

### Patch Changes

- @cotal-ai/core@0.202.3
  - @cotal-ai/workspace@0.202.3

## 0.202.2

### Patch Changes

- @cotal-ai/core@0.202.2
  - @cotal-ai/workspace@0.202.2

## 0.202.1

### Patch Changes

- Updated dependencies [ebe7144]
  - @cotal-ai/core@0.202.1
  - @cotal-ai/workspace@0.202.1

## 0.202.0

### Patch Changes

- 5699a4b: When the `artifacts` endpoint is registered again, as at every daemon restart, the broker now refuses every serving credential issued before. Before, the old credentials were revoked only in the ledger, so a copy of one could still connect and serve beside the new one until it expired. Each serving credential is now issued on its own key, and before the new one is issued the old keys are added to the space account's revocations and pushed to the broker, which closes their connections. A renewal between two registrations revokes nothing, as before. This works on a single-server broker that `cotal up` started. If the broker does not confirm the push, registration stops, and later revocations wait until the broker is restarted with `cotal down` then `cotal up`.
  
  `cotal manager reconcile` on a delivery-daemon endpoint such as `artifacts` now revokes the superseded credentials at the broker before it reopens the gate. If it cannot, it refuses with `broker-revocation-refused` and the reason, and the gate stays frozen. Repairs of other endpoints are unchanged.
  
  On the first registration after upgrading, the old serving key is revoked through the expiry of its last credential, even if `auth revoke-credential` had revoked it earlier and the stack had run again since.
  
  `auth revoke-credential` now writes only the space's account record, and waits for any revocation the delivery daemon is making in the same space.
  
  For integrators, `@cotal-ai/core` adds an optional broker revocation step to the endpoint barrier and reconciler (`revokeAtBroker`, `recoverLegacyKey`), optional `credentialKey` and `iat` on serve ledger rows, optional key fields on the repair cursor, a `userKeys` filter for eviction, and `mintClaimsUpdaterCreds` and `addAccountRevocations`. `@cotal-ai/workspace` adds `revokeUserKeysAtBroker` and `withAccountClaimLock`. `@cotal-ai/workspace` also exports `brokerRevocationForDaemonEndpoint`, and the reconciler adds the `broker-revocation-refused` condition. A caller that passes no step behaves as before.
- 6ca5463: In spaces that opt in, plugin channels use separate live delivery and retained history without adding post bodies to ordinary inbox or delivery queues.
- Updated dependencies [13a4a64]
- Updated dependencies [697bde4]
- Updated dependencies [5699a4b]
- Updated dependencies [454dbb0]
- Updated dependencies [6ca5463]
  - @cotal-ai/core@0.202.0
  - @cotal-ai/workspace@0.202.0

## 0.201.1

### Patch Changes

- @cotal-ai/core@0.201.1
  - @cotal-ai/workspace@0.201.1

## 0.201.0

### Patch Changes

- Updated dependencies [19f1411]
  - @cotal-ai/core@0.201.0
  - @cotal-ai/workspace@0.201.0

## 0.200.0

### Patch Changes

- Updated dependencies [4116e42]
- Updated dependencies [4116e42]
- Updated dependencies [4116e42]
  - @cotal-ai/core@0.200.0
  - @cotal-ai/workspace@0.200.0

## 0.199.7

### Patch Changes

- Updated dependencies [a368b45]
  - @cotal-ai/workspace@0.199.7
  - @cotal-ai/core@0.199.7

## 0.199.6

### Patch Changes

- Updated dependencies [5af2e10]
- Updated dependencies [b6152ec]
  - @cotal-ai/workspace@0.199.6
  - @cotal-ai/core@0.199.6

## 0.199.5

### Patch Changes

- Updated dependencies [57e13bb]
- Updated dependencies [dd49032]
- Updated dependencies [c6c41ed]
  - @cotal-ai/workspace@0.199.5
  - @cotal-ai/core@0.199.5

## 0.199.4

### Patch Changes

- @cotal-ai/core@0.199.4
  - @cotal-ai/workspace@0.199.4

## 0.199.3

### Patch Changes

- @cotal-ai/core@0.199.3
  - @cotal-ai/workspace@0.199.3

## 0.199.2

### Patch Changes

- Updated dependencies [72caf00]
  - @cotal-ai/core@0.199.2
  - @cotal-ai/workspace@0.199.2

## 0.199.1

### Patch Changes

- @cotal-ai/core@0.199.1
  - @cotal-ai/workspace@0.199.1

## 0.199.0

### Minor Changes

- 285794c: Artifacts can live in a store that takes the bytes itself, so no artifact byte passes through the
  delivery daemon or the broker. The `artifacts` endpoint moves to revision 3: `put-begin` and
  `fetch-chunk` hand a client a short-lived link for one upload or one byte range, and `put-commit`
  asks the store for its own full-object SHA-256 and length before anything is kept. The daemon keeps
  every authorization decision, the digest index, the sweep and the storage generations.
  
  Core adds the direct facet to the store contract (`ArtifactStore.direct`, `materialKinds`, `inspect`)
  and the client's direct leg in `putArtifact` and `fetchArtifact`; a revision 2 client gets a refusal
  that says so. Workspace adds a direct store's material, kept per store under its own key builder
  (`artifactStoreMaterialKey`), and the bind record that vouches for it (`writeArtifactStoreBound`). The
  daemon serves a direct store only when that record names the bound store, its material kinds, the
  location and the exact bytes. The delivery daemon refuses a binding that would leave live artifacts
  unreachable, moves the index to a new store only once nothing is live, and answers `artifactHolders`
  for what the index holds.
- 82d5a36: `cotal deliver --spaces` serves endpoints per space. The space manifest may now be version 2, one object
  per space, `{"space": "<s>", "serve": ["artifacts"]}`, where `serve` is that lane's `--serve`. A version 1
  manifest (a list of space names) still serves no endpoint, and the host reads both through one parser,
  so a writer can move a running host from one to the other. A changed `serve` reopens that space's lane
  alone, and an unknown endpoint name or an artifact store that refuses refuses that lane alone.
  `SpaceSettings.version1` gives a settings host the settings every space gets from a version 1 manifest;
  a host without it stays version 2 only, as the auth service host does.

### Patch Changes

- Updated dependencies [285794c]
- Updated dependencies [82d5a36]
- Updated dependencies [ffcbab5]
- Updated dependencies [f103cb0]
- Updated dependencies [ffcbab5]
- Updated dependencies [64f885c]
- Updated dependencies [301e213]
  - @cotal-ai/core@0.199.0
  - @cotal-ai/workspace@0.199.0

## 0.198.0

### Minor Changes

- b8f0fef: Artifact bytes now sit behind a registered store. Core adds the `artifact-store` extension kind
  and its contract (`ArtifactStore`, `ArtifactStoreSpace`): verified put, stat, ranged read, a
  two-step removal and a names-only inventory. The delivery daemon's handlers and sweep reach the
  bytes only through it, and today's object code is its first store, `jetstream`, moved as it is.
  Workspace adds the per-space binding (`ARTIFACT_STORE_BINDING_KIND`, `readArtifactStoreBinding`):
  one key beside the artifacts endpoint material, read once when the daemon starts. No binding
  means `jetstream`. A binding that is not a store name, or names an unregistered store, stops the
  delivery daemon before it connects, with no fallback. Nothing on the wire changes.

### Patch Changes

- Updated dependencies [b8f0fef]
- Updated dependencies [1ec212a]
- Updated dependencies [8d7f825]
- Updated dependencies [edb6664]
- Updated dependencies [b05210b]
- Updated dependencies [012a127]
- Updated dependencies [d0a69e4]
  - @cotal-ai/core@0.198.0
  - @cotal-ai/workspace@0.198.0

## 0.197.1

### Patch Changes

- Updated dependencies [31d0d96]
  - @cotal-ai/workspace@0.197.1
  - @cotal-ai/core@0.197.1

## 0.197.0

### Patch Changes

- Updated dependencies [7f8807b]
- Updated dependencies [fd2b793]
- Updated dependencies [40c86bb]
- Updated dependencies [1b4c40a]
- Updated dependencies [9240325]
  - @cotal-ai/workspace@0.197.0
  - @cotal-ai/core@0.197.0

## 0.196.0

### Patch Changes

- Updated dependencies [e416666]
- Updated dependencies [2f42199]
- Updated dependencies [d094b0c]
- Updated dependencies [5b11c07]
- Updated dependencies [241fb0c]
- Updated dependencies [b93a11e]
- Updated dependencies [025ae27]
- Updated dependencies [16079b6]
- Updated dependencies [b16c75e]
  - @cotal-ai/core@0.196.0
  - @cotal-ai/workspace@0.196.0

## 0.195.0

### Patch Changes

- Updated dependencies [2d95004]
  - @cotal-ai/workspace@0.195.0
  - @cotal-ai/core@0.195.0

## 0.194.0

### Patch Changes

- Updated dependencies [bd423aa]
- Updated dependencies [d60d6d3]
- Updated dependencies [4bafe54]
- Updated dependencies [40dbfb0]
- Updated dependencies [210c1b4]
- Updated dependencies [ae8b47f]
- Updated dependencies [5ef9fd0]
- Updated dependencies [e7587ef]
- Updated dependencies [672f458]
- Updated dependencies [c6a5438]
- Updated dependencies [2a5e1d9]
  - @cotal-ai/workspace@0.194.0
  - @cotal-ai/core@0.194.0

## 0.193.1

### Patch Changes

- Updated dependencies [5076c22]
  - @cotal-ai/workspace@0.193.1
  - @cotal-ai/core@0.193.1

## 0.193.0

### Patch Changes

- 0a93307: Require TLS for delivery membership, liveness, eviction, and pending presence connections when the mesh record or command requires it.
- Updated dependencies [93b87ad]
- Updated dependencies [5731bb2]
- Updated dependencies [3ee646e]
- Updated dependencies [8e93317]
- Updated dependencies [442a616]
- Updated dependencies [340c237]
- Updated dependencies [2e030f0]
- Updated dependencies [07a5b9a]
- Updated dependencies [253ee13]
- Updated dependencies [0a93307]
- Updated dependencies [75d84a4]
- Updated dependencies [0bafb85]
- Updated dependencies [19ca372]
- Updated dependencies [dc71cca]
- Updated dependencies [266fb23]
- Updated dependencies [8847fce]
- Updated dependencies [0649c1b]
- Updated dependencies [7cfb917]
- Updated dependencies [1165bfa]
- Updated dependencies [418acaa]
- Updated dependencies [b160b3c]
- Updated dependencies [9cf50b0]
- Updated dependencies [c5b90f0]
- Updated dependencies [7413e98]
- Updated dependencies [77b1120]
- Updated dependencies [329441e]
- Updated dependencies [5f78961]
- Updated dependencies [6ba071c]
- Updated dependencies [9b67c97]
- Updated dependencies [0752230]
  - @cotal-ai/core@0.193.0
  - @cotal-ai/workspace@0.193.0

## 0.192.0

### Patch Changes

- Updated dependencies [514ac83]
- Updated dependencies [f9d2250]
- Updated dependencies [3190afb]
- Updated dependencies [7656b13]
- Updated dependencies [8279621]
- Updated dependencies [80e3722]
- Updated dependencies [7503f8c]
- Updated dependencies [2adf323]
- Updated dependencies [440df45]
- Updated dependencies [e4ce290]
- Updated dependencies [f1c71d7]
- Updated dependencies [e71774a]
- Updated dependencies [84d6d95]
- Updated dependencies [37a1e8f]
- Updated dependencies [cfecdb5]
- Updated dependencies [2270745]
- Updated dependencies [425276a]
- Updated dependencies [1686957]
- Updated dependencies [2338abf]
- Updated dependencies [9affd39]
- Updated dependencies [4e2a411]
- Updated dependencies [01c3b9a]
- Updated dependencies [ec42adc]
- Updated dependencies [ef3710b]
- Updated dependencies [41f3259]
- Updated dependencies [65db4ce]
- Updated dependencies [b094ade]
- Updated dependencies [8953706]
- Updated dependencies [40024db]
- Updated dependencies [8100f4f]
  - @cotal-ai/core@0.192.0
  - @cotal-ai/workspace@0.192.0

## 0.191.0

### Patch Changes

- Updated dependencies [1a05f34]
- Updated dependencies [c090b36]
- Updated dependencies [d147eb7]
- Updated dependencies [937fcd5]
- Updated dependencies [6a5dabc]
- Updated dependencies [72ef791]
- Updated dependencies [da23916]
- Updated dependencies [4f09783]
- Updated dependencies [8e2ac82]
- Updated dependencies [07768d9]
- Updated dependencies [c8b942f]
- Updated dependencies [a5b4ca9]
  - @cotal-ai/workspace@0.191.0
  - @cotal-ai/core@0.191.0

## 0.190.0

### Patch Changes

- Updated dependencies [cbe2ead]
- Updated dependencies [8cd3e14]
  - @cotal-ai/workspace@0.190.0
  - @cotal-ai/core@0.190.0

## 0.189.0

### Patch Changes

- Updated dependencies [0982c40]
- Updated dependencies [3f89b81]
- Updated dependencies [7eefa52]
- Updated dependencies [1c4ef90]
- Updated dependencies [511b903]
- Updated dependencies [f9ad12e]
- Updated dependencies [a6d8358]
  - @cotal-ai/workspace@0.189.0
  - @cotal-ai/core@0.189.0

## 0.188.0

### Patch Changes

- Updated dependencies [d03e33d]
- Updated dependencies [3be79f6]
  - @cotal-ai/core@0.188.0
  - @cotal-ai/workspace@0.188.0

## 0.187.0

### Minor Changes

- e11880c: Agents can share bytes too large for a message. `cotal up --serve artifacts` has the delivery daemon serve a new endpoint, `artifacts` (a draft name), which stores the bytes an `artifact` part references and serves them to readers of the channel they were posted on. An agent uploads the bytes, posts a message referencing their digest, and confirms the attachment by that post's sequence, which the new `multicastWithAck` returns. Readers list a channel's artifacts and fetch them, and the client checks every fetched byte against the digest. Only agents minted with the new capability token `artifacts` can call it; no existing credential changes. An attachment lasts 14 days unless pinned, and the daemon removes bytes nothing attaches.
  
  The choice to serve is recorded, so a restart, repair or resume keeps serving. The store is left out of a backup and comes back empty after a restore, and a space delete removes it. `@cotal-ai/core` adds `putArtifact`, `fetchArtifact`, `listArtifacts`, `confirmAttach`, `pinArtifact` and `multicastWithAck`. See the [artifacts page](docs/artifacts.mdx) and SPEC §13.23.

### Patch Changes

- Updated dependencies [fe5fd90]
- Updated dependencies [e11880c]
- Updated dependencies [052b2e6]
- Updated dependencies [9f3b4a3]
- Updated dependencies [cd4fb7e]
- Updated dependencies [fabffb4]
  - @cotal-ai/core@0.187.0
  - @cotal-ai/workspace@0.187.0

## 0.186.0

### Patch Changes

- Updated dependencies [66f04b1]
- Updated dependencies [36e7ef0]
- Updated dependencies [b5fc479]
- Updated dependencies [dd33a67]
- Updated dependencies [93f8898]
- Updated dependencies [62ec794]
- Updated dependencies [04c782f]
- Updated dependencies [a562e47]
- Updated dependencies [89b5e7b]
- Updated dependencies [323c567]
- Updated dependencies [4911ab8]
- Updated dependencies [9e4951e]
- Updated dependencies [1b62470]
- Updated dependencies [7e343ea]
- Updated dependencies [2e32f1c]
- Updated dependencies [2d43343]
- Updated dependencies [28c648d]
  - @cotal-ai/workspace@0.186.0
  - @cotal-ai/core@0.186.0

## 0.185.4

### Patch Changes

- Updated dependencies [bc98da9]
- Updated dependencies [276a45c]
- Updated dependencies [ebec939]
- Updated dependencies [9eab67e]
- Updated dependencies [6fd843a]
  - @cotal-ai/workspace@0.185.4
  - @cotal-ai/core@0.185.4

## 0.185.3

### Patch Changes

- Updated dependencies [d8ecbea]
- Updated dependencies [93503d4]
- Updated dependencies [c7dc5ee]
- Updated dependencies [d302c96]
- Updated dependencies [23179fa]
- Updated dependencies [d9833df]
  - @cotal-ai/workspace@0.185.3
  - @cotal-ai/core@0.185.3

## 0.185.2

### Patch Changes

- Updated dependencies [4e0a555]
- Updated dependencies [109b352]
- Updated dependencies [5d4ad53]
- Updated dependencies [003db70]
  - @cotal-ai/workspace@0.185.2
  - @cotal-ai/core@0.185.2

## 0.185.1

### Patch Changes

- Updated dependencies [ec13d0c]
- Updated dependencies [8ffcff5]
- Updated dependencies [8ffcff5]
- Updated dependencies [33722af]
- Updated dependencies [816333b]
  - @cotal-ai/workspace@0.185.1
  - @cotal-ai/core@0.185.1

## 0.185.0

### Patch Changes

- 658b202: When a registered broker does not answer from this machine, report the connection failure without claiming the remote mesh is down. CLI commands and the delivery daemon now share the same guidance for manual and catalog registrations.
- Updated dependencies [4def782]
- Updated dependencies [9708a08]
- Updated dependencies [658b202]
  - @cotal-ai/workspace@0.185.0
  - @cotal-ai/core@0.185.0

## 0.184.1

### Patch Changes

- Updated dependencies [0a2d3dd]
- Updated dependencies [c3e56b3]
- Updated dependencies [7c5c7ff]
  - @cotal-ai/workspace@0.184.1
  - @cotal-ai/core@0.184.1

## 0.184.0

### Patch Changes

- Updated dependencies [68fc37d]
- Updated dependencies [14aa844]
- Updated dependencies [f9301f2]
- Updated dependencies [902f3c3]
- Updated dependencies [35fa703]
- Updated dependencies [50b7040]
- Updated dependencies [e693bb2]
- Updated dependencies [56ff3d1]
- Updated dependencies [6e28100]
- Updated dependencies [5efbfdc]
- Updated dependencies [274a820]
- Updated dependencies [aa7d8a2]
- Updated dependencies [ec3c29f]
  - @cotal-ai/core@0.184.0
  - @cotal-ai/workspace@0.184.0

## 0.183.1

### Patch Changes

- Updated dependencies [c049810]
- Updated dependencies [99e5057]
  - @cotal-ai/workspace@0.183.1
  - @cotal-ai/core@0.183.1

## 0.183.0

### Patch Changes

- Updated dependencies [a0e9aae]
- Updated dependencies [c3236a3]
- Updated dependencies [335d8e9]
- Updated dependencies [447e860]
- Updated dependencies [6930623]
- Updated dependencies [0c10988]
- Updated dependencies [067ff29]
- Updated dependencies [06629ca]
  - @cotal-ai/core@0.183.0
  - @cotal-ai/workspace@0.183.0

## 0.182.1

### Patch Changes

- Updated dependencies [8495df7]
- Updated dependencies [8eead0e]
- Updated dependencies [5117d48]
- Updated dependencies [2af983b]
- Updated dependencies [c27ddc1]
- Updated dependencies [8a9ffeb]
- Updated dependencies [287b874]
  - @cotal-ai/workspace@0.182.1
  - @cotal-ai/core@0.182.1

## 0.182.0

### Minor Changes

- b4d8ea1: User-auth terminal connections stop working when their session ends, so start a new session with `cotal attach <agent>` and upgrade auth and delivery together to enforce the cutoff.

### Patch Changes

- Updated dependencies [ecd506f]
- Updated dependencies [896100c]
- Updated dependencies [77a02cd]
- Updated dependencies [1d10f92]
- Updated dependencies [7ef585e]
- Updated dependencies [48b6414]
- Updated dependencies [423aa24]
- Updated dependencies [1f37adb]
- Updated dependencies [30b474d]
- Updated dependencies [b670c41]
- Updated dependencies [c9a8881]
- Updated dependencies [0adb7ba]
- Updated dependencies [b4d8ea1]
- Updated dependencies [9f63fee]
- Updated dependencies [365e355]
- Updated dependencies [dd426ff]
- Updated dependencies [f5b2a30]
- Updated dependencies [0c9e27a]
- Updated dependencies [d387f8b]
- Updated dependencies [e6cd8f2]
- Updated dependencies [6c10b18]
  - @cotal-ai/workspace@0.182.0
  - @cotal-ai/core@0.182.0

## 0.181.0

### Patch Changes

- Updated dependencies [b05f907]
- Updated dependencies [49d14ac]
- Updated dependencies [e22d95e]
- Updated dependencies [b1590ac]
- Updated dependencies [d76ec5e]
  - @cotal-ai/core@0.181.0
  - @cotal-ai/workspace@0.181.0

## 0.180.0

### Patch Changes

- Updated dependencies [bffdc47]
- Updated dependencies [fcd33e4]
  - @cotal-ai/workspace@0.180.0
  - @cotal-ai/core@0.180.0

## 0.179.0

### Patch Changes

- Updated dependencies [3b5bde1]
- Updated dependencies [0413abe]
- Updated dependencies [c7f487b]
  - @cotal-ai/core@0.179.0
  - @cotal-ai/workspace@0.179.0

## 0.178.0

### Patch Changes

- Updated dependencies [aca749c]
- Updated dependencies [a68895e]
- Updated dependencies [ee23092]
- Updated dependencies [9370503]
  - @cotal-ai/workspace@0.178.0
  - @cotal-ai/core@0.178.0

## 0.177.0

### Patch Changes

- Updated dependencies [d03e96f]
- Updated dependencies [d649b5f]
- Updated dependencies [0bb3186]
- Updated dependencies [d8723ea]
- Updated dependencies [8aa785c]
- Updated dependencies [a450399]
- Updated dependencies [24c84fe]
  - @cotal-ai/core@0.177.0
  - @cotal-ai/workspace@0.177.0

## 0.176.6

### Patch Changes

- Updated dependencies [664698a]
- Updated dependencies [d91500c]
  - @cotal-ai/workspace@0.176.6
  - @cotal-ai/core@0.176.6

## 0.176.5

### Patch Changes

- Updated dependencies [8c884a8]
- Updated dependencies [e9f798e]
  - @cotal-ai/workspace@0.176.5
  - @cotal-ai/core@0.176.5

## 0.176.4

### Patch Changes

- Updated dependencies [d482720]
- Updated dependencies [e0a0bb7]
- Updated dependencies [99e0752]
- Updated dependencies [8176b19]
- Updated dependencies [73f4306]
- Updated dependencies [dd96500]
- Updated dependencies [d31ba81]
- Updated dependencies [87465c9]
- Updated dependencies [c82c548]
- Updated dependencies [e73a285]
  - @cotal-ai/workspace@0.176.4
  - @cotal-ai/core@0.176.4

## 0.176.3

### Patch Changes

- @cotal-ai/core@0.176.3
  - @cotal-ai/workspace@0.176.3

## 0.176.2

### Patch Changes

- @cotal-ai/core@0.176.2
  - @cotal-ai/workspace@0.176.2

## 0.176.1

### Patch Changes

- Updated dependencies [fc7712c]
  - @cotal-ai/workspace@0.176.1
  - @cotal-ai/core@0.176.1

## 0.176.0

### Patch Changes

- 9f6623a: Plain chat points to `:to` for channel history, `pending` lists its broker and credential options, and service and manager help show that `--foreground` and `--dry-run` can be used together.
- a334492: Find the correct Codex model ID format, the roster command for a missing pending recipient, and the alternate directory option for an existing endpoint scaffold.
- Updated dependencies [e9bcb31]
- Updated dependencies [56b6dc1]
- Updated dependencies [5c49fdd]
- Updated dependencies [089f68d]
  - @cotal-ai/core@0.176.0
  - @cotal-ai/workspace@0.176.0

## 0.175.3

### Patch Changes

- Updated dependencies [3e4e94e]
- Updated dependencies [03b122e]
- Updated dependencies [35e08ac]
- Updated dependencies [1d07abd]
- Updated dependencies [5406c82]
  - @cotal-ai/workspace@0.175.3
  - @cotal-ai/core@0.175.3

## 0.175.2

### Patch Changes

- b6f3750: The delivery daemon's broker reachability check, lease acquire and own-lease reader move into their own module, with no change in behaviour.
- Updated dependencies [7ca1d02]
- Updated dependencies [138db65]
- Updated dependencies [5bf58dd]
- Updated dependencies [d4ecdff]
- Updated dependencies [c940ed9]
- Updated dependencies [a2486a2]
- Updated dependencies [beddddf]
  - @cotal-ai/core@0.175.2
  - @cotal-ai/workspace@0.175.2

## 0.175.1

### Patch Changes

- @cotal-ai/core@0.175.1
  - @cotal-ai/workspace@0.175.1

## 0.175.0

### Patch Changes

- Updated dependencies [e91ed5b]
- Updated dependencies [4907c2d]
  - @cotal-ai/workspace@0.175.0
  - @cotal-ai/core@0.175.0

## 0.174.4

### Patch Changes

- Updated dependencies [a2c9581]
- Updated dependencies [8aceac1]
- Updated dependencies [bd76aab]
- Updated dependencies [a9413a5]
- Updated dependencies [d4633a8]
  - @cotal-ai/workspace@0.174.4
  - @cotal-ai/core@0.174.4

## 0.174.3

### Patch Changes

- Updated dependencies [ab010b5]
- Updated dependencies [f2158ba]
- Updated dependencies [52c5b11]
- Updated dependencies [61b02ca]
- Updated dependencies [43963e8]
- Updated dependencies [8a7bd4b]
- Updated dependencies [ff4cd00]
- Updated dependencies [4697bab]
- Updated dependencies [b8c54dd]
  - @cotal-ai/workspace@0.174.3
  - @cotal-ai/core@0.174.3

## 0.174.2

### Patch Changes

- Updated dependencies [7b7e60c]
- Updated dependencies [1e5fbb4]
  - @cotal-ai/core@0.174.2
  - @cotal-ai/workspace@0.174.2

## 0.174.1

### Patch Changes

- Updated dependencies [0d29594]
  - @cotal-ai/workspace@0.174.1
  - @cotal-ai/core@0.174.1

## 0.174.0

### Patch Changes

- Updated dependencies [5053a5e]
- Updated dependencies [f93db6f]
- Updated dependencies [f6760fa]
- Updated dependencies [f1abc70]
- Updated dependencies [9cc5f7a]
- Updated dependencies [78d93f9]
- Updated dependencies [96ef3da]
- Updated dependencies [f670fe9]
- Updated dependencies [12bd829]
- Updated dependencies [5faf2c8]
- Updated dependencies [f3e469a]
  - @cotal-ai/core@0.174.0
  - @cotal-ai/workspace@0.174.0

## 0.173.0

### Patch Changes

- Updated dependencies [e268f34]
- Updated dependencies [e489bae]
- Updated dependencies [7bce605]
- Updated dependencies [5beae54]
- Updated dependencies [871b5b3]
  - @cotal-ai/core@0.173.0
  - @cotal-ai/workspace@0.173.0

## 0.172.2

### Patch Changes

- Updated dependencies [801c561]
- Updated dependencies [ed5599e]
- Updated dependencies [731d13e]
- Updated dependencies [6b69068]
- Updated dependencies [ef90254]
- Updated dependencies [e09d43d]
  - @cotal-ai/workspace@0.172.2
  - @cotal-ai/core@0.172.2

## 0.172.1

### Patch Changes

- Updated dependencies [46f5a7a]
- Updated dependencies [e9d7585]
- Updated dependencies [2ec9a4d]
- Updated dependencies [a880a09]
- Updated dependencies [6f05bd5]
- Updated dependencies [ee3a15c]
- Updated dependencies [c3d0a38]
- Updated dependencies [f346cde]
- Updated dependencies [6e98cc0]
- Updated dependencies [cceb29a]
- Updated dependencies [6a6a4e4]
- Updated dependencies [9a06339]
- Updated dependencies [fb6c87f]
- Updated dependencies [2037c77]
  - @cotal-ai/workspace@0.172.1
  - @cotal-ai/core@0.172.1

## 0.172.0

### Patch Changes

- Updated dependencies [de93c7e]
- Updated dependencies [14b556d]
- Updated dependencies [f166a78]
- Updated dependencies [8aa6645]
- Updated dependencies [7b4f3dd]
- Updated dependencies [1e9c863]
- Updated dependencies [807e3e7]
- Updated dependencies [351daaf]
  - @cotal-ai/core@0.172.0
  - @cotal-ai/workspace@0.172.0

## 0.171.5

### Patch Changes

- 13fbb58: Move the delivery daemon's credential source and root resolution (the store and key that hold its cred, the daemon root, the reload identity, the cred load and the pidfile record) out of `delivery.ts` into an internal `delivery-creds.ts`. The package surface is unchanged.
- Updated dependencies [24daff4]
- Updated dependencies [3ea52d4]
- Updated dependencies [7b216e3]
- Updated dependencies [11081d7]
- Updated dependencies [2f6ff7a]
- Updated dependencies [3accd52]
- Updated dependencies [3d6a37f]
- Updated dependencies [88313a0]
- Updated dependencies [8281e1d]
- Updated dependencies [2fdf963]
- Updated dependencies [9f948a3]
- Updated dependencies [8708701]
  - @cotal-ai/core@0.171.5
  - @cotal-ai/workspace@0.171.5

## 0.171.4

### Patch Changes

- Updated dependencies [38a233e]
- Updated dependencies [7f6cda9]
- Updated dependencies [8c2d0c9]
- Updated dependencies [29564fe]
- Updated dependencies [a58d5bf]
- Updated dependencies [b393c16]
- Updated dependencies [85c0a50]
  - @cotal-ai/core@0.171.4
  - @cotal-ai/workspace@0.171.4

## 0.171.3

### Patch Changes

- f11c18c: Delivery retries starting the membership feed when its store is missing, so the membership view recovers after the store is restored without a daemon restart.
- Updated dependencies [d4b3949]
- Updated dependencies [f900d77]
- Updated dependencies [fdac103]
- Updated dependencies [342d8af]
- Updated dependencies [b647c12]
- Updated dependencies [eb7fd6a]
  - @cotal-ai/core@0.171.3
  - @cotal-ai/workspace@0.171.3

## 0.171.2

### Patch Changes

- Updated dependencies [08ac896]
- Updated dependencies [87b8626]
- Updated dependencies [d388cfe]
- Updated dependencies [576ce19]
- Updated dependencies [31dc8ae]
- Updated dependencies [2af222f]
- Updated dependencies [7a433a6]
- Updated dependencies [7a433a6]
- Updated dependencies [a55bdb0]
- Updated dependencies [7fbd856]
- Updated dependencies [5ce3bda]
  - @cotal-ai/core@0.171.2
  - @cotal-ai/workspace@0.171.2

## 0.171.1

### Patch Changes

- @cotal-ai/core@0.171.1
  - @cotal-ai/workspace@0.171.1

## 0.171.0

### Patch Changes

- 00fcd05: Keep the right project in CLI recovery steps for unreachable brokers, stopped spaces, and missing managers, and keep component health consistent when a broker URL has a trailing slash.
- Updated dependencies [edd19cc]
- Updated dependencies [7ff146c]
- Updated dependencies [725bd24]
- Updated dependencies [bbea1c9]
- Updated dependencies [3a01e61]
- Updated dependencies [00fcd05]
- Updated dependencies [11555a1]
- Updated dependencies [67a59e9]
- Updated dependencies [1a51b71]
- Updated dependencies [f2f8058]
- Updated dependencies [f976f2f]
- Updated dependencies [58dcdc6]
- Updated dependencies [3cae462]
  - @cotal-ai/core@0.171.0
  - @cotal-ai/workspace@0.171.0

## 0.170.0

### Patch Changes

- Updated dependencies [c701881]
- Updated dependencies [ad6d984]
- Updated dependencies [3afefa8]
- Updated dependencies [0e42b19]
- Updated dependencies [dd478d4]
- Updated dependencies [6170fc9]
- Updated dependencies [8c965ac]
- Updated dependencies [b73a8de]
- Updated dependencies [2b1659e]
- Updated dependencies [07978b3]
- Updated dependencies [20ff353]
  - @cotal-ai/workspace@0.170.0
  - @cotal-ai/core@0.170.0

## 0.169.0

### Patch Changes

- Updated dependencies [ec01e0a]
- Updated dependencies [f5aee20]
- Updated dependencies [a9cb553]
- Updated dependencies [a59864f]
- Updated dependencies [a3d78c7]
- Updated dependencies [e9bee41]
- Updated dependencies [58c16f7]
- Updated dependencies [55e3e40]
- Updated dependencies [37a700f]
- Updated dependencies [c2f9729]
- Updated dependencies [c4ca691]
- Updated dependencies [71088a6]
- Updated dependencies [67d9a30]
- Updated dependencies [e7fa3bf]
- Updated dependencies [eee44d8]
- Updated dependencies [1360657]
- Updated dependencies [f5aee20]
- Updated dependencies [3e4862f]
- Updated dependencies [4362eb1]
- Updated dependencies [963db93]
- Updated dependencies [f5aee20]
- Updated dependencies [4050457]
- Updated dependencies [1a968ba]
- Updated dependencies [339d6ee]
- Updated dependencies [a6496a5]
- Updated dependencies [de57e89]
- Updated dependencies [2a71cc3]
  - @cotal-ai/core@0.169.0
  - @cotal-ai/workspace@0.169.0

## 0.168.0

### Patch Changes

- Updated dependencies [4ad482d]
- Updated dependencies [6546892]
- Updated dependencies [b0e70a5]
  - @cotal-ai/core@0.168.0
  - @cotal-ai/workspace@0.168.0

## 0.167.0

### Patch Changes

- Updated dependencies [186fc68]
- Updated dependencies [ded2be1]
- Updated dependencies [dbf310b]
- Updated dependencies [211142b]
- Updated dependencies [ad38504]
- Updated dependencies [6f3c77d]
- Updated dependencies [eead187]
- Updated dependencies [c1cf22c]
- Updated dependencies [6c2c27f]
- Updated dependencies [7bf5e73]
- Updated dependencies [70842a1]
- Updated dependencies [d97f549]
- Updated dependencies [3705c35]
  - @cotal-ai/workspace@0.167.0
  - @cotal-ai/core@0.167.0

## 0.166.3

### Patch Changes

- Updated dependencies [5b96741]
- Updated dependencies [c1734e0]
- Updated dependencies [3eeb06f]
- Updated dependencies [ec9b5cb]
- Updated dependencies [de1995a]
  - @cotal-ai/workspace@0.166.3
  - @cotal-ai/core@0.166.3

## 0.166.2

### Patch Changes

- Updated dependencies [e7f9ee0]
  - @cotal-ai/workspace@0.166.2
  - @cotal-ai/core@0.166.2

## 0.166.1

### Patch Changes

- Updated dependencies [04338d1]
- Updated dependencies [1eed7a4]
- Updated dependencies [eaffa0a]
- Updated dependencies [ef7e5c4]
- Updated dependencies [d4eee72]
- Updated dependencies [2708bfd]
- Updated dependencies [3fb9ae2]
  - @cotal-ai/workspace@0.166.1
  - @cotal-ai/core@0.166.1

## 0.166.0

### Patch Changes

- 459d5be: Keep file-local delivery and workflow runtime helpers private without changing package entrypoints or runtime behavior.
- Updated dependencies [3bebc51]
- Updated dependencies [126e7e5]
- Updated dependencies [af1cfe4]
- Updated dependencies [18b3348]
- Updated dependencies [38ce17f]
- Updated dependencies [2947faa]
- Updated dependencies [a1093f9]
- Updated dependencies [3d2ef16]
- Updated dependencies [2e6753b]
- Updated dependencies [3b09cff]
- Updated dependencies [6446895]
- Updated dependencies [eb012be]
  - @cotal-ai/workspace@0.166.0
  - @cotal-ai/core@0.166.0

## 0.165.4

### Patch Changes

- Updated dependencies [16d0381]
- Updated dependencies [20ed7a7]
- Updated dependencies [5413861]
- Updated dependencies [d5ecb99]
  - @cotal-ai/core@0.165.4
  - @cotal-ai/workspace@0.165.4

## 0.165.3

### Patch Changes

- @cotal-ai/core@0.165.3
  - @cotal-ai/workspace@0.165.3

## 0.165.2

### Patch Changes

- Updated dependencies [f419ba9]
- Updated dependencies [9edbf60]
- Updated dependencies [c040eec]
  - @cotal-ai/core@0.165.2
  - @cotal-ai/workspace@0.165.2

## 0.165.1

### Patch Changes

- 78aa32d: Pin the NATS client packages (`@nats-io/nats-core`, `transport-node`, `jetstream`, `kv`, `obj`) to 3.4.0, the versions every suite runs against. They were declared as `^3.4.0`, so an install made after their 3.5.0 release ran a client the product was never tested with.
- Updated dependencies [78aa32d]
  - @cotal-ai/core@0.165.1
  - @cotal-ai/workspace@0.165.1

## 0.165.0

### Patch Changes

- Updated dependencies [6c77c15]
- Updated dependencies [8325513]
- Updated dependencies [e3777e8]
- Updated dependencies [0fa02a8]
- Updated dependencies [71c39a3]
- Updated dependencies [18d2cda]
- Updated dependencies [155234c]
- Updated dependencies [100ea17]
- Updated dependencies [9eb591d]
- Updated dependencies [ab8290f]
- Updated dependencies [2896d81]
  - @cotal-ai/core@0.165.0
  - @cotal-ai/workspace@0.165.0

## 0.164.18

### Patch Changes

- @cotal-ai/core@0.164.18
  - @cotal-ai/workspace@0.164.18

## 0.164.17

### Patch Changes

- @cotal-ai/core@0.164.17
  - @cotal-ai/workspace@0.164.17

## 0.164.16

### Patch Changes

- Updated dependencies [e433bee]
- Updated dependencies [f305af8]
  - @cotal-ai/workspace@0.164.16
  - @cotal-ai/core@0.164.16

## 0.164.15

### Patch Changes

- @cotal-ai/core@0.164.15
  - @cotal-ai/workspace@0.164.15

## 0.164.14

### Patch Changes

- Updated dependencies [517000a]
  - @cotal-ai/workspace@0.164.14
  - @cotal-ai/core@0.164.14

## 0.164.13

### Patch Changes

- Updated dependencies [e2c838e]
  - @cotal-ai/workspace@0.164.13
  - @cotal-ai/core@0.164.13

## 0.164.12

### Patch Changes

- 9ac390d: `openDeliveryLane` now returns a `DeliveryLane`, which adds `nativeConnections()` to the lane: the server id and client id of each data-account connection the lane holds, as `startDeliveryService` already reports for a hosted context. A host that runs delivery from a workstation root can compare the list with the account's native census. Existing callers are unaffected.
- Updated dependencies [4bc2211]
  - @cotal-ai/workspace@0.164.12
  - @cotal-ai/core@0.164.12

## 0.164.11

### Patch Changes

- @cotal-ai/core@0.164.11
  - @cotal-ai/workspace@0.164.11

## 0.164.10

### Patch Changes

- Updated dependencies [2a4d8fa]
- Updated dependencies [1ad9989]
  - @cotal-ai/core@0.164.10
  - @cotal-ai/workspace@0.164.10

## 0.164.9

### Patch Changes

- 3664f96: Expose the native bindings of a hosted delivery context's data-account connections. `startDeliveryService` now returns a `DeliveryServiceHandle` whose `nativeConnections()` lists the server id and client id of the endpoint, membership-rw and timer-writer connections, so a host can compare them with the account's native census. It throws while a connection is down, redialing or adopting a credential, and reports none only after a successful close. `CotalEndpoint.nativeConnections()` and `MembershipFeedHandle.nativeDataConnections()` give the same bindings for one endpoint or one feed. No credential or connection object is returned.
- Updated dependencies [3664f96]
- Updated dependencies [35db3ae]
- Updated dependencies [a926514]
  - @cotal-ai/core@0.164.9
  - @cotal-ai/workspace@0.164.9

## 0.164.8

### Patch Changes

- Updated dependencies [c2db3ac]
  - @cotal-ai/workspace@0.164.8
  - @cotal-ai/core@0.164.8

## 0.164.7

### Patch Changes

- ddf8ced: Make strict package-manager installations load all required runtime dependencies.
  
  Declare the delivery transport and Manager console codec as production dependencies. Check every published package's built JavaScript for undeclared runtime imports in the existing dependency census.
- Updated dependencies [38947c4]
- Updated dependencies [1c18181]
  - @cotal-ai/workspace@0.164.7
  - @cotal-ai/core@0.164.7

## 0.164.6

### Patch Changes

- Updated dependencies [9905ad2]
- Updated dependencies [50d24a9]
- Updated dependencies [b86b5c5]
  - @cotal-ai/workspace@0.164.6
  - @cotal-ai/core@0.164.6

## 0.164.5

### Patch Changes

- @cotal-ai/core@0.164.5
  - @cotal-ai/workspace@0.164.5

## 0.164.4

### Patch Changes

- Updated dependencies [e61e70d]
- Updated dependencies [e61e70d]
- Updated dependencies [e61e70d]
- Updated dependencies [e61e70d]
- Updated dependencies [d779cec]
  - @cotal-ai/core@0.164.4
  - @cotal-ai/workspace@0.164.4

## 0.164.3

### Patch Changes

- @cotal-ai/core@0.164.3
  - @cotal-ai/workspace@0.164.3

## 0.164.2

### Patch Changes

- Updated dependencies [ad89bcd]
  - @cotal-ai/workspace@0.164.2
  - @cotal-ai/core@0.164.2

## 0.164.1

### Patch Changes

- 30c1f57: A participant whose name is blank is shown by its id. This covers `cotal watch`, `who`, `endpoints`, `channel members`, `join`, `chat`, the console, the compose target and palette, the terminal UI, the dashboard badge, the connector roster, orientation and inbox, a Hermes injected turn, the offline notice, the ambiguous-name error and the pending delivery label. A blank name used to print as nothing or as a line break. The same now holds for a pi mention, a once-task spawner, space delete, a DM recipient in chat, the Manager list, a legacy seat, the attach picker, the preserve refusal, teardown, the join receipt, the console agent and confirm lines, a spawn result, an anycast take or DM result, a pane label in the Manager's browser console, and the principals `cotal chat --plain` names for a shared display name.
- Updated dependencies [30c1f57]
- Updated dependencies [45a4655]
  - @cotal-ai/core@0.164.1
  - @cotal-ai/workspace@0.164.1

## 0.164.0

### Patch Changes

- Updated dependencies [471b464]
- Updated dependencies [f01f90a]
- Updated dependencies [471b464]
- Updated dependencies [b16460a]
  - @cotal-ai/core@0.164.0
  - @cotal-ai/workspace@0.164.0

## 0.163.5

### Patch Changes

- 0aa6f6a: `cotal pending` reports that the DM stream is not on the broker when it is already gone. It no longer says the read's outcome is unknown.
- Updated dependencies [a1cef07]
- Updated dependencies [23e3171]
- Updated dependencies [aa9d3c8]
  - @cotal-ai/core@0.163.5
  - @cotal-ai/workspace@0.163.5

## 0.163.4

### Patch Changes

- Updated dependencies [9222e04]
- Updated dependencies [6903567]
- Updated dependencies [7ca7580]
- Updated dependencies [a8775ea]
  - @cotal-ai/core@0.163.4
  - @cotal-ai/workspace@0.163.4

## 0.163.3

### Patch Changes

- Updated dependencies [cc11f40]
  - @cotal-ai/core@0.163.3
  - @cotal-ai/workspace@0.163.3

## 0.163.2

### Patch Changes

- Updated dependencies [4e65a2a]
- Updated dependencies [5712551]
- Updated dependencies [7c965d7]
- Updated dependencies [7c11c40]
  - @cotal-ai/workspace@0.163.2
  - @cotal-ai/core@0.163.2

## 0.163.1

### Patch Changes

- @cotal-ai/core@0.163.1
  - @cotal-ai/workspace@0.163.1

## 0.163.0

### Patch Changes

- Updated dependencies [ef6651a]
- Updated dependencies [f8801fc]
- Updated dependencies [94985e3]
  - @cotal-ai/workspace@0.163.0
  - @cotal-ai/core@0.163.0

## 0.162.0

### Patch Changes

- Updated dependencies [21f573f]
- Updated dependencies [03b2e19]
- Updated dependencies [74e192c]
- Updated dependencies [55a5cc8]
  - @cotal-ai/core@0.162.0
  - @cotal-ai/workspace@0.162.0

## 0.161.1

### Patch Changes

- Updated dependencies [fa2aece]
  - @cotal-ai/core@0.161.1
  - @cotal-ai/workspace@0.161.1

## 0.161.0

### Patch Changes

- @cotal-ai/core@0.161.0
  - @cotal-ai/workspace@0.161.0

## 0.160.8

### Patch Changes

- Updated dependencies [c7c509c]
  - @cotal-ai/core@0.160.8
  - @cotal-ai/workspace@0.160.8

## 0.160.7

### Patch Changes

- Updated dependencies [c0f7b08]
  - @cotal-ai/workspace@0.160.7
  - @cotal-ai/core@0.160.7

## 0.160.6

### Patch Changes

- @cotal-ai/core@0.160.6
  - @cotal-ai/workspace@0.160.6

## 0.160.5

### Patch Changes

- @cotal-ai/core@0.160.5
  - @cotal-ai/workspace@0.160.5

## 0.160.4

### Patch Changes

- @cotal-ai/core@0.160.4
  - @cotal-ai/workspace@0.160.4

## 0.160.3

### Patch Changes

- 0cbf6e4: Connection teardown no longer hangs when the broker closes a connection during its drain.
  Use the shared `drainAndClose` helper to end the drain wait on terminal closure or a short grace period, then close the connection.
- 94313d0: Keep recovery commands copyable in narrow terminals and command help examples concise.
  
  Mark embedded commands as code spans in daemon diagnostics, update notices, and operator guidance so the terminal renderer keeps each command together.
- Updated dependencies [0cbf6e4]
- Updated dependencies [94313d0]
  - @cotal-ai/core@0.160.3
  - @cotal-ai/workspace@0.160.3

## 0.160.2

### Patch Changes

- @cotal-ai/core@0.160.2
  - @cotal-ai/workspace@0.160.2

## 0.160.1

### Patch Changes

- @cotal-ai/core@0.160.1
  - @cotal-ai/workspace@0.160.1

## 0.160.0

### Patch Changes

- Updated dependencies [27135c6]
- Updated dependencies [409fbe8]
  - @cotal-ai/workspace@0.160.0
  - @cotal-ai/core@0.160.0

## 0.159.1

### Patch Changes

- Updated dependencies [c43b597]
  - @cotal-ai/workspace@0.159.1
  - @cotal-ai/core@0.159.1

## 0.159.0

### Patch Changes

- Updated dependencies [b6abf6c]
  - @cotal-ai/core@0.159.0
  - @cotal-ai/workspace@0.159.0

## 0.158.1

### Patch Changes

- Updated dependencies [884b619]
  - @cotal-ai/core@0.158.1
  - @cotal-ai/workspace@0.158.1

## 0.158.0

### Patch Changes

- Updated dependencies [8962134]
- Updated dependencies [f7f5cc6]
  - @cotal-ai/workspace@0.158.0
  - @cotal-ai/core@0.158.0

## 0.157.9

### Patch Changes

- @cotal-ai/core@0.157.9
  - @cotal-ai/workspace@0.157.9

## 0.157.8

### Patch Changes

- @cotal-ai/core@0.157.8
  - @cotal-ai/workspace@0.157.8

## 0.157.7

### Patch Changes

- @cotal-ai/core@0.157.7
  - @cotal-ai/workspace@0.157.7

## 0.157.6

### Patch Changes

- Updated dependencies [4ad09f7]
- Updated dependencies [ca6f40b]
  - @cotal-ai/core@0.157.6
  - @cotal-ai/workspace@0.157.6

## 0.157.5

### Patch Changes

- a722365: Enable unused-local checks in the shared TypeScript configuration and remove unused imports and declarations from source and smoke tests. Preserve initialization, validation and build-time inbox compatibility checks.
- Updated dependencies [a722365]
  - @cotal-ai/core@0.157.5
  - @cotal-ai/workspace@0.157.5

## 0.157.4

### Patch Changes

- @cotal-ai/core@0.157.4
  - @cotal-ai/workspace@0.157.4

## 0.157.3

### Patch Changes

- @cotal-ai/core@0.157.3
  - @cotal-ai/workspace@0.157.3

## 0.157.2

### Patch Changes

- @cotal-ai/core@0.157.2
  - @cotal-ai/workspace@0.157.2

## 0.157.1

### Patch Changes

- @cotal-ai/core@0.157.1
  - @cotal-ai/workspace@0.157.1

## 0.157.0

### Patch Changes

- Updated dependencies [df601ae]
- Updated dependencies [3bd9391]
  - @cotal-ai/core@0.157.0
  - @cotal-ai/workspace@0.157.0

## 0.156.0

### Patch Changes

- Updated dependencies [24bf62a]
- Updated dependencies [80b1c38]
- Updated dependencies [f167bea]
- Updated dependencies [ccc9d7e]
  - @cotal-ai/core@0.156.0
  - @cotal-ai/workspace@0.156.0

## 0.155.2

### Patch Changes

- @cotal-ai/core@0.155.2
  - @cotal-ai/workspace@0.155.2

## 0.155.1

### Patch Changes

- Updated dependencies [435b339]
- Updated dependencies [c43bcd9]
  - @cotal-ai/workspace@0.155.1
  - @cotal-ai/core@0.155.1

## 0.155.0

### Patch Changes

- Updated dependencies [fb752e3]
- Updated dependencies [b0bfafa]
- Updated dependencies [43cbaa0]
  - @cotal-ai/core@0.155.0
  - @cotal-ai/workspace@0.155.0

## 0.154.0

### Patch Changes

- Updated dependencies [71dbfad]
- Updated dependencies [ed8962e]
- Updated dependencies [27c1356]
- Updated dependencies [f579412]
- Updated dependencies [05bb3d3]
- Updated dependencies [f45357d]
  - @cotal-ai/core@0.154.0
  - @cotal-ai/workspace@0.154.0

## 0.153.1

### Patch Changes

- @cotal-ai/core@0.153.1
  - @cotal-ai/workspace@0.153.1

## 0.153.0

### Minor Changes

- 3646835: Return one JSON receipt from `cotal deliver pending --json`, including candidate IDs and not-found refusals.
  The retained spelling uses the `cotal pending` reader, its bounded limits and its exit codes.
  Read facts and candidates from `result` instead of the old first-line object and trailing text.
  Plain output is unchanged.
  Inspection skips connector installation, and parser refusals remain structured when value-taking
  options precede the pending mode. Receipts consistently name the invoked command.

### Patch Changes

- b4eba66: Offline registered spaces now name `cotal space forget` as the command to unregister them.
  The connection refusal and delivery daemon no longer suggest the hidden legacy `cotal meshes rm` command.
  Discovered spaces instead name removal from the provider's catalog followed by `cotal sync`, since their registrations cannot be forgotten locally.
- Updated dependencies [b4eba66]
- Updated dependencies [8d15e70]
- Updated dependencies [7aaa5bf]
- Updated dependencies [9bdc7f4]
  - @cotal-ai/workspace@0.153.0
  - @cotal-ai/core@0.153.0

## 0.152.0

### Patch Changes

- Updated dependencies [4bd669c]
- Updated dependencies [1f4700a]
- Updated dependencies [1fec76f]
  - @cotal-ai/core@0.152.0
  - @cotal-ai/workspace@0.152.0

## 0.151.3

### Patch Changes

- Updated dependencies [6b64880]
- Updated dependencies [35ddf95]
- Updated dependencies [15b04d7]
- Updated dependencies [97e0466]
  - @cotal-ai/workspace@0.151.3
  - @cotal-ai/core@0.151.3

## 0.151.2

### Patch Changes

- 9d727ad: `cotal pending <agent>` now exits 0 when its bounded candidate read finishes and the temporary reader is deleted.
  
  The read uses one of the admin credential's own history readers and deletes only the reader it created. A reader already under one of those names is left in place, and a read that cannot find a free name stays partial. A fetch that returns fewer messages than it requested, including one that expires, also stays partial.
- Updated dependencies [0adb23c]
  - @cotal-ai/workspace@0.151.2
  - @cotal-ai/core@0.151.2

## 0.151.1

### Patch Changes

- Updated dependencies [dd3d984]
- Updated dependencies [f84069e]
  - @cotal-ai/workspace@0.151.1
  - @cotal-ai/core@0.151.1

## 0.151.0

### Patch Changes

- a50683c: A space created before live eviction gets its missing connection evictor the next time the delivery daemon starts, so a despawned seat's name is released without rotating the system account. The daemon mints it only on a root that hosts one space and retained its system-account signing seed, beside an observer that same system account signed; anywhere else, a root hosting several spaces included, the heal does nothing and the daemon starts as before. An evictor that is already present is left untouched.
- 7350dcc: The multi-space delivery host (`cotal deliver --spaces`) is now the one process on a broker that kicks a live connection. When a space on its root retained the system-account signing seed, every lane evicts through the host's kick authority: the lane scans its own account, the host checks each connection against its own complete census of that account, mints a kick-only user that lives five minutes, kicks, and keeps no `$SYS` connection open between kicks. A lane opens no `connection-evictor` credential, so a space created before live eviction on a multi-space broker completes its eviction barrier without a system-account rotation, and no per-space process holds the broker-wide KICK. The host says which posture it runs at start. A single-space daemon is unchanged. Core exports the pieces the host uses: `KickTarget`, `kickConnection`, `accountHoldsConnection`, and a `kick` function the eviction sweep can delegate to.
- Updated dependencies [c986cc1]
- Updated dependencies [dacb515]
- Updated dependencies [143a69e]
- Updated dependencies [38f5bb2]
- Updated dependencies [7350dcc]
- Updated dependencies [e7cb990]
- Updated dependencies [6661f53]
  - @cotal-ai/core@0.151.0
  - @cotal-ai/workspace@0.151.0

## 0.150.0

### Patch Changes

- Updated dependencies [8e2ba65]
  - @cotal-ai/core@0.150.0
  - @cotal-ai/workspace@0.150.0

## 0.149.0

### Patch Changes

- Updated dependencies [7068f2b]
- Updated dependencies [2d497ad]
- Updated dependencies [441ed3b]
- Updated dependencies [dd76ef4]
  - @cotal-ai/core@0.149.0
  - @cotal-ai/workspace@0.149.0

## 0.148.2

### Patch Changes

- @cotal-ai/core@0.148.2
  - @cotal-ai/workspace@0.148.2

## 0.148.1

### Patch Changes

- @cotal-ai/core@0.148.1
  - @cotal-ai/workspace@0.148.1

## 0.148.0

### Patch Changes

- Updated dependencies [c8cf718]
  - @cotal-ai/core@0.148.0
  - @cotal-ai/workspace@0.148.0

## 0.147.8

### Patch Changes

- @cotal-ai/core@0.147.8
  - @cotal-ai/workspace@0.147.8

## 0.147.7

### Patch Changes

- @cotal-ai/core@0.147.7
  - @cotal-ai/workspace@0.147.7

## 0.147.6

### Patch Changes

- @cotal-ai/core@0.147.6
  - @cotal-ai/workspace@0.147.6

## 0.147.5

### Patch Changes

- @cotal-ai/core@0.147.5
  - @cotal-ai/workspace@0.147.5

## 0.147.4

### Patch Changes

- Updated dependencies [49e8694]
  - @cotal-ai/core@0.147.4
  - @cotal-ai/workspace@0.147.4

## 0.147.3

### Patch Changes

- @cotal-ai/core@0.147.3
  - @cotal-ai/workspace@0.147.3

## 0.147.2

### Patch Changes

- Updated dependencies [30d8538]
  - @cotal-ai/core@0.147.2
  - @cotal-ai/workspace@0.147.2

## 0.147.1

### Patch Changes

- @cotal-ai/core@0.147.1
  - @cotal-ai/workspace@0.147.1

## 0.147.0

### Patch Changes

- Updated dependencies [b8b0ff4]
  - @cotal-ai/core@0.147.0
  - @cotal-ai/workspace@0.147.0

## 0.146.0

### Patch Changes

- Updated dependencies [d312807]
- Updated dependencies [4536cfe]
- Updated dependencies [6cd9b65]
- Updated dependencies [e3cfcdb]
  - @cotal-ai/workspace@0.146.0
  - @cotal-ai/core@0.146.0

## 0.145.1

### Patch Changes

- @cotal-ai/core@0.145.1
  - @cotal-ai/workspace@0.145.1

## 0.145.0

### Patch Changes

- Updated dependencies [d7b0be0]
  - @cotal-ai/core@0.145.0
  - @cotal-ai/workspace@0.145.0

## 0.144.0

### Patch Changes

- @cotal-ai/core@0.144.0
  - @cotal-ai/workspace@0.144.0

## 0.143.0

### Patch Changes

- Updated dependencies [3651b42]
  - @cotal-ai/core@0.143.0
  - @cotal-ai/workspace@0.143.0

## 0.142.0

### Patch Changes

- Updated dependencies [3ad82f7]
- Updated dependencies [e16b8d9]
- Updated dependencies [32f93ed]
  - @cotal-ai/workspace@0.142.0
  - @cotal-ai/core@0.142.0

## 0.141.11

### Patch Changes

- d389b22: A pause-plane deadline is recognized by the NATS client's TimeoutError class, so an error that only carries that name is no longer retried and then failed as a late reply.
- Updated dependencies [d389b22]
- Updated dependencies [28b2628]
  - @cotal-ai/core@0.141.11
  - @cotal-ai/workspace@0.141.11

## 0.141.10

### Patch Changes

- Updated dependencies [392b738]
  - @cotal-ai/workspace@0.141.10
  - @cotal-ai/core@0.141.10

## 0.141.9

### Patch Changes

- Updated dependencies [8d5f0d5]
- Updated dependencies [f6ec096]
  - @cotal-ai/core@0.141.9
  - @cotal-ai/workspace@0.141.9

## 0.141.8

### Patch Changes

- Updated dependencies [29b229c]
  - @cotal-ai/core@0.141.8
  - @cotal-ai/workspace@0.141.8

## 0.141.7

### Patch Changes

- @cotal-ai/core@0.141.7
  - @cotal-ai/workspace@0.141.7

## 0.141.6

### Patch Changes

- @cotal-ai/core@0.141.6
  - @cotal-ai/workspace@0.141.6

## 0.141.5

### Patch Changes

- e527ea8: Remove the unused probe-credit method and unbounded getter from the delivery loop-lag meter. Keep tick-only wall-clock interval accounting and its comparison bound unchanged, with updated comments and regression coverage.
- @cotal-ai/core@0.141.5
  - @cotal-ai/workspace@0.141.5

## 0.141.4

### Patch Changes

- Updated dependencies [d53d362]
  - @cotal-ai/workspace@0.141.4
  - @cotal-ai/core@0.141.4

## 0.141.3

### Patch Changes

- Updated dependencies [a77ee62]
  - @cotal-ai/core@0.141.3
  - @cotal-ai/workspace@0.141.3

## 0.141.2

### Patch Changes

- @cotal-ai/core@0.141.2
  - @cotal-ai/workspace@0.141.2

## 0.141.1

### Patch Changes

- @cotal-ai/core@0.141.1
  - @cotal-ai/workspace@0.141.1

## 0.141.0

### Patch Changes

- Updated dependencies [bacabd0]
  - @cotal-ai/core@0.141.0
  - @cotal-ai/workspace@0.141.0

## 0.140.8

### Patch Changes

- Updated dependencies [e477c34]
  - @cotal-ai/core@0.140.8
  - @cotal-ai/workspace@0.140.8

## 0.140.7

### Patch Changes

- Updated dependencies [ee13146]
  - @cotal-ai/core@0.140.7
  - @cotal-ai/workspace@0.140.7

## 0.140.6

### Patch Changes

- Updated dependencies [b415c78]
  - @cotal-ai/core@0.140.6
  - @cotal-ai/workspace@0.140.6

## 0.140.5

### Patch Changes

- Updated dependencies [bcdf7b6]
  - @cotal-ai/core@0.140.5
  - @cotal-ai/workspace@0.140.5

## 0.140.4

### Patch Changes

- Updated dependencies [293f937]
  - @cotal-ai/core@0.140.4
  - @cotal-ai/workspace@0.140.4

## 0.140.3

### Patch Changes

- 9cdbfc7: The delivery daemon's transport health names its 250 ms tick period once and passes it to both the timer and the loop-lag meter that timer ticks. The two used to be separate literals, and changing one alone would charge every on-time firing as scheduler lag and move the broker-gone decision. The meter is now built only when the timer is armed, and a credential adoption no longer resets a meter that the next arming replaces. Behavior is unchanged.
- @cotal-ai/core@0.140.3
  - @cotal-ai/workspace@0.140.3

## 0.140.2

### Patch Changes

- @cotal-ai/core@0.140.2
  - @cotal-ai/workspace@0.140.2

## 0.140.1

### Patch Changes

- @cotal-ai/core@0.140.1
  - @cotal-ai/workspace@0.140.1

## 0.140.0

### Patch Changes

- Updated dependencies [485bbfe]
- Updated dependencies [4da6cf5]
  - @cotal-ai/core@0.140.0
  - @cotal-ai/workspace@0.140.0

## 0.139.1

### Patch Changes

- Updated dependencies [644f6eb]
  - @cotal-ai/core@0.139.1
  - @cotal-ai/workspace@0.139.1

## 0.139.0

### Patch Changes

- Updated dependencies [c3d4af4]
  - @cotal-ai/core@0.139.0
  - @cotal-ai/workspace@0.139.0

## 0.138.2

### Patch Changes

- Updated dependencies [a2fba68]
  - @cotal-ai/workspace@0.138.2
  - @cotal-ai/core@0.138.2

## 0.138.1

### Patch Changes

- @cotal-ai/core@0.138.1
  - @cotal-ai/workspace@0.138.1

## 0.138.0

### Patch Changes

- Updated dependencies [534382c]
- Updated dependencies [85f288b]
- Updated dependencies [3473992]
- Updated dependencies [789c904]
  - @cotal-ai/core@0.138.0
  - @cotal-ai/workspace@0.138.0

## 0.137.0

### Patch Changes

- @cotal-ai/core@0.137.0
  - @cotal-ai/workspace@0.137.0

## 0.136.8

### Patch Changes

- @cotal-ai/core@0.136.8
  - @cotal-ai/workspace@0.136.8

## 0.136.7

### Patch Changes

- @cotal-ai/core@0.136.7
  - @cotal-ai/workspace@0.136.7

## 0.136.6

### Patch Changes

- @cotal-ai/core@0.136.6
  - @cotal-ai/workspace@0.136.6

## 0.136.5

### Patch Changes

- Updated dependencies [e8003ed]
  - @cotal-ai/core@0.136.5
  - @cotal-ai/workspace@0.136.5

## 0.136.4

### Patch Changes

- @cotal-ai/core@0.136.4
  - @cotal-ai/workspace@0.136.4

## 0.136.3

### Patch Changes

- @cotal-ai/core@0.136.3
  - @cotal-ai/workspace@0.136.3

## 0.136.2

### Patch Changes

- @cotal-ai/core@0.136.2
  - @cotal-ai/workspace@0.136.2

## 0.136.1

### Patch Changes

- @cotal-ai/core@0.136.1
  - @cotal-ai/workspace@0.136.1

## 0.136.0

### Patch Changes

- Updated dependencies [f5251ae]
  - @cotal-ai/core@0.136.0
  - @cotal-ai/workspace@0.136.0

## 0.135.21

### Patch Changes

- Updated dependencies [a259571]
  - @cotal-ai/core@0.135.21
  - @cotal-ai/workspace@0.135.21

## 0.135.20

### Patch Changes

- @cotal-ai/core@0.135.20
  - @cotal-ai/workspace@0.135.20

## 0.135.19

### Patch Changes

- @cotal-ai/core@0.135.19
  - @cotal-ai/workspace@0.135.19

## 0.135.18

### Patch Changes

- @cotal-ai/core@0.135.18
  - @cotal-ai/workspace@0.135.18

## 0.135.17

### Patch Changes

- Updated dependencies [55e8d0b]
  - @cotal-ai/workspace@0.135.17
  - @cotal-ai/core@0.135.17

## 0.135.16

### Patch Changes

- @cotal-ai/core@0.135.16
  - @cotal-ai/workspace@0.135.16

## 0.135.15

### Patch Changes

- @cotal-ai/core@0.135.15
  - @cotal-ai/workspace@0.135.15

## 0.135.14

### Patch Changes

- @cotal-ai/core@0.135.14
  - @cotal-ai/workspace@0.135.14

## 0.135.13

### Patch Changes

- @cotal-ai/core@0.135.13
  - @cotal-ai/workspace@0.135.13

## 0.135.12

### Patch Changes

- @cotal-ai/core@0.135.12
  - @cotal-ai/workspace@0.135.12

## 0.135.11

### Patch Changes

- @cotal-ai/core@0.135.11
  - @cotal-ai/workspace@0.135.11

## 0.135.10

### Patch Changes

- Updated dependencies [985dbc5]
  - @cotal-ai/core@0.135.10
  - @cotal-ai/workspace@0.135.10

## 0.135.9

### Patch Changes

- @cotal-ai/core@0.135.9
  - @cotal-ai/workspace@0.135.9

## 0.135.8

### Patch Changes

- Updated dependencies [0c09e47]
  - @cotal-ai/core@0.135.8
  - @cotal-ai/workspace@0.135.8

## 0.135.7

### Patch Changes

- Updated dependencies [bb263b1]
  - @cotal-ai/core@0.135.7
  - @cotal-ai/workspace@0.135.7

## 0.135.6

### Patch Changes

- Updated dependencies [65311dd]
  - @cotal-ai/core@0.135.6
  - @cotal-ai/workspace@0.135.6

## 0.135.5

### Patch Changes

- @cotal-ai/core@0.135.5
  - @cotal-ai/workspace@0.135.5

## 0.135.4

### Patch Changes

- @cotal-ai/core@0.135.4
  - @cotal-ai/workspace@0.135.4

## 0.135.3

### Patch Changes

- @cotal-ai/core@0.135.3
  - @cotal-ai/workspace@0.135.3

## 0.135.2

### Patch Changes

- @cotal-ai/core@0.135.2
  - @cotal-ai/workspace@0.135.2

## 0.135.1

### Patch Changes

- Updated dependencies [b3b4bf1]
  - @cotal-ai/workspace@0.135.1
  - @cotal-ai/core@0.135.1

## 0.135.0

### Patch Changes

- Updated dependencies [a35249d]
- Updated dependencies [21f937e]
- Updated dependencies [67e439b]
- Updated dependencies [e56dc31]
- Updated dependencies [1d8d6c5]
- Updated dependencies [a1e7bc6]
- Updated dependencies [b1462d3]
- Updated dependencies [e7fbeb8]
  - @cotal-ai/core@0.135.0
  - @cotal-ai/workspace@0.135.0

## 0.134.0

### Patch Changes

- Updated dependencies [4ee7ede]
- Updated dependencies [86de17e]
- Updated dependencies [4272b2e]
  - @cotal-ai/core@0.134.0
  - @cotal-ai/workspace@0.134.0

## 0.133.13

### Patch Changes

- Updated dependencies [c21c940]
- Updated dependencies [6fcac9f]
- Updated dependencies [ddd3253]
- Updated dependencies [331f050]
  - @cotal-ai/workspace@0.133.13
  - @cotal-ai/core@0.133.13

## 0.133.12

### Patch Changes

- 13499c0: Support authored MDX documentation in the release bundle. Preserve complete Markdown for offline `cotal_docs` page reads and search. Resolve exported documentation links, including MDX paths and heading references. Expand HTTP references to cover dashboard metadata and deletion, host-only auth, the manager console and feedback intake.
- 13499c0: Rewrite the Messaging concepts as direct MDX and move detailed endpoint and daemon contracts into focused references. Preserve complete Markdown in offline documentation and update source links and documentation checks for the renamed pages.
- Updated dependencies [13499c0]
  - @cotal-ai/core@0.133.12
  - @cotal-ai/workspace@0.133.12

## 0.133.11

### Patch Changes

- @cotal-ai/core@0.133.11
  - @cotal-ai/workspace@0.133.11

## 0.133.10

### Patch Changes

- @cotal-ai/core@0.133.10
  - @cotal-ai/workspace@0.133.10

## 0.133.9

### Patch Changes

- Updated dependencies [2c9a28d]
  - @cotal-ai/core@0.133.9
  - @cotal-ai/workspace@0.133.9

## 0.133.8

### Patch Changes

- @cotal-ai/core@0.133.8
  - @cotal-ai/workspace@0.133.8

## 0.133.7

### Patch Changes

- Updated dependencies [dd729aa]
- Updated dependencies [55a7597]
  - @cotal-ai/core@0.133.7
  - @cotal-ai/workspace@0.133.7

## 0.133.6

### Patch Changes

- @cotal-ai/core@0.133.6
  - @cotal-ai/workspace@0.133.6

## 0.133.5

### Patch Changes

- b7053ec: The delivery daemon gives its shard back through one release step on every exit path, and a held context's lost lease stops through the same step as its lost broker connection. Behavior is unchanged.
- Updated dependencies [9dd94c6]
  - @cotal-ai/core@0.133.5
  - @cotal-ai/workspace@0.133.5

## 0.133.4

### Patch Changes

- Updated dependencies [4b483de]
  - @cotal-ai/core@0.133.4
  - @cotal-ai/workspace@0.133.4

## 0.133.3

### Patch Changes

- Updated dependencies [22bf7bf]
  - @cotal-ai/workspace@0.133.3
  - @cotal-ai/core@0.133.3

## 0.133.2

### Patch Changes

- Updated dependencies [3f005b8]
- Updated dependencies [6ba609a]
  - @cotal-ai/core@0.133.2
  - @cotal-ai/workspace@0.133.2

## 0.133.1

### Patch Changes

- Updated dependencies [ee1b7d4]
- Updated dependencies [a8f140c]
- Updated dependencies [b786ccd]
  - @cotal-ai/core@0.133.1
  - @cotal-ai/workspace@0.133.1

## 0.133.0

### Patch Changes

- @cotal-ai/core@0.133.0
  - @cotal-ai/workspace@0.133.0

## 0.132.7

### Patch Changes

- Updated dependencies [ad4a37e]
  - @cotal-ai/core@0.132.7
  - @cotal-ai/workspace@0.132.7

## 0.132.6

### Patch Changes

- @cotal-ai/core@0.132.6
  - @cotal-ai/workspace@0.132.6

## 0.132.5

### Patch Changes

- @cotal-ai/core@0.132.5
  - @cotal-ai/workspace@0.132.5

## 0.132.4

### Patch Changes

- Updated dependencies [c0e9b6f]
  - @cotal-ai/workspace@0.132.4
  - @cotal-ai/core@0.132.4

## 0.132.3

### Patch Changes

- Updated dependencies [35eb67a]
  - @cotal-ai/core@0.132.3
  - @cotal-ai/workspace@0.132.3

## 0.132.2

### Patch Changes

- Updated dependencies [ebabb1e]
- Updated dependencies [6e0f8d1]
  - @cotal-ai/core@0.132.2
  - @cotal-ai/workspace@0.132.2

## 0.132.1

### Patch Changes

- @cotal-ai/core@0.132.1
  - @cotal-ai/workspace@0.132.1

## 0.132.0

### Patch Changes

- Updated dependencies [5b197c0]
- Updated dependencies [7613605]
- Updated dependencies [2f0e7c8]
  - @cotal-ai/workspace@0.132.0
  - @cotal-ai/core@0.132.0

## 0.131.6

### Patch Changes

- @cotal-ai/core@0.131.6
  - @cotal-ai/workspace@0.131.6

## 0.131.5

### Patch Changes

- Updated dependencies [e78de30]
  - @cotal-ai/core@0.131.5
  - @cotal-ai/workspace@0.131.5

## 0.131.4

### Patch Changes

- @cotal-ai/core@0.131.4
  - @cotal-ai/workspace@0.131.4

## 0.131.3

### Patch Changes

- @cotal-ai/core@0.131.3
  - @cotal-ai/workspace@0.131.3

## 0.131.2

### Patch Changes

- 48f1646: Name each `cotal pending` candidate's `from` by the sender principal in its stored message subject, which the broker binds to the sender's credential, in both JSON and plain output. The sender ID written inside the message no longer appears there. A candidate whose subject cannot be parsed is withheld as unreadable.
- @cotal-ai/core@0.131.2
  - @cotal-ai/workspace@0.131.2

## 0.131.1

### Patch Changes

- ec53685: Name the sender principal from the stored subject in plain-text `deliver pending` candidate lines, and print the sender's own name and role after it as a sanitized label. The legacy JSON output is unchanged.
- @cotal-ai/core@0.131.1
  - @cotal-ai/workspace@0.131.1

## 0.131.0

### Patch Changes

- Updated dependencies [f7c2c28]
- Updated dependencies [0e65b6f]
- Updated dependencies [daff420]
  - @cotal-ai/core@0.131.0
  - @cotal-ai/workspace@0.131.0

## 0.130.2

### Patch Changes

- @cotal-ai/core@0.130.2
  - @cotal-ai/workspace@0.130.2

## 0.130.1

### Patch Changes

- @cotal-ai/core@0.130.1
  - @cotal-ai/workspace@0.130.1

## 0.130.0

### Patch Changes

- Updated dependencies [025d175]
- Updated dependencies [27250e3]
  - @cotal-ai/core@0.130.0
  - @cotal-ai/workspace@0.130.0

## 0.129.9

### Patch Changes

- Updated dependencies [1a59b0a]
- Updated dependencies [b94f83a]
  - @cotal-ai/core@0.129.9
  - @cotal-ai/workspace@0.129.9

## 0.129.8

### Patch Changes

- Updated dependencies [43b7cb9]
  - @cotal-ai/workspace@0.129.8
  - @cotal-ai/core@0.129.8

## 0.129.7

### Patch Changes

- Updated dependencies [853005f]
  - @cotal-ai/workspace@0.129.7
  - @cotal-ai/core@0.129.7

## 0.129.6

### Patch Changes

- @cotal-ai/core@0.129.6
  - @cotal-ai/workspace@0.129.6

## 0.129.5

### Patch Changes

- @cotal-ai/core@0.129.5
  - @cotal-ai/workspace@0.129.5

## 0.129.4

### Patch Changes

- @cotal-ai/core@0.129.4
  - @cotal-ai/workspace@0.129.4

## 0.129.3

### Patch Changes

- Updated dependencies [c6ddccc]
- Updated dependencies [565f465]
  - @cotal-ai/core@0.129.3
  - @cotal-ai/workspace@0.129.3

## 0.129.2

### Patch Changes

- @cotal-ai/core@0.129.2
  - @cotal-ai/workspace@0.129.2

## 0.129.1

### Patch Changes

- @cotal-ai/core@0.129.1
  - @cotal-ai/workspace@0.129.1

## 0.129.0

### Patch Changes

- Updated dependencies [de421cd]
  - @cotal-ai/workspace@0.129.0
  - @cotal-ai/core@0.129.0

## 0.128.7

### Patch Changes

- @cotal-ai/core@0.128.7
  - @cotal-ai/workspace@0.128.7

## 0.128.6

### Patch Changes

- @cotal-ai/core@0.128.6
  - @cotal-ai/workspace@0.128.6

## 0.128.5

### Patch Changes

- Updated dependencies [1c86343]
  - @cotal-ai/core@0.128.5
  - @cotal-ai/workspace@0.128.5

## 0.128.4

### Patch Changes

- Updated dependencies [4bfbede]
  - @cotal-ai/core@0.128.4
  - @cotal-ai/workspace@0.128.4

## 0.128.3

### Patch Changes

- 76fcf89: Bound concurrent multi-space lane startup to four opens, preserving connection budgets and reading the current manifest before each batch. Report queued lanes separately from retries and overdue opens.
- Updated dependencies [76fcf89]
  - @cotal-ai/workspace@0.128.3
  - @cotal-ai/core@0.128.3

## 0.128.2

### Patch Changes

- @cotal-ai/core@0.128.2
  - @cotal-ai/workspace@0.128.2

## 0.128.1

### Patch Changes

- Updated dependencies [20a5c96]
- Updated dependencies [985519f]
  - @cotal-ai/core@0.128.1
  - @cotal-ai/workspace@0.128.1

## 0.128.0

### Patch Changes

- Updated dependencies [1f8bfe5]
  - @cotal-ai/workspace@0.128.0
  - @cotal-ai/core@0.128.0

## 0.127.5

### Patch Changes

- @cotal-ai/core@0.127.5
  - @cotal-ai/workspace@0.127.5

## 0.127.4

### Patch Changes

- Updated dependencies [9dc9bc4]
  - @cotal-ai/workspace@0.127.4
  - @cotal-ai/core@0.127.4

## 0.127.3

### Patch Changes

- 5ad71cb: Remove the 64 MiB reservation from each space's membership store, bound values per agent, reconcile legacy stores, and drop the CLI file-store floor.
- Updated dependencies [5ad71cb]
  - @cotal-ai/core@0.127.3
  - @cotal-ai/workspace@0.127.3

## 0.127.2

### Patch Changes

- @cotal-ai/core@0.127.2
  - @cotal-ai/workspace@0.127.2

## 0.127.1

### Patch Changes

- Updated dependencies [beade82]
  - @cotal-ai/core@0.127.1
  - @cotal-ai/workspace@0.127.1

## 0.127.0

### Patch Changes

- Updated dependencies [53fbd95]
  - @cotal-ai/core@0.127.0
  - @cotal-ai/workspace@0.127.0

## 0.126.3

### Patch Changes

- @cotal-ai/core@0.126.3
  - @cotal-ai/workspace@0.126.3

## 0.126.2

### Patch Changes

- Updated dependencies [566b08f]
  - @cotal-ai/workspace@0.126.2
  - @cotal-ai/core@0.126.2

## 0.126.1

### Patch Changes

- @cotal-ai/core@0.126.1
  - @cotal-ai/workspace@0.126.1

## 0.126.0

### Patch Changes

- Updated dependencies [6481f8b]
  - @cotal-ai/workspace@0.126.0
  - @cotal-ai/core@0.126.0

## 0.125.0

### Patch Changes

- Updated dependencies [b2413e2]
  - @cotal-ai/core@0.125.0
  - @cotal-ai/workspace@0.125.0

## 0.124.3

### Patch Changes

- @cotal-ai/core@0.124.3
  - @cotal-ai/workspace@0.124.3

## 0.124.2

### Patch Changes

- Updated dependencies [05eba85]
  - @cotal-ai/workspace@0.124.2
  - @cotal-ai/core@0.124.2

## 0.124.1

### Patch Changes

- @cotal-ai/core@0.124.1
  - @cotal-ai/workspace@0.124.1

## 0.124.0

### Patch Changes

- @cotal-ai/core@0.124.0
  - @cotal-ai/workspace@0.124.0

## 0.123.0

### Patch Changes

- @cotal-ai/core@0.123.0
  - @cotal-ai/workspace@0.123.0

## 0.122.0

### Patch Changes

- Updated dependencies [b318ddd]
  - @cotal-ai/core@0.122.0
  - @cotal-ai/workspace@0.122.0

## 0.121.7

### Patch Changes

- b06f3c8: A delivery daemon stopped while its connection redials, as it does moments after `cotal up -d` starts the manager and the daemon moves onto a renewed credential, now waits for the redial and gives its lease back. It used to exit with the row still on the broker, so `cotal down` refused and the next `up` waited out the 30s lease. `up -d` now reports a delivery daemon that was ready and then exited before the boot finished as a degraded control plane and exits 1, where it used to leave the daemon out of its line and exit 0. `cotal down` no longer reads a pidless lease row as a live daemon from one read: it waits until the row is written again, which refuses as before, or expires, as a row left by a daemon whose broker stalled past its broker-gone window does, and then goes on.
- Updated dependencies [05ecb0d]
- Updated dependencies [912de5d]
  - @cotal-ai/core@0.121.7
  - @cotal-ai/workspace@0.121.7

## 0.121.6

### Patch Changes

- @cotal-ai/core@0.121.6
  - @cotal-ai/workspace@0.121.6

## 0.121.5

### Patch Changes

- 459e998: The `deliver --spaces` ready line lists the spaces it serves in manifest order again. Since lanes began opening together, it listed them in the order their opens finished, which changed from run to run.
- @cotal-ai/core@0.121.5
  - @cotal-ai/workspace@0.121.5

## 0.121.4

### Patch Changes

- 429586a: A delivery daemon stopped with SIGTERM or SIGINT while its lease claim was still in flight now gives the lease back before it exits. The broker writes the lease row before the daemon reads the answer, and a signal in that moment ended the process with no handler, so the row claimed the shard for the 30-second lease TTL and the next daemon was refused with "a live lease already exists". The daemon now holds such a signal until the claim answers, then stops and releases the row as it does for a signal later in start-up.
- Updated dependencies [672725a]
  - @cotal-ai/workspace@0.121.4
  - @cotal-ai/core@0.121.4

## 0.121.3

### Patch Changes

- Updated dependencies [a90d7ba]
- Updated dependencies [fe38cbd]
- Updated dependencies [479895c]
- Updated dependencies [baf9576]
- Updated dependencies [6990d29]
- Updated dependencies [a77ac87]
- Updated dependencies [d189272]
  - @cotal-ai/workspace@0.121.3
  - @cotal-ai/core@0.121.3

## 0.121.2

### Patch Changes

- Updated dependencies [af4b631]
- Updated dependencies [3d07896]
- Updated dependencies [1446ee9]
- Updated dependencies [d98674a]
- Updated dependencies [f450bfe]
- Updated dependencies [ee93749]
  - @cotal-ai/core@0.121.2
  - @cotal-ai/workspace@0.121.2

## 0.121.1

### Patch Changes

- Updated dependencies [44ff795]
  - @cotal-ai/workspace@0.121.1
  - @cotal-ai/core@0.121.1

## 0.121.0

### Patch Changes

- Updated dependencies [5d01ea1]
  - @cotal-ai/core@0.121.0
  - @cotal-ai/workspace@0.121.0

## 0.120.2

### Patch Changes

- @cotal-ai/core@0.120.2
  - @cotal-ai/workspace@0.120.2

## 0.120.1

### Patch Changes

- @cotal-ai/core@0.120.1
  - @cotal-ai/workspace@0.120.1

## 0.120.0

### Patch Changes

- @cotal-ai/core@0.120.0
  - @cotal-ai/workspace@0.120.0

## 0.119.5

### Patch Changes

- Updated dependencies [8f7d6dd]
  - @cotal-ai/core@0.119.5
  - @cotal-ai/workspace@0.119.5

## 0.119.4

### Patch Changes

- ed5c23f: Remedies, hints and messages from `run`, `actor` and `auth`, `logout`, `supervise` and `manager`, `deliver`, `docs`, `daemon`, `linear`, the web dashboard, the console, the Claude Code connector, a run's checkpoint prompt and the endpoint issuance gate now name the commands they suggest in backticks, so a terminal keeps each one whole and `--json` carries the same text. They named them bare after other words, as in "list the recorded runs with cotal run", which split inside the command when the line wrapped.
- Updated dependencies [ed5c23f]
- Updated dependencies [ed5c23f]
  - @cotal-ai/workspace@0.119.4
  - @cotal-ai/core@0.119.4

## 0.119.3

### Patch Changes

- Updated dependencies [8866e1e]
  - @cotal-ai/core@0.119.3
  - @cotal-ai/workspace@0.119.3

## 0.119.2

### Patch Changes

- c7f80a1: Show the sender name and ID in plain-text `deliver pending` candidate lines while preserving the legacy JSON output.
- Updated dependencies [4c61283]
  - @cotal-ai/workspace@0.119.2
  - @cotal-ai/core@0.119.2

## 0.119.1

### Patch Changes

- Updated dependencies [7c52767]
- Updated dependencies [f57bc1f]
- Updated dependencies [9f32677]
- Updated dependencies [3431be6]
  - @cotal-ai/workspace@0.119.1
  - @cotal-ai/core@0.119.1

## 0.119.0

### Patch Changes

- Updated dependencies [ba731fe]
  - @cotal-ai/workspace@0.119.0
  - @cotal-ai/core@0.119.0

## 0.118.3

### Patch Changes

- @cotal-ai/core@0.118.3
  - @cotal-ai/workspace@0.118.3

## 0.118.2

### Patch Changes

- @cotal-ai/core@0.118.2
  - @cotal-ai/workspace@0.118.2

## 0.118.1

### Patch Changes

- @cotal-ai/core@0.118.1
  - @cotal-ai/workspace@0.118.1

## 0.118.0

### Patch Changes

- @cotal-ai/core@0.118.0
  - @cotal-ai/workspace@0.118.0

## 0.117.1

### Patch Changes

- @cotal-ai/core@0.117.1
  - @cotal-ai/workspace@0.117.1

## 0.117.0

### Patch Changes

- Updated dependencies [c93dded]
  - @cotal-ai/core@0.117.0
  - @cotal-ai/workspace@0.117.0

## 0.116.5

### Patch Changes

- Updated dependencies [e9edf03]
  - @cotal-ai/workspace@0.116.5
  - @cotal-ai/core@0.116.5

## 0.116.4

### Patch Changes

- Updated dependencies [afcfc54]
  - @cotal-ai/workspace@0.116.4
  - @cotal-ai/core@0.116.4

## 0.116.3

### Patch Changes

- Updated dependencies [ed72118]
- Updated dependencies [1819877]
  - @cotal-ai/workspace@0.116.3
  - @cotal-ai/core@0.116.3

## 0.116.2

### Patch Changes

- Updated dependencies [64add96]
  - @cotal-ai/workspace@0.116.2
  - @cotal-ai/core@0.116.2

## 0.116.1

### Patch Changes

- b175702: The delivery daemon's `close()` wakes the timer writer's retry backoff instead of waiting it out. A close that landed while the writer was sleeping between attempts used to wait for the rest of that backoff, up to five minutes, before the daemon finished stopping.
- Updated dependencies [31cb8e5]
- Updated dependencies [c6be6dd]
- Updated dependencies [331ea96]
- Updated dependencies [211c572]
- Updated dependencies [b695d8a]
- Updated dependencies [f561850]
  - @cotal-ai/core@0.116.1
  - @cotal-ai/workspace@0.116.1

## 0.116.0

### Patch Changes

- Updated dependencies [3c60b76]
- Updated dependencies [2e7cdfd]
- Updated dependencies [5b85487]
- Updated dependencies [ff23d2d]
- Updated dependencies [c19eaf9]
- Updated dependencies [c8072d6]
- Updated dependencies [726cd81]
- Updated dependencies [352ee27]
- Updated dependencies [cf3218f]
- Updated dependencies [81a6062]
- Updated dependencies [ff12daa]
- Updated dependencies [fee5f39]
- Updated dependencies [a8a49b7]
  - @cotal-ai/core@0.116.0
  - @cotal-ai/workspace@0.116.0

## 0.115.4

### Patch Changes

- 352d94d: A multi-space host (`auth-service --spaces`, `auth-service --callout-only --spaces`, `deliver --spaces`) opens its spaces' lanes together, and waits at most 30 s for any one of them: an open that hangs no longer holds back every later space in the manifest, the ready line, or the acknowledgment of a removal. The hung open keeps running and is not started again; its lane is taken when it settles, or closed if the space left the manifest or the host refused meanwhile. The ready line names such spaces as "still opening", apart from the ones being retried. The default startup refuses such a space at the deadline, as it refuses one that fails to open.
- Updated dependencies [352d94d]
  - @cotal-ai/workspace@0.115.4
  - @cotal-ai/core@0.115.4

## 0.115.3

### Patch Changes

- Updated dependencies [4e84742]
  - @cotal-ai/workspace@0.115.3
  - @cotal-ai/core@0.115.3

## 0.115.2

### Patch Changes

- Updated dependencies [fe37cb4]
  - @cotal-ai/core@0.115.2
  - @cotal-ai/workspace@0.115.2

## 0.115.1

### Patch Changes

- @cotal-ai/core@0.115.1
  - @cotal-ai/workspace@0.115.1

## 0.115.0

### Patch Changes

- @cotal-ai/core@0.115.0
  - @cotal-ai/workspace@0.115.0

## 0.114.1

### Patch Changes

- Updated dependencies [12f2b47]
  - @cotal-ai/workspace@0.114.1
  - @cotal-ai/core@0.114.1

## 0.114.0

### Patch Changes

- @cotal-ai/core@0.114.0
  - @cotal-ai/workspace@0.114.0

## 0.113.3

### Patch Changes

- Updated dependencies [d4a9361]
  - @cotal-ai/core@0.113.3
  - @cotal-ai/workspace@0.113.3

## 0.113.2

### Patch Changes

- Updated dependencies [09f2707]
  - @cotal-ai/workspace@0.113.2
  - @cotal-ai/core@0.113.2

## 0.113.1

### Patch Changes

- Updated dependencies [14c4333]
- Updated dependencies [51d8642]
  - @cotal-ai/core@0.113.1
  - @cotal-ai/workspace@0.113.1

## 0.113.0

### Patch Changes

- a9cd2f5: `cotal up --recreate-issued-stores <backup-dir>` lets a mesh that ran 0.110.x or earlier start on 0.111.0 and later. Those releases refuse a space's `KV_cotal_issued_<space>` and `KV_cotal_accepted_<space>` created before bounded retention, and the remedy they named, `nats stream backup` and `nats stream rm`, needed authority no stock credential holds. On the broker that start launches, before any issuer of the space runs, the flag backs up each store created before bounded retention into a new private directory in the layout `nats stream backup` writes (0700 directories, 0600 files, readable by `nats stream restore`). It checks every backup against its stream's message count and last sequence, deletes those stores only after every check passes, and the start then creates both again in the current shape. It touches no other stream. It refuses `USAGE_INVALID` for a backup directory that exists or has no parent and with `-f` or `--restore`, `LIFECYCLE_BLOCKED` while the stack runs, and `CONFLICT` when neither store predates bounded retention. It works on static-auth, user-auth and open spaces, legacy and controller-owned stacks alike.
  
  The step is core's `removeIssuedStoresBeforeRetention(nc, { space, backupDir, inboxPrefix })`, on a connection that holds the new one-shot `issued-store-recreate` profile (`mintCreds`, 30 minutes): `STREAM.INFO`, `STREAM.SNAPSHOT` and `STREAM.DELETE` on those two streams, its own inbox, and a one-use response permission per snapshot chunk. An embedder whose spaces `cotal up` does not start runs it per space with the space's issuers stopped. `cotal auth mint` still exposes only agent, observer and admin, and `teardown` keeps its scope.
  
  `cotal up` on such a store now refuses `CONFLICT` (exit 2) instead of reporting `OPERATION_UNKNOWN` (exit 3); the broker it started is stopped again either way. The store check throws `IssuedStoreBeforeRetentionError`, and its remedy, shared by every binder, names the flag. `docs/UPGRADING.md` gains the operator sections for 0.111.0 (with what a rollback can and cannot do) and for the two 0.112.0 changes to multi-space hosts.
  
  The `deliver --spaces` ready line no longer prints an empty list as `0 space(s): ;`; it reads `0 space(s); retrying <s>`.
- Updated dependencies [38fc031]
- Updated dependencies [c1ff7d8]
- Updated dependencies [29c67fe]
- Updated dependencies [a9cd2f5]
- Updated dependencies [41fb2de]
- Updated dependencies [f3460b3]
  - @cotal-ai/core@0.113.0
  - @cotal-ai/workspace@0.113.0

## 0.112.0

### Minor Changes

- e2dc37a: `cotal deliver --spaces` now starts with the spaces it can serve instead of refusing unless every space opens. It names each space it cannot serve with the reason, retries those every 5 seconds, and its ready line names the spaces it retries. One space's fault at a restart no longer keeps every other space's delivery down, nor the plane-claim liveness oracle each lane answers, which an auth service restarting after a crash needs. A space whose lease a single-space daemon still holds opens once that daemon stops. A manifest that does not read or parse whole still refuses startup.
  
  **Breaking:** a supervisor or script that relied on `deliver --spaces` exiting nonzero when one space could not open now sees the host start; read its ready line or its per-space lines for the spaces it retries.

### Patch Changes

- Updated dependencies [1924ecd]
  - @cotal-ai/workspace@0.112.0
  - @cotal-ai/core@0.112.0

## 0.111.1

### Patch Changes

- @cotal-ai/core@0.111.1
  - @cotal-ai/workspace@0.111.1

## 0.111.0

### Patch Changes

- Updated dependencies [d367269]
- Updated dependencies [b5b0960]
  - @cotal-ai/core@0.111.0
  - @cotal-ai/workspace@0.111.0

## 0.110.0

### Minor Changes

- 927e512: Serve several spaces from one delivery process. `cotal deliver --spaces <manifest> --server <url>` holds one delivery lane per space the manifest names, so a host runs one delivery process instead of one per space. A lane is the daemon `deliver --space` runs, held by the host: it reads its own space's credential from the root, dials on its own connections into that space's account, and holds its own lease, broker watchdog, timer writer and membership feed. One space losing the broker, its credential or its lease closes that lane alone, and the host reopens it every 5 seconds while it fails. A lane writes no pidfile, and its lines carry a `[<space>]` prefix.
  
  The host serves every space in the manifest or none, and names the space it could not serve. It rereads the manifest when it changes on disk, on `SIGHUP`, and on a backstop interval, opening or closing the difference; a manifest that does not read or parse whole is reported and the open lanes are kept. `--space` and `--spaces` are alternatives, `--spaces` requires `--server`, and `--creds`, `--dev-mint`, `--shard`, `--shards` and `deliver pending` refuse with it. `deliver --space` is unchanged. The `deliver` deprecation warning now says to keep `cotal deliver` for `--spaces`, which the `delivery` service preset has no form for.
  
  The manifest grammar and the reconcile loop move to `@cotal-ai/workspace` as `parseSpaceManifest` and `runSpaceHost`, and the auth callout host runs on them. Its behavior and lines are unchanged, except that a signalled callout host now closes its lanes at once rather than one after another, and closes the lanes it opened before refusing on a manifest directory it cannot watch.

### Patch Changes

- Updated dependencies [927e512]
  - @cotal-ai/workspace@0.110.0
  - @cotal-ai/core@0.110.0

## 0.109.25

### Patch Changes

- dbfc90b: Every command's help now shows its most common uses. `cotal <command> --help` puts an Examples section right after Usage and Shorthands, before Commands and Options, and each example is a command that works as written with a short note on what it does, such as `cotal spawn -d` to launch an agent through a manager and return. Every command and subcommand `cotal help` lists has one to three. An example's command is never wrapped; its note sits beside it, or under it on a narrow terminal. A command's `examples` entry is now `{ command, note }`; a bare string is still accepted and shows with no note. `cotal manager <verb> --help` shows the manager's own examples.
- Updated dependencies [dbfc90b]
  - @cotal-ai/core@0.109.25
  - @cotal-ai/workspace@0.109.25

## 0.109.24

### Patch Changes

- Updated dependencies [0bffcb0]
  - @cotal-ai/workspace@0.109.24
  - @cotal-ai/core@0.109.24

## 0.109.23

### Patch Changes

- @cotal-ai/core@0.109.23
  - @cotal-ai/workspace@0.109.23

## 0.109.22

### Patch Changes

- @cotal-ai/core@0.109.22
  - @cotal-ai/workspace@0.109.22

## 0.109.21

### Patch Changes

- @cotal-ai/core@0.109.21
  - @cotal-ai/workspace@0.109.21

## 0.109.20

### Patch Changes

- Updated dependencies [ffeaa32]
  - @cotal-ai/workspace@0.109.20
  - @cotal-ai/core@0.109.20

## 0.109.19

### Patch Changes

- @cotal-ai/core@0.109.19
  - @cotal-ai/workspace@0.109.19

## 0.109.18

### Patch Changes

- @cotal-ai/core@0.109.18
  - @cotal-ai/workspace@0.109.18

## 0.109.17

### Patch Changes

- Updated dependencies [dc382c0]
  - @cotal-ai/core@0.109.17
  - @cotal-ai/workspace@0.109.17

## 0.109.16

### Patch Changes

- @cotal-ai/core@0.109.16
  - @cotal-ai/workspace@0.109.16

## 0.109.15

### Patch Changes

- @cotal-ai/core@0.109.15
  - @cotal-ai/workspace@0.109.15

## 0.109.14

### Patch Changes

- Updated dependencies [60e6671]
  - @cotal-ai/core@0.109.14
  - @cotal-ai/workspace@0.109.14

## 0.109.13

### Patch Changes

- @cotal-ai/core@0.109.13
  - @cotal-ai/workspace@0.109.13

## 0.109.12

### Patch Changes

- @cotal-ai/core@0.109.12
  - @cotal-ai/workspace@0.109.12

## 0.109.11

### Patch Changes

- Updated dependencies [e85774c]
  - @cotal-ai/workspace@0.109.11
  - @cotal-ai/core@0.109.11

## 0.109.10

### Patch Changes

- Updated dependencies [e9f4793]
  - @cotal-ai/workspace@0.109.10
  - @cotal-ai/core@0.109.10

## 0.109.9

### Patch Changes

- Updated dependencies [841d980]
  - @cotal-ai/workspace@0.109.9
  - @cotal-ai/core@0.109.9

## 0.109.8

### Patch Changes

- Updated dependencies [36b0c06]
- Updated dependencies [c592eb8]
  - @cotal-ai/workspace@0.109.8
  - @cotal-ai/core@0.109.8

## 0.109.7

### Patch Changes

- @cotal-ai/core@0.109.7
  - @cotal-ai/workspace@0.109.7

## 0.109.6

### Patch Changes

- @cotal-ai/core@0.109.6
  - @cotal-ai/workspace@0.109.6

## 0.109.5

### Patch Changes

- Updated dependencies [a32425e]
  - @cotal-ai/workspace@0.109.5
  - @cotal-ai/core@0.109.5

## 0.109.4

### Patch Changes

- @cotal-ai/core@0.109.4
  - @cotal-ai/workspace@0.109.4

## 0.109.3

### Patch Changes

- @cotal-ai/core@0.109.3
  - @cotal-ai/workspace@0.109.3

## 0.109.2

### Patch Changes

- Updated dependencies [4f6f406]
  - @cotal-ai/workspace@0.109.2
  - @cotal-ai/core@0.109.2

## 0.109.1

### Patch Changes

- @cotal-ai/core@0.109.1
  - @cotal-ai/workspace@0.109.1

## 0.109.0

### Patch Changes

- Updated dependencies [82cb60d]
  - @cotal-ai/core@0.109.0
  - @cotal-ai/workspace@0.109.0

## 0.108.1

### Patch Changes

- Updated dependencies [25e980f]
  - @cotal-ai/workspace@0.108.1
  - @cotal-ai/core@0.108.1

## 0.108.0

### Minor Changes

- 7657395: The manager and the built-in services start without being added first. `cotal manager start` starts the manager for this folder's or the selected space with the pty runtime and its registered broker, and `cotal manager stop`, `status`, `logs` and `restart` act on it; after `cotal up` it reports the manager `up` started and starts no second one. `cotal service` lists every built-in service, started or not, with the command that starts it, and `cotal service start <preset>` starts one from its defaults, refusing with the exact flags when it needs a file that has no default, such as the feedback form's tester keys and broker credential. A service preset can declare those defaults: a literal, the space's registered root or broker, or a private file the space already keeps. `cotal service add <name> --exec "<command>"` adds a program of your own without a definition file, splitting the command into words without a shell and refusing pipes, redirection, variables and globs.
  
  `cotal supervise` is deprecated again and is removed in 1.0.0 with the other daemon entries. It keeps its flags and behavior and prints one line on stderr naming `cotal manager start`, or, when it is given `--execution`, `--spawn`, `--seat-cap` or a resume flag that `manager start` does not take yet, saying to keep `supervise` for that run. `cotal manager start` and `restart` install first-party connectors on first run, as `supervise` does. `cotal manager install` refuses before any effect and names a unit of your own running `cotal manager start --foreground`. The `deliver`, `auth-service` and `feedback-intake` warnings now name `cotal service start <preset>`.

### Patch Changes

- Updated dependencies [7657395]
  - @cotal-ai/workspace@0.108.0
  - @cotal-ai/core@0.108.0

## 0.107.0

### Patch Changes

- @cotal-ai/core@0.107.0
  - @cotal-ai/workspace@0.107.0

## 0.106.1

### Patch Changes

- @cotal-ai/core@0.106.1
  - @cotal-ai/workspace@0.106.1

## 0.106.0

### Patch Changes

- Updated dependencies [dd1f8d6]
- Updated dependencies [ba25fb6]
- Updated dependencies [54a2996]
  - @cotal-ai/workspace@0.106.0
  - @cotal-ai/core@0.106.0

## 0.105.1

### Patch Changes

- @cotal-ai/core@0.105.1
  - @cotal-ai/workspace@0.105.1

## 0.105.0

### Patch Changes

- Updated dependencies [c49bced]
- Updated dependencies [6e16f06]
  - @cotal-ai/workspace@0.105.0
  - @cotal-ai/core@0.105.0

## 0.104.2

### Patch Changes

- @cotal-ai/core@0.104.2
  - @cotal-ai/workspace@0.104.2

## 0.104.1

### Patch Changes

- @cotal-ai/core@0.104.1
  - @cotal-ai/workspace@0.104.1

## 0.104.0

### Patch Changes

- e0c4e6e: Correct the documentation page by page against the implementation, including CLI commands, connector delivery and activity sharing, authentication, observer surfaces, hosted composition, telemetry and historical design status. Refresh package guides and generated tool and HTTP references while preserving existing links and normative contracts.
- Updated dependencies [e0c4e6e]
- Updated dependencies [b7d4f22]
  - @cotal-ai/core@0.104.0
  - @cotal-ai/workspace@0.104.0

## 0.103.4

### Patch Changes

- Updated dependencies [e6af269]
  - @cotal-ai/workspace@0.103.4
  - @cotal-ai/core@0.103.4

## 0.103.3

### Patch Changes

- Updated dependencies [2b59b43]
  - @cotal-ai/core@0.103.3
  - @cotal-ai/workspace@0.103.3

## 0.103.2

### Patch Changes

- Updated dependencies [2f74981]
  - @cotal-ai/workspace@0.103.2
  - @cotal-ai/core@0.103.2

## 0.103.1

### Patch Changes

- Updated dependencies [68377b0]
- Updated dependencies [1608ae7]
  - @cotal-ai/core@0.103.1
  - @cotal-ai/workspace@0.103.1

## 0.103.0

### Patch Changes

- @cotal-ai/core@0.103.0
  - @cotal-ai/workspace@0.103.0

## 0.102.0

### Patch Changes

- 10ad6d3: The delivery daemon's timer writer now presents the credential the daemon holds on every connect and
  reconnects onto each renewed credential the daemon adopts. The broker no longer closes the writer's
  connection when the credential it dialed with expires, and a re-dial never presents an expired
  credential, so the writer no longer goes down for a few seconds at each expiry. `standaloneConnectOpts`
  accepts a creds getter that is read on every attempt, and `CotalEndpoint.wireCreds()` returns the
  endpoint's checked credential.
- Updated dependencies [9a75f1b]
- Updated dependencies [bf8978b]
- Updated dependencies [10ad6d3]
- Updated dependencies [d0d9e66]
  - @cotal-ai/core@0.102.0
  - @cotal-ai/workspace@0.102.0

## 0.101.7

### Patch Changes

- Updated dependencies [668ef6a]
- Updated dependencies [ae43b58]
  - @cotal-ai/core@0.101.7
  - @cotal-ai/workspace@0.101.7

## 0.101.6

### Patch Changes

- Updated dependencies [52832dc]
- Updated dependencies [49cf781]
  - @cotal-ai/workspace@0.101.6
  - @cotal-ai/core@0.101.6

## 0.101.5

### Patch Changes

- Updated dependencies [e6f1f4d]
  - @cotal-ai/core@0.101.5
  - @cotal-ai/workspace@0.101.5

## 0.101.4

### Patch Changes

- Updated dependencies [0642c8f]
  - @cotal-ai/core@0.101.4
  - @cotal-ai/workspace@0.101.4

## 0.101.3

### Patch Changes

- Updated dependencies [c54a604]
- Updated dependencies [a677726]
- Updated dependencies [330127a]
  - @cotal-ai/workspace@0.101.3
  - @cotal-ai/core@0.101.3

## 0.101.2

### Patch Changes

- Updated dependencies [9acfc57]
- Updated dependencies [d57e596]
- Updated dependencies [427f28b]
  - @cotal-ai/core@0.101.2
  - @cotal-ai/workspace@0.101.2

## 0.101.1

### Patch Changes

- Updated dependencies [091498f]
- Updated dependencies [446fd91]
- Updated dependencies [bdafbf9]
- Updated dependencies [0379e03]
  - @cotal-ai/workspace@0.101.1
  - @cotal-ai/core@0.101.1

## 0.101.0

### Patch Changes

- 04112e9: `cotal service start` of a `delivery` preset beside a running `stack-delivery` no longer calls the
  stack's own delivery a legacy record with a Next that names nothing. Its refusal names the stack
  member that runs the record, with its pid and instance, and its Next is that member's stop with
  `cotal down`. After such a service takes over the delivery, `cotal status` no longer offers
  `cotal up --root` first, which refused while the service ran. It first names that service's
  `svc stop` with its instance, as `up`'s refusal does, then `up --root`. `status --json` carries the
  services under `folder.heldServices`.
- 2ed3641: `help --all` and the help of `supervise`, `deliver`, `auth-service` and `feedback-intake` now mark
  each deprecated entry, with its removal release and the service preset that replaces it. They listed
  the entries with no label, so only a run's warning said they were deprecated.
- cf4ed0f: A delivery daemon whose lease lapsed on a store over its `--max-file-store` cap no longer says another daemon took its shard. It quotes the broker's refusal of the new lease and exits, as a daemon without its lease does. `cotal up` then names the full store and the line the daemon logged, with `history clear` or a larger cap as the way out, and `status` says the full store refuses the lease. An owned service that exits before readiness now has its error quote the last line it logged during that launch.
- b8304ce: `CotalEndpoint.releaseDeliveryLease` and `releaseManagerLease` now reject when their delete does not commit. A release at a revision the row has moved past rejects with the broker's refusal, and a broker failure rejects with its own error. Both used to resolve as if the lease were released, so a caller could not tell a release from a refused or failed one. `releaseDeliveryLease` with an `undefined` revision still releases nothing, and `releaseManagerLease` without a revision still deletes the key unconditionally. The delivery daemon and the manager still finish their shutdown when a release fails. A hosted delivery `close()` whose release is refused now rejects with the broker's reason.
- Updated dependencies [ff99364]
- Updated dependencies [39e0c7a]
- Updated dependencies [fc17f8f]
- Updated dependencies [e7cb03f]
- Updated dependencies [0d1dfc3]
- Updated dependencies [d0c3cd7]
- Updated dependencies [c74a853]
- Updated dependencies [fff2909]
- Updated dependencies [b0257f2]
- Updated dependencies [0c9e498]
- Updated dependencies [1e75421]
- Updated dependencies [b58bf37]
- Updated dependencies [0af0377]
- Updated dependencies [dedb739]
- Updated dependencies [ea76a77]
- Updated dependencies [9736397]
- Updated dependencies [0282994]
- Updated dependencies [dbbd7f5]
- Updated dependencies [7d489d2]
- Updated dependencies [cfeaddd]
- Updated dependencies [afec9b6]
- Updated dependencies [7c8564e]
- Updated dependencies [66d2f93]
- Updated dependencies [5cc55a7]
- Updated dependencies [3a12438]
- Updated dependencies [c2503db]
- Updated dependencies [60cb005]
- Updated dependencies [54f044f]
- Updated dependencies [f0d97cd]
- Updated dependencies [b8fa243]
- Updated dependencies [09d905f]
- Updated dependencies [286bccd]
- Updated dependencies [4b2eb30]
- Updated dependencies [855e595]
- Updated dependencies [1c978f9]
- Updated dependencies [f0d3143]
- Updated dependencies [5703dfb]
- Updated dependencies [a62d32d]
- Updated dependencies [5f312f7]
- Updated dependencies [057e96d]
- Updated dependencies [41db374]
- Updated dependencies [700695c]
- Updated dependencies [30f0900]
- Updated dependencies [2ed3641]
- Updated dependencies [89d5637]
- Updated dependencies [9aa4be8]
- Updated dependencies [35ec68e]
- Updated dependencies [e5ea994]
- Updated dependencies [0b638b8]
- Updated dependencies [817f353]
- Updated dependencies [b7d985d]
- Updated dependencies [e124c5a]
- Updated dependencies [957b8d8]
- Updated dependencies [77c915a]
- Updated dependencies [2dcc119]
- Updated dependencies [75476c5]
- Updated dependencies [71e91d8]
- Updated dependencies [5521d3f]
- Updated dependencies [d4afe89]
- Updated dependencies [b6cfff1]
- Updated dependencies [332d20e]
- Updated dependencies [9901303]
- Updated dependencies [b8304ce]
- Updated dependencies [e264d3c]
- Updated dependencies [af0a0bc]
- Updated dependencies [71eeb1c]
- Updated dependencies [608f2d0]
- Updated dependencies [00db0a6]
- Updated dependencies [0decd7a]
- Updated dependencies [240dbf4]
- Updated dependencies [1de8abb]
- Updated dependencies [2343ae8]
- Updated dependencies [0c7e317]
- Updated dependencies [62c4874]
- Updated dependencies [b3f0edd]
- Updated dependencies [b8ef19b]
- Updated dependencies [788bf15]
- Updated dependencies [2093a48]
- Updated dependencies [7b97877]
- Updated dependencies [2f7657c]
- Updated dependencies [9323110]
- Updated dependencies [101e4f1]
- Updated dependencies [70e9a65]
- Updated dependencies [ea1b582]
- Updated dependencies [998477a]
- Updated dependencies [062cdfd]
- Updated dependencies [e3979fe]
- Updated dependencies [b5017a7]
- Updated dependencies [b1397f4]
- Updated dependencies [3a3d489]
- Updated dependencies [4f1ade7]
- Updated dependencies [d38a3e0]
- Updated dependencies [66af07b]
- Updated dependencies [b77865a]
- Updated dependencies [8c019ae]
- Updated dependencies [985f634]
- Updated dependencies [2f4f747]
- Updated dependencies [0abbc55]
- Updated dependencies [5e02acd]
- Updated dependencies [3fc0d8e]
- Updated dependencies [4725a7f]
- Updated dependencies [4dcdc62]
- Updated dependencies [d5e1e1f]
- Updated dependencies [e5ddaed]
- Updated dependencies [b3426bb]
- Updated dependencies [cc023f7]
- Updated dependencies [789de43]
- Updated dependencies [7e56bcd]
- Updated dependencies [d12f4bc]
- Updated dependencies [6a9b881]
- Updated dependencies [4d577e6]
- Updated dependencies [df1abff]
- Updated dependencies [eabc54d]
- Updated dependencies [d7bb55f]
- Updated dependencies [8704be1]
- Updated dependencies [440ce81]
- Updated dependencies [aa3ff60]
- Updated dependencies [9c86a40]
- Updated dependencies [f2e0c06]
- Updated dependencies [73930b2]
- Updated dependencies [c63f6d8]
- Updated dependencies [6682bcb]
- Updated dependencies [d205ad2]
- Updated dependencies [7aa9d14]
- Updated dependencies [531b374]
- Updated dependencies [88c64a0]
- Updated dependencies [48431ca]
- Updated dependencies [83c2b1b]
- Updated dependencies [aef1cf1]
- Updated dependencies [26f407a]
- Updated dependencies [ff650ba]
- Updated dependencies [a8c3461]
- Updated dependencies [a923eaa]
- Updated dependencies [b505ad6]
- Updated dependencies [457d771]
- Updated dependencies [e16a6a5]
- Updated dependencies [d6f9f7a]
- Updated dependencies [03858ae]
- Updated dependencies [d0d885a]
- Updated dependencies [73d6301]
- Updated dependencies [447b7eb]
- Updated dependencies [bd52202]
- Updated dependencies [260ff6d]
- Updated dependencies [8e35b7c]
- Updated dependencies [5cb1819]
- Updated dependencies [595aa8e]
- Updated dependencies [72ed932]
- Updated dependencies [09dd488]
- Updated dependencies [d74686f]
- Updated dependencies [24769e9]
- Updated dependencies [d407e4b]
- Updated dependencies [89f14f2]
- Updated dependencies [914b1f1]
- Updated dependencies [b6681bc]
- Updated dependencies [78a2035]
  - @cotal-ai/workspace@0.101.0
  - @cotal-ai/core@0.101.0

## 0.100.2

### Patch Changes

- Updated dependencies [8d81c12]
- Updated dependencies [bb4145f]
  - @cotal-ai/core@0.100.2
  - @cotal-ai/workspace@0.100.2

## 0.100.1

### Patch Changes

- 624396e: `cotal feedback-intake` now reads `--max-bytes` and `--rate-limit` with the shared positive-integer flag parser instead of its own copy. A value past the safe integer range, such as `1e300` or `9007199254740993`, used to be accepted, so the body cap or the per-tester rate limit could never trip. It is now refused before the intake dials the broker, and every refusal of these two flags names the rejected value.
- Updated dependencies [8bb8900]
- Updated dependencies [546b661]
- Updated dependencies [b1d2cb5]
  - @cotal-ai/core@0.100.1
  - @cotal-ai/workspace@0.100.1

## 0.100.0

### Patch Changes

- cd60efb: `status` no longer suggests the deprecated `cotal deliver` when the delivery responder is not bound;
  it names `cotal up`. The delivery daemon's missing-credential error named `cotal go`, which does not
  exist, and now says that `cotal up` mints and writes the credential.
- 3f4c6ae: `join --creds` or `--token` and `feedback-intake --creds` with no `--server` now dial the broker the
  space is registered at, keeping its TLS requirement, and refuse an unregistered space before any
  dial. Before, they sent the credential to the default address.
- Updated dependencies [7e62dcf]
- Updated dependencies [0aa2ca7]
- Updated dependencies [a78af23]
- Updated dependencies [9eed6bc]
- Updated dependencies [f5424e1]
- Updated dependencies [3ec07a5]
- Updated dependencies [a4e37f4]
- Updated dependencies [72c4595]
- Updated dependencies [869d26f]
- Updated dependencies [2c21df1]
- Updated dependencies [ba5a685]
- Updated dependencies [c8550cc]
- Updated dependencies [ac5a105]
- Updated dependencies [d235fb0]
- Updated dependencies [0e729b5]
- Updated dependencies [28f3ca0]
- Updated dependencies [73cd25b]
- Updated dependencies [0934f70]
- Updated dependencies [cdceff6]
- Updated dependencies [773e6d3]
- Updated dependencies [42d9ea1]
- Updated dependencies [8360fbf]
- Updated dependencies [f0aebea]
- Updated dependencies [047b289]
- Updated dependencies [152e236]
- Updated dependencies [afb587c]
- Updated dependencies [ca4ce70]
- Updated dependencies [b9ddce8]
- Updated dependencies [b24190d]
- Updated dependencies [6471d27]
- Updated dependencies [af26abf]
- Updated dependencies [b079d7d]
- Updated dependencies [85213b4]
- Updated dependencies [4f58a3c]
- Updated dependencies [0caaa99]
- Updated dependencies [d29311b]
- Updated dependencies [28a9e11]
- Updated dependencies [9234229]
  - @cotal-ai/workspace@0.100.0
  - @cotal-ai/core@0.100.0

## 0.99.3

### Patch Changes

- Updated dependencies [96325dc]
- Updated dependencies [15effd7]
  - @cotal-ai/core@0.99.3
  - @cotal-ai/workspace@0.99.3

## 0.99.2

### Patch Changes

- Updated dependencies [74a688d]
  - @cotal-ai/core@0.99.2
  - @cotal-ai/workspace@0.99.2

## 0.99.1

### Patch Changes

- Updated dependencies [1708ce5]
- Updated dependencies [50de78d]
  - @cotal-ai/core@0.99.1
  - @cotal-ai/workspace@0.99.1

## 0.99.0

### Patch Changes

- Updated dependencies [8aac50d]
- Updated dependencies [6999190]
  - @cotal-ai/workspace@0.99.0
  - @cotal-ai/core@0.99.0

## 0.98.0

### Patch Changes

- Updated dependencies [b6e3fba]
- Updated dependencies [c445511]
  - @cotal-ai/core@0.98.0
  - @cotal-ai/workspace@0.98.0

## 0.97.1

### Patch Changes

- Updated dependencies [aa8d11e]
  - @cotal-ai/core@0.97.1
  - @cotal-ai/workspace@0.97.1

## 0.97.0

### Patch Changes

- Updated dependencies [624e71f]
- Updated dependencies [ec7dbfc]
- Updated dependencies [352bbe7]
- Updated dependencies [030fba8]
- Updated dependencies [9c193e5]
- Updated dependencies [d03c223]
- Updated dependencies [a5b5731]
- Updated dependencies [1321eb8]
  - @cotal-ai/core@0.97.0
  - @cotal-ai/workspace@0.97.0

## 0.96.1

### Patch Changes

- @cotal-ai/core@0.96.1
  - @cotal-ai/workspace@0.96.1

## 0.96.0

### Patch Changes

- Updated dependencies [083205e]
  - @cotal-ai/core@0.96.0
  - @cotal-ai/workspace@0.96.0

## 0.95.2

### Patch Changes

- @cotal-ai/core@0.95.2
  - @cotal-ai/workspace@0.95.2

## 0.95.1

### Patch Changes

- @cotal-ai/core@0.95.1
  - @cotal-ai/workspace@0.95.1

## 0.95.0

### Patch Changes

- Updated dependencies [b7acdcc]
  - @cotal-ai/workspace@0.95.0
  - @cotal-ai/core@0.95.0

## 0.94.7

### Patch Changes

- @cotal-ai/core@0.94.7
  - @cotal-ai/workspace@0.94.7

## 0.94.6

### Patch Changes

- Updated dependencies [ba9155a]
- Updated dependencies [520c66b]
  - @cotal-ai/workspace@0.94.6
  - @cotal-ai/core@0.94.6

## 0.94.5

### Patch Changes

- Updated dependencies [4b64fe7]
  - @cotal-ai/workspace@0.94.5
  - @cotal-ai/core@0.94.5

## 0.94.4

### Patch Changes

- Updated dependencies [464413c]
  - @cotal-ai/workspace@0.94.4
  - @cotal-ai/core@0.94.4

## 0.94.3

### Patch Changes

- @cotal-ai/core@0.94.3
  - @cotal-ai/workspace@0.94.3

## 0.94.2

### Patch Changes

- @cotal-ai/core@0.94.2
  - @cotal-ai/workspace@0.94.2

## 0.94.1

### Patch Changes

- @cotal-ai/core@0.94.1
  - @cotal-ai/workspace@0.94.1

## 0.94.0

### Patch Changes

- Updated dependencies [1caaf63]
  - @cotal-ai/core@0.94.0
  - @cotal-ai/workspace@0.94.0

## 0.93.0

### Patch Changes

- Updated dependencies [e27c44c]
- Updated dependencies [69b0538]
- Updated dependencies [6703917]
  - @cotal-ai/core@0.93.0
  - @cotal-ai/workspace@0.93.0

## 0.92.2

### Patch Changes

- Updated dependencies [43a5715]
- Updated dependencies [736207e]
  - @cotal-ai/core@0.92.2
  - @cotal-ai/workspace@0.92.2

## 0.92.1

### Patch Changes

- Updated dependencies [5a0b741]
  - @cotal-ai/core@0.92.1
  - @cotal-ai/workspace@0.92.1

## 0.92.0

### Patch Changes

- Updated dependencies [88cc5a1]
- Updated dependencies [88cc5a1]
- Updated dependencies [88cc5a1]
- Updated dependencies [88cc5a1]
- Updated dependencies [1db940e]
- Updated dependencies [239d1c7]
- Updated dependencies [f276a46]
- Updated dependencies [c935e28]
- Updated dependencies [588a5a7]
- Updated dependencies [b3441b1]
- Updated dependencies [03d9e7b]
  - @cotal-ai/core@0.92.0
  - @cotal-ai/workspace@0.92.0

## 0.91.0

### Minor Changes

- 5c85ef3: Apply the new terminal screens to status, help, settings, setup receipts and inventories. Add compact action guidance, command shorthands, named agent details and the live observer. Group guarded manager maintenance and channel metadata operations under their new command names.

  Validate the public recipient and agent-target arguments before installation or catalog preparation.

  Support explicit message file/stdin input, channel mentions and direct replies with non-echoing structured storage receipts. Show broker-derived channel membership without treating it as access or task progress.

  Consolidate workflow reads, file-based launches, offline language tools and own-seat turn handling under run/r with explicit source and outcome labels.

  Add account-provider selection, private device-approval guidance, structured sign-out receipts and a non-installing update availability report.

  Expose native managed-launch readiness and original request/goal attribution, verified self stop,
  hard despawn and manager supervision flags. Add non-echoing native terminal-input receipts,
  authorized endpoint contract/invocation reports, the full read-only watch view family, partial
  recorded team reads and account/actor authority reports. Keep unestablished live state explicit.

  Share protected owner-private local record access between endpoint references and service
  definitions. Add case-safe per-space service definition inventory, guided/file import, policy
  reports and guarded local removal, keeping existing process observations distinct from owned
  instances and serving readiness.

  Resolve saved endpoint targets through the canonical describe/invoke namespace. Pin the local
  reference revision through native calls, disclose the resolved target and preserve exact instance
  selection without broader-caller or class-queue fallback.

  Read authorized native endpoint registrations with explicit bounded-lag enumeration, leader-read
  coordinates and partial results for unreadable or omitted keys. Keep registration, reported status,
  process ownership and current serving responses distinct.

  Add the guarded history-clear screen with default-cancel scope review, explicit scripted confirmation,
  offline dry-run and per-stream native purge receipts. Preserve acknowledged partial work and unknown
  submissions without retrying destructive requests.

  Expose digest-verified action metadata to clients and add native endpoint action following with
  --wait. Retain original requests and accepted goal identity, use accepting-instance reconciliation
  and emit explicit bounded goal stream records without resubmitting an unknown action.

  Apply the shared report treatment to classified failures and expose safe original-request, accepted-
  goal and responder attribution without copying raw argument or native-detail objects into reports.

  Make spawn --file select a persona on its execution host, with the native shared manifest schema
  providing the team-deploy refusal. Add non-launching offline preview reports and a protected explicit
  foreground enrollment-file input without changing native launch fields or adding wire authority.

  Add a Linux process-service driver with machine/boot and process-creation ownership, exact
  instance selection, explicit multi-instance launch, bounded readiness/log reads and guarded
  stop/restart/removal. Distinguish owned process presence and HTTP reachability from endpoint
  serving, retain uncertain launch receipts and never fall back to PID-only or remote controls.

  Add ownership-aware completion installation, refresh and removal with finite JSON/plain receipts.
  Keep custom and modified shell material, preserve the stable offline dispatcher and refresh only
  existing recorded stubs through the current-generation updater without adding startup wiring.

  Add offline endpoint contract scaffolding and checking through the installed native cluster/schema
  compilers. Create files exclusively, derive digests from schemas and keep handler execution,
  serving authority and opaque attribute/event semantics separate from local validation.

  Expose native ephemeral endpoint casts with pre-publication journal refusal and non-execution
  receipts. Keep original request/binding attribution, broker denial and unknown outcomes distinct.

  Expose target-bound account signer export under auth signer with required protected output,
  inspected same-account replacement, public-only receipts and no operator-root or caller issuance.
  Share protected workstation file access across the credential, endpoint and service frontends.

  Add protected, explicitly unverified handle metadata inspection without signatures, redemption or
  caller issuance. Resolve literal nested help and scoped aliases through declared metadata while
  keeping help offline and provider imports behind validated execution.

  Move static credential minting into auth mint through a registered implementation action, with
  one shared flag grammar and public-only JSON/plain receipts. Keep source-root authority/profile
  checks, native provisioning and expiry metadata, use create-only default labels and explicitly
  report a reused nkey's new out-of-band lifecycle instead of claiming its old inbox was retained.
  Reject the top-level mint spelling before effects and keep explicit exports out of managed state.
  Name both roots when the selected root and current folder disagree about the signing authority.

  Expose one-shot native endpoint class scatter with frozen-set reconciliation, attributed member
  results and every native anomaly bucket. Keep pinned/targeted/journaled calls off this route,
  preserve classified mixed/unknown outcomes and retain useful result data in finite failure reports.

  Add exact-manager persona list/show/create with native ownership checks and bounded complete-file
  merging. Refuse unsupported metadata before submission, retain the actual responder/request and
  separate a confirmed save from a denied or unknown optional announcement without retrying it.

  Expose exact-target endpoint deregistration through the existing native guard as a registered
  operator action. Require a reviewed full class/instance, preserve TLS and selected static authority,
  refuse unsupported auth fallback, keep dry-run offline and report native deletion revisions or
  uncertainty without retry. Turn the old default-instance spelling into a pre-effect migration refusal.

  Add finite private-backup creation receipts after native cleanup, read-only manifest inspection
  and size/SHA-256 verification without staging or restore claims. Expose exact-attempt recovery
  and healthy fallback cleanup with default-cancel review, offline plans, revision rechecks and
  native owner/identity guards. Keep confirmed publication and incomplete cleanup distinct.

  Add public-only JSON/plain feedback receipts with bounded response metadata, explicit unknown
  submission outcomes and no redirect or retry. Accept protected key-file input, refuse raw keys on
  argv and keep submitted bodies, contact values, credentials and response text off diagnostic output.

  Move credential diagnosis and native static daemon repair onto shared JSON/plain reports. Add
  nonmutating observation intent at the existing local migration boundaries, retain acknowledged
  path moves/re-signs separately from adoption, keep prior broker refusals visible and avoid live
  agent or open-mode claims from absent/local credential files. Never expose secret fingerprints or
  raw credential/audit parser diagnostics in the new reports.

  Evolve workstation local-process providers with a versioned service ABI, closed bounded option
  schemas and package-bound cached declaration fingerprints. Validate definitions without provider
  imports, then route explicit adapter launches through the creation-pinned direct-process
  controller. Retain adapter provenance, exact native readiness coordinates and unknown hook
  outcomes. Check declared capabilities and keep service launch intents behind extension-removal
  guards without introducing wire grants, manager impact bypasses or implicit dependencies.

  Add declarative service presets with schema-derived parsing, scoped help/completion and guided
  creation. Validate declared protected path references without reading contents. Expose the native
  feedback-intake preset through the shared controller, using the guarded same-binary re-exec and
  existing intake implementation. Correlate post-listen startup with the exact child/launch,
  preserve TLS and private append-only storage, keep credentials on file references and refuse
  the former top-level intake launcher before effects. Separate controller-only providers from
  legacy PID inventory and retain startup/data receipts without claiming endpoint serving.

  Expose the independent delivery preset through its own registered local-process provider, using
  shared workspace custody metadata instead of an implementation import. Retain the native scoped
  store, SYS account scan, singleton lease and TLS checks, refuse legacy custody adoption and
  publish startup only after native readiness. Share private child-bound startup receipts and
  public-only target resolution between native adapters, while preserving the workstation path
  context without inheriting arbitrary credential or agent identity environment values.

  Expose caller-scoped manager stop-impact observations through the native status contract. Reuse
  its actual runtime seat policy, retain owner filtering and show pending lifecycle/retirement work
  without treating an observation as stop authority, a reservation or completed cleanup.

  Put manager gate repair and retained-seat maintenance on shared JSON/plain reports and default-
  cancel confirmations. Preserve the registered target/TLS policy, classify uncertain submitted
  effects without replay and separate native gate/custody receipts from serving or cleanup claims.

  Apply scoped grammar/help and shared account, inventory and native-request reports to Linear.
  Keep native MCP isError results distinct from unknown execution, bound human output without
  truncating JSON and preserve its existing serving/caller authority during the pending transitions.

  Give existing native Linear caller issuance a private create-only output preflight and shared
  receipts. Preserve original identity/lifecycle and uncertain provisioning/publication without
  replay, broader caller substitution, managed-launch claims or environment-export onboarding.

  Keep direct-service supervisor assignment distinct from unperformed OS discovery in instance
  and preview reports; a recorded none does not claim external supervision is absent.

  Prepare private, request/process-bound native stop handoffs and immutable phase observations.
  Keep cleanup unverified and existing reservations untouched; manager service control is not
  activated by these primitives alone.

  Expose the manager embedding's own registration/policy observation without exporting credentials,
  URLs or grants. Keep it distinct from fresh serving evidence and wire caller authorization.

  Provide a public-only native manager identity callback before endpoint construction and expose
  its actual per-process UID in status. This supplies launch-correlation data without treating
  identity metadata as serving readiness, ownership authority or a generic caller grant.

  Prepare private native identity bindings before endpoint construction. Preserve dotted endpoint
  class names under the native validator, keep epochs out of pre-serving identity data and require
  a separate attributed response before any serving or process-control inference.

  Add the native manager service preset with pre-endpoint identity binding, post-start signal-ready
  receipt and invoking-caller readiness/impact observations. Show the full native seat consequences
  before default-cancel confirmation and bind the unchanged scope to the live native reservation.
  Require immutable accepted/returned evidence plus original process exit before a stopped record;
  retain unknown requests without force kill or restart, and leave cleanup unverified. Keep generic
  and legacy signal paths from bypassing this boundary. The child never publishes its console URL.
  Foreground, OS-supervised and non-Linux manager service operation remain unsupported.

  Add the prepared native auth-service preset with shared daemon inputs, exclusive real-child PID
  custody and a private post-initialization startup receipt. Keep discovery capability and key
  material native and private. Refuse existing custody, remote brokers and TLS-required targets
  instead of reclaiming a daemon, weakening transport or generating new issuer material. Keep
  foreground/OS-service operation unsupported.

  Add the Linear service preset over the existing account, native static registration and renewal
  implementation. Bind its explicit root/registered transport and publish a private handler-
  initialization phase only after shutdown handlers exist. Keep process/initialization evidence
  separate from broker flush, fresh endpoint response and native deregistration completion. Refuse
  unsupported issuer/foreground/OS-service modes without substituting authority.

  Show checked installed preset metadata and declared readiness/foreground/instance/stop capabilities
  in service inventory. Keep unavailable or mismatched metadata partial with explicit warnings;
  metadata validation is not application readiness or OS-install support.

  Prepare full-instance/definition/host-bound supervisor receipts and non-echoing recorded-unit
  file observations. Keep loaded OS state/autostart unchecked, preserve missing/modified receipts,
  and refuse direct process controls or removal beside a recorded supervisor. OS installation and
  native unit control remain unimplemented; no unit is created or enabled by these readers.

  Claim the managed manager child's real native PID custody exclusively before endpoint startup,
  without adopting a contender or treating a starting record as readiness. Settle the same process
  and retain owner-bound release after native start; keep legacy entry behavior separate.

  Add bounded same-host status reads for unchanged recorded systemd user units. Report physical
  fragment, native states, invocation and exact process/launcher attribution without unit or
  environment bodies; keep missing/ambiguous/drop-in observations partial. Status does not reload,
  start/stop a unit, infer endpoint readiness or prove effective autostart.

  Prepare a built-in direct-process unit boot entry with complete controller/definition/instance
  validation before extension overlays, repair or package materialization. Require the recorded
  native invocation before same-PID process replacement, refuse managed-spawn handoffs and retain
  unknown starting evidence without retry. This does not install units or prove execution/readiness.

  Declare auth and Linear foreground service lifetime through the shared owned-child controller
  and native shutdown handlers. Print lifetime/output policy before launch, retain manager's native
  impact requirement, and prevent native service child boot from repairing connector packages.
  Process exit still does not prove endpoint, descendant, registration or authority cleanup.

  Route recorded systemd service logs through bounded native journal reads/following pinned to the
  original unit invocation, boot and UID. Preserve native cursors/timestamps and binary JSON, report
  record/query/diagnostic gaps, close only the reader on interruption, and refuse missing invocation
  evidence without substituting a direct-child file. Journal retention and cleanup stay unestablished.

  Expose the service install/uninstall paths with the same exact definition/instance
  selection and a typed unsupported boundary where native OS control is missing. Never route them
  through the old manager-only installer, allocate a stopped record or change autostart on refusal.

  Expose auth redeem with closed per-mode input and the selected native auth target. Refuse
  unsupported conferring-handle redemption before reading the file or spending authority, rather
  than substituting agent enrollment, session redemption or unverified artifact parsing.

  Move the dashboard package from its public command to an owned service preset with explicit
  protected static credentials and read-only intent. Preserve native HTTP/cookie/origin behavior,
  registered TLS, exclusive PID custody and private full-launch bootstrap records; publish only
  process initialization and non-secret reference paths. Refuse unsupported user-auth/open/OS
  routes without operator identity or mutation-transport fallback. Hide obsolete cached web commands
  and refuse them with an explicit matching-update remedy before loading code or repairing installs.
  Keep legacy process observations separate and migrate setup, tool hints and dashboard guides.

  Add auth mint --endpoint with closed channels/expiry/private-output inputs and the shared static
  signing-authority checks. Resolve a live digest-verified untargeted synchronous ephemeral surface,
  then use the native agent provisioner for its exact additional command rows and lifecycle footprint.
  Refuse targeted/journaled/action scopes without omitting rows. Publish a create-only non-secret
  issuance intent before native footprint work, block blind replay, preserve private output checks
  and report temporary provisioner close separately. Do not add spawn/run/admin authority, user-auth
  issuance, arbitrary raw-file caller derivation, managed launch or environment-export onboarding.

  Expose exact auth retire grammar with a typed unsupported boundary until a caller-owned native
  serve-gate retirement instrument exists; never borrow manager identity or use host loopback doors
  as a substitute. Prepend native journal reader output-close handling before the binary's global
  EPIPE exit; final stream output and reader cleanup remain observations, not assumptions.

  Show endpoint caller scope in the shared receipt: actual caller/lifecycle, described owner and
  responder, native expiry, explicit channels and bounded command rows with a JSON-preserving
  omission count. Label the local issuance request separately from native provisioning evidence.

  Consume paired native standalone endpoint caller files through registered static targets and saved
  references. Verify signatures against current validated issuer pins, matching user keys/time windows,
  native permission projections and principal tags before broker admission. Retain TLS and private
  snapshots; refuse arbitrary/profile/versioned/targeted/instance/scatter/admin/action authority without
  operator fallback, binding repair or unknown-effect replay. Show public caller binding and described
  file-scope limits in shared reports. Share the local intent contract with issuance and validate
  explicit dashboard credentials against the selected issuer before PID custody or initialization.

  Declare the endpoint watch/session/work and invocation handle paths with closed mode
  inputs and typed unsupported boundaries while native declaration/auth-slot adapters are absent.
  Refuse before broker/file access or subscription, cursor, session, lease, commit or redemption;
  never infer a generic subject, remote execution, verified attenuation or broader caller authority.

  Route one named down target through the existing owned-service stop controller and retain its
  native identity, confirmation, reservation and manager-impact policy. Keep down-labelled finite
  receipts, full-instance selection, offline preview and saved-definition completion. Refuse
  multi-service sets before effects until whole-set preflight exists, reject named agent-reap flags
  with the explicit manager-service remedy, and never fall back to a legacy component PID. Reject
  new receipt/acknowledgement flags on the bare-stack/manifest paths.

  Expose the existing direct endpoint/workflow stream definitions through one pure native config
  factory consumed by bootstrap. Retain creation order, options, retention-floor checks, independent
  ownership census and existing contract/authority hardening; do not add schema mutations or schema
  apply.

  Add a pure conservative diff for that native stream subset. Preserve not-observed, denied,
  not-found-without-authoritative-absence and target-mismatch states; compare only explicit fields,
  retain uninspected defaults and never emit creation/migration actions or enable apply. Add no
  full-space schema observation, authority policy or privileged reconciliation.

  Share native message/registry, contract, authority/session, issued/admission, membership and artifact
  creation inputs with a read-only resource catalog, retaining the existing TTL source, native guards
  and independent inventories. Keep SDK defaults, complete canonical policy, seeds/default delivery
  and reconciliation authority unestablished.

  Add a narrowed native stream-info facade and internal resource observer with structured SDK
  error classification, no message matching, credential substitution or authoritative absence.
  Share declared-field comparison with the endpoint subset; keep native KV/object verification
  required, expose uninspected fields and always disable apply.

  Share native registry seed ordering and profile-default patches with explicit no-write initialization
  definitions. Preserve seed-before-profile precedence and existing explicit delivery classes. Keep
  validation, strict revision observations and guarded application separate; do not infer a profile,
  expose patch bodies in diagnostics or claim legacy seeding gained revision safety.

  Share pure native contract, authority/session, issued/admission and artifact config checks between
  existing creators and schema comparison. Retain the guarded shadow/legacy-cap migrations outside
  readers, never run TTL write canaries during diffing, suppress raw native failure text and distinguish
  uncompared fields, unconfirmed checks and invariant matches from complete canonicality or authority.

  Add bounded read-only initialization observation over an existing selected registry handle. Validate
  native profile/patch inputs before key reads; retain revisions and tombstones and keep missing,
  denied, unavailable, malformed, mismatched and unvisited rows distinct. Preserve private values,
  explicit deadline/non-cancellation and incomplete field-policy labels. No bucket open/create,
  credential fallback, revision-guarded write plan or apply authority is introduced.

  Prepare a read-only existing-static schema inspection adapter with upfront native input validation,
  strict registered root/server/TLS selection, validated current full trust and one native temporary
  provisioner identity. Keep native mode/floor and registry read failures, private observations and
  local reader closure explicit. Do not expose mutation ports, substitute other authority, promote
  reported server metadata to account proof or connect an incomplete apply/public command path.

  Share the existing pure primary/Limits/no-global-eviction authority-store check through core for
  schema inspection and native lifecycle binding. Preserve the auth module's sibling import surface,
  existing checks and error class/text. Move no lifecycle/gate operation, connection, grant or repair
  into core, and keep complete field policy and apply authority separate.

  Attribute the first failed native primary/no-eviction invariant to structured field names from the
  same ordered check. Keep native diagnostic text private to its existing bind error, preserve its
  class/message and avoid parsing or echoing exception strings in schema reports. Field attribution
  is not full canonical policy, current binding, write authority or a completed migration.

  Prepare explicit registered open-mode schema inspection alongside static mode. Select the mode
  before connection, preserve registered TLS, load/mint no open-mode signer or identity and require
  the reported broker authentication mode to match. Keep user-auth unsupported, never retry an auth
  refusal anonymously, and retain private reads and disabled apply without public command wiring.

  Compare extra observed direct-stream fields with the existing first-party baseline, without
  normalizing absent settings from desired values or copying private SDK defaults. Classify
  nondefault undeclared/unmodeled settings as blocked and expose field names without their values.
  Reuse reserved NATS metadata policy; do not add KV/object expansion, full policy or apply.

  Prepare a public-only schema inspection projection and shared terminal view without connecting an
  incomplete public/apply path. Show target/profile, non-atomic resource/key observations, revisions
  and safe policy-field attribution. Omit raw configs, registry/patch contents, unknown field names
  and native diagnostics; retain unproven absence, incomplete policy and disabled apply labels.

  Add one bounded native NATS current-connection identity query and the temporary provisioner's
  self-only `$SYS.REQ.USER.INFO` publish grant, documented in the ownership matrix/profile summary.
  Require matching public user/account/server before static schema reads without system credentials,
  arbitrary-user queries or authority fallback. Ignore response permissions/expiry as ceiling or
  lifecycle evidence and keep apply/absence authority disabled; explicit open does not invent an
  identity. This is prepared source, not a native conformance or deployment claim.

  Compare native store subjects and explicit public KV/object creation options with their documented
  wire fields, including TTL/marker units, storage, history, limits and hardening. Do not fill SDK
  defaults or invoke constructors. Block unexpanded options, expose their count rather than values
  and keep full field/runtime/revision/apply policy separate.

  Compare observed existing registry rows using native seed-before-profile precedence, a closed
  known-field policy and private revision-pinned candidates. Preserve explicit delivery choices,
  block unknown fields and unreadable/deleted/missing rows, and expose only comparison states,
  changed field names and observed revisions. Do not turn a candidate into write authority or
  change legacy seeding; add no guarded application or public stack/update path.

  Bound the resource observer by one shared deadline, preserve unvisited rows and surface the
  budget separately from policy comparison. Deadline expiry is not request cancellation or
  authoritative absence; the caller still owns connection closure.

  Extend observed-extra-field policy to native KV/object backing streams using shared first-party
  baselines and scalar public KV input defaults, not private builders or missing-field filling.
  Retain native artifact direct-read tolerance and valid smaller TTL duplicate windows. Unknown
  or nondefault fields remain blocked, and runtime/full-schema/apply authority stay separate.

  Name only the existing TTL-enforcement, stock legacy artifact-cap and contract-shadow guard
  families in reconciliation reports. Share native constants/hardening fields, block other drift
  and unknown settings, and keep guard-required metadata separate from an accepted migration.
  Inspection runs no canary, state guard, creator, update or readback.

  Route multi-name down through whole-set owned-service selection, process-role preflight, stable
  definition reservations, explicit default-cancel confirmation and complete native-impact recheck
  before the first stop. Keep per-effect native guards, input-order execution and one attributed
  receipt. Stop on failure, retain unattempted members and never claim atomic rollback or cleanup.
  Dry-run imports no provider and reserves/stops nothing; duplicate names and multi-name instance
  selectors refuse. Bare-stack and manifest migration remain separate.

  Include selected-space owned service definitions/instances on the shared status screen and JSON
  result. Keep legacy pidfile rows separately labeled. Show full identities, process observations,
  historical readiness and supervisor-record evidence without endpoint or OS-state promotion;
  unavailable record families make the report partial rather than empty. Read no provider code
  and control no service. Recheck each held definition again immediately before its set-stop effect.

  Keep whole-set reservation/preflight and release errors in the attributed down receipt. Attempt
  all acquired-hold releases without claiming verified lock cleanup or erasing completed stops.
  Owned-service status warnings retain classified cause codes without native diagnostic bodies.

  Share desired native resource creation configurations across the first-party stream baseline,
  public scalar KV defaults, explicit options and hardening. Reject unexpanded inputs and include
  hardening at creation rather than adopting and updating an existing bucket. Keep creation input
  construction separate from mutation authority, existing-store repair and broker-store custody.

  Make up background by default with an explicit --foreground mode and --detach as the accepted
  background spelling. Reject conflicting intent before seed/effects, preserve each recovery
  request's recorded mode, and document the supervising-unit/container migration. This retains
  the native launch path.

  Extend the background-up systemd advisory to the exact native invocation/main PID, naming the
  unit and --foreground remedy without mistaking inherited terminal metadata for main-process
  ownership. Preserve inherited recovery-lock release when new mode validation refuses early.

  Connect setup's explicit start/detach flow after saved preparation. Validate script detachment
  before effects, keep configure-only and default-cancel Start decisions separate, and retain one
  finite setup envelope around the shared native managed-join observer. Local startup uses the
  prepared root and original CLI, pins the follow-on request to its recorded manager and never
  promotes command exit into readiness. Preserve safe failure/request/coordinator coordinates,
  saved preparation and unknown outcomes without retrying, rolling back or replacing a manager.
  Allow self-hosted setup startup to select one manager with --on before preparation writes;
  retain that request in receipts and next-step hints. Local setup retains its own manager
  pin and refuses an external selection.

  Show the resolved mesh in shared rich/plain report headers, including ps and failures,
  without re-resolving selection or changing JSON envelopes. Keep mesh context on live
  watch and history rows and membership snapshots.

  Route named Linux reset space through reviewed native local identity cleanup with
  provider-declared key inventory, full local trust validation, unchanged filesystem scope,
  stopped-custody checks and default-cancel confirmation. Restrict secret and raw deletions
  to the reviewed remaining tree, retain returned per-path receipts on partial/unknown outcomes,
  and remove only the unchanged eligible local registration after checking cleanup. Preserve
  personas, service definitions, packages, account logins and remote data; refuse unsupported
  provider, shared-root, foreign-material, TLS-first, remote and non-Linux targets.

  Add bounded all-new agent and mixed channel/agent team deployment on static/open
  meshes through an attributed, exact-manager native launch path. Persist one full intent
  before effects, create new live channel cards through a separate scoped create-only
  writer, then launch agents through the pinned manager. Sync each channel submission
  and returned revision, each original launch request, each accepted allocation before
  goal following, and each identity-matched joined result before continuing. Match both
  step families before saving the full receipt. Retain unknown phases and partial channel
  creates, allocations and joins without replay or rollback; expose them through team
  show/inventory and keep them behind down/reset custody guards. Refuse user-auth inline
  launch, reapply and unsupported manager/runtime selection rather than reusing the
  unsafe legacy writer.

  Extend the native manager slots read with an explicit bounded name query and optional
  retired rows at cluster revision 30. Preserve default nonretired listing, exact manager
  ownership and ordered slot/head observations so teardown can distinguish native terminal
  and cleanup facts from a stop acknowledgement or a missing live-map row.

  Route static agent-only team removal through the original manager and exact recorded
  incarnations, with native impact preview, default-cancel confirmation, root maintenance
  locking, synced original stop markers and matched retired slot/head plus cleanup receipts.
  Retain partial and unknown per-agent outcomes without replay. Keep original creation and
  removal history, and release only a fully receipt-matched deployment's known additive
  blocker in boot/down/reset/deploy guards. Mixed/channel, open/user-auth and legacy removal
  remain unsupported. Show accepted allocations without joined receipts in human deploy
  output as well as structured output.

  Add explicit static-space online handle signature inspection over native leader-served signer
  and issuer-namespaced revocation records. Reuse one protected file snapshot for verification
  and metadata; check raw signatures, issuer scope, parent links and containment without claiming
  presenter binding, holder currency or use authorization. Require current spec/status pairs and
  explicitly unrevoked sturdy handles, preserve offline unverified output by default, and never
  redeem a handle or persist/print the ephemeral reader credential. Refuse unsupported open/user
  authority instead of substituting a signer; report reader-close uncertainty separately.

  Add the independent executable-endpoint service preset for selected Linux static-auth roots.
  Compile and pin local contracts without handler execution, publish native contract artifacts,
  and register through scoped native serve issuance. Run bounded no-shell JSON handlers with a
  separate fixed argv and empty environment, retaining native schema validation, deadlines,
  process/pipe cleanup uncertainty and no effect replay. Distinguish initialized process evidence
  from current endpoint health, renew through the original issuer, pin native deregistration to
  the original revision, and block reuse of unsettled full local service instances.

  Correct reproduced source-build blockers in native registry-reader construction, protected
  record imports, scoped help validation, optional observations and typed terminal reports.
  Bind initialization reads through the public native KV API rather than private handle fields.

  Avoid creating a control directory or catalog lock for a no-account observation, while keeping
  malformed cache refusals and serialized refresh/application for existing signed-in accounts.

  Create a missing extension config root privately before its first lock so a group-writable
  umask does not make Cotal's own directory block completion installation. Keep existing
  permissions and the completion writer's protected-ancestor refusal unchanged.

  Classify local catalog-preparation cache and missing-login failures as pre-effect refusals,
  not unknown remote operations. Keep cache paths and recovery guidance without parser excerpts
  or cached values, and preserve existing-account refresh/application serialization.

  Point unknown-space refusals at the canonical space inventory instead of a removed command,
  and describe missing registration without claiming that its broker is down.

- 5c85ef3: Deprecate the daemon entries `supervise`, `deliver`, `auth-service` and `feedback-intake`. Each keeps its existing flags for units, scripts and containers written for earlier releases, help and completion no longer list them, and every run prints one stderr line naming its service preset (`manager`, `delivery`, `auth-service`, `feedback-intake`) and the release that removes it, `1.0.0` for all four. `deliver pending` warns the same way and names `cotal pending <agent>`. Stdout, behavior and exit codes are unchanged. The top-level `feedback-intake` entry runs again with its existing flags instead of refusing. `up` now starts its manager, delivery daemon and auth service through hidden twins of `supervise`, `deliver` and `auth-service` with the same flags and runner and no warning, so only a unit, script or container someone can change prints it. The process checks that recognise a running manager or delivery daemon accept the twins' command lines too.

  Background `cotal up` that is the main process of a systemd unit now names that unit and the `--foreground` remedy on every route it takes, including the controller-owned stack and a refresh of a running stack. It still changes no mode and no unit. A foreground run, a dry run and `up -f` print nothing.

  The `solo` container in `deploy/` runs `spawn scout --foreground`. `docs/UPGRADING.md` gains the persisted-caller section: the command mapping, the deprecated entries and their removal release, the literal `up --foreground` replacement for systemd and launchd callers, the owned-unit and downgrade notes, and the container change.

- bb14d28: `startMembershipFeed` now accepts a source for `observerCreds`, as it already does for `rwCreds`. The feed renews the observer at 75% of its lifetime, proves each candidate on a throwaway connection before the observer connection presents it, and refuses a candidate whose issuer or permission scope differs from the first read. The delivery daemon reads the observer through its secret store, so a host that re-mints it under the same system signer keeps the feed running past the old expiry. A static string keeps today's behavior.

### Patch Changes

- b4f985a: `cotal down --dry-run` in a folder with no stack now refuses with `TARGET_NOT_FOUND`, exit 2, and says there is no stack at the folder's root to preview. A root with no `.cotal/` directory, or with no stack registered at it, counts as no stack. It used to refuse with `CONFLICT` and say the local records could not be inspected consistently, which suggested damaged state in a folder that simply held none. A symlinked `.cotal/`, an ambiguous registration and unreadable records still refuse with `CONFLICT`. Source comments in the CLI, delivery and web packages that described per-component `cotal down` stops now describe the stops that exist.
- 0e40d19: Files written in place under `~/.cotal` or a project's `.cotal` are no longer written through a symlink. The manager's own delivery-aware marker, the `agent-bearer` health file, the onboarding marker, the `setup` log and personas, the web session file and detached log, the feedback store, persona files saved by `saveAgentFile`, the seat custody record, payload, exit record and log, the Claude seat home and plugin marketplace, the Codex host log, the Jcode launch record, the `ext` extensions prefix `package.json`, and the isolated broker's config rewrite and watchdog now refuse a symlink and leave it unchanged. A file rewritten in place is set to `0600` through the open file. `hardenPrivate` on a file now uses the same no-follow descriptor. A directory is still hardened to `0700` by its path, so a symlinked `~/.cotal` or `.cotal` is not refused there. The manager and native service custody no longer chmod their pid records by path, since those are created `0600`. The broker ports report refusal names the report's path, and a failed close no longer hides it.
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [d079080]
- Updated dependencies [5c85ef3]
- Updated dependencies [3deea9d]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [0e40d19]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5d5a2ab]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [5c85ef3]
- Updated dependencies [ef78ab0]
- Updated dependencies [a263632]
- Updated dependencies [5c85ef3]
- Updated dependencies [28ae779]
- Updated dependencies [bb14d28]
- Updated dependencies [15c96da]
- Updated dependencies [964aaea]
- Updated dependencies [c550cf3]
- Updated dependencies [1eacf50]
- Updated dependencies [5c85ef3]
  - @cotal-ai/core@0.91.0
  - @cotal-ai/workspace@0.91.0

## 0.90.1

### Patch Changes

- @cotal-ai/core@0.90.1
- @cotal-ai/workspace@0.90.1

## 0.90.0

### Patch Changes

- Updated dependencies [88ab21e]
- Updated dependencies [b928aaa]
  - @cotal-ai/core@0.90.0
  - @cotal-ai/workspace@0.90.0

## 0.89.0

### Patch Changes

- Updated dependencies [dc458a4]
- Updated dependencies [bab4ca8]
- Updated dependencies [2905ae9]
  - @cotal-ai/core@0.89.0
  - @cotal-ai/workspace@0.89.0

## 0.88.0

### Patch Changes

- Updated dependencies [fc923a5]
- Updated dependencies [cb09213]
- Updated dependencies [a3ae00f]
  - @cotal-ai/workspace@0.88.0
  - @cotal-ai/core@0.88.0

## 0.87.0

### Patch Changes

- Updated dependencies [e84b6c6]
- Updated dependencies [c06cf5b]
- Updated dependencies [af82e8d]
- Updated dependencies [0f92fa4]
- Updated dependencies [5d686ff]
- Updated dependencies [970bf2d]
- Updated dependencies [9755079]
- Updated dependencies [70aa27b]
- Updated dependencies [e6bb48f]
  - @cotal-ai/core@0.87.0
  - @cotal-ai/workspace@0.87.0

## 0.86.0

### Patch Changes

- 69d3a0d: `cotal deliver --space <s> --dev-mint` now signs its dev cred with space `<s>`'s account. It used to pick the root's only space, so a root holding several spaces refused a correct `--space`, and a root holding one other space signed the cred with that space's account. A root with no account for `<s>` is now refused before any dial.
- Updated dependencies [598d0dd]
- Updated dependencies [be2c0d8]
- Updated dependencies [140c0d4]
- Updated dependencies [1d92ef7]
- Updated dependencies [91663dc]
- Updated dependencies [31dccc4]
- Updated dependencies [15043fa]
- Updated dependencies [1dd5baf]
- Updated dependencies [1fd3cb4]
- Updated dependencies [fba88b0]
- Updated dependencies [b7f4af7]
- Updated dependencies [7a2c574]
- Updated dependencies [664e9df]
- Updated dependencies [8d97d8a]
- Updated dependencies [830d66b]
- Updated dependencies [516c8f6]
- Updated dependencies [00f631a]
- Updated dependencies [ab30526]
- Updated dependencies [df063ef]
- Updated dependencies [958e6cb]
- Updated dependencies [ee42687]
- Updated dependencies [d4a745f]
- Updated dependencies [3c0a830]
- Updated dependencies [4f49cea]
- Updated dependencies [6d5462d]
- Updated dependencies [c2e7648]
- Updated dependencies [12344fb]
- Updated dependencies [1eaf6e3]
- Updated dependencies [3b93aa2]
  - @cotal-ai/core@0.86.0
  - @cotal-ai/workspace@0.86.0

## 0.85.0

### Patch Changes

- Updated dependencies [6e10d50]
- Updated dependencies [ff09b5c]
- Updated dependencies [7840cea]
- Updated dependencies [d5e7a87]
  - @cotal-ai/core@0.85.0
  - @cotal-ai/workspace@0.85.0

## 0.84.0

### Patch Changes

- Updated dependencies [6d48a0b]
- Updated dependencies [b4c8812]
- Updated dependencies [9229264]
  - @cotal-ai/core@0.84.0
  - @cotal-ai/workspace@0.84.0

## 0.83.0

### Patch Changes

- Updated dependencies [d663fa4]
  - @cotal-ai/core@0.83.0
  - @cotal-ai/workspace@0.83.0

## 0.82.2

### Patch Changes

- @cotal-ai/core@0.82.2
- @cotal-ai/workspace@0.82.2

## 0.82.1

### Patch Changes

- b526a5e: Stop local Windows managers and delivery daemons through an authenticated process-bound cleanup request, so immediate restart can acquire leases released by the previous generation. Keep identity checks, stop reservations and the existing one-shot agent-reap policy. Refuse older Windows daemons without this capability instead of force-terminating them without cleanup.
- Updated dependencies [9061234]
- Updated dependencies [423d250]
- Updated dependencies [b526a5e]
  - @cotal-ai/workspace@0.82.1
  - @cotal-ai/core@0.82.1

## 0.82.0

### Patch Changes

- Updated dependencies [4f52881]
- Updated dependencies [6afa12f]
- Updated dependencies [7c6c109]
- Updated dependencies [9a93a58]
  - @cotal-ai/core@0.82.0
  - @cotal-ai/workspace@0.82.0

## 0.81.1

### Patch Changes

- @cotal-ai/core@0.81.1
- @cotal-ai/workspace@0.81.1

## 0.81.0

### Patch Changes

- Updated dependencies [c166107]
  - @cotal-ai/core@0.81.0
  - @cotal-ai/workspace@0.81.0

## 0.80.0

### Patch Changes

- Updated dependencies [5417401]
- Updated dependencies [71e6311]
- Updated dependencies [3614fdd]
- Updated dependencies [e00402f]
- Updated dependencies [80f66fd]
- Updated dependencies [0835254]
  - @cotal-ai/core@0.80.0
  - @cotal-ai/workspace@0.80.0

## 0.79.0

### Patch Changes

- fbc3e2d: Whether a consumer info or delete found no consumer is now decided by one predicate, `isConsumerNotFound` in `@cotal-ai/core`, which accepts only the broker's structured `ConsumerNotFound` error. It no longer accepts a bare `name` of `ConsumerNotFoundError` or a string `code`, so the run journal's replay cleanup no longer swallows those shapes. The stream, KV scan, run wait, delivery `pending` and auth scanner sites use it in place of their own copies, and `isJetStreamMissing`, the structured check it builds on, is exported beside it.
- Updated dependencies [50747b1]
- Updated dependencies [fbc3e2d]
- Updated dependencies [c535d98]
- Updated dependencies [36b03b0]
- Updated dependencies [2bd492c]
- Updated dependencies [5e9a618]
- Updated dependencies [7cb89f9]
- Updated dependencies [db962ae]
- Updated dependencies [4aafb0d]
- Updated dependencies [92590e8]
- Updated dependencies [c03f2af]
- Updated dependencies [79ace0f]
  - @cotal-ai/workspace@0.79.0
  - @cotal-ai/core@0.79.0

## 0.78.1

### Patch Changes

- @cotal-ai/core@0.78.1
- @cotal-ai/workspace@0.78.1

## 0.78.0

### Patch Changes

- 87ef6f3: A hosted delivery `close()` whose lease release is in flight while the delivery connection drops now waits for the connection to reconnect, up to the broker-gone window (`COTAL_DELIVERY_BROKER_GONE_MS`, 15 seconds by default) counted from the drop, and repeats the release once on the reconnected connection before it decides. Before, a lease read or delete written to the dropped socket, or buffered while it was down, timed out after 5 seconds although the broker answered again, so `close()` rejected, every later `close()` and `drain()` returned that rejection, and a successor was refused until the bucket TTL expired the row. A release that still cannot be confirmed, including one whose connection does not come back within that window, still rejects.
- Updated dependencies [a7f39aa]
- Updated dependencies [981b567]
- Updated dependencies [8344353]
- Updated dependencies [f9a71ce]
- Updated dependencies [b9499b3]
- Updated dependencies [c2d8362]
- Updated dependencies [70fb24e]
- Updated dependencies [de3c0f7]
- Updated dependencies [a32e955]
- Updated dependencies [7d13389]
  - @cotal-ai/workspace@0.78.0
  - @cotal-ai/core@0.78.0

## 0.77.1

### Patch Changes

- @cotal-ai/core@0.77.1
- @cotal-ai/workspace@0.77.1

## 0.77.0

### Patch Changes

- Updated dependencies [6861390]
- Updated dependencies [7d1b600]
  - @cotal-ai/core@0.77.0
  - @cotal-ai/workspace@0.77.0

## 0.76.0

### Minor Changes

- d153172: The manager and the delivery daemon now name an injected `SecretStore` through one rule, `injectedSecretStoreIdentity` in `@cotal-ai/core`: the store's declared identity, else the coordinate in `COTAL_SECRET_STORE`, else a refusal. Each package kept its own copy before, so a change to one could have made the store challenge report two names for one shared store, and both now refuse an unnamed store with the same message. `reloadStoreIdentityOf` from `@cotal-ai/delivery` takes `{ injected: true, store }` or `{ injected: false, identity }`. The daemon's injected cred source no longer carries an identity, which nothing read and which was blank when `COTAL_SECRET_STORE` was unset. See the upgrading guide.

### Patch Changes

- e1c317e: The `startDeliveryService` handle's `close()` and `drain()` now reject when the instance did not give its shard lease back: the lease row is still held after the close, by another holder or because the release did not commit, or the broker could not confirm the release. They used to resolve in every case, so a host that started a successor at once could be refused with "a live lease already exists" without any prior signal. The rest of the teardown still runs, and the bucket TTL still expires a row the instance left. A failed start keeps its own error and logs a release that also failed.
- 9a7aec4: `cotal feedback-intake` now refuses a `--port` that is not a decimal number from 1 to 65535 before it probes the broker, with an error that names `--port`. An out-of-range port such as `70000` used to pass argument parsing, so the intake connected and announced itself on the mesh before `listen()` failed with `options.port should be >= 0 and < 65536`. A hex or exponent spelling such as `0x1f90` or `8080e0` was accepted and bound that port.
- Updated dependencies [58a725f]
- Updated dependencies [7829cbb]
- Updated dependencies [8e0876b]
- Updated dependencies [d85ca1a]
- Updated dependencies [20c93a1]
- Updated dependencies [715928c]
- Updated dependencies [a4b0467]
- Updated dependencies [08d92b7]
- Updated dependencies [35fdda8]
- Updated dependencies [7b34e9a]
- Updated dependencies [d153172]
- Updated dependencies [15d10c9]
- Updated dependencies [0eb8eff]
- Updated dependencies [ba76f78]
- Updated dependencies [f2a4bde]
- Updated dependencies [8be669e]
- Updated dependencies [42b28aa]
- Updated dependencies [720dbc3]
  - @cotal-ai/core@0.76.0
  - @cotal-ai/workspace@0.76.0

## 0.75.0

### Patch Changes

- ed0785d: `@cotal-ai/core` exports `isAccountNkey`, the shape rule for an account nkey public key, and every site in core, `@cotal-ai/auth` and `@cotal-ai/delivery` that checks an account public key calls it. The run admission and run attempt parsers now refuse an `accountPublicKey` that is not an account nkey as a bad request. They accepted any non-empty string before, which only the later comparison with the assigned account refused.
- Updated dependencies [6286d29]
- Updated dependencies [ed0785d]
- Updated dependencies [625659e]
- Updated dependencies [0c924f4]
- Updated dependencies [b48a740]
- Updated dependencies [597fa25]
- Updated dependencies [cb3a177]
- Updated dependencies [5f5196f]
- Updated dependencies [d269d1d]
  - @cotal-ai/core@0.75.0
  - @cotal-ai/workspace@0.75.0

## 0.74.0

### Patch Changes

- Updated dependencies [f3e6f95]
- Updated dependencies [328d59b]
- Updated dependencies [ac251fd]
- Updated dependencies [e3498d9]
  - @cotal-ai/core@0.74.0
  - @cotal-ai/workspace@0.74.0

## 0.73.0

### Patch Changes

- 3bcc701: The delivery package no longer ships the broker-probe verdict that native transport health replaced. `brokerGoneVerdict`, `classifyProbe`, `DescheduleSampler` and the probe constants had no caller in the daemon, which decides broker loss from its resident connection, so they are deleted with the smoke cells and mutations that graded only them. `LoopLagMeter` now takes its interval as a required argument.
- Updated dependencies [9873985]
  - @cotal-ai/core@0.73.0
  - @cotal-ai/workspace@0.73.0

## 0.72.1

### Patch Changes

- Updated dependencies [07fe6b3]
  - @cotal-ai/core@0.72.1
  - @cotal-ai/workspace@0.72.1

## 0.72.0

### Patch Changes

- 00defcd: `startDeliveryService` now builds its `HostedServiceHandle` from a result the delivery runner always returns, with no cast. The runner was typed `void | HostedServiceHandle` and the hosted entry narrowed it with `as HostedServiceHandle`, so a change that sent the hosted path into the CLI's run-until-signalled wait, or returned nothing on it, still typechecked and would have left `startDeliveryService` pending forever or resolving `undefined`. The CLI runner now owns that wait itself. Behaviour is unchanged.
- 80e54e4: The delivery daemon's transport health no longer assigns `expired = false` on a reconnect. The assignment ran only after the guard that returns while a credential expiry is pending, so it always wrote `false` over `false` and read as if a reconnect cleared an expiry. Only a proved credential adoption clears it, as before. Behavior is unchanged.
- Updated dependencies [c5a45ab]
- Updated dependencies [18e7e91]
  - @cotal-ai/core@0.72.0
  - @cotal-ai/workspace@0.72.0

## 0.71.0

### Patch Changes

- Updated dependencies [b9daf53]
- Updated dependencies [3518435]
- Updated dependencies [726a750]
- Updated dependencies [518351a]
  - @cotal-ai/core@0.71.0
  - @cotal-ai/workspace@0.71.0

## 0.70.2

### Patch Changes

- @cotal-ai/core@0.70.2
- @cotal-ai/workspace@0.70.2

## 0.70.1

### Patch Changes

- Updated dependencies [9c99ee5]
- Updated dependencies [da6dba0]
- Updated dependencies [032522a]
- Updated dependencies [5c6c92d]
- Updated dependencies [6d81d61]
- Updated dependencies [66a0f19]
- Updated dependencies [2be1384]
- Updated dependencies [25237f0]
- Updated dependencies [6bd6099]
- Updated dependencies [ed1e171]
  - @cotal-ai/core@0.70.1
  - @cotal-ai/workspace@0.70.1

## 0.70.0

### Patch Changes

- Updated dependencies [392bfeb]
- Updated dependencies [66df6c0]
- Updated dependencies [0ec35c2]
- Updated dependencies [015f805]
- Updated dependencies [2cbfe9c]
- Updated dependencies [1b11c4e]
- Updated dependencies [c088c5c]
- Updated dependencies [b413e2a]
- Updated dependencies [7986785]
- Updated dependencies [12bfc34]
- Updated dependencies [4dcfa0b]
- Updated dependencies [fd07b1e]
- Updated dependencies [8dc360c]
- Updated dependencies [cce8dad]
- Updated dependencies [c7e0c0a]
- Updated dependencies [2639a13]
- Updated dependencies [668f6b0]
- Updated dependencies [15b7920]
  - @cotal-ai/workspace@0.70.0
  - @cotal-ai/core@0.70.0

## 0.69.0

### Minor Changes

- 4500563: A filesystem SecretStore identity is now `{kind: "fs", root, id}`, where `id` is a random value the store records once in `store.id` inside its own directory. No key of a filesystem store and no `cotal deliver --creds` file may be that file under any name the filesystem resolves to it, compared by device and inode so a case-insensitive spelling or a link counts, and a `store.id` that is a symbolic link or holds anything but a lowercase UUID is refused, so neither a credential nor another key is ever published as the id. Two filesystem identities match only when both the root and the id match, so a manager on another host whose workspace root has the same path as the delivery daemon's no longer counts as the daemon's store, takes no daemon-credential renewal lease, and no longer blocks `cotal doctor auth --fix` on the broker host. A daemon answer with no `id` is refused, so the manager and the delivery daemon must run this release together. `FsSecretStore` takes the root its identity names as its second constructor argument instead of a full identity.

### Patch Changes

- cd45352: `docs/delivery-daemon.md` now describes the broker watch the delivery daemon runs. It no longer says a two-second authenticated broker probe is the active watch; after its start-up reachability check the daemon opens no other connection to check the broker. The page names the disconnect that starts the clock, the window (`COTAL_DELIVERY_BROKER_GONE_MS`, 15 seconds by default) that credits time the daemon itself was stalled, the absolute backstop (`COTAL_DELIVERY_BROKER_GONE_BACKSTOP_MS`, four times the window by default), the exit line each one logs, and how an expired credential is handled. No behavior changes.
- Updated dependencies [f5cb8e1]
- Updated dependencies [2d45766]
- Updated dependencies [03a7405]
- Updated dependencies [a256e2f]
- Updated dependencies [3f3d04a]
- Updated dependencies [4500563]
- Updated dependencies [5eb1e24]
- Updated dependencies [69232cd]
- Updated dependencies [02c0a2d]
- Updated dependencies [93716c3]
- Updated dependencies [3a1716d]
- Updated dependencies [9772fd4]
- Updated dependencies [06429be]
- Updated dependencies [adab793]
- Updated dependencies [d29d4d3]
- Updated dependencies [539266a]
- Updated dependencies [b584718]
- Updated dependencies [0c5b205]
- Updated dependencies [98d2b41]
  - @cotal-ai/workspace@0.69.0
  - @cotal-ai/core@0.69.0

## 0.68.0

### Patch Changes

- Updated dependencies [6141e7b]
- Updated dependencies [4120c97]
- Updated dependencies [218006f]
- Updated dependencies [681c5b0]
- Updated dependencies [585fdb2]
- Updated dependencies [a5256fd]
- Updated dependencies [0d806ae]
- Updated dependencies [9b439e8]
- Updated dependencies [41a7e66]
- Updated dependencies [f018376]
- Updated dependencies [6a1789b]
- Updated dependencies [237c813]
  - @cotal-ai/core@0.68.0
  - @cotal-ai/workspace@0.68.0

## 0.67.0

### Patch Changes

- Updated dependencies [48f18d0]
- Updated dependencies [e85e1fd]
- Updated dependencies [55061ff]
- Updated dependencies [5b0da88]
- Updated dependencies [e65ec69]
- Updated dependencies [79e5268]
- Updated dependencies [bb0b14e]
- Updated dependencies [3069425]
- Updated dependencies [ae5b3cd]
- Updated dependencies [954a78b]
- Updated dependencies [f389576]
- Updated dependencies [562a56b]
  - @cotal-ai/core@0.67.0
  - @cotal-ai/workspace@0.67.0

## 0.66.1

### Patch Changes

- Updated dependencies [568f718]
  - @cotal-ai/workspace@0.66.1
  - @cotal-ai/core@0.66.1

## 0.66.0

### Patch Changes

- Updated dependencies [a07f732]
- Updated dependencies [be53e2d]
- Updated dependencies [658c1b8]
- Updated dependencies [af779f9]
  - @cotal-ai/core@0.66.0
  - @cotal-ai/workspace@0.66.0

## 0.65.0

### Patch Changes

- Updated dependencies [ba5468d]
- Updated dependencies [451ffee]
- Updated dependencies [f01aa7c]
- Updated dependencies [2cef9e6]
  - @cotal-ai/core@0.65.0
  - @cotal-ai/workspace@0.65.0

## 0.64.0

### Patch Changes

- Updated dependencies [6c79419]
- Updated dependencies [d121d21]
  - @cotal-ai/core@0.64.0
  - @cotal-ai/workspace@0.64.0

## 0.63.0

### Patch Changes

- Updated dependencies [62ebc6b]
- Updated dependencies [22e210a]
- Updated dependencies [cb6a0bf]
- Updated dependencies [5738154]
- Updated dependencies [101c9b0]
- Updated dependencies [9d5cc09]
- Updated dependencies [c975258]
  - @cotal-ai/core@0.63.0
  - @cotal-ai/workspace@0.63.0

## 0.62.0

### Patch Changes

- Updated dependencies [bcf66d6]
- Updated dependencies [97a2382]
- Updated dependencies [877909b]
- Updated dependencies [5ef9a67]
- Updated dependencies [565036c]
- Updated dependencies [9236a12]
- Updated dependencies [b36bebf]
  - @cotal-ai/core@0.62.0
  - @cotal-ai/workspace@0.62.0

## 0.61.0

### Patch Changes

- @cotal-ai/core@0.61.0
- @cotal-ai/workspace@0.61.0

## 0.60.0

### Minor Changes

- 6ca4d8e: Add the platform control authority: a closed `platform-control` view, beside the unchanged human `manager-service` view, that lets a host platform run one pooled control manager per assigned account without a human session (SPEC §13.1, §13.6, §13.9). `startAuthService` takes an optional `platformControl: { observeAssignment }` input, and the returned handle then carries `platformControlAuthority`, a typed in-process door served on no listener. It issues the existing manager-service request family under a host-derived `p_` platform owner (`platformControlOwner`), reads the backend's assignment fresh on every call, reuses the registration proof, process epoch and all-duty renewal unchanged, confines maintenance to the assigned instance, and refuses `prepare` and `activate` while a named predecessor manager is still registered. It refuses IdP tokens, another account, a stale assignment, another owner's instance, unknown fields (a nested `session` field included) and the managed-agent kinds. `@cotal-ai/core` adds the `PlatformControlAuthorityRequest`, `PlatformControlInnerRequest`, `PlatformControlAuthorityResult` and `PlatformControlAssignment` types, the `p_` owner grammar, and an opt-in `allowPlatform` on the principal owner checks and on CONNZ attribution (`principalFromConnz`). Only the platform family's own boundaries opt in: the issuance gate row, the credential holder row, the eviction and liveness sweeps with the delivery daemon's executors, the manager goal-index scanner, the run driver caller, and, for the platform holder only, the retirement target, retained-validation target and admin caller parsers. The membership feed and the message drop guards still refuse a `p_` owner. Presence has no owner check, so a platform endpoint's roster card appears under its `p_` owner. `startAuthService` also forwards a trusted-host `standingRenewableTtlSeconds` to the authority plane. The human remote-supervision path is unchanged.

### Patch Changes

- Updated dependencies [3b616a2]
- Updated dependencies [6ca4d8e]
  - @cotal-ai/core@0.60.0
  - @cotal-ai/workspace@0.60.0

## 0.59.0

### Patch Changes

- b669a73: `cotal deliver` takes `--root <dir>` to name the workspace root it serves instead of inheriting it from the working directory. Without the flag, a workstation daemon started from a directory with no `.cotal/` above it now refuses at start and names the directory it searched from. It used to read its credential and registry from that directory, dial the broker, and only then refuse on a missing `$SYS` observer. `@cotal-ai/workspace` adds `requireCotalRoot`, the same walk as `findCotalRoot` without the fallback to the start directory.
- 972a76d: The delivery daemon now writes `• delivery: received SIGTERM, exiting (space <space>, shard <n>)` (or `SIGINT`) to its log before it tears down on a signal. A stop from `cotal down`, a service stop or Ctrl-C used to leave the log ending on routine work, which looked the same as a silent death. Every other deliberate exit already logged its reason. A SIGKILL, including the kernel OOM killer, still leaves no line.
- 350c87b: The delivery daemon no longer exits when a credential adoption arrives while it is still starting. Its lease turns ready before the membership feed, the timer writer and the lease watch are up, so a manager's boot-time `reloadCreds` could land in that window and reconnect the daemon's connection under the lease watch it was still creating, which then timed out and stopped the daemon. Until start-up finishes, `reloadCreds` is now refused with nothing adopted, and the renewal owner records that refusal. The next renewal pass or the daemon's own 75% re-read adopts the re-signed credentials.
- 06f48f4: CLI output is plain text when stdout is not a terminal or `NO_COLOR` is set to a non-empty value. The shared color helpers used to wrap every string in ANSI escapes, so `cotal --help`, `cotal status`, `cotal meshes` and the red error lines on stderr carried escapes into pipes and log files. The manager's and the delivery daemon's own always-on copies are gone; `cotal supervise` and `cotal feedback-intake` now print through the same helpers. The guided `cotal setup` and `cotal meshes add` prompts follow the same rule, so `FORCE_COLOR` now reaches them too. `FORCE_COLOR` turns color back on even when output is piped, unless it is `0` or `false`, and it takes precedence over `NO_COLOR`, the order Node uses.
- fb1bc26: Let a credentialed peer ask which plane is broken, instead of guessing at its own credentials

  The subjects that answer "is the manager alive" are owner-only, so a peer holding perfectly valid
  credentials could not ask. When its join or its send failed, that peer could not tell a credential
  problem from a dead manager, an unbound delivery daemon, or a broker that was entirely healthy, so
  every failure presented as a credential failure, because that was the only hypothesis it was able to
  form. A reporter running a 30-agent deployment for a week recorded six independent surfaces that each
  reported success over a failure, including a `pgrep` that matched its own command line and therefore
  failed in both directions. In every case diagnosis cost hours rather than minutes, and in every case
  the missing piece was the same: nothing could be asked whether it was alive by anyone who did not own
  it.

  A read-only liveness surface now answers that question. A peer sends a presence probe on
  `live.<plane>.<owner>.<actor>` and learns whether the manager and the delivery daemon have bound
  responders for the space. It is shaped like the Synadia micro protocol's `$SRV.INFO`, a well-known,
  read-only, presence-only request/reply probe, but it rides a Cotal subject inside the space rather
  than the literal `$SRV` tree, which sits outside per-space account isolation and outside every grant
  builder and subject audit the system already enforces.

  Presence is the whole answer. The reply carries the plane, one responder verdict and an opaque
  per-bind responder token (below), and nothing else: no holder, no pid, no workspace root, no
  runtime, no roster, and no instance id, since the token is minted from nothing and names no
  instance. That is why the probe is a
  request rather than a lease read: the manager's lease row carries the operator's filesystem path and
  a process id, so the responder reduces it to a single enum and the row never crosses the wire. A peer
  gains no read of either lease bucket, cannot probe under another principal's identity, and cannot
  subscribe the responder's serve filter to answer for a plane it does not own.

  Unknown stays first class, reusing the classifier `cotal status` already grades by. Only the broker's
  own no-responders answer becomes "unbound"; a timeout, a permission refusal or an unreadable reply
  all become "unknown", because each is a failure to find out, and reporting a failure to find out as
  health is the defect this surface exists to remove. A responder that cannot determine its own state
  says so rather than guessing, and a reply is never counted as health merely for having arrived.

  The reply also names which responder answered it, as an opaque per-bind token and not an identity.
  Manager instances coexist per instance id, each responder answers only about itself, and the queue
  group hands one probe to one arbitrary member, so two instances holding opposite verdicts made
  identical probes alternate with nothing in the answer to say a second instance existed. With the
  token a caller that probes more than once can tell two responders apart from one responder that
  changed state. One probe still samples one responder and cannot report a split by itself.

  SPEC §6.1 defines the `live` subjects, the `LivenessAnswer` reply and its grading, and the
  message-flow docs page describes them.

  A remote manager can now answer the probe it already binds. It runs the same start path as a local
  supervisor, so it binds the manager plane's responder, and its credential carried neither the serve
  subscription nor the bounded reply row. The subscription was denied and a peer asking about the
  manager plane received the broker's own no-responders answer, which grades "unbound": a definite
  verdict about a plane that was in fact bound, produced by a gap in a credential. Both rows are now
  on that profile, pinned to the supervisor actor that does the serving.

  The responder's rejection notice for a reply target outside the sender's own subtree now travels on
  the endpoint's non-fatal warning channel. It was emitted on the `error` channel, and Node's
  `EventEmitter` rethrows an `error` emitted with no listener attached, so an embedder that had not
  attached one ended its process when a peer sent a probe naming such a target. The plane was then
  genuinely unbound and the next probe reported it as such, so the notice manufactured the state it
  described. The guard's behaviour is unchanged: the frame is dropped and the responder keeps serving.

- 438e9ed: Close the pid record publish window. A launcher that died between removing the old identity pin and publishing the new pidfile left the old pid with no pin, which teardown signalled with only a legacy warning, even when the removed pin had been refusing a reused pid. The publish now renames a bridge pin holding the old and the new record's lines before the pidfile commit, and teardown checks the pidfile's pid against its own line, so every crash point leaves the old or the new complete record. Publishes of one pidfile are serialized by a lock, so a launcher and the daemon it starts can no longer overwrite each other's bridge or settled pin. A publish that cannot read a start token for the new process gives it a `-` pin line, so a crash after the commit reads the legacy record it was publishing, never the new pid beside the old pin. Replacing a legacy record carries its line as `-`, so an interrupted replace leaves it legacy, never torn. Teardown and a daemon's exit cleanup remove a record under the same lock, and only while the pidfile still names the pid they stopped, so a stop that races a publish can no longer leave the new pidfile with no pin. `removeIdentityPin` is deprecated in favor of `removePidPair` and stays exported unchanged for one minor line.
- aa12a1a: Gate reconciliation no longer scales with credential family size. `cotal reconcile-gate`, manager boot self-heal and remote manager maintenance revoke the family's ledger rows 16 at a time, then verify-evict every distinct holder in one shared scan, KICK and verify sweep through the new `evictPrincipals` delivery-admin verb instead of one connection and one sweep per holder. The sweep keeps up to 16 KICK requests in flight, so a family whose holders are still connected no longer pays one broker round trip per connection. Holders a sweep verifies are still recorded durably when another holder is not verified, and an interrupted sweep records none.
- Updated dependencies [70bcfe3]
- Updated dependencies [1cf7f72]
- Updated dependencies [5bec8b2]
- Updated dependencies [6c01470]
- Updated dependencies [cfc3b95]
- Updated dependencies [b669a73]
- Updated dependencies [350c87b]
- Updated dependencies [608f5f4]
- Updated dependencies [43c4179]
- Updated dependencies [4a12111]
- Updated dependencies [569cb6f]
- Updated dependencies [b4c69bf]
- Updated dependencies [f485c49]
- Updated dependencies [5f13124]
- Updated dependencies [fb1bc26]
- Updated dependencies [c389563]
- Updated dependencies [06f48f4]
- Updated dependencies [eb2681e]
- Updated dependencies [fb1bc26]
- Updated dependencies [438e9ed]
- Updated dependencies [446ed23]
- Updated dependencies [15c16ff]
- Updated dependencies [8ce6be3]
- Updated dependencies [08194ec]
- Updated dependencies [aa12a1a]
- Updated dependencies [d90f9f2]
- Updated dependencies [499bd8a]
- Updated dependencies [569cb6f]
- Updated dependencies [d0b1da3]
- Updated dependencies [37075a2]
- Updated dependencies [8d8d69a]
- Updated dependencies [c7bfc2d]
- Updated dependencies [6145abc]
  - @cotal-ai/workspace@0.59.0
  - @cotal-ai/core@0.59.0

## 0.58.0

### Patch Changes

- 4aa8cf1: Add native-transport delivery health detection with explicit credential-expiry classification and regression coverage before replacing the daemon's periodic authenticated probe.
- 59a7e64: Expose an account-scoped delivery service handle with explicit store identity and per-context close while retaining the CLI daemon runner. Close membership connections after disconnected drains so stopped contexts cannot reconnect when the broker returns. Keep health failures during asynchronous delivery startup local to that context and close resources returned after a failed start.
- 576f622: A process's pidfile and its identity pin now publish as one rename-based transition, so a crash between the two writes never leaves a torn pair (old pid beside a new pin, or a new pid beside an old one). A crash still leaves one of the legacy shapes teardown already handles.
- 59672dd: Register the remaining hosted-runtime smoke entrypoints in stable CI fragments and report native assertion counts through canonical completion markers. Refresh the explicit-TLS call-site census. Make the resume fixture retain its first successful held-slot observation or require durable completion with a new epoch, and exercise completion before the probe as a separate regression gate.
- Updated dependencies [0589316]
- Updated dependencies [59a7e64]
- Updated dependencies [95ae645]
- Updated dependencies [fba1537]
- Updated dependencies [576f622]
- Updated dependencies [2457692]
- Updated dependencies [ee6de5d]
- Updated dependencies [e9ef5b3]
- Updated dependencies [7c54825]
- Updated dependencies [2c31f95]
- Updated dependencies [397bc60]
- Updated dependencies [7b3924c]
- Updated dependencies [1721738]
  - @cotal-ai/core@0.58.0
  - @cotal-ai/workspace@0.58.0

## 0.57.0

### Patch Changes

- 15b4664: Restore the handover scenario cell F of the delivery starvation suite is about. Since the daemon began acting on the lease-watch event rather than waiting for its renew tick, a running holder re-took a deleted row before the replacement had finished starting, so there was no loser and three cells passed by reading the holder's own lease. F now freezes the holder across the handover the way cell G already did. Two matching repairs alongside it: the four wordings a losing daemon uses are one constant, since the lease-watch exit says the key was read `as held by` someone where the cells matched only `is held by`; and the suite waits for `close` rather than `exit` before grading a transcript, because a losing daemon's last line is the one naming who took its shard.
- 42448fa: A DM send now reports the stored sequence and the recipient's status at send instead of a bare success, and `cotal deliver pending <name>` reads a recipient's held DMs from the broker.
- Updated dependencies [e7c702a]
- Updated dependencies [6f64bcc]
- Updated dependencies [42448fa]
- Updated dependencies [33357d9]
  - @cotal-ai/core@0.57.0
  - @cotal-ai/workspace@0.57.0

## 0.56.1

### Patch Changes

- Updated dependencies [6b76946]
  - @cotal-ai/core@0.56.1
  - @cotal-ai/workspace@0.56.1

## 0.56.0

### Patch Changes

- Updated dependencies [e506040]
- Updated dependencies [8dc7c92]
- Updated dependencies [99cad7b]
- Updated dependencies [1218786]
- Updated dependencies [ef8889d]
  - @cotal-ai/core@0.56.0
  - @cotal-ai/workspace@0.56.0

## 0.55.0

### Patch Changes

- 065717c: `cotal deliver` now resolves the broker for `--space` through the mesh registry: a registered space is dialed at its recorded broker (with the record's TLS requirement), a mismatching `--server` or a record for another workspace root is refused before any dial, and an unreachable recorded broker is reported with its URL and the remedy that fits the record's origin. Spaces with no record keep the local-mesh default, and the hosted (injected-store) daemon still learns its target from argv alone.
- 3e95455: `cotal deliver` no longer reports a refused lease write as "a live lease already exists". A CAS
  conflict against a genuinely live lease still gets that message; a permission denial on the lease
  write now names the refused operation and subject and says to use a credential holding the
  `delivery` profile. Any other acquire failure is reported by shard and message, distinct from both.
- Updated dependencies [888e9bc]
- Updated dependencies [810814b]
- Updated dependencies [8472dc3]
- Updated dependencies [f272f71]
- Updated dependencies [a83dd80]
- Updated dependencies [db9a969]
- Updated dependencies [d284ee6]
- Updated dependencies [4f48629]
- Updated dependencies [2e13607]
- Updated dependencies [d3d6742]
- Updated dependencies [fd58782]
- Updated dependencies [357af9f]
  - @cotal-ai/core@0.55.0
  - @cotal-ai/workspace@0.55.0

## 0.54.0

### Patch Changes

- Updated dependencies [e6badb8]
- Updated dependencies [34beea1]
- Updated dependencies [b4317fd]
  - @cotal-ai/core@0.54.0
  - @cotal-ai/workspace@0.54.0

## 0.53.0

### Patch Changes

- Updated dependencies [d1f9703]
- Updated dependencies [104921c]
- Updated dependencies [83617ab]
  - @cotal-ai/workspace@0.53.0
  - @cotal-ai/core@0.53.0

## 0.52.1

### Patch Changes

- Updated dependencies [5784ec9]
- Updated dependencies [f17791d]
  - @cotal-ai/core@0.52.1
  - @cotal-ai/workspace@0.52.1

## 0.52.0

### Patch Changes

- 2e7558d: `Part`'s data arm is `{ kind: "data"; data: unknown }` no longer: `data` is now the exported `JsonValue` (null, boolean, finite number, string, an array of JSON values, or a plain object of JSON values), and every publish path (`unicast`, `multicast`, `anycast`, `multicastExpecting`) refuses a non-JSON value at ANY depth at runtime with a named error that names the offending member's path (e.g. `data[2].at is not a JSON value`). Before, a value `JSON.stringify` silently rewrote could reach the wire: `undefined` became a keyless `{"kind":"data"}` row that history returned while Plane-3 durable delivery terminated it as malformed, and `NaN`, `Infinity`, `Date`s, sparse arrays, `Map`s, and `Buffer`s were rewritten to values a reader cannot distinguish from real ones; nested bigints and cycles threw from stringify instead of the named error. A `data` part carrying `null` or any other JSON value is unchanged. SPEC §5 states the rule. The delivery daemon's feedback intake keeps publishing its record as a data part with type declarations only (no runtime change). Refs #1404.
- fe81419: The delivery daemon now watches its own shard lease key with a KV watch and quiesces at the delivery latency of that row's update instead of waiting for its next renew tick, so a takeover no longer leaves two processes serving one shard for up to a full renew period. The delivery credential gains the read-axis consumer rows on the lease bucket that the watch's ordered consumer needs.
- Updated dependencies [5ee8eef]
- Updated dependencies [2e7558d]
- Updated dependencies [5b2c19f]
- Updated dependencies [d69aefd]
- Updated dependencies [b3db3a2]
- Updated dependencies [c44aaf8]
- Updated dependencies [fe81419]
- Updated dependencies [93b42cd]
- Updated dependencies [a069948]
- Updated dependencies [cf5a5cb]
- Updated dependencies [ab0808c]
- Updated dependencies [6b375c8]
  - @cotal-ai/core@0.52.0
  - @cotal-ai/workspace@0.52.0

## 0.51.0

### Patch Changes

- ade42d5: A complete observer scan that matches no connection answers verified-gone without loading or dialling the evictor credential. A live match still requires it, and an incomplete scan stays unverified (#1808).
- Updated dependencies [db18070]
- Updated dependencies [64d723e]
- Updated dependencies [ade42d5]
- Updated dependencies [4f153ab]
- Updated dependencies [eb65c9b]
- Updated dependencies [314a12c]
- Updated dependencies [4dd4b90]
- Updated dependencies [92a8938]
- Updated dependencies [ec8649b]
- Updated dependencies [949d4d1]
- Updated dependencies [949d4d1]
- Updated dependencies [f50e20d]
- Updated dependencies [a0c8a59]
- Updated dependencies [c18c055]
- Updated dependencies [f178611]
- Updated dependencies [21407fd]
- Updated dependencies [26d864b]
  - @cotal-ai/core@0.51.0
  - @cotal-ai/workspace@0.51.0

## 0.50.1

### Patch Changes

- Updated dependencies [c499a85]
  - @cotal-ai/core@0.50.1
  - @cotal-ai/workspace@0.50.1

## 0.50.0

### Minor Changes

- 44cdcc2: Make the delivery daemon own its liveness record

  `delivery.<space>.pid` was written only by the CLI launcher, so a daemon started by any other route,
  a container entrypoint, systemd, or an operator running `cotal deliver --space <space>`, left
  whatever was on disk untouched and every reader believed it. On a reporting mesh the record named a
  pid that had been dead for four days while the daemon ran under a different one.

  That is not only an under-report. `cotal down` decides what to stop from the same record, and
  `mayBeRunning` is the guard that must fail closed so `cotal down nats` cannot take the broker away
  from a live dependant. A record naming a dead pid satisfies that guard: it supplies the
  proof-of-death the guard asks for, so a live delivery daemon reads as clear and the broker goes out
  from under it.

  The daemon now writes its own record and removes it, with the identity pin, when it exits. The write
  happens once the single-flight shard lease is held, and not before: a daemon that loses that lease
  refuses to bind and exits, so writing on entry would let a loser overwrite the live holder's record
  on its way out. It is written before the Plane-3 bind so an operator can still stop a daemon whose
  bind hangs; readiness is a separate fact the lease's own flag already carries.

  Readers no longer believe a pid merely because it is alive. The delivery record's liveness gains the
  `foreign` state the manager's already had, for the same reason: a record that outlived its daemon is
  eventually re-pointed at an unrelated process by pid reuse, and `kill(pid, 0)` alone reports that
  stranger as a healthy daemon forever. A live pid is trusted only once its command line has been read
  and names the daemon, and `cotal down` never signals a live process that is provably not one.
  Attribution only downgrades on proof, so a platform with no argv source, an unreadable process, or
  one that exits during the read all behave exactly as before.

- 840e641: Stop the delivery daemon from removing itself when the host is busy. The daemon is coupled to the broker and exits when the broker is gone, but it decided that from elapsed wall-clock time alone, and a clock cannot tell "the broker is gone" from "this process did not get scheduled". Under local CPU starvation the two are indistinguishable: the poll's interval does not fire, so the window ages with no probe having failed; and when a probe does run, a process that cannot get scheduled cannot complete a handshake, so a live server reads as a dead one. Plane-3 therefore went away exactly when load was highest, which is when messages queue up and operators are coordinating.

  The exit predicate now depends only on evidence the daemon actually gathered. It measures the gap between consecutive firings of its own timer and credits the excess back as local scheduler lag rather than counting it against the broker; it counts probes that ran to completion and refused within the time the server was actually given, instead of time that merely passed; it reads its own still-open connection to that broker as positive evidence WITHIN the hard backstop, since a fresh handshake that cannot complete to an address it is currently connected to says nothing about the server, but that socket is cached client state that can stay open for minutes after a broker dies silently, so it defers nothing once the bound is reached; and a probe that rejects is recorded as an unanswered question rather than swallowed. On a starvation diagnosis the daemon reports degraded, keeps serving, and clears the state when the broker answers again.

  Judging a probe needed two rules, because starvation reaches a probe in two shapes. The loud one is an answer so far past its own deadline that the deadline plainly was not enforced against the server, which is what the incident captured directly: a refusal at 2554ms against a 1000ms budget, with the broker answering immediately either side of it. The quiet one is the shape a busy host actually produces most of the time, and it is invisible to a clock: the process issues a connect, is taken off the CPU, and its deadline timer fires the instant it is scheduled again, so the elapsed time looks like an ordinary prompt timeout while the server was given a fraction of its second. Each probe therefore watches a short timer's own lateness for its duration and subtracts the time this process spent off the runqueue before the refusal is judged, because a refusal is only evidence about the server if the server had the time the deadline promised it.

  That subtraction is bounded so it cannot become a blanket excuse. A dead port answers in about a millisecond, so it never reaches its budget at all and stays a plain negative however starved the host is. The two readings differ only in whether the answer beat the budget, which is what keeps "this host is busy" from turning into "no refusal counts".

  The guarantees that made the exit worth having are unchanged. A genuinely dead broker still ends the daemon on the same window and just as fast, because a dead port refuses immediately and the daemon's own connection to it closes. The starvation credit is bounded by a hard backstop that is consulted first and cannot be deferred by any other signal, so the repair can never become a daemon that outlives its broker.

  A failed lease renewal is likewise a question rather than a verdict now. The daemon re-reads the key: another daemon's row means it exits, a missing row is repaired by an atomic create that arbitrates on its own terms, and its own row means it carries on. What it does NOT do is keep serving while it works that out. Whether the process should live and whether it may serve are separate questions with different answers, and conflating them would replace an availability bug with a worse one: a compare-and-swap keeps one lease row, not one server, so a daemon still consuming the fan-out durable and answering `ctl.delivery` across that arbitration can share both with the replacement that just won the shard. It therefore unbinds fan-out, the inbox reader and both control responders BEFORE asking, withdraws its readiness claim while it is quiet, and re-arms only on proof, its own row on a re-read, or a won create. A broker that cannot be asked leaves it alive and silent, because not being able to ask is not permission to keep acting. Those quiet periods are recoverable under the daemon's own power: the evidence that ends them is the same evidence that proves they were unnecessary.

  Two smaller defects were found while grading that path rather than by reading it. A re-acquired lease was never flipped back to ready, so a daemon that had recovered served correctly while every readiness waiter in the space timed out against a permanently not-ready row. And the ownership re-read reported the daemon's cached revision rather than the broker's, under a comment asserting the record carries none; it does, and a renew whose write landed with only its reply lost left that token permanently one behind, refusing every later compare-and-swap over a sequence the daemon had moved itself.

  A daemon could not prove its own lease row was its own. The ownership test compared the row against the bare connection key while the endpoint rewrites the card id to its principal dot-form and stamps THAT, so the "this row is mine" answer was unreachable: a daemon re-reading after a failed renew did not recognise its own record, exited naming itself as the thief, and since that path drops the revision the release freed nothing. Comparing principals instead is also wrong, and the suite caught it where reading did not: the daemon's cred is a file every restart re-reads, so a replacement presents the SAME principal as the process it replaced, and a displaced daemon would read its successor's row as its own, keep serving a shard it had lost, and release the live holder's row on the way out. A row is now proven ours by holder AND a per-run incarnation, so a successor's row is never adopted.

  An ordinary stop could strand the shard, with no starvation and no broker fault involved. The daemon creates its lease row early in start-up and used to register its signal handlers only after binding Plane-3, flipping the row ready, and awaiting the membership feed and timer writer. A stop signal in between took the default action: immediate death, no release, the row claiming the shard with no process behind it until the bucket TTL expired, after which the next `cotal up` was refused outright and the shard was unservable by anyone. This was previously masked by a readiness wait that did not name whose readiness it was waiting for; correcting that wait made `cotal up` return the instant the row appears, and exposed it. Handlers are now armed the statement after the shard becomes the daemon's, a start-up fault in the same window releases the shard while still reporting the error and a non-zero exit, and shutdown releases against the broker's revision rather than the token the process happened to be holding, which a readiness write is enough to leave one step behind.

  `smoke:delivery-broker-coupling` was carried as untriaged debt and was grading nothing. It spawned the daemon without a `$SYS` observer cred and from a working directory whose root walk climbed out of the repo, so the daemon refused during startup, and that refusal satisfied the suite's own "exits when the broker is gone" assertion. It is now provisioned, pinned to a scratch workspace, required to name the reason it exited rather than merely to exit, and gated in CI.

### Patch Changes

- Updated dependencies [ba91ad5]
- Updated dependencies [06eccc3]
- Updated dependencies [6f248ac]
- Updated dependencies [5e23b1d]
- Updated dependencies [44cdcc2]
- Updated dependencies [6cc504b]
- Updated dependencies [87dda9f]
- Updated dependencies [fc6f0b1]
- Updated dependencies [aaedc42]
- Updated dependencies [4ab8b4b]
- Updated dependencies [fe813fe]
- Updated dependencies [55dae63]
- Updated dependencies [7df3498]
- Updated dependencies [438c629]
- Updated dependencies [a211c52]
  - @cotal-ai/workspace@0.50.0
  - @cotal-ai/core@0.50.0

## 0.49.0

### Minor Changes

- b00f3c1: Refuse a two-root daemon-credential composition at construction. The manager challenges the delivery daemon's reload-store identity before the first remint, and the refusal names both stores. Fingerprint-only reloadCreds stays once both sides read one SecretStore. A store declares its authority identity, or an injected adapter names its coordinate in COTAL_SECRET_STORE on both processes.

### Patch Changes

- Updated dependencies [a9c9849]
- Updated dependencies [b0aeca4]
- Updated dependencies [348b8b7]
- Updated dependencies [9a334ae]
- Updated dependencies [18f3df0]
- Updated dependencies [9ff5c22]
- Updated dependencies [cf6ced5]
- Updated dependencies [36d1779]
- Updated dependencies [e3f2d21]
- Updated dependencies [062881a]
- Updated dependencies [159c5f0]
- Updated dependencies [c9ea091]
- Updated dependencies [5079c89]
- Updated dependencies [5395c7c]
- Updated dependencies [6fd855f]
- Updated dependencies [186fc62]
- Updated dependencies [1636927]
- Updated dependencies [dd6fea0]
- Updated dependencies [6fb1d64]
- Updated dependencies [b00f3c1]
- Updated dependencies [13f29e1]
  - @cotal-ai/core@0.49.0
  - @cotal-ai/workspace@0.49.0

## 0.48.2

### Patch Changes

- @cotal-ai/core@0.48.2
- @cotal-ai/workspace@0.48.2

## 0.48.1

### Patch Changes

- @cotal-ai/core@0.48.1
- @cotal-ai/workspace@0.48.1

## 0.48.0

### Patch Changes

- Updated dependencies [b6c843f]
  - @cotal-ai/core@0.48.0
  - @cotal-ai/workspace@0.48.0

## 0.47.1

### Patch Changes

- @cotal-ai/core@0.47.1
- @cotal-ai/workspace@0.47.1

## 0.47.0

### Patch Changes

- @cotal-ai/core@0.47.0
- @cotal-ai/workspace@0.47.0

## 0.46.0

### Patch Changes

- Updated dependencies [9d745af]
- Updated dependencies [18a0024]
  - @cotal-ai/core@0.46.0
  - @cotal-ai/workspace@0.46.0

## 0.45.0

### Patch Changes

- Updated dependencies [299a353]
- Updated dependencies [38d7bb7]
  - @cotal-ai/core@0.45.0
  - @cotal-ai/workspace@0.45.0

## 0.44.0

### Patch Changes

- @cotal-ai/core@0.44.0
- @cotal-ai/workspace@0.44.0

## 0.43.0

### Patch Changes

- Updated dependencies [890d08a]
- Updated dependencies [e5412a1]
- Updated dependencies [7ff0c21]
  - @cotal-ai/core@0.43.0
  - @cotal-ai/workspace@0.43.0

## 0.42.0

### Minor Changes

- a87709c: Every cotal-lang effect now performs on the mesh: the durable-action group is built end to end and
  the not-yet-durable seam is gone.

  `spawn` submits a real manager goal and returns the allocated seat's handle, and meters the
  agent's `permits` (`turns`, `wallClock`; the turn that would exceed one is L4001, and a budget the
  host cannot meter is refused at spawn); `conclave` opens a scoped sub-team as durable membership
  rows; `ask` parks schema-checked pauses answered through `cotal run answer` and tells the agent
  over the turn relay, one relay per attempt carrying the schema, the attempt and the previous
  refusal, which every connector's intake renders with the answer command; `monitor` registers the
  handle on its journal entry and `wait(down)` reads a monitored incarnation's death off presence
  liveness, refusing an agent nobody monitored.
  `turn` rides a new pull-shaped manager relay: the manager serves `turn` (targeted, the
  despawn/input reach) plus `turn-pending` and `turn-yield` (self reach, manager contract revision
  10), holds the payload on the goal-index note, pins the goal to the seat's incarnation, and denies
  at a goal-bound deadline hold; the seat side (all connectors) pulls pending turns, surfaces them
  two-phase into host context, auto-yields `done` when the host turn ends, and yields `blocked` or
  `handoff` through the new `cotal_yield` tool; the run client renders context with pending notices,
  arms its own pause on the acceptance's deadline as the L4003 authority, watches presence as the
  L4002 authority (a death the manager marks on the deadline terminal reads the same way), and
  honors handoffs (L4005/L4004 validation, the `handoffFrom` goal chain); the manager shows a seat
  one turn at a time. The relay holds on an auth mesh: the agent baseline gains the self-mode
  `turn-pending` and `turn-yield` rows, the operator seat-write set (`control-caller-admin`, the
  `admin` capability) gains `turn` beside `input`, and the manager mints the deadline hold's
  schedule over its serve connection and owner-expires the hold once due instead of reading a
  fire it holds no grant for. `wait(replied)` observes the run's own turn terminals as a level, and never a
  turn the run itself ended without an accepted yield. A `spawn` may bind a logical worktree: the
  validator rejects two literal-worktree spawns in one concurrent scope (L3022, named branch
  functions included) and the runtime claims a tree before it submits, refusing a second spawn into
  a tree held by a live seat or by a spawn in flight (L4008), with sequential reuse the moment the
  holder's presence lapses. A spawn refused at accept is L4000 (L4001 for seat capacity) and one
  whose seat never came up is L4002; an `ask` whose deadline passes with no conforming record is
  L4006; a fork copies a spawn that said `onFork: "adopt"` and refuses one that would have to
  respawn (L5019). The run driver re-issues
  recorded-but-undischarged cancellations at adoption, so recovery does not wait for completion to
  release a dead loser's seat, pause, or tree. A migration's `--adopt <handle>` hands the orphaned
  seat to the edited program's next spawn of that persona, and `--release <handle>` despawns it at
  commit through the run's own discharge; both name the agent the step spawned, and a spawn that
  produced none is an orphan like a sleep; the adopting spawn binds the orphaned spawn's goal as
  its own, so a resume re-reads the seat and a cancellation despawns it. A turn accept the manager
  cannot finish unwinds to a failed terminal on its bound goal, and a retry of it is refused naming
  that terminal. The delivery daemon hosts the checkpoint timer writer, so mediated deadlines fire
  with no suite pump.

### Patch Changes

- Updated dependencies [a87709c]
  - @cotal-ai/core@0.42.0
  - @cotal-ai/workspace@0.42.0

## 0.41.4

### Patch Changes

- @cotal-ai/core@0.41.4
- @cotal-ai/workspace@0.41.4

## 0.41.3

### Patch Changes

- Updated dependencies [436f7d4]
  - @cotal-ai/core@0.41.3
  - @cotal-ai/workspace@0.41.3

## 0.41.2

### Patch Changes

- @cotal-ai/core@0.41.2
- @cotal-ai/workspace@0.41.2

## 0.41.1

### Patch Changes

- @cotal-ai/core@0.41.1
- @cotal-ai/workspace@0.41.1

## 0.41.0

### Patch Changes

- Updated dependencies [de258fb]
- Updated dependencies [bac1e00]
- Updated dependencies [5ec7feb]
  - @cotal-ai/core@0.41.0
  - @cotal-ai/workspace@0.41.0

## 0.40.0

### Patch Changes

- @cotal-ai/core@0.40.0
- @cotal-ai/workspace@0.40.0

## 0.39.1

### Patch Changes

- @cotal-ai/core@0.39.1
- @cotal-ai/workspace@0.39.1

## 0.39.0

### Patch Changes

- Updated dependencies [2277e28]
  - @cotal-ai/core@0.39.0
  - @cotal-ai/workspace@0.39.0

## 0.38.0

### Patch Changes

- Updated dependencies [21d9552]
  - @cotal-ai/workspace@0.38.0
  - @cotal-ai/core@0.38.0

## 0.37.0

### Minor Changes

- 00ac9d9: manager: refuse a manager-role spawn of a persona without the spawn capability. A persona defined over the wire (`cotal_persona`) carries no `capabilities:` line (the write path is content-only by design), and `cotal_spawn` takes a free-form `role`, so a wire-defined persona could be spawned with `role: "manager"` and join presenting as a manager whose credential cannot reach the control plane, silently, until the seat first tried to seat a worker (issue #966). The manager now refuses that spawn at accept, before any provisioning, naming the remediation for both authors: an operator adds `capabilities: [spawn]` to the persona file; a peer-defined persona cannot declare capabilities and must ask an operator. The guard keys on the effective role (a spawn-time role override wins over the file's, mirroring existing precedence) and leaves every non-manager spawn untouched. `cotal_spawn`'s `role` argument documents the requirement. Capabilities remain non-declarable over the wire: the closed `define-persona` input schema is unchanged and still guarded by `smoke:persona-input-closed`.

### Patch Changes

- 31443f1: Make package-filtered test commands run counted assertions instead of succeeding without tests.
- 959b596: Validate workstation and injected scan credentials against the delivery daemon's account before endpoint construction or singleton lease admission.
- 7e45495: Make every shipped endpoint consumer explicitly surface or ignore recoverable warnings so retry and renewal failures no longer disappear silently.
- b323861: Prevent a wrong-root delivery daemon from acquiring and renewing the singleton lease before it validates that its scan credentials belong to the account it serves.
- Updated dependencies [e5e68ed]
- Updated dependencies [c31de91]
- Updated dependencies [d4779db]
- Updated dependencies [6926b34]
- Updated dependencies [d2c0fd3]
- Updated dependencies [7e45495]
- Updated dependencies [135ddaf]
- Updated dependencies [e703873]
- Updated dependencies [6c1cefe]
- Updated dependencies [00ac9d9]
- Updated dependencies [c09d750]
- Updated dependencies [b20644b]
- Updated dependencies [74c9a1b]
- Updated dependencies [bfd650c]
- Updated dependencies [e6c6947]
- Updated dependencies [b36bf50]
- Updated dependencies [3cc980d]
- Updated dependencies [9021896]
- Updated dependencies [d94b617]
- Updated dependencies [eb3b429]
- Updated dependencies [17046ac]
- Updated dependencies [b7b932e]
- Updated dependencies [8eff985]
- Updated dependencies [b88edd9]
- Updated dependencies [063151b]
  - @cotal-ai/core@0.37.0
  - @cotal-ai/workspace@0.37.0

## 0.36.0

### Patch Changes

- 7c5995b: Key per-tenant material per space instead of per root. The five root-scoped kinds (the `$SYS` cred pair, `membership.json`, `membership-rw.creds`, `delivery.creds`) and every per-agent standing secret now live under `space.<hex>/` segments, migrated on first touch through one choke point that refuses — loudly, with an honest remedy — on any root it cannot show to hold a single tenant. `space rm`'s step-7 reaps land with their step-1 preconditions ahead of the verb itself. Also: the delivery daemon's `$SYS` repair advice now asks the guard instead of printing commands that refuse on the roots that need them, expired user bearers stop being re-presented on reconnect (with the retry bounded), and `agentSecretKeyForFile` takes the caller's space and checks the recorded path against it, so a stored path can no longer address another tenant's material.
- Updated dependencies [7c5995b]
  - @cotal-ai/core@0.36.0
  - @cotal-ai/workspace@0.36.0

## 0.35.0

### Patch Changes

- Updated dependencies [4919a53]
  - @cotal-ai/workspace@0.35.0
  - @cotal-ai/core@0.35.0

## 0.34.0

### Patch Changes

- Updated dependencies [22c3182]
  - @cotal-ai/core@0.34.0
  - @cotal-ai/workspace@0.34.0

## 0.33.9

### Patch Changes

- @cotal-ai/core@0.33.9
- @cotal-ai/workspace@0.33.9

## 0.33.8

### Patch Changes

- @cotal-ai/core@0.33.8
- @cotal-ai/workspace@0.33.8

## 0.33.7

### Patch Changes

- Updated dependencies [576ac7d]
- Updated dependencies [7119b4c]
  - @cotal-ai/core@0.33.7
  - @cotal-ai/workspace@0.33.7

## 0.33.6

### Patch Changes

- @cotal-ai/core@0.33.6
- @cotal-ai/workspace@0.33.6

## 0.33.5

### Patch Changes

- @cotal-ai/core@0.33.5
- @cotal-ai/workspace@0.33.5

## 0.33.4

### Patch Changes

- Updated dependencies [1858932]
  - @cotal-ai/core@0.33.4
  - @cotal-ai/workspace@0.33.4

## 0.33.3

### Patch Changes

- @cotal-ai/core@0.33.3
- @cotal-ai/workspace@0.33.3

## 0.33.2

### Patch Changes

- Updated dependencies [ffdde4d]
  - @cotal-ai/core@0.33.2
  - @cotal-ai/workspace@0.33.2

## 0.33.1

### Patch Changes

- @cotal-ai/core@0.33.1
- @cotal-ai/workspace@0.33.1

## 0.33.0

### Patch Changes

- Updated dependencies [ba74c84]
  - @cotal-ai/core@0.33.0
  - @cotal-ai/workspace@0.33.0

## 0.32.0

### Patch Changes

- @cotal-ai/core@0.32.0
- @cotal-ai/workspace@0.32.0

## 0.31.0

### Patch Changes

- Updated dependencies [4ef59c3]
  - @cotal-ai/core@0.31.0
  - @cotal-ai/workspace@0.31.0

## 0.30.2

### Patch Changes

- @cotal-ai/core@0.30.2
- @cotal-ai/workspace@0.30.2

## 0.30.1

### Patch Changes

- Updated dependencies [aea08f9]
  - @cotal-ai/core@0.30.1
  - @cotal-ai/workspace@0.30.1

## 0.30.0

### Patch Changes

- Updated dependencies [0e673ff]
- Updated dependencies [569f4d3]
- Updated dependencies [b282f70]
- Updated dependencies [0323f5b]
- Updated dependencies [ef01887]
- Updated dependencies [196dddb]
  - @cotal-ai/core@0.30.0
  - @cotal-ai/workspace@0.30.0

## 0.29.2

### Patch Changes

- Updated dependencies [8531c13]
  - @cotal-ai/core@0.29.2
  - @cotal-ai/workspace@0.29.2

## 0.29.1

### Patch Changes

- @cotal-ai/core@0.29.1
- @cotal-ai/workspace@0.29.1

## 0.29.0

### Patch Changes

- Updated dependencies [1f025c3]
  - @cotal-ai/core@0.29.0
  - @cotal-ai/workspace@0.29.0

## 0.28.2

### Patch Changes

- Updated dependencies [53f66c2]
  - @cotal-ai/core@0.28.2
  - @cotal-ai/workspace@0.28.2

## 0.28.1

### Patch Changes

- Updated dependencies [2a383fe]
  - @cotal-ai/core@0.28.1
  - @cotal-ai/workspace@0.28.1

## 0.28.0

### Patch Changes

- Updated dependencies [09b6a3b]
- Updated dependencies [b8ee849]
- Updated dependencies [9216d21]
- Updated dependencies [86f6b10]
- Updated dependencies [a84cb62]
- Updated dependencies [45db9f8]
- Updated dependencies [e377c7b]
- Updated dependencies [44738b2]
  - @cotal-ai/core@0.28.0
  - @cotal-ai/workspace@0.28.0

## 0.27.0

### Patch Changes

- Updated dependencies [900f630]
  - @cotal-ai/workspace@0.27.0
  - @cotal-ai/core@0.27.0

## 0.26.0

### Patch Changes

- Updated dependencies [aa1fe5f]
  - @cotal-ai/workspace@0.26.0
  - @cotal-ai/core@0.26.0

## 0.25.0

### Patch Changes

- Updated dependencies [636b4b8]
- Updated dependencies [c83e600]
- Updated dependencies [b501ec5]
- Updated dependencies [a087c2b]
- Updated dependencies [0b602e4]
- Updated dependencies [34caaf4]
- Updated dependencies [8e38835]
- Updated dependencies [6959679]
  - @cotal-ai/core@0.25.0
  - @cotal-ai/workspace@0.25.0

## 0.24.0

### Patch Changes

- Updated dependencies [b7cc4fa]
  - @cotal-ai/core@0.24.0
  - @cotal-ai/workspace@0.24.0

## 0.23.0

### Patch Changes

- Updated dependencies [5634356]
  - @cotal-ai/workspace@0.23.0
  - @cotal-ai/core@0.23.0

## 0.22.0

### Patch Changes

- Updated dependencies [57d3a57]
  - @cotal-ai/workspace@0.22.0
  - @cotal-ai/core@0.22.0

## 0.21.0

### Patch Changes

- Updated dependencies [4cf5f72]
- Updated dependencies [219d33c]
- Updated dependencies [9c2412c]
  - @cotal-ai/core@0.21.0
  - @cotal-ai/workspace@0.21.0

## 0.20.1

### Patch Changes

- Updated dependencies [2752fe7]
  - @cotal-ai/core@0.20.1
  - @cotal-ai/workspace@0.20.1

## 0.20.0

### Patch Changes

- @cotal-ai/core@0.20.0
- @cotal-ai/workspace@0.20.0

## 0.19.0

### Patch Changes

- 007a17b: `cotal up` now provisions the data-account half of the membership bundle on every run, not only when a space is first created, so a space provisioned before broker-sourced membership gains the graph feed without regenerating its auth. The delivery daemon's incomplete-bundle message now names the repair that matches the missing piece instead of always pointing at a system-account rotation.
- Updated dependencies [48c6631]
- Updated dependencies [10d9cd6]
- Updated dependencies [a1bc784]
- Updated dependencies [a7267b3]
- Updated dependencies [ce1c248]
- Updated dependencies [5e95736]
- Updated dependencies [19931dd]
- Updated dependencies [6074c26]
- Updated dependencies [24687a3]
- Updated dependencies [17f14be]
- Updated dependencies [87c4130]
- Updated dependencies [cb9e1ad]
- Updated dependencies [c038730]
- Updated dependencies [758e1e3]
- Updated dependencies [be624af]
- Updated dependencies [8572a5d]
  - @cotal-ai/core@0.19.0
  - @cotal-ai/workspace@0.19.0

## 0.18.0

### Minor Changes

- 208ad1f: Add a guarded way out of an issuance gate left frozen by a crashed manager restart.

  When a manager restart is killed between deregistration and the successor's completion, the
  endpoint's issuance gate is left frozen under a registration operation whose holder no longer
  exists. Failing closed there is correct — it is what stops two incarnations serving at once — but
  until now nothing could lift it, so every subsequent restart failed the same way and the only exits
  were driving the internals by hand or discarding state.

  `cotal reconcile-gate` verifies the freeze-holder is gone, logs what it found, and then completes
  the dead operation exactly as the interrupted restart would have: revoke the credential family,
  verify-evict its holders, and reopen the gate at the unchanged coordinate with the generation
  advanced by one. It is a CLI command rather than a verb on the manager endpoint because the state
  it repairs is precisely "the manager cannot complete registration" — an endpoint-served repair
  would be unreachable exactly when it is needed.

  The affirmative check required a read half that did not exist. The only principal-scoped liveness
  was fused with the KICK inside `evictPrincipal`, so using it as a precheck would have killed a live
  holder before anything could refuse on its behalf. This adds a read-only `principalLiveness`
  delivery-admin verb (observer credential only, closed query, a reply bound to the exact principal
  asked about) reporting `live` / `gone` / `unknown` with scan completeness kept separate. Its sweep
  is the strict one the plane-liveness oracle already used — full reply validation plus the
  single-server proof — now extracted and shared by both, so a probe can never be laxer than the
  repair it authorizes.

  Every refusal names its condition (`holder-alive`, `holder-unknown`, `liveness-unestablishable`,
  `not-frozen`, `wrong-op-kind`, `no-gate`, `eviction-unverified`, `raced`). A timeout is
  unknowability rather than death, the probe is a precondition on top of the barrier's own verified
  eviction rather than a replacement for it, and there is no force flag and no path that discards
  gate state.

  Two defects in the shared `$SYS` scan surface were found while proving this and are fixed here,
  because the guarded command is only as good as the observation it stands on.

  A paginated CONNZ sweep could read a **lost later page as sweep-complete**. The first page comes
  back full with more promised, the next round is silent or answers with an empty page while its own
  total still says there is more, and the loop treated that as the end of the data. Since "complete
  sweep, principal not found" is the definition of verified-gone, a connection living on the page that
  was never delivered read as absent — so verified eviction could report gone for a principal that was
  alive. Both the read-only observation and the scan/kick/re-scan primitive had the same shape, which
  also meant the two of them were not the independent checks they looked like. A sweep now tracks
  which servers still owe it a page and fails closed when one stops delivering; a sweep that genuinely
  finishes across several pages still concludes gone, so nothing wedges.

  The delivery daemon's `$SYS` sweeps were **not bound to the account it serves**. All three
  delivery-admin executors resolved their scan account from the working directory at request time, and
  the detached daemon inherits its launcher's directory for life — so a daemon started from a tree
  that resolves a different mesh root would sweep a foreign account and answer a confident, wrong
  "gone". The root is now pinned once at start, and the account read from disk is cross-checked
  against the account the daemon's own credential authenticates as.

### Patch Changes

- Updated dependencies [0ab9b4d]
- Updated dependencies [208ad1f]
- Updated dependencies [665b378]
- Updated dependencies [4d14037]
- Updated dependencies [f6b8b27]
- Updated dependencies [d361951]
  - @cotal-ai/core@0.18.0
  - @cotal-ai/workspace@0.18.0

## 0.17.0

### Minor Changes

- 185e721: Renew the `$SYS` credentials without tearing the space down.

  `membership-observer.creds` and `connection-evictor.creds` carry a 30-day expiry and are signed by
  the system-account seed, which is never persisted, so nothing re-signs them in place. The only
  repair the tooling named was "`cotal down` then a fresh `cotal up`", and that did nothing: `up`
  mints the pair only on the branch that _creates_ the trust record, so re-upping a provisioned space
  reused the same expired files and reported success. A long-running mesh therefore lost its
  membership feed and live connection eviction every 30 days with no supported way back.

  `cotal up --rotate-sys` is that way back. It issues a new system account under the same broker
  operator, mints both `$SYS` creds against it, and renders the broker config from the rotated record,
  so the broker it starts is the one that trusts them. The data account, the account signing key,
  every agent credential minted from it and the JetStream store are untouched; what dies is the
  retired system account, on every broker that loads the rotated config. It is refused wherever the
  on-disk material and the broker could end up on different generations: a running mesh; an open mesh,
  whether that comes from `--open` or from `broker.auth: false` in a manifest; `--restore`; an
  unfinished restore or resume attempt on the root, including one a bare `cotal up` would recover,
  since those paths can adopt a live listener and return without booting a broker; and a root hosting
  more than one space, because the system account lives in the shared broker record and the rotation is
  therefore broker-wide. `rotateSystemCreds` is exported from `@cotal-ai/workspace` and carries the
  multi-tenant guard itself rather than at the CLI flag. It is deliberately a workstation operation and
  takes no `SecretStore`: the `$SYS` pair has no store seam to be written through, and because a
  `SecretStore` cannot be enumerated, accepting one would mean a broker-wide guard that reads a local
  filesystem while enforcing nothing for the tenants actually at risk.

  A rotation requires every broker for the root to be stopped, and three checks now say so: this root's
  recorded mesh at the requested address, anything unidentified answering there (which refuses instead
  of relocating to a free port), and the root's own ownership records: a live or unreadable `nats.pid`,
  or any recorded mesh for this root still reachable. Without them a lost registry row, or a
  `nats-server` started by hand against this root's `server.conf`, was enough to bypass the running-mesh
  refusal: `up` found the port busy, picked a free one, rotated, and left the old broker serving the
  retired config while a second one ran against the same JetStream store. These are Cotal's ownership
  records rather than a scan of the process table, and the docs say so: a hand-started broker on a
  different port writes none of them and is the named residual.

  Two consequences the tooling now states rather than leaving to be discovered. The retirement is
  config-load-bound, so a stale broker still running the previous config keeps honouring the old creds
  until it is stopped. And a full backup binds to the trust chain it was taken against, which includes
  the operator JWT and the system account, so every full artifact taken before a rotation refuses to
  restore afterwards: the rotation says so as it happens, and `cotal up --restore` names the drift when
  the data account still matches. The commit is a trust-record write plus two credential writes, so an
  interrupted rotation leaves the record ahead of the creds; that split is detected rather than
  silent. One shared check compares each `$SYS` cred's issuer against the persisted record, and it
  runs on every auth-mesh boot as well as in `cotal doctor auth`, so the state cannot pass unremarked
  by a mesh that simply never runs the doctor. The boot REFUSES rather than warning: a warning becomes an unread log line
  under `--detach`'s success output, and live connection eviction rides the same credential pair, so
  booting would silently downgrade revocation to deny-new for the life of the mesh. The delivery daemon, which never
  loads the signer and so cannot read the record, compares the two creds against each other instead.

  The recovery is covered end-to-end as well as in unit form: a suite drives the packaged binary
  against a real broker, a real delivery daemon and a real manager, on a root whose `$SYS` pair is
  already past its horizon. It asserts the reported symptom (the daemon's membership feed does not
  start, and says which credential and which repair), that `down` + a plain `up` leaves both files
  byte-identical and the doctor red, and that `down` + `up --rotate-sys` clears it in the daemon that
  reported it. The survival claim is checked rather than asserted: an agent credential minted before
  the rotation still connects afterwards, the CHAT stream returns at the same sequence and count, and
  registry state written before the rotation reads back through the CLI after it.

  Diagnosis now names the cause instead of the symptom. An expired observer cred used to surface as a
  bare "Authorization Violation" in the delivery log and, one layer up, as a `membership-rw` adoption
  refused with "membership feed is not running", neither of which mentions a credential. The daemon
  checks the observer's own expiry before connecting and reports it, carries that reason into the
  adoption reply, and the manager warns on every renewal pass from the 75% point onward rather than
  letting the mesh discover the expiry at the horizon. `cotal doctor auth`, `evictPrincipal`,
  `planeConnLiveness` and the two mint errors now print the repair that works. Where the feed is down
  because its bundle is incomplete rather than expired, the daemon now names the missing files and
  distinguishes the two cases: a missing `$SYS` observer is re-minted by a rotation, while a space
  predating broker-sourced membership is missing the rw cred and the account id as well, which a
  rotation does not write, so it is told the truth rather than sent through a stop/start that cannot
  help it.

### Patch Changes

- Updated dependencies [975cad1]
- Updated dependencies [c76a49d]
- Updated dependencies [fd361fe]
- Updated dependencies [2768f5b]
- Updated dependencies [019afc3]
- Updated dependencies [3539f20]
- Updated dependencies [f85ffbf]
- Updated dependencies [141c4dd]
- Updated dependencies [14ff831]
- Updated dependencies [11cd652]
- Updated dependencies [9e13648]
- Updated dependencies [185e721]
  - @cotal-ai/core@0.17.0
  - @cotal-ai/workspace@0.17.0

## 0.16.0

### Patch Changes

- Updated dependencies [531d37d]
- Updated dependencies [498055c]
  - @cotal-ai/workspace@0.16.0
  - @cotal-ai/core@0.16.0

## 0.15.0

### Patch Changes

- Updated dependencies [f89560a]
  - @cotal-ai/core@0.15.0
  - @cotal-ai/workspace@0.15.0

## 0.14.11

### Patch Changes

- @cotal-ai/core@0.14.11
- @cotal-ai/workspace@0.14.11

## 0.14.10

### Patch Changes

- @cotal-ai/core@0.14.10
- @cotal-ai/workspace@0.14.10

## 0.14.9

### Patch Changes

- Updated dependencies [a4c082a]
  - @cotal-ai/workspace@0.14.9
  - @cotal-ai/core@0.14.9

## 0.14.8

### Patch Changes

- Updated dependencies [84f6200]
  - @cotal-ai/core@0.14.8
  - @cotal-ai/workspace@0.14.8

## 0.14.7

### Patch Changes

- Updated dependencies [12ad5e3]
  - @cotal-ai/workspace@0.14.7
  - @cotal-ai/core@0.14.7

## 0.14.6

### Patch Changes

- Updated dependencies [ed62069]
  - @cotal-ai/workspace@0.14.6
  - @cotal-ai/core@0.14.6

## 0.14.5

### Patch Changes

- @cotal-ai/core@0.14.5
- @cotal-ai/workspace@0.14.5

## 0.14.4

### Patch Changes

- @cotal-ai/core@0.14.4
- @cotal-ai/workspace@0.14.4

## 0.14.3

### Patch Changes

- Updated dependencies [fce3199]
  - @cotal-ai/workspace@0.14.3
  - @cotal-ai/core@0.14.3

## 0.14.2

### Patch Changes

- @cotal-ai/core@0.14.2
- @cotal-ai/workspace@0.14.2

## 0.14.1

### Patch Changes

- @cotal-ai/core@0.14.1
- @cotal-ai/workspace@0.14.1

## 0.14.0

### Minor Changes

- 7a46ce5: W4 multi-space-per-broker: split broker trust from per-space accounts and harden the broker-vs-space boundary.

  Broker trust (`operator` + system account) is now persisted once per broker in `auth/broker.json`, and each space keeps only its own data account in a flat, injective, case-safe `auth/account.<key>.json` beside it (`<key>` is hex of the space name, so two case-differing spaces can never collide on a case-insensitive filesystem). Core splits the provisioning surface to match: `createBrokerAuth` mints broker trust, `createSpaceAccountAuth(broker, space)` signs one tenant's account under it, and `serverConfig(broker, spaces, opts)` (breaking signature change) renders one operator with N space accounts.

  That same injective hex key now keys EVERY tenant-keyed namespace, not just the account file: the per-space user-auth state dir (`auth/space.<key>/`, with a one-time byte-exact rename of pre-hex layouts on first touch), the auth secret-store keys built over it (callout/issuer/owner-secret/service-keys), the machine mesh registry (`~/.cotal/meshes/space.<key>.json`, with legacy records swept on write/remove), and the auth-service pid/log files. Previously each of those case-folded, so `alpha` and `Alpha` could silently share state, registry records, and owner secrets. The hex key is injective only over well-formed strings, so the one builder now rejects a space name carrying an unpaired surrogate (which UTF-8 folds to U+FFFD, collapsing distinct names) before any key is derived. The auth-service pid/log files also carry a pre-hex-name upgrade path: `down`/`status` admit the old `auth-service.<encoded>.pid` byte-exact so an upgrade across the re-key never orphans the running user-auth callout signer, failing loud if both the old and new name are present.

  Broker-wide lifecycle operations (`down`, `clean store|all`, `backup`, `up --restore`, and the `clean restore-attempt|restore-fallback` recovery verbs) refuse on a root that hosts more than one space, naming the tenants they would have taken out, since none can be scoped to a single space. The tenant list is one validated inventory shared by the guards, `cotal status`, and the target resolver: each record's authoritative `space` must round-trip against its filename, and anything else occupying the account namespace (unparseable, mismatched, or a non-regular entry such as a symlink) counts as corrupt and makes the guards refuse rather than undercount.

  The broker record write is now two-sided fail-closed. `saveBrokerAuth` still refuses a different operator over an existing record; a same-operator system-account change is guarded by a persisted GENERATION with successor semantics: `rotateSystemAccount` bumps `BrokerAuth.gen` in memory and the write is accepted only as the direct successor of the current record, so a stale pre-rotation copy can never resurrect a retired `$SYS` (including one minted within the same second, where the JWT issue time cannot order the two; equal-generation writes with a different system account are refused, and only a byte-identical re-save is the idempotent no-op). The generation is runtime-validated on both sides and at the rotate step: only true absence reads as 0 (migration), while any present malformed value, explicit null included, refuses as a corrupt record. And with `broker.json` absent it refuses any operator that did not verifiably sign every existing account record (so a lost broker file cannot be "repaired" into orphaning the tenants; a same-operator restore still passes).

  The user-auth on-disk marker no longer keys on the bare existence of a path (which a space named `broker.json` or `creds` could alias into user-mode); it requires the provider's pin inside a real state directory, and the pin check is errno-disciplined: only ENOENT reads as absent, while EACCES and friends throw instead of silently flipping a user-auth space to static mode. The pre-hex state-dir migration refuses, rather than guesses, the one genuinely ambiguous case (a space literally named `space.<hex>`, whose legacy directory name is also another space's canonical segment).

  `cotal status` never crashes on trust material it cannot read: it reports the tenant list including corrupt records on a multi-space root, and frames any account record that will not load or compose (a malformed account JWT, or one signed by a foreign operator) as an unloadable record with repair guidance, exiting 0. Target resolution fails loud with a typed error rather than silently picking one tenant or crashing: an ambiguous-target on a multi-account root, on `--server` when the named broker's root holds several tenants on disk (one registered or not), and whenever the tenant list is unreadable; an unreadable-auth when a record cannot be composed into usable trust. The tenant inventory validates each record's account shape (so a semantically empty record is corrupt, not a phantom tenant), while the broker-binding check that a record cannot be validated without a broker stays at the consumer, keeping the broker.json-missing repair path from over-classifying every account as corrupt.

### Patch Changes

- Updated dependencies [02b3243]
- Updated dependencies [7a46ce5]
  - @cotal-ai/core@0.14.0
  - @cotal-ai/workspace@0.14.0

## 0.13.2

### Patch Changes

- c3afdaa: fix(renewal): prove the broker accepted a re-signed daemon credential before reporting it adopted

  `cotal doctor auth` could report a renewal "adopted" that the broker never accepted (a false green). The daemon's credential-reload path now proves acceptance on a disposable preflight connection before it adopts, and the record + `doctor` verdict only ever claim what was proven:

  - The delivery-admin `reloadCreds` reply narrows to `brokerAccepted` (identity/iat/exp actually accepted) plus a best-effort `residentSwap`, never an unwitnessed "adopted".
  - The passive 75% renewal timer and the explicit reload share one single-flight transaction and both preflight before installing a candidate, so a rejected credential in the store can never strand the live connection.
  - The whole daemon-side transaction is deadline-bounded (under the manager's request bound) with a late-commit fence, so a hung store fails loud instead of a silent "no responder".
  - `cotal doctor auth` now exits non-zero and says so when the last renewal was refused by the broker, instead of letting cred-file health alone stand as healthy.
  - The ephemeral generation fingerprint used to bind the expected generation is redacted at the persistence boundary, so it never lands in `.cotal/renewal.json` or logs.

- 2ed747d: feat(secret-store): migrate the membership feed's rw credential onto the store seam with proven standing renewal

  The broker-sourced graph feed's data-account (rw) credential now moves as a full read/write/delete kind through the `SecretStore` seam, so a hosted composition can renew it end-to-end (KMS/Vault) the way `delivery.creds` already does. Local `cotal up` is byte-for-byte unchanged (the default is the workstation FS store).

  - The feed's rw connection adopts credentials the way the endpoint does: an async source read outside the (synchronous) authenticator, a preflight-proven cache, a 75%-of-lifetime renewal timer, and a single-flight transaction bounded by an absolute deadline. Its authenticator now only ever presents the last **broker-proven** credential, so an incidental reconnect can no longer present an unproven or broker-refused generation and strand the feed.
  - The renewal owner (the manager) and the daemon now share one `SecretStore`: `Manager` takes an optional `secretStore` (defaulting to the workstation FS store) that feeds `remintDaemonCreds` and every per-agent secret kind, and `startMembership` reads the rw credential through the injected store. A hosted composition that hands the manager and the delivery daemon the same store renews both daemon kinds without a restart.
  - `cotal up` writes, and `cotal clean all` deletes, `membership-rw.creds` through the seam (never a raw filesystem write/remove), matching the `delivery.creds` discipline.
  - `credsRenewalDelayMs` (the 75% renew-early convention) is shared from `identity` so the endpoint and the feed compute it identically.

- Updated dependencies [c3afdaa]
- Updated dependencies [2ed747d]
- Updated dependencies [9625ec6]
- Updated dependencies [6960658]
  - @cotal-ai/core@0.13.2
  - @cotal-ai/workspace@0.13.2

## 0.13.1

### Patch Changes

- @cotal-ai/core@0.13.1
- @cotal-ai/workspace@0.13.1

## 0.13.0

### Minor Changes

- 5491661: v0.4 endpoint control surface: a breaking wire revision (SPEC section 13).

  Adds the endpoint control surface: the `ep` request rails and grant grammar, the
  message envelope and error catalog, the callable-service verbs, and the session
  and virtual-endpoint composites. Deletes the v0.3 `ctl` rail (the hard cut).
  Requires nats-server 2.12 or newer, since the auth marker store uses native
  per-message TTL; clients read the server version from the pre-auth INFO and fail
  loud below the floor.

  Completes the agent lifecycle end to end: registration, admission, despawn,
  retirement, and safe name reuse, backed by a lifecycle registry, a credential
  ledger, and a retirement barrier. Durables are keyed by lifecycle uid, so a
  manager-resumed agent recovers its original incarnation rather than re-minting,
  and readiness is incarnation-exact. The connectors forward the lifecycle uid into
  spawned children so a child joins as its intended incarnation.

  From v0.4 an AgentCard MUST advertise `protocolVersion "0.4"`; a participant that
  omits it is treated as pre-0.4 and is not addressed on the endpoint rails.

### Patch Changes

- Updated dependencies [5491661]
  - @cotal-ai/core@0.13.0
  - @cotal-ai/workspace@0.13.0

## 0.12.0

### Minor Changes

- 4e0e641: Add the pluggable `SecretStore` seam (core `get`/`put`/`delete` contract + filesystem default) and route the durable hosted secret kinds through it: the delivery daemon creds and the auth store's callout account, issuer keys, owner secret, and service-key projection. Local `cotal up` is unchanged (the workspace `.cotal`-rooted filesystem store lands byte-for-byte on the existing paths); a hosted composition injects its own backend via `runAuthService`/`runDelivery`. `AuthProvider` methods now take a caller-composed `store`, and the new required `deprovisionSecrets` plus `clean all`'s seam-first ordering make a full local reset safe against split authority.

### Patch Changes

- Updated dependencies [be66729]
- Updated dependencies [47d2584]
- Updated dependencies [4e0e641]
  - @cotal-ai/core@0.12.0
  - @cotal-ai/workspace@0.12.0

## 0.11.6

### Patch Changes

- Updated dependencies [7b24953]
  - @cotal-ai/workspace@0.11.6
  - @cotal-ai/core@0.11.6

## 0.11.5

### Patch Changes

- @cotal-ai/core@0.11.5
- @cotal-ai/workspace@0.11.5

## 0.11.4

### Patch Changes

- Updated dependencies [1935221]
- Updated dependencies [5634ae4]
  - @cotal-ai/core@0.11.4
  - @cotal-ai/workspace@0.11.4

## 0.11.3

### Patch Changes

- @cotal-ai/core@0.11.3
- @cotal-ai/workspace@0.11.3

## 0.11.2

### Patch Changes

- @cotal-ai/core@0.11.2
- @cotal-ai/workspace@0.11.2

## 0.11.1

### Patch Changes

- Updated dependencies [5b2863a]
  - @cotal-ai/workspace@0.11.1
  - @cotal-ai/core@0.11.1

## 0.11.0

### Minor Changes

- 9061d0e: feat: per-user authentication (owner+actor identity, IdP login, credential death)

  Add per-user auth as a first-class mesh mode. A mesh brought up with `cotal up --user-auth --idp <url>`
  authenticates humans against an identity provider and issues short-lived, ledger-scoped bearers through an
  auth callout, in place of long-lived static credential files.

  - **owner+actor identity.** An instance's wire identity becomes the two-token principal `(owner, actor)`:
    every subject carries the sender as `<owner>.<actor>`, and grants, durables, presence, and `from.id`
    re-key onto the pair. Cross-owner and same-owner cross-actor forge/read isolation is enforced by the
    broker; the connection nkey survives only as the transport credential.
  - **Login and delegation.** Humans sign in with `cotal login --idp <url>` (device-code); operators grant
    access with `cotal actor grant`. Agents are spawned under the signed-in human as managed `(owner, actor)`
    children whose scope is a subset of the spawner's (the delegation envelope rule). Agent identities live in
    a separate managed-actor ledger space, exchanged via their own per-agent secret, so they outlive the
    human's login session.
  - **Credential death.** Every managed credential is now lifetime-bounded, with supervisor and delivery
    standing renewal, `$SYS` rotation-renewal, live connection eviction on revoke, and a `cotal doctor auth`
    repair surface. On a user-auth mesh, static agent creds are retired (the flip): revocation closes the live
    window at the next connect.
  - **Elevated operator surfaces.** `cotal web`, `console`, `history clear`, `channels set/default`, and
    `spawn -f` come online in user mode via server-authored elevated view bearers, minted only by the
    signed-in human exchange and gated on ledger scope (`admin` / `spawn`); `ps` and `status` are
    owner-domain scoped.
  - **Connectors.** Add the `cotal_docs` tool (version-exact Cotal docs the agent reads natively) and an
    opaque `launchOptions` raw passthrough for the Claude Code, OpenCode, and Hermes adapters.

### Patch Changes

- Updated dependencies [9061d0e]
  - @cotal-ai/core@0.11.0
  - @cotal-ai/workspace@0.11.0

## 0.10.1

### Patch Changes

- Updated dependencies [e3a53e3]
  - @cotal-ai/core@0.10.1
  - @cotal-ai/workspace@0.10.1

## 0.10.0

### Minor Changes

- 6c40280: Release the 0.10 line with the onboarding and local-stack work since 0.9.1:

  - Rework the CLI around dispatcher-parsed commands, operator-installed extensions (`cotal ext`), and extension-packaged web/demo surfaces.
  - Make `cotal setup` configure-only: it checks prerequisites, installs the Claude plugin and web dashboard extension, seeds one default persona, and keeps the guided david/sven/me team behind `--demo` or `--full`.
  - Have `cotal up` own the local stack (broker, delivery daemon, and manager), with safer teardown, manifest launch handling, and automatic free-port selection for default-port collisions.
  - Collapse foreground and detached launches into one `spawn` grammar, with hardened manager readiness behavior and default persona / default agent environment overrides.
  - Strengthen auth, credential lifetime/rotation, delivery, and OpenCode cancellation handling.
  - Refresh README and getting-started onboarding around `npx cotal-ai setup`, then `cotal up --detach`, `cotal web`, `cotal spawn`, and `cotal down`.

### Patch Changes

- Updated dependencies [6c40280]
  - @cotal-ai/core@0.10.0
  - @cotal-ai/workspace@0.10.0

## 0.9.1

### Patch Changes

- Updated dependencies [14510c3]
  - @cotal-ai/core@0.9.1
  - @cotal-ai/workspace@0.9.1

## 0.9.0

### Minor Changes

- 1bcc154: feat: manager least-privilege — no allow-all credential — plus session resume

  A coordinated minor across the workspace (lockstep `fixed` group). No wire break — the message
  schema is unchanged and `protocolVersion` stays `0.2`; this release is about who the manager is
  allowed to be on the broker, plus a new way to bring an existing session into the mesh.

  **Security — the manager is no longer an all-powerful credential**

  Until now every manager action ran under a single, blanket `manager` credential that could do almost
  anything on the broker — read any DM, tamper with any stream, publish as any agent. That credential
  is **gone**. Manager work now runs under a set of small, purpose-built credentials, each able to do
  only its own job and nothing else:

  - The **always-on supervisor** can serve control requests, hold its lease, and publish presence — but
    it **cannot read anyone's messages, create arbitrary consumers, or delete/purge streams**.
  - **Spawning, teardown, and history-purge** each run on their own short-lived, tightly scoped
    credential that exists only for that operation.
  - The **CLI verbs** (`send`, `spawn`, `channels`, `up`, `join`, `down -f`, …) each connect as the
    least-privileged profile for the job — an operator posts only as itself and can never forge another
    agent.

  The practical effect: a leaked or compromised manager credential can no longer read message bodies or
  meddle with other agents' streams — the blast radius is contained to exactly what that one credential
  was scoped to. Control replies are bounded per caller, `cotal join` now self-provisions its own inbox
  (no more `ConsumerNotFound` on a fresh console), and `cotal down` tears down all of a space's streams
  and buckets rather than a subset.

  **New — resume an existing session into the mesh**

  `cotal spawn --resume <id>` and `cotal start --resume <id>` fork an existing `claude` session — its
  deep context and long transcript — into the mesh, instead of always starting an agent from scratch.
  It **forks, never hijacks**: the meshed agent gets a _new_ session branched off that transcript, and
  the original is left untouched. Connectors that can't support this (`opencode`, `hermes`) are
  **rejected up front, before any provisioning**, with a clear error rather than a half-provisioned
  space.

  **Fixes & UX**

  - **`cotal attach` shows the real screen on (re)attach to a full-screen agent.** Re-attaching, or
    attaching late, now reconstructs and repaints the agent's current screen instead of leaving you on
    a blank or partial one.
  - **Mouse-wheel scrolling works in full-screen agents over `cotal attach`.**
  - **The `pty` runtime fails loud under Bun.** It isn't supported there, so it now says so clearly
    instead of misbehaving silently.
  - **Removed the `face:` viewer that had leaked from the frontier-faces example into shared connector
    code**, so an OpenCode persona with a `face:` field boots normally. Face rendering lives entirely
    in `examples/04-frontier-faces`.

  **Migration — re-`up` spaces created before this release**

  The supervisor now records its lease in a per-space manager bucket that older spaces don't have. A
  space that was brought up on an earlier version must be re-`up`'d (a fresh `cotal up` is fine);
  otherwise the supervisor throws `stream not found` on its first lease write. Nothing on the message
  wire changed, so running agents and clients are otherwise unaffected.

### Patch Changes

- Updated dependencies [1bcc154]
  - @cotal-ai/core@0.9.0
  - @cotal-ai/workspace@0.9.0

## 0.8.3

### Patch Changes

- Updated dependencies [a10ed79]
  - @cotal-ai/core@0.8.3
  - @cotal-ai/workspace@0.8.3

## 0.8.2

### Patch Changes

- @cotal-ai/core@0.8.2
- @cotal-ai/workspace@0.8.2

## 0.8.1

### Patch Changes

- Updated dependencies [15fb826]
  - @cotal-ai/core@0.8.1
  - @cotal-ai/workspace@0.8.1

## 0.8.0

### Minor Changes

- cce0a6a: feat: mesh manifests, the tmux runtime, and a new `@cotal-ai/workspace` layer

  A coordinated minor across the workspace (lockstep `fixed` group). No wire break — `protocolVersion`
  stays `0.2`; this release is all tooling, packaging, and hardening. The new publishable
  `@cotal-ai/workspace` package joins the lockstep group.

  **New**

  - **Mesh manifests — describe and launch a whole topology from one `cotal.yaml` (`kind: Mesh`).**
    The file is organized by channel (each lists `subscribe`/`allowSubscribe`/`allowPublish` —
    Cotal's native verbs, holding agent names); a top `agents:` table resolves each name to a persona
    (bare path / file + overrides / fully inline) and a connector (`agent:`, per-agent or a top-level
    default — no silent default). Under `personaPermissions: include` a persona's own channel grants are
    inherited for channels the manifest doesn't declare.

    - `cotal up -f <cotal.yaml>` brings up a **fresh** mesh — broker + seeded channels + booted agents —
      and owns the whole space (`cotal down` tears it down). A broker already reachable at the
      manifest's address is refused with a redirect to `spawn -f`, never re-seeded as fresh.
    - `cotal spawn -f <cotal.yaml>` deploys a manifest **additively** onto a mesh that's already
      running: brand-new channels are seeded and owned, already-present ones are left untouched
      (`exists-unmanaged`), and exactly what it created is written to a creation-only ledger
      (`.cotal/manifests/<runId>.json`). A re-declared agent whose policy changed is **stale** and
      exits non-zero unless `--allow-stale <names>`; unmanaged actors with access to a declared channel
      are surfaced as a SECURITY warning.
    - `cotal down -f <cotal.yaml>` (or `--run <id>`) tears down **only** what a `spawn -f` run created —
      never foreign actors on the shared mesh. The ledger is treated as untrusted input and validated
      whole before any deletion; an owned agent is stopped only when its recorded name **and** id match
      the live one, cred paths are derived from the auth root and deleted without following symlinks,
      and an owned channel is removed only when no other members remain. Local-only: same checkout/host
      that created the run.
    - `cotal topology view -f <cotal.yaml>` validates a manifest and renders its access graph
      (per-channel and per-agent subscribe/read/post, persona-inherited scopes, warnings) — read-only,
      no broker needed. `--dry-run` previews `up -f`/`spawn -f` and mutates nothing.

    Resolved agents boot via a transient, non-authoritative launch artifact under `.cotal/run/` (no
    generated personas in `.cotal/agents/`), handed to the manager through a new **operator-only**
    `launch` control op that reads the run spec by id, never an arbitrary path.

  - **`@cotal-ai/tmux` — a tmux Runtime and `TerminalLayout` extension.** Each agent spawned via
    `--runtime tmux` gets its own window in a shared per-space tmux session, with P3 `env -i`
    isolation; a `TerminalLayout` provider lets `cotal setup` open and close tmux windows from the
    ambient `$TMUX` session. Self-registers on import (`import "@cotal-ai/tmux"`), exactly like
    `@cotal-ai/cmux`. `cotal setup` now offers a tmux demo when run inside a tmux session.

  - **Web graph — hide offline members by default**, with a toggle to show them. Backed by
    broker-sourced authoritative channel membership.

  **Architecture**

  - **New `@cotal-ai/workspace` package — the machine-local workstation layer, split out of
    `@cotal-ai/core`.** Core is now strictly the wire standard (endpoint, subjects, message types,
    extension contracts) and depends on nothing else in the repo; the `~/.cotal` mesh registry, target
    resolution, preflight, `.cotal/` auth-path I/O, and the `cotal …` command-copy renderer now live in
    `@cotal-ai/workspace`. Dependencies flow one way:
    `examples → implementations → workspace → core ← (peer) extensions`. A `smoke:core-boundary` guard
    (in `pnpm check` and CI) fails the build if core ever imports workspace.

    **Migration (importers only — no runtime/wire change):** `mesh-registry`, `mesh-target`,
    `preflight`, and the auth-path helpers (`authDir`/`findCotalRoot`/`loadSpaceAuth`/`saveSpaceAuth`)
    now import from `@cotal-ai/workspace` instead of `@cotal-ai/core`. Mesh-target failures throw a
    typed `MeshTargetError` (with a `code` and structured `details`); detect it with the exported
    `isWorkspaceTargetError(e)` guard rather than `instanceof`. The `cotal …`-flavored error copy is
    rendered through a single `renderWorkspaceError(...)` over a `target | preflight | reachable`
    union.

  - **`cotal ps` / `start` / `stop` / `attach` now resolve their broker from the mesh registry** — the
    same way `send` / `channels` / `console` / `web` and the manifest verbs already do — instead of
    silently defaulting to `nats://127.0.0.1:4222`. `--space <name>` finds the recorded broker (and
    mints the privileged `manager` cred from that mesh's own recorded root); `--server` stays an
    override and `--creds` a raw off-registry escape hatch. The shared mesh-target preflight is now
    used by both the transient commands and the manager control commands.

  **Fixes & hardening**

  - **Manager forwards the resolved channel ACL to spawned connectors**, so a manifest-spawned agent
    actually subscribes to the channels its persona grants (no missing `COTAL_SUBSCRIBE`).
  - **Never prune a recorded mesh on an explicit `--server` override** — an off-registry target no
    longer evicts the registry entry it didn't come from.
  - **Web graph correctness** — mode chips filter persistent edges (not just animation), hidden nodes
    stay hidden under the visibility filters, and dashboard assets are served with
    `cache-control: no-cache` so the UI doesn't get pinned to a stale build.
  - **`cotal attach` restores terminal modes on detach** — focus-reporting is reset and stdout writes
    are guarded against a dead pipe, so detaching no longer leaves the terminal in a wedged state.
  - **Security hardening** — symlink-safe run directories, launch-policy re-validation at spawn,
    tightened launch-spec validation, and the operator-only manager `launch` op (above).
  - **CI** — the security/protocol smoke suite (`smoke:ci`) and the mesh-resolution / spawn-from-anywhere
    / core-boundary smokes are gated in the `check` workflow.

  **Runtime defaults (carried from the tmux work)**

  The built-in `tmux` manager runtime is gone — `tmux` is resolved from `@cotal-ai/tmux`, exactly like
  `cmux`. The default `auto` mode is deterministic `pty`; tmux and cmux are never auto-selected. Choose
  them explicitly with `--runtime tmux`/`cmux`, which fails loud with a clear
  `"import @cotal-ai/<runtime>"` error if the matching extension isn't imported — no silent fallback to
  pty.

### Patch Changes

- Updated dependencies [cce0a6a]
  - @cotal-ai/core@0.8.0
  - @cotal-ai/workspace@0.8.0

## 0.7.0

### Minor Changes

- a6a0a8d: feat: agent orientation, spawn-from-anywhere, live space graph, model-aware spawning

  A coordinated minor across the workspace (lockstep `fixed` group). No wire break — `protocolVersion`
  stays 0.2.

  **New**

  - **`cotal_orientation`** — a self/context card MCP tool: an agent's identity, the channels it can
    read and post to, its capabilities, available tools, and who's present. Claude Code, OpenCode, and
    Hermes connectors all point new agents at it on boot for the same first-turn orientation.
  - **Spawn from any directory** — `cotal spawn` resolves a running mesh from a registry, so agents can
    be spawned outside the project directory. The registry self-prunes space-mismatched and stale
    `current` entries; its dir is locked to `0700` so space names aren't world-readable.
  - **Model- and harness-aware spawning** — `cotal start --model` overrides the model, the harness CLI
    is preflighted before spawn, and the harness/model knobs are shared across both spawn doors (CLI
    `cotal spawn` and MCP `cotal_spawn`).
  - **Live space graph** — a force-directed graph view of a space in the web UI, backed by
    broker-sourced authoritative channel membership (offline agents drop from the graph immediately).

  **Fixes & hardening**

  - **Manager persona spawn is fail-loud and ACL-correct.** A spawn (`start` op / `cotal_spawn` /
    roster boot) now treats its argument as a persona ref (a filename in `.cotal/agents`), takes the
    mesh identity from the file's `name:` (auto-numbered on collision), fails loud on a missing persona,
    and always provisions read/post ACLs from the loaded persona. Previously a miss silently minted
    default creds (read `general` only, default-deny publish, no capabilities), so a persona spawned by
    display name, a typo, or a renamed file became a live agent with silently-wrong ACLs.
  - **Mesh-connect resolution unified** — `web`/`console`/`join` (and the transient commands) route
    through a shared `resolveMeshTarget` + preflight: the recorded server/mode is honored (open ≠ auth),
    the `--server`+`--space` raw escape works again for open remote meshes, the `channels` subcommand is
    validated, and a silent wrong-mesh fallback is refused rather than connecting to the wrong broker.
  - **`cotal web` no longer holds the account signing seed.** The dashboard used to keep the space
    `SpaceAuth` (which can mint _any_ identity/role) in scope for the whole session, re-minting on every
    channel delete — a compromise of the loopback process could mint anything for the account. It now
    pre-mints one scoped `manager` cred at startup for the lone write path (channel delete) and lets the
    seed fall out of scope, shrinking the blast radius from "mint anything" to "purge channels as one
    manager". Open / `--creds` modes are unaffected (no seed; they use the connection creds).

### Patch Changes

- Updated dependencies [a6a0a8d]
  - @cotal-ai/core@0.7.0

## 0.6.0

### Minor Changes

- ba5e622: feat(delivery): server-side delivery daemon for the Plane-3 durable backstop, + auth-by-default

  Extracts the durable backstop (the offline catch-up tier) out of the manager into a standalone,
  least-privilege, server-side **delivery daemon** (`@cotal-ai/delivery`, the `deliver` command). The
  manager is now lifecycle-only (spawn/despawn/stop/attach/ps); the daemon owns all of Plane-3 — the
  fan-out writer + trusted reader, the durable-membership registry, the runtime durable join/leave/list
  ops (on a new `ctl.delivery` control service), activation catch-up, and a single-flight lease — and
  re-authorizes durable delivery against a durable read-ACL registry. Live channel reads are unchanged
  (native NATS, broker-enforced). No wire break (`protocolVersion` stays 0.2).

  - The daemon is part of the server: `cotal up` starts it by default and it is coupled to the broker
    (it exits if the broker is gone; `cotal down` / `cotal up` shutdown stop it).
  - **The mesh is now JWT-authed by default** — `cotal setup`/`go`/`up` bring up an authed mesh with the
    durable backstop; pass `--open` for the previous frictionless open, live-only mesh.
  - `cotal_channels` reports honest durable-delivery health (membership + lease aware).

  Hardened over multiple review rounds (sender-bound `ctl.delivery` replies, reconnect-safe responder +
  KV handles, ACL-independent leave so revocation closes the §7 boundary, signer-free daemon runtime,
  responder-after-bind readiness, pid-bound cutover marker), each with a guard smoke.

### Patch Changes

- Updated dependencies [ba5e622]
  - @cotal-ai/core@0.6.0
