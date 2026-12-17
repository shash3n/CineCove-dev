import { RangePeer } from "./peer";
import type { RangeTransport } from "./peer";
import { TrysteroTransport } from "./trystero";
import { ReadWindow, RANGE_WINDOW } from "./read-window";
import { BufferedMediaReader } from "./buffered-reader";
import type { Source } from "./peer";
import {
  parseDescription,
  parseIceServers,
  SetupError,
  setupErrorMessage,
  withTimeout,
} from "./setup";
import "./spike.css";
import QRCode from "qrcode";
import {
  pairRequest,
  pairingFailureSummary,
  retryablePairingError,
} from "./pairing";
import type { PairState } from "./pairing";

const root = document.querySelector<HTMLElement>("#spike")!;
if (import.meta.env.VITE_REMOTE_STREAMING_SPIKE !== "true") {
  root.textContent = "Remote streaming spike is disabled.";
} else {
  root.innerHTML = `
    <h1>Remote streaming spike</h1>
    <p>Experimental one-host, one-guest byte-range playback. QR pairing uses a temporary local signaling service with host approval; production room security and library integration remain unfinished.</p>
    <p>Use a trusted peer. Connection descriptions reveal network information. A guest can save the original bytes. Keep the host open and awake. No video conversion or server upload occurs.</p>
    <label>ICE servers (JSON; empty uses local network only)<textarea id="ice" spellcheck="false">[]</textarea></label>
    <p>The HTTPS tunnel serves this page. Peer connectivity is separate; an empty ICE list can fail even on the same Wi-Fi. Configure STUN for discovery and TURN if direct connections are blocked.</p>
    <label>Host source file<input id="file" type="file" /></label>
    <fieldset><legend>Pair a phone without copying descriptions</legend>
      <p>QR pairing needs the local dev server and HTTPS tunnel. Open the tunnel URL on the host before creating the QR. Invitations expire after 10 minutes; the selected Trystero viewing limit starts at first approval (maximum 4 hours until TURN renewal is supported). The host approves one guest.</p>
      <label><input id="pair-stun" type="checkbox" checked /> Use Google STUN discovery for QR pairing</label>
      <label>Pairing transport (host choice)<select id="pair-transport"><option value="trystero">Trystero (default)</option><option value="legacy">Existing WebRTC transport (fallback)</option></select></label>
      <p>Configured TURN relay is used automatically when a direct connection is unavailable.</p>
      <label>Host password (required by standalone admission or configured TURN)<input id="relay-password" type="password" autocomplete="off" maxlength="256" /></label>
      <label><input id="pair-relay" type="checkbox" /> Relay-only test (host choice; requires server TURN setup)</label>
      <p id="relay-status">Relay availability is checked after host approval.</p>
      <label>Viewing duration (Trystero)<select id="pair-duration"><option value="30">30 minutes</option><option value="60">1 hour</option><option value="120">2 hours</option><option value="240" selected>4 hours</option></select></label>
      <button id="pair-host">Create QR pairing</button>
      <div id="pair-share" hidden>
        <h2>Current invitation</h2>
        <button id="pair-renew" hidden>Renew invitation</button>
        <canvas id="pair-qr" aria-label="Guest pairing QR code"></canvas>
        <label>Guest link<input id="pair-link" readonly /></label>
        <p id="pair-code-display"></p><p id="pair-note"></p>
      </div>
      <label>Pairing code<input id="pair-code" autocomplete="off" maxlength="10" /></label>
      <button id="pair-guest">Join pairing</button>
      <button id="pair-approve" hidden>Approve guest</button>
      <button id="pair-reject" hidden>Reject guest</button>
    </fieldset>
    <button id="manual-mode" hidden>End QR pairing and switch to manual exchange</button>
    <details id="manual-panel" open><summary>Manual offer/answer fallback</summary>
    <fieldset id="manual-controls">
    <div><button id="host">Create host offer</button> <button id="guest">Accept offer as guest</button> <button id="answer">Accept guest answer</button> <button id="stop">Disconnect</button></div>
    <label>Paste peer description<textarea id="incoming" spellcheck="false"></textarea></label>
    <label>Send this description to peer<textarea id="outgoing" readonly spellcheck="false"></textarea></label>
    </fieldset>
    </details>
    <button id="pair-lock" hidden>Lock room</button>
    <button id="pair-remove" hidden>Remove guest</button>
    <button id="pair-reconnect" hidden>Reconnect playback</button>
    <p id="session-state">Session: idle</p>
    <p id="session-deadline"></p>
    <button id="pair-stop">End pairing / disconnect</button>
    <p role="status" id="status">Idle</p>
    <video controls playsinline preload="metadata"></video>
    <p>Choose Play after connecting. Browser codec and audio/subtitle track support still apply.</p>
    <label>Optional source file for guest byte verification<input id="reference" type="file" /></label>
    <button id="verify">Verify sampled ranges</button>
    <button id="benchmark">Measure transfer (up to 32 MiB)</button>
    <button id="metrics">Record connection metrics</button>
    <button id="diagnostics">Connection diagnostics</button>
    <button id="copy-results">Copy JSON</button>
    <pre id="results" aria-live="polite"></pre>`;

  const element = <T extends HTMLElement>(id: string) =>
    document.getElementById(id) as T;
  const status = (text: string) => {
    element("status").textContent = text;
  };
  const results = element("results");
  const video = root.querySelector("video")!;
  let peer: RangePeer | undefined;
  let readWindow: ReadWindow | undefined;
  let bufferedReader: BufferedMediaReader | undefined;
  let setupStage = "idle";
  let lastSetupError = "";
  let flow: "manual" | "qr" = "manual";
  function qrControls(active: boolean) {
    flow = active ? "qr" : "manual";
    element<HTMLFieldSetElement>("manual-controls").disabled = active;
    element("manual-panel").hidden = active;
    element("manual-mode").hidden = !active;
    if (active) {
      element<HTMLTextAreaElement>("incoming").value = "";
      element<HTMLTextAreaElement>("outgoing").value = "";
    }
  }
  type Pairing = {
    code: string;
    credential: string;
    role: "host" | "guest";
    controller: AbortController;
    revision: number;
    ice: RTCIceServer[];
    file?: File;
    timer?: ReturnType<typeof setTimeout>;
    answerApplied: boolean;
    sentCandidates: number;
    receivedCandidates: number;
    descriptionPublished: boolean;
    invitationCode?: string;
    invitationVersion?: number;
    transport?: "trystero" | "legacy";
    expiresAt?: number;
    reconnecting?: boolean;
    signalingInterrupted?: boolean;
    interruptionStarted?: number;
    signalingFailure?: ReturnType<typeof pairingFailureSummary>;
  };
  let pairing: Pairing | undefined;
  let endedPairing:
    | Pick<Pairing, "role" | "expiresAt" | "transport" | "signalingFailure">
    | undefined;
  let sessionState = "idle";
  let resumePlayback: { position: number; paused: boolean } | undefined;
  let restoreController: AbortController | undefined;
  function session(value: string) {
    sessionState = value;
    element("session-state").textContent = `Session: ${value}`;
  }
  function rememberPlayback() {
    if (!resumePlayback && video.getAttribute("src") && video.readyState >= 1)
      resumePlayback = { position: video.currentTime, paused: video.paused };
  }
  function revokeCapability() {
    if (token)
      navigator.serviceWorker?.controller?.postMessage({
        type: "UNREGISTER",
        token,
      });
    token = "";
    for (const [port, controller] of ports) {
      controller.abort();
      port.close();
    }
    ports.clear();
  }
  function endAccess(reason: string) {
    pairing?.controller.abort();
    clearTimeout(pairing?.timer);
    if (pairing?.role === "guest")
      sessionStorage.removeItem("cinecove-spike-guest");
    if (pairing) {
      const { role, expiresAt, transport, signalingFailure } = pairing;
      endedPairing = { role, expiresAt, transport, signalingFailure };
    }
    pairing = undefined;
    peer?.close(reason);
    restoreController?.abort();
    revokeCapability();
    resumePlayback = undefined;
    for (const id of [
      "pair-renew",
      "pair-lock",
      "pair-remove",
      "pair-reconnect",
      "pair-approve",
      "pair-reject",
      "pair-share",
    ])
      element(id).hidden = true;
    session("ended");
    status(`Session ended / disconnected: ${reason}`);
  }
  function diagnostics() {
    const sessionInfo = pairing ?? endedPairing;
    return {
      sessionState,
      setupStage,
      flow,
      lastSetupError,
      pairingRole: sessionInfo?.role ?? null,
      pairingExpiresAt: sessionInfo?.expiresAt
        ? new Date(sessionInfo.expiresAt).toISOString()
        : null,
      pairingSignalingFailure: sessionInfo?.signalingFailure ?? null,
      signalingProtocol:
        sessionInfo?.transport === "trystero"
          ? "trystero-http-v1"
          : "trickle-v2",
      candidateSync:
        pairing && pairing.transport !== "trystero"
          ? {
              localSent: pairing.sentCandidates,
              remoteApplied: pairing.receivedCandidates,
              descriptionPublished: pairing.descriptionPublished,
            }
          : null,
      secureContext: window.isSecureContext,
      peerApiAvailable: typeof RTCPeerConnection !== "undefined",
      serviceWorkerAvailable: "serviceWorker" in navigator,
      workerControllingPage: !!navigator.serviceWorker?.controller,
      playback: {
        hasSource: !!video.getAttribute("src"),
        readyState: video.readyState,
        networkState: video.networkState,
        errorCode: video.error?.code ?? null,
        currentTime: video.currentTime,
      },
      peer: peer?.diagnostics() ?? null,
    };
  }
  function stage(value: string) {
    setupStage = value;
    status(value);
  }
  let token = "";
  let connectedAt = 0;
  let firstFrameMs: number | undefined;
  let buffering = 0;
  let seekStarted = 0;
  const seekMs: number[] = [];
  const ports = new Map<MessagePort, AbortController>();

  const cleanupPeer = () => {
    bufferedReader?.dispose();
    bufferedReader = undefined;
    restoreController?.abort();
    const previousPeer = peer;
    peer = undefined;
    previousPeer?.close();
    revokeCapability();
    video.removeAttribute("src");
    video.load();
  };
  function stopPairing(forgetGuest = true) {
    const current = pairing;
    pairing = undefined;
    qrControls(false);
    resumePlayback = undefined;
    session("ended");
    for (const id of [
      "pair-renew",
      "pair-lock",
      "pair-remove",
      "pair-reconnect",
    ])
      element(id).hidden = true;
    current?.controller.abort();
    clearTimeout(current?.timer);
    element("pair-share").hidden = true;
    element("pair-approve").hidden = element("pair-reject").hidden = true;
    if (current?.role === "host")
      void pairRequest("end", { code: current.code }, current.credential).catch(
        () => {},
      );
    if (forgetGuest && current?.role === "guest") {
      sessionStorage.removeItem("cinecove-spike-guest");
      void pairRequest(
        "leave",
        { code: current.code },
        current.credential,
      ).catch(() => {});
    }
  }
  const cleanup = () => {
    stopPairing();
    cleanupPeer();
  };

  navigator.serviceWorker?.addEventListener("message", (event) => {
    if (event.data.type !== "RANGE") return;
    const port = event.ports[0];
    if (!port) return;
    if (event.data.token !== token || ports.size >= 4 || !peer) {
      port.postMessage({
        error: "Source unavailable or range concurrency limit reached",
      });
      port.close();
      return;
    }
    const reader = bufferedReader ?? readWindow!;
    const controller = new AbortController();
    ports.set(port, controller);
    let reading = false;
    port.onmessage = async ({ data }) => {
      if (data.type === "CANCEL") {
        controller.abort();
        ports.delete(port);
        port.close();
        return;
      }
      if (
        data.type !== "READ" ||
        reading ||
        !Number.isSafeInteger(data.start) ||
        !Number.isInteger(data.length) ||
        data.length < 1 ||
        data.length > RANGE_WINDOW
      ) {
        port.postMessage({ error: "Invalid range read" });
        return;
      }
      reading = true;
      try {
        const bytes = await reader.range(
          data.start,
          data.length,
          controller.signal,
        );
        if (!controller.signal.aborted)
          port.postMessage({ bytes: bytes.buffer }, [bytes.buffer]);
      } catch (error) {
        controller.abort();
        port.postMessage({ error: String(error) });
        ports.delete(port);
        port.close();
      } finally {
        reading = false;
      }
    };
  });

  async function worker() {
    if (!window.isSecureContext || !("serviceWorker" in navigator))
      throw new SetupError(
        "Guest playback requires HTTPS and Service Worker support. Open the HTTPS tunnel URL in a full browser tab.",
      );
    await withTimeout(
      navigator.serviceWorker.register("/remote-spike/sw.js", {
        scope: "/remote-spike/",
        type: "module",
      }),
      10000,
      "Service Worker registration timed out. Check the HTTPS tunnel connection.",
    );
    stage("Waiting for Service Worker activation");
    await withTimeout(
      navigator.serviceWorker.ready,
      10000,
      "Service Worker activation timed out. Refresh the HTTPS page and try again.",
    );
    if (!navigator.serviceWorker.controller) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          navigator.serviceWorker.removeEventListener(
            "controllerchange",
            change,
          );
          reject(
            new SetupError("Reload the spike page to activate the worker"),
          );
        }, 5000);
        const change = () => {
          clearTimeout(timer);
          navigator.serviceWorker.removeEventListener(
            "controllerchange",
            change,
          );
          resolve();
        };
        navigator.serviceWorker.addEventListener("controllerchange", change);
        if (navigator.serviceWorker.controller) change();
      });
    }
  }

  async function sourceReady(source: Source, connection: RangePeer) {
    if (peer !== connection || connection.lastError) return;
    bufferedReader?.dispose();
    bufferedReader = new BufferedMediaReader(readWindow!, source.size);
    const capability = crypto.randomUUID();
    token = capability;
    const channel = new MessageChannel();
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        channel.port1.close();
        reject(new Error("Worker registration timed out"));
      }, 5000);
      channel.port1.onmessage = () => {
        clearTimeout(timer);
        channel.port1.close();
        resolve();
      };
      navigator.serviceWorker.controller!.postMessage(
        { type: "REGISTER", token, ...source },
        [channel.port2],
      );
    });
    if (peer !== connection || token !== capability || connection.lastError)
      return;
    connectedAt = performance.now();
    firstFrameMs = undefined;
    buffering = 0;
    seekMs.length = 0;
    video.src = `/remote-spike/media/${token}`;
    session("connected");
    stage("Source ready — choose Play");
    const saved = resumePlayback;
    resumePlayback = undefined;
    if (saved) {
      const controller = new AbortController();
      restoreController = controller;
      video.addEventListener(
        "loadedmetadata",
        () => {
          if (peer !== connection || token !== capability) return;
          video.currentTime = Math.max(
            0,
            Math.min(
              saved.position,
              Number.isFinite(video.duration)
                ? Math.max(0, video.duration - 0.05)
                : saved.position,
            ),
          );
          if (!saved.paused)
            void video.play().catch(() => {
              if (peer === connection && token === capability)
                status(
                  "Playback restored — choose Play to resume (browser autoplay permission required)",
                );
            });
          else video.pause();
        },
        { once: true, signal: controller.signal },
      );
    }
  }

  function create(
    ice: RTCIceServer[],
    file?: File,
    policy: RTCIceTransportPolicy = "all",
    transport?: RangeTransport,
  ) {
    if (flow === "manual") session("connecting");
    const current = new RangePeer(
      file,
      ice,
      (source) => {
        void sourceReady(source, current).catch((error) => {
          if (peer === current) status(String(error));
        });
      },
      (text) => {
        if (peer !== current) return;
        if (text === "connected") {
          session("connected");
          void current.connectionPath();
        }
        status(text);
        if (text === "disconnected") {
          rememberPlayback();
          restoreController?.abort();
          if (pairing?.transport === "trystero") {
            session("recovering");
            element("pair-reconnect").hidden = pairing.role !== "guest";
          }
          revokeCapability();
          status(
            `Host/peer disconnected: ${current.lastError} — ${flow === "qr" ? "guest can choose Reconnect playback while this session remains approved" : "reconnect using a new offer"}`,
          );
          results.textContent = JSON.stringify(diagnostics(), null, 2);
        }
      },
      policy,
      transport,
    );
    peer = current;
    readWindow = new ReadWindow((start, length, signal) =>
      current.read(start, length, signal),
    );
    return current;
  }

  function action(id: string, run: () => Promise<void> | void) {
    const button = element<HTMLButtonElement>(id);
    button.onclick = async () => {
      button.disabled = true;
      try {
        if (flow === "qr" && ["host", "guest", "answer"].includes(id))
          throw new SetupError(
            "QR pairing exchanges descriptions automatically. End QR pairing before using manual exchange.",
          );
        await run();
      } catch (error) {
        if (
          [
            "host",
            "guest",
            "answer",
            "pair-host",
            "pair-guest",
            "pair-approve",
            "pair-reject",
          ].includes(id)
        ) {
          lastSetupError = setupErrorMessage(error);
          status(`${setupStage}: ${lastSetupError}`);
          results.textContent = JSON.stringify(diagnostics(), null, 2);
        } else status(String(error));
      } finally {
        button.disabled = false;
      }
    };
  }
  action("host", async () => {
    lastSetupError = "";
    stage("Validating host inputs");
    const ice = parseIceServers(element<HTMLTextAreaElement>("ice").value);
    const file = element<HTMLInputElement>("file").files?.[0];
    if (!file) throw new SetupError("Select the host file first");
    cleanup();
    element<HTMLTextAreaElement>("outgoing").value = "";
    stage("Gathering host connection description…");
    const connection = create(ice, file);
    const offer = await connection.offer();
    if (peer !== connection) return;
    element<HTMLTextAreaElement>("outgoing").value = offer;
    stage("Send the offer to the guest, then accept their answer");
  });
  action("guest", async () => {
    lastSetupError = "";
    stage("Validating guest inputs");
    const ice = parseIceServers(element<HTMLTextAreaElement>("ice").value);
    const offer = parseDescription(
      element<HTMLTextAreaElement>("incoming").value,
      "offer",
    );
    cleanup();
    element<HTMLTextAreaElement>("outgoing").value = "";
    stage("Creating guest peer connection");
    const connection = create(ice);
    stage("Registering guest Service Worker");
    await worker();
    if (peer !== connection) return;
    stage("Applying host offer and gathering guest answer…");
    const answer = await connection.accept(JSON.stringify(offer));
    if (peer !== connection) return;
    element<HTMLTextAreaElement>("outgoing").value = answer;
    if (!connection.lastError) stage("Send the answer to the host");
  });
  action("answer", async () => {
    lastSetupError = "";
    stage("Validating guest answer");
    const answer = parseDescription(
      element<HTMLTextAreaElement>("incoming").value,
      "answer",
    );
    if (!peer) throw new SetupError("Create a host offer first");
    stage("Applying guest answer");
    await peer.accept(JSON.stringify(answer));
  });
  action("stop", cleanup);
  action("pair-stop", () => {
    cleanup();
    stage("Session ended / disconnected locally");
  });
  action("manual-mode", () => {
    cleanup();
    element<HTMLTextAreaElement>("incoming").value = "";
    element<HTMLTextAreaElement>("outgoing").value = "";
    stage("Manual exchange selected — create a fresh host offer");
  });

  function pairingIce() {
    const ice = parseIceServers(element<HTMLTextAreaElement>("ice").value);
    return !ice.length && element<HTMLInputElement>("pair-stun").checked
      ? [{ urls: "stun:stun.l.google.com:19302" }]
      : ice;
  }
  async function connectionIce(current: Pairing) {
    const config = await pairRequest<{
      iceServers: RTCIceServer[];
      relayOnly: boolean;
    }>(
      `ice?code=${current.code}`,
      undefined,
      current.credential,
      current.controller.signal,
    );
    if (pairing !== current) throw new SetupError("Pairing ended");
    element("relay-status").textContent = config.iceServers.length
      ? config.relayOnly
        ? "TURN configured — relay-only test"
        : "TURN configured — automatic direct/relay selection"
      : "TURN is not configured — direct connections only";
    return {
      ice: config.iceServers.length ? config.iceServers : current.ice,
      policy: config.relayOnly ? ("relay" as const) : ("all" as const),
    };
  }
  function pollPairing(current: Pairing) {
    async function tick() {
      if (pairing !== current) return;
      let stateReceived = false;
      const invitationVersion = current.invitationVersion ?? 0;
      try {
        const state = await pairRequest<PairState>(
          `state?code=${current.code}`,
          undefined,
          current.credential,
          current.controller.signal,
        );
        if (pairing !== current) return;
        if (current.reconnecting) {
          current.timer = setTimeout(() => void tick(), 500);
          return;
        }
        stateReceived = true;
        if (current.signalingInterrupted) {
          current.signalingInterrupted = false;
          current.interruptionStarted = undefined;
          lastSetupError = "";
          if (peer?.channel?.readyState === "open")
            status("Connected — pairing service recovered");
        }
        if (
          state.protocol !== 2 ||
          !Number.isFinite(state.expiresAt) ||
          !Number.isFinite(state.joinExpiresAt) ||
          typeof state.locked !== "boolean"
        )
          throw new SetupError(
            "Pairing server needs an update. Restart the local dev server and refresh both devices.",
          );
        current.transport = state.transport;
        current.expiresAt = state.expiresAt;
        element("session-deadline").textContent =
          `Invitation expires: ${new Date(state.joinExpiresAt).toLocaleTimeString()}. Session deadline: ${new Date(state.expiresAt!).toLocaleTimeString()}.`;
        if (current.role === "host") {
          element("pair-renew").hidden =
            state.transport !== "trystero" || !state.invitationCode;
          if (
            invitationVersion === (current.invitationVersion ?? 0) &&
            state.invitationCode &&
            state.invitationCode !== current.invitationCode
          )
            await showInvitation(current, state.invitationCode);
          if (pairing !== current) return;
          element("pair-lock").hidden = false;
          element("pair-lock").textContent = state.locked
            ? "Unlock room"
            : "Lock room";
          element("pair-lock").dataset.locked = String(state.locked);
          element("pair-remove").hidden = !state.guestPresent;
        }
        if (state.transport === "trystero") {
          if (current.role === "host") {
            element("pair-approve").hidden = element("pair-reject").hidden =
              !state.guestPending;
          }
          if (!state.approved) {
            session("connecting");
            if (peer) cleanupPeer();
            current.revision = 0;
            stage(
              current.role === "host"
                ? "Waiting for a guest — approve only the person you invited"
                : "Waiting for host approval — keep this page open",
            );
          } else if (current.revision !== state.revision) {
            rememberPlayback();
            cleanupPeer();
            element("pair-reconnect").hidden = true;
            session(resumePlayback ? "recovering" : "connecting");
            const config = await connectionIce(current);
            if (current.role === "guest") await worker();
            if (pairing !== current) return;
            if (!state.transportSecret)
              throw new SetupError("Missing approved transport credential");
            current.revision = state.revision;
            stage("Connecting with Trystero…");
            create(
              config.ice,
              current.file,
              config.policy,
              new TrysteroTransport(
                {
                  code: current.code,
                  credential: current.credential,
                  revision: state.revision,
                  secret: state.transportSecret,
                },
                config.ice,
                config.policy,
              ),
            );
          }
          if (pairing === current)
            current.timer = setTimeout(
              () => void tick(),
              peer?.channel?.readyState === "open" ? 2000 : 500,
            );
          return;
        }
        if (current.role === "host") {
          element("pair-approve").hidden = element("pair-reject").hidden =
            !state.guestPending;
          if (state.approved && current.revision !== state.revision) {
            cleanupPeer();
            current.revision = state.revision;
            current.answerApplied = false;
            current.sentCandidates = current.receivedCandidates = 0;
            current.descriptionPublished = false;
            stage("Preparing host connection for QR pairing…");
            const config = await connectionIce(current);
            const connection = create(config.ice, current.file, config.policy);
            const offer = parseDescription(
              await connection.offer(true),
              "offer",
            );
            if (pairing !== current) return;
            await pairRequest(
              "offer",
              {
                code: current.code,
                revision: current.revision,
                description: offer,
              },
              current.credential,
              current.controller.signal,
            );
            if (pairing !== current) return;
            current.descriptionPublished = true;
            stage("Guest approved — waiting for the guest answer");
          }
          if (state.guestPending)
            stage("Guest waiting — approve only the person you invited");
          if (state.answer && !current.answerApplied) {
            stage("Applying guest answer automatically…");
            await peer!.accept(JSON.stringify(state.answer));
            current.answerApplied = true;
          }
        } else if (!state.approved)
          stage("Waiting for host approval — keep this page open");
        else if (!state.offer)
          stage("Approved — waiting for the host connection description");
        else if (state.offer && current.revision !== state.revision) {
          cleanupPeer();
          current.revision = state.revision;
          current.sentCandidates = current.receivedCandidates = 0;
          current.descriptionPublished = false;
          stage("Preparing guest playback…");
          const config = await connectionIce(current);
          const connection = create(config.ice, undefined, config.policy);
          await worker();
          if (pairing !== current) return;
          stage("Connecting to host automatically…");
          const answer = parseDescription(
            await connection.accept(JSON.stringify(state.offer), true),
            "answer",
          );
          if (pairing !== current) return;
          await pairRequest(
            "answer",
            {
              code: current.code,
              revision: current.revision,
              description: answer,
            },
            current.credential,
            current.controller.signal,
          );
          current.descriptionPublished = true;
        }
        if (pairing !== current) return;
        if (
          peer &&
          current.descriptionPublished &&
          current.revision === state.revision &&
          !peer.lastError
        ) {
          const outgoing = peer
            .localCandidates(current.sentCandidates)
            .slice(0, 16);
          if (outgoing.length) {
            await pairRequest(
              "candidates",
              {
                code: current.code,
                revision: current.revision,
                offset: current.sentCandidates,
                candidates: outgoing,
              },
              current.credential,
              current.controller.signal,
            );
            if (pairing !== current) return;
            current.sentCandidates += outgoing.length;
          }
          if (peer.pc.remoteDescription) {
            const incoming = state.candidates.slice(current.receivedCandidates);
            await peer.addRemoteCandidates(incoming);
            current.receivedCandidates += incoming.length;
          }
        }
      } catch (error) {
        if (pairing !== current) return;
        current.signalingFailure = pairingFailureSummary(error);
        if (
          !stateReceived &&
          current.transport === "trystero" &&
          retryablePairingError(error)
        ) {
          current.interruptionStarted ??= Date.now();
          if (
            Date.now() - current.interruptionStarted >= 30000 ||
            Date.now() >= (current.expiresAt ?? Infinity)
          ) {
            endAccess(
              "Pairing service did not recover within the session recovery limit; reconnect after service is restored",
            );
            return;
          }
          current.signalingInterrupted = true;
          status(
            "Pairing service interrupted — retrying; existing playback may continue",
          );
          current.timer = setTimeout(() => void tick(), 2000);
          return;
        }
        if (
          !stateReceived &&
          current.transport === "trystero" &&
          !retryablePairingError(error)
        ) {
          endAccess(setupErrorMessage(error));
          return;
        }
        lastSetupError = peer?.lastError || setupErrorMessage(error);
        status(`${setupStage}: ${lastSetupError}`);
        results.textContent = JSON.stringify(diagnostics(), null, 2);
        return;
      }
      if (pairing === current)
        current.timer = setTimeout(() => void tick(), 500);
    }
    void tick();
  }
  async function showInvitation(current: Pairing, invitationCode: string) {
    const link = new URL("/remote-spike/", location.origin);
    link.hash = `join=${invitationCode}`;
    element<HTMLInputElement>("pair-link").value = link.href;
    element("pair-code-display").textContent =
      `Current invitation code: ${invitationCode}`;
    element("pair-note").textContent =
      location.protocol !== "https:"
        ? "This QR points to localhost. Open the HTTPS tunnel URL on the host and create a new QR for a separate device."
        : "Scan with the phone camera and open in Chrome. No description copying is needed.";
    await QRCode.toCanvas(element<HTMLCanvasElement>("pair-qr"), link.href, {
      width: 280,
      margin: 4,
      errorCorrectionLevel: "M",
    });
    if (pairing !== current) return;
    element("pair-share").hidden = false;
    current.invitationCode = invitationCode;
  }
  action("pair-renew", async () => {
    const current = pairing;
    if (current?.role !== "host") return;
    current.invitationVersion = (current.invitationVersion ?? 0) + 1;
    const renewed = await pairRequest<{ invitationCode: string }>(
      "renew",
      { code: current.code },
      current.credential,
      current.controller.signal,
    );
    if (pairing !== current) return;
    current.invitationVersion++;
    await showInvitation(current, renewed.invitationCode);
    if (pairing !== current) return;
    element("pair-share").scrollIntoView({ block: "center" });
    element<HTMLInputElement>("pair-link").focus({ preventScroll: true });
    element<HTMLInputElement>("pair-link").select();
    status(
      `Invitation renewed. New code: ${renewed.invitationCode}. Scan the QR or copy the selected guest link above.`,
    );
    // State polling still reconciles a renewal whose response was lost.
  });
  action("pair-host", async () => {
    lastSetupError = "";
    stage("Creating QR pairing");
    const file = element<HTMLInputElement>("file").files?.[0];
    if (!file) throw new SetupError("Select the host source file first");
    const ice = pairingIce();
    cleanup();
    qrControls(true);
    const room = await pairRequest<{ code: string; hostToken: string }>(
      "create",
      {
        durationMinutes: Number(
          element<HTMLSelectElement>("pair-duration").value,
        ),
        transport: element<HTMLSelectElement>("pair-transport").value,
        relayOnly: element<HTMLInputElement>("pair-relay").checked,
        hostPassword: element<HTMLInputElement>("relay-password").value,
      },
    );
    const current: Pairing = {
      code: room.code,
      credential: room.hostToken,
      role: "host",
      controller: new AbortController(),
      revision: 0,
      ice,
      file,
      answerApplied: false,
      sentCandidates: 0,
      receivedCandidates: 0,
      descriptionPublished: false,
    };
    pairing = current;
    endedPairing = undefined;
    session("connecting");
    await showInvitation(current, room.code);
    if (pairing !== current) return;
    stage(
      "QR ready — scan it with the guest phone, then approve the guest here",
    );
    pollPairing(current);
  });
  action("pair-guest", async () => {
    lastSetupError = "";
    stage("Joining QR pairing");
    const code = element<HTMLInputElement>("pair-code")
      .value.trim()
      .toUpperCase();
    if (!/^[A-F0-9]{10}$/.test(code))
      throw new SetupError(
        "Scan the host QR or enter its ten-character pairing code.",
      );
    const ice = pairingIce();
    let previous: {
      code?: string;
      guestToken?: string;
      playback?: { position: number; paused: boolean };
    } = {};
    try {
      previous = JSON.parse(
        sessionStorage.getItem("cinecove-spike-guest") || "{}",
      );
    } catch {
      /* Ignore invalid session data. */
    }
    stopPairing(false);
    cleanupPeer();
    if (
      previous.code === code &&
      previous.playback &&
      Number.isFinite(previous.playback.position) &&
      previous.playback.position >= 0 &&
      typeof previous.playback.paused === "boolean"
    )
      resumePlayback = previous.playback;
    qrControls(true);
    const result = await pairRequest<{
      guestToken: string;
      sessionCode: string;
    }>("join", {
      code,
      resumeToken: previous.code === code ? previous.guestToken : undefined,
    });
    if (!/^[A-F0-9]{10}$/.test(result.sessionCode || ""))
      throw new SetupError(
        "Pairing server needs an update. Restart the local dev server and refresh both devices.",
      );
    sessionStorage.setItem(
      "cinecove-spike-guest",
      JSON.stringify({
        code: result.sessionCode,
        guestToken: result.guestToken,
      }),
    );
    history.replaceState(null, "", `#join=${result.sessionCode}`);
    element<HTMLInputElement>("pair-code").value = result.sessionCode;
    const current: Pairing = {
      code: result.sessionCode,
      credential: result.guestToken,
      role: "guest",
      controller: new AbortController(),
      revision: 0,
      ice,
      answerApplied: false,
      sentCandidates: 0,
      receivedCandidates: 0,
      descriptionPublished: false,
    };
    pairing = current;
    endedPairing = undefined;
    session("connecting");
    stage("Waiting for host approval — keep this page open");
    pollPairing(current);
  });
  action("pair-approve", async () => {
    if (pairing?.role !== "host")
      throw new SetupError("Create a host pairing first");
    await pairRequest("approve", { code: pairing.code }, pairing.credential);
    element("pair-approve").hidden = element("pair-reject").hidden = true;
    stage("Guest approved — exchanging connection descriptions automatically");
  });
  action("pair-reject", async () => {
    if (pairing?.role !== "host")
      throw new SetupError("Create a host pairing first");
    await pairRequest("reject", { code: pairing.code }, pairing.credential);
    element("pair-approve").hidden = element("pair-reject").hidden = true;
  });
  action("pair-lock", async () => {
    const current = pairing;
    if (current?.role !== "host") return;
    await pairRequest(
      "lock",
      {
        code: current.code,
        locked: element("pair-lock").dataset.locked !== "true",
      },
      current.credential,
      current.controller.signal,
    );
  });
  action("pair-remove", async () => {
    const current = pairing;
    if (current?.role !== "host") return;
    await pairRequest(
      "reject",
      { code: current.code },
      current.credential,
      current.controller.signal,
    );
    if (pairing === current) cleanupPeer();
  });
  action("pair-reconnect", async () => {
    const current = pairing;
    if (current?.role !== "guest" || current.transport !== "trystero") return;
    current.reconnecting = true;
    try {
      await pairRequest(
        "reconnect",
        { code: current.code, revision: current.revision },
        current.credential,
        current.controller.signal,
      );
      if (pairing !== current) return;
      rememberPlayback();
      cleanupPeer();
      session("recovering");
      stage("Recovering playback - waiting for the host connection");
      element("pair-reconnect").hidden = true;
    } finally {
      current.reconnecting = false;
    }
  });
  action("diagnostics", () => {
    results.textContent = JSON.stringify(diagnostics(), null, 2);
  });
  action("copy-results", async () => {
    if (!results.textContent?.trim())
      throw new SetupError(
        "Choose Connection diagnostics or Record connection metrics first.",
      );
    try {
      await navigator.clipboard.writeText(results.textContent);
      status("JSON copied — paste it into the chat");
    } catch {
      const selection = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(results);
      selection?.removeAllRanges();
      selection?.addRange(range);
      status(
        "Clipboard access was blocked. Report selected — use Copy or Ctrl+C.",
      );
    }
  });
  action("verify", async () => {
    const file = element<HTMLInputElement>("reference").files?.[0];
    if (!peer?.source || !token || !file || file.size !== peer.source.size)
      throw new Error("Choose the same source file on the connected guest");
    const started = performance.now();
    let checked = 0;
    const starts = [
      0,
      Math.floor(file.size / 2),
      Math.max(0, file.size - 65536),
    ];
    for (let i = 0; i < 8; i++)
      starts.push(Math.floor(Math.random() * file.size));
    for (const start of starts) {
      const end = Math.min(file.size - 1, start + 65535);
      if (end < start) continue;
      const response = await fetch(`/remote-spike/media/${token}`, {
        headers: { Range: `bytes=${start}-${end}` },
      });
      if (response.status !== 206)
        throw new Error(`Range returned ${response.status}`);
      const remote = new Uint8Array(await response.arrayBuffer());
      const local = new Uint8Array(
        await file.slice(start, end + 1).arrayBuffer(),
      );
      if (
        remote.length !== local.length ||
        remote.some((byte, index) => byte !== local[index])
      )
        throw new Error(`Byte mismatch at ${start}`);
      checked += remote.length;
    }
    results.textContent = JSON.stringify(
      {
        exactBytes: true,
        sampledRanges: starts.length,
        checked,
        elapsedMs: performance.now() - started,
      },
      null,
      2,
    );
  });
  action("metrics", async () => {
    if (!peer) throw new Error("Connect a peer first");
    if (!peer.pc) throw new Error("Peer is still connecting");
    const path = await peer.connectionPath();
    results.textContent = JSON.stringify(
      {
        path,
        firstFrameMs,
        seekMs,
        bufferingEvents: buffering,
        bytesReceived: peer.bytesReceived,
        mediaBuffer: bufferedReader?.diagnostics(),
        peakPendingReads: peer.peakPending,
        peakSendBuffer: peer.peakBuffered,
        sendBufferMeasurement:
          pairing?.transport === "trystero"
            ? "application queue bytes (includes active action)"
            : "RTCDataChannel.bufferedAmount",
        elapsedMs: connectedAt ? performance.now() - connectedAt : undefined,
      },
      null,
      2,
    );
  });
  action("benchmark", async () => {
    if (!peer?.source?.size || !token)
      throw new Error("Connect a nonempty source first");
    const length = Math.min(peer.source.size, 32 * 1024 * 1024);
    const started = performance.now();
    const response = await fetch(`/remote-spike/media/${token}`, {
      headers: { Range: `bytes=0-${length - 1}` },
    });
    if (response.status !== 206 || !response.body)
      throw new Error(`Transfer returned ${response.status}`);
    const reader = response.body.getReader();
    let bytes = 0;
    try {
      while (true) {
        const next = await reader.read();
        if (next.done) break;
        bytes += next.value.byteLength;
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
    const elapsedMs = performance.now() - started;
    if (bytes !== length) throw new Error("Incomplete benchmark transfer");
    results.textContent = JSON.stringify(
      {
        bytes,
        elapsedMs,
        mebibytesPerSecond: bytes / 1048576 / (elapsedMs / 1000),
      },
      null,
      2,
    );
  });
  video.addEventListener("loadeddata", () => {
    firstFrameMs ??= performance.now() - connectedAt;
  });
  video.addEventListener("waiting", () => buffering++);
  video.addEventListener("seeking", () => {
    seekStarted = performance.now();
  });
  video.addEventListener("seeked", () => {
    if (seekStarted) seekMs.push(performance.now() - seekStarted);
    seekStarted = 0;
  });
  video.addEventListener("error", () =>
    status(
      "Playback failed — check browser codec support and host availability",
    ),
  );
  window.addEventListener("pagehide", () => {
    if (pairing?.role === "guest") {
      rememberPlayback();
      sessionStorage.setItem(
        "cinecove-spike-guest",
        JSON.stringify({
          code: pairing.code,
          guestToken: pairing.credential,
          playback: resumePlayback,
        }),
      );
    }
    stopPairing(false);
    cleanupPeer();
  });
  const invite = new URLSearchParams(location.hash.slice(1)).get("join");
  if (invite && /^[A-F0-9]{10}$/.test(invite)) {
    qrControls(true);
    element<HTMLInputElement>("pair-code").value = invite;
    stage(
      "Pairing invitation ready — tap Join pairing and keep this page open",
    );
    try {
      const previous = JSON.parse(
        sessionStorage.getItem("cinecove-spike-guest") || "{}",
      );
      if (previous.code === invite && previous.guestToken)
        element<HTMLButtonElement>("pair-guest").click();
    } catch {
      /* A fresh join works without stored credentials. */
    }
  }
}
