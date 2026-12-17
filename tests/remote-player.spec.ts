import { test, expect, type Page } from "@playwright/test";
import jsQR from "jsqr";

test.skip(
  !process.env.CINECOVE_REMOTE_SPIKE_TEST,
  "Run against an explicitly enabled sharing preview.",
);

async function sample(page: Page) {
  return Buffer.from(
    await page.evaluate(async () => {
      const { FFmpeg } =
        await import("/node_modules/@ffmpeg/ffmpeg/dist/esm/index.js");
      const engine = new FFmpeg();
      await engine.load({
        coreURL: location.origin + "/ffmpeg/ffmpeg-core.js",
        wasmURL: location.origin + "/ffmpeg/ffmpeg-core.wasm",
      });
      try {
        const code = await engine.exec([
          "-f",
          "lavfi",
          "-i",
          "color=c=0x151922:s=320x180:r=10:d=12",
          "-c:v",
          "libx264",
          "-pix_fmt",
          "yuv420p",
          "-movflags",
          "+faststart",
          "sample.mp4",
        ]);
        if (code) throw new Error("Fixture generation failed");
        return Array.from((await engine.readFile("sample.mp4")) as Uint8Array);
      } finally {
        engine.terminate();
      }
    }),
  );
}

test("host prepares an optimized sharing copy and the guest plays it without conversion", async ({
  browser,
}) => {
  const hostContext = await browser.newContext(),
    guestContext = await browser.newContext();
  try {
    const host = await hostContext.newPage(),
      guest = await guestContext.newPage();
    for (const page of [host, guest])
      await page.addInitScript(() => {
        const Native = window.RTCPeerConnection;
        window.RTCPeerConnection = class extends Native {
          constructor(config?: RTCConfiguration) {
            super({ ...config, iceServers: [] });
          }
        };
      });
    await host.goto("/");
    const original = await sample(host);
    await host.locator("input[type=file][multiple]").first().setInputFiles({
      name: "Optimize.Me.mp4",
      mimeType: "video/mp4",
      buffer: original,
    });
    await host
      .getByRole("button", { name: "Options for Optimize.Me.mp4", exact: true })
      .click();
    await host
      .getByRole("button", { name: "Share remotely", exact: true })
      .click();
    await host
      .getByLabel("Optimize for remote sharing", { exact: true })
      .check();
    if (process.env.CINECOVE_TEST_HOST_PASSWORD)
      await host
        .getByLabel("Host password", { exact: true })
        .fill(process.env.CINECOVE_TEST_HOST_PASSWORD);
    await host
      .getByRole("button", { name: "Create remote invitation", exact: true })
      .click();
    const link = host.getByLabel("Remote guest invitation link", {
      exact: true,
    });
    await expect(link).toBeVisible({ timeout: 30000 });
    const engines: string[] = [];
    guest.on("request", (request) => {
      if (request.url().includes("ffmpeg-core")) engines.push(request.url());
    });
    await guest.goto(await link.inputValue());
    await guest
      .getByRole("button", { name: "Join remote session", exact: true })
      .click();
    await host
      .getByRole("button", { name: "Approve remote guest", exact: true })
      .click();
    await guest
      .getByRole("button", { name: "Play shared video", exact: true })
      .click();
    const video = guest.locator(".player-stage video");
    await expect
      .poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime))
      .toBeGreaterThan(0.2);
    expect(
      await video.evaluate((v: HTMLVideoElement) => v.videoWidth),
    ).toBeLessThanOrEqual(1280);
    expect(engines).toEqual([]);
    await guest
      .getByRole("button", { name: "Playback settings", exact: true })
      .click();
    await guest.evaluate(() => {
      navigator.clipboard.writeText = async (text) => {
        Object.assign(window, { optimizedPlaybackReport: JSON.parse(text) });
      };
    });
    await guest
      .getByRole("button", { name: "Copy playback details", exact: true })
      .click();
    const report = await guest.evaluate(
      () =>
        (
          window as unknown as {
            optimizedPlaybackReport: {
              media: { bufferedSeconds: number };
              peer: { mediaBuffer: { cacheBytes: number } };
            };
          }
        ).optimizedPlaybackReport,
    );
    expect(report.media.bufferedSeconds).toBeGreaterThan(0);
    expect(report.peer.mediaBuffer.cacheBytes).toBeGreaterThan(0);
    await host
      .getByRole("button", { name: "Remove remote guest", exact: true })
      .click();
    await expect(video).toHaveCount(0);
  } finally {
    await hostContext.close();
    await guestContext.close();
  }
});

