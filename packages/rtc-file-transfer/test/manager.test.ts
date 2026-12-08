import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";

import {
  BLOCK_BYTES,
  sanitizeFileName,
  sanitizeRelativePath,
  type FileItem,
  type ResumeKey,
  type ResumeState,
  type StoredFile,
  type StoredMeta,
} from "../src/index.ts";
import { FakeSignaling, randomBytes, waitFor, type TestPeer } from "./fake-rtc.ts";

let bus: FakeSignaling;

afterEach(() => bus?.dispose());

function incoming(peer: TestPeer) {
  return peer.items.filter((item) => item.direction === "incoming");
}

function outgoing(peer: TestPeer): FileItem {
  const item = peer.items.find((candidate) => candidate.direction === "outgoing");
  assert.ok(item, "expected an outgoing item");
  return item;
}

function failure(peer: TestPeer) {
  const notice = peer.notices.find((candidate) => candidate.type === "failed");
  return notice?.type === "failed" ? notice : undefined;
}

async function offerAndRequest(bytes: Uint8Array<ArrayBuffer>, name = "data.bin") {
  const [alice, bob] = [bus.peers.get("peer-alice")!, bus.peers.get("peer-bob00")!];
  alice.manager.offerFiles([new File([bytes], name)]);
  await waitFor(() => incoming(bob).length === 1);
  assert.equal(bob.manager.request(incoming(bob)[0].id), true);
  return { alice, bob };
}

