import {
  createFileTransferManager,
  parseFileSignal,
  type FileItem,
  type FileSignal,
  type FileTransferManager,
  type FileTransferOptions,
  type PeerId,
  type TransferNotice,
} from "../src/index.ts";

/**
 * In-memory stand-ins for RTCPeerConnection and RTCDataChannel, just faithful
 * enough for the manager: an offer/answer handshake, ordered delivery, and a
 * `bufferedAmount` that only drains when the network is flowing.
 */
export class FakeNetwork {
  flowing = true;
  maxBuffered = 0;
  lowEvents = 0;
  /** Flip a byte in the next binary message sent. */
  corruptNext = false;
  /** Stop flowing once this many binary bytes have been delivered. */
  pauseAfterBytes: number | null = null;
  deliveredBytes = 0;
  /** Every string message sent over a data channel, in order. */
  readonly strings: string[] = [];
  readonly pcs: FakePeerConnection[] = [];
  readonly offers = new Map<string, FakePeerConnection>();

  setFlowing(flowing: boolean) {
    this.flowing = flowing;
    if (flowing) {
      for (const pc of this.pcs) {
        pc.channel?.scheduleFlush();
      }
    }
  }
}

export class FakeDataChannel extends EventTarget {
  readyState: RTCDataChannelState = "connecting";
  binaryType = "blob";
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  /** Holds this channel's sends back, as a slow link would, while the rest flow. */
  held = false;
  remote: FakeDataChannel | null = null;
  readonly net: FakeNetwork;
  private queue: Array<ArrayBuffer | string> = [];
  private flushScheduled = false;

  constructor(net: FakeNetwork) {
    super();
    this.net = net;
  }

  send(data: ArrayBuffer | string) {
    if (this.readyState !== "open") {
      throw new Error("InvalidStateError");
    }
    const copy = typeof data === "string" ? data : data.slice(0);
    if (typeof copy === "string") {
      this.net.strings.push(copy);
    } else if (this.net.corruptNext) {
      this.net.corruptNext = false;
      new Uint8Array(copy)[0] ^= 0xff;
    }
    this.queue.push(copy);
    this.bufferedAmount += typeof copy === "string" ? copy.length : copy.byteLength;
    this.net.maxBuffered = Math.max(this.net.maxBuffered, this.bufferedAmount);
    this.scheduleFlush();
  }

  scheduleFlush() {
    if (this.flushScheduled) {
      return;
    }
    this.flushScheduled = true;
    setTimeout(() => {
      this.flushScheduled = false;
      this.flush();
    }, 0);
  }

  private flush() {
    if (!this.net.flowing || this.held || this.readyState !== "open") {
      return;
    }
    const wasAbove = this.bufferedAmount > this.bufferedAmountLowThreshold;
    const batch = this.queue;
    this.queue = [];
    this.bufferedAmount = 0;
    for (const [index, data] of batch.entries()) {
      if (this.remote?.readyState === "open") {
        this.remote.dispatchEvent(new MessageEvent("message", { data }));
      }
      if (typeof data !== "string") {
        this.net.deliveredBytes += data.byteLength;
        const pauseAt = this.net.pauseAfterBytes;
        if (pauseAt !== null && this.net.deliveredBytes >= pauseAt) {
          this.net.pauseAfterBytes = null;
          this.net.flowing = false;
          this.queue = batch.slice(index + 1).concat(this.queue);
          this.bufferedAmount = this.queue.reduce(
            (total, item) =>
              total + (typeof item === "string" ? item.length : item.byteLength),
            0,
          );
          return;
        }
      }
    }
    if (wasAbove) {
      this.net.lowEvents += 1;
      this.dispatchEvent(new Event("bufferedamountlow"));
    }
  }

  open() {
    this.readyState = "open";
    this.dispatchEvent(new Event("open"));
  }

  close() {
    if (this.readyState === "closed") {
      return;
    }
    this.readyState = "closed";
    this.dispatchEvent(new Event("close"));
    const remote = this.remote;
    // Real close propagation is asynchronous; let queued signals land first.
    setTimeout(() => remote?.close(), 10);
  }
}

let nextSdp = 0;

export class FakePeerConnection extends EventTarget {
  connectionState: RTCPeerConnectionState = "new";
  remoteDescription: RTCSessionDescriptionInit | null = null;
  localDescription: RTCSessionDescriptionInit | null = null;
  sctp = null;
  channel: FakeDataChannel | null = null;
  peer: FakePeerConnection | null = null;
  readonly net: FakeNetwork;

  constructor(net: FakeNetwork) {
    super();
    this.net = net;
    net.pcs.push(this);
  }

  createDataChannel() {
    this.channel = new FakeDataChannel(this.net);
    return this.channel;
  }

  /** Every `createOffer` on this connection, so a restart offer can be told apart. */
  readonly offerOptions: RTCOfferOptions[] = [];

  async createOffer(options: RTCOfferOptions = {}) {
    this.offerOptions.push(options);
    return { type: "offer" as const, sdp: `fake-sdp-${nextSdp++}` };
  }