test("selected library video plays in the real guest player without persisting a remote library entry", async ({
  browser,
}) => {
  const hostContext = await browser.newContext(),
    guestContext = await browser.newContext();
  try {
    const host = await hostContext.newPage(),
      guest = await guestContext.newPage();
    await guest.addInitScript(() =>
      localStorage.setItem(
        "cinecove.preferences",
        JSON.stringify({ autoResume: false }),
      ),
    );
    const errors: string[] = [];
    host.on("pageerror", (error) => errors.push(error.message));
    guest.on("pageerror", (error) => errors.push(error.message));
    // Keep reload discovery local and capture actual connections for a loss test.
    for (const page of [host, guest])
      await page.addInitScript(() => {
        const Native = window.RTCPeerConnection;
        const connections: RTCPeerConnection[] = [];
        window.RTCPeerConnection = class extends Native {
          constructor(config?: RTCConfiguration) {
            super({ ...config, iceServers: [] });
            connections.push(this);
          }
        };
        Object.assign(window, {
          disconnectRemoteTestPeers: () =>
            connections.forEach((peer) => peer.close()),
        });
      });
    await host.goto("/");
    const bytes = await sample(host);
    await host
      .locator("input[type=file][multiple]")
      .first()
      .setInputFiles([
        {
          name: "Shared.Film.mp4",
          mimeType: "video/mp4",
          buffer: bytes,
        },
        { name: "Private.Unshared.mp4", mimeType: "video/mp4", buffer: bytes },
      ]);
    await expect(
      host.getByRole("button", {
        name: "Options for Shared.Film.mp4",
        exact: true,
      }),
    ).toBeVisible();
    const signaling: string[] = [];
    for (const page of [host, guest])
      page.on("request", (request) => {
        if (new URL(request.url()).pathname.includes("/pair/"))
          signaling.push(request.postData() || "");
      });
    const guestEngines: string[] = [];
    guest.on("request", (request) => {
      if (request.url().includes("ffmpeg-core.wasm"))
        guestEngines.push(request.url());
    });
    await host
      .getByRole("button", { name: "Options for Shared.Film.mp4", exact: true })
      .click();
    await host
      .getByRole("button", { name: "Share remotely", exact: true })
      .click();

    if (process.env.CINECOVE_TEST_HOST_PASSWORD)
      await host
        .getByLabel("Host password", { exact: true })
        .fill(process.env.CINECOVE_TEST_HOST_PASSWORD);
    await host
      .getByRole("button", { name: "Create remote invitation", exact: true })
      .click();
    await expect(
      host
        .getByRole("navigation", { name: "Main navigation" })
        .getByRole("button", { name: "Remote sharing", exact: true }),
    ).toHaveAttribute("aria-current", "page");
    await expect(
      host.getByText("Use STUN discovery", { exact: true }),
    ).toHaveCount(0);
    const invite = host.getByLabel("Remote guest invitation link", {
      exact: true,
    });
    await expect(invite).toBeVisible();
    await guest.goto(await invite.inputValue());

    await guest
      .getByRole("button", { name: "Join remote session", exact: true })
      .click();
    await expect(
      host.getByRole("button", { name: "Approve remote guest", exact: true }),
    ).toBeVisible();
    await expect(
      guest.getByRole("button", { name: "Play shared video", exact: true }),
    ).toHaveCount(0);
    await expect(guest.locator("video")).toHaveCount(0);
    await host
      .getByRole("button", { name: "Approve remote guest", exact: true })
      .click();
    await expect(
      guest.getByRole("article", { name: "Approved remote video" }),
    ).toContainText("Shared.Film.mp4", { timeout: 20000 });
    await expect(
      guest.getByText("Private.Unshared.mp4", { exact: true }),
    ).toHaveCount(0);
    await guest
      .getByRole("button", { name: "Play shared video", exact: true })
      .click();
    const video = guest.locator(".player-stage video");
    await expect(video).toHaveAttribute("src", /\/remote-spike\/media\//);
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
      v.currentTime = 4;
    });
    await expect
      .poll(() =>
        video.evaluate(
          (v: HTMLVideoElement) => !v.seeking && v.currentTime >= 3.9,
        ),
      )
      .toBe(true);
    const originalUrl = await video.getAttribute("src");
    await host
      .getByRole("navigation", { name: "Main navigation" })
      .getByRole("button", { name: "All Videos", exact: false })
      .click();
    await expect(
      host.getByRole("region", { name: "Remote sharing", exact: true }),
    ).toBeHidden();
    expect(await video.getAttribute("src")).toBe(originalUrl);
    await host
      .getByRole("navigation", { name: "Main navigation" })
      .getByRole("button", { name: "Remote sharing", exact: true })
      .click();
    await expect(invite).toBeVisible();

    expect(
      await guest.evaluate(
        async (url) =>
          Array.from(
            new Uint8Array(
              await (
                await fetch(url!, { headers: { Range: "bytes=0-31" } })
              ).arrayBuffer(),
            ),
          ),
        originalUrl,
      ),
    ).toEqual(Array.from(bytes.subarray(0, 32)));
    await expect(
      guest.getByText("REMOTE VIDEO", { exact: true }),
    ).toBeVisible();
    await guest.getByRole("button", { name: "Subtitles", exact: true }).click();
    await guest.locator('input[accept=".srt,.vtt,.ass,.ssa"]').setInputFiles({
      name: "Guest.srt",
      mimeType: "text/plain",
      buffer: Buffer.from(
        "1\n00:00:00,000 --> 00:00:11,000\nGuest-local caption\n",
      ),
    });
    await expect(guest.locator(".subtitle-overlay")).toHaveText(
      "Guest-local caption",
    );
    await guest.getByRole("button", { name: "Subtitles", exact: true }).click();
    const beforeRenewal = await invite.inputValue();
    await host
      .getByRole("button", { name: "Renew invitation", exact: true })
      .click();
    await expect(invite).not.toHaveValue(beforeRenewal);
    expect(await video.getAttribute("src")).toBe(originalUrl);
    await guest.screenshot({ path: "test-results/remote-player.png" });
    await guest.reload();
    await expect(video).toHaveAttribute("src", /\/remote-spike\/media\//, {
      timeout: 25000,
    });
    await expect
      .poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime))
      .toBeGreaterThanOrEqual(3.9);
    expect(await video.evaluate((v: HTMLVideoElement) => v.paused)).toBe(true);
    expect(await video.getAttribute("src")).not.toBe(originalUrl);
    const beforeLoss = await video.getAttribute("src");
    await host.evaluate(() =>
      (
        window as unknown as { disconnectRemoteTestPeers(): void }
      ).disconnectRemoteTestPeers(),
    );
    await expect(
      guest.getByRole("button", { name: "Reconnect remote playback" }),
    ).toBeVisible({ timeout: 25000 });
    await guest
      .getByRole("button", { name: "Reconnect remote playback" })
      .click();
    await expect(video).toHaveAttribute("src", /\/remote-spike\/media\//, {
      timeout: 25000,
    });
    await expect.poll(() => video.getAttribute("src")).not.toBe(beforeLoss);
    await expect
      .poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime))
      .toBeGreaterThanOrEqual(3.9);
    expect(
      await guest.evaluate(
        async (url) => (await fetch(url!)).status,
        beforeLoss,
      ),
    ).toBe(410);
    await host
      .getByRole("button", { name: "Remove remote guest", exact: true })
      .click();
    await expect(video).toHaveCount(0);
    await expect(guest.getByTestId("remote-status")).toHaveAttribute(
      "data-phase",
      "ended",
      {
        timeout: 15000,
      },
    );
    const persisted = await guest.evaluate(async () => {
      const module = "/src/lib/storage.ts";
      const { storage } = await import(module);
      return storage.videos();
    });
    expect(persisted).toEqual([]);
    expect(
      await guest.evaluate(() =>
        sessionStorage.getItem("cinecove.remote.guest.v1"),
      ),
    ).toBeNull();
    expect(guestEngines).toEqual([]);
    expect(signaling.join(" ")).not.toContain("Guest-local caption");
    expect(signaling.join(" ")).not.toContain("Shared.Film");
    expect(signaling.join(" ")).not.toContain("Private.Unshared");
    expect(errors).toEqual([]);
    await host.getByRole("button", { name: "End session and close" }).click();
  } finally {
    await hostContext.close();
    await guestContext.close();
  }
});

