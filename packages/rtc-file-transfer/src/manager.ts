import {
  DEFAULT_ICE_SERVERS,
  DEFAULT_LIMITS,
  createRandomId,
  type TransferLimits,
} from "./defaults.ts";
import { sanitizeFileName, sanitizeRelativePath } from "./names.ts";
import {
  BLOCK_BYTES,
  CAPABILITIES,
  type Capability,
  type FileOffer,
  type FileSignal,
  type PeerId,
  type RtcCandidate,
} from "./protocol.ts";
import { createSegmentScheduler, type Segment, type SegmentScheduler } from "./segments.ts";

export type FileItemStatus =
  | "offered"
  | "connecting"
  | "transferring"
  | "done"
  | "failed"
  | "paused"
  | "revoked";

export type FailureCode =
  /** No bytes moved for `limits.stallMs`. */
  | "stalled"
  /** ICE failed; usually a network that blocks peer-to-peer without TURN. */
  | "nat"
  /** The sender could not read its own file. */
  | "read-error"
  /** Offer/answer exchange failed. */
  | "negotiation"
  /** "done" arrived before the announced size. */
  | "incomplete"
  /** More bytes arrived than were announced. */
  | "overflow"
  /** This peer canceled its download. */
  | "canceled"
  /** The sender stopped sharing the file. */
  | "revoked"
  /** The sender disconnected before the download started. */
  | "sender-left"
  /** The data channel closed before the file finished. */
  | "closed"
  /** The receiver's `FileSink` threw while writing or closing. */
  | "write-error"
  /** A block failed its SHA-256 check. */
  | "corrupt"
  /** The file is over `limits.maxMemoryBytes` and `request` was given no sink. */
  | "needs-sink"
  /** Every block passed, but the file as a whole didn't match the offer's `digest`. */
  | "digest-mismatch"
  /** `pause` was called; the download keeps what it has verified. */
  | "paused"
  /** The other peer canceled; `message` is the reason it sent. */
  | "remote-canceled";

/**
 * One device's progress pulling an outgoing file. An offer can be pulled by
 * several receivers at once, each at its own pace, so a single number on the
 * item would have to pick one of them and be wrong about the rest.
 */
export type OutgoingTransfer = {
  /** The device pulling the file. */
  peerId: PeerId;
  /**
   * Bytes this receiver has taken. Where both peers negotiated `flow` this is
   * what the receiver has committed, which is what it actually has; otherwise
   * it is what the sender has handed to the data channel, which may still be
   * buffered locally.
   */
  bytes: number;
  /** Whether `bytes` is the receiver's committed count or the sender's sent count. */
  committed: boolean;
  /** Smoothed send rate, while transferring. */
  bytesPerSecond?: number;
  /** Estimated time left at `bytesPerSecond`, while transferring. */
  etaMs?: number;
};

/**
 * One peer a download is pulling from right now. A parallel download pulls
 * different parts of the file from several peers at once.
 */
export type IncomingTransfer = {
  /** The device sending. */
  peerId: PeerId;
  /** Bytes received from it over this download, across every range it sent. */
  bytes: number;
  /** Smoothed receive rate from it, while transferring. */
  bytesPerSecond?: number;
};

/**
 * One peer offering an item's exact content, as told apart by its `digest`.
 *
 * Several devices in a room can hold the same file, and each announces it
 * under its own offer id. They are one row to the person looking at them, so
 * they are one item here, with the peers behind it listed.
 */
export type ItemSource = {
  peerId: PeerId;
  offerId: string;
  /**
   * Verified bytes this peer can serve, which is `size` for a complete file.
   * A peer that holds only a prefix says so in its offer.
   */
  have: number;
  /** What that peer supports; `item.caps` mirrors the active source's. */
  caps?: Capability[];
};

export type FileItem = FileOffer & {
  /** Unique per sender: `${peerId}:${offerId}`. */
  id: string;
  direction: "incoming" | "outgoing";
  /** The sending peer (this peer for outgoing items). */
  peerId: PeerId;
  ts: number;
  status: FileItemStatus;
  /** Bytes received so far (incoming only). */
  bytes: number;
  /**
   * Assembled file once an incoming transfer completes into the default
   * in-memory sink, or into a custom sink whose `close` returned a Blob.
   */
  blob?: Blob;
  /** The download completed into a custom sink that kept the bytes itself. */
  savedToSink?: boolean;
  /**
   * Bytes of a running download that have passed their block check and been
   * written to its sink (incoming, blocks mode). Trails `bytes`, which counts
   * what has arrived — with a slow disk, by up to `limits.windowBytes`. What a
   * player can rely on being there is this, not `bytes`. Cleared when the
   * download ends.
   */
  verifiedBytes?: number;
  /**
   * Verified bytes a failed download kept (incoming only). `request` picks up
   * from here instead of starting over, into the same sink.
   */
  resumableBytes?: number;
  error?: string;
  errorCode?: FailureCode;
  /** Smoothed receive rate (incoming, while transferring). */
  bytesPerSecond?: number;
  /** Estimated time left at `bytesPerSecond` (incoming, while transferring). */
  etaMs?: number;
  /**
   * Bytes hashed so far while preparing an offer's `digest` (outgoing only).
   * Reaches `size` when the digest is ready and the offer is re-announced.
   */
  hashedBytes?: number;
  /** Devices currently pulling / that finished pulling this file (outgoing only). */
  activeTransfers: number;
  completedTransfers: number;
  /**
   * Per-device progress for an outgoing file, one entry per device currently
   * pulling it, newest transfer last. Empty while nobody is pulling, and
   * absent on incoming items — those report their own progress in `bytes`.
   */
  outgoingTransfers?: OutgoingTransfer[];
  /**
   * Per-source progress for a running download (incoming only), one entry per
   * peer it is pulling from. More than one entry means a parallel download.
   * Cleared when the download ends.
   */
  incomingTransfers?: IncomingTransfer[];
  /**
   * This device is passing on a file it received rather than one it chose to
   * share (outgoing only), as created by `seed`.
   */
  seeded?: boolean;
  /**
   * Every peer offering this exact content (incoming only), in the order they
   * were heard from. `peerId`, `offerId` and `caps` mirror the first one: the
   * source a download uses. Absent on outgoing items.
   */
  sources?: ItemSource[];
};

/**
 * Where an incoming file's bytes go. `request` takes ownership: the manager
 * calls `close` once every byte has been written, or `abort` if the download
 * fails or never starts. Writes are serialized, and a sink that throws fails
 * the transfer with `write-error`.
 *
 * The receiver cannot slow the sender down, so bytes that arrive faster than
 * the sink writes them queue in memory.
 *
 * `@thebkht/rtc-file-transfer/sinks` has ready-made sinks for a file the user
 * picks, a folder, and the Origin Private File System.
 */
export type FileSink = {
  write(chunk: Uint8Array<ArrayBuffer>): void | Promise<void>;
  /** Return a Blob to expose it as `item.blob`. */
  close(): void | Blob | Promise<void | Blob>;
  abort(): void | Promise<void>;
};

export type OfferEntry = {
  file: File;
  /** Folder the file sits in, relative and `/`-separated. */
  path?: string;
};

export type OfferOptions = {
  /** Give every file in this call one `batchId`. */
  batch?: boolean;
  /**
   * Hash each file up front and re-announce the offer with a `digest`, so
   * receivers can check the whole file once it has arrived. Hashing runs in the
   * background and reports progress as `hashedBytes`; the file is offered
   * straight away either way.
   */
  digest?: boolean;
};

/**
 * What a paused or dropped download kept, enough to carry on after a reload:
 * how much is safely on disk, and the hash of every block behind it.
 */
export type ResumeState = {
  verifiedBytes: number;
  blockHashes: string[];
};

/** Identifies a file across page loads: its digest, plus what it is. */
export type ResumeKey = {
  /** The offer's `digest`; a file with the same content always has the same one. */
  digest: string;
  size: number;
  name: string;
  /**
   * The offer's `mime` and `path`. Absent from a key a caller built by hand;
   * the manager always fills them, so a store that keeps finished files has
   * everything an offer needs to be rebuilt after a reload.
   */
  mime?: string;
  path?: string;
};

/**
 * What a store records beside the bytes, so a file it still holds can be
 * offered again on the next page load without being hashed or named again.
 *
 * `tag` is opaque to this library: a store sets it, and the application reads
 * it to decide what a file still belongs to — a room, an account, a session.
 */
export type StoredMeta = {
  name: string;
  mime: string;
  path?: string;
  tag?: string;
  /** When it was last written, as `Date.now()`. */
  ts: number;
};

/** One file a store is holding: enough to re-offer it and to serve it. */
export type StoredFile = {
  key: ResumeKey;
  state: ResumeState;
  meta: StoredMeta;
};

/**
 * Storage for partial downloads, so they survive a reload rather than only a
 * dropped connection. `opfsResume()` in `@thebkht/rtc-file-transfer/sinks` is a
 * ready-made one.
 *
 * Only offers that carry a `digest` can be resumed this way, since that is what
 * identifies the file across page loads. `checkpoint` must report only what is
 * durably written: whatever it records is what the next load resumes from.
 */
export type ResumeProvider = {
  /** What is on disk for this file, or null. */
  load(key: ResumeKey): Promise<ResumeState | null>;
  /** Reopen the file at `state.verifiedBytes` to append to it. Null if it can't be. */
  open(key: ResumeKey, state: ResumeState): Promise<FileSink | null>;
  /** Record progress. Called as blocks are committed, and may be throttled. */
  checkpoint(key: ResumeKey, state: ResumeState): void | Promise<void>;
  /** Drop everything kept for this file. */
  forget(key: ResumeKey): void | Promise<void>;
  /**
   * Everything kept for this origin, for a seeder to re-offer. Optional: a
   * store written before seeding existed simply never seeds.
   */
  list?(): Promise<StoredFile[]>;
  /**
   * The bytes on disk, up to `state.verifiedBytes`, as a Blob. Null when the
   * file is gone — evicted, or never stored.
   */
  read?(key: ResumeKey): Promise<Blob | null>;
  /**
   * Record that the whole file is on disk, under `keepReceived`. Called after
   * the sink has closed, which is why — unlike `checkpoint` — it is not
   * clamped to what the store considers durable: by then it all is.
   *
   * Without it a completed download is forgotten as before, so a store that
   * doesn't implement it simply never seeds.
   */
  keep?(key: ResumeKey, state: ResumeState): void | Promise<void>;
};

export type RequestOptions = {
  /**
   * Defaults to an in-memory sink that assembles a Blob, which is refused for
   * files over `limits.maxMemoryBytes`.
   */
  sink?: FileSink;
};

export type TransferNotice =
  | { type: "incoming-offer"; item: FileItem }
  | { type: "received"; item: FileItem }
  | { type: "failed"; item: FileItem; code: FailureCode; message: string };

export type OfferRejection = {
  file: File;
  code: "empty" | "too-large";
  /** The limit that was exceeded, in bytes (0 for `empty`). */
  limit: number;
};

export type FileTransferOptions = {
  peerId: PeerId;
  /**
   * Deliver a signal to one peer (`to`) or to every peer. Return false when
   * there is no channel to carry it; the manager then treats it as not sent.
   */
  sendSignal: (payload: FileSignal, to?: PeerId) => boolean;
  onItemsChange: (items: FileItem[]) => void;
  onNotice?: (notice: TransferNotice) => void;
  /**
   * ICE servers, or a function returning them. TURN credentials are usually
   * short-lived, and a fixed array is read once when the manager is created —
   * so a transfer started an hour later would dial TURN with credentials that
   * expired. A function is called for each peer connection instead, letting
   * the application hand over whatever is current.
   *
   * Synchronous on purpose: `request` returns a boolean, so there is nothing
   * to await here without making it async, which would be a breaking change.
   * Refresh credentials on your own schedule and return the latest.
   */
  iceServers?: RTCIceServer[] | (() => RTCIceServer[]);
  limits?: Partial<TransferLimits>;
  createId?: () => string;
  /** Override for environments without a global `RTCPeerConnection`. */
  createPeerConnection?: (config: RTCConfiguration) => RTCPeerConnection;
  /**
   * Protocol features to advertise. Defaults to all of them where
   * `crypto.subtle` exists (secure contexts), and none otherwise. Pass `[]` to
   * behave exactly like a v1 peer.
   */
  capabilities?: Capability[];
  /**
   * Keeps partial downloads across page loads. Used only for offers that carry
   * a `digest` and peers that support `resume`.
   */
  resume?: ResumeProvider;
  /**
   * Keep a download in the `resume` store once it finishes, instead of
   * deleting it at the finish line, so `seed` can offer it to other peers.
   * Needs a store that implements `keep`, `list` and `read`.
   *
   * The store then grows without bound unless the application sweeps it: what
   * is worth keeping, and for how long, is not something this library can
   * decide.
   */
  keepReceived?: boolean;
  /**
   * Offer a download's verified prefix to the rest of the room while it is
   * still arriving, so the second device to get a file starts serving the
   * third before it has finished — and, under `keepReceived`, the finished
   * file once it has. On by default (the prefix only where `partial` is
   * advertised); turn it off to keep this device's uplink to itself until
   * `seed` is called.
   */
  seedWhileDownloading?: boolean;
};

type Timer = ReturnType<typeof setTimeout>;

/**
 * A download's sink and what has been written to it. It outlives a failed
 * transfer when the download can resume, so the next transfer appends to the
 * same sink.
 */
type Download = {
  sink: FileSink;
  /** Serialized sink work; never rejects, since failures fail the transfer. */
  writes: Promise<void>;
  /** Bytes written after passing their block check (blocks mode). */
  verifiedBytes: number;
  /** Hash of every block kept so far, in order; checked against the offer's digest. */
  blockHashes: string[];
  /** Set when this download is being kept across page loads. */
  key: ResumeKey | null;
  /** Queued sink work that hasn't finished yet. */
  pending: number;
  /** `close` has been called and hasn't resolved yet. */
  closing: boolean;
  /** `close` or `abort` has been called. */
  settled: boolean;
  /** Set while the download pulls from several peers at once. */
  swarm: Swarm | null;
};

