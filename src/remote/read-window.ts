import { CHUNK_SIZE, MAX_READS } from "./peer";

export const RANGE_WINDOW = CHUNK_SIZE * MAX_READS;
type Read = (
  start: number,
  length: number,
  signal: AbortSignal,
) => Promise<ArrayBuffer>;

// Shared by every HTTP range on one peer: cap network work, not each range.
export class ReadWindow {
  private active = 0;
  private queue: { run: () => void; priority: number }[] = [];
  constructor(private read: Read) {}

  private chunk(
    start: number,
    length: number,
    signal: AbortSignal,
    read = this.read,
    priority = 0,
  ) {
    return new Promise<ArrayBuffer>((resolve, reject) => {
      const abort = () => {
        const index = this.queue.findIndex((task) => task.run === run);
        if (index !== -1) this.queue.splice(index, 1);
        reject(new Error("Read cancelled"));
      };
      const run = () => {
        signal.removeEventListener("abort", abort);
        if (signal.aborted) {
          abort();
          return;
        }
        this.active++;
        void Promise.resolve()
          .then(() => read(start, length, signal))
          .then(resolve, reject)
          .finally(() => {
            this.active--;
            this.queue.shift()?.run();
          });
      };
      if (signal.aborted) {
        abort();
        return;
      }
      if (this.active < MAX_READS) run();
      else if (this.queue.length >= MAX_READS * 4)
        reject(new Error("Read queue full"));
      else {
        this.queue.push({ run, priority });
        this.queue.sort((a, b) => a.priority - b.priority);
        signal.addEventListener("abort", abort, { once: true });
      }
    });
  }

  async range(
    start: number,
    length: number,
    signal: AbortSignal,
    read = this.read,
    priority = 0,
  ) {
    if (
      !Number.isSafeInteger(start) ||
      start < 0 ||
      !Number.isInteger(length) ||
      length < 1 ||
      length > RANGE_WINDOW
    )
      throw new Error("Invalid range window");
    const bytes = new Uint8Array(length);
    const reads = [];
    for (let offset = 0; offset < length; offset += CHUNK_SIZE) {
      reads.push(
        this.chunk(
          start + offset,
          Math.min(CHUNK_SIZE, length - offset),
          signal,
          read,
          priority,
        ).then((chunk) => bytes.set(new Uint8Array(chunk), offset)),
      );
    }
    await Promise.all(reads);
    return bytes;
  }
}
