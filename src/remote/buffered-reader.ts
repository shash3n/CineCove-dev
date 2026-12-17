import { CHUNK_SIZE, MAX_READS } from "./peer";
import { ReadWindow, RANGE_WINDOW } from "./read-window";

const CACHE_LIMIT = 16 * 1024 * 1024;
const MIN_AHEAD = RANGE_WINDOW * 2;
const MAX_AHEAD = 8 * 1024 * 1024;
type Pending = {
  controller: AbortController;
  promise: Promise<Uint8Array>;
  users: number;
};

// One ephemeral cache per approved source. Never persist capability-bound bytes.
export class BufferedMediaReader {
  private cache = new Map<number, Uint8Array>();
  private pending = new Map<number, Pending>();
  private cacheBytes = 0;
  private ahead?: AbortController;
  private next = 0;
  private frontier = 0;
  private aheadEnd = 0;
  private disposed = false;
  private throughput = 0;
  private received = 0;
  private hits = 0;

  constructor(
    private reader: ReadWindow,
    private size: number,
  ) {}

  diagnostics() {
    return {
      cacheBytes: this.cacheBytes,
      cacheLimitBytes: CACHE_LIMIT,
      cacheHits: this.hits,
      networkBytes: this.received,
      throughputBytesPerSecond: Math.round(this.throughput),
      readAheadBytes: this.target(),
    };
  }

  private target() {
    return Math.min(MAX_AHEAD, Math.max(MIN_AHEAD, this.throughput * 2));
  }

  private load(start: number, signal: AbortSignal, speculative = false) {
    if (signal.aborted || this.disposed)
      return Promise.reject<Uint8Array>(new Error("Read cancelled"));
    const cached = this.cache.get(start);
    if (cached) {
      this.hits++;
      this.cache.delete(start);
      this.cache.set(start, cached);
      return Promise.resolve(cached);
    }
    let task = this.pending.get(start);
    if (!task) {
      const controller = new AbortController();
      task = {
        controller,
        users: 0,
        promise: this.reader
          .range(
            start,
            Math.min(CHUNK_SIZE, this.size - start),
            controller.signal,
            undefined,
            speculative ? 1 : 0,
          )
          .then((bytes) => {
            if (!controller.signal.aborted && !this.disposed) {
              this.received += bytes.byteLength;
              this.cache.set(start, bytes);
              this.cacheBytes += bytes.byteLength;
              while (this.cacheBytes > CACHE_LIMIT) {
                const oldest = this.cache.keys().next().value!;
                this.cacheBytes -= this.cache.get(oldest)!.byteLength;
                this.cache.delete(oldest);
              }
            }
            return bytes;
          })
          .finally(() => {
            if (this.pending.get(start) === task) this.pending.delete(start);
          }),
      };
      this.pending.set(start, task);
    }
    const shared = task;
    shared.users++;
    return new Promise<Uint8Array>((resolve, reject) => {
      let finished = false;
      const finish = () => {
        if (finished) return false;
        finished = true;
        signal.removeEventListener("abort", abort);
        if (--shared.users === 0) {
          // Remove synchronously so a seek can immediately request this chunk again.
          if (this.pending.get(start) === shared) this.pending.delete(start);
          shared.controller.abort();
        }
        return true;
      };
      const abort = () => {
        if (finish()) reject(new Error("Read cancelled"));
      };
      signal.addEventListener("abort", abort, { once: true });
      shared.promise.then(
        (bytes) => {
          if (finish()) resolve(bytes);
        },
        (error: unknown) => {
          if (finish()) reject(error);
        },
      );
    });
  }

  async range(start: number, length: number, signal: AbortSignal) {
    if (
      !Number.isSafeInteger(start) ||
      start < 0 ||
      !Number.isInteger(length) ||
      length < 1 ||
      length > RANGE_WINDOW ||
      start + length > this.size
    )
      throw new Error("Invalid media range");
    const first = Math.floor(start / CHUNK_SIZE) * CHUNK_SIZE;
    // A different playback position supersedes old speculative work. Concurrent
    // metadata HTTP ranges retain their own demand reads.
    if (start !== this.frontier) {
      this.ahead?.abort();
      this.ahead = undefined;
    }
    const started = performance.now(),
      before = this.received;
    const bytes = new Uint8Array(length);
    const reads = [];
    for (let offset = first; offset < start + length; offset += CHUNK_SIZE) {
      const chunkStart = offset;
      reads.push(
        this.load(chunkStart, signal).then((chunk) => {
          const from = Math.max(start, chunkStart);
          const end = Math.min(start + length, chunkStart + chunk.length);
          bytes.set(
            chunk.subarray(from - chunkStart, end - chunkStart),
            from - start,
          );
        }),
      );
    }
    await Promise.all(reads);
    if (signal.aborted || this.disposed) throw new Error("Read cancelled");
    const transferred = this.received - before;
    if (transferred > 0) {
      const rate =
        (transferred * 1000) / Math.max(1, performance.now() - started);
      this.throughput = this.throughput
        ? this.throughput * 0.75 + rate * 0.25
        : rate;
    }
    this.frontier = start + length;
    this.prefetch(this.frontier, signal);
    return bytes;
  }

  private prefetch(offset: number, demandSignal: AbortSignal) {
    if (this.ahead && !this.ahead.signal.aborted) {
      this.aheadEnd = Math.min(this.size, offset + this.target());
      return;
    }
    const controller = new AbortController();
    this.ahead = controller;
    const cancel = () => controller.abort();
    demandSignal.addEventListener("abort", cancel, { once: true });
    this.next = Math.ceil(offset / CHUNK_SIZE) * CHUNK_SIZE;
    this.aheadEnd = Math.min(this.size, offset + this.target());
    const pump = async () => {
      while (
        !controller.signal.aborted &&
        !this.disposed &&
        this.next < this.aheadEnd
      ) {
        const start = this.next;
        this.next += CHUNK_SIZE;
        try {
          await this.load(start, controller.signal, true);
        } catch {
          break;
        } // Demand reads surface failures; speculative reads never end playback.
      }
    };
    void Promise.all(Array.from({ length: MAX_READS }, pump)).finally(() => {
      demandSignal.removeEventListener("abort", cancel);
      if (this.ahead === controller) this.ahead = undefined;
    });
  }

  dispose() {
    this.disposed = true;
    this.ahead?.abort();
    for (const task of this.pending.values()) task.controller.abort();
    this.pending.clear();
    this.cache.clear();
    this.cacheBytes = 0;
  }
}
