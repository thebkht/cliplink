import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";

import { BLOCK_BYTES, CAPABILITIES, type FileItem, type FileSignal } from "../src/index.ts";
import { FakeSignaling, randomBytes, waitFor, type TestPeer } from "./fake-rtc.ts";

const MB = BLOCK_BYTES;

/** Small enough that an 8 MB file is several segments and a full buffer. */
const LIMITS = {
  segmentBytes: MB,
  minParallelBytes: 2 * MB,
  maxBufferBytes: 3 * MB,
};

let bus: FakeSignaling;

afterEach(() => bus?.dispose());

function incoming(peer: TestPeer): FileItem[] {
  return peer.items.filter((item) => item.direction === "incoming");
}

function outgoing(peer: TestPeer): FileItem {
  const item = peer.items.find((candidate) => candidate.direction === "outgoing");
  assert.ok(item, "expected an outgoing item");
  return item;
}

function received(peer: TestPeer) {
  return peer.notices.some((notice) => notice.type === "received");
}

/** File requests `from` sent that asked for a range, by the peer asked. */
function rangedRequests(from: string) {
  return bus.signals.filter(
    (signal): signal is { from: string; to: string; payload: Extract<FileSignal, { type: "file-request" }> } =>
      signal.from === from &&
      signal.payload.type === "file-request" &&
      signal.payload.end !== undefined,
  );
}

type Seeder = { id: string; capabilities?: typeof CAPABILITIES[number][] };

/**
 * Every seeder offers the same file, and a receiver that joins afterwards
 * hears it from all of them as one item with a source each.
 */
async function room(source: Uint8Array<ArrayBuffer>, seeders: Seeder[]) {
  bus = new FakeSignaling();
  const peers = seeders.map(({ id, capabilities }) => {
    const peer = bus.addPeer(id, { limits: LIMITS, ...(capabilities && { capabilities }) });
    peer.manager.offerFiles([new File([source], "big.bin")], {
      digest: capabilities === undefined || capabilities.includes("blocks"),
    });
    return peer;
  });
  await waitFor(
    () => peers.every((peer) => outgoing(peer).digest !== undefined),
    10_000,
  );
  const dave = bus.addPeer("peer-dave0", { limits: LIMITS });
  for (const peer of peers) {
    peer.manager.announce();
  }
  await waitFor(() => incoming(dave)[0]?.sources?.length === seeders.length, 5_000);
  assert.equal(incoming(dave).length, 1);
  return { peers, dave };
}

async function bytesOf(item: FileItem) {
  return new Uint8Array(await item.blob!.arrayBuffer());
}