describe("file transfer", () => {
  it("delivers a file byte for byte and settles both sides", async () => {
    bus = new FakeSignaling();
    bus.addPeer("peer-alice");
    bus.addPeer("peer-bob00");
    const source = randomBytes(300 * 1024 + 17);

    const { alice, bob } = await offerAndRequest(source);
    assert.equal(bob.notices[0]?.type, "incoming-offer");
    await waitFor(() => bob.notices.some((notice) => notice.type === "received"));

    const item = incoming(bob)[0];
    assert.equal(item.status, "done");
    assert.equal(item.bytes, source.byteLength);
    assert.deepEqual(new Uint8Array(await item.blob!.arrayBuffer()), source);

    await waitFor(() => outgoing(alice).completedTransfers === 1);
    assert.equal(outgoing(alice).activeTransfers, 0);
  });

  it("stops sending above the high-water mark until the channel drains", async () => {
    const limits = { chunkBytes: 1024, bufferHighBytes: 4096, bufferLowBytes: 1024 };
    bus = new FakeSignaling();
    bus.addPeer("peer-alice", { limits });
    bus.addPeer("peer-bob00", { limits });
    const source = randomBytes(64 * 1024);

    const { bob } = await offerAndRequest(source);
    await waitFor(() => bob.notices.some((notice) => notice.type === "received"));

    assert.ok(
      bus.net.maxBuffered <= limits.bufferHighBytes + limits.chunkBytes,
      `buffered ${bus.net.maxBuffered} bytes`,
    );
    assert.ok(bus.net.lowEvents > 0, "expected the sender to wait for bufferedamountlow");
    assert.deepEqual(new Uint8Array(await incoming(bob)[0].blob!.arrayBuffer()), source);
  });

  it("reports a receive rate and ETA mid-transfer, and clears them when done", async () => {
    const limits = { chunkBytes: 1024, bufferHighBytes: 4096, bufferLowBytes: 1024 };
    bus = new FakeSignaling();
    bus.addPeer("peer-alice", { limits });
    bus.addPeer("peer-bob00", { limits });

    const { bob } = await offerAndRequest(randomBytes(512 * 1024));
    await waitFor(() => incoming(bob)[0]?.status === "transferring");
    // Hold the network long enough that the next chunk closes a rate sample.
    bus.net.setFlowing(false);
    await new Promise((resolve) => setTimeout(resolve, 600));
    // Let exactly one flush through, then hold again so the transfer is still
    // running when the coalesced progress emit fires.
    bus.net.setFlowing(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    bus.net.setFlowing(false);

    await waitFor(() => (incoming(bob)[0]?.bytesPerSecond ?? 0) > 0);
    const item = incoming(bob)[0];
    assert.equal(item.status, "transferring");
    assert.ok((item.etaMs ?? 0) > 0, "expected an ETA alongside the rate");

    bus.net.setFlowing(true);
    await waitFor(() => bob.notices.some((notice) => notice.type === "received"));
    assert.equal(incoming(bob)[0].bytesPerSecond, undefined);
    assert.equal(incoming(bob)[0].etaMs, undefined);
  });

  it("streams into a custom sink and settles without a blob", async () => {
    bus = new FakeSignaling();
    const alice = bus.addPeer("peer-alice");
    const bob = bus.addPeer("peer-bob00");
    const source = randomBytes(200 * 1024 + 3);
    const written: Uint8Array<ArrayBuffer>[] = [];
    let closed = false;
    let aborted = false;

    alice.manager.offerFiles([new File([source], "disk.bin")]);
    await waitFor(() => incoming(bob).length === 1);
    const sink = {
      async write(chunk: Uint8Array<ArrayBuffer>) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        written.push(chunk.slice());
      },
      close() {
        closed = true;
      },
      abort() {
        aborted = true;
      },
    };
    assert.equal(bob.manager.request(incoming(bob)[0].id, { sink }), true);

    await waitFor(() => bob.notices.some((notice) => notice.type === "received"));
    const item = incoming(bob)[0];
    assert.equal(item.status, "done");
    assert.equal(item.savedToSink, true);
    assert.equal(item.blob, undefined);
    assert.equal(closed, true);
    assert.equal(aborted, false);
    assert.deepEqual(new Uint8Array(await new Blob(written).arrayBuffer()), source);
    await waitFor(() => outgoing(alice).completedTransfers === 1);
  });

  it("fails with write-error when the sink throws, and releases the sender", async () => {
    bus = new FakeSignaling();
    const alice = bus.addPeer("peer-alice");
    const bob = bus.addPeer("peer-bob00");
    let aborted = false;

    alice.manager.offerFiles([new File([randomBytes(64 * 1024)], "full.bin")]);
    await waitFor(() => incoming(bob).length === 1);
    bob.manager.request(incoming(bob)[0].id, {
      sink: {
        write() {
          throw new Error("disk full");
        },
        close() {},
        abort() {
          aborted = true;
        },
      },
    });

    await waitFor(() => failure(bob) !== undefined);
    assert.equal(failure(bob)?.code, "write-error");
    await waitFor(() => aborted);
    await waitFor(() => outgoing(alice).activeTransfers === 0);
    assert.equal(outgoing(alice).completedTransfers, 0);
  });

  it("waits out a sink that is slow to close without calling it a stall", async () => {
    bus = new FakeSignaling();
    const alice = bus.addPeer("peer-alice", { limits: { stallMs: 50 } });
    const bob = bus.addPeer("peer-bob00", { limits: { stallMs: 50 } });

    alice.manager.offerFiles([new File([randomBytes(8 * 1024)], "slow.bin")]);
    await waitFor(() => incoming(bob).length === 1);
    bob.manager.request(incoming(bob)[0].id, {
      sink: {
        write() {},
        close: () => new Promise<void>((resolve) => setTimeout(resolve, 200)),
        abort() {},
      },
    });

    await waitFor(() => incoming(bob)[0]?.status === "done");
    assert.equal(failure(bob), undefined);
    await waitFor(() => outgoing(alice).completedTransfers === 1);
  });

  it("does not count a delivery whose slow commit then fails", async () => {
    bus = new FakeSignaling();
    const alice = bus.addPeer("peer-alice", { limits: { stallMs: 50 } });
    const bob = bus.addPeer("peer-bob00", { limits: { stallMs: 50 } });

    alice.manager.offerFiles([new File([randomBytes(8 * 1024)], "doomed.bin")]);
    await waitFor(() => incoming(bob).length === 1);
    bob.manager.request(incoming(bob)[0].id, {
      sink: {
        write() {},
        close: () =>
          new Promise<void>((_, reject) => setTimeout(() => reject(new Error("quota")), 200)),
        abort() {},
      },
    });

    await waitFor(() => failure(bob) !== undefined);
    assert.equal(failure(bob)?.code, "write-error");
    await waitFor(() => outgoing(alice).activeTransfers === 0);
    assert.equal(outgoing(alice).completedTransfers, 0);
  });

  it("aborts a sink that is still closing when the receiver cancels", async () => {
    bus = new FakeSignaling();
    const alice = bus.addPeer("peer-alice");
    const bob = bus.addPeer("peer-bob00");
    let closing = false;
    let aborted = false;

    alice.manager.offerFiles([new File([randomBytes(8 * 1024)], "a.bin")]);
    await waitFor(() => incoming(bob).length === 1);
    bob.manager.request(incoming(bob)[0].id, {
      sink: {
        write() {},
        close: () => {
          closing = true;
          return new Promise<void>((resolve) => setTimeout(resolve, 200));
        },
        abort: () => void (aborted = true),
      },
    });

    await waitFor(() => closing);
    bob.manager.cancel(incoming(bob)[0].id);
    await waitFor(() => aborted);
    assert.equal(failure(bob)?.code, "canceled");
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.equal(incoming(bob)[0].status, "failed");
    assert.equal(bob.notices.some((notice) => notice.type === "received"), false);
  });

  it("aborts the sink when the receiver cancels", async () => {
    bus = new FakeSignaling();
    const alice = bus.addPeer("peer-alice");
    const bob = bus.addPeer("peer-bob00");
    bus.net.setFlowing(false);
    let aborted = false;

    alice.manager.offerFiles([new File([randomBytes(4096)], "a.bin")]);
    await waitFor(() => incoming(bob).length === 1);
    bob.manager.request(incoming(bob)[0].id, {
      sink: { write() {}, close() {}, abort: () => void (aborted = true) },
    });
    bob.manager.cancel(incoming(bob)[0].id);
    await waitFor(() => aborted);
  });

  it("rejects empty and oversized files with codes", () => {
    bus = new FakeSignaling();
    const alice = bus.addPeer("peer-alice", { limits: { maxFileBytes: 10 } });
    const result = alice.manager.offerFiles([
      new File([], "empty.txt"),
      new File([randomBytes(11)], "big.bin"),
      new File([randomBytes(10)], "ok.bin"),
    ]);
    assert.equal(result.offered, 1);
    assert.deepEqual(
      result.rejected.map(({ file, code, limit }) => [file.name, code, limit]),
      [
        ["empty.txt", "empty", 0],
        ["big.bin", "too-large", 10],
      ],
    );
  });

  it("refuses to download a file over maxMemoryBytes into memory, but takes a sink", async () => {
    bus = new FakeSignaling();
    const alice = bus.addPeer("peer-alice");
    const bob = bus.addPeer("peer-bob00", { limits: { maxMemoryBytes: 1024 } });
    const source = randomBytes(4096);
    alice.manager.offerFiles([new File([source], "large.bin")]);
    await waitFor(() => incoming(bob).length === 1);
    const id = incoming(bob)[0].id;

    assert.equal(bob.manager.request(id), false);
    assert.equal(failure(bob)?.code, "needs-sink");
    assert.equal(incoming(bob)[0].status, "offered");

    const written: Uint8Array<ArrayBuffer>[] = [];
    const sink = {
      write: (chunk: Uint8Array<ArrayBuffer>) => void written.push(chunk.slice()),
      close: () => {},
      abort: () => {},
    };
    assert.equal(bob.manager.request(id, { sink }), true);
    await waitFor(() => bob.notices.some((notice) => notice.type === "received"));
    assert.deepEqual(new Uint8Array(await new Blob(written).arrayBuffer()), source);
  });

  it("fails a stalled transfer", async () => {
    bus = new FakeSignaling();
    bus.addPeer("peer-alice", { limits: { stallMs: 50 } });
    bus.addPeer("peer-bob00", { limits: { stallMs: 50 } });
    bus.net.setFlowing(false);

    const { bob } = await offerAndRequest(randomBytes(4096));
    await waitFor(() => failure(bob) !== undefined);
    assert.equal(failure(bob)?.code, "stalled");
    assert.equal(incoming(bob)[0].status, "failed");
    assert.equal(incoming(bob)[0].errorCode, "stalled");
  });

  it("fails when the sender sends more than it announced", async () => {
    bus = new FakeSignaling();
    bus.addPeer("peer-alice");
    bus.addPeer("peer-bob00");
    bus.transform = (payload) =>
      payload.type === "file-offer" ? { ...payload, size: payload.size - 10 } : payload;

    const { bob } = await offerAndRequest(randomBytes(4096));
    await waitFor(() => failure(bob) !== undefined);
    assert.equal(failure(bob)?.code, "overflow");
  });

  it("fails when the sender finishes short of what it announced", async () => {
    bus = new FakeSignaling();
    bus.addPeer("peer-alice");
    bus.addPeer("peer-bob00");
    bus.transform = (payload) =>
      payload.type === "file-offer" ? { ...payload, size: payload.size + 10 } : payload;

    const { bob } = await offerAndRequest(randomBytes(4096));
    await waitFor(() => failure(bob) !== undefined);
    assert.equal(failure(bob)?.code, "incomplete");
  });

  it("cuts off a download when the sender revokes mid-transfer", async () => {
    const limits = { chunkBytes: 1024, bufferHighBytes: 4096, bufferLowBytes: 1024 };
    bus = new FakeSignaling();
    bus.addPeer("peer-alice", { limits });
    bus.addPeer("peer-bob00", { limits });

    const { alice, bob } = await offerAndRequest(randomBytes(1024 * 1024));
    await waitFor(() => incoming(bob)[0]?.status === "transferring");
    bus.net.setFlowing(false);
    alice.manager.revoke(outgoing(alice).id);
    bus.net.setFlowing(true);

    await waitFor(() => failure(bob) !== undefined);
    assert.equal(failure(bob)?.code, "revoked");
    assert.equal(alice.items.length, 0);
  });

  it("lets the receiver cancel, and releases the sender", async () => {
    bus = new FakeSignaling();
    bus.addPeer("peer-alice");
    bus.addPeer("peer-bob00");
    bus.net.setFlowing(false);

    const { alice, bob } = await offerAndRequest(randomBytes(4096));
    await waitFor(() => outgoing(alice).activeTransfers === 1);
    bob.manager.cancel(incoming(bob)[0].id);

    assert.equal(failure(bob)?.code, "canceled");
    await waitFor(() => outgoing(alice).activeTransfers === 0);
    assert.equal(outgoing(alice).completedTransfers, 0);
  });

  it("reports a connection ICE could not establish, once the restart is spent", async () => {
    bus = new FakeSignaling();
    bus.addPeer("peer-alice");
    bus.addPeer("peer-bob00");
    bus.net.setFlowing(false);

    const { bob } = await offerAndRequest(randomBytes(4096));
    bob.pcs()[0].failConnection();
    // The first failure buys a restart, so it is not yet an answer.
    assert.equal(failure(bob), undefined);

    bob.pcs()[0].failConnection();
    assert.equal(failure(bob)?.code, "nat");
  });

  it("restarts ICE rather than failing the first time a connection drops", async () => {
    bus = new FakeSignaling();
    bus.addPeer("peer-alice");
    bus.addPeer("peer-bob00");
    bus.net.setFlowing(false);

    const { alice } = await offerAndRequest(randomBytes(4096));
    await waitFor(() => alice.pcs().length === 1);
    const pc = alice.pcs()[0];
    await waitFor(() => pc.offerOptions.length === 1);
    assert.deepEqual(pc.offerOptions, [{}]);

    pc.failConnection();
    await waitFor(() => pc.offerOptions.length === 2);

    // A restart is a second offer on the same connection, not a new one, and
    // the receiver answers it through the path it already had — so a peer on
    // an older version needs no new message type to take part.
    assert.deepEqual(pc.offerOptions[1], { iceRestart: true });
    assert.equal(alice.pcs().length, 1);
    assert.equal(failure(alice), undefined);
  });

  it("does not re-offer from the receiving side", async () => {
    bus = new FakeSignaling();
    bus.addPeer("peer-alice");
    bus.addPeer("peer-bob00", { limits: { iceRestartMs: 50 } });
    bus.net.setFlowing(false);

    const { bob } = await offerAndRequest(randomBytes(4096));
    const pc = bob.pcs()[0];
    pc.failConnection();
    await waitFor(() => failure(bob)?.code === "nat");

    // The receiver waits out the restart; only the offerer ever offers.
    assert.deepEqual(pc.offerOptions, []);
  });

  it("carries on when the restart takes", async () => {
    bus = new FakeSignaling();
    bus.addPeer("peer-alice");
    bus.addPeer("peer-bob00", { limits: { iceRestartMs: 50 } });
    bus.net.setFlowing(false);

    const { bob } = await offerAndRequest(randomBytes(4096));
    const pc = bob.pcs()[0];
    pc.failConnection();
    pc.recoverConnection();

    // The grace deadline must not still fire on a connection that came back.
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(failure(bob), undefined);
  });

  it("gives up when a restarted connection never comes back", async () => {
    bus = new FakeSignaling();
    bus.addPeer("peer-alice");
    bus.addPeer("peer-bob00", { limits: { iceRestartMs: 50 } });
    bus.net.setFlowing(false);

    const { bob } = await offerAndRequest(randomBytes(4096));
    // Silence, rather than a second `failed`: the deadline is the only thing
    // that ends this, and without it the transfer would hang until the stall.
    bob.pcs()[0].failConnection();

    await waitFor(() => failure(bob)?.code === "nat");
  });

  it("revokes idle offers from a peer that left", async () => {
    bus = new FakeSignaling();
    const alice = bus.addPeer("peer-alice");
    const bob = bus.addPeer("peer-bob00");
    alice.manager.offerFiles([new File([randomBytes(10)], "a.bin")]);
    await waitFor(() => incoming(bob).length === 1);

    bob.manager.handleSignal("peer-alice", { type: "peer-left" });
    assert.equal(incoming(bob)[0].status, "revoked");

    // Re-announcing after a reconnect restores the offer.
    alice.manager.announce();
    await waitFor(() => incoming(bob)[0].status === "offered");
  });

  it("offers a folder as one batch, with each file's path", async () => {
    bus = new FakeSignaling();
    const alice = bus.addPeer("peer-alice");
    const bob = bus.addPeer("peer-bob00");

    const result = alice.manager.offerFiles(
      [
        { file: new File([randomBytes(10)], "a.jpg"), path: "photos/2024" },
        { file: new File([randomBytes(10)], "b.jpg"), path: "photos" },
        new File([randomBytes(10)], "loose.txt"),
      ],
      { batch: true },
    );
    assert.equal(result.offered, 3);
    await waitFor(() => incoming(bob).length === 3);

    const batchIds = new Set(incoming(bob).map((item) => item.batchId));
    assert.equal(batchIds.size, 1);
    assert.ok([...batchIds][0]);
    assert.deepEqual(
      incoming(bob)
        .map((item) => [item.name, item.path])
        .sort(),
      [
        ["a.jpg", "photos/2024"],
        ["b.jpg", "photos"],
        ["loose.txt", undefined],
      ],
    );

    // A late joiner hears the same grouping.
    const carol = bus.addPeer("peer-carol");
    carol.manager.announce();
    await waitFor(() => incoming(carol).length === 3);
    assert.deepEqual(new Set(incoming(carol).map((item) => item.batchId)), batchIds);
  });

  it("answers hello with open offers for late joiners", async () => {
    bus = new FakeSignaling();
    const alice = bus.addPeer("peer-alice");
    alice.manager.offerFiles([new File([randomBytes(10)], "a.bin")]);
    const carol = bus.addPeer("peer-carol");
    carol.manager.announce();
    await waitFor(() => incoming(carol).length === 1);
  });

  it("evicts the oldest idle incoming items beyond maxItems", async () => {
    bus = new FakeSignaling();
    const alice = bus.addPeer("peer-alice");
    const bob = bus.addPeer("peer-bob00", { limits: { maxItems: 2 } });
    for (const name of ["1.bin", "2.bin", "3.bin"]) {
      alice.manager.offerFiles([new File([randomBytes(10)], name)]);
      await waitFor(() => bob.notices.filter((n) => n.type === "incoming-offer").length >= Number(name[0]));
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    assert.deepEqual(
      incoming(bob).map((item) => item.name),
      ["3.bin", "2.bin"],
    );
  });

  it("returns false from request when signaling is down", async () => {
    bus = new FakeSignaling();
    const alice = bus.addPeer("peer-alice");
    const bob = bus.addPeer("peer-bob00");
    alice.manager.offerFiles([new File([randomBytes(10)], "a.bin")]);
    await waitFor(() => incoming(bob).length === 1);
    bus.connected = false;
    assert.equal(bob.manager.request(incoming(bob)[0].id), false);
    assert.equal(incoming(bob)[0].status, "offered");
  });
});

describe("verified blocks and resume", () => {
  const MB = BLOCK_BYTES;

  it("verifies blocks when both peers support them", async () => {
    bus = new FakeSignaling();
    bus.addPeer("peer-alice");
    bus.addPeer("peer-bob00");
    const source = randomBytes(2 * MB + 123);

    const { bob } = await offerAndRequest(source);
    await waitFor(() => bob.notices.some((notice) => notice.type === "received"));
    assert.deepEqual(new Uint8Array(await incoming(bob)[0].blob!.arrayBuffer()), source);
    const inBand = (kind: string) =>
      bus.net.strings.filter((message) => message.includes(`"t":"${kind}"`)).length;
    assert.equal(inBand("block"), 3);
    assert.equal(inBand("credit"), 3, "each committed block credits the sender");
  });

  for (const [label, aliceCaps, bobCaps] of [
    ["a v1 receiver", undefined, []],
    ["a v1 sender", [], undefined],
  ] as const) {
    it(`falls back to plain v1 with ${label}`, async () => {
      bus = new FakeSignaling();
      bus.addPeer("peer-alice", { capabilities: aliceCaps && [...aliceCaps] });
      bus.addPeer("peer-bob00", { capabilities: bobCaps && [...bobCaps] });
      const source = randomBytes(MB + 5);

      const { bob } = await offerAndRequest(source);
      await waitFor(() => bob.notices.some((notice) => notice.type === "received"));
      assert.deepEqual(new Uint8Array(await incoming(bob)[0].blob!.arrayBuffer()), source);
      assert.deepEqual([...new Set(bus.net.strings)].sort(), ["ack", "done"]);
    });
  }

  it("hashes an offer, re-announces it, and the receiver checks the whole file", async () => {
    bus = new FakeSignaling();
    const alice = bus.addPeer("peer-alice");
    const bob = bus.addPeer("peer-bob00");
    const source = randomBytes(BLOCK_BYTES * 2 + 512);

    alice.manager.offerFiles([new File([source], "whole.bin")], { digest: true });
    await waitFor(() => outgoing(alice).digest !== undefined);
    assert.equal(outgoing(alice).hashedBytes, source.byteLength);

    await waitFor(() => incoming(bob)[0]?.digest !== undefined);
    assert.equal(incoming(bob)[0].digest, outgoing(alice).digest);

    assert.equal(bob.manager.request(incoming(bob)[0].id), true);
    await waitFor(() => bob.notices.some((notice) => notice.type === "received"));
    assert.deepEqual(new Uint8Array(await incoming(bob)[0].blob!.arrayBuffer()), source);
  });

  it("fails a file whose blocks are all valid but whose digest is not the one offered", async () => {
    bus = new FakeSignaling();
    const alice = bus.addPeer("peer-alice");
    const bob = bus.addPeer("peer-bob00");
    // The offer claims a digest of its own, as a sender lying over signaling
    // would; every block still arrives with a hash that matches its bytes.
    bus.transform = (payload) =>
      payload.type === "file-offer" && payload.digest
        ? { ...payload, digest: "f".repeat(64) }
        : payload;

    alice.manager.offerFiles([new File([randomBytes(BLOCK_BYTES + 9)], "lie.bin")], {
      digest: true,
    });
    await waitFor(() => incoming(bob)[0]?.digest !== undefined);
    assert.equal(bob.manager.request(incoming(bob)[0].id), true);

    await waitFor(() => failure(bob)?.code === "digest-mismatch");
    const item = incoming(bob)[0];
    assert.equal(item.status, "failed");
    assert.equal(item.blob, undefined);
    // Not worth resuming: the bytes are not the ones that were offered.
    assert.equal(item.resumableBytes, undefined);
  });

  it("keeps the first digest an offer arrives with", async () => {
    bus = new FakeSignaling();
    const alice = bus.addPeer("peer-alice");
    const bob = bus.addPeer("peer-bob00");
    alice.manager.offerFiles([new File([randomBytes(2048)], "once.bin")], { digest: true });
    await waitFor(() => incoming(bob)[0]?.digest !== undefined);
    const first = incoming(bob)[0].digest;

    const offer = incoming(bob)[0];
    bob.manager.handleSignal("peer-alice", {
      type: "file-offer",
      offerId: offer.offerId,
      name: offer.name,
      size: offer.size,
      mime: offer.mime,
      digest: "a".repeat(64),
    });
    assert.equal(incoming(bob)[0].digest, first);
  });

  it("offers without a digest unless asked, and v1 receivers ignore the field", async () => {
    bus = new FakeSignaling();
    const alice = bus.addPeer("peer-alice");
    const bob = bus.addPeer("peer-bob00", { capabilities: [] });
    const source = randomBytes(4096);
    alice.manager.offerFiles([new File([source], "plain.bin")]);
    await waitFor(() => incoming(bob).length === 1);
    assert.equal(outgoing(alice).digest, undefined);
    assert.equal(outgoing(alice).hashedBytes, undefined);

    alice.manager.offerFiles([new File([source], "hashed.bin")], { digest: true });
    await waitFor(() => outgoing(alice).digest !== undefined || incoming(bob).length === 2);
    await waitFor(() => incoming(bob).length === 2);
    const item = incoming(bob).find((candidate) => candidate.name === "hashed.bin")!;
    assert.equal(bob.manager.request(item.id), true);
    await waitFor(() => bob.notices.some((notice) => notice.type === "received"));
    assert.deepEqual(
      new Uint8Array(await incoming(bob).find((i) => i.name === "hashed.bin")!.blob!.arrayBuffer()),
      source,
    );
  });

  it("fails a corrupted block, and a retry delivers the file intact", async () => {
    bus = new FakeSignaling();
    bus.addPeer("peer-alice");
    bus.addPeer("peer-bob00");
    const source = randomBytes(MB + 77);
    bus.net.corruptNext = true;

    const { bob } = await offerAndRequest(source);
    await waitFor(() => failure(bob) !== undefined);
    assert.equal(failure(bob)?.code, "corrupt");
    assert.equal(incoming(bob)[0].resumableBytes, 0);

    assert.equal(bob.manager.request(incoming(bob)[0].id), true);
    await waitFor(() => bob.notices.some((notice) => notice.type === "received"));
    assert.deepEqual(new Uint8Array(await incoming(bob)[0].blob!.arrayBuffer()), source);
  });

  it("holds the sender within windowBytes of what the receiver has committed", async () => {
    const limits = { windowBytes: MB, chunkBytes: 64 * 1024 };
    bus = new FakeSignaling();
    const alice = bus.addPeer("peer-alice", { limits });
    const bob = bus.addPeer("peer-bob00", { limits });
    const source = randomBytes(5 * MB);

    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let written = 0;
    alice.manager.offerFiles([new File([source], "slow-disk.bin")]);
    await waitFor(() => incoming(bob).length === 1);
    bob.manager.request(incoming(bob)[0].id, {
      sink: {
        async write(chunk: Uint8Array<ArrayBuffer>) {
          // The first block lands; the rest of the disk is "busy" until released.
          if (written > 0) {
            await held;
          }
          written += chunk.byteLength;
        },
        close() {},
        abort() {},
      },
    });

    // The sender runs ahead by at most the window plus the block in flight.
    await waitFor(() => bus.net.deliveredBytes > 2 * MB);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.ok(
      bus.net.deliveredBytes <= 3 * MB + limits.chunkBytes,
      `sender ran ${bus.net.deliveredBytes} bytes ahead of a stuck sink`,
    );

    release();
    await waitFor(() => bob.notices.some((notice) => notice.type === "received"), 5000);
    assert.equal(written, source.byteLength);
  });

  it("falls back to buffer-only flow control when the other peer has no flow", async () => {
    bus = new FakeSignaling();
    bus.addPeer("peer-alice", { capabilities: ["blocks", "resume"] });
    bus.addPeer("peer-bob00");
    const source = randomBytes(2 * MB);

    const { bob } = await offerAndRequest(source, "no-flow.bin");
    await waitFor(() => bob.notices.some((notice) => notice.type === "received"));
    assert.deepEqual(new Uint8Array(await incoming(bob)[0].blob!.arrayBuffer()), source);
    assert.equal(
      bus.net.strings.filter((message) => message.includes('"t":"credit"')).length,
      0,
      "a peer without flow is never credited",
    );
  });

  it("pauses a download and resumes it from the block it reached", async () => {
    bus = new FakeSignaling();
    const alice = bus.addPeer("peer-alice");
    const bob = bus.addPeer("peer-bob00");
    const source = randomBytes(3 * MB);
    const written: Uint8Array<ArrayBuffer>[] = [];
    const sink = {
      write: (chunk: Uint8Array<ArrayBuffer>) => void written.push(chunk.slice()),
      close: () => {},
      abort: () => {},
    };

    alice.manager.offerFiles([new File([source], "pause.bin")]);
    await waitFor(() => incoming(bob).length === 1);
    const id = incoming(bob)[0].id;
    // Hold the wire part way through, so the pause lands mid-transfer.
    bus.net.pauseAfterBytes = MB + 64 * 1024;
    bob.manager.request(id, { sink });

    await waitFor(() => (incoming(bob)[0].bytes ?? 0) > MB);
    assert.equal(bob.manager.pause(id), true);
    await waitFor(() => incoming(bob)[0].status === "paused");
    const paused = incoming(bob)[0];
    assert.ok((paused.resumableBytes ?? 0) >= MB);
    assert.equal(paused.error, undefined, "pausing is not a failure");
    assert.equal(paused.errorCode, undefined);
    assert.equal(
      bob.notices.some((notice) => notice.type === "failed"),
      false,
      "pausing raises no failure notice",
    );

    const kept = paused.resumableBytes!;
    bus.net.setFlowing(true);
    assert.equal(bob.manager.resume(id), true);
    await waitFor(() => bob.notices.some((notice) => notice.type === "received"), 5000);
    assert.equal(incoming(bob)[0].status, "done");
    assert.deepEqual(new Uint8Array(await new Blob(written).arrayBuffer()), source);
    assert.ok(kept > 0 && kept < source.byteLength, "resumed part way, not from zero");
  });

  /** A ResumeProvider that keeps parts in memory, standing in for disk. */
  function memoryStore({ writeDelayMs = 0 }: { writeDelayMs?: number } = {}) {
    const files = new Map<string, Uint8Array<ArrayBuffer>[]>();
    const states = new Map<string, { verifiedBytes: number; blockHashes: string[] }>();
    const metas = new Map<string, StoredMeta>();
    const keys = new Map<string, ResumeKey>();
    /** Bytes handed to a sink but not yet "committed", as an open segment would be. */
    let uncommitted = 0;
    return {
      files,
      states,
      metas,
      hold(bytes: number) {
        uncommitted = bytes;
      },
      /** Cut a stored file down to a prefix, as an eviction or a half-finished
       * download would leave it. */
      truncate(digest: string, bytes: number) {
        const parts = files.get(digest) ?? [];
        const joined = new Uint8Array(bytes);
        let at = 0;
        for (const part of parts) {
          if (at >= bytes) {
            break;
          }
          const take = Math.min(part.byteLength, bytes - at);
          joined.set(part.subarray(0, take), at);
          at += take;
        }
        const state = states.get(digest)!;
        files.set(digest, [joined]);
        states.set(digest, {
          verifiedBytes: bytes,
          blockHashes: state.blockHashes.slice(0, Math.ceil(bytes / MB)),
        });
      },
      provider: {
        load: async (key: { digest: string }) => states.get(key.digest) ?? null,
        open: async (key: { digest: string }, state: { verifiedBytes: number }) => {
          const parts = files.get(key.digest) ?? [];
          // Drop anything past what was checkpointed, as reopening a file would.
          let kept = 0;
          const prefix: Uint8Array<ArrayBuffer>[] = [];
          for (const part of parts) {
            if (kept + part.byteLength > state.verifiedBytes) {
              break;
            }
            kept += part.byteLength;
            prefix.push(part);
          }
          files.set(key.digest, prefix);
          return {
            write: async (chunk: Uint8Array<ArrayBuffer>) => {
              if (writeDelayMs > 0) {
                await new Promise((resolve) => setTimeout(resolve, writeDelayMs));
              }
              prefix.push(chunk.slice());
            },
            close: () => new Blob(prefix as BlobPart[]),
            abort: () => {},
          };
        },
        checkpoint: (key: ResumeKey, state: ResumeState) => {
          const durable = Math.max(0, state.verifiedBytes - uncommitted);
          if (durable > 0) {
            keys.set(key.digest, key);
            metas.set(key.digest, {
              name: key.name,
              mime: key.mime ?? "",
              ...(key.path !== undefined && { path: key.path }),
              tag: "room",
              ts: Date.now(),
            });
            states.set(key.digest, {
              verifiedBytes: durable,
              blockHashes: state.blockHashes.slice(0, Math.ceil(durable / MB)),
            });
          }
        },
        // The whole file is on disk by the time this is called, so unlike a
        // checkpoint it is not clamped to what a closed segment holds.
        keep: (key: ResumeKey, state: ResumeState) => {
          keys.set(key.digest, key);
          metas.set(key.digest, {
            name: key.name,
            mime: key.mime ?? "",
            ...(key.path !== undefined && { path: key.path }),
            tag: "room",
            ts: Date.now(),
          });
          states.set(key.digest, { ...state, blockHashes: state.blockHashes.slice() });
        },
        list: async (): Promise<StoredFile[]> =>
          [...states].flatMap(([digest, state]) => {
            const meta = metas.get(digest);
            const key = keys.get(digest);
            return meta && key ? [{ key, state, meta }] : [];
          }),
        read: async (key: ResumeKey) => {
          const state = states.get(key.digest);
          const parts = files.get(key.digest);
          return state && parts
            ? new Blob(parts as BlobPart[]).slice(0, state.verifiedBytes)
            : null;
        },
        forget: (key: { digest: string }) => {
          states.delete(key.digest);
          files.delete(key.digest);
          metas.delete(key.digest);
          keys.delete(key.digest);
        },
      },
    };
  }

  it("keeps a received file and serves it after the original sender is gone", async () => {
    const store = memoryStore();
    bus = new FakeSignaling();
    const alice = bus.addPeer("peer-alice");
    // Off, so the file is offered by `seed` below rather than while arriving.
    const bob = bus.addPeer("peer-bob00", {
      resume: store.provider,
      keepReceived: true,
      seedWhileDownloading: false,
    });
    const source = randomBytes(2 * MB + 5);

    alice.manager.offerFiles([{ file: new File([source], "kept.bin"), path: "docs" }], {
      digest: true,
    });
    await waitFor(() => incoming(bob)[0]?.digest !== undefined);
    const digest = incoming(bob)[0].digest!;
    assert.equal(bob.manager.request(incoming(bob)[0].id), true);
    await waitFor(() => bob.notices.some((notice) => notice.type === "received"), 5000);

    // The copy stays: that is what makes bob able to seed it.
    assert.equal(store.states.get(digest)?.verifiedBytes, source.byteLength);
    assert.equal(store.metas.get(digest)?.name, "kept.bin");
    assert.equal(store.metas.get(digest)?.path, "docs");

    // The original sender goes away entirely.
    alice.manager.dispose();
    bus.peers.delete("peer-alice");

    const held = await store.provider.list();
    assert.equal(held.length, 1);
    const seeded = bob.manager.seed(held);
    assert.equal(seeded.length, 1);
    assert.equal(seeded[0].direction, "outgoing");
    assert.equal(seeded[0].seeded, true, "held rather than chosen to share");
    assert.equal(seeded[0].digest, digest);
    assert.equal(seeded[0].name, "kept.bin");
    assert.equal(seeded[0].path, "docs");
    assert.notEqual(seeded[0].offerId, incoming(bob)[0].offerId, "a fresh offer id");

    const carol = bus.addPeer("peer-carol");
    bob.manager.announce();
    await waitFor(() => incoming(carol)[0]?.digest === digest, 5000);
    assert.equal(carol.manager.request(incoming(carol)[0].id), true);
    await waitFor(() => carol.notices.some((notice) => notice.type === "received"), 5000);
    assert.deepEqual(new Uint8Array(await incoming(carol)[0].blob!.arrayBuffer()), source);
  });

  it("collapses two peers offering the same content into one item with two sources", async () => {
    const store = memoryStore();
    bus = new FakeSignaling();
    const alice = bus.addPeer("peer-alice");
    const bob = bus.addPeer("peer-bob00", {
      resume: store.provider,
      keepReceived: true,
    });
    const source = randomBytes(MB + 9);

    alice.manager.offerFiles([new File([source], "twice.bin")], { digest: true });
    await waitFor(() => incoming(bob)[0]?.digest !== undefined);
    const digest = incoming(bob)[0].digest!;
    bob.manager.request(incoming(bob)[0].id);
    await waitFor(() => bob.notices.some((notice) => notice.type === "received"), 5000);
    bob.manager.seed(await store.provider.list());

    // A late joiner hears the same file from both devices.
    const carol = bus.addPeer("peer-carol");
    alice.manager.announce();
    bob.manager.announce();
    await waitFor(() => (incoming(carol)[0]?.sources?.length ?? 0) === 2, 5000);

    assert.equal(incoming(carol).length, 1, "one row, not one per device");
    const item = incoming(carol)[0];
    assert.equal(item.digest, digest);
    assert.deepEqual(
      item.sources!.map((entry) => entry.peerId).sort(),
      ["peer-alice", "peer-bob00"],
    );
    assert.ok(item.sources!.every((entry) => entry.have === source.byteLength));
    assert.equal(item.peerId, item.sources![0].peerId, "the first source is the active one");

    // One device stops sharing: the row stays, with the other device behind it.
    const other = item.sources!.find((entry) => entry.peerId !== item.peerId)!;
    bus.peers
      .get(other.peerId)!
      .manager.revoke(
        bus.peers
          .get(other.peerId)!
          .items.find((candidate) => candidate.direction === "outgoing")!.id,
      );
    await waitFor(() => incoming(carol)[0]?.sources?.length === 1, 5000);
    assert.equal(incoming(carol)[0].status, "offered", "still downloadable");

    // The last one goes too: now there is nothing left to download from.
    const active = incoming(carol)[0].peerId;
    bus.peers
      .get(active)!
      .manager.revoke(
        bus.peers
          .get(active)!
          .items.find((candidate) => candidate.direction === "outgoing")!.id,
      );
    await waitFor(() => incoming(carol)[0]?.status === "revoked", 5000);
  });

  it("seeds again after a reload, from the store alone", async () => {
    const store = memoryStore();
    bus = new FakeSignaling();
    const alice = bus.addPeer("peer-alice");
    let bob = bus.addPeer("peer-bob00", {
      resume: store.provider,
      keepReceived: true,
      seedWhileDownloading: false,
    });
    const source = randomBytes(2 * MB + 77);

    alice.manager.offerFiles([new File([source], "reseed.bin")], { digest: true });
    await waitFor(() => incoming(bob)[0]?.digest !== undefined);
    const digest = incoming(bob)[0].digest!;
    bob.manager.request(incoming(bob)[0].id);
    await waitFor(() => bob.notices.some((notice) => notice.type === "received"), 5000);

    // The tab reloads and the sender is gone: the store is all that is left.
    bob.manager.dispose();
    bus.peers.delete("peer-bob00");
    alice.manager.dispose();
    bus.peers.delete("peer-alice");
    bob = bus.addPeer("peer-bob00", { resume: store.provider, keepReceived: true });

    const held = await store.provider.list();
    const seeded = bob.manager.seed(held);
    assert.equal(seeded.length, 1);
    assert.equal(seeded[0].digest, digest, "the digest survives the reload");

    const carol = bus.addPeer("peer-carol");
    bob.manager.announce();
    await waitFor(() => incoming(carol).length === 1, 5000);
    assert.equal(carol.manager.request(incoming(carol)[0].id), true);
    await waitFor(() => carol.notices.some((notice) => notice.type === "received"), 5000);
    const item = incoming(carol)[0];
    assert.equal(item.digest, digest, "and the receiver checks the file against it");
    assert.deepEqual(new Uint8Array(await item.blob!.arrayBuffer()), source);

    // Seeding twice from the same store is one offer, not two.
    assert.equal(bob.manager.seed(held).length, 0);
  });

  /** Two devices holding the same file, and nobody else. Returns both stores. */
  async function twoHolders(source: Uint8Array<ArrayBuffer>, name = "shared.bin") {
    const stores = [memoryStore(), memoryStore()];
    const alice = bus.addPeer("peer-alice");
    const holders = stores.map((store, index) =>
      bus.addPeer(`peer-hold${index}`, {
        resume: store.provider,
        keepReceived: true,
        seedWhileDownloading: false,
      }),
    );
    alice.manager.offerFiles([new File([source], name)], { digest: true });
    for (const holder of holders) {
      await waitFor(() => incoming(holder)[0]?.digest !== undefined);
      holder.manager.request(incoming(holder)[0].id);
    }
    for (const holder of holders) {
      await waitFor(
        () => holder.notices.some((notice) => notice.type === "received"),
        8000,
      );
    }
    const digest = incoming(holders[0])[0].digest!;
    alice.manager.dispose();
    bus.peers.delete("peer-alice");
    return { holders, stores, digest };
  }

  it("finishes the download at another peer when the active source dies", async () => {
    bus = new FakeSignaling();
    const source = randomBytes(4 * MB);
    const { holders, stores } = await twoHolders(source, "failover.bin");
    for (const [index, holder] of holders.entries()) {
      holder.manager.seed(await stores[index].provider.list());
    }

    const carol = bus.addPeer("peer-carol");
    carol.manager.announce();
    for (const holder of holders) {
      holder.manager.announce();
    }
    await waitFor(() => (incoming(carol)[0]?.sources?.length ?? 0) === 2, 5000);

    // The holders' own downloads already ran through this counter.
    bus.net.deliveredBytes = 0;
    bus.net.pauseAfterBytes = MB + 64 * 1024;
    assert.equal(carol.manager.request(incoming(carol)[0].id), true);
    await waitFor(() => incoming(carol)[0].bytes >= MB, 5000);
    const active = incoming(carol)[0].peerId;
    const reached = incoming(carol)[0].bytes;

    // The device it was pulling from goes away mid-transfer.
    bus.peers.get(active)!.manager.dispose();
    bus.net.setFlowing(true);

    await waitFor(() => carol.notices.some((notice) => notice.type === "received"), 8000);
    const item = incoming(carol)[0];
    assert.notEqual(item.peerId, active, "it carried on somewhere else");
    assert.deepEqual(new Uint8Array(await item.blob!.arrayBuffer()), source);
    assert.ok(reached > 0, "and it had already taken bytes from the first one");
    assert.equal(
      carol.notices.filter((notice) => notice.type === "failed").length,
      0,
      "a handoff is not a failure",
    );
  });

  it("serves the prefix it holds, says so, and the rest comes from elsewhere", async () => {
    bus = new FakeSignaling();
    const source = randomBytes(3 * MB);
    const { holders, stores, digest } = await twoHolders(source, "prefix.bin");
    const [partial, whole] = holders;

    // One of them keeps only two blocks of it.
    stores[0].truncate(digest, 2 * MB);
    const seeded = partial.manager.seed(await stores[0].provider.list());
    assert.equal(seeded.length, 1);
    assert.equal(seeded[0].have, 2 * MB, "a partial offer says how much it has");

    const carol = bus.addPeer("peer-carol");
    carol.manager.announce();
    partial.manager.announce();
    await waitFor(() => incoming(carol).length === 1, 5000);
    assert.equal(incoming(carol)[0].sources![0].have, 2 * MB);

    assert.equal(carol.manager.request(incoming(carol)[0].id), true);
    // Nobody else has it yet, so the handoff has nowhere to go — but the two
    // blocks that did arrive are kept.
    await waitFor(() => incoming(carol)[0].status === "failed", 8000);
    assert.equal(incoming(carol)[0].resumableBytes, 2 * MB);
    assert.ok(
      bus.net.strings.some((message) => message.includes('"t":"part"')),
      "the sender said it had run out rather than going quiet",
    );

    // Now a device with the whole file turns up.
    whole.manager.seed(await stores[1].provider.list());
    whole.manager.announce();
    await waitFor(() => (incoming(carol)[0].sources?.length ?? 0) === 2, 5000);
    assert.equal(carol.manager.resume(incoming(carol)[0].id), true);
    await waitFor(() => carol.notices.some((notice) => notice.type === "received"), 8000);
    const item = incoming(carol)[0];
    assert.equal(item.peerId, whole.id, "from the one that has the rest");
    assert.deepEqual(new Uint8Array(await item.blob!.arrayBuffer()), source);
  });

  it("hands over cleanly when a sender's have turns out to be a lie", async () => {
    bus = new FakeSignaling();
    const source = randomBytes(3 * MB);
    const { holders, stores, digest } = await twoHolders(source, "liar.bin");
    const [liar, honest] = holders;
    stores[0].truncate(digest, 2 * MB);

    // It claims the whole file: `have` is dropped on the way out.
    bus.transform = (payload) =>
      payload.type === "file-offer" && payload.have !== undefined
        ? { ...payload, have: undefined }
        : payload;

    liar.manager.seed(await stores[0].provider.list());
    const carol = bus.addPeer("peer-carol");
    carol.manager.announce();
    liar.manager.announce();
    await waitFor(() => incoming(carol).length === 1, 5000);
    assert.equal(incoming(carol)[0].sources![0].have, 3 * MB, "taken at its word");

    honest.manager.seed(await stores[1].provider.list());
    honest.manager.announce();
    await waitFor(() => (incoming(carol)[0].sources?.length ?? 0) === 2, 5000);

    assert.equal(carol.manager.request(incoming(carol)[0].id), true);
    await waitFor(() => carol.notices.some((notice) => notice.type === "received"), 8000);
    const item = incoming(carol)[0];
    assert.equal(item.peerId, honest.id);
    assert.deepEqual(new Uint8Array(await item.blob!.arrayBuffer()), source);
  });

  it("never sends a partial offer, or a part, to a peer that can't understand one", async () => {
    bus = new FakeSignaling();
    const source = randomBytes(3 * MB);
    const { holders, stores, digest } = await twoHolders(source, "locked.bin");
    const [partial] = holders;
    stores[0].truncate(digest, 2 * MB);
    partial.manager.seed(await stores[0].provider.list());

    // Everything but `partial`: exactly what a peer on the previous version
    // advertises.
    const older = bus.addPeer("peer-older0", {
      capabilities: ["blocks", "resume", "flow"],
    });
    const newer = bus.addPeer("peer-newer0");
    older.manager.announce();
    newer.manager.announce();
    partial.manager.announce();

    await waitFor(() => incoming(newer).length === 1, 5000);
    assert.equal(incoming(older).length, 0, "a prefix is not offered to it at all");
    assert.equal(
      bus.signals.some(
        (signal) => signal.to === "peer-older0" && signal.payload.type === "file-offer",
      ),
      false,
    );
    assert.equal(
      bus.net.strings.some((message) => message.includes('"t":"part"')),
      false,
      "and it is never sent one",
    );
  });

  it("offers what it has verified while the download is still arriving", async () => {
    const store = memoryStore();
    bus = new FakeSignaling();
    const alice = bus.addPeer("peer-alice");
    const bob = bus.addPeer("peer-bob00", { resume: store.provider, keepReceived: true });
    const carol = bus.addPeer("peer-carol");
    for (const peer of [alice, bob, carol]) {
      peer.manager.announce();
    }
    const source = randomBytes(4 * MB);

    alice.manager.offerFiles([new File([source], "early.bin")], { digest: true });
    await waitFor(() => incoming(bob)[0]?.digest !== undefined);
    const digest = incoming(bob)[0].digest!;
    bus.net.pauseAfterBytes = 2 * MB + 64 * 1024;
    bob.manager.request(incoming(bob)[0].id);

    // Two blocks in, bob is already passing the file on.
    await waitFor(
      () => bob.items.some((item) => item.direction === "outgoing" && (item.have ?? 0) >= MB),
      5000,
    );
    const seed = bob.items.find((item) => item.direction === "outgoing")!;
    assert.equal(seed.digest, digest);
    assert.equal(seed.seeded, true);
    assert.ok(seed.have! < source.byteLength);
    await waitFor(
      () =>
        incoming(carol)[0]?.sources?.some(
          (entry) => entry.peerId === bob.id && entry.have < source.byteLength,
        ) === true,
      5000,
    );
    assert.equal(incoming(carol).length, 1, "the same file, so one row with two sources");

    // Finished: the partial offer becomes a complete one.
    bus.net.setFlowing(true);
    await waitFor(() => bob.notices.some((notice) => notice.type === "received"), 8000);
    await waitFor(
      () =>
        incoming(carol)[0]?.sources?.find((entry) => entry.peerId === bob.id)?.have ===
        source.byteLength,
      5000,
    );
    assert.equal(
      bob.items.find((item) => item.direction === "outgoing")!.have,
      undefined,
      "no longer partial",
    );
  });

  it("keeps its uplink to itself with seedWhileDownloading off", async () => {
    const store = memoryStore();
    bus = new FakeSignaling();
    const alice = bus.addPeer("peer-alice");
    const bob = bus.addPeer("peer-bob00", {
      resume: store.provider,
      keepReceived: true,
      seedWhileDownloading: false,
    });
    const source = randomBytes(3 * MB);

    alice.manager.offerFiles([new File([source], "quiet.bin")], { digest: true });
    await waitFor(() => incoming(bob)[0]?.digest !== undefined);
    bob.manager.request(incoming(bob)[0].id);
    await waitFor(() => bob.notices.some((notice) => notice.type === "received"), 8000);
    assert.equal(
      bob.items.filter((item) => item.direction === "outgoing").length,
      0,
    );
  });

  it("doesn't list its own file when another device offers it back", async () => {
    const store = memoryStore();
    bus = new FakeSignaling();
    const alice = bus.addPeer("peer-alice");
    const bob = bus.addPeer("peer-bob00", { resume: store.provider, keepReceived: true });
    alice.manager.announce();
    bob.manager.announce();

    alice.manager.offerFiles([new File([randomBytes(MB + 1)], "mine.bin")], { digest: true });
    await waitFor(() => incoming(bob)[0]?.digest !== undefined);
    bob.manager.request(incoming(bob)[0].id);
    await waitFor(() => bob.notices.some((notice) => notice.type === "received"), 8000);
    bob.manager.seed(await store.provider.list());
    bob.manager.announce();
    await waitFor(
      () =>
        bus.signals.some(
          (signal) => signal.from === bob.id && signal.payload.type === "file-offer",
        ),
      5000,
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(incoming(alice).length, 0, "the file it is sharing is not also offered to it");
  });

  describe("swarm edge cases", () => {
    const outgoingOf = (peer: TestPeer) =>
      peer.items.filter((item) => item.direction === "outgoing");
    const partialOffers = (from: string, to?: string) =>
      bus.signals.filter(
        (signal) =>
          signal.from === from &&
          (to === undefined || signal.to === to) &&
          signal.payload.type === "file-offer" &&
          signal.payload.have !== undefined,
      );

    it("withdraws the partial offer of a cancelled download for good", async () => {
      const store = memoryStore({ writeDelayMs: 5 });
      bus = new FakeSignaling();
      const alice = bus.addPeer("peer-alice");
      const bob = bus.addPeer("peer-bob00", { resume: store.provider, keepReceived: true });
      alice.manager.offerFiles([new File([randomBytes(12 * MB)], "big.bin")], { digest: true });
      await waitFor(() => incoming(bob)[0]?.digest !== undefined);
      bob.manager.request(incoming(bob)[0].id);
      await waitFor(() => outgoingOf(bob).length === 1, 5000);
      await waitFor(() => incoming(bob)[0].bytes > 3 * MB, 5000);

      bob.manager.cancel(incoming(bob)[0].id);
      // Blocks already in flight land after the cancel; none may bring it back.
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.equal(incoming(bob)[0].status, "failed");
      assert.deepEqual(outgoingOf(bob), [], "nothing left offering an aborted download");
    });

    it("keeps a partial offer withdrawn once it is stopped, as the download goes on", async () => {
      const store = memoryStore({ writeDelayMs: 5 });
      bus = new FakeSignaling();
      const alice = bus.addPeer("peer-alice");
      const bob = bus.addPeer("peer-bob00", { resume: store.provider, keepReceived: true });
      alice.manager.offerFiles([new File([randomBytes(12 * MB)], "stop.bin")], { digest: true });
      await waitFor(() => incoming(bob)[0]?.digest !== undefined);
      bob.manager.request(incoming(bob)[0].id);
      await waitFor(() => outgoingOf(bob).length === 1, 5000);

      bob.manager.revoke(outgoingOf(bob)[0].id);
      await waitFor(() => bob.notices.some((notice) => notice.type === "received"), 10_000);
      assert.deepEqual(outgoingOf(bob), [], "not while it downloads, and not once it finishes");
      assert.equal(bob.manager.seed(await store.provider.list()).length, 0, "nor from the store");
    });

    it("passes on a small file as soon as it has it", async () => {
      const store = memoryStore();
      bus = new FakeSignaling();
      const alice = bus.addPeer("peer-alice");
      const bob = bus.addPeer("peer-bob00", { resume: store.provider, keepReceived: true });
      const source = randomBytes(500 * 1024);
      alice.manager.offerFiles([new File([source], "photo.jpg")], { digest: true });
      await waitFor(() => incoming(bob)[0]?.digest !== undefined);
      bob.manager.request(incoming(bob)[0].id);
      await waitFor(() => bob.notices.some((notice) => notice.type === "received"), 5000);

      // Smaller than a block, so there was never a prefix to offer.
      await waitFor(() => outgoingOf(bob).length === 1, 2000);
      alice.manager.dispose();
      bus.peers.delete("peer-alice");
      const carol = bus.addPeer("peer-carol");
      carol.manager.announce();
      await waitFor(() => incoming(carol).length === 1, 5000);
      carol.manager.request(incoming(carol)[0].id);
      await waitFor(() => carol.notices.some((notice) => notice.type === "received"), 5000);
      assert.deepEqual(new Uint8Array(await incoming(carol)[0].blob!.arrayBuffer()), source);
    });

    it("takes a source back when it returns under the same offer", async () => {
      const store = memoryStore();
      bus = new FakeSignaling();
      const alice = bus.addPeer("peer-alice");
      const bob = bus.addPeer("peer-bob00", { resume: store.provider, keepReceived: true });
      // Carol is here first, so her row is keyed by alice's offer.
      const carol = bus.addPeer("peer-carol");
      alice.manager.offerFiles([new File([randomBytes(2 * MB)], "blip.bin")], { digest: true });
      await waitFor(() => incoming(bob)[0]?.digest !== undefined);
      await waitFor(() => incoming(carol)[0]?.digest !== undefined);
      assert.equal(incoming(carol)[0].peerId, "peer-alice");
      bob.manager.request(incoming(bob)[0].id);
      await waitFor(() => bob.notices.some((notice) => notice.type === "received"), 5000);
      bob.manager.announce();
      await waitFor(() => (incoming(carol)[0]?.sources?.length ?? 0) === 2, 5000);

      // Alice's socket blips: she is reported gone, then re-announces.
      carol.manager.handleSignal("peer-alice", { type: "peer-left" });
      await waitFor(() => incoming(carol)[0].sources!.length === 1);
      alice.manager.announce();
      await waitFor(() => incoming(carol)[0].sources!.length === 2, 2000);

      // So bob leaving no longer takes the file away.
      carol.manager.handleSignal("peer-bob00", { type: "peer-left" });
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(incoming(carol)[0].status, "offered");
    });

    it("exchanges partial offers between devices whatever order they joined in", async () => {
      bus = new FakeSignaling();
      const stores = [memoryStore({ writeDelayMs: 20 }), memoryStore({ writeDelayMs: 20 })];
      const alice = bus.addPeer("peer-alice");
      alice.manager.announce();
      await new Promise((resolve) => setTimeout(resolve, 20));
      const bob = bus.addPeer("peer-bob00", { resume: stores[0].provider, keepReceived: true });
      bob.manager.announce();
      await new Promise((resolve) => setTimeout(resolve, 20));
      const carol = bus.addPeer("peer-carol", { resume: stores[1].provider, keepReceived: true });
      carol.manager.announce();
      await new Promise((resolve) => setTimeout(resolve, 20));

      alice.manager.offerFiles([new File([randomBytes(8 * MB)], "both.bin")], { digest: true });
      await waitFor(() => incoming(bob)[0]?.digest !== undefined && incoming(carol)[0]?.digest !== undefined);
      bob.manager.request(incoming(bob)[0].id);
      carol.manager.request(incoming(carol)[0].id);

      // Bob heard carol's hello; carol never heard bob's. Each must still
      // learn the other can take a prefix.
      await waitFor(() => partialOffers("peer-bob00", "peer-carol").length > 0, 5000);
      await waitFor(() => partialOffers("peer-carol", "peer-bob00").length > 0, 5000);
    });

    it("re-announces a growing prefix on a time floor, not every few megabytes", async () => {
      const store = memoryStore();
      bus = new FakeSignaling();
      const alice = bus.addPeer("peer-alice");
      const bob = bus.addPeer("peer-bob00", { resume: store.provider, keepReceived: true });
      const carol = bus.addPeer("peer-carol");
      for (const peer of [alice, bob, carol]) {
        peer.manager.announce();
      }
      alice.manager.offerFiles([new File([randomBytes(40 * MB)], "fast.bin")], { digest: true });
      await waitFor(() => incoming(bob)[0]?.digest !== undefined, 5000);
      const started = Date.now();
      bob.manager.request(incoming(bob)[0].id);
      await waitFor(() => bob.notices.some((notice) => notice.type === "received"), 20_000);
      const seconds = (Date.now() - started) / 1000;

      // One on creation, then at most one per five seconds: every signal to
      // every peer counts against the relay's rate limit.
      const sent = partialOffers("peer-bob00", "peer-carol").length;
      assert.ok(sent <= 1 + Math.floor(seconds / 5), `${sent} announces in ${seconds.toFixed(1)} s`);
    });

    it("reports what is written apart from what has merely arrived", async () => {
      const store = memoryStore({ writeDelayMs: 40 });
      bus = new FakeSignaling();
      const alice = bus.addPeer("peer-alice");
      const bob = bus.addPeer("peer-bob00", { resume: store.provider, keepReceived: true });
      alice.manager.offerFiles([new File([randomBytes(6 * MB)], "slow.bin")], { digest: true });
      await waitFor(() => incoming(bob)[0]?.digest !== undefined);
      bob.manager.request(incoming(bob)[0].id);

      // A slow disk: the wire runs ahead of it, up to the flow window.
      await waitFor(() => (incoming(bob)[0]?.verifiedBytes ?? 0) >= MB, 5000);
      const midway = incoming(bob)[0];
      assert.equal(midway.status, "transferring");
      assert.ok(midway.verifiedBytes! <= midway.bytes, "written never leads arrived");
      assert.equal(midway.verifiedBytes! % MB, 0, "a whole number of checked blocks");
      await waitFor(() => bob.notices.some((notice) => notice.type === "received"), 10_000);
      assert.equal(incoming(bob)[0].verifiedBytes, undefined, "not reported once it is done");
    });

    it("fails a download whose sink hands back fewer bytes than arrived", async () => {
      bus = new FakeSignaling();
      const alice = bus.addPeer("peer-alice");
      const bob = bus.addPeer("peer-bob00");
      const source = randomBytes(2 * MB + 5);
      alice.manager.offerFiles([new File([source], "short.bin")]);
      await waitFor(() => incoming(bob).length === 1);
      const kept: Uint8Array<ArrayBuffer>[] = [];
      bob.manager.request(incoming(bob)[0].id, {
        sink: {
          write: (chunk) => void kept.push(chunk.slice()),
          // A store that lost a part: whole on the way in, short on the way out.
          close: () => new Blob(kept.slice(1) as BlobPart[]),
          abort: () => {},
        },
      });
      await waitFor(() => failure(bob) !== undefined || bob.notices.some((n) => n.type === "received"), 5000);
      assert.equal(failure(bob)?.code, "write-error");
    });

    it("forgets what it stored of a file that turned out not to be the one offered", async () => {
      const store = memoryStore();
      bus = new FakeSignaling();
      const alice = bus.addPeer("peer-alice");
      const bob = bus.addPeer("peer-bob00", { resume: store.provider });
      const wrong = "a".repeat(64);
      bus.transform = (payload) =>
        payload.type === "file-offer" && payload.digest ? { ...payload, digest: wrong } : payload;
      alice.manager.offerFiles([new File([randomBytes(2 * MB)], "lie.bin")], { digest: true });
      await waitFor(() => incoming(bob)[0]?.digest === wrong);
      bob.manager.request(incoming(bob)[0].id);
      await waitFor(() => failure(bob) !== undefined, 5000);
      assert.equal(failure(bob)!.code, "digest-mismatch");
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(store.states.has(wrong), false, "a reload must not resume from it");
    });
  });

  it("keeps a row per peer when an offer carries no digest", async () => {
    bus = new FakeSignaling();
    const alice = bus.addPeer("peer-alice");
    const bob = bus.addPeer("peer-bob00");
    const carol = bus.addPeer("peer-carol");
    const source = randomBytes(4096);

    // Byte-for-byte the same file, but nothing on the wire says so: without a
    // digest there is no way to know, so they stay two offers.
    alice.manager.offerFiles([new File([source], "same.bin")]);
    bob.manager.offerFiles([new File([source], "same.bin")]);
    await waitFor(() => incoming(carol).length === 2);
    assert.deepEqual(
      incoming(carol).map((item) => item.sources?.length),
      [1, 1],
    );
  });

  it("promotes another source when the active one leaves", async () => {
    const store = memoryStore();
    bus = new FakeSignaling();
    const alice = bus.addPeer("peer-alice");
    const bob = bus.addPeer("peer-bob00", {
      resume: store.provider,
      keepReceived: true,
    });
    const source = randomBytes(MB + 1);

    alice.manager.offerFiles([new File([source], "handoff.bin")], { digest: true });
    await waitFor(() => incoming(bob)[0]?.digest !== undefined);
    bob.manager.request(incoming(bob)[0].id);
    await waitFor(() => bob.notices.some((notice) => notice.type === "received"), 5000);
    bob.manager.seed(await store.provider.list());

    const carol = bus.addPeer("peer-carol");
    alice.manager.announce();
    bob.manager.announce();
    await waitFor(() => (incoming(carol)[0]?.sources?.length ?? 0) === 2, 5000);
    const wasActive = incoming(carol)[0].peerId;

    carol.manager.handleSignal(wasActive, { type: "peer-left" });
    await waitFor(() => incoming(carol)[0]?.peerId !== wasActive, 5000);
    assert.equal(incoming(carol)[0].status, "offered");
    assert.equal(incoming(carol)[0].sources!.length, 1);

    assert.equal(carol.manager.request(incoming(carol)[0].id), true);
    await waitFor(() => carol.notices.some((notice) => notice.type === "received"), 5000);
    assert.deepEqual(new Uint8Array(await incoming(carol)[0].blob!.arrayBuffer()), source);
  });

  it("cancels cleanly when the store no longer has a file it is seeding", async () => {
    const store = memoryStore();
    bus = new FakeSignaling();
    const alice = bus.addPeer("peer-alice");
    const bob = bus.addPeer("peer-bob00", {
      resume: store.provider,
      keepReceived: true,
    });
    const source = randomBytes(MB + 3);

    alice.manager.offerFiles([new File([source], "evicted.bin")], { digest: true });
    await waitFor(() => incoming(bob)[0]?.digest !== undefined);
    bob.manager.request(incoming(bob)[0].id);
    await waitFor(() => bob.notices.some((notice) => notice.type === "received"), 5000);

    alice.manager.dispose();
    bus.peers.delete("peer-alice");
    bob.manager.seed(await store.provider.list());

    const carol = bus.addPeer("peer-carol");
    bob.manager.announce();
    await waitFor(() => incoming(carol).length === 1, 5000);
    // Evicted between the offer and the request: the download must end, not hang.
    store.files.clear();
    store.states.clear();
    assert.equal(carol.manager.request(incoming(carol)[0].id), true);
    await waitFor(() => failure(carol) !== undefined, 5000);
    assert.equal(failure(carol)!.code, "remote-canceled");
  });

  it("picks a download back up after a reload, from what the store had committed", async () => {
    const store = memoryStore();
    bus = new FakeSignaling();
    const alice = bus.addPeer("peer-alice");
    let bob = bus.addPeer("peer-bob00", { resume: store.provider });
    const source = randomBytes(4 * MB);

    alice.manager.offerFiles([new File([source], "reload.bin")], { digest: true });
    await waitFor(() => incoming(bob)[0]?.digest !== undefined);
    bus.net.pauseAfterBytes = 2 * MB + 64 * 1024;
    assert.equal(bob.manager.request(incoming(bob)[0].id), true);
    const digest = incoming(bob)[0].digest!;
    await waitFor(() => (store.states.get(digest)?.verifiedBytes ?? 0) >= MB);

    // The tab goes away mid-transfer: no dispose, no pause, nothing tidy.
    bob.manager.dispose();
    bus.peers.delete("peer-bob00");
    // Read the store only now: until the manager is gone, a second block can
    // land and checkpoint, which would leave any earlier reading stale.
    const committed = store.states.get(digest)!.verifiedBytes;
    bus.net.setFlowing(true);

    // A new page load, same store. The offer comes back with its digest.
    bob = bus.addPeer("peer-bob00", { resume: store.provider });
    alice.manager.announce();
    await waitFor(() => incoming(bob)[0]?.resumableBytes !== undefined, 5000);
    assert.equal(incoming(bob)[0].resumableBytes, committed);
    assert.ok(committed > 0 && committed < source.byteLength);

    assert.equal(bob.manager.request(incoming(bob)[0].id), true);
    await waitFor(() => bob.notices.some((notice) => notice.type === "received"), 5000);
    const item = incoming(bob)[0];
    assert.equal(item.status, "done");
    assert.deepEqual(new Uint8Array(await item.blob!.arrayBuffer()), source);
    assert.equal(store.states.has(item.digest!), false, "a finished file is forgotten");
  });

  it("refetches a segment the store never committed", async () => {
    const store = memoryStore();
    // A whole block arrives but stays in an open segment, so it isn't durable.
    store.hold(MB);
    bus = new FakeSignaling();
    const alice = bus.addPeer("peer-alice");
    let bob = bus.addPeer("peer-bob00", { resume: store.provider });
    const source = randomBytes(3 * MB);

    alice.manager.offerFiles([new File([source], "partial.bin")], { digest: true });
    await waitFor(() => incoming(bob)[0]?.digest !== undefined);
    bus.net.pauseAfterBytes = 2 * MB + 64 * 1024;
    bob.manager.request(incoming(bob)[0].id);
    await waitFor(() => (store.states.get(incoming(bob)[0].digest!)?.verifiedBytes ?? 0) > 0);
    assert.equal(
      store.states.get(incoming(bob)[0].digest!)!.verifiedBytes,
      MB,
      "only the committed segment counts",
    );

    bob.manager.dispose();
    bus.peers.delete("peer-bob00");
    bus.net.setFlowing(true);
    store.hold(0);
    bob = bus.addPeer("peer-bob00", { resume: store.provider });
    alice.manager.announce();
    await waitFor(() => incoming(bob)[0]?.resumableBytes === MB, 5000);
    assert.equal(bob.manager.request(incoming(bob)[0].id), true);
    await waitFor(() => bob.notices.some((notice) => notice.type === "received"), 5000);
    assert.deepEqual(new Uint8Array(await incoming(bob)[0].blob!.arrayBuffer()), source);
  });

  it("ignores stored progress for a file of a different size, and forgets on dismiss", async () => {
    const store = memoryStore();
    store.states.set("d".repeat(64), { verifiedBytes: 1024, blockHashes: [] });
    bus = new FakeSignaling();
    const alice = bus.addPeer("peer-alice");
    const bob = bus.addPeer("peer-bob00", { resume: store.provider });

    alice.manager.offerFiles([new File([randomBytes(2 * MB)], "other.bin")], { digest: true });
    await waitFor(() => incoming(bob)[0]?.digest !== undefined);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(incoming(bob)[0].resumableBytes, undefined, "a different digest is not resumed");

    bob.manager.request(incoming(bob)[0].id);
    await waitFor(() => bob.notices.some((notice) => notice.type === "received"), 5000);
    const digest = incoming(bob)[0].digest!;
    bob.manager.dismiss(incoming(bob)[0].id);
    assert.equal(store.states.has(digest), false);
  });

  it("refuses to pause a transfer with a v1 sender", async () => {
    bus = new FakeSignaling();
    const alice = bus.addPeer("peer-alice", { capabilities: [] });
    const bob = bus.addPeer("peer-bob00");
    alice.manager.offerFiles([new File([randomBytes(2 * MB)], "v1.bin")]);
    await waitFor(() => incoming(bob).length === 1);
    const id = incoming(bob)[0].id;
    bus.net.pauseAfterBytes = 64 * 1024;
    bob.manager.request(id);
    await waitFor(() => (incoming(bob)[0].bytes ?? 0) > 0);
    assert.equal(bob.manager.pause(id), false, "a v1 sender cannot resume, so it cannot pause");
    bus.net.setFlowing(true);
    await waitFor(() => bob.notices.some((notice) => notice.type === "received"));
  });

  it("resumes a stalled download from its last verified block, into the same sink", async () => {
    bus = new FakeSignaling();
    bus.addPeer("peer-alice", { limits: { stallMs: 100 } });
    bus.addPeer("peer-bob00", { limits: { stallMs: 100 } });
    const offsets: Array<number | undefined> = [];
    bus.transform = (payload) => {
      if (payload.type === "file-request") {
        offsets.push(payload.offset);
      }
      return payload;
    };
    const source = randomBytes(3 * MB + 999);
    const written: Uint8Array<ArrayBuffer>[] = [];
    let closes = 0;
    let aborts = 0;
    const sink = {
      write: (chunk: Uint8Array<ArrayBuffer>) => void written.push(chunk.slice()),
      close: () => void (closes += 1),
      abort: () => void (aborts += 1),
    };

    bus.net.pauseAfterBytes = 2 * MB + 4096;
    const [alice, bob] = [bus.peers.get("peer-alice")!, bus.peers.get("peer-bob00")!];
    alice.manager.offerFiles([new File([source], "big.bin")]);
    await waitFor(() => incoming(bob).length === 1);
    bob.manager.request(incoming(bob)[0].id, { sink });

    await waitFor(() => failure(bob) !== undefined);
    assert.equal(failure(bob)?.code, "stalled");
    assert.equal(incoming(bob)[0].resumableBytes, 2 * MB);
    assert.equal(aborts, 0);

    bus.net.setFlowing(true);
    // A new sink is ignored (and aborted) while the old one can resume.
    let ignoredAborted = false;
    bob.manager.request(incoming(bob)[0].id, {
      sink: { write() {}, close() {}, abort: () => void (ignoredAborted = true) },
    });
    await waitFor(() => incoming(bob)[0].status === "done", 5_000);

    assert.equal(ignoredAborted, true);
    assert.deepEqual(offsets, [undefined, 2 * MB]);
    assert.equal(closes, 1);
    assert.equal(aborts, 0);
    assert.deepEqual(new Uint8Array(await new Blob(written).arrayBuffer()), source);
    assert.equal(incoming(bob)[0].savedToSink, true);
  });

  for (const how of ["revoke", "peer-left"] as const) {
    it(`releases a resumable download when the offer ends by ${how}`, async () => {
      bus = new FakeSignaling();
      bus.addPeer("peer-alice", { limits: { stallMs: 100 } });
      bus.addPeer("peer-bob00", { limits: { stallMs: 100 } });
      bus.net.pauseAfterBytes = MB + 1;
      let aborted = false;

      const [alice, bob] = [bus.peers.get("peer-alice")!, bus.peers.get("peer-bob00")!];
      alice.manager.offerFiles([new File([randomBytes(2 * MB)], "a.bin")]);
      await waitFor(() => incoming(bob).length === 1);
      bob.manager.request(incoming(bob)[0].id, {
        sink: { write() {}, close() {}, abort: () => void (aborted = true) },
      });
      await waitFor(() => failure(bob) !== undefined);
      assert.equal(incoming(bob)[0].resumableBytes, MB);

      if (how === "revoke") {
        alice.manager.revoke(outgoing(alice).id);
      } else {
        bob.manager.handleSignal("peer-alice", { type: "peer-left" });
      }
      await waitFor(() => incoming(bob)[0]?.status === "revoked");
      await waitFor(() => aborted);
      assert.equal(incoming(bob)[0].resumableBytes, undefined);
    });
  }

  it("releases a resumable download when it is dismissed", async () => {
    bus = new FakeSignaling();
    bus.addPeer("peer-alice", { limits: { stallMs: 100 } });
    bus.addPeer("peer-bob00", { limits: { stallMs: 100 } });
    bus.net.pauseAfterBytes = MB + 1;
    let aborted = false;

    const [alice, bob] = [bus.peers.get("peer-alice")!, bus.peers.get("peer-bob00")!];
    alice.manager.offerFiles([new File([randomBytes(2 * MB)], "a.bin")]);
    await waitFor(() => incoming(bob).length === 1);
    bob.manager.request(incoming(bob)[0].id, {
      sink: { write() {}, close() {}, abort: () => void (aborted = true) },
    });
    await waitFor(() => failure(bob) !== undefined);
    assert.equal(incoming(bob)[0].resumableBytes, MB);

    bob.manager.dismiss(incoming(bob)[0].id);
    await waitFor(() => aborted);
  });

  it("asks for ICE servers per connection, so TURN credentials can be refreshed", async () => {
    const seen: RTCConfiguration[] = [];
    let generation = 0;

    bus = new FakeSignaling();
    bus.addPeer("peer-alice");
    bus.addPeer("peer-bob00", {
      // A TURN credential that changes between transfers, as a short-lived
      // one does. A fixed array would be read once and go stale.
      iceServers: () => [{ urls: "turn:example.test", username: `user-${++generation}` }],
      onPeerConfig: (config) => seen.push(config),
    });

    const [alice, bob] = [bus.peers.get("peer-alice")!, bus.peers.get("peer-bob00")!];
    assert.equal(seen.length, 0, "nothing is dialed before a transfer starts");

    for (const name of ["one.bin", "two.bin"]) {
      alice.manager.offerFiles([new File([randomBytes(512)], name)]);
    }
    await waitFor(() => incoming(bob).length === 2);
    for (const item of incoming(bob)) {
      bob.manager.request(item.id);
    }
    await waitFor(() => seen.length === 2, 5_000);

    assert.deepEqual(
      seen.map((config) => (config.iceServers as RTCIceServer[])[0].username),
      ["user-1", "user-2"],
      "each connection should get the credentials current at the time",
    );
  });

  it("offers a File from another realm, which fails instanceof", async () => {
    bus = new FakeSignaling();
    bus.addPeer("peer-alice");
    bus.addPeer("peer-bob00");
    const [alice, bob] = [bus.peers.get("peer-alice")!, bus.peers.get("peer-bob00")!];
    const source = randomBytes(2048);

    // A File-like object: what a polyfill, an iframe, or a worker hands over.
    // `instanceof File` is false for it, but it is still a file to offer.
    const real = new File([source], "foreign.bin", { type: "application/octet-stream" });
    const foreign = {
      name: real.name,
      size: real.size,
      type: real.type,
      lastModified: real.lastModified,
      slice: real.slice.bind(real),
      arrayBuffer: real.arrayBuffer.bind(real),
      stream: real.stream.bind(real),
    } as unknown as File;
    assert.equal(foreign instanceof File, false, "the premise of this test");

    const { offered, rejected } = alice.manager.offerFiles([foreign]);
    assert.equal(rejected.length, 0);
    assert.equal(offered, 1);

    await waitFor(() => incoming(bob).length === 1);
    assert.equal(incoming(bob)[0].name, "foreign.bin");
    assert.equal(bob.manager.request(incoming(bob)[0].id), true);
    await waitFor(() => incoming(bob)[0].status === "done", 5_000);
    assert.deepEqual(new Uint8Array(await incoming(bob)[0].blob!.arrayBuffer()), source);
  });

  it("reads current items back without waiting for the next change", async () => {
    bus = new FakeSignaling();
    bus.addPeer("peer-alice");
    bus.addPeer("peer-bob00");
    const [alice, bob] = [bus.peers.get("peer-alice")!, bus.peers.get("peer-bob00")!];

    assert.deepEqual(alice.manager.getItems(), []);
    alice.manager.offerFiles([new File([randomBytes(1024)], "read.bin")]);

    const items = alice.manager.getItems();
    assert.equal(items.length, 1);
    assert.equal(items[0].name, "read.bin");
    assert.deepEqual(alice.manager.getItem(items[0].id), items[0]);
    assert.equal(alice.manager.getItem("nope"), undefined);

    // Copies, so a consumer cannot reach in and change the manager's state.
    items[0].name = "mutated.bin";
    assert.equal(alice.manager.getItem(items[0].id)!.name, "read.bin");

    await waitFor(() => incoming(bob).length === 1);
    assert.equal(bob.manager.getItems()[0].direction, "incoming");
  });

  it("reports per-device progress on an outgoing file, and clears it when done", async () => {
    // A window well under the file size, so a blocked receiver forces the
    // sender to stop with far more sent than credited — which is what makes
    // the two numbers tell each other apart.
    const limits = { windowBytes: 2 * MB };
    bus = new FakeSignaling();
    bus.addPeer("peer-alice", { limits });
    bus.addPeer("peer-bob00", { limits });
    const source = randomBytes(6 * MB);

    // Hold the receiver's disk rather than the network: credits travel over
    // the same link, so pausing the link would freeze the very messages that
    // move `bytes` in flow mode.
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let written = 0;

    const [alice, bob] = [bus.peers.get("peer-alice")!, bus.peers.get("peer-bob00")!];
    alice.manager.offerFiles([new File([source], "big.bin")]);
    await waitFor(() => incoming(bob).length === 1);
    bob.manager.request(incoming(bob)[0].id, {
      sink: {
        async write(chunk: Uint8Array<ArrayBuffer>) {
          // The first block commits and is credited; the disk is busy after.
          if (written > 0) {
            await held;
          }
          written += chunk.byteLength;
        },
        async close() {
          return undefined;
        },
        abort() {},
      },
    });

    await waitFor(() => (outgoing(alice).outgoingTransfers?.[0]?.bytes ?? 0) > 0, 5_000);
    const sending = outgoing(alice).outgoingTransfers![0];
    assert.equal(sending.peerId, "peer-bob00");
    // Both peers negotiated flow, so the number is what the receiver committed
    // rather than what the sender handed to the channel.
    assert.equal(sending.committed, true);
    // The point of crediting: the sender reports what the receiver has
    // committed, not what it pushed into the channel. The sink is blocked
    // after the first block, so exactly one block is credited while the
    // sender has run a whole window further ahead.
    assert.equal(sending.bytes, BLOCK_BYTES, "should report the one committed block");
    assert.ok(sending.bytes < source.byteLength, "the sender is not finished");

    release();
    await waitFor(() => outgoing(alice).completedTransfers === 1, 5_000);
    // Nobody is pulling any more, so there is nothing to report.
    assert.deepEqual(outgoing(alice).outgoingTransfers, []);
  });

  it("falls back to sent bytes for an outgoing transfer without flow", async () => {
    bus = new FakeSignaling();
    bus.addPeer("peer-alice");
    // A receiver with no capabilities credits nothing, so the sender can only
    // report what it has handed to the channel.
    bus.addPeer("peer-bob00", { capabilities: [] });
    bus.net.pauseAfterBytes = MB + 1;

    const [alice, bob] = [bus.peers.get("peer-alice")!, bus.peers.get("peer-bob00")!];
    alice.manager.offerFiles([new File([randomBytes(3 * MB)], "a.bin")]);
    await waitFor(() => incoming(bob).length === 1);
    bob.manager.request(incoming(bob)[0].id);

    await waitFor(() => (outgoing(alice).outgoingTransfers?.[0]?.bytes ?? 0) > 0);
    assert.equal(outgoing(alice).outgoingTransfers![0].committed, false);

    bus.net.setFlowing(true);
    await waitFor(() => incoming(bob)[0].status === "done", 5_000);
  });

  it("tracks two devices pulling one file independently", async () => {
    bus = new FakeSignaling();
    bus.addPeer("peer-alice");
    bus.addPeer("peer-bob00");
    bus.addPeer("peer-carol");
    // Nothing needs to move: a device that has asked for the file counts as
    // pulling it from the moment the transfer opens.
    bus.net.setFlowing(false);

    const [alice, bob, carol] = [
      bus.peers.get("peer-alice")!,
      bus.peers.get("peer-bob00")!,
      bus.peers.get("peer-carol")!,
    ];
    alice.manager.offerFiles([new File([randomBytes(2 * MB)], "shared.bin")]);
    await waitFor(() => incoming(bob).length === 1 && incoming(carol).length === 1);
    bob.manager.request(incoming(bob)[0].id);
    carol.manager.request(incoming(carol)[0].id);

    await waitFor(() => (outgoing(alice).outgoingTransfers?.length ?? 0) === 2);
    const peers = outgoing(alice)
      .outgoingTransfers!.map((entry) => entry.peerId)
      .sort();
    assert.deepEqual(peers, ["peer-bob00", "peer-carol"]);
    assert.equal(outgoing(alice).activeTransfers, 2);
  });

  it("pauses and resumes a download through destructured methods", async () => {
    bus = new FakeSignaling();
    bus.addPeer("peer-alice");
    bus.addPeer("peer-bob00");
    const source = randomBytes(3 * MB);
    bus.net.pauseAfterBytes = MB + 1;

    const [alice, bob] = [bus.peers.get("peer-alice")!, bus.peers.get("peer-bob00")!];
    // The manager is a returned object literal, and pulling methods off it is
    // the idiomatic way to use one. Every method has to work detached from it.
    const { request, pause, resume } = bob.manager;

    alice.manager.offerFiles([new File([source], "big.bin")]);
    await waitFor(() => incoming(bob).length === 1);
    assert.equal(request(incoming(bob)[0].id), true);

    await waitFor(() => (incoming(bob)[0].bytes ?? 0) >= MB);
    assert.equal(pause(incoming(bob)[0].id), true);
    await waitFor(() => incoming(bob)[0].status === "paused");
    // A pause is not a failure: the item keeps its bytes and carries no error.
    assert.equal(incoming(bob)[0].error, undefined);
    const held = incoming(bob)[0].resumableBytes ?? 0;
    assert.ok(held >= MB, `expected the verified prefix to be kept, got ${held}`);

    bus.net.setFlowing(true);
    assert.equal(resume(incoming(bob)[0].id), true);
    await waitFor(() => incoming(bob)[0].status === "done", 5_000);
    assert.deepEqual(new Uint8Array(await incoming(bob)[0].blob!.arrayBuffer()), source);
  });
});

describe("capability announcements", () => {
  function hellos(from: string) {
    return bus.signals.filter(
      (signal) => signal.from === from && signal.payload.type === "hello",
    );
  }

  it("says what it supports when it announces, and a v1 peer says nothing", async () => {
    bus = new FakeSignaling();
    const modern = bus.addPeer("peer-alice");
    const old = bus.addPeer("peer-bob00", { capabilities: [] });

    modern.manager.announce();
    old.manager.announce();
    await waitFor(() => hellos("peer-alice").length + hellos("peer-bob00").length === 2);

    const [hello] = hellos("peer-alice");
    assert.deepEqual(
      (hello.payload as { caps?: string[] }).caps,
      ["blocks", "resume", "flow", "partial", "range"],
    );
    assert.equal(
      "caps" in (hellos("peer-bob00")[0].payload as object),
      false,
      "a v1 peer announces exactly as it always did",
    );
  });
});

describe("protocol v1 compatibility", () => {
  // `capabilities: []` is exactly what a 0.1.0 peer looks like on the wire:
  // no `caps`, so no block hashes, no offsets and no credits.
  for (const v1 of ["sender", "receiver"] as const) {
    it(`transfers between a v1 ${v1} and a peer with every capability`, async () => {
      bus = new FakeSignaling();
      bus.addPeer("peer-alice", v1 === "sender" ? { capabilities: [] } : {});
      bus.addPeer("peer-bob00", v1 === "receiver" ? { capabilities: [] } : {});
      const source = randomBytes(2 * BLOCK_BYTES + 11);

      // The digest and the batch are fields a v1 peer never sends and drops.
      const [alice, bob] = [bus.peers.get("peer-alice")!, bus.peers.get("peer-bob00")!];
      alice.manager.offerFiles([{ file: new File([source], "a.bin"), path: "docs" }], {
        batch: true,
        digest: true,
      });
      await waitFor(() => incoming(bob).length === 1);
      assert.equal(bob.manager.request(incoming(bob)[0].id), true);
      await waitFor(() => incoming(bob)[0].status === "done", 5_000);

      assert.deepEqual(new Uint8Array(await incoming(bob)[0].blob!.arrayBuffer()), source);
      // Neither side negotiated blocks, so nothing resumable is kept.
      assert.equal(incoming(bob)[0].resumableBytes, undefined);
      assert.equal(bus.net.strings.some((message) => message.includes('"t":"block"')), false);
      assert.equal(bus.net.strings.some((message) => message.includes('"t":"credit"')), false);
      assert.equal(bob.manager.pause(incoming(bob)[0].id), false);
    });
  }
});

describe("sanitizeFileName", () => {
  it("replaces separators and control characters", () => {
    assert.equal(sanitizeFileName("../etc/passwd"), ".._etc_passwd");
    assert.equal(sanitizeFileName("a\\b\u0000c"), "a_b_c_");
    assert.equal(sanitizeFileName("   "), "file");
    assert.equal(sanitizeFileName("résumé 📄.pdf"), "résumé 📄.pdf");
  });
});

describe("sanitizeRelativePath", () => {
  it("normalizes separators and rejects paths that climb out", () => {
    assert.equal(sanitizeRelativePath("photos/2024"), "photos/2024");
    assert.equal(sanitizeRelativePath("/photos//./2024/"), "photos/2024");
    assert.equal(sanitizeRelativePath("win\\dir"), "win/dir");
    assert.equal(sanitizeRelativePath("a/../../etc"), undefined);
    assert.equal(sanitizeRelativePath("./"), undefined);
    assert.equal(sanitizeRelativePath(Array(33).fill("d").join("/")), undefined);
  });
});
