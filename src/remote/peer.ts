// Leave room for the request ID and Trystero's 36-byte inline action header.
export const CHUNK_SIZE = 16 * 1024 - 64;
export const MAX_READS = 16;
const HIGH_WATER = 256 * 1024;
const TIMEOUT = 12000;
export type Source = {
  size: number;
  mime: string;
  title?: string;
  tracks?: boolean;
};
export type PeerAsset = { id: string; size: number; mime: string };
export const MAX_ASSET_SIZE = 8 * 1024 * 1024;
export interface RangeTransport {
  readonly pc: RTCPeerConnection | undefined;
  readonly readyState: string;
  readonly bufferedAmount: number;
  onOpen?: () => void;
  onMessage?: (data: string | ArrayBuffer) => void;
  onClose?: (reason: string) => void;
  send(data: string | ArrayBuffer): void;
  close(): void;
  diagnostics?(): unknown;
}
type Pending = {
  length: number;
  resolve: (value: ArrayBuffer) => void;
  reject: (reason: Error) => void;
  retry: () => void;
};

// Disposable one-source, one-peer spike protocol. No filename or local path is sent.
export class RangePeer {
  private nativePc?: RTCPeerConnection;
  get pc(): RTCPeerConnection {
    return (this.transport?.pc ?? this.nativePc)!;
  }
  channel?:
    | Pick<RTCDataChannel, "readyState" | "bufferedAmount" | "send" | "close">
    | RangeTransport;
  source?: Source;
  onControl?: (message: Record<string, unknown>) => void;
  private assets = new Map<string, Blob>();
  bytesReceived = 0;
  peakBuffered = 0;
  peakPending = 0;
  lastError = "";
  private lastPath = "unknown";
  private channelFailure: Record<string, string | number | null> | null = null;
  private events: string[] = [];
  private disconnectTimer?: ReturnType<typeof setTimeout>;
  private nextId = 0;
  private pending = new Map<number, Pending>();
  private serving = new Map<number, { cancelled: boolean }>();
  private closed = false;
  private candidates: (RTCIceCandidateInit | null)[] = [];
  private remoteCandidatesApplied = 0;

  constructor(
    private file: File | undefined,
    iceServers: RTCIceServer[],
    private onSource: (source: Source) => void,
    private onState: (state: string) => void,
    private iceTransportPolicy: RTCIceTransportPolicy = "all",
    private transport?: RangeTransport,
    private sourceTitle?: string,
    private trackSupport = false,
  ) {
    if (transport) {
      this.channel = transport;
      transport.onOpen = () => {
        this.onState("connected");
        if (this.file)
          transport.send(
            JSON.stringify({
              type: "SOURCE",
              size: this.file.size,
              mime: this.file.type || "application/octet-stream",
              title: this.sourceTitle,
              ...(this.trackSupport ? { tracks: true } : {}),
            }),
          );
      };
      transport.onMessage = (data) => {
        try {
          this.receive(data);
        } catch (error) {
          const reason =
            error instanceof Error &&
            [
              "Invalid packet",
              "Truncated read",
              "Invalid control packet",
              "Invalid source",
              "Invalid read",
            ].includes(error.message)
              ? error.message
              : "invalid message";
          this.close(`Peer protocol error: ${reason}`);
        }
      };
      transport.onClose = (reason) => this.close(reason);
      return;
    }
    this.nativePc = new RTCPeerConnection({ iceServers, iceTransportPolicy });
    this.pc.ondatachannel = (event) => this.attach(event.channel);
    this.pc.onicecandidate = (event) => {
      if (!this.closed && this.candidates.length < 128)
        this.candidates.push(event.candidate?.toJSON() ?? null);
    };
    this.pc.onconnectionstatechange = () => {
      if (this.closed) return;
      const state = this.pc.connectionState;
      this.record(`Connection: ${state}; ICE: ${this.pc.iceConnectionState}`);
      clearTimeout(this.disconnectTimer);
      if (state === "failed") {
        this.close(
          "Peer connection failed. Check ICE diagnostics; try STUN, then TURN if no direct path is available.",
        );
      } else if (state === "disconnected") {
        this.onState(
          "Connection interrupted — waiting up to 15 seconds for recovery",
        );
        this.disconnectTimer = setTimeout(() => {
          this.close(
            "Peer connection did not recover within 15 seconds. Check Wi-Fi isolation, firewall, and ICE configuration.",
          );
        }, 15000);
      } else if (state === "closed") this.close("Peer connection closed");
      else this.onState(state);
    };
    this.pc.oniceconnectionstatechange = () => {
      if (!this.closed) this.record(`ICE: ${this.pc.iceConnectionState}`);
    };
    this.pc.onicecandidateerror = (event) => {
      // Do not include addresses, SDP, URLs, or TURN credentials in diagnostics.
      this.record(`ICE server lookup/connectivity error: ${event.errorCode}`);
    };
  }

