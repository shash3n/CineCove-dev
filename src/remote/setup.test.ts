import { afterEach, expect, it, vi } from "vitest";
import {
  parseDescription,
  parseIceServers,
  setupErrorMessage,
  withTimeout,
} from "./setup";

afterEach(() => vi.useRealTimers());

it("identifies an offer pasted into the ICE field without echoing its contents", () => {
  const value = JSON.stringify({ type: "offer", sdp: "private-session-data" });
  expect(() => parseIceServers(value)).toThrow(
    "Paste the host offer into Paste peer description",
  );
  try {
    parseIceServers(value);
  } catch (error) {
    expect(setupErrorMessage(error)).not.toContain("private-session-data");
  }
});

it("rejects incomplete and wrong-role descriptions", () => {
  expect(() => parseDescription("", "offer")).toThrow("Paste the peer's offer");
  expect(() => parseDescription("{incomplete", "offer")).toThrow(
    "not valid JSON",
  );
  expect(() =>
    parseDescription(
      JSON.stringify({
        type: "answer",
        sdp: "v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n",
      }),
      "offer",
    ),
  ).toThrow("Expected a offer");
  expect(() =>
    parseDescription('{"type":"offer","sdp":"v=0"}', "offer"),
  ).toThrow("data-channel session");
});

it("accepts a valid data-channel offer and ICE configuration", () => {
  const offer = {
    type: "offer",
    sdp: "v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n",
  };
  expect(parseDescription(JSON.stringify(offer), "offer")).toEqual(offer);
  expect(parseIceServers("[]")).toEqual([]);
  expect(
    parseIceServers('[{"urls":"stun:stun.l.google.com:19302"}]'),
  ).toHaveLength(1);
  expect(() => parseIceServers('[{"urls":"https://invalid"}]')).toThrow(
    "must use",
  );
});

it("bounds a hung setup operation", async () => {
  vi.useFakeTimers();
  const result = withTimeout(new Promise(() => {}), 10000, "Worker timed out");
  const assertion = expect(result).rejects.toThrow("Worker timed out");
  await vi.advanceTimersByTimeAsync(10000);
  await assertion;
  expect(vi.getTimerCount()).toBe(0);
});

it("keeps browser errors from echoing pasted SDP or credentials", () => {
  const error = new Error("private-session-data");
  error.name = "OperationError";
  expect(setupErrorMessage(error)).toContain("OperationError");
  expect(setupErrorMessage(error)).not.toContain("private-session-data");
});
