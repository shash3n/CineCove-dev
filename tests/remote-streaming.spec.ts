import { test, expect, type Page } from "@playwright/test";
import jsQR from "jsqr";

// Run only against an explicitly enabled spike server.
test.skip(
  !process.env.CINECOVE_REMOTE_SPIKE_TEST,
  "Enable the remote streaming spike server and set CINECOVE_REMOTE_SPIKE_TEST=1",
);

async function connect(
  host: Page,
  guest: Page,
  file: { name: string; mimeType: string; buffer: Buffer },
) {
  await Promise.all([
    host.goto("/remote-spike/"),
    guest.goto("/remote-spike/"),
  ]);
  await host.locator("#file").setInputFiles(file);
  if (process.env.CINECOVE_TEST_TRANSPORT === "trystero") {
    await host.locator("#pair-stun").uncheck();
    await guest.locator("#pair-stun").uncheck();
    if (process.env.CINECOVE_TEST_HOST_PASSWORD)
      await host
        .locator("#relay-password")
        .fill(process.env.CINECOVE_TEST_HOST_PASSWORD);
    await host.locator("#pair-host").click();
    await expect(host.locator("#pair-share")).toBeVisible();
    const invite = new URL(await host.locator("#pair-link").inputValue());
    await guest.locator("#pair-code").fill(invite.hash.slice(6));
    await guest.locator("#pair-guest").click();
    await expect(host.locator("#pair-approve")).toBeVisible();
    await host.locator("#pair-approve").click();
    await expect(guest.locator("video")).toHaveAttribute(
      "src",
      /\/remote-spike\/media\//,
      { timeout: 20000 },
    );
    return;
  }
  await host.locator("#host").click();
  await expect(host.locator("#outgoing")).not.toHaveValue("");
  await guest
    .locator("#incoming")
    .fill(await host.locator("#outgoing").inputValue());
  await guest.locator("#guest").click();
  await expect(guest.locator("#outgoing")).not.toHaveValue("");
  await host
    .locator("#incoming")
    .fill(await guest.locator("#outgoing").inputValue());
  await host.locator("#answer").click();
  await expect(guest.locator("video")).toHaveAttribute(
    "src",
    /\/remote-spike\/media\//,
  );
}

async function captureConnections(page: Page) {
  await page.addInitScript(() => {
    const Native = window.RTCPeerConnection;
    const connections: RTCPeerConnection[] = [];
    window.RTCPeerConnection = class extends Native {
      constructor(config?: RTCConfiguration) {
        super(config);
        connections.push(this);
      }
    };
    Object.assign(window, {
      disconnectTestPeers: () => connections.forEach((pc) => pc.close()),
    });
  });
}

async function disconnectPeers(page: Page) {
  await page.evaluate(() =>
    (
      window as unknown as { disconnectTestPeers(): void }
    ).disconnectTestPeers(),
  );
}

test("session controls lock admission, remove a guest and end access", async ({
  browser,
}) => {
  test.skip(
    process.env.CINECOVE_TEST_TRANSPORT !== "trystero",
    "Uses Trystero pairing",
  );
  const hostContext = await browser.newContext(),
    guestContext = await browser.newContext();
  try {
    const host = await hostContext.newPage(),
      guest = await guestContext.newPage();
    await connect(host, guest, {
      name: "controls.bin",
      mimeType: "application/octet-stream",
      buffer: Buffer.from([4, 8, 12, 16]),
    });
    const source = await guest.locator("video").getAttribute("src");
    const code = new URL(
      await host.locator("#pair-link").inputValue(),
    ).hash.slice(6);
    await host.locator("#pair-lock").click();
    await expect(host.locator("#pair-lock")).toHaveText("Unlock room");
    await host.locator("#pair-remove").click();
    await expect(guest.locator("#session-state")).toHaveText("Session: ended");
    await guest.locator("#diagnostics").click();
    const ended = JSON.parse(await guest.locator("#results").innerText());
    expect(ended.pairingExpiresAt).toBeTruthy();
    expect(ended.pairingSignalingFailure).toMatchObject({
      authoritative: true,
    });
    await expect
      .poll(() =>
        guest.evaluate(async (url) => (await fetch(url!)).status, source),
      )
      .toBe(410);
    await guest.locator("#pair-guest").click();
    await expect(guest.locator("#status")).toContainText("locked");
    await host.locator("#pair-lock").click();
    await expect(host.locator("#pair-lock")).toHaveText("Lock room");
    await guest.locator("#pair-code").fill(code);
    await guest.locator("#pair-guest").click();
    await expect(host.locator("#pair-approve")).toBeVisible();
    await expect(guest.locator("video")).not.toHaveAttribute("src", /media/);
    await host.locator("#pair-approve").click();
    await expect(guest.locator("video")).toHaveAttribute("src", /media/);
    await host.locator("#pair-stop").click();
    await expect(guest.locator("#session-state")).toHaveText("Session: ended");
    await expect(guest.locator("#pair-reconnect")).toBeHidden();
  } finally {
    await hostContext.close();
    await guestContext.close();
  }
});

