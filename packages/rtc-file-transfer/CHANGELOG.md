# Changelog

## 1.4.0 (unreleased)

- **A download pulls from several peers at once.** When two or more sources offer the same content and support the new `range` capability, a file of `limits.minParallelBytes` (32 MB) or more is fetched from up to `limits.maxSources` (3) of them in parallel, `limits.segmentBytes` (8 MB) at a time. Each source keeps one connection and is handed the next range over its own channel as it finishes one, so the handshake is paid once per peer. On by default; `maxSources: 1` turns it off.
- **Sinks and stores are unchanged.** Blocks that arrive ahead of the write position wait in memory, bounded by `limits.maxBufferBytes` (64 MB): no source is given work further past it than that. Resume state is still a verified prefix.
- **A source failing is not the download failing.** What it had not delivered is handed to the next free source, ahead of new work, with no notice. A peer that starts offering the file mid-download is brought in. When no source can go on, the download falls back to the single-source handoff from 1.3. `pause` and `cancel` stop every source together and report once.
- **`FileItem.incomingTransfers`**: one `{ peerId, bytes, bytesPerSecond }` entry per peer a running download pulls from, mirroring `outgoingTransfers`. Cleared when the download ends. `bytesPerSecond` and `etaMs` are now summed across sources.
- **The `range` capability** adds an optional `end` to `file-request`, and two channel messages: `{"t":"seg","b":end}` from the sender when a range is complete, and `{"t":"next","o":start,"e":end}` from the receiver asking for another. It requires `blocks`, `resume`, `flow` and `partial`.
- New `limits`: `maxSources`, `segmentBytes`, `minParallelBytes`, `maxBufferBytes`. New export: `IncomingTransfer`.

All additive. A peer without `range` is never sent a ranged request, and a download it takes part in runs from one source as before, so 1.3 and v1 peers interoperate exactly as they did.

## 1.3.0

- **A device that has a file can pass it on.** With `keepReceived`, a finished download stays in the `resume` store instead of being deleted, and `seed(entries)` offers what the store holds — after a reload too — under a fresh offer id and the original digest. Nothing is hashed again, and the bytes are read back only when a peer asks. Seeded items are `seeded: true`.
- **Offers of the same content are one item.** Matched by `digest`, they collapse into one incoming item whose `sources` lists every peer offering it; `peerId` is the one a download uses. A source leaving only revokes the item when it was the last. Offers without a digest keep a row each, as before.
- **A download continues at another peer** when its source goes away or runs out, keeping its sink and every verified block. That is a handoff, not a failure: nothing is reported. Sources that let the download down are tried last, and handoffs that make no progress are bounded.
- **The `partial` capability** lets a sender offer a verified prefix. The offer's `have` says how much, and the sender ends with `{"t":"part","b":N}` instead of `"done"`. With `seedWhileDownloading` (on by default) a stored download offers its prefix while it is still arriving. `hello` now carries `caps`, since offers are broadcast and that is where a sender learns which peers can take a partial one.
- **`ResumeProvider` gains optional `list`, `read` and `keep`**, implemented by `opfsResume`, which also takes a `tag`. `ResumeKey` may carry `mime` and `path`. A file stored with a different `segmentBytes` now starts over rather than resuming into misaligned parts.
- **`prefixRange`** in `/sinks`: the Range arithmetic for playing a file while it downloads.
- A device no longer lists an incoming offer for content it is itself offering.
- **`FileItem.verifiedBytes`**: how much of a download has been verified and written, which on a slow disk trails `bytes`. Cleared when the download ends.
- A growing prefix is re-announced at most every 5 s, and a finished download is offered on even when no prefix was. A content item that is withdrawn stays withdrawn for the session.
- A peer's capabilities are learned from its offers and requests as well as its `hello`, and a source that returns under the same offer is taken back.
- A download whose finished file is shorter than its size, or fails its digest, fails and forgets what was stored of it.
- New exports: `ItemSource`, `StoredFile`, `StoredMeta`, `prefixRange`, `PrefixRange`.

All additive. Every new field is optional and every new behaviour is negotiated, so a 1.2 peer — or a v1 one — interoperates exactly as before.

## 1.2.0

