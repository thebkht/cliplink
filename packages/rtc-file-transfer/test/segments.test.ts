import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { BLOCK_BYTES } from "../src/index.ts";
import { createSegmentScheduler } from "../src/segments.ts";

const MB = BLOCK_BYTES;

function block(index: number, size = MB) {
  const bytes = new Uint8Array(size);
  bytes[0] = index;
  return bytes;
}

function scheduler(overrides: Partial<Parameters<typeof createSegmentScheduler>[0]> = {}) {
  return createSegmentScheduler({
    size: 10 * MB,
    head: 0,
    segmentBytes: MB,
    maxBufferBytes: 3 * MB,
    ...overrides,
  });
}

describe("segment scheduler", () => {
  it("hands out consecutive segments, never further past the head than the buffer", () => {
    const s = scheduler();
    assert.deepEqual(s.take("a", 10 * MB), { start: 0, end: MB });
    assert.deepEqual(s.take("b", 10 * MB), { start: MB, end: 2 * MB });
    assert.deepEqual(s.take("c", 10 * MB), { start: 2 * MB, end: 3 * MB });
    assert.equal(s.take("d", 10 * MB), null, "a fourth would end 4 MB past the head");
    assert.equal(s.take("a", 10 * MB), null, "one segment per owner at a time");
  });

  it("rounds the segment size up to whole blocks", () => {
    const s = scheduler({ segmentBytes: MB + 1, maxBufferBytes: 10 * MB });
    assert.deepEqual(s.take("a", 10 * MB), { start: 0, end: 2 * MB });
  });

  it("puts blocks back in order, and moves the head as gaps close", () => {
    const s = scheduler();
    s.take("a", 10 * MB);
    s.take("b", 10 * MB);
    assert.deepEqual(s.deliver("b", 1, block(1), "h1"), [], "block 1 waits for block 0");
    assert.equal(s.bufferedBytes, MB);
    const ready = s.deliver("a", 0, block(0), "h0");
    assert.deepEqual(
      ready.map((entry) => [entry.index, entry.hash]),
      [
        [0, "h0"],
        [1, "h1"],
      ],
    );
    assert.equal(s.head, 2 * MB);
    assert.equal(s.bufferedBytes, 0);
  });

  it("frees buffer room as the head advances", () => {
    const s = scheduler();
    s.take("a", 10 * MB);
    s.take("b", 10 * MB);
    s.take("c", 10 * MB);
    s.deliver("a", 0, block(0), "h0");
    s.finish("a");
    assert.deepEqual(s.take("a", 10 * MB), { start: 3 * MB, end: 4 * MB });
  });

  it("ignores a block that was already written or is already held", () => {
    const s = scheduler();
    s.take("a", 10 * MB);
    s.take("b", 10 * MB);
    s.deliver("b", 1, block(1), "h1");
    assert.deepEqual(s.deliver("b", 1, block(1), "again"), []);
    assert.equal(s.bufferedBytes, MB);
    s.deliver("a", 0, block(0), "h0");
    assert.deepEqual(s.deliver("a", 0, block(0), "h0"), []);
    assert.equal(s.head, 2 * MB);
  });

  it("gives back what a failed owner had not delivered, ahead of new work", () => {
    const s = scheduler({ segmentBytes: 2 * MB, maxBufferBytes: 6 * MB });
    assert.deepEqual(s.take("a", 10 * MB), { start: 0, end: 2 * MB });
    assert.deepEqual(s.take("b", 10 * MB), { start: 2 * MB, end: 4 * MB });
    s.deliver("a", 0, block(0), "h0");
    s.release("a");
    assert.deepEqual(s.take("c", 10 * MB), { start: MB, end: 2 * MB }, "the undelivered half");
    assert.deepEqual(s.take("a", 10 * MB), { start: 4 * MB, end: 6 * MB });
  });

  it("returns nothing when an owner released after delivering its whole segment", () => {
    const s = scheduler();
    s.take("a", 10 * MB);
    s.deliver("a", 0, block(0), "h0");
    s.release("a");
    assert.deepEqual(s.take("b", 10 * MB), { start: MB, end: 2 * MB });
  });

  it("only hands a partial source what it holds, in whole blocks", () => {
    const s = scheduler({ segmentBytes: 4 * MB, maxBufferBytes: 10 * MB });
    assert.equal(s.take("tiny", MB / 2), null, "less than a block is no use");
    assert.deepEqual(s.take("half", MB + MB / 2), { start: 0, end: MB });
    assert.deepEqual(s.take("full", 10 * MB), { start: MB, end: 5 * MB });
    assert.equal(s.hasWork(3 * MB), false, "everything below 3 MB is handed out");
    assert.equal(s.hasWork(10 * MB), true);
  });

  it("ends the last segment at the file's size, short block and all", () => {
    const size = 2 * MB + 123;
    const s = scheduler({ size, segmentBytes: 2 * MB, maxBufferBytes: 4 * MB });
    s.take("a", size);
    assert.deepEqual(s.take("b", size), { start: 2 * MB, end: size });
    assert.deepEqual(s.deliver("b", 2, block(2, 123), "h2"), []);
    s.deliver("a", 0, block(0), "h0");
    const ready = s.deliver("a", 1, block(1), "h1");
    assert.deepEqual(
      ready.map((entry) => entry.index),
      [1, 2],
    );
    assert.equal(s.head, size);
    assert.equal(s.hasWork(size), false);
  });

  it("starts from a resumed head", () => {
    const s = scheduler({ head: 4 * MB });
    assert.deepEqual(s.take("a", 10 * MB), { start: 4 * MB, end: 5 * MB });
    assert.deepEqual(s.deliver("a", 3, block(3), "old"), [], "behind the head");
  });
});
