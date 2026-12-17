import { createTopicStrategy } from "@trystero-p2p/core";
import type { Room, StrategyMessage } from "@trystero-p2p/core";
import {
  pairRequest,
  pairingFailureSummary,
  retryablePairingError,
} from "./pairing";
import type { RangeTransport } from "./peer";
import { CHUNK_SIZE, MAX_READS } from "./peer";

type Session = {
  code: string;
  credential: string;
  revision: number;
  secret: string;
};

// Private, authenticated, bounded HTTP discovery for the local spike. No public relays.
export class TrysteroTransport implements RangeTransport {
  private room: Room;
  private peerId?: string;
  private lastPc?: RTCPeerConnection;
  private controller = new AbortController();
  private timer?: ReturnType<typeof setTimeout>;
  private connectTimer?: ReturnType<typeof setTimeout>;
  private signalingTimer?: ReturnType<typeof setTimeout>;
  private signalingFailures = 0;
  private signalingState: "healthy" | "retrying" | "failed" = "healthy";
  private lastSignalingFailure: {
    operation: string;
    kind: string;
    httpStatus: number | null;
    authoritative: boolean;
  } | null = null;
  private queued = 0;
  private sending = Promise.resolve();
  private subscriptions = new Map<
    string,
    (topic: string, data: StrategyMessage) => void | Promise<void>
  >();
  private cursor = 0;
  private closed = false;
  onOpen?: () => void;
  onMessage?: (data: string | ArrayBuffer) => void;
  onClose?: (reason: string) => void;
  get pc() {
    return (
      (this.peerId ? this.room.getPeers()[this.peerId] : undefined) ??
      this.lastPc
    );
  }
  get readyState() {
    return this.closed ? "closed" : this.peerId ? "open" : "connecting";
  }
  // Application queue bytes, including the action currently being sent.
  get bufferedAmount() {
    return this.queued;
  }