/** The parallel side of a download: who fetches what, and what waits in memory. */
type Swarm = {
  scheduler: SegmentScheduler;
  /** Peers that failed this download; not asked again while it runs. */
  excluded: Set<PeerId>;
  /** Where the download stood when the swarm started. */
  base: number;
  /** Bytes arrived since, from every source; what `item.bytes` counts on top of `base`. */
  arrived: number;
};

class CorruptBlockError extends Error {}

type Transfer = {
  id: string;
  role: "send" | "receive";
  remotePeer: PeerId;
  itemId: string;
  pc: RTCPeerConnection;
  channel: RTCDataChannel | null;
  pendingCandidates: RTCIceCandidateInit[];
  stallTimer: Timer | null;
  /** One ICE restart is attempted per transfer; this records that it was spent. */
  iceRestarted: boolean;
  /** Running while a restart is in flight, and the deadline for giving up on it. */
  restartTimer: Timer | null;
  /** Receive side only: where this transfer's bytes are written. */
  download: Download | null;
  /** Both peers negotiated `blocks` for this transfer. */
  blocks: boolean;
  /** First byte this transfer carries; non-zero when resuming. */
  offset: number;
  /** Receive side, blocks mode: the block being assembled. */
  blockParts: Uint8Array<ArrayBuffer>[];
  blockReceived: number;
  blockStart: number;
  /** A write failed or a block was corrupt: skip everything queued after it. */
  discard: boolean;
  /** "done" arrived and the sink is closing. */
  finishing: boolean;
  received: number;
  /** Last rate sample: when it was taken and how many bytes had arrived. */
  rateAt: number;
  rateBytes: number;
  /** Exponential moving average of the receive rate, in bytes per second. */
  rate: number;
  doneSent: boolean;
  closed: boolean;
  /** Send side, flow mode: bytes handed to the channel, and bytes the receiver has committed. */
  sentBytes: number;
  creditedBytes: number;
  /** Both peers negotiated `flow` for this transfer. */
  flow: boolean;
  /** Resolves when a credit arrives, while the sender is waiting for room. */
  onCredit: (() => void) | null;
  /** The offer this transfer asked for, or serves. */
  sourceOfferId: string;
  /** Both peers negotiated `range`: the channel carries one range after another. */
  ranged: boolean;
  /** Ranged: the range in flight. Null on the receiver while the transfer is idle. */
  segment: Segment | null;
  /** Bytes moved over the transfer's life, across ranges; what its rate is drawn from. */
  moved: number;
  /** Send side, ranged: bytes credited for ranges already finished. */
  served: number;
  /** Send side, ranged: resolves with the next range the receiver asks for, or null. */
  onNext: ((range: Segment | null) => void) | null;
  /** Send side, ranged: a `next` that arrived before the sender was waiting for it. */
  pendingNext: Segment | null;
};

const DONE_MESSAGE = "done";
/** Sender → receiver, ranged: this range is complete, `{"t":"seg","b":end}`. */
const SEG_PREFIX = '{"t":"seg"';
/** Receiver → sender, ranged: serve this range next, `{"t":"next","o":start,"e":end}`. */
const NEXT_PREFIX = '{"t":"next"';
/** Every capability a ranged transfer depends on, on both ends. */
const RANGE_CAPS: readonly Capability[] = ["blocks", "resume", "flow", "partial", "range"];
/** Receiver → sender, in blocks+flow mode: how many bytes are safely committed. */
const CREDIT_PREFIX = '{"t":"credit"';
/**
 * Sender → receiver, in `partial` mode: this is everything I hold. Not a
 * failure — the receiver keeps what arrived and continues at another peer.
 */
const PART_PREFIX = '{"t":"part"';
/**
 * How many times a download may change source before it gives up. A room of
 * peers that all claim to have the file and none of which can serve it would
 * otherwise spin; the count is cleared whenever bytes actually arrive, so a
 * long download that switches often is not punished for it.
 */
const MAX_HANDOFF_ATTEMPTS = 8;
/**
 * How often, at most, a download that is also being offered re-announces how
 * much it has. Time rather than bytes: every announce is a signal to every
 * capable peer, and on a fast link a byte cadence would spend a relay's
 * signal budget on bookkeeping and starve the handshakes that move files.
 * A stale `have` costs little — a peer asking for more than is there gets
 * what there is and a `part`, and continues elsewhere.
 */
const REANNOUNCE_MS = 5_000;
const ACK_MESSAGE = "ack";
const PROGRESS_EMIT_MS = 100;
const RECEIVER_CLOSE_GRACE_MS = 5_000;
/**
 * How long a sender that has sent "done" waits for the receiver's "ack". Longer
 * than a stall, because the receiver may be committing a large file to disk.
 */
const ACK_TIMEOUT_MS = 2 * 60_000;
const RATE_SAMPLE_MS = 500;
/** Weight of the newest sample; low enough that one slow chunk doesn't swing the ETA. */
const RATE_SMOOTHING = 0.3;

const MESSAGES: Record<Exclude<FailureCode, "remote-canceled">, string> = {
  stalled: "The transfer stalled. Try again.",
  nat: "Couldn't connect directly to the other device. This network blocks peer-to-peer.",
  "read-error": "Couldn't read the file on the sending device.",
  negotiation: "Couldn't negotiate a connection.",
  incomplete: "The file arrived incomplete. Try again.",
  overflow: "The sender sent more data than announced.",
  canceled: "Download canceled.",
  revoked: "The sender stopped sharing this file.",
  "sender-left": "The sender left.",
  closed: "The connection closed before the file finished.",
  "write-error": "Couldn't save the file on this device.",
  corrupt: "Part of the file arrived damaged. Try again.",
  "needs-sink": "This file is too large to download into memory.",
  "digest-mismatch": "The file that arrived isn't the one that was offered.",
  paused: "Download paused.",
};

/** Failures worth resuming after: the data so far is good, the link wasn't. */
const RESUMABLE = new Set<FailureCode>([
  "paused",
  "stalled",
  "nat",
  "negotiation",
  "closed",
  "corrupt",
  "sender-left",
  "remote-canceled",
]);

const HASH_PATTERN = /^[0-9a-f]{64}$/;

function hasSubtleCrypto() {
  return typeof crypto !== "undefined" && typeof crypto.subtle?.digest === "function";
}

function toHex(bytes: Uint8Array<ArrayBuffer>) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function fromHex(hex: string) {
  const bytes = new Uint8Array(hex.length / 2);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}

async function sha256Hex(data: Uint8Array<ArrayBuffer>) {
  return toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", data)));
}

/**
 * The file's digest: SHA-256 over its block digests, joined as raw bytes. It
 * covers the whole file without the receiver having to hold it, since the
 * block hashes are all it keeps.
 */
async function digestOfBlocks(blockHashes: string[]) {
  const joined = new Uint8Array(blockHashes.length * 32);
  for (const [index, hash] of blockHashes.entries()) {
    joined.set(fromHex(hash), index * 32);
  }
  return sha256Hex(joined);
}

function joinParts(parts: Uint8Array<ArrayBuffer>[], length: number) {
  const joined = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    joined.set(part, offset);
    offset += part.byteLength;
  }
  return joined;
}

/** The in-band credit from a receiver: `{"t":"credit","b":1048576}`. */
function parseCreditMessage(raw: string) {
  try {
    const message: unknown = JSON.parse(raw);
    if (
      typeof message === "object" &&
      message !== null &&
      "t" in message &&
      message.t === "credit" &&
      "b" in message &&
      Number.isSafeInteger(message.b) &&
      (message.b as number) >= 0
    ) {
      return message.b as number;
    }
  } catch {
    // not JSON
  }
  return null;
}

/** The in-band end of a partial send: `{"t":"part","b":2097152}`. */
function parsePartMessage(raw: string) {
  try {
    const message: unknown = JSON.parse(raw);
    if (
      typeof message === "object" &&
      message !== null &&
      "t" in message &&
      message.t === "part" &&
      "b" in message &&
      Number.isSafeInteger(message.b) &&
      (message.b as number) >= 0
    ) {
      return message.b as number;
    }
  } catch {
    // not JSON
  }
  return null;
}

/** The in-band end of one range: `{"t":"seg","b":8388608}`. */
function parseSegMessage(raw: string) {
  try {
    const message: unknown = JSON.parse(raw);
    if (
      typeof message === "object" &&
      message !== null &&
      "t" in message &&
      message.t === "seg" &&
      "b" in message &&
      Number.isSafeInteger(message.b) &&
      (message.b as number) > 0
    ) {
      return message.b as number;
    }
  } catch {
    // not JSON
  }
  return null;
}

/** The receiver's request for another range: `{"t":"next","o":0,"e":8388608}`. */
function parseNextMessage(raw: string): Segment | null {
  try {
    const message: unknown = JSON.parse(raw);
    if (
      typeof message === "object" &&
      message !== null &&
      "t" in message &&
      message.t === "next" &&
      "o" in message &&
      "e" in message &&
      Number.isSafeInteger(message.o) &&
      Number.isSafeInteger(message.e) &&
      (message.o as number) >= 0 &&
      (message.e as number) > (message.o as number)
    ) {
      return { start: message.o as number, end: message.e as number };
    }
  } catch {
    // not JSON
  }
  return null;
}

/** The in-band message that follows each block: `{"t":"block","i":0,"h":"…"}`. */
function parseBlockMessage(raw: string) {
  try {
    const message: unknown = JSON.parse(raw);
    if (
      typeof message === "object" &&
      message !== null &&
      "t" in message &&
      message.t === "block" &&
      "i" in message &&
      Number.isSafeInteger(message.i) &&
      "h" in message &&
      typeof message.h === "string" &&
      HASH_PATTERN.test(message.h)
    ) {
      return { index: message.i as number, hash: message.h };
    }
  } catch {
    // not JSON
  }
  return null;
}

/**
 * What `createFileTransferManager` returns.
 *
 * Declared rather than inferred from the implementation, so that this is the
 * public surface: it can be implemented or stubbed, it carries its own
 * documentation, and widening it is a deliberate edit here rather than a
 * side effect of adding a property to an object literal.
 */
export type FileTransferManager = {
  /** Feed in a signal from another peer, as delivered by your signaling channel. */
  handleSignal(from: PeerId, payload: FileSignal): void;
  /** Call once signaling is ready: asks peers for their offers and re-announces ours. */
  announce(): void;
  /** Announce files to every peer. */
  offerFiles(
    entries: Array<File | OfferEntry>,
    options?: OfferOptions,
  ): { offered: number; rejected: OfferRejection[] };
  /**
   * Re-offer files this device already holds in its `resume` store, as
   * returned by that store's `list`. Returns the items created.
   *
   * Nothing is hashed: the digest came with the offer and was checked against
   * every block on arrival, so it is already known and already trusted. A
   * prefix is offered as a partial seed where `partial` is advertised, and
   * skipped otherwise. Skipped too: files this device is already offering
   * under the same digest, and any digest it was asked to stop passing on —
   * `revoke` on a seeded item — for the rest of the manager's life.
   */
  seed(entries: StoredFile[]): FileItem[];
  /** Stop sharing an outgoing file, cutting off any download in flight. */
  revoke(id: string): void;
  /** Ask the sender for an incoming file. False if it can't be downloaded. */
  request(id: string, options?: RequestOptions): boolean;
  /** Pause an incoming download, keeping every verified block. */
  pause(id: string): boolean;
  /** Continue a paused or failed download. The same as calling `request` again. */
  resume(id: string, options?: RequestOptions): boolean;
  /** Abort an in-progress incoming download. */
  cancel(id: string): void;
  /** Remove a finished, failed, or revoked incoming item from the list. */
  dismiss(id: string): void;
  /**
   * Every item, newest first — the same snapshot `onItemsChange` receives, for
   * a caller that needs to read the current state rather than mirror it.
   */
  getItems(): FileItem[];
  /** One item by id, or undefined. A copy, like `getItems`. */
  getItem(id: string): FileItem | undefined;
  /** Tear everything down: close transfers, abort sinks, stop emitting. */
  dispose(): void;
};

function createMemorySink(mime: string): FileSink {
  let parts: Uint8Array<ArrayBuffer>[] = [];
  return {
    write(chunk) {
      parts.push(chunk);
    },
    close() {
      const blob = new Blob(parts, { type: mime || "application/octet-stream" });
      parts = [];
      return blob;
    },
    abort() {
      parts = [];
    },
  };
}

function abortSink(sink: FileSink) {
  void Promise.resolve()
    .then(() => sink.abort())
    .catch(() => {
      // nothing more to release
    });
}

function itemKey(peerId: PeerId, offerId: string) {
  return `${peerId}:${offerId}`;
}


/**
 * Peer-to-peer file transfer over WebRTC data channels.
 *
 * Senders announce file metadata over the signaling channel and keep only a
 * `File` reference in memory. A receiver that asks for a file gets its own
 * RTCPeerConnection; bytes flow peer-to-peer and never pass through the
 * signaling server.
 */