  private record(event: string) {
    this.events.push(event);
    if (this.events.length > 32) this.events.shift();
  }

  async connectionPath() {
    try {
      const stats = await this.pc?.getStats();
      stats?.forEach((report) => {
        if (report.type !== "transport" || !report.selectedCandidatePairId)
          return;
        const pair = stats.get(report.selectedCandidatePairId);
        const local = stats.get(pair?.localCandidateId),
          remote = stats.get(pair?.remoteCandidateId);
        if (local && remote)
          this.lastPath =
            local.candidateType === "relay" || remote.candidateType === "relay"
              ? "relayed"
              : "direct";
      });
    } catch {
      /* Closed peer statistics may no longer be available. */
    }
    return this.lastPath;
  }

  diagnostics() {
    const counts = (sdp = "") => {
      const types: Record<string, number> = {
        host: 0,
        srflx: 0,
        relay: 0,
        prflx: 0,
      };
      for (const match of sdp.matchAll(
        / typ (host|srflx|relay|prflx)(?:\s|$)/g,
      ))
        types[match[1]]++;
      return types;
    };
    return {
      transport: this.transport ? "trystero" : "legacy",
      transportDiagnostics: this.transport?.diagnostics?.() ?? null,
      selectedPath: this.lastPath,
      connectionState: this.pc?.connectionState ?? "connecting",
      iceTransportPolicy: this.iceTransportPolicy,
      iceState: this.pc?.iceConnectionState ?? "new",
      signalingState: this.pc?.signalingState ?? "stable",
      gatheringState: this.pc?.iceGatheringState ?? "new",
      dataChannelState: this.channel?.readyState ?? "absent",
      localDescriptionType: this.pc?.localDescription?.type ?? null,
      remoteDescriptionType: this.pc?.remoteDescription?.type ?? null,
      localCandidatesGathered: this.candidates.length,
      remoteCandidatesApplied: this.remoteCandidatesApplied,
      localCandidateTypes: counts(this.pc?.localDescription?.sdp),
      remoteCandidateTypes: counts(this.pc?.remoteDescription?.sdp),
      bytesReceived: this.bytesReceived,
      pendingReads: this.pending.size,
      servingReads: this.serving.size,
      lastError: this.lastError,
      channelFailure: this.channelFailure,
      events: [...this.events],
    };
  }

  private attach(channel: RTCDataChannel) {
    if (this.channel) {
      channel.close();
      return;
    }
    this.channel = channel;
    channel.binaryType = "arraybuffer";
    channel.onopen = () => {
      this.onState("connected");
      if (this.file)
        channel.send(
          JSON.stringify({
            type: "SOURCE",
            size: this.file.size,
            mime: this.file.type || "application/octet-stream",
            title: this.sourceTitle,
            ...(this.trackSupport ? { tracks: true } : {}),
          }),
        );
    };
    channel.onclose = () => this.close("Peer data channel closed");
    channel.onerror = (event) => {
      if (this.closed) return;
      const error = (event as RTCErrorEvent).error;
      // Preserve structured transport details before close() destroys state.
      // Never copy the browser's free-form message (it may contain addresses).
      this.channelFailure = {
        errorDetail: error?.errorDetail ?? "unknown",
        sctpCauseCode: error?.sctpCauseCode ?? null,
        receivedAlert: error?.receivedAlert ?? null,
        sentAlert: error?.sentAlert ?? null,
        connectionState: this.pc.connectionState,
        iceState: this.pc.iceConnectionState,
        dataChannelState: channel.readyState,
        bufferedAmount: channel.bufferedAmount,
        pendingReads: this.pending.size,
        servingReads: this.serving.size,
        bytesReceived: this.bytesReceived,
      };
      this.close(
        `Peer data channel error (${this.channelFailure.errorDetail})`,
      );
    };
    channel.onmessage = (event) => {
      try {
        this.receive(event.data);
      } catch (error) {
        this.close(
          `Peer protocol error: ${error instanceof Error ? error.message : "Invalid message"}`,
        );
      }
    };
  }