test("renewed QR preserves the live guest and admits an approved replacement through the new invitation", async ({
  browser,
  request,
}) => {
  test.skip(
    process.env.CINECOVE_TEST_TRANSPORT !== "trystero",
    "Uses Trystero pairing",
  );
  const apiBase = process.env.CINECOVE_ADMISSION_TEST_URL || "";
  const hostContext = await browser.newContext(),
    guestContext = await browser.newContext();
  try {
    const host = await hostContext.newPage(),
      guest = await guestContext.newPage();
    await connect(host, guest, {
      name: "renew.bin",
      mimeType: "application/octet-stream",
      buffer: Buffer.from([2, 4, 6, 8]),
    });
    const originalLink = await host.locator("#pair-link").inputValue();
    const originalCode = new URL(originalLink).hash.slice(6);
    const originalSource = await guest.locator("video").getAttribute("src");
    await guest.locator("#diagnostics").click();
    const deadline = JSON.parse(
      await guest.locator("#results").innerText(),
    ).pairingExpiresAt;
    await host.locator("#pair-lock").click();
    await expect(host.locator("#pair-lock")).toHaveText("Unlock room");
    // The new QR must be immediately accessible even if subsequent state polls lag.
    await host.route("**/remote-spike/pair/state?*", async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      await route.continue();
    });
    await host.locator("#pair-renew").click();
    await expect(host.locator("#pair-link")).toBeFocused();
    await expect(host.locator("#pair-qr")).toBeInViewport();
    await expect(host.locator("#pair-link")).not.toHaveValue(originalLink);
    const renewedCode = new URL(
      await host.locator("#pair-link").inputValue(),
    ).hash.slice(6);
    await expect(host.locator("#pair-code-display")).toContainText(renewedCode);
    await expect(host.locator("#status")).toContainText(
      `New code: ${renewedCode}`,
    );
    await host.unroute("**/remote-spike/pair/state?*");
    await expect(host.locator("#pair-lock")).toHaveText("Unlock room");
    expect(await guest.locator("video").getAttribute("src")).toBe(
      originalSource,
    );
    expect(
      await guest.evaluate(
        async (url) =>
          Array.from(
            new Uint8Array(
              await (
                await fetch(url!, { headers: { Range: "bytes=0-3" } })
              ).arrayBuffer(),
            ),
          ),
        originalSource,
      ),
    ).toEqual([2, 4, 6, 8]);
    const oldJoin = await request.post(`${apiBase}/remote-spike/pair/join`, {
      headers: { "X-CineCove-Spike": "1", Origin: new URL(host.url()).origin },
      data: { code: originalCode },
    });
    expect(oldJoin.status()).toBe(404);
    // Existing same-tab credentials still resume against the stable session locator.
    await guest.addInitScript(() => {
      const Native = window.RTCPeerConnection;
      window.RTCPeerConnection = class extends Native {
        constructor(config?: RTCConfiguration) {
          super({ ...config, iceServers: [] });
        }
      };
    });
    await guest.reload();
    await expect(guest.locator("video")).toHaveAttribute("src", /media/, {
      timeout: 20000,
    });
    await guest.locator("#diagnostics").click();
    expect(
      JSON.parse(await guest.locator("#results").innerText()).pairingExpiresAt,
    ).toBe(deadline);
    await host.locator("#pair-remove").click();
    await expect(guest.locator("#session-state")).toHaveText("Session: ended");
    await guest.locator("#pair-code").fill(renewedCode);
    await guest.locator("#pair-guest").click();
    await expect(guest.locator("#status")).toContainText("locked");
    await host.locator("#pair-lock").click();
    await expect(host.locator("#pair-lock")).toHaveText("Lock room");
    await guest.locator("#pair-guest").click();
    await expect(host.locator("#pair-approve")).toBeVisible();
    await expect(guest.locator("video")).not.toHaveAttribute("src", /media/);
    await host.locator("#pair-approve").click();
    await expect(guest.locator("video")).toHaveAttribute("src", /media/, {
      timeout: 20000,
    });
    await guest.locator("#diagnostics").click();
    expect(
      JSON.parse(await guest.locator("#results").innerText()).pairingExpiresAt,
    ).toBe(deadline);
    await host.locator("#pair-stop").click();
    await expect(guest.locator("#session-state")).toHaveText("Session: ended");
    expect(
      (
        await request.post(`${apiBase}/remote-spike/pair/join`, {
          headers: {
            "X-CineCove-Spike": "1",
            Origin: new URL(host.url()).origin,
          },
          data: { code: renewedCode },
        })
      ).status(),
    ).toBe(404);
  } finally {
    await hostContext.close();
    await guestContext.close();
  }
});