test("sidebar sharing works on the guest URL and offers file reconnection after refresh", async ({
  page,
}) => {
  await page.goto("/remote-spike/watch/");
  const bytes = await sample(page);
  await page
    .getByRole("navigation", { name: "Main navigation" })
    .getByRole("button", { name: "All Videos", exact: false })
    .click();
  await page.locator("input[type=file][multiple]").first().setInputFiles({
    name: "Library.Film.mp4",
    mimeType: "video/mp4",
    buffer: bytes,
  });
  const options = page.getByRole("button", {
    name: "Options for Library.Film.mp4",
    exact: true,
  });
  await expect(options).toBeVisible();
  await options.click();
  await page
    .getByRole("button", { name: "Share remotely", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Remote sharing", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Create remote invitation", exact: true }),
  ).toBeEnabled();
  await expect(
    page.getByRole("button", { name: "Share a video", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".remote-advanced")).toHaveJSProperty(
    "open",
    false,
  );
  await expect(
    page.getByRole("heading", { name: "Your collection. Your cinema." }),
  ).toHaveCount(0);
  const modified = await page.evaluate(async () => {
    const module = "/src/lib/storage.ts";
    const { storage } = await import(module);
    return (await storage.videos()).find(
      (video: { name: string }) => video.name === "Library.Film.mp4",
    ).modified;
  });
  await page
    .getByRole("button", { name: "Back to library", exact: true })
    .click();
  await page
    .getByRole("navigation", { name: "Main navigation" })
    .getByRole("button", { name: "Remote sharing", exact: true })
    .click();
  await page
    .getByLabel("Video to share", { exact: true })
    .selectOption({ label: "Library.Film.mp4" });
  await expect(
    page.getByRole("button", { name: "Create remote invitation", exact: true }),
  ).toBeEnabled();
  await page.reload();
  await page
    .getByRole("navigation", { name: "Main navigation" })
    .getByRole("button", { name: "Remote sharing", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Share a video", exact: true })
    .click();
  await page
    .getByLabel("Video to share", { exact: true })
    .selectOption({ label: "Library.Film.mp4" });
  await expect(
    page.getByLabel("Reconnect selected video", { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Create remote invitation", exact: true }),
  ).toBeDisabled();
  await page.getByLabel("Reconnect selected video", { exact: true }).evaluate(
    (input: HTMLInputElement, fixture) => {
      const transfer = new DataTransfer();
      transfer.items.add(
        new File([new Uint8Array(fixture.bytes)], "Library.Film.mp4", {
          type: "video/mp4",
          lastModified: fixture.modified,
        }),
      );
      input.files = transfer.files;
      input.dispatchEvent(new Event("change", { bubbles: true }));
    },
    { bytes: Array.from(bytes), modified },
  );
  await expect(
    page.getByRole("button", { name: "Create remote invitation", exact: true }),
  ).toBeEnabled();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({
    path: "test-results/remote-sharing-mobile.png",
    fullPage: true,
    animations: "disabled",
  });
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
});

test("remote sidebar page survives a normal-app refresh", async ({ page }) => {
  await page.goto("/");
  const nav = page.getByRole("navigation", { name: "Main navigation" });
  await nav
    .getByRole("button", { name: "Remote sharing", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Remote sharing", exact: true }),
  ).toBeVisible();
  await page.reload();
  await expect(
    page.getByRole("heading", { name: "Remote sharing", exact: true }),
  ).toBeVisible();
  await expect(
    nav.getByRole("button", { name: "Remote sharing", exact: true }),
  ).toHaveAttribute("aria-current", "page");
  await nav.getByRole("button", { name: "All Videos", exact: false }).click();
  await expect(
    page.getByRole("region", { name: "Remote sharing", exact: true }),
  ).toBeHidden();
});

test("password retry reveals a scannable invitation with copy and app sharing controls", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const copied: string[] = [];
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          copied.push(text);
        },
      },
    });
    Object.defineProperty(navigator, "share", {
      configurable: true,
      value: async (data: ShareData) =>
        Object.assign(window, { testSharePayload: data }),
    });
    Object.assign(window, { testCopied: copied });
  });
  await page.goto("/");
  const bytes = await sample(page);
  await page.locator("input[type=file][multiple]").first().setInputFiles({
    name: "Invitation.Film.mp4",
    mimeType: "video/mp4",
    buffer: bytes,
  });
  await page
    .getByRole("button", {
      name: "Options for Invitation.Film.mp4",
      exact: true,
    })
    .click();
  await page
    .getByRole("button", { name: "Share remotely", exact: true })
    .click();
  let attempts = 0;
  await page.route("**/remote-spike/pair/create", async (route) => {
    if (++attempts === 1)
      await route.fulfill({
        status: 403,
        headers: {
          "Content-Type": "application/json",
          "X-CineCove-Pairing": "1",
        },
        body: JSON.stringify({
          error:
            "Enter the host password configured on the admission server. Guests do not need this password.",
        }),
      });
    else await route.continue();
  });
  await page
    .getByRole("button", { name: "Create remote invitation", exact: true })
    .click();
  await expect(page.getByRole("alert")).toContainText("Invitation not created");
  await expect(page.getByRole("alert")).toContainText("host password");
  await expect(
    page.getByLabel("Remote guest invitation link", { exact: true }),
  ).toHaveCount(0);
  await page
    .getByLabel("Host password", { exact: true })
    .fill(
      process.env.CINECOVE_TEST_HOST_PASSWORD || "synthetic-sharing-password",
    );
  await page
    .getByRole("button", { name: "Try creating invitation again", exact: true })
    .click();
  const panel = page.locator(".remote-invitation");
  await expect(panel).toBeInViewport();
  await expect(
    page.getByRole("heading", {
      name: "Your invitation is ready",
      exact: true,
    }),
  ).toBeVisible();
  const link = await page
    .getByLabel("Remote guest invitation link", { exact: true })
    .inputValue();
  const code = await page
    .getByLabel("Remote invitation code to share", { exact: true })
    .inputValue();
  expect(code).toMatch(/^[A-F0-9]{10}$/);
  await expect
    .poll(async () => {
      const pixels = await page
        .getByLabel("Remote guest invitation QR", { exact: true })
        .evaluate((canvas: HTMLCanvasElement) => ({
          pixels: Array.from(
            canvas
              .getContext("2d")!
              .getImageData(0, 0, canvas.width, canvas.height).data,
          ),
          width: canvas.width,
          height: canvas.height,
        }));
      return jsQR(
        new Uint8ClampedArray(pixels.pixels),
        pixels.width,
        pixels.height,
      )?.data;
    })
    .toBe(link);
  await page.getByRole("button", { name: "Copy link", exact: true }).click();
  await page.getByRole("button", { name: "Copy code", exact: true }).click();
  expect(
    await page.evaluate(
      () => (window as unknown as { testCopied: string[] }).testCopied,
    ),
  ).toEqual([link, code]);
  await page
    .getByRole("button", { name: "Share with apps", exact: true })
    .click();
  const shared = await page.evaluate(
    () =>
      (window as unknown as { testSharePayload: ShareData }).testSharePayload,
  );
  expect(shared).toMatchObject({ url: link, text: `Invitation code: ${code}` });
  expect(JSON.stringify(shared)).not.toContain("synthetic-sharing-password");
  expect(JSON.stringify(shared)).not.toContain("Invitation.Film.mp4");
  await page.evaluate(() =>
    Object.defineProperty(navigator, "share", {
      configurable: true,
      value: undefined,
    }),
  );
  await page
    .getByRole("button", { name: "Share with apps", exact: true })
    .click();
  await expect(
    page.getByRole("link", { name: "WhatsApp", exact: true }),
  ).toHaveAttribute(
    "href",
    `https://wa.me/?text=${encodeURIComponent(`Join my CineCove screening.\n${link}\nInvitation code: ${code}`)}`,
  );
  await expect(
    page.getByRole("link", { name: "Email", exact: true }),
  ).toHaveAttribute("href", /^mailto:/);
  await page.evaluate(() => {
    navigator.clipboard.writeText = async () => {
      throw new DOMException("Test denial", "NotAllowedError");
    };
  });
  await page.getByRole("button", { name: "Copy code", exact: true }).click();
  await expect(page.locator(".remote-share-notice")).toContainText(
    "code is selected",
  );
  expect(
    await page
      .getByLabel("Remote invitation code to share", { exact: true })
      .evaluate(
        (input: HTMLInputElement) =>
          input.selectionStart === 0 &&
          input.selectionEnd === input.value.length,
      ),
  ).toBe(true);
  const download = page.waitForEvent("download");
  await page
    .getByRole("button", { name: "Save QR image", exact: true })
    .click();
  expect((await download).suggestedFilename()).toBe("cinecove-invitation.png");
  await page.screenshot({
    path: "test-results/invitation-sharing.png",
    animations: "disabled",
  });
  await page
    .getByRole("button", { name: "End session and close", exact: true })
    .click();
});

