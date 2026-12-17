import { ReadWindow } from "./read-window";
import { RemoteTrackClient, RemoteTrackHost } from "./tracks";
import type { TrackMediaService } from "../lib/embedded";
import { RangePeer } from "./peer";
import type { Source } from "./peer";
import { TrysteroTransport } from "./trystero";
import { pairRequest, retryablePairingError } from "./pairing";
import type { PairState } from "./pairing";
import { RemoteMediaBridge, prepareRemoteWorker } from "./media-bridge";
import { SetupError, setupErrorMessage } from "./setup";

export type PlaybackCheckpoint = { position: number; paused: boolean };
export type ApprovedSource = Source & {
  url: string;
  resume?: PlaybackCheckpoint;
  createTracks?: () => TrackMediaService;
};
export type SharingState = {
  phase:
    "idle" | "waiting" | "connecting" | "connected" | "recovering" | "ended";
  role?: "host" | "guest";
  message: string;
  title?: string;
  invitationCode?: string;
  joinExpiresAt?: number;
  expiresAt?: number;
  locked?: boolean;
  guestPending?: boolean;
  guestPresent?: boolean;
  source?: ApprovedSource;
};
const RESUME_KEY = "cinecove.remote.guest.v1";
export class SharingSession {
  private controller = new AbortController();
  private timer?: ReturnType<typeof setTimeout>;
  private outageTimer?: ReturnType<typeof setTimeout>;
  private peer?: RangePeer;
  private bridge?: RemoteMediaBridge;
  private reader?: ReadWindow;
  private trackHost?: RemoteTrackHost;
  private connectionController?: AbortController;
  private code = "";
  private credential = "";
  private revision = 0;
  private mutation = 0;
  private mutating = false;
  private file?: File;
  private ice: RTCIceServer[] = [];
  private playback?: PlaybackCheckpoint;
  private discovery = true;
  private disposed = false;
  state: SharingState = {
    phase: "idle",
    message: "Share one selected video with an approved guest.",
  };
  constructor(private changed: (state: SharingState) => void) {}
  private emit(patch: Partial<SharingState>) {
    if (this.disposed) return;
    this.state = { ...this.state, ...patch };
    this.changed(this.state);
  }
  private request<T>(action: string, value?: Record<string, unknown>) {
    return pairRequest<T>(
      action,
      value,
      this.credential || undefined,
      this.controller.signal,
    );
  }
  private available() {
    if (this.disposed || this.state.phase !== "idle")
      throw new SetupError("End the current session before starting another.");
  }
  async host(
    file: File,
    title: string,
    durationMinutes: number,
    hostPassword: string,
    discovery: boolean,
    relayOnly: boolean,
  ) {
    this.available();
    this.emit({
      phase: "connecting",
      role: "host",
      title: title.slice(0, 256),
      message: "Creating a private invitation…",
    });
    this.file = file;
    this.discovery = discovery;
    this.ice = discovery ? [{ urls: "stun:stun.l.google.com:19302" }] : [];
    try {
      const room = await this.request<{ code: string; hostToken: string }>(
        "create",
        { transport: "trystero", durationMinutes, hostPassword, relayOnly },
      );
      if (this.disposed) return;
      this.code = room.code;
      this.credential = room.hostToken;
      this.emit({
        phase: "waiting",
        invitationCode: room.code,
        message:
          "Share the invitation, then approve the person you invited. Keep this tab open and awake.",
      });
      void this.poll();
    } catch (error) {
      if (!this.disposed) this.finish(setupErrorMessage(error));
    }
  }
  static stored(code: string) {
    try {
      const saved = JSON.parse(sessionStorage.getItem(RESUME_KEY) || "null");
      return saved?.code === code && typeof saved.guestToken === "string"
        ? (saved as {
            code: string;
            guestToken: string;
            playback?: PlaybackCheckpoint;
            discovery?: boolean;
          })
        : undefined;
    } catch {
      return undefined;
    }
  }
  async join(code: string, discovery: boolean) {
    this.available();
    code = code.trim().toUpperCase();
    if (!/^[A-F0-9]{10}$/.test(code))
      throw new SetupError("Enter the invitation's ten-character code.");
    const saved = SharingSession.stored(code);
    if (
      saved?.playback &&
      Number.isFinite(saved.playback.position) &&
      saved.playback.position >= 0 &&
      typeof saved.playback.paused === "boolean"
    )
      this.playback = saved.playback;
    this.discovery = discovery;
    this.ice = discovery ? [{ urls: "stun:stun.l.google.com:19302" }] : [];
    this.emit({
      phase: "connecting",
      role: "guest",
      message: "Joining the host's room…",
    });
    try {
      const room = await this.request<{
        sessionCode: string;
        guestToken: string;
      }>("join", { code, resumeToken: saved?.guestToken });
      if (this.disposed) return;
      if (!/^[A-F0-9]{10}$/.test(room.sessionCode || ""))
        throw new SetupError("The admission service needs an update.");
      this.code = room.sessionCode;
      this.credential = room.guestToken;
      this.remember();
      history.replaceState(null, "", `#join=${this.code}`);
      this.emit({
        phase: "waiting",
        message:
          "Waiting for host approval. No video is available before approval.",
      });
      void this.poll();
    } catch (error) {
      if (!this.disposed) this.finish(setupErrorMessage(error));
    }
  }
  checkpoint = (position: number, paused: boolean) => {
    if (
      Number.isFinite(position) &&
      position >= 0 &&
      this.state.role === "guest"
    )
      this.playback = { position, paused };
  };
  async diagnostics() {
    await this.peer?.connectionPath();
    return this.peer
      ? { ...this.peer.diagnostics(), mediaBuffer: this.bridge?.diagnostics() }
      : null;
  }
  private remember() {
    if (
      this.state.role !== "guest" ||
      this.state.phase === "ended" ||
      !this.credential
    )
      return;
    try {
      sessionStorage.setItem(
        RESUME_KEY,
        JSON.stringify({
          code: this.code,
          guestToken: this.credential,
          playback: this.playback,
          discovery: this.discovery,
        }),
      );
    } catch {
      /* Resume is optional. */
    }
  }
  private clearConnection() {
    this.connectionController?.abort();
    this.trackHost?.dispose();
    this.trackHost = undefined;
    this.reader = undefined;
    this.bridge?.dispose();
    this.bridge = undefined;
    const previous = this.peer;
    this.peer = undefined;
    previous?.close();
  }
  private async sourceReady(source: Source, peer: RangePeer) {
    if (this.disposed || this.peer !== peer || peer.lastError) return;
    const reader = this.reader;
    const connectionSignal = this.connectionController?.signal;
    if (!reader || !connectionSignal) return;
    const bridge = new RemoteMediaBridge(peer, reader);
    this.bridge?.dispose();
    this.bridge = bridge;
    const url = await bridge.register(source);
    if (
      this.disposed ||
      this.peer !== peer ||
      this.bridge !== bridge ||
      peer.lastError
    ) {
      bridge.dispose();
      return;
    }
    this.emit({
      phase: "connected",
      message:
        "Approved video ready. Your playback and track choices are local to this device.",
      source: {
        ...source,
        url,
        resume: this.playback,
        createTracks: source.tracks
          ? () => new RemoteTrackClient(peer, reader, connectionSignal)
          : undefined,
      },
    });
  }
  private async poll() {
    if (this.disposed || this.controller.signal.aborted) return;
    let received = false;
    const mutation = this.mutation;
    try {
      const state = await this.request<PairState>(`state?code=${this.code}`);
      if (
        this.disposed ||
        this.controller.signal.aborted ||
        this.mutating ||
        mutation !== this.mutation
      )
        return;
      received = true;
      const recovered = this.outageTimer !== undefined;
      clearTimeout(this.outageTimer);
      this.outageTimer = undefined;
      if (recovered && this.peer?.channel?.readyState === "open")
        this.emit({ message: "Connected. Admission service recovered." });
      if (
        state.protocol !== 2 ||
        state.transport !== "trystero" ||
        !Number.isFinite(state.expiresAt)
      )
        throw new SetupError(
          "This sharing preview requires an updated Trystero admission service.",
        );
      this.emit({
        expiresAt: state.expiresAt,
        joinExpiresAt: state.joinExpiresAt,
        invitationCode: state.invitationCode,
        locked: state.locked,
        guestPending: state.guestPending,
        guestPresent: state.guestPresent,
      });
      if (!state.approved) {
        this.clearConnection();
        this.revision = 0;
        this.emit({
          phase: "waiting",
          source: undefined,
          message:
            this.state.role === "host"
              ? state.guestPending
                ? "A guest is waiting. Approve only the person you invited."
                : "Waiting for a guest."
              : "Waiting for host approval.",
        });
      } else if (this.revision !== state.revision) {
        this.clearConnection();
        this.emit({
          phase: this.playback ? "recovering" : "connecting",
          source: undefined,
          message: "Connecting to the approved peer…",
        });
        const config = await this.request<{
          iceServers: RTCIceServer[];
          relayOnly: boolean;
        }>(`ice?code=${this.code}`);
        if (this.state.role === "guest") await prepareRemoteWorker();
        if (this.disposed || this.controller.signal.aborted) return;
        if (!state.transportSecret)
          throw new SetupError("Missing approved transport credential.");
        this.revision = state.revision;
        const ice = config.iceServers.length ? config.iceServers : this.ice;
        const policy = config.relayOnly ? "relay" : "all";
        const peer = new RangePeer(
          this.file,
          ice,
          (source) => {
            void this.sourceReady(source, peer).catch((error) => {
              if (this.peer === peer) this.finish(setupErrorMessage(error));
            });
          },
          (status) => {
            if (this.peer !== peer || this.disposed) return;
            if (status === "connected")
              this.emit({
                phase: "connected",
                message:
                  this.state.role === "host"
                    ? "Guest connected. Keep the source available and this tab awake."
                    : "Connected. Waiting for the shared video…",
              });
            if (status === "disconnected") {
              this.connectionController?.abort();
              this.trackHost?.dispose();
              this.bridge?.dispose();
              this.bridge = undefined;
              this.remember();
              this.emit({
                phase: "recovering",
                source: undefined,
                message: `Connection interrupted: ${peer.lastError}. The guest can reconnect while the session is active.`,
              });
            }
          },
          policy,
          new TrysteroTransport(
            {
              code: this.code,
              credential: this.credential,
              revision: state.revision,
              secret: state.transportSecret,
            },
            ice,
            policy,
          ),
          this.state.title,
          true,
        );
        this.peer = peer;
        this.connectionController = new AbortController();
        this.reader = new ReadWindow((start, length, signal) =>
          peer.read(start, length, signal),
        );
        if (this.file) this.trackHost = new RemoteTrackHost(peer, this.file);
      }
    } catch (error) {
      if (this.disposed || this.controller.signal.aborted) return;
      if (!received && retryablePairingError(error)) {
        this.emit({
          message:
            "Admission service interrupted. Retrying; existing playback may continue.",
        });
        this.outageTimer ??= setTimeout(
          () =>
            this.finish("Admission service did not recover within 30 seconds."),
          30000,
        );
        if (Date.now() >= (this.state.expiresAt ?? Infinity))
          this.finish("The viewing session has expired.");
      } else this.finish(setupErrorMessage(error));
    } finally {
      if (!this.disposed && !this.controller.signal.aborted)
        this.timer = setTimeout(
          () => void this.poll(),
          this.peer?.channel?.readyState === "open" ? 2000 : 500,
        );
    }
  }
  async control(
    action: "approve" | "reject" | "lock" | "renew",
    locked?: boolean,
  ) {
    if (this.state.role !== "host" || this.controller.signal.aborted) return;
    this.mutating = true;
    this.mutation++;
    try {
      const result = await this.request<{
        invitationCode?: string;
        joinExpiresAt?: number;
      }>(action, { code: this.code, ...(action === "lock" ? { locked } : {}) });
      if (this.disposed || this.controller.signal.aborted) return;
      if (action === "renew" && result.invitationCode)
        this.emit({
          invitationCode: result.invitationCode,
          joinExpiresAt: result.joinExpiresAt,
        });
      if (action === "lock") this.emit({ locked });
      if (action === "reject") {
        this.clearConnection();
        this.emit({
          source: undefined,
          phase: "waiting",
          guestPresent: false,
          guestPending: false,
          message: "Guest removed.",
        });
      }
    } finally {
      this.mutating = false;
      this.mutation++;
    }
  }

