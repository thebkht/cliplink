/** Opaque id of a peer, as known to your signaling layer. */
export type PeerId = string;

/**
 * Optional protocol features a peer supports. v1 peers send none and ignore
 * the fields that carry them, so a feature is used only when both sides
 * advertise it.
 *
 * - `blocks`: the sender follows every `BLOCK_BYTES` of data with a SHA-256
 *   digest of it, and the receiver verifies each block before keeping it.
 * - `resume`: the sender honors `offset` on `file-request`. Requires `blocks`,
 *   since only verified blocks are safe to resume after.
 * - `flow`: the receiver reports how much it has committed to its sink, and the
 *   sender stops once it is `windowBytes` ahead. Requires `blocks`, since a
 *   block is what the receiver commits. Without it a slow disk piles up in the
 *   receiver's memory.
 * - `partial`: the sender may hold only a verified prefix of the file, says so
 *   in the offer's `have`, and ends its side with `part` rather than `done`
 *   when it runs out; the receiver keeps what arrived and continues from
 *   another peer. Requires `blocks` and `resume`, which are what make a prefix
 *   verifiable and a continuation possible.
 * - `range`: the sender honors `end` on `file-request`, serving `[offset, end)`
 *   and then `{"t":"seg","b":end}`, and keeps the channel open for the
 *   receiver's `{"t":"next","o":…,"e":…}` asking for another range. That is
 *   what lets a receiver pull different parts of one file from several peers
 *   at once over one connection each. Requires `blocks`, `resume`, `flow` and
 *   `partial`.
 */
export type Capability = "blocks" | "resume" | "flow" | "partial" | "range";

export const CAPABILITIES: readonly Capability[] = [
  "blocks",
  "resume",
  "flow",
  "partial",
  "range",
];

/** Size of a verified block. Resume offsets fall on these boundaries. */
export const BLOCK_BYTES = 1024 * 1024;

export type FileOffer = {
  offerId: string;
  name: string;
  size: number;
  mime: string;
  /** What the sender supports. Absent from v1 senders. */
  caps?: Capability[];
  /**
   * Folder the file sits in, relative and `/`-separated (`photos/2024`).
   * Absent for a loose file, and dropped by v1 receivers.
   */
  path?: string;
  /** Shared by files offered together, so a receiver can group them. */
  batchId?: string;
  /**
   * Verified bytes the sender can actually serve, when that is less than
   * `size`. Absent from a complete offer, and only ever sent to a peer that
   * advertised `partial`.
   */
  have?: number;
  /**
   * SHA-256 of the file's block digests joined together, as hex. Sent by a
   * sender that hashed the file up front (`offerFiles(entries, { digest: true })`)
   * and checked by the receiver once every block has arrived, so a file that
   * passed block by block is also right as a whole.
   *
   * It travels over signaling while the bytes travel over the data channel, so
   * it only detects a lying sender if your signaling layer is trustworthy.
   */
  digest?: string;
};

export type RtcDescription = {
  type: "offer" | "answer";
  sdp: string;
};

export type RtcCandidate = {
  candidate: string;
  sdpMid?: string | null;
  sdpMLineIndex?: number | null;
  usernameFragment?: string | null;
};

/**
 * Protocol v1: the messages a manager exchanges through your signaling
 * channel. They are small JSON-safe objects; file bytes never travel here,
 * only over the WebRTC data channel the handshake sets up.
 *
 * Fields marked optional were added after v1 shipped and carry
 * {@link Capability} negotiation; v1 peers never send them and drop them on
 * receipt.
 *
 * `peer-left` is the one message a peer never sends. Your signaling layer
 * produces it when it notices a peer disconnect, and should drop it if it
 * arrives from a peer — `parseFileSignal` does.
 */
export type FileSignal =
  /**
   * Asks peers for their offers, and tells them what this one supports — the
   * only place a peer learns that before an offer is made, which is what lets
   * a partial offer be sent to the peers that can understand it.
   */
  | { type: "hello"; caps?: Capability[] }
  | ({ type: "file-offer" } & FileOffer)
  | { type: "file-revoke"; offerId: string }
  | { type: "peer-left" }
  | {
      type: "file-request";
      offerId: string;
      transferId: string;
      /** What the receiver supports. Absent from v1 receivers. */
      caps?: Capability[];
      /** Resume from this byte. Only sent to senders that advertise `resume`. */
      offset?: number;
      /**
       * Stop at this byte, and keep the channel open for more ranges. Only
       * sent to senders that advertise `range`.
       */
      end?: number;
    }
  | { type: "rtc-description"; transferId: string; description: RtcDescription }
  | { type: "rtc-candidate"; transferId: string; candidate: RtcCandidate }
  | { type: "transfer-cancel"; transferId: string; reason: string };