  async createAnswer() {
    return { type: "answer" as const, sdp: `fake-sdp-${nextSdp++}` };
  }

  async setLocalDescription(description: RTCSessionDescriptionInit) {
    this.localDescription = description;
    if (description.type === "offer" && description.sdp) {
      this.net.offers.set(description.sdp, this);
    }
    const candidate = { candidate: "candidate:fake", sdpMid: "0", sdpMLineIndex: 0 };
    setTimeout(() => {
      this.dispatchEvent(
        Object.assign(new Event("icecandidate"), {
          candidate: { toJSON: () => candidate },
        }),
      );
    }, 0);
  }

  async setRemoteDescription(description: RTCSessionDescriptionInit) {
    this.remoteDescription = description;
    if (description.type === "offer") {
      this.peer = this.net.offers.get(description.sdp ?? "") ?? null;
      if (this.peer) {
        this.peer.peer = this;
      }
      return;
    }
    // Answer applied on the offering side: connect the channels.
    const sender = this.channel;
    const receiverPc = this.peer;
    if (!sender || !receiverPc) {
      return;
    }
    const receiver = new FakeDataChannel(this.net);
    receiver.remote = sender;
    sender.remote = receiver;
    receiverPc.channel = receiver;
    setTimeout(() => {
      receiverPc.dispatchEvent(Object.assign(new Event("datachannel"), { channel: receiver }));
      receiver.open();
      sender.open();
    }, 0);
  }

  async addIceCandidate() {}

  close() {
    this.channel?.close();
  }

  failConnection() {
    this.connectionState = "failed";
    this.dispatchEvent(new Event("connectionstatechange"));
  }

  /** What a successful ICE restart looks like from the manager's side. */
  recoverConnection() {
    this.connectionState = "connected";
    this.dispatchEvent(new Event("connectionstatechange"));
  }
}

type PeerOptions = Partial<
  Pick<
    FileTransferOptions,
    | "limits"
    | "createId"
    | "iceServers"
    | "capabilities"
    | "resume"
    | "keepReceived"
    | "seedWhileDownloading"
  >
> & {
  /** Called with the config of every peer connection this peer opens. */
  onPeerConfig?: (config: RTCConfiguration) => void;
};

export type TestPeer = {
  id: PeerId;
  manager: FileTransferManager;
  items: FileItem[];
  notices: TransferNotice[];
  pcs: () => FakePeerConnection[];
};

/**
 * A signaling bus between peers. Every signal is JSON round-tripped and run
 * through `parseFileSignal`, so the manager's own output is checked against
 * the validator on every test.
 */
export class FakeSignaling {
  readonly net = new FakeNetwork();
  readonly peers = new Map<PeerId, TestPeer>();
  /** Every signal sent, as it went over the wire. */
  readonly signals: Array<{ from: PeerId; to?: PeerId; payload: FileSignal }> = [];
  connected = true;
  transform: (payload: FileSignal) => FileSignal = (payload) => payload;
  private owners = new Map<FakePeerConnection, PeerId>();

  addPeer(id: PeerId, { onPeerConfig, ...options }: PeerOptions = {}): TestPeer {
    const peer: TestPeer = {
      id,
      items: [],
      notices: [],
      pcs: () => [...this.owners].filter(([, owner]) => owner === id).map(([pc]) => pc),
      manager: null as unknown as FileTransferManager,
    };
    peer.manager = createFileTransferManager({
      peerId: id,
      ...options,
      sendSignal: (payload, to) => this.send(id, payload, to),
      onItemsChange: (items) => {
        peer.items = items;
      },
      onNotice: (notice) => {
        peer.notices.push(notice);
      },
      createPeerConnection: (config) => {
        onPeerConfig?.(config);
        const pc = new FakePeerConnection(this.net);
        this.owners.set(pc, id);
        return pc as unknown as RTCPeerConnection;
      },
    });
    this.peers.set(id, peer);
    return peer;
  }

  private send(from: PeerId, payload: FileSignal, to?: PeerId) {
    if (!this.connected) {
      return false;
    }
    const wire = JSON.stringify(this.transform(payload));
    this.signals.push({ from, to, payload: JSON.parse(wire) as FileSignal });
    setTimeout(() => {
      const parsed = parseFileSignal(JSON.parse(wire));
      if (!parsed) {
        throw new Error(`parseFileSignal rejected the manager's own signal: ${wire}`);
      }
      for (const peer of this.peers.values()) {
        if (peer.id !== from && (to === undefined || to === peer.id)) {
          peer.manager.handleSignal(from, parsed);
        }
      }
    }, 0);
    return true;
  }

  dispose() {
    for (const peer of this.peers.values()) {
      peer.manager.dispose();
    }
  }
}

export async function waitFor(check: () => boolean, timeoutMs = 2_000) {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error("waitFor timed out");
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

export function randomBytes(size: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(size);
  for (let i = 0; i < size; i += 1) {
    bytes[i] = (i * 31 + 7) % 251;
  }
  return bytes;
}