- **A failed connection is restarted once before the transfer is given up on.** `connectionState === "failed"` went straight to a `nat` failure, so the things that routinely break a candidate pair mid-file — moving from Wi-Fi to Ethernet, a phone changing cell, a NAT binding expiring — ended a transfer that the network could still have carried. The sender now re-offers with `iceRestart`, which gathers fresh candidates over the existing connection. Only the sender offers, along the path it already used, so the restart is answered by a peer running an older version with no new message type and no capability to negotiate. One attempt, not a retry loop.
- **`limits.iceRestartMs`** (8 s) bounds how long a restarted connection has to come back. Shorter than `stallMs` by default, so a restart that does not take still reports `nat` rather than `stalled`.
- `iceServers` was already resolved per connection, so a restart dials with refreshed TURN credentials without further work.

No wire changes. An ICE restart is an ordinary `rtc-description` offer.

## 1.1.0

- **Progress on files you are sending.** `FileItem.bytes` has always been the receiver's count, so a sender could see that a file was being pulled and by how many devices, but not how far along any of them was — there was no way to draw an upload bar. Outgoing items now carry `outgoingTransfers`, one entry per device pulling the file, with `bytes`, `bytesPerSecond` and `etaMs`. A single number would have to pick one receiver and be wrong about the rest. Each entry's `committed` says what its count means: with the `flow` capability it is what the receiver has written, and without it what the sender has handed to the channel, which can run ahead. A device joins the list when its transfer opens, before any byte moves, and leaves when it ends.
- `getItems()` and `getItem(id)` read the current state back, for a caller that would otherwise mirror every `onItemsChange`. Both return copies.
- `iceServers` also takes a function, called for each peer connection. TURN credentials are usually short-lived, and an array is read once at construction — a transfer started an hour later dialled with credentials that had expired. Synchronous, because `request` returns a boolean and awaiting would make it async.
- `FileTransferManager` is a declared type rather than `ReturnType<typeof createFileTransferManager>`. The published surface no longer widens as a side effect of adding a property, the doc comments survive into the type, and it can be implemented or stubbed.
- Fixed: `offerFiles` told an `{ file, path }` entry from a bare file with `instanceof File`, so a `File` from another realm — an iframe, a worker, a polyfill, Node's own — was destructured as an entry and its bytes went missing. The check is structural now.
- New export: `OutgoingTransfer`.

Everything here is additive. No wire messages change, and a 1.0.x peer interoperates in both directions exactly as before.

## 1.0.1

- Fixed: `resume` was implemented as `this.request(…)`, so pulling it off the manager — `const { resume } = createFileTransferManager(…)`, which is how every other method here is meant to be used — threw. No test had ever called `resume`, which is how it reached 1.0.0; there is now one that drives a pause and a resume entirely through destructured methods.
- `ResumeProvider`, `ResumeState` and `ResumeKey` are exported. They were declared in `manager.ts` and re-exported by neither entrypoint, so the custom resume store the README describes could not be typed.

## 1.0.0

1.0.0 is the commitment that what is there now stays there:

- **The API follows semver.** Exported functions and types, option names, `FileItem` fields, notice types and failure codes change only in a major. New failure codes and new `FileItem` fields can still appear in a minor.
- **Wire protocol v1 is permanent.** A peer on any version interoperates with a peer on any other, in both directions, and the test suite now pins that with a pair of transfers against a manager created as `capabilities: []` — a 0.1.0 peer, as far as the wire is concerned. Future features arrive as capabilities and optional fields, never as changes to existing messages.
- README: a "Compared with" table checked against each package's own source, a browser support matrix, an honest list of what this doesn't solve (TURN, tab lifetime, mobile backgrounding, SCTP throughput, integrity vs. authenticity), quick-starts for simple-peer, PeerJS and Trystero, and a stability section spelling the above out.
- Fixed: a manager disposed mid-block no longer checkpoints that block into a `ResumeProvider`. Its sink has already been aborted, so those bytes were never there to resume from, and a store that recorded them sent the next load back to an offset its file did not reach. This was reachable from 0.10.0 whenever a page tore a manager down mid-transfer.
- New `examples/two-tabs.html`: a complete client — offer, download, pause, resume across a reload — in one static file, not published to npm.
- CONTRIBUTING documents how a capability is added.

## 0.10.0

- New `resume` option: a `ResumeProvider` keeps partial downloads across page loads, so a reload or a crash no longer starts a file over. Offers need a `digest` (`offerFiles(entries, { digest: true })`), which is what identifies a file across loads.
- `opfsResume()` in `/sinks` is a provider built on the Origin Private File System. It writes fixed-size part files and closes each as it fills, so at most one segment is refetched; `close` returns the file as a disk-backed Blob, and finished, revoked or dismissed files are deleted.
- Incoming items show `resumableBytes` from the store before anything is requested, and the store supplies the sink for fresh downloads of files that carry a digest.

