import { expect, it, vi } from "vitest";
import { RangePeer, MAX_READS } from "./peer";
import type { RangeTransport } from "./peer";
import { ReadWindow } from "./read-window";
import { RemoteTrackHost, RemoteTrackClient } from "./tracks";
import type { TrackMediaService, MediaProbe } from "../lib/embedded";

const tracks: MediaProbe = {
  width: 320,
  height: 180,
  duration: 240,
  tracks: [
    {
      index: 1,
      type: "audio",
      codec: "aac",
      language: "eng",
      title: "English",
      default: true,
      supported: true,
    },
    {
      index: 2,
      type: "subtitle",
      codec: "srt",
      language: "eng",
      title: "Captions",
      default: false,
      supported: true,
    },
  ],
};

async function setup() {
  const hostWire: RangeTransport = {
    pc: undefined,
    readyState: "open",
    bufferedAmount: 0,
    send(data) {
      queueMicrotask(() => guestWire.onMessage?.(data));
    },
    close() {},
  };
  const guestWire: RangeTransport = {
    pc: undefined,
    readyState: "open",
    bufferedAmount: 0,
    send(data) {
      queueMicrotask(() => hostWire.onMessage?.(data));
    },
    close() {},
  };
  const file = new File(
    [new Uint8Array(1024 * 1024).fill(17)],
    "selected.mp4",
    { type: "video/mp4" },
  );
  const host = new RangePeer(
    file,
    [],
    () => {},
    () => {},
    "all",
    hostWire,
  );
  const guest = new RangePeer(
    undefined,
    [],
    () => {},
    () => {},
    "all",
    guestWire,
  );
  const engine: TrackMediaService = {
    probe: vi.fn(async () => tracks),
    subtitles: vi.fn(async () => [
      { start: 0, end: 2, text: "Private caption" },
    ]),
    audioSegment: vi.fn(
      async () =>
        new Blob([new Uint8Array(160000).fill(29)], { type: "audio/mp4" }),
    ),
    dispose: vi.fn(),
  };
  const provider = new RemoteTrackHost(host, file, engine);
  const reader = new ReadWindow((start, length, signal) =>
    guest.read(start, length, signal),
  );
  const controller = new AbortController();
  const client = new RemoteTrackClient(guest, reader, controller.signal);
  hostWire.onOpen?.();
  await Promise.resolve();
  return {
    host,
    guest,
    engine,
    provider,
    reader,
    controller,
    client,
    close() {
      controller.abort();
      client.dispose();
      provider.dispose();
      host.close();
      guest.close();
    },
  };
}

it("shares selected-file track metadata, captions, and bounded audio through the peer", async () => {
  const pair = await setup();
  try {
    expect(await pair.client.probe()).toEqual(tracks);
    expect(await pair.client.subtitles(tracks.tracks[1])).toEqual([
      { start: 0, end: 2, text: "Private caption" },
    ]);
    const audio = await pair.client.audioSegment(tracks.tracks[0], 120);
    expect(audio.type).toBe("audio/mp4");
    expect(
      new Uint8Array(await audio.arrayBuffer()).every((byte) => byte === 29),
    ).toBe(true);
    expect(pair.engine.audioSegment).toHaveBeenCalledWith(
      tracks.tracks[0],
      120,
      120,
    );
    // Temporary assets have been released; subsequent requests still succeed.
    expect((await pair.client.audioSegment(tracks.tracks[0], 0)).size).toBe(
      160000,
    );
  } finally {
    pair.close();
  }
});

it("shares one network-read budget between original video and track assets", async () => {
  const pair = await setup();
  try {
    const [video, audio] = await Promise.all([
      Promise.all(
        Array.from({ length: 4 }, (_, index) =>
          pair.reader.range(index * 100000, 100000, pair.controller.signal),
        ),
      ),
      pair.client.audioSegment(tracks.tracks[0], 0),
    ]);
    expect(video.every((bytes) => bytes.every((byte) => byte === 17))).toBe(
      true,
    );
    expect(audio.size).toBe(160000);
    expect(pair.guest.peakPending).toBeLessThanOrEqual(MAX_READS);
    expect(pair.host.lastError).toBe("");
  } finally {
    pair.close();
  }
});

it("rejects unavailable track IDs and invalid audio positions without disconnecting video", async () => {
  const pair = await setup();
  try {
    await expect(
      pair.client.subtitles({ ...tracks.tracks[1], index: 99 }),
    ).rejects.toThrow("could not be prepared");
    await expect(
      pair.client.audioSegment(tracks.tracks[0], -1),
    ).rejects.toThrow("could not be prepared");
    expect(pair.engine.subtitles).not.toHaveBeenCalled();
    expect(pair.engine.audioSegment).not.toHaveBeenCalled();
    expect(pair.host.lastError).toBe("");
    expect(
      Array.from(await pair.reader.range(0, 4, pair.controller.signal)),
    ).toEqual([17, 17, 17, 17]);
    pair.controller.abort();
    await expect(pair.client.probe()).rejects.toThrow("unavailable");
  } finally {
    pair.close();
  }
});