  constructor(
    private session: Session,
    iceServers: RTCIceServer[],
    iceTransportPolicy: RTCIceTransportPolicy,
  ) {
    const joinRoom = createTopicStrategy({
      init: () => ({}),
      steadyAnnounceIntervalMs: 30000,
      subscribeTopic: (_relay, topic, receive) => {
        this.subscriptions.set(topic, receive);
        return () => {
          this.subscriptions.delete(topic);
        };
      },
      publishTopic: async (_relay, topic, data) => {
        for (let attempt = 0; attempt < 3 && !this.closed; attempt++) {
          try {
            await pairRequest(
              "signal",
              {
                code: session.code,
                revision: session.revision,
                topic,
                message: typeof data === "string" ? data : JSON.stringify(data),
              },
              session.credential,
              this.controller.signal,
            );
            this.signalingRecovered();
            return;
          } catch (error) {
            if (this.closed) return;
            this.signalingFailure(error, "publish");
            if (this.closed) return;
            if (attempt < 2) await this.waitRetry(500 * 2 ** attempt);
          }
        }
      },
    });
    this.room = joinRoom(
      {
        appId: "cinecove-remote-spike-v1",
        password: session.secret,
        rtcConfig: { iceServers, iceTransportPolicy },
        trickleIce: true,
        maxReceiveBytes: (CHUNK_SIZE + 4) * MAX_READS,
        relayConfig: { warnOnRelayFailure: false },
      },
      session.secret,
      { onJoinError: () => this.fail("Trystero peer negotiation failed") },
    );
    const packets = this.room.makeAction<string | ArrayBuffer | Uint8Array>(
      "range-v1",
      {
        onReceive: ({ peerId, byteLength }) =>
          peerId === this.peerId && byteLength <= CHUNK_SIZE + 4,
        onMessage: (data, { peerId }) => {
          if (!this.closed && peerId === this.peerId)
            this.onMessage?.(
              ArrayBuffer.isView(data) ? new Uint8Array(data).buffer : data,
            );
        },
      },
    );
    this.send = (data) => {
      if (this.readyState !== "open") throw new Error("Peer disconnected");
      const size =
        typeof data === "string"
          ? new TextEncoder().encode(data).length
          : data.byteLength;
      if (size > CHUNK_SIZE + 4 || this.queued + size > 512 * 1024)
        throw new Error("Transport queue limit reached");
      this.queued += size;
      this.sending = this.sending
        .then(async () => {
          if (!this.closed)
            await packets.send(data, {
              target: this.peerId,
              signal: this.controller.signal,
            });
        })
        .catch((error: unknown) => {
          const kind = (error as { kind?: unknown } | null)?.kind;
          const detail =
            typeof kind === "string" &&
            ["timeout", "disconnected", "aborted", "rejected"].includes(kind)
              ? ` (${kind})`
              : "";
          if (!this.closed) this.fail(`Trystero data transfer failed${detail}`);
        })
        .finally(() => {
          this.queued -= size;
        });
    };
    this.room.onPeerJoin = (id) => {
      if (this.closed) return;
      if (this.peerId && this.peerId !== id) {
        this.fail("Unexpected extra peer");
        return;
      }
      this.peerId = id;
      this.lastPc = this.room.getPeers()[id];
      clearTimeout(this.connectTimer);
      this.onOpen?.();
    };
    this.room.onPeerLeave = (id) => {
      if (id === this.peerId) this.fail("Peer left the Trystero room");
    };
    this.timer = setTimeout(() => void this.poll(), 100);
    this.connectTimer = setTimeout(
      () =>
        this.fail(
          "Trystero connection timed out; check ICE or retry with the fallback transport",
        ),
      30000,
    );
  }
  send: (data: string | ArrayBuffer) => void;
  private async poll() {
    try {
      const { code, revision, credential } = this.session;
      const result = await pairRequest<{
        messages: { topic: string; message: string }[];
        cursor: number;
      }>(
        `messages?code=${code}&revision=${revision}&after=${this.cursor}`,
        undefined,
        credential,
        this.controller.signal,
      );
      if (this.closed) return;
      for (const entry of result.messages)
        await this.subscriptions.get(entry.topic)?.(entry.topic, entry.message);
      this.cursor = result.cursor;
      this.signalingRecovered();
    } catch (error) {
      if (!this.closed) this.signalingFailure(error, "poll");
    }
    if (!this.closed)
      this.timer = setTimeout(
        () => void this.poll(),
        this.signalingState === "retrying"
          ? Math.min(500 * 2 ** Math.min(this.signalingFailures, 3), 4000)
          : this.peerId
            ? 2000
            : 200,
      );
  }
  diagnostics() {
    return {
      signalingState: this.signalingState,
      consecutiveFailures: this.signalingFailures,
      lastSignalingFailure: this.lastSignalingFailure,
      recoveryGraceMs: 30000,
    };
  }
  private signalingRecovered() {
    this.signalingState = "healthy";
    this.signalingFailures = 0;
    clearTimeout(this.signalingTimer);
    this.signalingTimer = undefined;
  }
  private signalingFailure(error: unknown, operation: string) {
    const detail = pairingFailureSummary(error);
    this.lastSignalingFailure = { operation, ...detail };
    this.signalingFailures++;
    if (!retryablePairingError(error)) {
      this.signalingState = "failed";
      const status = detail.httpStatus;
      this.fail(
        status === 401 || status === 403
          ? `Pairing access revoked or credentials invalid (HTTP ${status})`
          : status === 404 || status === 410
            ? `Pairing ended, expired, or server restarted (HTTP ${status})`
            : `Pairing signaling rejected (${detail.kind}${status ? `; HTTP ${status}` : ""})`,
      );
      return;
    }
    this.signalingState = "retrying";
    // Keep the existing data channel usable during a short signaling outage,
    // but bound how long authorization can remain unconfirmed.
    if (this.signalingTimer === undefined)
      this.signalingTimer = setTimeout(() => {
        this.signalingState = "failed";
        this.fail(
          "Pairing service did not recover within 30 seconds; reconnect",
        );
      }, 30000);
  }
  private waitRetry(ms: number) {
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.controller.signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.controller.signal.addEventListener("abort", done, { once: true });
      if (this.closed) done();
    });
  }
  private fail(reason: string) {
    this.close();
    this.onClose?.(reason);
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.controller.abort();
    clearTimeout(this.timer);
    clearTimeout(this.connectTimer);
    clearTimeout(this.signalingTimer);
    void this.room.leave().catch(() => {});
  }
}
