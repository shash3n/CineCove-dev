import { expect, it } from "vitest";
import { PairingStore } from "../../scripts/spike-signaling";

it("keeps approved viewing alive after invitation expiry without extending the viewing deadline", () => {
  let now = 0;
  const store = new PairingStore(() => now);
  const host = store.create(),
    guest = store.join(host.code);
  store.write(host.code, host.hostToken, "approve", {});
  now = 11 * 60 * 1000;
  expect(store.state(host.code, guest.guestToken).approved).toBe(true);
  expect(store.messages(host.code, guest.guestToken, 1, 0).messages).toEqual(
    [],
  );
  store.join(host.code, guest.guestToken);
  store.write(host.code, host.hostToken, "reject", {});
  expect(() => store.join(host.code)).toThrow("invitation");

  const second = store.create(),
    viewer = store.join(second.code);
  store.write(second.code, second.hostToken, "approve", {});
  now += 4 * 60 * 60 * 1000 - 1;
  store.write(second.code, second.hostToken, "approve", {});
  expect(store.state(second.code, viewer.guestToken).approved).toBe(true);
  now++;
  expect(() => store.state(second.code, viewer.guestToken)).toThrow("expired");
});

it("releases acknowledged signaling without losing unread messages or relaxing queue limits", () => {
  const store = new PairingStore();
  const host = store.create(),
    guest = store.join(host.code);
  store.write(host.code, host.hostToken, "approve", {});
  const packet = {
    revision: 1,
    topic: "a".repeat(40),
    message: "announcement",
  };
  let cursor = 0;
  for (let i = 0; i < 600; i++) {
    store.write(host.code, host.hostToken, "signal", packet);
    const batch = store.messages(host.code, guest.guestToken, 1, cursor);
    expect(batch.messages).toHaveLength(1);
    expect(store.messages(host.code, guest.guestToken, 1, cursor)).toEqual(
      batch,
    );
    cursor = batch.cursor;
  }
  expect(
    store.messages(host.code, guest.guestToken, 1, cursor).messages,
  ).toEqual([]);
  expect(() =>
    store.messages(host.code, guest.guestToken, 1, cursor - 1),
  ).toThrow("cursor");
});

it("withholds Trystero credentials and messages until approval, then isolates roles", () => {
  const store = new PairingStore();
  const host = store.create(),
    guest = store.join(host.code);
  expect(store.state(host.code, guest.guestToken).transport).toBe("trystero");
  expect(
    store.state(host.code, guest.guestToken).transportSecret,
  ).toBeUndefined();
  const packet = {
    revision: 1,
    topic: "a".repeat(40),
    message: "encrypted signaling",
  };
  expect(() =>
    store.write(host.code, host.hostToken, "signal", packet),
  ).toThrow("access");
  expect(() => store.messages(host.code, guest.guestToken, 1, 0)).toThrow(
    "access",
  );
  store.write(host.code, host.hostToken, "approve", {});
  const secret = store.state(host.code, guest.guestToken).transportSecret;
  expect(secret).toHaveLength(43);
  store.write(host.code, host.hostToken, "signal", packet);
  expect(store.messages(host.code, host.hostToken, 1, 0).messages).toEqual([]);
  expect(
    store.messages(host.code, guest.guestToken, 1, 0).messages,
  ).toHaveLength(1);
  expect(store.messages(host.code, guest.guestToken, 1, 1).messages).toEqual(
    [],
  );
  store.join(host.code, guest.guestToken);
  expect(store.state(host.code, guest.guestToken).transportSecret).not.toBe(
    secret,
  );
  expect(() =>
    store.write(host.code, host.hostToken, "signal", packet),
  ).toThrow("access");
  expect(store.messages(host.code, guest.guestToken, 2, 0).messages).toEqual(
    [],
  );
  store.write(host.code, host.hostToken, "reject", {});
  expect(() => store.messages(host.code, guest.guestToken, 2, 0)).toThrow(
    "credential",
  );
});

it("bounds signaling memory, validates topics and cursors, and supports explicit fallback", () => {
  const store = new PairingStore();
  const host = store.create(),
    guest = store.join(host.code);
  store.write(host.code, host.hostToken, "approve", {});
  const packet = { revision: 1, topic: "a".repeat(40), message: "hello" };
  expect(() =>
    store.write(host.code, host.hostToken, "signal", {
      ...packet,
      message: "x".repeat(65537),
    }),
  ).toThrow("excessive");
  expect(() =>
    store.write(host.code, host.hostToken, "offer", { revision: 1 }),
  ).toThrow("Trystero");
  const capped = new PairingStore();
  const cappedHost = capped.create();
  capped.join(cappedHost.code);
  capped.write(cappedHost.code, cappedHost.hostToken, "approve", {});
  for (let i = 0; i < 8; i++)
    capped.write(cappedHost.code, cappedHost.hostToken, "signal", {
      ...packet,
      message: "x".repeat(65536),
    });
  expect(() =>
    capped.write(cappedHost.code, cappedHost.hostToken, "signal", packet),
  ).toThrow("excessive");
  expect(() =>
    store.write(host.code, host.hostToken, "signal", {
      ...packet,
      topic: "bad",
    }),
  ).toThrow("excessive");
  expect(() => store.messages(host.code, guest.guestToken, 1, -1)).toThrow(
    "cursor",
  );
  for (let i = 0; i < 128; i++)
    store.write(host.code, host.hostToken, "signal", packet);
  expect(() =>
    store.write(host.code, host.hostToken, "signal", packet),
  ).toThrow("excessive");
  const fallback = store.create(false, "legacy");
  expect(store.state(fallback.code, fallback.hostToken).transport).toBe(
    "legacy",
  );
});
