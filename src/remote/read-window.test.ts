import { afterEach, expect, it, vi } from "vitest";
import { ReadWindow, RANGE_WINDOW } from "./read-window";
import { CHUNK_SIZE } from "./peer";
afterEach(() => vi.useRealTimers());

it("fills a 255 KiB window in one simulated network round trip and preserves order", async () => {
  vi.useFakeTimers();
  let active = 0,
    peak = 0;
  const reader = new ReadWindow(async (start, length) => {
    peak = Math.max(peak, ++active);
    await new Promise((resolve) => setTimeout(resolve, 100));
    active--;
    return new Uint8Array(length).fill(start / CHUNK_SIZE).buffer;
  });
  const result = reader.range(0, RANGE_WINDOW, new AbortController().signal);
  await vi.advanceTimersByTimeAsync(100);
  const bytes = await result;
  expect(peak).toBe(16);
  for (let i = 0; i < bytes.length; i++)
    expect(bytes[i]).toBe(Math.floor(i / CHUNK_SIZE));
});

it("shares the concurrency limit across four ranges and removes cancelled queued work", async () => {
  vi.useFakeTimers();
  let active = 0,
    peak = 0;
  const starts: number[] = [];
  const reader = new ReadWindow(async (start, length) => {
    starts.push(start);
    peak = Math.max(peak, ++active);
    await new Promise((resolve) => setTimeout(resolve, 100));
    active--;
    return new ArrayBuffer(length);
  });
  const controllers = Array.from({ length: 4 }, () => new AbortController());
  const results = Promise.allSettled(
    controllers.map((c, i) =>
      reader.range(i * RANGE_WINDOW, RANGE_WINDOW, c.signal),
    ),
  );
  controllers[1].abort();
  await vi.runAllTimersAsync();
  expect((await results).map((r) => r.status)).toEqual([
    "fulfilled",
    "rejected",
    "fulfilled",
    "fulfilled",
  ]);
  expect(peak).toBe(16);
  expect(
    starts.some((start) => start >= RANGE_WINDOW && start < 2 * RANGE_WINDOW),
  ).toBe(false);
});