## 0.9.0

- New capability `flow`: the receiver credits the sender with what its sink has committed, and the sender stops once it is `windowBytes` (16 MB) ahead. Memory is now bounded at both ends, so a slow disk can't pile up in the receiver's. Requires `blocks`; peers without it fall back to `bufferedAmount` alone.
- `pause(id)` and `resume(id)`: pause an incoming download and keep every verified block. The item's status becomes `paused`, with no failure notice, and resuming continues into the same sink. Needs `blocks` and `resume` on both sides; `pause` returns false otherwise.
- New limit `windowBytes`, new status `paused`, new failure code `paused` (sent to the sender as the reason; the paused item carries no error).

## 0.8.0

- `offerFiles(entries, { digest: true })` hashes each file in the background and re-announces the offer with a `digest`: the SHA-256 of its block digests joined together. `FileItem.hashedBytes` reports progress.
- Receivers check that digest once every block has arrived, and fail with the new code `digest-mismatch` if it doesn't match. Since the digest travels over signaling and the bytes over the data channel, it catches a sender that lies on one path.
- The digest is an optional `file-offer` field, so v1 peers drop it and behave exactly as before. An offer keeps the first digest it arrives with.

## 0.7.0

- `@thebkht/rtc-file-transfer/adapters`: signaling adapters for transports you already have — `webSocketSignaling`, `broadcastChannelSignaling`, `supabaseSignaling`, `trysteroSignaling`, `peerJsSignaling` and `simplePeerSignaling`. Each validates inbound signals with `parseFileSignal`, drops signals meant for another peer, reports departures where the transport knows about them, and announces once it is ready. The library types are structural, so there are still no dependencies.

## 0.6.0

- `@thebkht/rtc-file-transfer/sinks`: ready-made sinks for a file the user picks (`pickFileSink`), a folder (`pickDirectory`, `directorySink`), the Origin Private File System (`opfsSink`, `clearOpfs`), and any writable stream (`writableSink`), plus `bestSink` and the `canPickFile`, `canPickDirectory` and `hasOpfs` checks. OPFS brings streaming to disk to Firefox and Safari.
- New limit `maxMemoryBytes` (500 MB): `request` without a sink refuses a larger file, returning `false` with the new failure code `needs-sink`.
- The `maxFileBytes` default rises from 500 MB to 64 GiB, now that large files have somewhere to go. Receivers on 0.5.0 or older still ignore offers over 500 MB.

## 0.5.0

- Folders: `offerFiles` accepts `{ file, path }` entries and a `batch` option. Offers carry optional `path` and `batchId` fields, which older receivers drop, so they see loose files.
- `sanitizeRelativePath` export, and a `maxPathChars` parse limit (1024).

## 0.4.0

- Capability negotiation on top of protocol v1 through optional `caps` fields, fully compatible with older peers.
- `blocks`: every 1 MiB is verified against a SHA-256 digest sent in-band. A mismatch fails with the new code `corrupt`.
- `resume`: a download that fails part way keeps its verified bytes (`FileItem.resumableBytes`), and `request` continues from there into the same sink.
- New `capabilities` option, and `BLOCK_BYTES`, `CAPABILITIES`, and `Capability` exports.

## 0.3.0

- `request(id, { sink })` streams a download into a `FileSink` (for example a file on disk) instead of memory. New `FileItem.savedToSink` and failure code `write-error`.
- A sender that has sent every byte waits up to two minutes for the receiver to commit the file instead of reporting a stall, and counts the delivery only once the receiver acknowledges it.
- Canceling while a sink is still closing aborts the sink.

## 0.2.0

- `FileItem.bytesPerSecond` and `FileItem.etaMs` on incoming items while they transfer.

## 0.1.1

- README: npm badges, a link to the source repository, and contributing steps.
- First release published from CI through npm trusted publishing, with provenance.

## 0.1.0

- First release, extracted from [cliplink](https://github.com/thebkht/cliplink).
- `createFileTransferManager` with configurable `limits`, `createId`, and `createPeerConnection`.
- Machine-readable `FailureCode` on failure notices and `OfferRejection` codes.
- `parseFileSignal` for validating signals received from untrusted peers.
- Wire protocol v1.