export function createFileTransferManager(
  options: FileTransferOptions,
): FileTransferManager {
  const { peerId: selfId, sendSignal, onItemsChange } = options;
  const onNotice = options.onNotice ?? (() => {});
  const iceServers = options.iceServers ?? DEFAULT_ICE_SERVERS;
  const limits: TransferLimits = { ...DEFAULT_LIMITS, ...options.limits };
  const createId = options.createId ?? createRandomId;
  const newPeerConnection =
    options.createPeerConnection ?? ((config) => new RTCPeerConnection(config));
  const resumeStore = options.resume;
  const keepReceived = options.keepReceived === true;
  const seedWhileDownloading = options.seedWhileDownloading !== false;
  const advertised = new Set(
    options.capabilities ?? (hasSubtleCrypto() ? CAPABILITIES : []),
  );
  const selfCaps: Capability[] = advertised.has("blocks")
    ? CAPABILITIES.filter((cap) => advertised.has(cap))
    : [];

  const items = new Map<string, FileItem>();
  const outgoingFiles = new Map<string, File>();
  /**
   * Offer id → the store key of a file this device holds but did not pick:
   * `seed` registers it here and `startSend` reads the bytes back when a peer
   * asks, so seeding costs a map entry rather than a file in memory.
   */
  const outgoingSources = new Map<string, ResumeKey>();
  /** Offer id → its file's block hashes, once hashed for a `digest`. */
  const offerBlockHashes = new Map<string, string[]>();
  const transfers = new Map<string, Transfer>();
  /** Incoming item id → its download, while one is running or can resume. */
  const downloads = new Map<string, Download>();
  /** Incoming item id → what a previous page load left on disk. */
  const stored = new Map<string, ResumeState>();
  /**
   * What each peer said it supports in its `hello`. Offers are broadcast, so
   * this is the only place a sender learns who can understand a partial one
   * before it has anything to send them.
   */
  const peerCaps = new Map<PeerId, Capability[]>();
  /**
   * Per download: how many times it has changed source, and which peers let it
   * down. Reset whenever bytes actually arrive, so only a run of sources that
   * all fail without progress can exhaust it.
   */
  const handoffs = new Map<string, { attempts: number; bytes: number; tried: Set<PeerId> }>();
  /**
   * Incoming item id → the outgoing offer passing its verified prefix on,
   * while it downloads, and the timer for its next re-announce.
   */
  const partialSeeds = new Map<string, { offerId: string; timer: Timer | null }>();
  /**
   * Digests this device was told to stop passing on. Remembered for the
   * manager's life, so a growing download or a later `seed` doesn't quietly
   * offer again what someone just withdrew.
   */
  const withdrawn = new Set<string>();
  let emitTimer: Timer | null = null;
  let disposed = false;

  // ---------------------------------------------------------------------------
  // State emission

  function emit() {
    if (emitTimer !== null) {
      clearTimeout(emitTimer);
      emitTimer = null;
    }
    if (disposed) {
      return;
    }
    onItemsChange(snapshot());
  }

  /** Newest first, each item copied so a consumer cannot mutate our state. */
  function snapshot() {
    return [...items.values()]
      .sort((left, right) => right.ts - left.ts)
      .map((item) => ({ ...item }));
  }

  /** Coalesces high-frequency progress updates. */
  function emitSoon() {
    if (emitTimer === null && !disposed) {
      emitTimer = setTimeout(emit, PROGRESS_EMIT_MS);
    }
  }

  function hasActiveTransfer(id: string) {
    for (const transfer of transfers.values()) {
      if (transfer.itemId === id && !transfer.closed) {
        return true;
      }
    }
    return false;
  }

  function addItem(item: FileItem) {
    items.set(item.id, item);

    // Evict the oldest idle items beyond the cap.
    if (items.size > limits.maxItems) {
      const oldestFirst = [...items.values()].sort((a, b) => a.ts - b.ts);
      for (const candidate of oldestFirst) {
        if (items.size <= limits.maxItems) {
          break;
        }
        if (candidate.direction === "incoming" && !hasActiveTransfer(candidate.id)) {
          items.delete(candidate.id);
          releaseDownload(candidate.id);
        }
      }
    }
  }

  function toOffer(item: FileItem): FileSignal {
    return {
      type: "file-offer",
      offerId: item.offerId,
      name: item.name,
      size: item.size,
      mime: item.mime,
      ...(selfCaps.length > 0 && { caps: selfCaps }),
      ...(item.path && { path: item.path }),
      ...(item.batchId && { batchId: item.batchId }),
      ...(item.digest && { digest: item.digest }),
      ...(isPartial(item) && { have: item.have }),
    };
  }

  /** An outgoing offer this device can only serve part of. */
  function isPartial(item: FileItem) {
    return (
      item.direction === "outgoing" &&
      item.have !== undefined &&
      item.have > 0 &&
      item.have < item.size
    );
  }

  /**
   * Records what a peer supports, from any signal that says. `hello` only
   * reaches the peers already here when a device joins, so a device that was
   * here first would never learn a later one's capabilities from it; offers
   * and requests carry the same list, and every modern peer sends one or the
   * other soon enough. A peer that turns out to take partial offers is sent
   * any this device is making.
   */
  function learnCaps(from: PeerId, caps: Capability[] | undefined) {
    if (!caps) {
      return;
    }
    const before = peerCaps.get(from);
    peerCaps.set(from, caps);
    if (!before?.includes("partial") && caps.includes("partial")) {
      for (const item of outgoingItems()) {
        if (isPartial(item)) {
          announceOffer(item, from);
        }
      }
    }
  }

  /**
   * Announces an offer — to one peer, or to the room.
   *
   * A complete offer is broadcast, as it always has been. A partial one is
   * sent only to peers that advertised `partial`, because a peer that doesn't
   * understand `have` would read it as a whole file and get a `part` it has no
   * way to act on. `hello` is where those peers become known, so this runs
   * again for each one that arrives.
   */
  function announceOffer(item: FileItem, to?: PeerId) {
    if (!isPartial(item) || !selfCaps.includes("partial")) {
      sendSignal(toOffer(item), to);
      return;
    }
    if (to !== undefined) {
      if (peerCaps.get(to)?.includes("partial")) {
        sendSignal(toOffer(item), to);
      }
      return;
    }
    for (const [peer, caps] of peerCaps) {
      if (caps.includes("partial")) {
        sendSignal(toOffer(item), peer);
      }
    }
  }

  function hasCap(cap: Capability, remote: Capability[] | undefined) {
    return selfCaps.includes(cap) && remote?.includes(cap) === true;
  }

  function createDownload(sink: FileSink): Download {
    return {
      sink,
      writes: Promise.resolve(),
      verifiedBytes: 0,
      blockHashes: [],
      key: null,
      pending: 0,
      closing: false,
      settled: false,
      swarm: null,
    };
  }

  /** Forget a download and abort its sink once queued work has drained. */
  function releaseDownload(itemId: string) {
    handoffs.delete(itemId);
    settlePartialSeed(itemId, false);
    const download = downloads.get(itemId);
    if (!download) {
      return;
    }
    downloads.delete(itemId);
    if (download.settled) {
      return;
    }
    download.settled = true;
    void download.writes.then(() => abortSink(download.sink));
  }

  function outgoingItems() {
    return [...items.values()].filter((item) => item.direction === "outgoing");
  }

  // ---------------------------------------------------------------------------
  // Transfer lifecycle

  /** What only means something while a download runs. */
  function clearRate(item: FileItem) {
    item.bytesPerSecond = undefined;
    item.etaMs = undefined;
    item.verifiedBytes = undefined;
    item.incomingTransfers = undefined;
  }

  /** Updates a receive transfer's smoothed rate from the bytes it has moved. */
  function sampleRate(transfer: Transfer) {
    const now = Date.now();
    if (transfer.rateAt === 0) {
      transfer.rateAt = now;
      transfer.rateBytes = transfer.moved;
      return;
    }
    const elapsed = now - transfer.rateAt;
    if (elapsed < RATE_SAMPLE_MS) {
      return;
    }
    const instant = ((transfer.moved - transfer.rateBytes) * 1000) / elapsed;
    transfer.rate =
      transfer.rate === 0
        ? instant
        : RATE_SMOOTHING * instant + (1 - RATE_SMOOTHING) * transfer.rate;
    transfer.rateAt = now;
    transfer.rateBytes = transfer.moved;
  }

  /**
   * Rebuilds an incoming item's progress from its open receive transfers: how
   * much has arrived, the rate summed across sources, the ETA at that rate,
   * and what each source has sent.
   */
  function noteProgress(item: FileItem) {
    const download = downloads.get(item.id);
    const live = receiveTransfers(item.id);
    if (download?.swarm) {
      item.bytes = Math.min(item.size, download.swarm.base + download.swarm.arrived);
    } else if (live.length === 1) {
      item.bytes = live[0].received;
    }
    let total = 0;
    item.incomingTransfers = live.map((transfer) => {
      sampleRate(transfer);
      total += transfer.rate;
      const rate = Math.round(transfer.rate);
      return {
        peerId: transfer.remotePeer,
        bytes: transfer.moved,
        ...(rate > 0 && { bytesPerSecond: rate }),
      };
    });
    if (total > 0) {
      item.bytesPerSecond = Math.round(total);
      item.etaMs = Math.round(((item.size - item.bytes) / total) * 1000);
    }
  }

  /**
   * What a send transfer has actually delivered. With `flow` the receiver
   * credits what it has committed, which is the honest number; without it the
   * best the sender knows is what it handed to the channel.
   */
  function deliveredBytes(transfer: Transfer) {
    if (transfer.ranged && transfer.segment) {
      // Ranges jump about the file, so an offset is not a count: add up what
      // each finished range delivered, plus how far into this one it is.
      return transfer.served + transfer.creditedBytes - transfer.segment.start;
    }
    return transfer.flow ? transfer.creditedBytes : transfer.sentBytes;
  }

  /**
   * The send-side counterpart of `sampleRate`, kept separate because it reads
   * a different counter and writes onto the transfer rather than the item: an
   * item can have several send transfers, each with its own rate.
   */
  function sampleSendRate(transfer: Transfer) {
    const now = Date.now();
    const delivered = deliveredBytes(transfer);
    if (transfer.rateAt === 0) {
      transfer.rateAt = now;
      transfer.rateBytes = delivered;
      return;
    }
    const elapsed = now - transfer.rateAt;
    if (elapsed < RATE_SAMPLE_MS) {
      return;
    }
    const instant = ((delivered - transfer.rateBytes) * 1000) / elapsed;
    transfer.rate =
      transfer.rate === 0
        ? instant
        : RATE_SMOOTHING * instant + (1 - RATE_SMOOTHING) * transfer.rate;
    transfer.rateAt = now;
    transfer.rateBytes = delivered;
  }

  /**
   * Rebuilds an outgoing item's per-device progress from the transfers still
   * running for it. Called wherever a counter moves; the emit it schedules is
   * already coalesced, so this runs far more often than the UI sees it.
   */
  function refreshOutgoing(itemId: string) {
    const item = items.get(itemId);
    if (!item || item.direction !== "outgoing") {
      return;
    }
    const progress: OutgoingTransfer[] = [];
    for (const transfer of transfers.values()) {
      if (transfer.itemId !== itemId || transfer.role !== "send" || transfer.closed) {
        continue;
      }
      sampleSendRate(transfer);
      const bytes = deliveredBytes(transfer);
      const rate = Math.round(transfer.rate);
      progress.push({
        peerId: transfer.remotePeer,
        bytes,
        committed: transfer.flow,
        ...(rate > 0 && { bytesPerSecond: rate }),
        ...(rate > 0 && { etaMs: Math.round(((item.size - bytes) / rate) * 1000) }),
      });
    }
    item.outgoingTransfers = progress;
    emitSoon();
  }

  function touch(transfer: Transfer) {
    if (transfer.stallTimer !== null) {
      clearTimeout(transfer.stallTimer);
    }
    transfer.stallTimer = setTimeout(() => {
      failTransfer(transfer, "stalled", true);
    }, limits.stallMs);
  }

  function clearRestart(transfer: Transfer) {
    if (transfer.restartTimer !== null) {
      clearTimeout(transfer.restartTimer);
      transfer.restartTimer = null;
    }
  }

  /**
   * Re-offers with `iceRestart`, which gathers fresh candidates over the
   * existing connection rather than tearing the transfer down.
   *
   * Only the sender offers, because only the sender ever does: the receiver
   * answers a restart offer through the same path as the first one, so a peer
   * running an older version needs no new message type to take part. The
   * receiver's side of a restart is simply to wait, which is what the grace
   * timer buys it.
   */
  async function renegotiate(transfer: Transfer) {
    try {
      const offer = await transfer.pc.createOffer({ iceRestart: true });
      await transfer.pc.setLocalDescription(offer);
      sendSignal(
        {
          type: "rtc-description",
          transferId: transfer.id,
          description: { type: "offer", sdp: offer.sdp ?? "" },
        },
        transfer.remotePeer,
      );
    } catch {
      failTransfer(transfer, "nat", true);
    }
  }

  /**
   * One attempt to recover a failed connection, on both peers. False once that
   * attempt has been spent, which is the caller's cue to fail the transfer —
   * including when the restart itself reports `failed`, which is the ordinary
   * way a restart that cannot connect ends.
   */
  function beginIceRestart(transfer: Transfer): boolean {
    if (transfer.iceRestarted) {
      return false;
    }
    transfer.iceRestarted = true;
    // The channel is down for the duration, so nothing will touch the stall
    // timer; restarting it keeps the grace period from being cut short by a
    // stall that is really this reconnection.
    touch(transfer);
    transfer.restartTimer = setTimeout(() => {
      transfer.restartTimer = null;
      const current = transfers.get(transfer.id);
      if (current) {
        failTransfer(current, "nat", true);
      }
    }, limits.iceRestartMs);
    if (transfer.role === "send") {
      void renegotiate(transfer);
    }
    return true;
  }

  function closeTransfer(transfer: Transfer) {
    if (transfer.closed) {
      return false;
    }
    transfer.closed = true;
    if (transfer.stallTimer !== null) {
      clearTimeout(transfer.stallTimer);
      transfer.stallTimer = null;
    }
    clearRestart(transfer);
    transfer.onNext?.(null);
    transfer.onNext = null;
    try {
      transfer.channel?.close();
      transfer.pc.close();
    } catch {
      // already closed
    }
    transfers.delete(transfer.id);
    return true;
  }

  function finishSend(transfer: Transfer, completed: boolean) {
    if (!closeTransfer(transfer)) {
      return;
    }
    const item = items.get(transfer.itemId);
    if (item) {
      item.activeTransfers = Math.max(0, item.activeTransfers - 1);
      if (completed) {
        item.completedTransfers += 1;
      }
      // The transfer is closed now, so this drops it from the per-device list.
      refreshOutgoing(transfer.itemId);
      emit();
    }
  }

  function failTransfer(
    transfer: Transfer,
    code: FailureCode,
    notifyRemote: boolean,
    remoteReason?: string,
  ) {
    if (transfer.closed) {
      return;
    }
    const message =
      code === "remote-canceled" ? (remoteReason ?? "The transfer was canceled.") : MESSAGES[code];
    if (notifyRemote) {
      sendSignal(
        { type: "transfer-cancel", transferId: transfer.id, reason: message },
        transfer.remotePeer,
      );
    }

    if (transfer.role === "send") {
      finishSend(transfer, false);
      return;
    }

    closeTransfer(transfer);
    transfer.blockParts = [];
    const item = items.get(transfer.itemId);
    const download = transfer.download;
    if (!item || item.status === "done" || !download) {
      return;
    }

    const swarm = download.swarm;
    if (swarm) {
      // Whatever of its range had not arrived goes back to be fetched again.
      // A transfer that was idle had nothing out, and a sender giving up on
      // an idle channel says nothing against it.
      const working = transfer.segment !== null;
      swarm.arrived = Math.max(0, swarm.arrived - (transfer.received - transfer.blockStart));
      swarm.scheduler.release(transfer.id);
      if (download.verifiedBytes === item.size || download.closing) {
        // Every byte is here: committing it is `finishReceive`'s, and one
        // source going quiet now changes nothing.
        return;
      }
      // One source of several failing is not the download failing: the others
      // carry on, and its range goes to whichever is free first.
      if (
        code !== "paused" &&
        code !== "canceled" &&
        RESUMABLE.has(code) &&
        receiveTransfers(item.id).length > 0
      ) {
        if (working) {
          swarm.excluded.add(transfer.remotePeer);
        }
        pumpIdle(item, download);
        fillSwarm(item, download);
        if (!swarmStuck(item, download)) {
          noteProgress(item);
          emit();
          return;
        }
      }
      retireSwarm(item, download);
      stopReceives(item, message);
    }
    settleReceiveFailure(item, download, transfer, code, message);
  }

  /**
   * Settles a download whose transfer has failed: keeps the verified prefix
   * where it can be resumed, hands it to another peer where one has more, and
   * otherwise reports the failure.
   */
  function settleReceiveFailure(
    item: FileItem,
    download: Download,
    transfer: Transfer,
    code: FailureCode,
    message: string,
  ) {
    // A sink that is already closing can't take more bytes, so it can't resume.
    const retain =
      transfer.blocks &&
      !download.closing &&
      hasCap("resume", item.caps) &&
      RESUMABLE.has(code);

    const settle = () => {
      if (item.status === "done") {
        return;
      }
      // Another device in the room may have the rest. Trying it is not a
      // retry of something that failed — nothing is wrong with the bytes so
      // far — so nothing is reported and the item stays in flight.
      if (
        retain &&
        code !== "paused" &&
        downloads.get(item.id) === download &&
        !download.settled &&
        handoff(item, download, transfer.remotePeer)
      ) {
        return;
      }
      if (retain && downloads.get(item.id) === download && !download.settled) {
        item.resumableBytes = download.verifiedBytes;
      } else {
        releaseDownload(item.id);
        item.resumableBytes = undefined;
      }
      const paused = code === "paused" && item.resumableBytes !== undefined;
      item.status = paused ? "paused" : "failed";
      item.error = paused ? undefined : message;
      item.errorCode = paused ? undefined : code;
      item.bytes = item.resumableBytes ?? 0;
      clearRate(item);
      emit();
      if (!paused) {
        onNotice({ type: "failed", item: { ...item }, code, message });
      }
    };

    if (retain && download.pending > 0) {
      // Let verified blocks already queued land first, so resumableBytes is
      // final before anyone can press resume.
      void download.writes.then(settle);
    } else if (retain) {
      settle();
    } else {
      releaseDownload(item.id);
      settle();
    }
  }

  function createPeerConnection(transfer: Omit<Transfer, "pc">): RTCPeerConnection {
    // Resolved per connection, so a function can return credentials that were
    // refreshed since the manager was created.
    const pc = newPeerConnection({
      iceServers: typeof iceServers === "function" ? iceServers() : iceServers,
    });

    pc.addEventListener("icecandidate", (event) => {
      if (!event.candidate) {
        return;
      }
      const json = event.candidate.toJSON();
      const candidate: RtcCandidate = {
        candidate: json.candidate ?? "",
        sdpMid: json.sdpMid,
        sdpMLineIndex: json.sdpMLineIndex,
        usernameFragment: json.usernameFragment,
      };
      sendSignal(
        { type: "rtc-candidate", transferId: transfer.id, candidate },
        transfer.remotePeer,
      );
    });

    pc.addEventListener("connectionstatechange", () => {
      const current = transfers.get(transfer.id);
      if (!current) {
        return;
      }
      if (pc.connectionState === "connected") {
        // The restart took, or the connection recovered on its own.
        clearRestart(current);
        return;
      }
      if (pc.connectionState === "failed" && !beginIceRestart(current)) {
        failTransfer(current, "nat", true);
      }
    });

    return pc;
  }

  async function flushCandidates(transfer: Transfer) {
    const pending = transfer.pendingCandidates;
    transfer.pendingCandidates = [];
    for (const candidate of pending) {
      try {
        await transfer.pc.addIceCandidate(candidate);
      } catch {
        // stale or malformed candidate; ICE will use the others
      }
    }
  }

  function waitForDrain(channel: RTCDataChannel) {
    return new Promise<void>((resolve) => {
      const done = () => {
        channel.removeEventListener("bufferedamountlow", done);
        channel.removeEventListener("close", done);
        resolve();
      };
      channel.addEventListener("bufferedamountlow", done);
      channel.addEventListener("close", done);
    });
  }

  /** Resolves when the receiver credits more bytes, or the transfer ends. */
  function waitForCredit(transfer: Transfer) {
    return new Promise<void>((resolve) => {
      transfer.onCredit = () => {
        transfer.onCredit = null;
        resolve();
      };
    });
  }

  /**
   * Sends one chunk once the channel has room, and — in flow mode — once the
   * receiver is no longer `windowBytes` behind. False if the transfer ended.
   */
  async function sendChunk(
    transfer: Transfer,
    channel: RTCDataChannel,
    chunk: ArrayBuffer | string,
  ) {
    while (
      channel.bufferedAmount > limits.bufferHighBytes ||
      (transfer.flow && transfer.sentBytes - transfer.creditedBytes > limits.windowBytes)
    ) {
      if (transfer.closed || channel.readyState !== "open") {
        return false;
      }
      await (channel.bufferedAmount > limits.bufferHighBytes
        ? waitForDrain(channel)
        : // The stall timer is running: a receiver that never credits fails it.
          waitForCredit(transfer));
    }
    if (transfer.closed || channel.readyState !== "open") {
      return false;
    }
    if (typeof chunk === "string") {
      channel.send(chunk);
    } else {
      channel.send(chunk);
      transfer.sentBytes += chunk.byteLength;
      // Without `flow` this is the only signal the sender has that bytes are
      // moving, so it is what an upload bar has to be drawn from.
      if (!transfer.flow) {
        refreshOutgoing(transfer.itemId);
      }
    }
    touch(transfer);
    return true;
  }

  /**
   * Waits, without a stall timer, for the receiver to ask for another range:
   * an idle source is the receiver's choice, made while it waits for slower
   * peers to fill the gap before its buffer. A receiver that has gone away
   * closes the channel, or is given up on after the ack timeout.
   */
  function waitForNext(transfer: Transfer) {
    if (transfer.pendingNext) {
      const next = transfer.pendingNext;
      transfer.pendingNext = null;
      return Promise.resolve<Segment | null>(next);
    }
    if (transfer.closed) {
      return Promise.resolve<Segment | null>(null);
    }
    if (transfer.stallTimer !== null) {
      clearTimeout(transfer.stallTimer);
    }
    transfer.stallTimer = setTimeout(() => finishSend(transfer, false), ACK_TIMEOUT_MS);
    return new Promise<Segment | null>((resolve) => {
      transfer.onNext = (range) => {
        transfer.onNext = null;
        resolve(range);
      };
    });
  }

  /** A range that starts on a block and ends on one, or at the end of the file. */
  function validRange(range: Segment, size: number) {
    return (
      range.start % BLOCK_BYTES === 0 &&
      range.start < range.end &&
      range.end <= size &&
      (range.end % BLOCK_BYTES === 0 || range.end === size)
    );
  }

  /**
   * `source` is a Blob rather than a File because a seeded offer is served out
   * of the resume store, which hands back bytes and not a named file. Only
   * `slice` and `size` are used, and `File extends Blob`.
   */
  async function pumpFile(transfer: Transfer, channel: RTCDataChannel, source: Blob) {
    const item = items.get(transfer.itemId);
    const cachedHashes = item && offerBlockHashes.get(item.offerId);
    const maxMessage = transfer.pc.sctp?.maxMessageSize;
    const chunkSize =
      maxMessage && maxMessage > 0
        ? Math.min(limits.chunkBytes, maxMessage)
        : limits.chunkBytes;

    /** Sends the blocks of `[from, to)`. False if the transfer ended. */
    async function sendBlocks(from: number, to: number) {
      for (let start = from; start < to; start += BLOCK_BYTES) {
        const block = new Uint8Array(
          await source.slice(start, Math.min(start + BLOCK_BYTES, to)).arrayBuffer(),
        );
        const index = start / BLOCK_BYTES;
        // Hashed already if this offer carries a digest.
        const hash = cachedHashes?.[index] ?? (await sha256Hex(block));
        for (let offset = 0; offset < block.byteLength; offset += chunkSize) {
          const chunk = block.buffer.slice(offset, offset + chunkSize);
          if (!(await sendChunk(transfer, channel, chunk))) {
            return false;
          }
        }
        const message = JSON.stringify({ t: "block", i: index, h: hash });
        if (!(await sendChunk(transfer, channel, message))) {
          return false;
        }
      }
      return true;
    }

    try {
      if (transfer.ranged && transfer.segment) {
        // One range after another, for as long as the receiver asks. A range
        // past what this device holds is served up to there and ended with
        // `part`, below, exactly as an unranged partial send would end.
        let range: Segment | null = transfer.segment;
        while (range) {
          const stop = Math.min(range.end, source.size);
          if (!(await sendBlocks(range.start, stop))) {
            return;
          }
          if (stop < range.end) {
            break;
          }
          if (!(await sendChunk(transfer, channel, JSON.stringify({ t: "seg", b: range.end })))) {
            return;
          }
          range = await waitForNext(transfer);
          if (!range) {
            return;
          }
          if (!validRange(range, item?.size ?? source.size)) {
            failTransfer(transfer, "corrupt", true);
            return;
          }
          touch(transfer);
          // Credits restart with the range: they are offsets into it.
          transfer.served += transfer.creditedBytes - transfer.segment.start;
          transfer.segment = range;
          transfer.sentBytes = range.start;
          transfer.creditedBytes = range.start;
        }
      } else if (transfer.blocks) {
        if (!(await sendBlocks(transfer.offset, source.size))) {
          return;
        }
      } else {
        for (let offset = 0; offset < source.size; ) {
          if (transfer.closed || channel.readyState !== "open") {
            return;
          }
          const chunk = await source.slice(offset, offset + chunkSize).arrayBuffer();
          if (!(await sendChunk(transfer, channel, chunk))) {
            return;
          }
          offset += chunk.byteLength;
        }
      }
      // Everything this device holds, which is not everything there is: the
      // receiver keeps it and picks the rest up from another peer. A ranged
      // send only gets here by running out.
      const short = transfer.ranged || (item !== undefined && source.size < item.size);
      const end = short
        ? JSON.stringify({ t: "part", b: source.size })
        : DONE_MESSAGE;
      if (!(await sendChunk(transfer, channel, end))) {
        return;
      }
      // After a prefix there is no ack to wait for: the receiver closes once it
      // has kept what arrived. Closing from this side instead could discard
      // blocks still queued behind the message, so the wait is the same.
      transfer.doneSent = true;
      // Only the receiver's ack says the file was saved; its commit may take a
      // while, so wait for it instead of treating the quiet as a stall. Reusing
      // the stall slot means closeTransfer clears this timer too.
      if (transfer.stallTimer !== null) {
        clearTimeout(transfer.stallTimer);
      }
      transfer.stallTimer = setTimeout(() => finishSend(transfer, false), ACK_TIMEOUT_MS);
    } catch {
      failTransfer(transfer, "read-error", true);
    }
  }

  function newTransfer(
    id: string,
    role: Transfer["role"],
    remotePeer: PeerId,
    itemId: string,
    setup: Pick<Transfer, "download" | "blocks" | "offset" | "flow" | "sourceOfferId"> &
      Partial<Pick<Transfer, "ranged" | "segment">>,
  ): Transfer {
    const base = {
      id,
      role,
      remotePeer,
      itemId,
      channel: null,
      pendingCandidates: [],
      stallTimer: null,
      iceRestarted: false,
      restartTimer: null,
      ...setup,
      blockParts: [],
      blockReceived: 0,
      blockStart: setup.offset,
      discard: false,
      finishing: false,
      received: setup.offset,
      rateAt: 0,
      rateBytes: 0,
      rate: 0,
      doneSent: false,
      closed: false,
      sentBytes: setup.offset,
      creditedBytes: setup.offset,
      flow: setup.flow,
      onCredit: null,
      ranged: setup.ranged ?? false,
      segment: setup.segment ?? null,
      moved: 0,
      served: 0,
      onNext: null,
      pendingNext: null,
    };
    return { ...base, pc: createPeerConnection(base) };
  }

  function handoffState(itemId: string, bytes: number) {
    const state = handoffs.get(itemId);
    if (!state || bytes > state.bytes) {
      const fresh = { attempts: 0, bytes, tried: new Set<PeerId>() };
      handoffs.set(itemId, fresh);
      return fresh;
    }
    return state;
  }

  /**
   * Which peer to pull this file from, starting at `from`.
   *
   * Downloads are strictly sequential, so what a peer has is always a prefix
   * and a single number decides whether it is any use: a source that holds no
   * more than this device already does has nothing to give. Among the rest, one
   * that hasn't already let this download down is preferred, and then whichever
   * holds the most — which for complete sources is all of them.
   */
  function pickSource(item: FileItem, from: number): ItemSource | null {
    const usable = (item.sources ?? []).filter(
      (source) =>
        source.have > from &&
        // Continuing part way through needs both the hashes and the offset.
        (from === 0 ||
          (hasCap("blocks", source.caps) && hasCap("resume", source.caps))),
    );
    if (usable.length === 0) {
      return null;
    }
    const tried = handoffs.get(item.id)?.tried;
    const fresh = tried ? usable.filter((source) => !tried.has(source.peerId)) : usable;
    const pool = fresh.length > 0 ? fresh : usable;
    return pool.reduce((best, source) => (source.have > best.have ? source : best));
  }

  /**
   * Continues a download at another peer, keeping the sink and every verified
   * block. False when there is nowhere to continue, which is the caller's cue
   * to settle the item as a failure.
   *
   * The sink, the verified watermark and the block hashes carry over: each
   * block was checked against the hash sent beside it, whoever sent it. Those
   * hashes come in-band from the sender, though, so blocks from different
   * sources are only known to belong to the offered file once the whole-file
   * digest matches at the end. A peer that claims a digest it doesn't hold
   * fails the download there — `digest-mismatch`, with nothing kept — rather
   * than corrupting it silently.
   */
  function handoff(item: FileItem, download: Download, failed?: PeerId): boolean {
    const state = handoffState(item.id, download.verifiedBytes);
    if (failed !== undefined) {
      state.tried.add(failed);
    }
    if (state.attempts >= MAX_HANDOFF_ATTEMPTS) {
      return false;
    }
    const next = pickSource(item, download.verifiedBytes);
    if (!next || next.peerId === failed) {
      return false;
    }
    state.attempts += 1;
    promoteSource(item, next);
    return beginReceive(item, download, true);
  }

  /** A source every ranged transfer can be opened to. */
  function rangeCapable(source: ItemSource) {
    return RANGE_CAPS.every((cap) => hasCap(cap, source.caps));
  }

  /** Receive transfers of an item that are still open. */
  function receiveTransfers(itemId: string) {
    return [...transfers.values()].filter(
      (transfer) => transfer.itemId === itemId && transfer.role === "receive" && !transfer.closed,
    );
  }

  /**
   * Whether to pull this download from several peers at once: a file large
   * enough to be worth the extra handshakes, and at least two peers that have
   * more of it than this device and can serve it a range at a time.
   */
  function canSwarm(item: FileItem, download: Download) {
    if (limits.maxSources < 2 || item.size < limits.minParallelBytes) {
      return false;
    }
    const tried = handoffs.get(item.id)?.tried;
    const usable = (item.sources ?? []).filter(
      (source) =>
        rangeCapable(source) &&
        source.have > download.verifiedBytes &&
        !tried?.has(source.peerId),
    );
    return usable.length >= 2;
  }

  /**
   * Opens one receive transfer: a connection to `source`, and a request for
   * the file from `offset` — or, ranged, for `segment` only, with the channel
   * kept open for more. False when the request could not be sent.
   */
  function openReceive(
    item: FileItem,
    download: Download,
    source: { peerId: PeerId; offerId: string },
    segment: Segment | null,
    transferId = createId(),
  ) {
    const blocks = hasCap("blocks", item.caps) || segment !== null;
    const flow = blocks && (hasCap("flow", item.caps) || segment !== null);
    const offset = segment ? segment.start : download.verifiedBytes;

    const transfer = newTransfer(transferId, "receive", source.peerId, item.id, {
      download,
      blocks,
      flow,
      offset,
      sourceOfferId: source.offerId,
      ranged: segment !== null,
      segment,
    });
    transfer.pc.addEventListener("datachannel", (event) => {
      attachReceiveChannel(transfer, event.channel);
    });

    const signal: FileSignal = {
      type: "file-request",
      offerId: source.offerId,
      transferId,
      ...(selfCaps.length > 0 && { caps: selfCaps }),
      ...(offset > 0 && { offset }),
      ...(segment && { end: segment.end }),
    };
    if (!sendSignal(signal, source.peerId)) {
      closeTransfer(transfer);
      return false;
    }
    transfers.set(transferId, transfer);
    touch(transfer);
    return true;
  }

  /**
   * Opens ranged transfers to sources the download isn't using yet, up to
   * `limits.maxSources`, for as long as there is work they can take. Returns
   * how many it opened.
   */
  function fillSwarm(item: FileItem, download: Download) {
    const swarm = download.swarm;
    if (!swarm || download.settled) {
      return 0;
    }
    const live = receiveTransfers(item.id);
    const busy = new Set(live.map((transfer) => transfer.remotePeer));
    const candidates = (item.sources ?? [])
      .filter(
        (source) =>
          rangeCapable(source) &&
          !busy.has(source.peerId) &&
          !swarm.excluded.has(source.peerId) &&
          source.have > swarm.scheduler.head,
      )
      .sort((left, right) => right.have - left.have);
    let opened = 0;
    for (const source of candidates) {
      if (live.length + opened >= limits.maxSources) {
        break;
      }
      const transferId = createId();
      const segment = swarm.scheduler.take(transferId, source.have);
      if (!segment) {
        // This one holds too little to help right now; another may hold more.
        continue;
      }
      if (openReceive(item, download, source, segment, transferId)) {
        busy.add(source.peerId);
        opened += 1;
      } else {
        swarm.scheduler.release(transferId);
      }
    }
    return opened;
  }

  /** What `peerId` holds of an item, under the offer a transfer asked for. */
  function haveOf(item: FileItem, transfer: Transfer) {
    return (
      item.sources?.find(
        (source) =>
          source.peerId === transfer.remotePeer && source.offerId === transfer.sourceOfferId,
      )?.have ?? 0
    );
  }

  /** Gives each idle ranged transfer of an item its next range, where there is one. */
  function pumpIdle(item: FileItem, download: Download) {
    const swarm = download.swarm;
    if (!swarm || download.settled) {
      return;
    }
    for (const transfer of receiveTransfers(item.id)) {
      if (
        !transfer.ranged ||
        transfer.segment ||
        transfer.finishing ||
        transfer.channel?.readyState !== "open"
      ) {
        continue;
      }
      const segment = swarm.scheduler.take(transfer.id, haveOf(item, transfer));
      if (!segment) {
        continue;
      }
      transfer.segment = segment;
      transfer.offset = segment.start;
      transfer.received = segment.start;
      transfer.blockStart = segment.start;
      transfer.blockParts = [];
      transfer.blockReceived = 0;
      transfer.channel.send(JSON.stringify({ t: "next", o: segment.start, e: segment.end }));
      touch(transfer);
    }
  }

  /**
   * True when a parallel download can't move: nobody holds a range, and
   * neither an idle transfer nor a new source could take one. What is left is
   * then beyond everything the live sources hold, and the download falls back
   * to the ordinary handoff.
   */
  function swarmStuck(item: FileItem, download: Download) {
    const swarm = download.swarm;
    return (
      swarm !== null &&
      download.verifiedBytes < item.size &&
      swarm.scheduler.owners().length === 0
    );
  }

  /** Stops every receive transfer of an item, telling each sender why. */
  function stopReceives(item: FileItem, reason: string) {
    for (const transfer of receiveTransfers(item.id)) {
      sendSignal(
        { type: "transfer-cancel", transferId: transfer.id, reason },
        transfer.remotePeer,
      );
      closeTransfer(transfer);
    }
  }

  /**
   * Opens the connection for a download that already has its sink, and tells
   * the sender where to start — or, with several peers able to serve ranges,
   * opens one to each. `keepOnFailure` is set when the sink holds a prefix
   * worth keeping if signaling turns out to be down.
   */
  function beginReceive(item: FileItem, download: Download, keepOnFailure: boolean) {
    const offset = download.verifiedBytes;
    let opened = false;
    if (canSwarm(item, download)) {
      // The active source is what `item.caps` mirrors, and what pause and
      // failure handling ask whether a prefix can be resumed. Make it one of
      // the peers this download actually pulls from, rather than whichever
      // was heard first — that one may not even support `resume`.
      const lead = bestSource(item, offset, true);
      if (lead && rangeCapable(lead)) {
        promoteSource(item, lead);
      }
      download.swarm = {
        scheduler: createSegmentScheduler({
          size: item.size,
          head: offset,
          segmentBytes: limits.segmentBytes,
          maxBufferBytes: limits.maxBufferBytes,
        }),
        excluded: new Set(handoffs.get(item.id)?.tried),
        base: offset,
        arrived: 0,
      };
      opened = fillSwarm(item, download) > 0;
      if (!opened) {
        retireSwarm(item, download);
      }
    } else {
      download.swarm = null;
    }
    if (!download.swarm) {
      // One source, as before — also when a swarm could open nothing, which
      // is no reason to give up on a peer that can still send the file.
      opened = openReceive(item, download, { peerId: item.peerId, offerId: item.offerId }, null);
    }
    if (!opened) {
      if (!keepOnFailure) {
        releaseDownload(item.id);
      }
      return false;
    }

    item.status = "connecting";
    item.bytes = offset;
    item.error = undefined;
    item.errorCode = undefined;
    item.blob = undefined;
    item.savedToSink = undefined;
    item.resumableBytes = undefined;
    clearRate(item);
    // Resuming, or handed to another source: what is written carries over.
    if (hasCap("blocks", item.caps) && offset > 0) {
      item.verifiedBytes = offset;
    }
    emit();
    return true;
  }

  /**
   * Picks a download back up from the store after a reload: reopens the file
   * where it left off, or starts it over if the store can no longer supply it.
   */
  async function beginStoredReceive(item: FileItem, key: ResumeKey, state: ResumeState) {
    let sink: FileSink | null = null;
    try {
      sink = await resumeStore!.open(key, state);
    } catch {
      sink = null;
    }
    if (items.get(item.id) !== item || item.status !== "connecting") {
      if (sink) {
        abortSink(sink);
      }
      return;
    }
    stored.delete(item.id);
    const download = createDownload(sink ?? createMemorySink(item.mime));
    if (sink) {
      download.verifiedBytes = state.verifiedBytes;
      download.blockHashes = state.blockHashes.slice();
      download.key = key;
    } else if (item.size > limits.maxMemoryBytes) {
      item.status = "failed";
      item.resumableBytes = undefined;
      item.bytes = 0;
      emit();
      onNotice({
        type: "failed",
        item: { ...item },
        code: "needs-sink",
        message: MESSAGES["needs-sink"],
      });
      return;
    }
    releaseDownload(item.id);
    downloads.set(item.id, download);
    if (!beginReceive(item, download, false)) {
      item.status = "offered";
      item.bytes = 0;
      emit();
    }
  }

  function resumeKeyFor(item: FileItem): ResumeKey | null {
    return item.digest
      ? {
          digest: item.digest,
          size: item.size,
          name: item.name,
          mime: item.mime,
          ...(item.path !== undefined && { path: item.path }),
        }
      : null;
  }

  /** Whether this item could be picked up again after a reload. */
  function canStore(item: FileItem) {
    return (
      resumeStore !== undefined &&
      item.direction === "incoming" &&
      item.digest !== undefined &&
      hasCap("blocks", item.caps) &&
      hasCap("resume", item.caps)
    );
  }

  /** Ask the store what is already on disk for a freshly offered file. */
  async function loadStored(item: FileItem) {
    const key = resumeKeyFor(item);
    if (!resumeStore || !key) {
      return;
    }
    let state: ResumeState | null = null;
    try {
      state = await resumeStore.load(key);
    } catch {
      return;
    }
    const current = items.get(item.id);
    if (
      !state ||
      state.verifiedBytes <= 0 ||
      state.verifiedBytes >= item.size ||
      current !== item ||
      item.status !== "offered" ||
      downloads.has(item.id)
    ) {
      return;
    }
    stored.set(item.id, state);
    item.resumableBytes = state.verifiedBytes;
    item.bytes = state.verifiedBytes;
    emit();
  }

  /**
   * What happens to the stored copy of a download that just finished. Under
   * `keepReceived` it stays, recorded as complete so the next page load finds
   * it and can seed it; otherwise it goes, as it always has.
   */
  function keepOrForget(item: FileItem, download: Download) {
    const key = download.key;
    if (!keepReceived || !key || !resumeStore?.keep) {
      forgetStored(item);
      return;
    }
    stored.delete(item.id);
    void Promise.resolve(
      resumeStore.keep(key, {
        verifiedBytes: item.size,
        blockHashes: download.blockHashes.slice(),
      }),
    ).catch(() => {});
  }

  function forgetStored(item: FileItem) {
    stored.delete(item.id);
    const key = resumeKeyFor(item);
    if (resumeStore && key && canStore(item)) {
      void Promise.resolve(resumeStore.forget(key)).catch(() => {});
    }
  }

  /**
   * Hashes an offered file block by block, then re-announces the offer with a
   * `digest` over it. Old peers drop the field, and a receiver that already has
   * the offer keeps the one it has. Hashing a large file takes a while, so the
   * file is offered first and this catches up.
   */
  async function hashOffer(item: FileItem, file: File) {
    const hashes: string[] = [];
    try {
      for (let start = 0; start < file.size; start += BLOCK_BYTES) {
        const block = new Uint8Array(
          await file.slice(start, start + BLOCK_BYTES).arrayBuffer(),
        );
        hashes.push(await sha256Hex(block));
        if (disposed || items.get(item.id) !== item) {
          return;
        }
        item.hashedBytes = Math.min(start + BLOCK_BYTES, file.size);
        emitSoon();
      }
    } catch {
      // Unreadable now; the transfer itself will report it if it is requested.
      item.hashedBytes = undefined;
      emitSoon();
      return;
    }
    if (disposed || items.get(item.id) !== item) {
      return;
    }
    offerBlockHashes.set(item.offerId, hashes);
    item.digest = await digestOfBlocks(hashes);
    if (disposed || items.get(item.id) !== item) {
      return;
    }
    announceOffer(item);
    emit();
  }

  /**
   * The bytes behind an offer: the file this device picked, or — for a seeded
   * offer — whatever the store still holds. Null once neither is there.
   */
  async function resolveSource(offerId: string): Promise<Blob | null> {
    const file = outgoingFiles.get(offerId);
    if (file) {
      return file;
    }
    const key = outgoingSources.get(offerId);
    if (!key || !resumeStore?.read) {
      return null;
    }
    try {
      const blob = await resumeStore.read(key);
      // Whatever is left, which may be a prefix: how much of the file that is
      // is the caller's to check against the offer.
      return blob && blob.size > 0 ? blob : null;
    } catch {
      return null;
    }
  }

  async function startSend(
    from: PeerId,
    request: Extract<FileSignal, { type: "file-request" }>,
  ) {
    const { offerId, transferId } = request;
    const id = itemKey(selfId, offerId);
    const item = items.get(id);
    if (transfers.has(transferId)) {
      return;
    }
    const gone = () =>
      sendSignal(
        { type: "transfer-cancel", transferId, reason: "This file is no longer shared." },
        from,
      );
    if (!item) {
      gone();
      return;
    }
    // A file this device picked is in memory; a file it is seeding has to be
    // read back out of the store, which may have evicted it since the offer.
    const source = await resolveSource(offerId);
    // Reading the store is a turn of its own, so check again: the offer may
    // have been revoked, or this transfer already started, while it ran.
    if (!source || items.get(id) !== item || transfers.has(transferId)) {
      if (!source) {
        gone();
      }
      return;
    }

    const blocks = hasCap("blocks", request.caps);
    const flow = blocks && hasCap("flow", request.caps);
    // Serving less than the whole file is only honest if the receiver knows to
    // expect it; otherwise there is nothing to say so with, and a short stream
    // would read as a truncated file.
    if (source.size < item.size && !(blocks && hasCap("partial", request.caps))) {
      gone();
      return;
    }
    const offset = blocks && selfCaps.includes("resume") ? (request.offset ?? 0) : 0;
    if (offset > source.size || (offset % BLOCK_BYTES !== 0 && offset !== source.size)) {
      sendSignal(
        { type: "transfer-cancel", transferId, reason: "Can't resume from there." },
        from,
      );
      return;
    }
    const ranged =
      request.end !== undefined && RANGE_CAPS.every((cap) => hasCap(cap, request.caps));
    const segment = ranged ? { start: offset, end: request.end! } : null;
    if (segment && !validRange(segment, item.size)) {
      sendSignal(
        { type: "transfer-cancel", transferId, reason: "Can't serve that range." },
        from,
      );
      return;
    }

    const transfer = newTransfer(transferId, "send", from, id, {
      download: null,
      blocks,
      flow,
      offset,
      sourceOfferId: offerId,
      ranged,
      segment,
    });
    transfers.set(transferId, transfer);
    item.activeTransfers += 1;
    // A device that has asked for the file but not yet been sent a byte is
    // still pulling it, so it belongs in the list from here rather than from
    // the first chunk.
    refreshOutgoing(transfer.itemId);
    emit();

    const channel = transfer.pc.createDataChannel("file", { ordered: true });
    channel.binaryType = "arraybuffer";
    channel.bufferedAmountLowThreshold = limits.bufferLowBytes;
    transfer.channel = channel;

    channel.addEventListener("open", () => {
      touch(transfer);
      void pumpFile(transfer, channel, source);
    });
    channel.addEventListener("message", (event) => {
      if (event.data === ACK_MESSAGE) {
        finishSend(transfer, true);
        return;
      }
      if (transfer.ranged && typeof event.data === "string" && event.data.startsWith(NEXT_PREFIX)) {
        const range = parseNextMessage(event.data);
        if (!range) {
          failTransfer(transfer, "corrupt", true);
        } else if (transfer.onNext) {
          transfer.onNext(range);
        } else {
          transfer.pendingNext = range;
        }
        return;
      }
      if (typeof event.data !== "string" || !event.data.startsWith(CREDIT_PREFIX)) {
        return;
      }
      const credited = parseCreditMessage(event.data);
      if (credited !== null && credited > transfer.creditedBytes) {
        transfer.creditedBytes = credited;
        refreshOutgoing(transfer.itemId);
        // Progress the sender can see, so a slow sink isn't read as a stall.
        // Not once everything is sent, nor while a ranged sender waits for its
        // next range: the ack or idle timer has the slot then, and a trailing
        // credit must not shorten it back to a stall.
        if (!transfer.doneSent && transfer.onNext === null) {
          touch(transfer);
        }
        transfer.onCredit?.();
      }
    });
    channel.addEventListener("close", () => {
      // Without an ack the receiver never confirmed the save: it may have
      // failed to commit, or gone away mid-commit.
      finishSend(transfer, false);
    });

    touch(transfer);
    try {
      const offer = await transfer.pc.createOffer();
      await transfer.pc.setLocalDescription(offer);
      sendSignal(
        {
          type: "rtc-description",
          transferId,
          description: { type: "offer", sdp: offer.sdp ?? "" },
        },
        from,
      );
    } catch {
      failTransfer(transfer, "negotiation", true);
    }
  }

  /**
   * Queues sink work behind everything before it. A failure fails the
   * transfer and discards whatever was queued after it.
   */
  function queueSinkWork(
    transfer: Transfer,
    work: (download: Download) => void | Promise<void>,
  ) {
    const download = transfer.download;
    if (!download) {
      return;
    }
    download.pending += 1;
    download.writes = download.writes
      // `disposed` matters as much as the other two: work queued before dispose
      // would otherwise write into a sink that has already been aborted, and
      // checkpoint bytes past the point the manager stopped owning them.
      .then(() =>
        transfer.discard || download.settled || disposed ? undefined : work(download),
      )
      .catch((error: unknown) => {
        transfer.discard = true;
        failTransfer(
          transfer,
          error instanceof CorruptBlockError ? "corrupt" : "write-error",
          true,
        );
      })
      .finally(() => {
        download.pending -= 1;
      });
  }

  function receiveBlockMessage(transfer: Transfer, item: FileItem, raw: string) {
    const message = parseBlockMessage(raw);
    const expected = Math.min(BLOCK_BYTES, item.size - transfer.blockStart);
    if (message && transfer.blockReceived < expected) {
      failTransfer(transfer, "incomplete", true);
      return;
    }
    if (
      !message ||
      message.index * BLOCK_BYTES !== transfer.blockStart ||
      transfer.blockReceived !== expected
    ) {
      failTransfer(transfer, "corrupt", true);
      return;
    }

    const parts = transfer.blockParts;
    transfer.blockParts = [];
    transfer.blockReceived = 0;
    transfer.blockStart += expected;
    const blockEnd = transfer.blockStart;
    // Captured now: by the time the work runs, the transfer may have moved on
    // to another range, or the download dropped back to a single source.
    const swarm = transfer.download?.swarm ?? null;
    const segment = transfer.segment;

    queueSinkWork(transfer, async (download) => {
      const block = joinParts(parts, expected);
      if ((await sha256Hex(block)) !== message.hash) {
        throw new CorruptBlockError();
      }
      if (!swarm) {
        await download.sink.write(block);
        download.blockHashes[message.index] = message.hash;
        download.verifiedBytes += block.byteLength;
        if (!recordWritten(item, download)) {
          return;
        }
        sendCredit(transfer, download.verifiedBytes);
        return;
      }

      if (download.swarm !== swarm) {
        // The parallel download was torn down; what it fetched isn't needed.
        return;
      }
      const ready = swarm.scheduler.deliver(transfer.id, message.index, block, message.hash);
      for (const entry of ready) {
        await download.sink.write(entry.bytes);
        download.blockHashes[entry.index] = entry.hash;
        download.verifiedBytes += entry.bytes.byteLength;
      }
      if (ready.length > 0 && !recordWritten(item, download)) {
        return;
      }
      if (download.swarm !== swarm) {
        return;
      }
      // A source that has since closed still had these blocks verified, and
      // they count — possibly as the last of the file. Only what concerns its
      // own connection is skipped.
      if (!transfer.closed) {
        // Credited once verified, in memory or on disk: the sender's window
        // bounds what is in flight, and the scheduler what waits in memory.
        sendCredit(transfer, blockEnd);
        if (segment && transfer.segment === segment && blockEnd >= segment.end) {
          swarm.scheduler.finish(transfer.id);
          transfer.segment = null;
          // Idle by this device's choice, so not a stall.
          if (transfer.stallTimer !== null) {
            clearTimeout(transfer.stallTimer);
            transfer.stallTimer = null;
          }
        }
      }
      if (download.verifiedBytes === item.size) {
        // Only the work that wrote the last bytes finishes the download; a
        // duplicate block landing after it must not finish it again. A
        // parallel finish settles the live transfers, whether or not this one
        // is among them.
        if (ready.length > 0 && transfer.channel) {
          void finishReceive(transfer, transfer.channel);
        }
        return;
      }
      pumpIdle(item, download);
      fillSwarm(item, download);
      if (swarmStuck(item, download)) {
        abandonSwarm(item, download, transfer);
      }
    });
  }

  /**
   * Bookkeeping after verified blocks reach the sink: progress, a checkpoint
   * for the store, and the growing prefix offered on. False when the download
   * was settled meanwhile — cancelled, dismissed, revoked — and must not record
   * progress for, or re-offer, a download that has ended.
   */
  function recordWritten(item: FileItem, download: Download) {
    // `queueSinkWork` only checks before work starts, so check again.
    if (download.settled || downloads.get(item.id) !== download) {
      return false;
    }
    if (item.status === "transferring" || item.status === "connecting") {
      item.verifiedBytes = download.verifiedBytes;
      emitSoon();
    }
    if (download.key && resumeStore && !disposed) {
      // The store decides how much of this is durable; a reload resumes from
      // whatever it recorded, never from what merely arrived. A manager that
      // was disposed mid-block records nothing: its sink is already aborted,
      // so those bytes are not there to resume from.
      void Promise.resolve(
        resumeStore.checkpoint(download.key, {
          verifiedBytes: download.verifiedBytes,
          blockHashes: download.blockHashes,
        }),
      ).catch(() => {});
    }
    refreshPartialSeed(item, download);
    return true;
  }

  /** In flow mode, tells the sender how far it has been credited. */
  function sendCredit(transfer: Transfer, bytes: number) {
    if (transfer.flow && transfer.channel?.readyState === "open") {
      // Only what this device has taken, so the sender's window bounds this
      // device's memory rather than trailing it.
      transfer.channel.send(JSON.stringify({ t: "credit", b: bytes }));
    }
  }

  /**
   * Ends a download's parallel side. Peers that failed it are remembered as
   * failed for the handoff that may follow, so a single-source retry doesn't
   * start with one of them.
   */
  function retireSwarm(item: FileItem, download: Download) {
    const swarm = download.swarm;
    if (!swarm) {
      return;
    }
    download.swarm = null;
    if (swarm.excluded.size > 0) {
      const state = handoffState(item.id, download.verifiedBytes);
      for (const peer of swarm.excluded) {
        state.tried.add(peer);
      }
    }
  }

  /**
   * A parallel download that can't go on as one: every source stopped, or
   * none can serve what is left. Its other transfers are let go, what waited
   * in memory is dropped — the sink keeps everything up to the head — and the
   * download settles through the ordinary path, which hands it to whichever
   * single peer can continue, or fails it.
   */
  function abandonSwarm(item: FileItem, download: Download, via: Transfer) {
    retireSwarm(item, download);
    stopReceives(item, "Switching to another device.");
    settleReceiveFailure(item, download, via, "stalled", MESSAGES.stalled);
  }

  async function finishReceive(transfer: Transfer, channel: RTCDataChannel) {
    const download = transfer.download;
    if (!download) {
      return;
    }
    // A parallel download finishes once, whichever source sent the last
    // block, and its transfers settle together.
    const parallel = download.swarm !== null;
    const finishing = parallel ? receiveTransfers(transfer.itemId) : [transfer];
    for (const each of finishing) {
      each.finishing = true;
      // Committing the file is this device's work, not the sender's silence.
      if (each.stallTimer !== null) {
        clearTimeout(each.stallTimer);
        each.stallTimer = null;
      }
    }
    await download.writes;
    const item = items.get(transfer.itemId);
    if ((!parallel && transfer.closed) || download.settled || !item) {
      return;
    }
    const fail = (code: Exclude<FailureCode, "remote-canceled">) => {
      if (!parallel) {
        failTransfer(transfer, code, true);
        return;
      }
      retireSwarm(item, download);
      stopReceives(item, MESSAGES[code]);
      settleReceiveFailure(item, download, transfer, code, MESSAGES[code]);
    };
    if (transfer.blocks && download.verifiedBytes !== item.size) {
      fail("corrupt");
      return;
    }
    // Every block matched the hash sent beside it; this checks those hashes
    // against the digest that came over signaling, a different path entirely.
    if (transfer.blocks && item.digest) {
      const digest = await digestOfBlocks(download.blockHashes);
      if ((!parallel && transfer.closed) || download.settled) {
        return;
      }
      if (digest !== item.digest) {
        // Not the file that was offered, and not a prefix of it either: a
        // reload must not resume from what was kept, nor a peer be served it.
        forgetStored(item);
        fail("digest-mismatch");
        return;
      }
    }

    let result: void | Blob;
    download.closing = true;
    try {
      result = await download.sink.close();
    } catch {
      fail("write-error");
      return;
    }
    // Every byte passed on the way in, but the file handed back is not all of
    // them — a store that lost a part under us. What it kept can't be trusted
    // to resume from either.
    if (result instanceof Blob && result.size !== item.size && !download.settled) {
      forgetStored(item);
      fail("write-error");
      return;
    }
    // Until close resolves the download stays abortable, so a cancel during
    // it releases the sink and this finds it settled.
    if (download.settled) {
      return;
    }
    download.settled = true;
    download.swarm = null;
    downloads.delete(item.id);
    handoffs.delete(item.id);
    if ((!parallel && transfer.closed) || items.get(item.id) !== item) {
      return;
    }

    keepOrForget(item, download);
    // Kept, the partial offer becomes a complete one; forgotten, the store
    // has nothing left to serve it from.
    const kept = keepReceived && resumeStore?.keep !== undefined;
    if (partialSeeds.has(item.id)) {
      settlePartialSeed(item.id, kept);
    } else if (kept) {
      // No prefix was ever offered — a file of one block or less, say — so
      // there is nothing to promote: offer the finished file now, rather than
      // leaving it unoffered until the next `seed`.
      passOn(item, download);
    }
    item.blob = result instanceof Blob ? result : undefined;
    item.savedToSink = !(result instanceof Blob);
    item.status = "done";
    item.bytes = item.size;
    item.error = undefined;
    item.errorCode = undefined;
    item.resumableBytes = undefined;
    clearRate(item);

    for (const each of finishing) {
      const open = each === transfer ? channel : each.channel;
      if (!each.closed && open?.readyState === "open") {
        open.send(ACK_MESSAGE);
        // The sender closes on ack; close ourselves if it never does. Reusing
        // the stall slot means closeTransfer and dispose clear this timer too.
        each.stallTimer = setTimeout(() => closeTransfer(each), RECEIVER_CLOSE_GRACE_MS);
      } else {
        closeTransfer(each);
      }
    }
    emit();
    onNotice({ type: "received", item: { ...item } });
  }

  /**
   * The sender has served everything it holds. Record what that turned out to
   * be and end this transfer; `failTransfer`'s resumable path keeps the sink
   * and hands the download to another peer. `stalled` is only the fallback for
   * when no peer has any more of it than this device does — in which case the
   * prefix is kept and the person can try again later.
   */
  function handlePart(transfer: Transfer, item: FileItem, at: number) {
    const source = item.sources?.find(
      (candidate) =>
        candidate.peerId === transfer.remotePeer &&
        candidate.offerId === transfer.sourceOfferId,
    );
    if (source) {
      source.have = Math.max(0, Math.min(at, item.size));
    }
    failTransfer(transfer, "stalled", false);
  }

  function attachReceiveChannel(transfer: Transfer, channel: RTCDataChannel) {
    transfer.channel = channel;
    channel.binaryType = "arraybuffer";

    channel.addEventListener("message", (event: MessageEvent<ArrayBuffer | string>) => {
      const item = items.get(transfer.itemId);
      if (!item || transfer.closed || transfer.finishing) {
        return;
      }

      if (typeof event.data === "string") {
        if (transfer.ranged && event.data.startsWith(SEG_PREFIX)) {
          // The sender's word that a range is complete. The blocks are what
          // prove it, and the last one's hash may already have moved this
          // transfer on to its next range, so only a malformed one is wrong.
          if (parseSegMessage(event.data) === null) {
            failTransfer(transfer, "corrupt", true);
          }
          return;
        }
        if (transfer.ranged && event.data === DONE_MESSAGE) {
          failTransfer(transfer, "corrupt", true);
          return;
        }
        if (transfer.blocks && event.data.startsWith(PART_PREFIX)) {
          const at = parsePartMessage(event.data);
          if (at !== null) {
            handlePart(transfer, item, at);
          }
          return;
        }
        if (transfer.blocks && event.data.startsWith("{")) {
          receiveBlockMessage(transfer, item, event.data);
          return;
        }
        if (event.data !== DONE_MESSAGE) {
          return;
        }
        if (transfer.received !== item.size || transfer.blockReceived !== 0) {
          failTransfer(transfer, "incomplete", true);
          return;
        }
        void finishReceive(transfer, channel);
        return;
      }

      const chunk = new Uint8Array(event.data);
      transfer.received += chunk.byteLength;
      transfer.moved += chunk.byteLength;
      // A ranged transfer gets exactly its range, and nothing while idle.
      const limit = transfer.ranged ? (transfer.segment?.end ?? 0) : item.size;
      if (transfer.received > limit) {
        failTransfer(transfer, "overflow", true);
        return;
      }
      const swarm = transfer.download?.swarm;
      if (swarm) {
        swarm.arrived += chunk.byteLength;
      }
      if (transfer.blocks) {
        transfer.blockReceived += chunk.byteLength;
        if (transfer.blockReceived > BLOCK_BYTES) {
          failTransfer(transfer, "corrupt", true);
          return;
        }
        transfer.blockParts.push(chunk);
      } else {
        queueSinkWork(transfer, (download) => download.sink.write(chunk));
      }
      item.status = "transferring";
      noteProgress(item);
      touch(transfer);
      emitSoon();
    });

    channel.addEventListener("close", () => {
      const item = items.get(transfer.itemId);
      if (item?.status === "done") {
        closeTransfer(transfer);
      } else if (!transfer.finishing) {
        failTransfer(transfer, "closed", false);
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Signal handling

  /**
   * Makes `source` the one a download uses. It moves to the front of
   * `sources`, so the active source is always the first entry, as documented,
   * and `peerId`, `offerId` and `caps` stay in step with it.
   */
  function promoteSource(item: FileItem, source: ItemSource) {
    item.peerId = source.peerId;
    item.offerId = source.offerId;
    item.caps = source.caps;
    if (item.sources && item.sources[0] !== source && item.sources.includes(source)) {
      item.sources = [source, ...item.sources.filter((entry) => entry !== source)];
    }
  }

  /**
   * The source a download should lean on: in a parallel download, the
   * range-capable peer holding the most past what is written; otherwise
   * whichever `pickSource` would continue from. Null when no source is any
   * use — the caller then keeps whatever it had.
   */
  function bestSource(item: FileItem, from: number, parallel: boolean) {
    if (parallel) {
      const ranged = (item.sources ?? [])
        .filter((source) => rangeCapable(source) && source.have > from)
        .reduce<ItemSource | null>(
          (best, source) => (best === null || source.have > best.have ? source : best),
          null,
        );
      if (ranged) {
        return ranged;
      }
    }
    return pickSource(item, from);
  }

  /**
   * An incoming item already holding this exact content, or undefined. Only
   * offers that carry a `digest` can be matched: without one there is nothing
   * that says two peers mean the same bytes, so a v1 offer gets its own row
   * exactly as it always has.
   */
  function itemForContent(offer: FileOffer) {
    if (!offer.digest) {
      return undefined;
    }
    for (const item of items.values()) {
      if (
        item.direction === "incoming" &&
        item.digest === offer.digest &&
        item.size === offer.size &&
        item.status !== "revoked"
      ) {
        return item;
      }
    }
    return undefined;
  }

  /** The item a signal about `offerId` from `from` is about, if any. */
  function itemForOffer(from: PeerId, offerId: string) {
    const direct = items.get(itemKey(from, offerId));
    if (direct) {
      return direct;
    }
    for (const item of items.values()) {
      if (
        item.direction === "incoming" &&
        item.sources?.some(
          (source) => source.peerId === from && source.offerId === offerId,
        )
      ) {
        return item;
      }
    }
    return undefined;
  }

  /**
   * Forgets what `from` was offering. Returns whether anything is left to
   * download from; the caller revokes the item when nothing is.
   */
  function dropSource(item: FileItem, from: PeerId, offerId?: string) {
    const sources = item.sources ?? [];
    const remaining = sources.filter(
      (source) =>
        source.peerId !== from ||
        (offerId !== undefined && source.offerId !== offerId),
    );
    if (remaining.length === 0) {
      return false;
    }
    if (remaining.length !== sources.length) {
      item.sources = remaining;
      if (item.peerId === from) {
        // Not just the next one heard from: pause and resume read the active
        // source's caps, so it has to be one that can carry this download.
        const download = downloads.get(item.id);
        const next =
          bestSource(item, download?.verifiedBytes ?? 0, Boolean(download?.swarm)) ??
          remaining[0];
        promoteSource(item, next);
      }
    }
    return true;
  }

  /**
   * An outgoing offer for bytes the store holds — all of them, or a verified
   * prefix of `have`. The caller announces it.
   */
  function addSeed(
    key: ResumeKey,
    blockHashes: string[],
    what: { name: string; mime: string; path?: string },
    have: number,
  ): FileItem {
    const offerId = createId();
    const item: FileItem = {
      id: itemKey(selfId, offerId),
      offerId,
      name: sanitizeFileName(what.name || "file"),
      size: key.size,
      mime: what.mime,
      digest: key.digest,
      ...(what.path !== undefined && { path: sanitizeRelativePath(what.path) }),
      direction: "outgoing",
      peerId: selfId,
      ts: Date.now(),
      status: "offered",
      bytes: 0,
      activeTransfers: 0,
      completedTransfers: 0,
      seeded: true,
      ...(have < key.size && { have }),
    };
    outgoingSources.set(offerId, key);
    // Already verified block by block on the way in, so a peer pulling this
    // file is never made to wait for it to be hashed again.
    offerBlockHashes.set(offerId, blockHashes);
    addItem(item);
    return item;
  }

  /** Drops an outgoing offer and tells the room, cutting off anyone pulling it. */
  function withdraw(item: FileItem) {
    outgoingFiles.delete(item.offerId);
    outgoingSources.delete(item.offerId);
    offerBlockHashes.delete(item.offerId);
    items.delete(item.id);
    sendSignal({ type: "file-revoke", offerId: item.offerId });
    for (const transfer of [...transfers.values()]) {
      if (transfer.itemId === item.id) {
        failTransfer(transfer, "revoked", true);
      }
    }
  }

  function announcePartial(itemId: string) {
    const entry = partialSeeds.get(itemId);
    const seed = entry && items.get(itemKey(selfId, entry.offerId));
    if (!entry || !seed) {
      return;
    }
    if (entry.timer !== null) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    announceOffer(seed);
    emitSoon();
  }

  /**
   * Keeps a download's partial offer in step with it: made once the first
   * block is verified, then re-announced as more arrives, no more often than
   * every REANNOUNCE_MS. This is what lets the second device to get a file
   * start serving the third before it has finished.
   *
   * Only for downloads the store is keeping, since the store is where a peer's
   * request is served from.
   */
  function refreshPartialSeed(item: FileItem, download: Download) {
    const key = download.key;
    if (
      disposed ||
      !seedWhileDownloading ||
      !selfCaps.includes("partial") ||
      !key ||
      withdrawn.has(key.digest) ||
      !resumeStore?.read ||
      download.verifiedBytes < BLOCK_BYTES ||
      download.verifiedBytes >= item.size
    ) {
      return;
    }
    const entry = partialSeeds.get(item.id);
    const seed = entry && items.get(itemKey(selfId, entry.offerId));
    if (!entry || !seed) {
      // Already offering this content some other way — a finished copy, say.
      if (outgoingItems().some((candidate) => candidate.digest === key.digest)) {
        return;
      }
      const created = addSeed(
        key,
        download.blockHashes,
        { name: item.name, mime: item.mime, path: item.path },
        download.verifiedBytes,
      );
      partialSeeds.set(item.id, { offerId: created.offerId, timer: null });
      announcePartial(item.id);
      emit();
      return;
    }
    seed.have = download.verifiedBytes;
    emitSoon();
    if (entry.timer === null) {
      entry.timer = setTimeout(() => {
        entry.timer = null;
        announcePartial(item.id);
      }, REANNOUNCE_MS);
    }
  }

  /** Offers a download that just finished and was kept, if nothing else does. */
  function passOn(item: FileItem, download: Download) {
    const key = download.key;
    if (
      !seedWhileDownloading ||
      !key ||
      !resumeStore?.read ||
      withdrawn.has(key.digest) ||
      outgoingItems().some((candidate) => candidate.digest === key.digest)
    ) {
      return;
    }
    const seed = addSeed(
      key,
      download.blockHashes.slice(),
      { name: item.name, mime: item.mime, path: item.path },
      item.size,
    );
    announceOffer(seed);
  }

  /**
   * The download a partial offer followed has ended. Finished and kept, the
   * offer becomes a complete one; otherwise there is nothing behind it any
   * more, and it is withdrawn.
   */
  function settlePartialSeed(itemId: string, complete: boolean) {
    const entry = partialSeeds.get(itemId);
    if (!entry) {
      return;
    }
    partialSeeds.delete(itemId);
    if (entry.timer !== null) {
      clearTimeout(entry.timer);
    }
    const seed = items.get(itemKey(selfId, entry.offerId));
    if (!seed) {
      return;
    }
    if (complete) {
      seed.have = undefined;
      announceOffer(seed);
    } else {
      withdraw(seed);
    }
    emit();
  }

  /**
   * A running parallel download hears of a new source, or more held by one it
   * knows: give idle transfers work, and open one to the newcomer if there is
   * room.
   */
  function recruit(item: FileItem) {
    const download = downloads.get(item.id);
    if (!download?.swarm || download.settled) {
      return;
    }
    pumpIdle(item, download);
    fillSwarm(item, download);
  }

  function handleOffer(from: PeerId, offer: FileOffer) {
    if (offer.size <= 0 || offer.size > limits.maxFileBytes) {
      return;
    }
    const id = itemKey(from, offer.offerId);
    const existing = items.get(id) ?? itemForOffer(from, offer.offerId);
    if (existing) {
      // Re-announced after the sender reconnected, or once its digest is ready.
      const source = existing.sources?.find(
        (candidate) => candidate.peerId === from && candidate.offerId === offer.offerId,
      );
      if (source) {
        source.caps = offer.caps;
        source.have = offer.have ?? offer.size;
      } else if (existing.direction === "incoming") {
        // Found by its id, but no longer listed: this peer was reported gone
        // — a socket blip — and has come back offering the same file.
        existing.sources = [
          ...(existing.sources ?? []),
          {
            peerId: from,
            offerId: offer.offerId,
            have: offer.have ?? offer.size,
            ...(offer.caps && { caps: offer.caps }),
          },
        ];
        emit();
      }
      if (existing.peerId === from && existing.offerId === offer.offerId) {
        existing.caps = offer.caps;
      }
      if (offer.digest && !existing.digest) {
        existing.digest = offer.digest;
        emit();
        void loadStored(existing);
      }
      if (existing.status === "revoked") {
        existing.status = "offered";
        existing.error = undefined;
        existing.errorCode = undefined;
        emit();
      }
      // A peer that came back, or now holds more, may have work to do.
      if (existing.direction === "incoming") {
        recruit(existing);
      }
      return;
    }

    // Another device in the room holding the same bytes is another way to get
    // them, not another file: one row, one download, several places to pull
    // it from.
    const held = itemForContent(offer);
    if (held) {
      held.sources = [
        ...(held.sources ?? []),
        {
          peerId: from,
          offerId: offer.offerId,
          // A partial offer says how much; a complete one says nothing and
          // means all of it.
          have: offer.have ?? offer.size,
          ...(offer.caps && { caps: offer.caps }),
        },
      ];
      recruit(held);
      emit();
      return;
    }

    // This device is the one offering it — the file it shared, passed back by
    // a peer that received it. There is nothing to download.
    if (
      offer.digest &&
      outgoingItems().some(
        (candidate) => candidate.digest === offer.digest && candidate.size === offer.size,
      )
    ) {
      return;
    }

    const item: FileItem = {
      id,
      offerId: offer.offerId,
      name: sanitizeFileName(offer.name),
      size: offer.size,
      mime: offer.mime,
      caps: offer.caps,
      ...(offer.digest !== undefined && { digest: offer.digest }),
      ...(offer.path !== undefined && { path: sanitizeRelativePath(offer.path) }),
      ...(offer.batchId !== undefined && { batchId: offer.batchId }),
      direction: "incoming",
      peerId: from,
      ts: Date.now(),
      status: "offered",
      bytes: 0,
      activeTransfers: 0,
      completedTransfers: 0,
      sources: [
        {
          peerId: from,
          offerId: offer.offerId,
          // A partial offer says how much; a complete one says nothing and
          // means all of it.
          have: offer.have ?? offer.size,
          ...(offer.caps && { caps: offer.caps }),
        },
      ],
    };
    addItem(item);
    emit();
    void loadStored(item);
    onNotice({ type: "incoming-offer", item: { ...item } });
  }

  function revokeIncoming(item: FileItem, code: "revoked" | "sender-left") {
    if (item.status === "offered" || item.status === "failed" || item.status === "paused") {
      item.status = "revoked";
      item.error = undefined;
      item.errorCode = undefined;
      // Nothing left to resume from, so don't keep the partial file open.
      forgetStored(item);
      item.resumableBytes = undefined;
      item.bytes = 0;
      releaseDownload(item.id);
      return true;
    }
    if (item.status === "connecting" || item.status === "transferring") {
      for (const transfer of [...transfers.values()]) {
        if (transfer.itemId === item.id) {
          failTransfer(transfer, code, false);
        }
      }
    }
    return false;
  }

  async function handleDescription(
    transfer: Transfer,
    description: RTCSessionDescriptionInit,
  ) {
    try {
      if (description.type === "offer" && transfer.role === "receive") {
        await transfer.pc.setRemoteDescription(description);
        await flushCandidates(transfer);
        const answer = await transfer.pc.createAnswer();
        await transfer.pc.setLocalDescription(answer);
        sendSignal(
          {
            type: "rtc-description",
            transferId: transfer.id,
            description: { type: "answer", sdp: answer.sdp ?? "" },
          },
          transfer.remotePeer,
        );
      } else if (description.type === "answer" && transfer.role === "send") {
        await transfer.pc.setRemoteDescription(description);
        await flushCandidates(transfer);
      }
    } catch {
      failTransfer(transfer, "negotiation", true);
    }
  }

  /**
   * Feed every signal from `from` in here. Signals from other peers are
   * untrusted: validate them with `parseFileSignal` first.
   */
  function handleSignal(from: PeerId, payload: FileSignal) {
    if (disposed || from === selfId) {
      return;
    }

    switch (payload.type) {
      case "hello":
        if (payload.caps) {
          peerCaps.set(from, payload.caps);
        } else {
          peerCaps.delete(from);
        }
        for (const item of outgoingItems()) {
          announceOffer(item, from);
        }
        return;

      case "file-offer":
        learnCaps(from, payload.caps);
        handleOffer(from, payload);
        return;

      case "file-revoke": {
        const item = itemForOffer(from, payload.offerId);
        if (!item || item.direction !== "incoming") {
          return;
        }
        // Only the last source leaving takes the file away; before that this
        // is one device of several stopping.
        if (dropSource(item, from, payload.offerId)) {
          emit();
        } else if (revokeIncoming(item, "revoked")) {
          emit();
        }
        return;
      }

      case "peer-left": {
        peerCaps.delete(from);
        // Established data channels are P2P and outlive the signaling socket,
        // so only idle offers are dropped here; in-flight transfers settle on
        // their own.
        let changed = false;
        for (const item of items.values()) {
          if (item.direction !== "incoming") {
            continue;
          }
          const offered = item.sources?.some((source) => source.peerId === from);
          if (!offered) {
            continue;
          }
          changed = dropSource(item, from)
            ? true
            : revokeIncoming(item, "sender-left") || changed;
        }
        if (changed) {
          emit();
        }
        return;
      }

      case "file-request":
        learnCaps(from, payload.caps);
        void startSend(from, payload);
        return;

      case "rtc-description": {
        const transfer = transfers.get(payload.transferId);
        if (transfer && transfer.remotePeer === from) {
          void handleDescription(transfer, payload.description);
        }
        return;
      }

      case "rtc-candidate": {
        const transfer = transfers.get(payload.transferId);
        if (!transfer || transfer.remotePeer !== from) {
          return;
        }
        const candidate: RTCIceCandidateInit = {
          candidate: payload.candidate.candidate,
          sdpMid: payload.candidate.sdpMid ?? null,
          sdpMLineIndex: payload.candidate.sdpMLineIndex ?? null,
          usernameFragment: payload.candidate.usernameFragment ?? null,
        };
        if (transfer.pc.remoteDescription) {
          transfer.pc.addIceCandidate(candidate).catch(() => {});
        } else {
          transfer.pendingCandidates.push(candidate);
        }
        return;
      }

      case "transfer-cancel": {
        const transfer = transfers.get(payload.transferId);
        if (transfer && transfer.remotePeer === from) {
          failTransfer(transfer, "remote-canceled", false, payload.reason);
        }
        return;
      }
    }
  }

  /**
   * The body of `request`, as a plain closure so that `resume` can reach it
   * without going through `this` — the manager is a returned object literal,
   * and destructuring one of its methods is the idiomatic way to use it.
   */
  function requestItem(id: string, options: RequestOptions = {}) {
    const item = items.get(id);
    if (
      !item ||
      item.direction !== "incoming" ||
      (item.status !== "offered" &&
        item.status !== "failed" &&
        item.status !== "paused")
    ) {
      if (options.sink) {
        abortSink(options.sink);
      }
      return false;
    }

    // Asked for by hand: whichever peers let an earlier attempt down get
    // another chance, and the handoff budget starts again.
    handoffs.delete(id);

    const retained = downloads.get(id);
    const resuming =
      retained !== undefined && hasCap("blocks", item.caps) && hasCap("resume", item.caps);
    if (resuming) {
      // The retained sink already holds the verified prefix.
      if (options.sink) {
        abortSink(options.sink);
      }
      const next = pickSource(item, retained.verifiedBytes);
      if (next) {
        promoteSource(item, next);
      }
      return beginReceive(item, retained, true);
    }
    const start = pickSource(item, 0);
    if (start) {
      promoteSource(item, start);
    }

    // Nothing in memory, but the store may still have this file from an
    // earlier page load — or can give it somewhere durable to start.
    const key = resumeKeyFor(item);
    if (resumeStore && key && canStore(item) && !options.sink) {
      const state = stored.get(id) ?? { verifiedBytes: 0, blockHashes: [] };
      item.status = "connecting";
      item.error = undefined;
      item.errorCode = undefined;
      emit();
      void beginStoredReceive(item, key, state);
      return true;
    }

    if (!options.sink && item.size > limits.maxMemoryBytes) {
      onNotice({
        type: "failed",
        item: { ...item },
        code: "needs-sink",
        message: MESSAGES["needs-sink"],
      });
      return false;
    }
    releaseDownload(id);
    const download = createDownload(options.sink ?? createMemorySink(item.mime));
    downloads.set(id, download);
    const keepOnFailure = false;
    return beginReceive(item, download, keepOnFailure);
  }

  // ---------------------------------------------------------------------------
  // Public API

  return {
    handleSignal,

    /** Call once signaling is ready: asks peers for their offers and re-announces ours. */
    announce() {
      if (
        !sendSignal({
          type: "hello",
          ...(selfCaps.length > 0 && { caps: selfCaps }),
        })
      ) {
        return;
      }
      for (const item of outgoingItems()) {
        announceOffer(item);
      }
    },

    /**
     * Announce files to every peer. Pass `{ file, path }` to say which folder a
     * file sits in, and `batch: true` to mark the files as one group.
     */
    offerFiles(entries: Array<File | OfferEntry>, options: OfferOptions = {}) {
      const rejected: OfferRejection[] = [];
      let offered = 0;
      const batchId = options.batch ? createId() : undefined;

      for (const entry of entries) {
        // Structural, not `entry instanceof File`: a File from another realm
        // — an iframe, a worker, a polyfill, Node's own — is still a file,
        // and an OfferEntry is told apart by carrying one rather than being
        // one. The library types its transports structurally for the same
        // reason.
        const { file, path } = "file" in entry ? entry : { file: entry, path: undefined };
        if (file.size === 0) {
          rejected.push({ file, code: "empty", limit: 0 });
          continue;
        }
        if (file.size > limits.maxFileBytes) {
          rejected.push({ file, code: "too-large", limit: limits.maxFileBytes });
          continue;
        }

        const offerId = createId();
        const item: FileItem = {
          id: itemKey(selfId, offerId),
          offerId,
          name: sanitizeFileName(file.name || "file"),
          size: file.size,
          mime: file.type,
          ...(path !== undefined && { path: sanitizeRelativePath(path) }),
          ...(batchId !== undefined && { batchId }),
          direction: "outgoing",
          peerId: selfId,
          ts: Date.now(),
          status: "offered",
          bytes: 0,
          activeTransfers: 0,
          completedTransfers: 0,
        };
        outgoingFiles.set(offerId, file);
        addItem(item);
        announceOffer(item);
        offered += 1;
        if (options.digest && selfCaps.includes("blocks")) {
          item.hashedBytes = 0;
          void hashOffer(item, file);
        }
      }

      if (offered > 0) {
        emit();
      }
      return { offered, rejected };
    },

    /**
     * Re-offer files this device already holds, as `resume.list()` returns
     * them. The offer carries the original digest, name, size, mime and path
     * under a fresh offer id; the bytes are read from the store only when a
     * peer actually asks for them.
     */
    seed(entries: StoredFile[]) {
      const offered: FileItem[] = [];
      const already = new Set(
        outgoingItems()
          .map((item) => item.digest)
          .filter((digest): digest is string => digest !== undefined),
      );
      for (const entry of entries) {
        const { key, state, meta } = entry;
        if (
          !HASH_PATTERN.test(key.digest) ||
          key.size <= 0 ||
          key.size > limits.maxFileBytes ||
          state.verifiedBytes <= 0 ||
          state.verifiedBytes > key.size ||
          // A prefix can only be offered where there is a way to say so.
          (state.verifiedBytes < key.size && !selfCaps.includes("partial")) ||
          already.has(key.digest) ||
          withdrawn.has(key.digest)
        ) {
          continue;
        }
        already.add(key.digest);
        const item = addSeed(
          key,
          state.blockHashes.slice(),
          { name: meta.name || key.name, mime: meta.mime, path: meta.path },
          state.verifiedBytes,
        );
        announceOffer(item);
        offered.push({ ...item });
      }
      if (offered.length > 0) {
        emit();
      }
      return offered;
    },

    /** Stop sharing an outgoing file. Devices mid-download are cut off. */
    revoke(id: string) {
      const item = items.get(id);
      if (!item || item.direction !== "outgoing") {
        return;
      }
      // Stopping a file this device was passing on is a decision about the
      // content, not this one offer of it.
      if (item.seeded && item.digest) {
        withdrawn.add(item.digest);
      }
      for (const [incomingId, entry] of partialSeeds) {
        if (entry.offerId === item.offerId) {
          if (entry.timer !== null) {
            clearTimeout(entry.timer);
          }
          partialSeeds.delete(incomingId);
        }
      }
      withdraw(item);
      emit();
    },

    /**
     * Ask the sender for an incoming file. Returns false if the item can't be
     * downloaded or signaling is unavailable; a passed sink is aborted then.
     * A file over `limits.maxMemoryBytes` with no sink also returns false, with
     * a `needs-sink` failure notice.
     */
    request: requestItem,

    /**
     * Pause an incoming download, keeping every verified block. `resume` (or
     * `request`) picks it up from there, into the same sink. Only possible when
     * both peers support `resume`; returns false otherwise, and the caller can
     * offer `cancel` instead.
     */
    pause(id: string) {
      const item = items.get(id);
      if (
        !item ||
        item.status === "done" ||
        !hasCap("blocks", item.caps) ||
        !hasCap("resume", item.caps)
      ) {
        return false;
      }
      for (const transfer of [...transfers.values()]) {
        if (transfer.itemId === id && transfer.role === "receive" && !transfer.finishing) {
          failTransfer(transfer, "paused", true);
          return true;
        }
      }
      return false;
    },

    /**
     * Continue a paused or failed download. The same as calling `request`
     * again — and it calls the function, not `this.request`, so that a
     * destructured `const { resume } = createFileTransferManager(…)` works
     * like every other method here.
     */
    resume(id: string, options: RequestOptions = {}) {
      return requestItem(id, options);
    },

    /** Abort an in-progress incoming download. */
    cancel(id: string) {
      for (const transfer of [...transfers.values()]) {
        if (transfer.itemId === id && transfer.role === "receive") {
          failTransfer(transfer, "canceled", true);
        }
      }
    },

    /** Remove a finished, failed, or revoked incoming item from the list. */
    dismiss(id: string) {
      const item = items.get(id);
      if (item?.direction === "incoming" && !hasActiveTransfer(id)) {
        forgetStored(item);
        items.delete(id);
        releaseDownload(id);
        emit();
      }
    },

    getItems: snapshot,

    getItem(id: string) {
      const item = items.get(id);
      return item ? { ...item } : undefined;
    },

    dispose() {
      // First, so releasing the downloads below doesn't withdraw their partial
      // offers one signal at a time: a tab going away says so once, through
      // its signaling layer's peer-left.
      for (const entry of partialSeeds.values()) {
        if (entry.timer !== null) {
          clearTimeout(entry.timer);
        }
      }
      partialSeeds.clear();
      for (const transfer of [...transfers.values()]) {
        closeTransfer(transfer);
      }
      for (const id of [...downloads.keys()]) {
        releaseDownload(id);
      }
      items.clear();
      outgoingFiles.clear();
      outgoingSources.clear();
      offerBlockHashes.clear();
      peerCaps.clear();
      handoffs.clear();
      withdrawn.clear();
      emit();
      disposed = true;
    },
  };
}
