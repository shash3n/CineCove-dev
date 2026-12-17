import { afterEach, expect, it, vi } from "vitest";
import {
  pairRequest,
  pairingUrl,
  PairingRequestError,
  retryablePairingError,
} from "./pairing";
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it("distinguishes a tunnel HTML failure from a real authorization rejection", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response("sensitive proxy content", {
          status: 403,
          headers: { "Content-Type": "text/html" },
        }),
    ),
  );
  let error: unknown;
  try {
    await pairRequest("state");
  } catch (caught) {
    error = caught;
  }
  expect(error).toMatchObject({ status: 403, authoritative: false });
  expect(retryablePairingError(error)).toBe(true);
  expect(String(error)).not.toContain("sensitive");
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(
          JSON.stringify({ error: "Pairing credential is no longer valid." }),
          {
            status: 401,
            headers: {
              "Content-Type": "application/json",
              "X-CineCove-Pairing": "1",
            },
          },
        ),
    ),
  );
  try {
    await pairRequest("state");
  } catch (caught) {
    error = caught;
  }
  expect(error).toBeInstanceOf(PairingRequestError);
  expect(error).toMatchObject({ status: 401, authoritative: true });
  expect(retryablePairingError(error)).toBe(false);
});

it("classifies network failures without copying browser error messages", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      throw new TypeError("private network details");
    }),
  );
  await expect(pairRequest("state")).rejects.toMatchObject({
    kind: "network",
    message: "Pairing service could not be reached.",
  });
});

it("uses the configured admission endpoint without cookies or redirected credentials", async () => {
  expect(pairingUrl("state")).toBe("/remote-spike/pair/state");
  expect(
    pairingUrl(
      "state?code=123",
      "https://admission.example/remote-spike/pair/",
    ),
  ).toBe("https://admission.example/remote-spike/pair/state?code=123");
  for (const value of [
    "http://public.example/api",
    "https://user:secret@example.com/api",
    "https://example.com/api?secret=value",
    "https://example.com/api#value",
    "file:///private",
    "relative/path",
  ])
    expect(() => pairingUrl("state", value)).toThrow();
  expect(
    pairingUrl("state", "http://127.0.0.1:5199/remote-spike/pair"),
  ).toContain("5199");
  vi.stubEnv(
    "VITE_REMOTE_ADMISSION_URL",
    "https://admission.example/remote-spike/pair",
  );
  const request = vi.fn(
    async () =>
      new Response("{}", { headers: { "Content-Type": "application/json" } }),
  );
  vi.stubGlobal("fetch", request);
  await pairRequest("state?code=123", undefined, "participant-token");
  expect(request).toHaveBeenCalledWith(
    "https://admission.example/remote-spike/pair/state?code=123",
    expect.objectContaining({
      credentials: "omit",
      redirect: "error",
      headers: expect.objectContaining({
        Authorization: "Bearer participant-token",
      }),
    }),
  );
});
