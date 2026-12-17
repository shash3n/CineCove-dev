import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RangePeer } from "./peer";
import type { RangeTransport } from "./peer";

class FakeConnection {
  connectionState = "new";
  iceConnectionState = "new";
  signalingState = "stable";
  iceGatheringState = "complete";
  localDescription = {
    sdp: "a=candidate:1 1 udp 1 secret-address 1234 typ host\r\na=candidate:2 1 udp 1 private-address 5678 typ srflx\r\n",
  };
  remoteDescription: { sdp: string } | null = null;
  setLocalDescription = vi.fn(async () => {});
  addIceCandidate = vi.fn(async (_candidate?: RTCIceCandidateInit) => {});
  onicecandidate?: (event: {
    candidate: { toJSON: () => RTCIceCandidateInit } | null;
  }) => void;
  onconnectionstatechange?: () => void;
  ondatachannel?: (event: { channel: RTCDataChannel }) => void;
  close = vi.fn(() => {
    this.connectionState = "closed";
  });
  change(state: string) {
    this.connectionState = state;
    this.onconnectionstatechange?.();
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("RTCPeerConnection", FakeConnection);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function setup() {
  const state = vi.fn();
  const peer = new RangePeer(undefined, [], vi.fn(), state);
  return { peer, pc: peer.pc as unknown as FakeConnection, state };
}

it("transfers a bounded selected title only on the peer source protocol", () => {
  const transport: RangeTransport = {
    pc: undefined,
    readyState: "open",
    bufferedAmount: 0,
    send: vi.fn(),
    close: vi.fn(),
  };
  const host = new RangePeer(
    { size: 12, type: "video/mp4" } as File,
    [],
    vi.fn(),
    vi.fn(),
    "all",
    transport,
    "Shared film",
  );
  transport.onOpen!();
  expect(transport.send).toHaveBeenCalledWith(
    JSON.stringify({
      type: "SOURCE",
      size: 12,
      mime: "video/mp4",
      title: "Shared film",
    }),
  );
  host.close();
  const guestTransport: RangeTransport = {
    pc: undefined,
    readyState: "open",
    bufferedAmount: 0,
    send: vi.fn(),
    close: vi.fn(),
  };
  const source = vi.fn();
  const guest = new RangePeer(
    undefined,
    [],
    source,
    vi.fn(),
    "all",
    guestTransport,
  );
  guestTransport.onMessage!(
    JSON.stringify({
      type: "SOURCE",
      size: 12,
      mime: "video/mp4",
      title: "Shared film",
    }),
  );
  expect(source).toHaveBeenCalledWith({
    size: 12,
    mime: "video/mp4",
    title: "Shared film",
  });
  guest.close();
  const invalid = new RangePeer(
    undefined,
    [],
    vi.fn(),
    vi.fn(),
    "all",
    guestTransport,
  );
  guestTransport.onMessage!(
    JSON.stringify({
      type: "SOURCE",
      size: 12,
      mime: "video/mp4",
      title: "x".repeat(257),
    }),
  );
  expect(invalid.lastError).toContain("Invalid source");
});

it("retains structured channel failure details before closing without leaking messages", () => {
  const { peer, pc } = setup();
  pc.change("connected");
  const channel = {
    readyState: "open",
    bufferedAmount: 16384,
    close: vi.fn(),
    onerror: undefined,
  } as unknown as RTCDataChannel;
  pc.ondatachannel?.({ channel });
  channel.onerror?.call(channel, {
    error: {
      errorDetail: "sctp-failure",
      sctpCauseCode: 12,
      message: "secret-address",
      receivedAlert: null,
      sentAlert: null,
    },
  } as RTCErrorEvent);
  expect(peer.diagnostics().channelFailure).toMatchObject({
    errorDetail: "sctp-failure",
    sctpCauseCode: 12,
    connectionState: "connected",
    dataChannelState: "open",
    bufferedAmount: 16384,
  });
  expect(pc.close).toHaveBeenCalledOnce();
  expect(JSON.stringify(peer.diagnostics())).not.toContain("secret-address");
});

it("preserves a connection through a temporary network interruption", () => {
  const { pc, state } = setup();
  pc.change("disconnected");
  vi.advanceTimersByTime(10000);
  expect(pc.close).not.toHaveBeenCalled();
  pc.change("connected");
  vi.advanceTimersByTime(20000);
  expect(pc.close).not.toHaveBeenCalled();
  expect(state).toHaveBeenLastCalledWith("connected");
});

it("closes after a bounded recovery period and preserves the reason", () => {
  const { peer, pc, state } = setup();
  pc.change("disconnected");
  vi.advanceTimersByTime(15000);
  expect(pc.close).toHaveBeenCalledOnce();
  expect(peer.lastError).toContain("did not recover");
  expect(state).toHaveBeenLastCalledWith("disconnected");
  peer.close("later channel close");
  expect(peer.lastError).toContain("did not recover");
});

it("reports failed peer establishment with ICE guidance", () => {
  const { peer, pc } = setup();
  pc.change("failed");
  expect(pc.close).toHaveBeenCalledOnce();
  expect(peer.lastError).toContain("STUN");
  expect(peer.lastError).toContain("TURN");
});

it("exposes candidate counts without exposing network addresses", () => {
  const { peer } = setup();
  const diagnostics = peer.diagnostics();
  expect(diagnostics.localCandidateTypes).toMatchObject({
    host: 1,
    srflx: 1,
    relay: 0,
  });
  expect(JSON.stringify(diagnostics)).not.toContain("secret-address");
  expect(JSON.stringify(diagnostics)).not.toContain("private-address");
});

it("publishes a trickle description while ICE gathering is still pending", async () => {
  const { peer, pc } = setup();
  pc.iceGatheringState = "gathering";
  expect(await peer.description(true)).toBe(
    JSON.stringify(pc.localDescription),
  );
  expect(pc.setLocalDescription).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it("keeps candidates in arrival order and applies them only after a description", async () => {
  const { peer, pc } = setup();
  const candidate = {
    candidate: "candidate:1 1 udp 1 private-address 1234 typ host",
    sdpMid: "0",
    sdpMLineIndex: 0,
  };
  pc.onicecandidate?.({ candidate: { toJSON: () => candidate } });
  pc.onicecandidate?.({ candidate: null });
  expect(peer.localCandidates()).toEqual([candidate, null]);
  expect(peer.localCandidates(1)).toEqual([null]);
  await expect(peer.addRemoteCandidates([candidate])).rejects.toThrow(
    "description before ICE candidates",
  );
  pc.remoteDescription = { sdp: "v=0" };
  await peer.addRemoteCandidates([candidate, null]);
  expect(pc.addIceCandidate.mock.calls).toEqual([[candidate], [undefined]]);
  expect(peer.diagnostics().remoteCandidatesApplied).toBe(2);
  expect(JSON.stringify(peer.diagnostics())).not.toContain("private-address");
});

it("preserves read IDs, exact bytes, cancellation and disconnect cleanup through an external transport", async () => {
  const transport: RangeTransport = {
    pc: undefined,
    readyState: "open",
    bufferedAmount: 0,
    send: vi.fn(),
    close: vi.fn(),
  };
  const peer = new RangePeer(undefined, [], vi.fn(), vi.fn(), "all", transport);
  expect(peer.diagnostics().transport).toBe("trystero");
  transport.onMessage!(
    JSON.stringify({ type: "SOURCE", size: 100, mime: "video/mp4" }),
  );
  const controller = new AbortController();
  const read = peer.read(7, 3, controller.signal);
  const packet = new Uint8Array(7);
  new DataView(packet.buffer).setUint32(0, 1);
  packet.set([9, 8, 7], 4);
  transport.onMessage!(packet.buffer);
  expect(Array.from(new Uint8Array(await read))).toEqual([9, 8, 7]);
  const cancelled = peer.read(0, 4, controller.signal);
  const rejection = expect(cancelled).rejects.toThrow("cancelled");
  controller.abort();
  await rejection;
  expect(transport.send).toHaveBeenCalledWith(
    JSON.stringify({ type: "CANCEL", id: 2 }),
  );
  const pending = peer.read(0, 1, new AbortController().signal);
  const disconnected = expect(pending).rejects.toThrow("disconnected");
  transport.onClose!("revoked");
  await disconnected;
  expect(transport.close).toHaveBeenCalledOnce();
  expect(peer.lastError).toBe("revoked");
  expect(vi.getTimerCount()).toBe(0);
});

it("keeps the host connected when a seek overlaps cancelled file reads", async () => {
  const releases: (() => void)[] = [];
  const transport: RangeTransport = {
    pc: undefined,
    readyState: "open",
    bufferedAmount: 0,
    send: vi.fn(),
    close: vi.fn(),
  };
  const file = {
    size: 100,
    slice: () => ({
      arrayBuffer: () =>
        new Promise<ArrayBuffer>((resolve) =>
          releases.push(() => resolve(new ArrayBuffer(1))),
        ),
    }),
  } as unknown as File;
  const host = new RangePeer(file, [], vi.fn(), vi.fn(), "all", transport);
  const receive = (message: object) =>
    transport.onMessage!(JSON.stringify(message));
  for (let id = 1; id <= 16; id++)
    receive({ type: "READ", id, start: 0, length: 1 });
  for (let id = 1; id <= 16; id++) receive({ type: "CANCEL", id });
  receive({ type: "READ", id: 17, start: 30, length: 1 });
  expect(host.lastError).toBe("");
  expect(transport.close).not.toHaveBeenCalled();
  expect(transport.send).toHaveBeenCalledWith(
    JSON.stringify({ type: "BUSY", id: 17 }),
  );
  for (const release of releases.splice(0)) release();
  await Promise.resolve();
  receive({ type: "READ", id: 17, start: 30, length: 1 });
  releases[0]();
  await Promise.resolve();
  expect(transport.send).toHaveBeenCalledWith(expect.any(ArrayBuffer));
  host.close();
});

it("retries a busy read within its original deadline and clears retries on cancellation", async () => {
  const transport: RangeTransport = {
    pc: undefined,
    readyState: "open",
    bufferedAmount: 0,
    send: vi.fn(),
    close: vi.fn(),
  };
  const peer = new RangePeer(undefined, [], vi.fn(), vi.fn(), "all", transport);
  transport.onMessage!(
    JSON.stringify({ type: "SOURCE", size: 100, mime: "video/mp4" }),
  );
  const controller = new AbortController();
  const read = peer.read(0, 1, controller.signal);
  transport.onMessage!(JSON.stringify({ type: "BUSY", id: 1 }));
  await vi.advanceTimersByTimeAsync(50);
  expect(transport.send).toHaveBeenCalledTimes(2);
  transport.onMessage!(JSON.stringify({ type: "BUSY", id: 1 }));
  const rejection = expect(read).rejects.toThrow("cancelled");
  controller.abort();
  await rejection;
  await vi.advanceTimersByTimeAsync(50);
  expect(transport.send).toHaveBeenCalledTimes(3); // Two reads and one cancellation.
  expect(vi.getTimerCount()).toBe(0);
  const timed = peer.read(0, 1, new AbortController().signal);
  const timedOut = expect(timed).rejects.toThrow("timed out");
  for (let i = 0; i < 12; i++) {
    transport.onMessage!(JSON.stringify({ type: "BUSY", id: 2 }));
    await vi.advanceTimersByTimeAsync(1000);
  }
  await timedOut;
  expect(vi.getTimerCount()).toBe(0);
  peer.close();
});

it("preserves the selected relay path after closed-connection statistics disappear", async () => {
  const stats = new Map([
    ["transport", { type: "transport", selectedCandidatePairId: "pair" }],
    [
      "pair",
      {
        type: "candidate-pair",
        localCandidateId: "local",
        remoteCandidateId: "remote",
      },
    ],
    ["local", { type: "local-candidate", candidateType: "relay" }],
    ["remote", { type: "remote-candidate", candidateType: "relay" }],
  ]);
  const getStats = vi
    .fn()
    .mockResolvedValueOnce(stats)
    .mockRejectedValue(new Error("closed"));
  const transport: RangeTransport = {
    pc: { getStats } as unknown as RTCPeerConnection,
    readyState: "open",
    bufferedAmount: 0,
    send: vi.fn(),
    close: vi.fn(),
  };
  const peer = new RangePeer(
    undefined,
    [],
    vi.fn(),
    vi.fn(),
    "relay",
    transport,
  );
  expect(await peer.connectionPath()).toBe("relayed");
  peer.close();
  expect(await peer.connectionPath()).toBe("relayed");
});