test("Copy JSON copies the report and selects it when clipboard access is blocked", async ({
  page,
  context,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto("/remote-spike/");
  await page.locator("#diagnostics").click();
  const report = await page.locator("#results").innerText();
  await page.locator("#copy-results").click();
  await expect(page.locator("#status")).toContainText("JSON copied");
  expect(
    JSON.parse(await page.evaluate(() => navigator.clipboard.readText())),
  ).toEqual(JSON.parse(report));
  await page.evaluate(() => {
    navigator.clipboard.writeText = async () => {
      throw new DOMException("Denied", "NotAllowedError");
    };
  });
  await page.locator("#copy-results").click();
  await expect(page.locator("#status")).toContainText("Report selected");
  expect(await page.evaluate(() => window.getSelection()?.toString())).toBe(
    report,
  );
});

test("relay-only pairing reports missing server credentials instead of pretending to connect", async ({
  browser,
}) => {
  const hostContext = await browser.newContext(),
    guestContext = await browser.newContext();
  try {
    const host = await hostContext.newPage(),
      guest = await guestContext.newPage();
    await host.goto("/remote-spike/");
    await host.locator("#pair-relay").check();
    await host.locator("#file").setInputFiles({
      name: "relay.bin",
      mimeType: "application/octet-stream",
      buffer: Buffer.from([1, 2, 3]),
    });
    await host.locator("#pair-host").click();
    await expect(host.locator("#pair-share")).toBeVisible();
    await guest.goto(await host.locator("#pair-link").inputValue());
    await guest.locator("#pair-guest").click();
    await expect(host.locator("#pair-approve")).toBeVisible();
    await host.locator("#pair-approve").click();
    await expect(host.locator("#status")).toContainText(
      "TURN relay unavailable",
    );
    await expect(guest.locator("video")).not.toHaveAttribute("src", /media/);
  } finally {
    await hostContext.close();
    await guestContext.close();
  }
});

for (const transport of ["trystero", "legacy"])
  test(`QR ${transport} pairing requires host approval, connects automatically and recovers a guest reload`, async ({
    browser,
  }) => {
    const hostContext = await browser.newContext(),
      guestContext = await browser.newContext();
    try {
      const host = await hostContext.newPage(),
        guest = await guestContext.newPage();
      await host.goto("/remote-spike/");
      await host.locator("#pair-transport").selectOption(transport);
      await host.locator("#pair-stun").uncheck();
      await host.locator("#incoming").fill("old manual offer");
      await host.locator("#outgoing").evaluate((node: HTMLTextAreaElement) => {
        node.value = "old manual answer";
      });
      await host.locator("#file").setInputFiles({
        name: "qr-source.bin",
        mimeType: "application/octet-stream",
        buffer: Buffer.from([11, 22, 33, 44, 55]),
      });
      await host.locator("#pair-host").click();
      await expect(host.locator("#pair-share")).toBeVisible();
      await expect(host.locator("#incoming")).toHaveValue("");
      await expect(host.locator("#outgoing")).toHaveValue("");
      await expect(host.locator("#manual-panel")).toBeHidden();
      await expect(host.locator("#answer")).toBeDisabled();
      const link = await host.locator("#pair-link").inputValue();
      expect(new URL(link).hash).toMatch(/^#join=[A-F0-9]{10}$/);
      const qr = await host
        .locator("#pair-qr")
        .evaluate((canvas: HTMLCanvasElement) => ({
          pixels: Array.from(
            canvas
              .getContext("2d")!
              .getImageData(0, 0, canvas.width, canvas.height).data,
          ),
          width: canvas.width,
          height: canvas.height,
        }));
      expect(
        jsQR(new Uint8ClampedArray(qr.pixels), qr.width, qr.height)?.data,
      ).toBe(link);
      // Reproduce a mobile browser whose ICE gathering never reports complete.
      // Descriptions must be exchanged before this condition can clear.
      await guest.addInitScript(() => {
        const Original = window.RTCPeerConnection;
        window.RTCPeerConnection = class extends Original {
          constructor(configuration?: RTCConfiguration) {
            super(configuration);
            Object.defineProperty(this, "iceGatheringState", {
              get: () => "gathering",
            });
          }
        };
      });
      await guest.goto(link);
      await guest.locator("#pair-stun").uncheck();
      await guest.locator("#pair-guest").click();
      await expect(guest.locator("#manual-panel")).toBeHidden();
      await expect(host.locator("#pair-approve")).toBeVisible();
      await expect(guest.locator("#status")).toContainText(
        "Waiting for host approval",
      );
      await expect(guest.locator("video")).not.toHaveAttribute("src", /media/);
      await host.locator("#pair-approve").click();
      try {
        await expect(guest.locator("video")).toHaveAttribute(
          "src",
          /\/media\//,
          { timeout: 20000 },
        );
      } catch (error) {
        for (const page of [host, guest]) {
          await page.locator("#diagnostics").click();
          console.log(await page.locator("#results").innerText());
        }
        throw error;
      }
      const firstUrl = await guest.locator("video").getAttribute("src");
      const bytes = () =>
        guest.evaluate(async () => {
          const response = await fetch(
            document.querySelector("video")!.getAttribute("src")!,
            { headers: { Range: "bytes=1-3" } },
          );
          return Array.from(new Uint8Array(await response.arrayBuffer()));
        });
      const received = await bytes();
      if (received.length !== 3) {
        for (const page of [host, guest]) {
          await page.locator("#diagnostics").click();
          console.log(await page.locator("#results").innerText());
        }
      }
      expect(received).toEqual([22, 33, 44]);
      await guest.locator("#diagnostics").click();
      expect(
        JSON.parse(await guest.locator("#results").innerText()),
      ).toMatchObject({
        flow: "qr",
        pairingRole: "guest",
        signalingProtocol:
          transport === "trystero" ? "trystero-http-v1" : "trickle-v2",
        playback: { hasSource: true },
        peer: { gatheringState: "gathering" },
      });
      // Preserve the local-only ICE choice on reload in this test; real QR joins
      // explicitly enable the checked STUN discovery option.
      // Keep the reload test free of external discovery requests.
      await guest.addInitScript(() => {
        const Original = window.RTCPeerConnection;
        window.RTCPeerConnection = class extends Original {
          constructor(configuration?: RTCConfiguration) {
            super({ ...configuration, iceServers: [] });
          }
        };
      });
      await guest.reload();
      await expect(guest.locator("video")).toHaveAttribute("src", /\/media\//, {
        timeout: 20000,
      });
      expect(await guest.locator("video").getAttribute("src")).not.toBe(
        firstUrl,
      );
      expect(await bytes()).toEqual([22, 33, 44]);
      await expect(host.locator("#pair-approve")).toBeHidden();
      await host.locator("#manual-mode").click();
      await expect(host.locator("#manual-panel")).toBeVisible();
      await expect(host.locator("#answer")).toBeEnabled();
      await expect(guest.locator("#status")).toContainText(
        /disconnected|expired|unavailable/,
      );
    } finally {
      await hostContext.close();
      await guestContext.close();
    }
  });

test("pairing HTTP endpoint enforces request, token, approval and size boundaries", async ({
  request,
}) => {
  const headers = { "X-CineCove-Spike": "1" };
  expect(
    (await request.post("/remote-spike/pair/create", { data: {} })).status(),
  ).toBe(403);
  const response = await request.post("/remote-spike/pair/create", {
    headers,
    data: {},
  });
  expect(response.ok()).toBe(true);
  const room = await response.json();
  const stateUrl = `/remote-spike/pair/state?code=${room.code}`;
  expect((await request.get(stateUrl, { headers })).status()).toBe(401);
  const joined = await request.post("/remote-spike/pair/join", {
    headers,
    data: { code: room.code },
  });
  const guest = await joined.json();
  const pending = await request.get(stateUrl, {
    headers: { ...headers, Authorization: `Bearer ${guest.guestToken}` },
  });
  expect(await pending.json()).toMatchObject({ approved: false });
  expect(
    (
      await request.post("/remote-spike/pair/approve", {
        headers: { ...headers, Authorization: `Bearer ${guest.guestToken}` },
        data: { code: room.code },
      })
    ).status(),
  ).toBe(403);
  const oversized = await request.post("/remote-spike/pair/offer", {
    headers: { ...headers, Authorization: `Bearer ${room.hostToken}` },
    data: { code: room.code, padding: "x".repeat(74000) },
  });
  expect(oversized.status()).toBe(413);
  expect(
    (
      await request.post("/remote-spike/pair/end", {
        headers: { ...headers, Authorization: `Bearer ${room.hostToken}` },
        data: { code: room.code },
      })
    ).ok(),
  ).toBe(true);
  expect(
    (
      await request.get(stateUrl, {
        headers: { ...headers, Authorization: `Bearer ${room.hostToken}` },
      })
    ).status(),
  ).toBe(404);
});

test("guest diagnostics preserve setup failures even when no peer exists", async ({
  page,
}) => {
  await page.goto("/remote-spike/");
  await page.locator("#diagnostics").click();
  expect(JSON.parse(await page.locator("#results").innerText())).toMatchObject({
    setupStage: "idle",
    peer: null,
  });
  await page
    .locator("#ice")
    .fill('{"type":"offer","sdp":"private-session-data"}');
  await page.locator("#guest").click();
  await expect(page.locator("#status")).toContainText(
    "Paste the host offer into Paste peer description",
  );
  await page.locator("#diagnostics").click();
  const iceFailure = JSON.parse(await page.locator("#results").innerText());
  expect(iceFailure.lastSetupError).toContain("Paste the host offer");
  expect(iceFailure.peer).toBeNull();
  expect(JSON.stringify(iceFailure)).not.toContain("private-session-data");
  await page.locator("#ice").fill("[]");
  await page.locator("#incoming").fill("{incomplete");
  await page.locator("#guest").click();
  await page.locator("#diagnostics").click();
  const failure = JSON.parse(await page.locator("#results").innerText());
  expect(failure.lastSetupError).toContain("not valid JSON");
  expect(failure.setupStage).toBe("Validating guest inputs");
});

test("guest reports Service Worker rejection before accepting an offer", async ({
  browser,
}) => {
  const context = await browser.newContext();
  try {
    const host = await context.newPage(),
      guest = await context.newPage();
    await host.goto("/remote-spike/");
    await host.locator("#file").setInputFiles({
      name: "fixture.bin",
      mimeType: "application/octet-stream",
      buffer: Buffer.from([1, 2, 3]),
    });
    await host.locator("#host").click();
    await expect(host.locator("#outgoing")).not.toHaveValue("");
    await guest.addInitScript(() => {
      navigator.serviceWorker.register = () =>
        Promise.reject(
          new DOMException("Simulated registration failure", "SecurityError"),
        );
    });
    await guest.goto("/remote-spike/");
    await guest
      .locator("#incoming")
      .fill(await host.locator("#outgoing").inputValue());
    await guest.locator("#guest").click();
    await expect(guest.locator("#status")).toContainText("SecurityError");
    await guest.locator("#diagnostics").click();
    const failure = JSON.parse(await guest.locator("#results").innerText());
    expect(failure.setupStage).toBe("Registering guest Service Worker");
    expect(failure.lastSetupError).toContain("SecurityError");
    expect(failure.peer).not.toBeNull();
    await expect(guest.locator("#outgoing")).toHaveValue("");
  } finally {
    await context.close();
  }
});

test("Trystero survives temporary tunnel failures and immediately honors revocation", async ({
  browser,
}) => {
  test.skip(
    process.env.CINECOVE_TEST_TRANSPORT !== "trystero",
    "Uses Trystero pairing",
  );
  const hostContext = await browser.newContext(),
    guestContext = await browser.newContext();
  try {
    const host = await hostContext.newPage(),
      guest = await guestContext.newPage();
    await connect(host, guest, {
      name: "outage.bin",
      mimeType: "application/octet-stream",
      buffer: Buffer.from([3, 6, 9, 12]),
    });
    const source = await guest.locator("video").getAttribute("src");
    let failedPoll = false,
      failedState = false,
      revoke = false;
    await guest.route("**/remote-spike/pair/**", async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith("/messages") && revoke) {
        await route.fulfill({
          status: 403,
          headers: {
            "Content-Type": "application/json",
            "X-CineCove-Pairing": "1",
          },
          body: JSON.stringify({
            error: "Transport access is no longer valid.",
          }),
        });
      } else if (path.endsWith("/messages") && !failedPoll) {
        failedPoll = true;
        await route.fulfill({
          status: 502,
          contentType: "text/html",
          body: "Temporary tunnel error",
        });
      } else if (path.endsWith("/state") && !failedState) {
        failedState = true;
        await route.abort("failed");
      } else await route.continue();
    });
    await expect.poll(() => failedPoll && failedState).toBe(true);
    await expect
      .poll(async () => {
        await guest.locator("#diagnostics").click();
        const report = JSON.parse(await guest.locator("#results").innerText());
        return report.peer.transportDiagnostics.signalingState;
      })
      .toBe("healthy");
    const report = JSON.parse(await guest.locator("#results").innerText());
    expect(report.peer.lastError).toBe("");
    expect(report.peer.transportDiagnostics.lastSignalingFailure).toMatchObject(
      { operation: "poll", httpStatus: 502 },
    );
    expect(await guest.locator("video").getAttribute("src")).toBe(source);
    expect(
      await guest.evaluate(
        async (url) =>
          Array.from(
            new Uint8Array(
              await (
                await fetch(url!, { headers: { Range: "bytes=0-3" } })
              ).arrayBuffer(),
            ),
          ),
        source,
      ),
    ).toEqual([3, 6, 9, 12]);
    revoke = true;
    await expect(guest.locator("#status")).toContainText("HTTP 403");
    await guest.locator("#metrics").click();
    await expect(guest.locator("#results")).toContainText('"path": "direct"');
  } finally {
    await hostContext.close();
    await guestContext.close();
  }
});

