import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { pairRequest, PairingRequestError } from "./pairing";
import { TrysteroTransport } from "./trystero";

const fake = vi.hoisted(() => ({ adapter: null as any, room: null as any }));
vi.mock("@trystero-p2p/core", () => ({
  createTopicStrategy: (adapter: unknown) => {
    fake.adapter = adapter;
    return () => fake.room;
  },
}));
vi.mock("./pairing", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./pairing")>()),
  pairRequest: vi.fn(),
}));

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(pairRequest).mockReset();
  vi.mocked(pairRequest).mockResolvedValue({ messages: [], cursor: 0 });
  fake.room = {
    makeAction: vi.fn(() => ({ send: vi.fn(async () => {}) })),
    getPeers: () => ({ peer: {} }),
    leave: vi.fn(async () => {}),
    onPeerJoin: null,
    onPeerLeave: null,
  };
});
afterEach(() => vi.useRealTimers());
function connected() {
  const transport = new TrysteroTransport(
    { code: "test", credential: "private", revision: 1, secret: "private" },
    [],
    "relay",
  );
  const close = vi.fn();
  transport.onClose = close;
  fake.room.onPeerJoin("peer");
  return { transport, close };
}

it("keeps data usable after a transient poll failure and recovers on the next poll", async () => {
  const { transport, close } = connected();
  vi.mocked(pairRequest).mockRejectedValueOnce(
    new PairingRequestError("upstream secret details", "http", 502),
  );
  await vi.advanceTimersByTimeAsync(100);
  expect(transport.readyState).toBe("open");
  expect(transport.diagnostics().signalingState).toBe("retrying");
  expect(JSON.stringify(transport.diagnostics())).not.toContain("secret");
  transport.send("data");
  await vi.advanceTimersByTimeAsync(1000);
  expect(transport.diagnostics().signalingState).toBe("healthy");
  expect(close).not.toHaveBeenCalled();
  transport.close();
  expect(vi.getTimerCount()).toBe(0);
});

it.each([401, 403, 404, 410])(
  "closes immediately on an authoritative HTTP %s",
  async (status) => {
    const { transport, close } = connected();
    vi.mocked(pairRequest).mockRejectedValue(
      new PairingRequestError("server response", "http", status, true),
    );
    await vi.advanceTimersByTimeAsync(100);
    expect(transport.readyState).toBe("closed");
    expect(close).toHaveBeenCalledWith(
      expect.stringContaining(`HTTP ${status}`),
    );
    expect(vi.getTimerCount()).toBe(0);
  },
);

it("bounds a continuous signaling outage to 30 seconds and reports outage rather than expiry", async () => {
  const { transport, close } = connected();
  vi.mocked(pairRequest).mockRejectedValue(
    new PairingRequestError("network", "network"),
  );
  await vi.advanceTimersByTimeAsync(30099);
  expect(transport.readyState).toBe("open");
  await vi.advanceTimersByTimeAsync(1);
  expect(close).toHaveBeenCalledWith(
    "Pairing service did not recover within 30 seconds; reconnect",
  );
  expect(vi.getTimerCount()).toBe(0);
});

it("retries a failed signal publication without closing an established channel", async () => {
  const { transport, close } = connected();
  vi.mocked(pairRequest).mockRejectedValueOnce(
    new PairingRequestError("timeout", "timeout"),
  );
  const publish = fake.adapter.publishTopic({}, "topic", "encrypted signaling");
  await vi.advanceTimersByTimeAsync(500);
  await publish;
  expect(
    vi.mocked(pairRequest).mock.calls.filter((call) => call[0] === "signal"),
  ).toHaveLength(2);
  expect(close).not.toHaveBeenCalled();
  transport.close();
  expect(vi.getTimerCount()).toBe(0);
});