  async reconnect() {
    if (
      this.state.role !== "guest" ||
      this.state.phase !== "recovering" ||
      this.mutating
    )
      return;
    this.mutating = true;
    this.mutation++;
    try {
      await this.request("reconnect", {
        code: this.code,
        revision: this.revision,
      });
      this.clearConnection();
      this.emit({
        source: undefined,
        phase: "recovering",
        message: "Recovering the shared video…",
      });
    } finally {
      this.mutating = false;
      this.mutation++;
    }
  }
  private finish(message: string) {
    this.controller.abort();
    clearTimeout(this.timer);
    clearTimeout(this.outageTimer);
    this.clearConnection();
    if (this.state.role === "guest") {
      try {
        sessionStorage.removeItem(RESUME_KEY);
      } catch {
        /* Optional storage. */
      }
    }
    this.emit({ phase: "ended", source: undefined, message });
  }
  async end() {
    try {
      if (this.credential)
        await this.request(this.state.role === "host" ? "end" : "leave", {
          code: this.code,
        });
    } finally {
      this.finish(
        "Session ended. Create or join a fresh invitation to continue.",
      );
    }
  }
  dispose(leavingPage = false) {
    if (this.disposed) return;
    this.remember();
    if (this.credential && this.state.role === "host")
      void pairRequest("end", { code: this.code }, this.credential).catch(
        () => {},
      );
    else if (!leavingPage && this.credential && this.state.phase !== "ended")
      void pairRequest("leave", { code: this.code }, this.credential).catch(
        () => {},
      );
    this.disposed = true;
    this.controller.abort();
    clearTimeout(this.timer);
    clearTimeout(this.outageTimer);
    this.clearConnection();
  }
}