test("rapid cancelled seek ranges recover while host file reads are slow", async ({
  browser,
}) => {
  const hostContext = await browser.newContext(),
    guestContext = await browser.newContext();
  try {
    const host = await hostContext.newPage(),
      guest = await guestContext.newPage();
    await host.addInitScript(() => {
      const original = Blob.prototype.arrayBuffer;
      Blob.prototype.arrayBuffer = async function () {
        await new Promise((resolve) => setTimeout(resolve, 200));
        return original.call(this);
      };
    });
    const bytes = Buffer.alloc(1024 * 1024);
    for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251;
    await connect(host, guest, {
      name: "slow-seek.bin",
      mimeType: "application/octet-stream",
      buffer: bytes,
    });
    await guest.locator("video").evaluate((video: HTMLVideoElement) => {
      video.preload = "none";
      video.load();
    });
    const result = await guest.evaluate(async () => {
      const url = document.querySelector("video")!.getAttribute("src")!;
      for (let i = 0; i < 8; i++) {
        const controller = new AbortController();
        const pending = fetch(url, {
          headers: { Range: `bytes=${i * 32768}-` },
          signal: controller.signal,
        })
          .then(async (response) => {
            await response.arrayBuffer();
          })
          .catch(() => {});
        await new Promise((resolve) => setTimeout(resolve, 60));
        controller.abort();
        await pending;
      }
      const response = await fetch(url, {
        headers: { Range: "bytes=900000-965535" },
      });
      return {
        status: response.status,
        bytes: Array.from(new Uint8Array(await response.arrayBuffer())),
      };
    });
    expect(result.status).toBe(206);
    expect(result.bytes).toEqual(Array.from(bytes.subarray(900000, 965536)));
    await host.locator("#diagnostics").click();
    expect(
      JSON.parse(await host.locator("#results").innerText()).peer.lastError,
    ).toBe("");
  } finally {
    await hostContext.close();
    await guestContext.close();
  }
});

