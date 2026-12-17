import { EmbeddedMediaService } from "../lib/embedded";
import type {
  EmbeddedTrack,
  MediaProbe,
  TrackMediaService,
} from "../lib/embedded";
import type { Cue } from "../types";
import { RangePeer, MAX_ASSET_SIZE } from "./peer";
import type { PeerAsset } from "./peer";
import { ReadWindow, RANGE_WINDOW } from "./read-window";

const JSON_LIMIT = 2 * 1024 * 1024;
let nextRequest = 0;
const kinds = ["probe", "subtitles", "audio"];
type Job = { cancelled: boolean; asset?: string };

function normalizeProbe(value: MediaProbe): MediaProbe {
  if (!value || !Array.isArray(value.tracks))
    throw new Error("Shared track information is invalid.");
  const number = (n: number) => (Number.isFinite(n) && n >= 0 ? n : 0);
  return {
    width: number(value.width),
    height: number(value.height),
    duration: number(value.duration),
    tracks: value.tracks
      .slice(0, 64)
      .filter(
        (track) =>
          Number.isSafeInteger(track.index) &&
          track.index >= 0 &&
          ["audio", "subtitle"].includes(track.type),
      )
      .map((track) => ({
        index: track.index,
        type: track.type,
        codec: String(track.codec || "unknown").slice(0, 32),
        language: String(track.language || "").slice(0, 32),
        title: String(track.title || "").slice(0, 128),
        default: !!track.default,
        supported: !!track.supported,
      })),
  };
}

// Only attached after approval. A guest can request tracks from this selected
// File, never a path, library entry, arbitrary command, or admission-server upload.
export class RemoteTrackHost {
  private engine: TrackMediaService;
  private probe?: Promise<MediaProbe>;
  private jobs = new Map<number, Job>();
  private disposed = false;
  constructor(
    private peer: RangePeer,
    file: File,
    engine?: TrackMediaService,
  ) {
    this.engine = engine ?? new EmbeddedMediaService(file);
    peer.onControl = this.receive;
  }
  private send(message: Record<string, unknown>) {
    if (!this.disposed) {
      try {
        this.peer.sendControl(message);
      } catch {
        /* Peer loss cancels this provider. */
      }
    }
  }
  private receive = (message: Record<string, unknown>) => {
    const id = message.id;
    if (!Number.isSafeInteger(id) || Number(id) < 1) return;
    if (message.type === "TRACK_CANCEL" || message.type === "TRACK_RELEASE") {
      const job = this.jobs.get(Number(id));
      if (!job) return;
      job.cancelled = true;
      if (job.asset) {
        this.peer.releaseAsset(job.asset);
        this.jobs.delete(Number(id));
      }
      return;
    }
    if (message.type !== "TRACK_REQUEST") return;
    if (
      this.jobs.has(Number(id)) ||
      this.jobs.size >= 2 ||
      !kinds.includes(String(message.kind))
    ) {
      this.send({ type: "TRACK_ERROR", id, reason: "busy" });
      return;
    }
    const job: Job = { cancelled: false };
    this.jobs.set(Number(id), job);
    void this.prepare(message)
      .then((blob) => {
        if (this.disposed || job.cancelled) return;
        const asset = this.peer.publishAsset(blob);
        job.asset = asset.id;
        this.send({ type: "TRACK_RESULT", id, asset });
      })
      .catch(() => {
        if (!job.cancelled)
          this.send({ type: "TRACK_ERROR", id, reason: "unavailable" });
        this.jobs.delete(Number(id));
      })
      .finally(() => {
        if (job.cancelled || !job.asset) this.jobs.delete(Number(id));
      });
  };
  private async prepare(message: Record<string, unknown>): Promise<Blob> {
    this.probe ??= this.engine.probe().then(normalizeProbe);
    const probe = await this.probe;
    if (this.disposed) throw new Error("Cancelled");
    if (message.kind === "probe")
      return new Blob([JSON.stringify(probe)], { type: "application/json" });
    const track = probe.tracks.find(
      (track) =>
        track.index === message.track &&
        track.supported &&
        track.type === (message.kind === "audio" ? "audio" : "subtitle"),
    );
    if (!track) throw new Error("Track unavailable");
    if (message.kind === "subtitles") {
      const blob = new Blob(
        [JSON.stringify(await this.engine.subtitles(track))],
        { type: "application/json" },
      );
      if (blob.size > JSON_LIMIT) throw new Error("Subtitles too large");
      return blob;
    }
    const start = Number(message.start);
    if (
      !Number.isSafeInteger(start) ||
      start < 0 ||
      (probe.duration > 0 && start >= probe.duration)
    )
      throw new Error("Invalid audio position");
    return this.engine.audioSegment(track, start, 120);
  }
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    if (this.peer.onControl === this.receive) this.peer.onControl = undefined;
    for (const job of this.jobs.values()) {
      job.cancelled = true;
      if (job.asset) this.peer.releaseAsset(job.asset);
    }
    this.jobs.clear();
    this.engine.dispose();
  }
}