test("remote guest can select embedded subtitles and alternate audio from the host file", async ({
  browser,
}) => {
  test.setTimeout(90000);
  const hostContext = await browser.newContext(),
    guestContext = await browser.newContext();
  try {
    const host = await hostContext.newPage(),
      guest = await guestContext.newPage();
    for (const page of [host, guest])
      await page.addInitScript(() => {
        const Native = window.RTCPeerConnection;
        window.RTCPeerConnection = class extends Native {
          constructor(config?: RTCConfiguration) {
            super({ ...config, iceServers: [] });
          }
        };
      });
    await guest.addInitScript(() => {
      localStorage.setItem(
        "cinecove.preferences",
        JSON.stringify({ volume: 0 }),
      );
      const NativeAudio = window.Audio;
      const audios: HTMLAudioElement[] = [];
      Object.defineProperty(window, "Audio", {
        configurable: true,
        value: function (url?: string) {
          const audio = new NativeAudio(url);
          audios.push(audio);
          return audio;
        },
      });
      Object.assign(window, { testAudios: audios });
    });
    await host.goto("/");
    const bytes = Buffer.from(
      await host.evaluate(async () => {
        const module = "/node_modules/@ffmpeg/ffmpeg/dist/esm/index.js";
        const { FFmpeg } = await import(module);
        const engine = new FFmpeg();
        await engine.load({
          coreURL: location.origin + "/ffmpeg/ffmpeg-core.js",
          wasmURL: location.origin + "/ffmpeg/ffmpeg-core.wasm",
        });
        try {
          await engine.writeFile(
            "caption.srt",
            new TextEncoder().encode(
              "1\n00:00:00,000 --> 00:00:09,000\nEmbedded guest caption\n",
            ),
          );
          const result = await engine.exec([
            "-f",
            "lavfi",
            "-i",
            "color=c=0x151922:s=320x180:r=10:d=10",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:duration=10",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=880:duration=10",
            "-i",
            "caption.srt",
            "-map",
            "0:v",
            "-map",
            "1:a",
            "-map",
            "2:a",
            "-map",
            "3:s",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            "-c:s",
            "srt",
            "-metadata:s:a:0",
            "title=English",
            "-metadata:s:a:0",
            "language=eng",
            "-metadata:s:a:1",
            "title=Hindi",
            "-metadata:s:a:1",
            "language=hin",
            "-metadata:s:s:0",
            "title=English captions",
            "-metadata:s:s:0",
            "language=eng",
            "-disposition:a:0",
            "default",
            "-disposition:a:1",
            "0",
            "-disposition:s:0",
            "default",
            "tracks.mkv",
          ]);
          if (result) throw new Error("Track fixture failed");
          return Array.from(
            (await engine.readFile("tracks.mkv")) as Uint8Array,
          );
        } finally {
          engine.terminate();
        }
      }),
    );
    await host.locator("input[type=file][multiple]").first().setInputFiles({
      name: "Multiple.Tracks.mkv",
      mimeType: "video/x-matroska",
      buffer: bytes,
    });
    await host
      .getByRole("button", {
        name: "Options for Multiple.Tracks.mkv",
        exact: true,
      })
      .click();
    await host
      .getByRole("button", { name: "Share remotely", exact: true })
      .click();
    if (process.env.CINECOVE_TEST_HOST_PASSWORD)
      await host
        .getByLabel("Host password", { exact: true })
        .fill(process.env.CINECOVE_TEST_HOST_PASSWORD);
    await host
      .getByRole("button", { name: "Create remote invitation", exact: true })
      .click();
    const link = host.getByLabel("Remote guest invitation link", {
      exact: true,
    });
    await expect(link).toBeVisible();
    const admission: string[] = [];
    for (const page of [host, guest])
      page.on("request", (request) => {
        if (new URL(request.url()).pathname.includes("/pair/"))
          admission.push(request.postData() || "");
      });
    const guestEngines: string[] = [];
    guest.on("request", (request) => {
      if (request.url().includes("ffmpeg-core.wasm"))
        guestEngines.push(request.url());
    });
    await guest.goto(await link.inputValue());
    await guest
      .getByRole("button", { name: "Join remote session", exact: true })
      .click();
    await host
      .getByRole("button", { name: "Approve remote guest", exact: true })
      .click();
    await guest
      .getByRole("button", { name: "Play shared video", exact: true })
      .click();
    const video = guest.locator(".player-stage video");
    await expect
      .poll(() => video.evaluate((video: HTMLVideoElement) => video.readyState))
      .toBeGreaterThanOrEqual(2);
    await video.evaluate(async (video: HTMLVideoElement) => {
      video.currentTime = 1;
      await video.play();
    });
    await expect(guest.locator(".subtitle-overlay")).toHaveText(
      "Embedded guest caption",
      { timeout: 45000 },
    );
    await video.evaluate((video: HTMLVideoElement) => video.pause());
    await guest
      .getByRole("button", { name: "Audio tracks", exact: true })
      .click();
    const hindi = guest.getByRole("button", { name: /Hindi.*AAC/ });
    await expect(hindi).toBeVisible();
    const before = await guest.evaluate(
      () =>
        (
          window as unknown as { testAudios: HTMLAudioElement[] }
        ).testAudios.find((audio) => audio.src.startsWith("blob:"))?.src,
    );
    await hindi.click();
    await expect
      .poll(
        () =>
          guest.evaluate(
            (before) =>
              (
                window as unknown as { testAudios: HTMLAudioElement[] }
              ).testAudios.some(
                (audio) =>
                  audio.src.startsWith("blob:") &&
                  audio.src !== before &&
                  audio.readyState >= 2,
              ),
            before,
          ),
        { timeout: 45000 },
      )
      .toBe(true);
    await expect(hindi).toHaveAttribute("aria-pressed", "true");
    await video.evaluate(async (video: HTMLVideoElement) => {
      video.currentTime = 5;
      await video.play();
    });
    await expect
      .poll(() =>
        video.evaluate((video: HTMLVideoElement) => video.currentTime),
      )
      .toBeGreaterThan(5.2);
    await expect
      .poll(() =>
        guest.evaluate(() =>
          (
            window as unknown as { testAudios: HTMLAudioElement[] }
          ).testAudios.some(
            (audio) =>
              audio.src.startsWith("blob:") &&
              !audio.paused &&
              audio.currentTime >= 4.7,
          ),
        ),
      )
      .toBe(true);
    expect(
      await guest.evaluate(async () =>
        Array.from(
          new Uint8Array(
            await (
              await fetch(
                document.querySelector<HTMLVideoElement>(".player-stage video")!
                  .src,
                { headers: { Range: "bytes=0-31" } },
              )
            ).arrayBuffer(),
          ),
        ),
      ),
    ).toEqual(Array.from(bytes.subarray(0, 32)));
    await guest
      .getByRole("button", { name: "Original audio (browser)", exact: true })
      .click();
    expect(await video.evaluate((video: HTMLVideoElement) => video.muted)).toBe(
      false,
    );
    await video.evaluate(async (video: HTMLVideoElement) => {
      video.currentTime = 2;
      await video.play();
    });
    await hindi.click();
    await expect
      .poll(() =>
        guest.evaluate(() =>
          (
            window as unknown as { testAudios: HTMLAudioElement[] }
          ).testAudios.some(
            (audio) => audio.src.startsWith("blob:") && !audio.paused,
          ),
        ),
      )
      .toBe(true);
    expect(guestEngines).toEqual([]);
    expect(admission.join(" ")).not.toContain("Embedded guest caption");
    expect(admission.join(" ")).not.toContain("Hindi");
    await host
      .getByRole("button", { name: "Remove remote guest", exact: true })
      .click();
    await expect(video).toHaveCount(0);
    expect(
      await guest.evaluate(() =>
        (
          window as unknown as { testAudios: HTMLAudioElement[] }
        ).testAudios.every(
          (audio) => audio.paused && !audio.getAttribute("src"),
        ),
      ),
    ).toBe(true);
    await host
      .getByRole("button", { name: "End session and close", exact: true })
      .click();
  } finally {
    await hostContext.close();
    await guestContext.close();
  }
});