test("real peer bridge preserves bytes, HTTP semantics, cancellation and disconnect", async ({
  browser,
}) => {
  const hostContext = await browser.newContext(),
    guestContext = await browser.newContext();
  try {
    const host = await hostContext.newPage(),
      guest = await guestContext.newPage();
    const bytes = Buffer.alloc(2 * 1024 * 1024);
    for (let i = 0; i < bytes.length; i++)
      bytes[i] = (i * 31 + Math.floor(i / 256)) % 256;
    const file = {
      name: "range-fixture.bin",
      mimeType: "application/octet-stream",
      buffer: bytes,
    };
    await connect(host, guest, file);
    await guest.locator("video").evaluate((video: HTMLVideoElement) => {
      video.preload = "none";
      video.load();
    });
    const checks = await guest.evaluate(async () => {
      const url = document.querySelector("video")!.getAttribute("src")!;
      const read = async (range: string) => {
        const response = await fetch(url, { headers: { Range: range } });
        return {
          status: response.status,
          range: response.headers.get("Content-Range"),
          length: response.headers.get("Content-Length"),
          bytes: Array.from(new Uint8Array(await response.arrayBuffer())),
        };
      };
      const ranges = await Promise.all([
        read("bytes=17-65552"),
        read("bytes=1048593-1114128"),
        read("bytes=-103"),
      ]);
      const invalid = await fetch(url, {
        headers: { Range: "bytes=2097152-" },
      });
      const multipart = await fetch(url, {
        headers: { Range: "bytes=0-1,5-6" },
      });
      const head = await fetch(url, { method: "HEAD" });
      const full = await fetch(url);
      const fullBytes = new Uint8Array(await full.arrayBuffer());
      const exactFull = fullBytes.every(
        (byte, i) => byte === (i * 31 + Math.floor(i / 256)) % 256,
      );
      const controller = new AbortController();
      const cancelled = await fetch(url, { signal: controller.signal });
      const reader = cancelled.body!.getReader();
      await reader.read();
      controller.abort();
      await reader.cancel().catch(() => {});
      // Cancellation is asynchronous across the worker/page/peer boundary.
      await new Promise((resolve) => setTimeout(resolve, 200));
      const afterCancel = await read("bytes=123-456");
      return {
        ranges,
        invalid: invalid.status,
        unsatisfied: invalid.headers.get("Content-Range"),
        multipart: multipart.status,
        head: head.status,
        headLength: head.headers.get("Content-Length"),
        full: full.status,
        fullLength: fullBytes.length,
        exactFull,
        afterCancel,
      };
    });
    for (const [index, start] of [17, 1048593, bytes.length - 103].entries()) {
      const result = checks.ranges[index];
      expect(result.status).toBe(206);
      expect(result.bytes).toEqual(
        Array.from(bytes.subarray(start, start + (index === 2 ? 103 : 65536))),
      );
      expect(Number(result.length)).toBe(result.bytes.length);
      expect(result.range).toBe(
        `bytes ${start}-${start + result.bytes.length - 1}/${bytes.length}`,
      );
    }
    expect(checks).toMatchObject({
      invalid: 416,
      unsatisfied: `bytes */${bytes.length}`,
      multipart: 416,
      head: 200,
      headLength: String(bytes.length),
      full: 200,
      fullLength: bytes.length,
      exactFull: true,
    });
    expect(checks.afterCancel.bytes).toEqual(
      Array.from(bytes.subarray(123, 457)),
    );
    const unrelated = await guestContext.newPage();
    await unrelated.goto("/remote-spike/");
    const mediaUrl = await guest.locator("video").getAttribute("src");
    expect(
      await unrelated.evaluate(
        async (url) => (await fetch(url!)).status,
        mediaUrl,
      ),
    ).toBe(410);
    await unrelated.close();
    await guest.locator("#reference").setInputFiles(file);
    await guest.locator("#verify").click();
    await expect(guest.locator("#results")).toContainText('"exactBytes": true');
    await guest.locator("#benchmark").click();
    await expect(guest.locator("#results")).toContainText(
      '"mebibytesPerSecond"',
    );
    const benchmark = JSON.parse(await guest.locator("#results").innerText());
    expect(benchmark.bytes).toBe(bytes.length);
    console.log(`Range transfer benchmark: ${JSON.stringify(benchmark)}`);
    await guest.locator("#metrics").click();
    await expect(guest.locator("#results")).toContainText(
      '"sendBufferMeasurement"',
    );
    const metrics = JSON.parse(await guest.locator("#results").innerText());
    expect(metrics.path).toBe("direct");
    expect(metrics.peakPendingReads).toBeLessThanOrEqual(16);
    await host.locator("#metrics").click();
    await expect(host.locator("#results")).toContainText(
      '"sendBufferMeasurement"',
    );
    expect(
      JSON.parse(await host.locator("#results").innerText()).peakSendBuffer,
    ).toBeLessThanOrEqual(256 * 1024 + 16388);
    await host
      .locator(
        process.env.CINECOVE_TEST_TRANSPORT === "trystero"
          ? "#pair-stop"
          : "#stop",
      )
      .click();
    await expect(guest.locator("#status")).toContainText("disconnected");
    expect(
      await guest.evaluate(
        async () =>
          (await fetch(document.querySelector("video")!.getAttribute("src")!))
            .status,
      ),
    ).toBe(410);
    // A new offer must establish a fresh worker capability after disconnect.
    await connect(host, guest, file);
    expect(await guest.locator("video").getAttribute("src")).not.toBe(mediaUrl);
    const reconnected = await guest.evaluate(async () => {
      const response = await fetch(
        document.querySelector("video")!.getAttribute("src")!,
        { headers: { Range: "bytes=0-3" } },
      );
      return Array.from(new Uint8Array(await response.arrayBuffer()));
    });
    expect(reconnected).toEqual(Array.from(bytes.subarray(0, 4)));
  } finally {
    await hostContext.close();
    await guestContext.close();
  }
});

