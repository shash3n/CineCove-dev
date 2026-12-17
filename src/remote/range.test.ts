import { describe, expect, it } from "vitest";
// This module is also loaded directly by the scoped Service Worker.
// @ts-expect-error Shared browser JavaScript module.
import { parseRange } from "../../public/remote-spike/range.js";

describe("remote HTTP byte ranges", () => {
  it.each([
    [null, 100, { start: 0, end: 99, partial: false }],
    [null, 0, { start: 0, end: -1, partial: false }],
    ["bytes=0-0", 100, { start: 0, end: 0, partial: true }],
    ["bytes=50-", 100, { start: 50, end: 99, partial: true }],
    ["bytes=50-999", 100, { start: 50, end: 99, partial: true }],
    ["bytes=-20", 100, { start: 80, end: 99, partial: true }],
    ["bytes=-200", 100, { start: 0, end: 99, partial: true }],
  ])("parses %s for %s bytes", (header, size, result) => {
    expect(parseRange(header, size)).toEqual(result);
  });
  it.each([
    "bytes=100-",
    "bytes=9-2",
    "bytes=-0",
    "bytes=-",
    "bytes=0-1,5-6",
    "items=0-1",
    "bytes=9007199254740992-",
    "bytes=a-b",
  ])("rejects %s", (header) => {
    expect(parseRange(header, 100)).toBeNull();
  });
  it("rejects ranges on an empty file", () => {
    expect(parseRange("bytes=0-", 0)).toBeNull();
  });
});
