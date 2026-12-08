export type TransferLimits = {
  /** Largest file that may be offered or accepted. */
  maxFileBytes: number;
  /**
   * Largest download `request` assembles in memory. Anything bigger needs a
   * `sink`, such as one from `@thebkht/rtc-file-transfer/sinks`.
   */
  maxMemoryBytes: number;
  /** Upper bound on a chunk; lowered further to the channel's max message size. */
  chunkBytes: number;
  /** Stop sending while the channel has this much queued. */
  bufferHighBytes: number;
  /** Resume sending once the queue drains below this. */
  bufferLowBytes: number;
  /** Fail a transfer that makes no progress for this long. */
  stallMs: number;
  /**
   * How long a connection that failed and was restarted has to come back
   * before the transfer is called a NAT failure. Shorter than `stallMs` by
   * default, so a restart that does not take reports `nat` rather than
   * `stalled`.
   */
  iceRestartMs: number;
  /**
   * How far ahead of the receiver's sink the sender may run, when both peers
   * support `flow`. Bounds the receiver's memory on a slow disk.
   */
  windowBytes: number;
  /** Idle incoming items beyond this count are evicted, oldest first. */
  maxItems: number;
  /**
   * Most peers one download pulls from at once, when several offer the file
   * and all of them support `range`. `1` turns parallel downloads off.
   */
  maxSources: number;
  /** Size of the range each source is asked for at a time, in a parallel download. */
  segmentBytes: number;
  /** Smallest file worth downloading from several peers at once. */
  minParallelBytes: number;
  /**
   * Most bytes a parallel download holds in memory ahead of what it has
   * written. Sources only work this far past the write position.
   */
  maxBufferBytes: number;
};

export const DEFAULT_LIMITS: TransferLimits = {
  maxFileBytes: 64 * 1024 * 1024 * 1024,
  maxMemoryBytes: 500 * 1024 * 1024,
  chunkBytes: 64 * 1024,
  bufferHighBytes: 4 * 1024 * 1024,
  bufferLowBytes: 1024 * 1024,
  stallMs: 20_000,
  iceRestartMs: 8_000,
  windowBytes: 16 * 1024 * 1024,
  maxItems: 20,
  maxSources: 3,
  segmentBytes: 8 * 1024 * 1024,
  minParallelBytes: 32 * 1024 * 1024,
  maxBufferBytes: 64 * 1024 * 1024,
};

export const DEFAULT_ICE_SERVERS: RTCIceServer[] = [
  { urls: "stun:stun.l.google.com:19302" },
  { urls: "stun:stun.cloudflare.com:3478" },
];

/**
 * `crypto.randomUUID` only exists in secure contexts, so plain-http LAN
 * testing falls back to Math.random.
 */
export function createRandomId() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  const suffix = Array.from({ length: 3 }, () =>
    Math.random().toString(36).slice(2, 10),
  ).join("");
  return `${Date.now().toString(36)}${suffix}`;
}
