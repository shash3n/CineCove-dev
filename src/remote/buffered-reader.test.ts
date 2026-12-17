import { afterEach, expect, it, vi } from "vitest";
import { BufferedMediaReader } from "./buffered-reader";
import { ReadWindow, RANGE_WINDOW } from "./read-window";
import { CHUNK_SIZE } from "./peer";

afterEach(() => vi.useRealTimers());
const controller = () => new AbortController();

it("reuses aligned chunks for overlapping HTTP ranges without changing bytes", async () => {
  const calls: number[] = [];
  const reader = new BufferedMediaReader(
    new ReadWindow(async (start, length) => {
      calls.push(start);
      return Uint8Array.from({ length }, (_, i) => (start + i) % 251).buffer;
    }),
    3 * RANGE_WINDOW,
  );
  const signal = controller().signal;
  const first = await reader.range(33, 1000, signal);
  const second = await reader.range(50, 500, signal);
  expect(second).toEqual(first.subarray(17, 517));
  expect(calls.filter((start) => start === 0)).toHaveLength(1);
  expect(reader.diagnostics().cacheHits).toBeGreaterThan(0);
  reader.dispose();
});

it("rolls speculative reads forward without waiting for the slowest chunk", async () => {
  vi.useFakeTimers();
  const starts: number[] = [];
  let active = 0,
    peak = 0;
  const reader = new BufferedMediaReader(
    new ReadWindow(async (start, length) => {
      starts.push(start);
      peak = Math.max(peak, ++active);
      await new Promise((resolve) =>
        setTimeout(resolve, start === CHUNK_SIZE ? 500 : 10),
      );
      active--;
      return new ArrayBuffer(length);
    }),
    RANGE_WINDOW * 10,
  );
  const signal = controller().signal;
  const result = reader.range(0, CHUNK_SIZE, signal);
  await vi.advanceTimersByTimeAsync(100);
  await result;
  expect(starts).toContain(CHUNK_SIZE * 17);
  expect(active).toBeGreaterThan(0);
  expect(peak).toBeLessThanOrEqual(16);
  reader.dispose();
  await vi.runAllTimersAsync();
});

it("cancels shared network work only when all interested ranges leave", async () => {
  vi.useFakeTimers();
  let cancelled = 0;
  const reader = new BufferedMediaReader(
    new ReadWindow(
      (_, length, signal) =>
        new Promise<ArrayBuffer>((resolve, reject) => {
          const timer = setTimeout(() => resolve(new ArrayBuffer(length)), 100);
          signal.addEventListener(
            "abort",
            () => {
              cancelled++;
              clearTimeout(timer);
              reject(new Error("Cancelled"));
            },
            { once: true },
          );
        }),
    ),
    RANGE_WINDOW,
  );
  const a = controller(),
    b = controller();
  const results = Promise.allSettled([
    reader.range(0, CHUNK_SIZE, a.signal),
    reader.range(0, CHUNK_SIZE, b.signal),
  ]);
  await vi.advanceTimersByTimeAsync(0);
  a.abort();
  expect(cancelled).toBe(0);
  b.abort();
  await vi.runAllTimersAsync();
  expect((await results).map((r) => r.status)).toEqual([
    "rejected",
    "rejected",
  ]);
  expect(cancelled).toBe(1);
  reader.dispose();
});

it("bounds cached bytes and releases them on revocation", async () => {
  const reader = new BufferedMediaReader(
    new ReadWindow(async (_, length) => new ArrayBuffer(length)),
    20 * 1024 * 1024,
  );
  const signal = controller().signal;
  for (let start = 0; start < 18 * 1024 * 1024; start += RANGE_WINDOW)
    await reader.range(start, RANGE_WINDOW, signal);
  const stats = reader.diagnostics();
  expect(stats.cacheBytes).toBeGreaterThan(0);
  expect(stats.cacheBytes).toBeLessThanOrEqual(stats.cacheLimitBytes);
  reader.dispose();
  expect(reader.diagnostics().cacheBytes).toBe(0);
  await expect(reader.range(0, 1, signal)).rejects.toThrow("cancelled");
});