for (const format of ["mp4", "webm", "mkv"]) {
  test(`native ${format} playback and seek through the peer range URL`, async ({
    browser,
  }) => {
    const hostContext = await browser.newContext(),
      guestContext = await browser.newContext();
    try {
      const host = await hostContext.newPage(),
        guest = await guestContext.newPage();
      await captureConnections(host);
      await host.goto("/remote-spike/");
      const base64 = await host.evaluate(async (format) => {
        const module = "/node_modules/@ffmpeg/ffmpeg/dist/esm/index.js";
        const { FFmpeg } = await import(module);
        const engine = new FFmpeg();
        const logs: string[] = [];
        engine.on("log", ({ message }: { message: string }) =>
          logs.push(message),
        );
        await engine.load({
          coreURL: location.origin + "/ffmpeg/ffmpeg-core.js",
          wasmURL: location.origin + "/ffmpeg/ffmpeg-core.wasm",
        });
        try {
          const codec =
            format !== "webm"
              ? ["-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac"]
              : [
                  "-c:v",
                  "libvpx-vp9",
                  "-threads",
                  "1",
                  "-deadline",
                  "realtime",
                  "-cpu-used",
                  "8",
                  "-lag-in-frames",
                  "0",
                  "-b:v",
                  "200k",
                  "-c:a",
                  "libopus",
                ];
          const tracks = [];
          if (format === "mkv") {
            await engine.writeFile(
              "captions.srt",
              new TextEncoder().encode(
                "1\n00:00:00,000 --> 00:00:07,000\nRemote fixture caption\n",
              ),
            );
            tracks.push(
              "-i",
              "captions.srt",
              "-map",
              "0:v",
              "-map",
              "1:a",
              "-map",
              "1:a",
              "-map",
              "2:s",
              "-c:s",
              "srt",
            );
          }
          const result = await engine.exec([
            "-f",
            "lavfi",
            "-i",
            "testsrc2=s=160x90:r=10:d=8",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:duration=8",
            ...tracks,
            ...codec,
            `sample.${format}`,
          ]);
          if (result) throw new Error("Fixture generation failed");
          const bytes = await engine.readFile(`sample.${format}`);
          let binary = "";
          for (const byte of bytes) binary += String.fromCharCode(byte);
          return btoa(binary);
        } catch (error) {
          throw new Error(`${error}\n${logs.join("\n")}`);
        } finally {
          engine.terminate();
        }
      }, format);
      const file = {
        name: `sample.${format}`,
        mimeType: format === "mkv" ? "video/x-matroska" : `video/${format}`,
        buffer: Buffer.from(base64, "base64"),
      };
      await connect(host, guest, file);
      await guest.locator("#reference").setInputFiles(file);
      await guest.locator("#verify").click();
      await expect(guest.locator("#results")).toContainText(
        '"exactBytes": true',
      );
      const video = guest.locator("video");
      await expect
        .poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState))
        .toBeGreaterThanOrEqual(2);
      await video.evaluate(async (v: HTMLVideoElement) => {
        v.muted = true;
        await v.play();
      });
      await expect
        .poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime))
        .toBeGreaterThan(0.3);
      await video.evaluate((v: HTMLVideoElement) => {
        v.pause();
        v.currentTime = 5;
      });
      await expect
        .poll(() =>
          video.evaluate(
            (v: HTMLVideoElement) => !v.seeking && v.currentTime >= 4.9,
          ),
        )
        .toBe(true);
      await video.evaluate(async (v: HTMLVideoElement) => {
        await v.play();
      });
      await expect
        .poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime))
        .toBeGreaterThan(5.2);
      if (
        format === "mp4" &&
        process.env.CINECOVE_TEST_TRANSPORT === "trystero"
      ) {
        // Recover both paused and playing viewers; force autoplay rejection on the latter.
        for (const mode of ["paused", "playing", "blocked"]) {
          const playing = mode !== "paused";
          await video.evaluate(async (v: HTMLVideoElement, playing) => {
            v.pause();
            v.currentTime = 3;
            if (playing) await v.play();
          }, playing);
          await disconnectPeers(host);
          await expect(guest.locator("#pair-reconnect")).toBeVisible({
            timeout: 25000,
          });
          const oldUrl = await video.getAttribute("src");
          if (mode === "blocked")
            await guest.evaluate(() => {
              HTMLMediaElement.prototype.play = () =>
                Promise.reject(
                  new DOMException("Test autoplay denial", "NotAllowedError"),
                );
            });
          await guest.locator("#pair-reconnect").click();
          await expect(video).toHaveAttribute("src", /media/, {
            timeout: 25000,
          });
          await expect.poll(() => video.getAttribute("src")).not.toBe(oldUrl);
          await expect
            .poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime))
            .toBeGreaterThanOrEqual(2.9);
          await expect
            .poll(() => video.evaluate((v: HTMLVideoElement) => v.paused))
            .toBe(mode !== "playing");
          if (mode === "blocked")
            await expect(guest.locator("#status")).toContainText(
              "autoplay permission",
            );
          expect(
            await guest.evaluate(
              async (url) => (await fetch(url!)).status,
              oldUrl,
            ),
          ).toBe(410);
          if (mode === "paused") {
            await guest.addInitScript(() => {
              const Native = window.RTCPeerConnection;
              window.RTCPeerConnection = class extends Native {
                constructor(config?: RTCConfiguration) {
                  super({ ...config, iceServers: [] });
                }
              };
            });
            const beforeReload = await video.getAttribute("src");
            await guest.reload();
            await expect(video).toHaveAttribute("src", /media/, {
              timeout: 25000,
            });
            expect(await video.getAttribute("src")).not.toBe(beforeReload);
            await expect
              .poll(() =>
                video.evaluate((v: HTMLVideoElement) => v.currentTime),
              )
              .toBeGreaterThanOrEqual(2.9);
            expect(
              await video.evaluate((v: HTMLVideoElement) => v.paused),
            ).toBe(true);
          }
        }
      }
      await guest.locator("#metrics").click();
      await expect(guest.locator("#results")).toContainText(
        '"sendBufferMeasurement"',
      );
      const metrics = JSON.parse(await guest.locator("#results").innerText());
      expect(metrics.firstFrameMs).toBeGreaterThan(0);
      expect(metrics.seekMs.length).toBeGreaterThan(0);
      console.log(`${format} spike metrics: ${JSON.stringify(metrics)}`);
    } finally {
      await hostContext.close();
      await guestContext.close();
    }
  });
}
