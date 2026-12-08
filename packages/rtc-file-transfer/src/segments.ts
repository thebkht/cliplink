import { BLOCK_BYTES } from "./protocol.ts";

/** A byte range of a file, `[start, end)`, on block boundaries except at the end. */
export type Segment = { start: number; end: number };

/** A verified block ready to be written, in file order. */
export type ReadyBlock = { index: number; bytes: Uint8Array<ArrayBuffer>; hash: string };

export type SegmentSchedulerOptions = {
  /** The file's size. */
  size: number;
  /** Bytes already written: where the scheduler starts handing out work. */
  head: number;
  /** Size of a segment; rounded up to whole blocks. */
  segmentBytes: number;
  /**
   * How far past the head work may be handed out. Everything a source fetches
   * beyond the head waits in memory for the gap before it to close, so this is
   * the most memory a download holds on top of what the sink queues.
   */
  maxBufferBytes: number;
};

/**
 * Hands a download's bytes out to several sources at once and puts what they
 * send back in order.
 *
 * Sinks are append-only, so a block can only be written once everything
 * before it has been. Sources work on segments close to the head — never more
 * than `maxBufferBytes` past it — and blocks that arrive ahead of the head are
 * held here until the head reaches them. A source that fails gives back what
 * it had not yet delivered, and the lowest such range is handed out first, so
 * the head never waits on work nobody owns.
 *
 * Knows nothing about connections or peers: an owner is any string.
 */
export function createSegmentScheduler(options: SegmentSchedulerOptions) {
  const { size, maxBufferBytes } = options;
  const segmentBytes = Math.max(
    BLOCK_BYTES,
    Math.ceil(options.segmentBytes / BLOCK_BYTES) * BLOCK_BYTES,
  );
  /** Next byte to hand to the sink. Everything before it has been. */
  let head = options.head;
  /** First byte never handed out. */
  let frontier = options.head;
  /** Ranges given back by owners that failed, lowest first. */
  let pool: Segment[] = [];
  /** Owner → its segment, and how far into it verified blocks have arrived. */
  const assigned = new Map<string, Segment & { delivered: number }>();
  /** Verified blocks past the head, by index. */
  const buffered = new Map<number, { bytes: Uint8Array<ArrayBuffer>; hash: string }>();
  let bufferedBytes = 0;

  function fits(segment: Segment) {
    return segment.start <= head || segment.end - head <= maxBufferBytes;
  }

  /** Where a segment starting at `start` ends, for a source holding `have`. */
  function endFor(start: number, have: number) {
    const end = Math.min(start + segmentBytes, size, have);
    // A source holding a prefix holds whole blocks; a segment that ends short
    // of the file ends on one.
    return end === size ? end : end - (end % BLOCK_BYTES);
  }

  /** Drops the parts of returned ranges the head has already passed. */
  function trimPool() {
    pool = pool
      .map((segment) => ({ start: Math.max(segment.start, head), end: segment.end }))
      .filter((segment) => segment.start < segment.end);
  }

  return {
    /**
     * The next segment for `owner`, from a source that holds the first `have`
     * bytes. Null when there is nothing it can fetch right now — all handed
     * out, beyond what it holds, or too far ahead of the head.
     */
    take(owner: string, have: number): Segment | null {
      if (assigned.has(owner)) {
        return null;
      }
      trimPool();
      for (const [index, candidate] of pool.entries()) {
        if (candidate.start >= have) {
          continue;
        }
        const end = Math.min(candidate.end, endFor(candidate.start, have));
        if (end <= candidate.start) {
          continue;
        }
        const segment = { start: candidate.start, end };
        if (!fits(segment)) {
          return null;
        }
        if (end < candidate.end) {
          pool[index] = { start: end, end: candidate.end };
        } else {
          pool.splice(index, 1);
        }
        assigned.set(owner, { ...segment, delivered: segment.start });
        return segment;
      }
      if (frontier >= size || frontier >= have) {
        return null;
      }
      const end = endFor(frontier, have);
      if (end <= frontier) {
        return null;
      }
      const segment = { start: frontier, end };
      if (!fits(segment)) {
        return null;
      }
      frontier = end;
      assigned.set(owner, { ...segment, delivered: segment.start });
      return segment;
    },

    /** The segment `owner` is working on, if any. */
    segmentOf(owner: string): Segment | null {
      const segment = assigned.get(owner);
      return segment ? { start: segment.start, end: segment.end } : null;
    },

    /**
     * A verified block from `owner`. Returns every block that can now be
     * written, in order — empty when this one has to wait for the gap before
     * it. A block already written or already held is ignored, so a range that
     * was handed out twice can't write anything twice.
     */
    deliver(owner: string, index: number, bytes: Uint8Array<ArrayBuffer>, hash: string) {
      const start = index * BLOCK_BYTES;
      const segment = assigned.get(owner);
      if (segment && start >= segment.start && start < segment.end) {
        segment.delivered = Math.max(segment.delivered, start + bytes.byteLength);
      }
      if (start < head || buffered.has(index)) {
        return [];
      }
      buffered.set(index, { bytes, hash });
      bufferedBytes += bytes.byteLength;
      const ready: ReadyBlock[] = [];
      for (;;) {
        const next = head / BLOCK_BYTES;
        const block = head < size ? buffered.get(next) : undefined;
        if (!block) {
          break;
        }
        buffered.delete(next);
        bufferedBytes -= block.bytes.byteLength;
        head += block.bytes.byteLength;
        ready.push({ index: next, ...block });
      }
      return ready;
    },

    /** `owner` has every block of its segment; it is free for another. */
    finish(owner: string) {
      assigned.delete(owner);
    },

    /**
     * `owner` stopped — failed, or was let go. Whatever of its segment had not
     * arrived goes back to be handed out again, ahead of new work.
     */
    release(owner: string) {
      const segment = assigned.get(owner);
      assigned.delete(owner);
      if (!segment || segment.delivered >= segment.end) {
        return;
      }
      pool.push({ start: segment.delivered, end: segment.end });
      pool.sort((left, right) => left.start - right.start);
    },

    /** Whether anything is left to hand out to a source holding `have`. */
    hasWork(have: number) {
      trimPool();
      return pool.some((segment) => segment.start < have) || (frontier < size && frontier < have);
    },

    /** Owners holding a segment right now. */
    owners() {
      return [...assigned.keys()];
    },

    get head() {
      return head;
    },

    /** Verified bytes held in memory past the head. */
    get bufferedBytes() {
      return bufferedBytes;
    },
  };
}

export type SegmentScheduler = ReturnType<typeof createSegmentScheduler>;
