import { expect, it } from "vitest";
import { PairingStore } from "../../scripts/spike-signaling";

const offer = {
  type: "offer",
  sdp: "v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n",
};
const answer = { ...offer, type: "answer" };

it("withholds the offer until host approval and authenticates each role", () => {
  const store = new PairingStore();
  const host = store.create(false, "legacy"),
    guest = store.join(host.code);
  store.write(host.code, host.hostToken, "offer", {
    revision: 1,
    description: offer,
  });
  expect(store.state(host.code, guest.guestToken).offer).toBeUndefined();
  expect(() => store.state(host.code, "wrong-token")).toThrow("credential");
  expect(() =>
    store.write(host.code, guest.guestToken, "approve", {}),
  ).toThrow();
  expect(() =>
    store.write(host.code, guest.guestToken, "answer", {
      revision: 1,
      description: answer,
    }),
  ).toThrow("not allowed");
  store.write(host.code, host.hostToken, "approve", {});
  expect(store.state(host.code, guest.guestToken).offer).toEqual(offer);
  store.write(host.code, guest.guestToken, "answer", {
    revision: 1,
    description: answer,
  });
  expect(store.state(host.code, host.hostToken).answer).toEqual(answer);
  expect(
    JSON.stringify(store.state(host.code, guest.guestToken)),
  ).not.toContain(host.hostToken);
});

it("restarts signaling for the same guest after reload and rejects stale answers", () => {
  const store = new PairingStore();
  const host = store.create(false, "legacy"),
    guest = store.join(host.code);
  store.write(host.code, host.hostToken, "approve", {});
  expect(() => store.join(host.code)).toThrow("already has a guest");
  const resumed = store.join(host.code, guest.guestToken);
  expect(resumed.revision).toBe(2);
  expect(resumed.guestToken).toBe(guest.guestToken);
  expect(store.state(host.code, guest.guestToken)).toMatchObject({
    approved: true,
    revision: 2,
    offer: undefined,
  });
  expect(() =>
    store.write(host.code, guest.guestToken, "answer", {
      revision: 1,
      description: answer,
    }),
  ).toThrow("Pairing changed");
});

it("revokes a rejected guest and an ended room", () => {
  const store = new PairingStore();
  const host = store.create(false, "legacy"),
    guest = store.join(host.code);
  store.write(host.code, host.hostToken, "reject", {});
  expect(() => store.state(host.code, guest.guestToken)).toThrow("credential");
  expect(store.join(host.code).guestToken).not.toBe(guest.guestToken);
  store.write(host.code, host.hostToken, "end", {});
  expect(() => store.state(host.code, host.hostToken)).toThrow(
    "expired or unavailable",
  );
});

it("expires rooms and bounds the number retained in memory", () => {
  let now = 0;
  const store = new PairingStore(() => now);
  const host = store.create(false, "legacy");
  for (let i = 1; i < 32; i++) store.create(false, "legacy");
  expect(() => store.create(false, "legacy")).toThrow("Too many");
  now = 10 * 60 * 1000;
  expect(() => store.state(host.code, host.hostToken)).toThrow(
    "expired or unavailable",
  );
  expect(store.create(false, "legacy").code).toHaveLength(10);
});

it("allows a guest to leave and requires approval for its replacement", () => {
  const store = new PairingStore();
  const host = store.create(false, "legacy"),
    guest = store.join(host.code);
  store.write(host.code, host.hostToken, "approve", {});
  store.write(host.code, guest.guestToken, "leave", {});
  expect(() => store.state(host.code, guest.guestToken)).toThrow("credential");
  const replacement = store.join(host.code);
  expect(store.state(host.code, replacement.guestToken).approved).toBe(false);
});