describe("parallel download", () => {
  it("pulls one file from three peers at once and assembles it in order", async () => {
    const source = randomBytes(8 * MB + 123);
    const { peers, dave } = await room(source, [
      { id: "peer-alice" },
      { id: "peer-bob00" },
      { id: "peer-carol" },
    ]);

    assert.equal(dave.manager.request(incoming(dave)[0].id), true);
    await waitFor(() => received(dave), 20_000);

    const item = incoming(dave)[0];
    assert.equal(item.status, "done");
    assert.equal(item.bytes, source.byteLength);
    assert.deepEqual(await bytesOf(item), source);
    assert.equal(item.incomingTransfers, undefined, "cleared once done");

    const asked = new Set(rangedRequests("peer-dave0").map((signal) => signal.to));
    assert.deepEqual([...asked].sort(), ["peer-alice", "peer-bob00", "peer-carol"]);
    // More ranges than connections: a source moves on over the same channel.
    assert.ok(
      bus.net.strings.some((message) => message.startsWith('{"t":"next"')),
      "expected a source to be asked for another range",
    );
    await waitFor(() => peers.every((peer) => outgoing(peer).completedTransfers === 1), 5_000);
    assert.ok(peers.every((peer) => outgoing(peer).activeTransfers === 0));
  });

  it("reports progress from each source while it runs", async () => {
    const source = randomBytes(8 * MB);
    const { dave } = await room(source, [{ id: "peer-alice" }, { id: "peer-bob00" }]);

    // Stop the network part way, while both sources are mid-range.
    bus.net.pauseAfterBytes = 2 * MB;
    dave.manager.request(incoming(dave)[0].id);
    await waitFor(() => !bus.net.flowing, 10_000);
    await waitFor(() => (incoming(dave)[0].incomingTransfers?.length ?? 0) === 2, 5_000);
    const item = incoming(dave)[0];
    assert.equal(item.status, "transferring");
    assert.ok(item.bytes > 0 && item.bytes < source.byteLength);
    assert.deepEqual(
      item.incomingTransfers!.map((entry) => entry.peerId).sort(),
      ["peer-alice", "peer-bob00"],
    );

    bus.net.setFlowing(true);
    await waitFor(() => received(dave), 20_000);
    assert.deepEqual(await bytesOf(incoming(dave)[0]), source);
  });

  it("gives a range back when its source drops, and finishes from the others", async () => {
    const source = randomBytes(8 * MB + 5);
    const { peers, dave } = await room(source, [
      { id: "peer-alice" },
      { id: "peer-bob00" },
      { id: "peer-carol" },
    ]);

    bus.net.pauseAfterBytes = 2 * MB;
    dave.manager.request(incoming(dave)[0].id);
    await waitFor(() => !bus.net.flowing, 10_000);
    // Bob's side of the connection goes away mid-range.
    const bob = peers[1];
    for (const pc of bob.pcs()) {
      pc.channel?.close();
    }
    bus.net.setFlowing(true);

    await waitFor(() => received(dave), 20_000);
    assert.deepEqual(await bytesOf(incoming(dave)[0]), source);
    assert.equal(
      dave.notices.some((notice) => notice.type === "failed"),
      false,
      "one source of three dropping is not a failure",
    );
  });

  it("pulls a peer that starts offering the file mid-download into it", async () => {
    const source = randomBytes(8 * MB);
    const { dave } = await room(source, [{ id: "peer-alice" }, { id: "peer-bob00" }]);

    bus.net.pauseAfterBytes = MB;
    dave.manager.request(incoming(dave)[0].id);
    await waitFor(() => !bus.net.flowing, 10_000);
    // Carol offers it only once it is hashed, as a device passing a file on
    // does: an offer without a digest can't be told to be the same file.
    bus.connected = false;
    const carol = bus.addPeer("peer-carol", { limits: LIMITS });
    carol.manager.offerFiles([new File([source], "big.bin")], { digest: true });
    await waitFor(() => outgoing(carol).digest !== undefined, 10_000);
    bus.connected = true;
    carol.manager.announce();
    await waitFor(() => incoming(dave)[0].sources?.length === 3, 10_000);
    bus.net.setFlowing(true);

    await waitFor(() => received(dave), 20_000);
    assert.deepEqual(await bytesOf(incoming(dave)[0]), source);
    assert.ok(
      rangedRequests("peer-dave0").some((signal) => signal.to === "peer-carol"),
      "the newcomer was asked for a range",
    );
  });

  it("survives a corrupt block from one source", async () => {
    const source = randomBytes(6 * MB);
    const { dave } = await room(source, [{ id: "peer-alice" }, { id: "peer-bob00" }]);

    bus.net.pauseAfterBytes = MB / 2;
    dave.manager.request(incoming(dave)[0].id);
    await waitFor(() => !bus.net.flowing, 10_000);
    // The next chunk either source sends arrives damaged; its block fails its
    // hash, that source is dropped, and its range goes to the other.
    bus.net.corruptNext = true;
    bus.net.setFlowing(true);

    await waitFor(() => received(dave), 20_000);
    assert.deepEqual(await bytesOf(incoming(dave)[0]), source);
    assert.equal(dave.notices.some((notice) => notice.type === "failed"), false);
    assert.ok(
      bus.signals.some(
        (signal) => signal.from === "peer-dave0" && signal.payload.type === "transfer-cancel",
      ),
      "the source that sent the damaged block was let go",
    );
  });

  it("downloads from one peer, as before, when only one can serve ranges", async () => {
    const source = randomBytes(6 * MB + 1);
    const { dave } = await room(source, [
      { id: "peer-alice" },
      // A 1.3 peer: everything but `range`.
      { id: "peer-bob00", capabilities: ["blocks", "resume", "flow", "partial"] },
    ]);

    dave.manager.request(incoming(dave)[0].id);
    await waitFor(() => received(dave), 20_000);
    assert.deepEqual(await bytesOf(incoming(dave)[0]), source);
    assert.equal(rangedRequests("peer-dave0").length, 0, "no peer was asked for a range");
  });

  it("downloads from one peer when parallel downloads are turned off", async () => {
    bus = new FakeSignaling();
    const source = randomBytes(6 * MB);
    const limits = { ...LIMITS, maxSources: 1 };
    const seeders = ["peer-alice", "peer-bob00"].map((id) => {
      const peer = bus.addPeer(id, { limits });
      peer.manager.offerFiles([new File([source], "big.bin")], { digest: true });
      return peer;
    });
    await waitFor(() => seeders.every((peer) => outgoing(peer).digest !== undefined), 10_000);
    const dave = bus.addPeer("peer-dave0", { limits });
    for (const peer of seeders) {
      peer.manager.announce();
    }
    await waitFor(() => incoming(dave)[0]?.sources?.length === 2, 5_000);

    dave.manager.request(incoming(dave)[0].id);
    await waitFor(() => received(dave), 20_000);
    assert.deepEqual(await bytesOf(incoming(dave)[0]), source);
    assert.equal(rangedRequests("peer-dave0").length, 0);
  });

  it("downloads a file under the threshold from one peer", async () => {
    const source = randomBytes(MB + 7);
    const { dave } = await room(source, [{ id: "peer-alice" }, { id: "peer-bob00" }]);

    dave.manager.request(incoming(dave)[0].id);
    await waitFor(() => received(dave), 10_000);
    assert.deepEqual(await bytesOf(incoming(dave)[0]), source);
    assert.equal(rangedRequests("peer-dave0").length, 0);
  });

  it("pauses every source at once and resumes from what was written", async () => {
    const source = randomBytes(8 * MB + 99);
    const { dave } = await room(source, [{ id: "peer-alice" }, { id: "peer-bob00" }]);

    bus.net.pauseAfterBytes = 3 * MB;
    const id = incoming(dave)[0].id;
    dave.manager.request(id);
    await waitFor(() => !bus.net.flowing, 10_000);
    assert.equal(dave.manager.pause(id), true);
    await waitFor(() => incoming(dave)[0].status === "paused", 5_000);
    const paused = incoming(dave)[0];
    assert.ok(paused.resumableBytes !== undefined, "kept what was written");
    assert.equal(paused.resumableBytes! % MB, 0, "on a block boundary");
    assert.equal(dave.notices.some((notice) => notice.type === "failed"), false);

    bus.net.setFlowing(true);
    assert.equal(dave.manager.resume(id), true);
    await waitFor(() => received(dave), 20_000);
    assert.deepEqual(await bytesOf(incoming(dave)[0]), source);
  });

  it("can pause a parallel download whose first source can't resume", async () => {
    bus = new FakeSignaling();
    const source = randomBytes(8 * MB);
    // Carol hashes blocks but can't resume; Alice and Bob can do everything.
    const seeders = [
      bus.addPeer("peer-carol", { limits: LIMITS, capabilities: ["blocks"] }),
      bus.addPeer("peer-alice", { limits: LIMITS }),
      bus.addPeer("peer-bob00", { limits: LIMITS }),
    ];
    for (const peer of seeders) {
      peer.manager.offerFiles([new File([source], "big.bin")], { digest: true });
    }
    await waitFor(() => seeders.every((peer) => outgoing(peer).digest !== undefined), 10_000);
    const dave = bus.addPeer("peer-dave0", { limits: LIMITS });
    // Carol is heard first, so hers is the active source to begin with.
    seeders[0].manager.announce();
    await waitFor(() => incoming(dave).length === 1, 5_000);
    seeders[1].manager.announce();
    seeders[2].manager.announce();
    await waitFor(() => incoming(dave)[0].sources?.length === 3, 5_000);
    assert.equal(incoming(dave)[0].peerId, "peer-carol");

    bus.net.pauseAfterBytes = 3 * MB;
    const id = incoming(dave)[0].id;
    dave.manager.request(id);
    await waitFor(() => !bus.net.flowing, 10_000);
    assert.equal(dave.manager.pause(id), true, "the sources in use can resume");
    await waitFor(() => incoming(dave)[0].status === "paused", 5_000);
    assert.ok((incoming(dave)[0].resumableBytes ?? 0) > 0, "kept what was written");

    bus.net.setFlowing(true);
    assert.equal(dave.manager.resume(id), true);
    await waitFor(() => received(dave), 20_000);
    assert.deepEqual(await bytesOf(incoming(dave)[0]), source);
  });

  it("cancels every source at once and reports it once", async () => {
    const source = randomBytes(8 * MB);
    const { dave } = await room(source, [{ id: "peer-alice" }, { id: "peer-bob00" }]);

    bus.net.pauseAfterBytes = 2 * MB;
    const id = incoming(dave)[0].id;
    dave.manager.request(id);
    await waitFor(() => !bus.net.flowing, 10_000);
    dave.manager.cancel(id);
    await waitFor(() => incoming(dave)[0].status === "failed", 5_000);
    assert.equal(
      dave.notices.filter((notice) => notice.type === "failed").length,
      1,
      "one notice, not one per source",
    );
    bus.net.setFlowing(true);
  });
});