// RPC replies announce small temporary assets; their bytes share the exact same
// 16-read scheduler and backpressure path as the original video stream.
export class RemoteTrackClient implements TrackMediaService {
  private controller = new AbortController();
  private pending = new Map<
    number,
    { resolve: (asset: PeerAsset) => void; reject: (error: Error) => void }
  >();
  constructor(
    private peer: RangePeer,
    private reader: ReadWindow,
    parent: AbortSignal,
  ) {
    peer.onControl = this.receive;
    parent.addEventListener("abort", this.dispose, {
      once: true,
      signal: this.controller.signal,
    });
    if (parent.aborted) this.dispose();
  }
  private receive = (message: Record<string, unknown>) => {
    const pending = this.pending.get(Number(message.id));
    if (!pending) return;
    if (message.type === "TRACK_ERROR")
      pending.reject(
        new Error(
          message.reason === "busy"
            ? "The host is preparing another track. Try again shortly."
            : "This track could not be prepared on the host. Try another track or the original audio.",
        ),
      );
    if (message.type === "TRACK_RESULT") {
      const asset = message.asset as PeerAsset | undefined;
      if (
        !asset ||
        typeof asset.id !== "string" ||
        !/^[a-f0-9-]{36}$/.test(asset.id) ||
        !Number.isSafeInteger(asset.size) ||
        asset.size < 1 ||
        asset.size > MAX_ASSET_SIZE ||
        !["application/json", "audio/mp4"].includes(asset.mime)
      )
        pending.reject(new Error("Invalid shared track response."));
      else pending.resolve(asset);
    }
  };
  private async request(
    kind: string,
    track?: number,
    start?: number,
  ): Promise<Blob> {
    const signal = this.controller.signal;
    if (signal.aborted || this.pending.size >= 2)
      throw new Error("Shared tracks are unavailable or busy.");
    const id = ++nextRequest;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cancel = () =>
      this.pending
        .get(id)
        ?.reject(new Error("Shared track request cancelled."));
    try {
      const asset = await new Promise<PeerAsset>((resolve, reject) => {
        this.pending.set(id, { resolve, reject });
        signal.addEventListener("abort", cancel, { once: true });
        timer = setTimeout(
          () =>
            reject(new Error("The host took too long to prepare this track.")),
          180000,
        );
        this.peer.sendControl({
          type: "TRACK_REQUEST",
          id,
          kind,
          ...(track === undefined ? {} : { track }),
          ...(start === undefined ? {} : { start }),
        });
      });
      clearTimeout(timer);
      if (kind !== "audio" && asset.size > JSON_LIMIT)
        throw new Error("Shared subtitles or metadata are too large.");
      const bytes = new Uint8Array(asset.size);
      for (let start = 0; start < asset.size; start += RANGE_WINDOW) {
        const window = await this.reader.range(
          start,
          Math.min(RANGE_WINDOW, asset.size - start),
          signal,
          (offset, length, signal) =>
            this.peer.read(offset, length, signal, asset),
        );
        bytes.set(window, start);
      }
      return new Blob([bytes], { type: asset.mime });
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      this.pending.delete(id);
      try {
        this.peer.sendControl({ type: "TRACK_RELEASE", id });
      } catch {
        /* Closed peer already releases assets. */
      }
    }
  }
  async probe(): Promise<MediaProbe> {
    return normalizeProbe(
      JSON.parse(await (await this.request("probe")).text()),
    );
  }
  async subtitles(track: EmbeddedTrack): Promise<Cue[]> {
    const value = JSON.parse(
      await (await this.request("subtitles", track.index)).text(),
    );
    if (
      !Array.isArray(value) ||
      value.length > 100000 ||
      value.some(
        (cue) =>
          typeof cue.text !== "string" ||
          cue.text.length > 10000 ||
          !Number.isFinite(cue.start) ||
          cue.start < 0 ||
          !Number.isFinite(cue.end) ||
          cue.end < cue.start,
      )
    )
      throw new Error("Shared subtitle cues are invalid.");
    return value;
  }
  audioSegment(track: EmbeddedTrack, start: number): Promise<Blob> {
    return this.request("audio", track.index, start);
  }
  dispose = () => {
    if (this.controller.signal.aborted) return;
    for (const [id, pending] of this.pending) {
      try {
        this.peer.sendControl({ type: "TRACK_CANCEL", id });
      } catch {
        /* Peer closed. */
      }
      pending.reject(new Error("Shared tracks disconnected."));
    }
    this.controller.abort();
    if (this.peer.onControl === this.receive) this.peer.onControl = undefined;
  };
}