it("gates trickled candidates by approval, revision, bounds and sequence", () => {
  const store = new PairingStore();
  const host = store.create(false, "legacy"),
    guest = store.join(host.code);
  const candidate = {
    candidate: "candidate:1 1 udp 1 192.0.2.1 1234 typ host",
    sdpMid: "0",
    sdpMLineIndex: 0,
    usernameFragment: "generation",
  };
  const batch = { revision: 1, offset: 0, candidates: [candidate] };
  store.write(host.code, host.hostToken, "offer", {
    revision: 1,
    description: offer,
  });
  store.write(host.code, host.hostToken, "candidates", batch);
  expect(store.state(host.code, guest.guestToken).candidates).toEqual([]);
  expect(() =>
    store.write(host.code, guest.guestToken, "candidates", batch),
  ).toThrow("approved connection description");
  store.write(host.code, host.hostToken, "approve", {});
  expect(store.state(host.code, guest.guestToken).candidates).toEqual([
    candidate,
  ]);
  store.write(host.code, guest.guestToken, "answer", {
    revision: 1,
    description: answer,
  });
  store.write(host.code, guest.guestToken, "candidates", batch);
  expect(store.state(host.code, host.hostToken).candidates).toEqual([
    candidate,
  ]);
  expect(() =>
    store.write(host.code, guest.guestToken, "candidates", batch),
  ).toThrow("sequence");
  expect(() =>
    store.write(host.code, host.hostToken, "candidates", {
      ...batch,
      offset: 1,
      candidates: Array(17).fill(candidate),
    }),
  ).toThrow("batch size");
  expect(() =>
    store.write(host.code, host.hostToken, "candidates", {
      ...batch,
      offset: 1,
      candidates: [{ candidate: "x".repeat(2049) }],
    }),
  ).toThrow("Invalid ICE candidate");
  store.join(host.code, guest.guestToken);
  expect(store.state(host.code, host.hostToken).candidates).toEqual([]);
  expect(store.state(host.code, guest.guestToken).candidates).toEqual([]);
  expect(() =>
    store.write(host.code, host.hostToken, "candidates", batch),
  ).toThrow("Pairing changed");
});

it("enforces selected viewing duration from first approval across reconnects and guest replacements", async () => {
  let now = 0;
  const store = new PairingStore(() => now);
  for (const duration of [0, -1, 241, 1.5, "60", null])
    expect(() => store.create(false, "trystero", duration)).toThrow("duration");
  const host = store.create(false, "trystero", 30);
  const guest = store.join(host.code);
  now = 60000;
  store.write(host.code, host.hostToken, "approve", {});
  const deadline = 31 * 60000;
  expect(store.state(host.code, guest.guestToken)).toMatchObject({
    expiresAt: deadline,
    joinExpiresAt: 10 * 60000,
  });
  now = 2 * 60000;
  store.write(host.code, guest.guestToken, "reconnect", { revision: 1 });
  store.write(host.code, host.hostToken, "reject", {});
  const replacement = store.join(host.code);
  store.write(host.code, host.hostToken, "approve", {});
  expect(store.state(host.code, replacement.guestToken).expiresAt).toBe(
    deadline,
  );
  now = deadline;
  expect(() => store.state(host.code, host.hostToken)).toThrow("expired");
  await expect(
    store.ice(host.code, replacement.guestToken, async () => []),
  ).rejects.toThrow("expired");
});

it("host locks new admission while allowing an approved guest to resume, then revokes removal and end", () => {
  const store = new PairingStore();
  const host = store.create();
  store.write(host.code, host.hostToken, "lock", { locked: true });
  expect(() => store.join(host.code)).toThrow("locked");
  store.write(host.code, host.hostToken, "lock", { locked: false });
  const guest = store.join(host.code);
  expect(() =>
    store.write(host.code, guest.guestToken, "lock", { locked: true }),
  ).toThrow();
  expect(() => store.write(host.code, guest.guestToken, "end", {})).toThrow();
  store.write(host.code, host.hostToken, "approve", {});
  store.write(host.code, host.hostToken, "lock", { locked: true });
  expect(store.join(host.code, guest.guestToken).guestToken).toBe(
    guest.guestToken,
  );
  store.write(host.code, host.hostToken, "reject", {});
  expect(() => store.join(host.code, guest.guestToken)).toThrow("locked");
  expect(() =>
    store.write(host.code, guest.guestToken, "reconnect", { revision: 2 }),
  ).toThrow("credential");
  store.write(host.code, host.hostToken, "end", {});
  expect(() => store.state(host.code, host.hostToken)).toThrow("expired");
});

it("reconnect requires an approved guest and current revision, rotating secrets without duplicate generations", () => {
  const store = new PairingStore();
  const host = store.create(),
    guest = store.join(host.code);
  expect(() =>
    store.write(host.code, guest.guestToken, "reconnect", { revision: 1 }),
  ).toThrow();
  store.write(host.code, host.hostToken, "approve", {});
  const before = store.state(host.code, guest.guestToken);
  expect(() =>
    store.write(host.code, host.hostToken, "reconnect", { revision: 1 }),
  ).toThrow();
  store.write(host.code, guest.guestToken, "reconnect", { revision: 1 });
  const after = store.state(host.code, guest.guestToken);
  expect(after.revision).toBe(2);
  expect(after.transportSecret).not.toBe(before.transportSecret);
  expect(after.expiresAt).toBe(before.expiresAt);
  expect(() =>
    store.write(host.code, guest.guestToken, "reconnect", { revision: 1 }),
  ).toThrow("already changed");
  expect(store.state(host.code, guest.guestToken).revision).toBe(2);
  expect(() => store.messages(host.code, guest.guestToken, 1, 0)).toThrow(
    "access",
  );
});

