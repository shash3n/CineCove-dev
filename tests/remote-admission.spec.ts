import { test, expect } from "@playwright/test";

const endpoint = process.env.CINECOVE_ADMISSION_TEST_URL;
const origin = "http://127.0.0.1:5198";
test.skip(
  !endpoint,
  "Set CINECOVE_ADMISSION_TEST_URL to the isolated standalone service.",
);
const headers = { Origin: origin, "X-CineCove-Spike": "1" };

test("standalone admission enforces CORS, host creation, participant roles, approval, and revocation", async ({
  request,
}) => {
  const root = endpoint!;
  const api = root + "/remote-spike/pair";
  const health = await request.get(root + "/healthz");
  expect(await health.json()).toMatchObject({ ok: true, version: 1 });
  const preflight = await request.fetch(api + "/create", {
    method: "OPTIONS",
    headers: {
      Origin: origin,
      "Access-Control-Request-Method": "POST",
      "Access-Control-Request-Headers":
        "authorization, content-type, x-cinecove-spike",
    },
  });
  expect(preflight.status()).toBe(204);
  expect(preflight.headers()["access-control-allow-origin"]).toBe(origin);
  expect(
    preflight.headers()["access-control-allow-credentials"],
  ).toBeUndefined();
  for (const denied of [{}, { Origin: "https://unapproved.example" }]) {
    const response = await request.post(api + "/create", {
      headers: denied,
      data: {},
    });
    expect(response.status()).toBe(403);
    expect(response.headers()["access-control-allow-origin"]).toBeUndefined();
  }
  expect(
    (
      await request.post(api + "/create", {
        headers,
        data: { hostPassword: "wrong" },
      })
    ).status(),
  ).toBe(403);
  const created = await request.post(api + "/create", {
    headers,
    data: {
      hostPassword: process.env.CINECOVE_TEST_HOST_PASSWORD,
      durationMinutes: 30,
    },
  });
  expect(created.status()).toBe(200);
  expect(created.headers()["x-cinecove-admission"]).toBe("node-v1");
  expect(created.headers()["access-control-expose-headers"]).toContain(
    "X-CineCove-Pairing",
  );
  const host = await created.json();
  const joined = await request.post(api + "/join", {
    headers,
    data: { code: host.code },
  });
  const guest = await joined.json();
  const hostHeaders = { ...headers, Authorization: `Bearer ${host.hostToken}` };
  const guestHeaders = {
    ...headers,
    Authorization: `Bearer ${guest.guestToken}`,
  };
  expect(
    (await request.get(api + `/state?code=${host.code}`, { headers })).status(),
  ).toBe(401);
  const ice = await request.get(api + `/ice?code=${host.code}`, {
    headers: guestHeaders,
  });
  expect(ice.status()).toBe(403);
  expect(
    (
      await request.post(api + "/approve", {
        headers: guestHeaders,
        data: { code: host.code },
      })
    ).status(),
  ).toBe(403);
  const pending = await request.get(api + `/state?code=${host.code}`, {
    headers: guestHeaders,
  });
  expect(await pending.json()).not.toHaveProperty("transportSecret");
  await request.post(api + "/approve", {
    headers: hostHeaders,
    data: { code: host.code },
  });
  const approved = await request.get(api + `/state?code=${host.code}`, {
    headers: guestHeaders,
  });
  expect(await approved.json()).toMatchObject({ approved: true });
  expect(
    (
      await request.post(api + "/signal", {
        headers: guestHeaders,
        data: {
          code: host.code,
          revision: 1,
          topic: "a".repeat(40),
          message: "x".repeat(74000),
        },
      })
    ).status(),
  ).toBe(413);
  const renewal = await request.post(api + "/renew", {
    headers: hostHeaders,
    data: { code: host.code },
  });
  const invitation = await renewal.json();
  expect(
    (
      await request.post(api + "/join", { headers, data: { code: host.code } })
    ).status(),
  ).toBe(404);
  await request.post(api + "/reject", {
    headers: hostHeaders,
    data: { code: host.code },
  });
  const revoked = await request.get(api + `/state?code=${host.code}`, {
    headers: guestHeaders,
  });
  expect(revoked.status()).toBe(401);
  expect(revoked.headers()["x-cinecove-pairing"]).toBe("1");
  await request.post(api + "/end", {
    headers: hostHeaders,
    data: { code: host.code },
  });
  expect(
    (
      await request.post(api + "/join", {
        headers,
        data: { code: invitation.invitationCode },
      })
    ).status(),
  ).toBe(404);
});