  private receive(data: string | ArrayBuffer) {
    if (data instanceof ArrayBuffer) {
      if (data.byteLength < 4 || data.byteLength > CHUNK_SIZE + 4)
        throw new Error("Invalid packet");
      const id = new DataView(data).getUint32(0);
      const pending = this.pending.get(id);
      if (!pending) return; // A cancelled/timed out read may still arrive.
      if (data.byteLength - 4 !== pending.length)
        throw new Error("Truncated read");
      this.bytesReceived += data.byteLength - 4;
      pending.resolve(data.slice(4));
      return;
    }
    if (typeof data !== "string" || data.length > 4096)
      throw new Error("Invalid control packet");
    const message = JSON.parse(data);
    if (typeof message.type === "string" && message.type.startsWith("TRACK_")) {
      this.onControl?.(message);
      return;
    }
    if (message.type === "SOURCE" && !this.file && !this.source) {
      if (
        !Number.isSafeInteger(message.size) ||
        message.size < 0 ||
        typeof message.mime !== "string" ||
        message.mime.length > 128 ||
        (message.tracks !== undefined && typeof message.tracks !== "boolean") ||
        (message.title !== undefined &&
          (typeof message.title !== "string" || message.title.length > 256))
      )
        throw new Error("Invalid source");
      this.source = {
        size: message.size,
        mime: message.mime,
        ...(message.title === undefined ? {} : { title: message.title }),
        ...(message.tracks === undefined ? {} : { tracks: message.tracks }),
      };
      this.onSource(this.source);
    } else if (message.type === "READ" && this.file) {
      const { id, start, length } = message;
      const asset =
        message.asset === undefined
          ? this.file
          : this.assets.get(message.asset);
      if (
        !asset &&
        typeof message.asset === "string" &&
        Number.isInteger(id) &&
        id > 0
      ) {
        this.channel!.send(JSON.stringify({ type: "ERROR", id }));
        return;
      }
      if (
        !Number.isInteger(id) ||
        id < 1 ||
        id > 0xffffffff ||
        !Number.isSafeInteger(start) ||
        !Number.isInteger(length) ||
        start < 0 ||
        length < 1 ||
        length > CHUNK_SIZE ||
        !asset ||
        start + length > asset.size ||
        this.serving.has(id)
      )
        throw new Error("Invalid read");
      // Cancelled File.arrayBuffer() calls cannot be interrupted. A seek may
      // replace the whole read window before those calls release their slots.
      if (this.serving.size >= MAX_READS) {
        this.channel!.send(JSON.stringify({ type: "BUSY", id }));
        return;
      }
      const task = { cancelled: false };
      this.serving.set(id, task);
      void this.serve(id, start, length, task, asset);
    } else if (message.type === "CANCEL") {
      const task = this.serving.get(message.id);
      if (task) task.cancelled = true;
    } else if (message.type === "ERROR") {
      this.pending.get(message.id)?.reject(new Error("Host file read failed"));
    } else if (message.type === "BUSY" && !this.file) {
      this.pending.get(message.id)?.retry();
    }
  }