it("renews admission after invitation expiry without changing an active transport or viewing deadline", async () => {
  let now = 0;
  const store = new PairingStore(() => now);
  const host = store.create(false, "trystero", 30),
    guest = store.join(host.code);
  store.write(host.code, host.hostToken, "approve", {});
  const before = store.state(host.code, host.hostToken);
  const issued = [{ urls: "turn:relay.example:3478" }];
  await store.ice(host.code, guest.guestToken, async () => issued);
  now = 11 * 60000;
  const renewed = store.renew(host.code, host.hostToken);
  expect(renewed.invitationCode).not.toBe(host.code);
  expect(renewed.joinExpiresAt).toBe(21 * 60000);
  expect(store.state(host.code, host.hostToken)).toMatchObject({
    expiresAt: before.expiresAt,
    revision: before.revision,
    transportSecret: before.transportSecret,
    approved: true,
    invitationCode: renewed.invitationCode,
  });
  expect(
    await store.ice(host.code, guest.guestToken, async () => {
      throw new Error("must use cached issuance");
    }),
  ).toMatchObject({ iceServers: issued });
  expect(store.messages(host.code, guest.guestToken, 1, 0).messages).toEqual(
    [],
  );
  expect(() => store.join(host.code)).toThrow("unavailable");
  expect(() => store.join(renewed.invitationCode)).toThrow(
    "already has a guest",
  );
  expect(store.join(host.code, guest.guestToken).sessionCode).toBe(host.code);
  store.write(host.code, host.hostToken, "reject", {});
  const replacement = store.join(renewed.invitationCode);
  expect(replacement.sessionCode).toBe(host.code);
  expect(store.state(host.code, replacement.guestToken).approved).toBe(false);
  store.write(host.code, host.hostToken, "approve", {});
  expect(store.state(host.code, replacement.guestToken).expiresAt).toBe(
    before.expiresAt,
  );
});

it("renewal requires the host, preserves locking and cannot extend or revive the viewing session", () => {
  let now = 0;
  const store = new PairingStore(() => now);
  const host = store.create(false, "trystero", 15),
    guest = store.join(host.code);
  expect(() => store.renew(host.code, "wrong")).toThrow("credential");
  expect(() => store.renew(host.code, guest.guestToken)).toThrow(
    "Only the host",
  );
  store.write(host.code, host.hostToken, "approve", {});
  store.write(host.code, host.hostToken, "lock", { locked: true });
  now = 14 * 60000;
  const renewed = store.renew(host.code, host.hostToken);
  expect(renewed.joinExpiresAt).toBe(15 * 60000);
  store.write(host.code, host.hostToken, "reject", {});
  expect(() => store.join(renewed.invitationCode)).toThrow("locked");
  now = 15 * 60000;
  expect(() => store.renew(host.code, host.hostToken)).toThrow("expired");
  expect(() => store.join(renewed.invitationCode)).toThrow("expired");
});

it("renews a waiting invitation, invalidates all prior invitations, and cleans up on end", () => {
  let now = 0;
  const store = new PairingStore(() => now);
  const host = store.create();
  now = 9 * 60000;
  const first = store.renew(host.code, host.hostToken);
  now = 11 * 60000;
  const second = store.renew(host.code, host.hostToken);
  expect(second.joinExpiresAt).toBe(21 * 60000);
  expect(() => store.join(host.code)).toThrow("unavailable");
  expect(() => store.join(first.invitationCode)).toThrow("unavailable");
  const guest = store.join(second.invitationCode);
  expect(guest.sessionCode).toBe(host.code);
  expect(store.state(host.code, guest.guestToken).approved).toBe(false);
  store.write(host.code, host.hostToken, "end", {});
  expect(() => store.join(second.invitationCode)).toThrow("unavailable");
  const legacy = store.create(false, "legacy");
  expect(() => store.renew(legacy.code, legacy.hostToken)).toThrow("Trystero");
});
