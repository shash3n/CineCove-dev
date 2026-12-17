import { expect, it, vi } from "vitest";
import { turnIssuer, relayHostAllowed } from "../../scripts/spike-turn";
import { PairingStore } from "../../scripts/spike-signaling";
import { createHmac } from "node:crypto";

it("requires the host secret before a public tunnel can create relay-enabled rooms", () => {
  const env = {
    CINECOVE_TURN_KEY_ID: "key",
    CINECOVE_TURN_HOST_PASSWORD: "a-long-host-password",
  };
  expect(relayHostAllowed({}, undefined)).toBe(true);
  expect(relayHostAllowed({ CINECOVE_TURN_KEY_ID: "key" }, "anything")).toBe(
    false,
  );
  expect(relayHostAllowed(env, undefined)).toBe(false);
  expect(relayHostAllowed(env, "wrong")).toBe(false);
  expect(relayHostAllowed(env, env.CINECOVE_TURN_HOST_PASSWORD)).toBe(true);
});

it("issues bounded-lifetime credentials server-side and returns only ICE fields", async () => {
  const request = vi.fn(
    async () =>
      new Response(
        JSON.stringify({
          iceServers: [
            {
              urls: "turns:turn.cloudflare.com:443?transport=tcp",
              username: "temporary-user",
              credential: "temporary-password",
              extra: "discard",
            },
          ],
        }),
        { status: 201 },
      ),
  );
  const result = await turnIssuer(
    {
      CINECOVE_TURN_KEY_ID: "key-id",
      CINECOVE_TURN_API_TOKEN: "server-secret",
    },
    request,
  )();
  expect(request).toHaveBeenCalledWith(
    expect.stringContaining("/keys/key-id/credentials/"),
    expect.objectContaining({ body: '{"ttl":14400}' }),
  );
  expect(JSON.stringify(result)).not.toContain("server-secret");
  expect(JSON.stringify(result)).not.toContain("discard");
});

it("requires approval, caches issuance per role and rejects revoked access", async () => {
  const store = new PairingStore();
  const host = store.create(),
    guest = store.join(host.code);
  const issue = vi.fn(async () => [
    { urls: "turn:example.test", username: "u", credential: "p" },
  ]);
  await expect(store.ice(host.code, guest.guestToken, issue)).rejects.toThrow(
    "Approve",
  );
  expect(issue).not.toHaveBeenCalled();
  store.write(host.code, host.hostToken, "approve", {});
  await Promise.all([
    store.ice(host.code, guest.guestToken, issue),
    store.ice(host.code, guest.guestToken, issue),
  ]);
  expect(issue).toHaveBeenCalledTimes(1);
  await store.ice(host.code, host.hostToken, issue);
  expect(issue).toHaveBeenCalledTimes(2);
  store.write(host.code, host.hostToken, "reject", {});
  await expect(store.ice(host.code, guest.guestToken, issue)).rejects.toThrow(
    "credential",
  );
});

it("reports missing relay configuration and sanitizes provider failures", async () => {
  expect(await turnIssuer({})()).toEqual([]);
  const store = new PairingStore();
  const host = store.create(true);
  store.join(host.code);
  store.write(host.code, host.hostToken, "approve", {});
  await expect(
    store.ice(host.code, host.hostToken, async () => []),
  ).rejects.toThrow("TURN relay unavailable");
  const other = store.create();
  store.join(other.code);
  store.write(other.code, other.hostToken, "approve", {});
  const fail = vi.fn(async (): Promise<RTCIceServer[]> => {
    throw new Error("secret-provider-body");
  });
  await expect(store.ice(other.code, other.hostToken, fail)).rejects.toThrow(
    "TURN relay unavailable",
  );
  await expect(
    store.ice(other.code, other.hostToken, fail),
  ).rejects.not.toThrow("secret-provider-body");
  expect(fail).toHaveBeenCalledTimes(1);
});

it("issues unique coturn REST credentials with a four-hour expiry without contacting Cloudflare", async () => {
  const secret = "test-only-shared-secret-at-least-32-characters";
  const env = {
    CINECOVE_TURN_PROVIDER: "coturn",
    CINECOVE_TURN_AUTH_SECRET: secret,
    CINECOVE_TURN_URLS: JSON.stringify([
      "turn:192.168.1.50:3478?transport=udp",
      "turn:192.168.1.50:3478?transport=tcp",
    ]),
    CINECOVE_TURN_KEY_ID: "existing-cloudflare-key",
    CINECOVE_TURN_API_TOKEN: "existing-cloudflare-token",
  };
  const request = vi.fn();
  const issue = turnIssuer(env, request);
  const before = Math.floor(Date.now() / 1000) + 14400;
  const [first] = await issue(),
    [second] = await issue();
  expect(first.urls).toEqual(JSON.parse(env.CINECOVE_TURN_URLS));
  const expiry = Number(first.username!.split(":")[0]);
  expect(expiry).toBeGreaterThanOrEqual(before);
  expect(expiry).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) + 14400);
  expect(first.username).not.toBe(second.username);
  expect(first.credential).toBe(
    createHmac("sha1", secret).update(first.username!).digest("base64"),
  );
  expect(JSON.stringify(first)).not.toContain(secret);
  expect(JSON.stringify(first)).not.toContain(env.CINECOVE_TURN_API_TOKEN);
  expect(request).not.toHaveBeenCalled();
  for (let i = 2; i < 32; i++) await issue();
  await expect(issue()).rejects.toThrow("limit");
});

it("requires host authorization for coturn and rejects invalid local configuration without provider fallback", async () => {
  const env = {
    CINECOVE_TURN_PROVIDER: "coturn",
    CINECOVE_TURN_AUTH_SECRET: "x".repeat(32),
    CINECOVE_TURN_URLS: '["turn:192.168.1.50:3478"]',
  };
  expect(relayHostAllowed(env, "anything")).toBe(false);
  expect(
    relayHostAllowed(
      { ...env, CINECOVE_TURN_HOST_PASSWORD: "a-long-host-password" },
      "a-long-host-password",
    ),
  ).toBe(true);
  const request = vi.fn();
  await expect(
    turnIssuer({ ...env, CINECOVE_TURN_AUTH_SECRET: "short" }, request)(),
  ).rejects.toThrow("shared secret");
  await expect(
    turnIssuer({ ...env, CINECOVE_TURN_URLS: "not json" }, request)(),
  ).rejects.toThrow("JSON array");
  await expect(
    turnIssuer(
      { ...env, CINECOVE_TURN_URLS: '["https://example.test"]' },
      request,
    )(),
  ).rejects.toThrow("TURN addresses");
  await expect(
    turnIssuer({ ...env, CINECOVE_TURN_PROVIDER: "typo" }, request)(),
  ).rejects.toThrow("Unsupported");
  await expect(
    turnIssuer({ CINECOVE_TURN_URLS: env.CINECOVE_TURN_URLS }, request)(),
  ).rejects.toThrow("Incomplete");
  expect(request).not.toHaveBeenCalled();
});