  private async serve(
    id: number,
    start: number,
    length: number,
    task: { cancelled: boolean },
    source: Blob,
  ) {
    try {
      const bytes = await source.slice(start, start + length).arrayBuffer();
      if (bytes.byteLength !== length) throw new Error("File unavailable");
      const deadline = performance.now() + TIMEOUT;
      while (
        !this.closed &&
        !task.cancelled &&
        this.channel!.bufferedAmount > HIGH_WATER
      ) {
        if (performance.now() > deadline)
          throw new Error("Send buffer timed out");
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      if (this.closed || task.cancelled) return;
      const packet = new Uint8Array(4 + length);
      new DataView(packet.buffer).setUint32(0, id);
      packet.set(new Uint8Array(bytes), 4);
      this.channel!.send(packet.buffer);
      this.peakBuffered = Math.max(
        this.peakBuffered,
        this.channel!.bufferedAmount,
      );
    } catch {
      if (this.channel?.readyState === "open")
        this.channel.send(JSON.stringify({ type: "ERROR", id }));
    } finally {
      this.serving.delete(id);
    }
  }

  read(
    start: number,
    length: number,
    signal: AbortSignal,
    asset?: PeerAsset,
  ): Promise<ArrayBuffer> {
    if (this.closed || this.channel?.readyState !== "open")
      return Promise.reject(new Error("Host disconnected; reconnect"));
    if (
      !this.source ||
      !Number.isSafeInteger(start) ||
      start < 0 ||
      !Number.isInteger(length) ||
      length < 1 ||
      length > CHUNK_SIZE ||
      start + length > (asset?.size ?? this.source.size)
    )
      return Promise.reject(new Error("Invalid read bounds"));
    if (this.pending.size >= MAX_READS)
      return Promise.reject(new Error("Too many concurrent reads"));
    if (signal.aborted) return Promise.reject(new Error("Read cancelled"));
    const id = ++this.nextId;
    if (id > 0xffffffff)
      return Promise.reject(new Error("Reconnect to reset request IDs"));
    return new Promise((resolve, reject) => {
      let retryTimer: ReturnType<typeof setTimeout> | undefined;
      const finish = (error?: Error, bytes?: ArrayBuffer) => {
        clearTimeout(timer);
        clearTimeout(retryTimer);
        signal.removeEventListener("abort", abort);
        this.pending.delete(id);
        if (error) {
          if (this.channel?.readyState === "open")
            this.channel.send(JSON.stringify({ type: "CANCEL", id }));
          reject(error);
        } else resolve(bytes!);
      };
      const abort = () => finish(new Error("Read cancelled"));
      const timer = setTimeout(
        () => finish(new Error("Host read timed out")),
        TIMEOUT,
      );
      const send = () => {
        try {
          this.channel!.send(
            JSON.stringify({
              type: "READ",
              id,
              start,
              length,
              ...(asset ? { asset: asset.id } : {}),
            }),
          );
        } catch {
          finish(new Error("Host disconnected"));
        }
      };
      this.pending.set(id, {
        length,
        resolve: (bytes) => finish(undefined, bytes),
        reject: (error) => finish(error),
        retry: () => {
          if (retryTimer !== undefined) return;
          retryTimer = setTimeout(() => {
            retryTimer = undefined;
            if (this.pending.has(id)) send();
          }, 50);
        },
      });
      this.peakPending = Math.max(this.peakPending, this.pending.size);
      signal.addEventListener("abort", abort, { once: true });
      send();
    });
  }

  sendControl(message: Record<string, unknown>) {
    const data = JSON.stringify(message);
    if (
      this.closed ||
      this.channel?.readyState !== "open" ||
      data.length > 4096
    )
      throw new Error("Track channel unavailable");
    this.channel.send(data);
  }
  publishAsset(blob: Blob): PeerAsset {
    if (
      this.closed ||
      !this.file ||
      this.assets.size >= 2 ||
      blob.size < 1 ||
      blob.size > MAX_ASSET_SIZE
    )
      throw new Error("Track output unavailable or too large");
    const id = crypto.randomUUID();
    this.assets.set(id, blob);
    return { id, size: blob.size, mime: blob.type };
  }
  releaseAsset(id: string) {
    this.assets.delete(id);
  }

  localCandidates(after = 0) {
    return this.candidates.slice(after);
  }

  async addRemoteCandidates(candidates: (RTCIceCandidateInit | null)[]) {
    if (this.closed)
      throw new Error(
        "Peer connection closed before remote candidates arrived",
      );
    if (!this.pc.remoteDescription)
      throw new Error("Apply the peer description before ICE candidates");
    for (const candidate of candidates) {
      await this.pc.addIceCandidate(candidate ?? undefined);
      this.remoteCandidatesApplied++;
    }
  }

  async description(trickle = false) {
    await this.pc.setLocalDescription();
    if (!trickle && this.pc.iceGatheringState !== "complete") {
      await new Promise<void>((resolve, reject) => {
        const done = () => {
          clearTimeout(timer);
          this.pc.removeEventListener("icegatheringstatechange", change);
        };
        const change = () => {
          if (this.pc.iceGatheringState === "complete") {
            done();
            resolve();
          }
        };
        const timer = setTimeout(() => {
          done();
          reject(new Error("ICE gathering timed out; retry"));
        }, 15000);
        this.pc.addEventListener("icegatheringstatechange", change);
        change();
      });
    }
    return JSON.stringify(this.pc.localDescription);
  }

  async offer(trickle = false) {
    this.attach(
      this.pc.createDataChannel("cinecove-ranges", { ordered: true }),
    );
    return this.description(trickle);
  }

  async accept(value: string, trickle = false) {
    if (value.length > 65536) throw new Error("Description too large");
    const description = JSON.parse(value);
    if (
      !["offer", "answer"].includes(description.type) ||
      typeof description.sdp !== "string"
    )
      throw new Error("Invalid description");
    await this.pc.setRemoteDescription(description);
    if (description.type === "offer") return this.description(trickle);
    return "";
  }

  close(reason = "Disconnected locally") {
    if (this.closed) return;
    this.closed = true;
    this.assets.clear();
    clearTimeout(this.disconnectTimer);
    this.lastError = reason;
    this.record(reason);
    for (const pending of [...this.pending.values()])
      pending.reject(new Error("Host disconnected; reconnect"));
    for (const task of this.serving.values()) task.cancelled = true;
    this.channel?.close();
    if (!this.transport) this.pc.close();
    this.onState("disconnected");
  }
}
