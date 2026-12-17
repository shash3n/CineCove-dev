import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import QRCode from "qrcode";
import VideoPlayer from "../components/VideoPlayer";
import type { Preferences, VideoEntry } from "../types";
import { SharingSession } from "./session";
import type { SharingState } from "./session";
import { SetupError, setupErrorMessage } from "./setup";
import { CONVERSION_LIMIT, PlaybackService } from "../lib/media";

export type ShareSelection = { entry: VideoEntry; file?: File };
export default function RemoteSharing({
  open,
  selection,
  videos,
  selectVideo,
  browseLibrary,
  reconnectFile,
  close,
  prefs,
  setPrefs,
  notify,
}: {
  open: boolean;
  selection: ShareSelection | null;
  videos: VideoEntry[];
  selectVideo: (video: VideoEntry) => void;
  browseLibrary: () => void;
  reconnectFile: (file: File) => void;
  close: () => void;
  prefs: Preferences;
  setPrefs: (prefs: Preferences) => void;
  notify: (text: string, error?: boolean) => void;
}) {
  const [state, setState] = useState<SharingState>({
    phase: "idle",
    message: "Share one selected video with an approved guest.",
  });
  const [code, setCode] = useState(
    () => new URLSearchParams(location.hash.slice(1)).get("join") || "",
  );
  const [mode, setMode] = useState<"share" | "join">(() =>
    selection
      ? "share"
      : location.pathname.startsWith("/remote-spike/watch/")
        ? "join"
        : "share",
  );
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (selection) setMode("share");
  }, [selection]);
  useEffect(() => {
    if (open) heading.current?.focus();
  }, [open, selection]);
  const [password, setPassword] = useState("");
  const [duration, setDuration] = useState(240);
  const [discovery, setDiscovery] = useState(true);
  const [relayOnly, setRelayOnly] = useState(false);
  const [busy, setBusy] = useState(false);
  const [optimize, setOptimize] = useState(false);
  const [preparation, setPreparation] = useState<number | null>(null);
  const preparationEngine = useRef<PlaybackService | null>(null);
  const preparationTicket = useRef(0);
  useEffect(() => {
    setOptimize(false);
    setPreparation(null);
    return () => {
      preparationTicket.current++;
      preparationEngine.current?.cancel();
    };
  }, [selection?.file]);
  const [playerOpen, setPlayerOpen] = useState(false);
  const [mini, setMini] = useState(false);
  const [blinds, setBlinds] = useState(false);
  const [entry, setEntry] = useState<VideoEntry | null>(null);
  const session = useRef<SharingSession | null>(null);
  const qr = useRef<HTMLCanvasElement>(null);
  const invitationPanel = useRef<HTMLDivElement>(null);
  const codeInput = useRef<HTMLInputElement>(null);
  const [shareNotice, setShareNotice] = useState("");
  const [shareFallback, setShareFallback] = useState(false);
  const [qrReady, setQrReady] = useState(false);
  const [sharing, setSharing] = useState(false);
  const linkInput = useRef<HTMLInputElement>(null);
  const notifyRef = useRef(notify);
  notifyRef.current = notify;
  useEffect(() => {
    const current = new SharingSession(setState);
    session.current = current;
    const code = new URLSearchParams(location.hash.slice(1)).get("join") || "";
    const timer = setTimeout(() => {
      const saved = SharingSession.stored(code);
      if (
        code &&
        (saved ||
          new URLSearchParams(location.hash.slice(1)).get("connect") === "1")
      )
        void current
          .join(
            code,
            saved?.discovery ??
              new URLSearchParams(location.hash.slice(1)).get("discovery") !==
                "0",
          )
          .catch((error) => notifyRef.current(setupErrorMessage(error), true));
    }, 0);
    const hide = () => session.current?.dispose(true);
    window.addEventListener("pagehide", hide);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("pagehide", hide);
      session.current?.dispose();
    };
  }, []);
  const source = state.source;
  useEffect(() => {
    if (!source) return;
    setEntry({
      id: source.url,
      name: source.title || "Shared video",
      size: source.size,
      modified: 0,
      format: source.mime.split("/")[1] || "video",
      added: Date.now(),
      duration: 0,
      width: 0,
      height: 0,
      position: source.resume?.position || 0,
      favorite: false,
    });
    if (source.resume) setPlayerOpen(true);
  }, [source]);
  useEffect(() => {
    if (!playerOpen || !source || mini) return;
    const root = document.getElementById("root");
    if (root) root.inert = true;
    return () => {
      if (root) root.inert = false;
    };
  }, [playerOpen, source, mini]);
  const link = state.invitationCode
    ? `${location.origin}/remote-spike/watch/#join=${state.invitationCode}`
    : "";
  useEffect(() => {
    setQrReady(false);
    if (qr.current && link)
      void QRCode.toCanvas(qr.current, link, { width: 240, margin: 4 })
        .then(() => setQrReady(true))
        .catch(() =>
          notifyRef.current(
            "The QR could not be drawn. Copy the invitation link instead.",
            true,
          ),
        );
  }, [link, open]);
  useEffect(() => {
    if (open && link && state.role === "host") {
      invitationPanel.current?.scrollIntoView({ block: "center" });
      invitationPanel.current?.focus({ preventScroll: true });
      setShareNotice("");
    }
  }, [link, open, state.role]);
  const copyInvitation = async (value: string, kind: "link" | "code") => {
    try {
      await navigator.clipboard.writeText(value);
      setShareNotice(
        `${kind === "link" ? "Link" : "Code"} copied. Paste it into any messaging app.`,
      );
    } catch {
      const input = kind === "link" ? linkInput.current : codeInput.current;
      input?.focus();
      input?.select();
      setShareNotice(
        `Clipboard access is unavailable. The ${kind} is selected; use Copy or Ctrl+C.`,
      );
    }
  };
  const shareInvitation = async () => {
    if (sharing) return;
    setShareNotice("");
    if (!navigator.share) {
      setShareFallback(true);
      setShareNotice("Choose an app below, or copy the invitation link.");
      return;
    }
    setSharing(true);
    try {
      await navigator.share({
        title: "Join my CineCove screening",
        text: `Invitation code: ${state.invitationCode}`,
        url: link,
      });
      setShareNotice("Invitation shared. Approve your guest when they join.");
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") return;
      setShareFallback(true);
      setShareNotice(
        "App sharing is unavailable here. Use an option below or copy the link.",
      );
    } finally {
      setSharing(false);
    }
  };
  const shareText = `Join my CineCove screening.\n${link}\nInvitation code: ${state.invitationCode || ""}`;
  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    try {
      await action();
    } catch (error) {
      notify(setupErrorMessage(error), true);
    } finally {
      setBusy(false);
    }
  };
  const reset = () => {
    preparationTicket.current++;
    preparationEngine.current?.cancel();
    preparationEngine.current = null;
    setPreparation(null);
    session.current?.dispose();
    session.current = new SharingSession(setState);
    setState(session.current.state);
    setPlayerOpen(false);
    setEntry(null);
    setPassword("");
  };
  const active = state.phase !== "idle" && state.phase !== "ended";
  const creationFailed =
    state.phase === "ended" && state.role === "host" && !state.invitationCode;
  const guestEntry = location.pathname.startsWith("/remote-spike/watch/");
  if (!open && !active) return null;
  return (
    <>
      <section
        className="remote-sharing"
        aria-label="Remote sharing"
        hidden={!open}
      >
        <header>
          <div>
            <span className="eyebrow">WATCH FROM ANOTHER DEVICE</span>
            <h1 ref={heading} tabIndex={-1}>
              Remote sharing
            </h1>
            <p className="fine-print">Preview · One host and one guest</p>
          </div>
          <button
            className="button subtle"
            onClick={() => {
              if (active)
                void run(async () => {
                  await session.current?.end();
                  reset();
                  close();
                });
              else {
                reset();
                close();
              }
            }}
            disabled={busy}
          >
            {active ? "End session and close" : "Back to library"}
          </button>
        </header>
        <p>
          Choose a video, send an invitation, then approve your guest. Keep
          CineCove open and this device awake while sharing. Guests can save the
          shared video.
        </p>
        {state.phase !== "idle" && (
          <p role="status" data-testid="remote-status" data-phase={state.phase}>
            {state.message}
          </p>
        )}
        {state.expiresAt && (
          <p className="fine-print">
            Invitation expires{" "}
            {new Date(state.joinExpiresAt!).toLocaleTimeString()}. Viewing ends{" "}
            {new Date(state.expiresAt).toLocaleTimeString()}.
          </p>
        )}
        {state.phase === "ended" && !creationFailed && (
          <button className="button subtle" onClick={reset}>
            Start another session
          </button>
        )}
        {(state.phase === "idle" || creationFailed) && (
          <>
            <div className="remote-mode" aria-label="Sharing options">
              <button
                className={`button ${mode === "share" ? "primary" : "subtle"}`}
                aria-pressed={mode === "share"}
                onClick={() => setMode("share")}
              >
                Share a video
              </button>
              <button
                className={`button ${mode === "join" ? "primary" : "subtle"}`}
                aria-pressed={mode === "join"}
                onClick={() => setMode("join")}
              >
                Join someone
              </button>
            </div>
            {mode === "share" && (
              <div className="remote-step">
                <span className="eyebrow">1 · CHOOSE A VIDEO</span>
                <label>
                  Video to share
                  <select
                    aria-label="Video to share"
                    value={selection?.entry.id || ""}
                    onChange={(event) => {
                      const video = videos.find(
                        (video) => video.id === event.target.value,
                      );
                      if (video) selectVideo(video);
                    }}
                  >
                    <option value="" disabled>
                      Choose from your library
                    </option>
                    {videos.map((video) => (
                      <option key={video.id} value={video.id}>
                        {video.name}
                      </option>
                    ))}
                  </select>
                </label>
                {!videos.length && (
                  <p>Import a video into your library to get started.</p>
                )}
                <button className="button subtle" onClick={browseLibrary}>
                  {videos.length ? "Browse library" : "Go to library"}
                </button>
              </div>
            )}
            {mode === "share" && selection && (
              <div>
                <span className="eyebrow">2 · CREATE AN INVITATION</span>
                <h3>{selection.entry.name}</h3>
                {!selection.file && (
                  <div className="remote-reconnect">
                    <p>
                      This browser needs access to the original file before it
                      can be shared.
                    </p>
                    <label>
                      Reconnect selected video
                      <input
                        type="file"
                        accept="video/*,.mkv,.avi,.mov"
                        onChange={(event) => {
                          const file = event.target.files?.[0];
                          if (file) reconnectFile(file);
                          event.target.value = "";
                        }}
                      />
                    </label>
                  </div>
                )}
                <label>
                  <input
                    type="checkbox"
                    checked={optimize}
                    disabled={
                      busy ||
                      !selection.file ||
                      selection.file.size > CONVERSION_LIMIT
                    }
                    onChange={(event) => setOptimize(event.target.checked)}
                  />{" "}
                  Optimize for remote sharing
                </label>
                <p className="fine-print">
                  Prepares a smaller H.264 MP4 copy, up to 1280 pixels wide,
                  with stereo audio for slower connections. Preparation can take
                  several minutes. Uses the first video and audio tracks;
                  additional tracks and embedded captions are omitted. Your
                  original stays untouched. Browser preparation supports files
                  up to 256 MB; for larger movies, import a smaller copy
                  prepared with a desktop converter.
                </p>
                {preparation !== null && (
                  <div role="status">
                    <p>
                      Preparing sharing copy… {Math.round(preparation * 100)}%
                    </p>
                    <button
                      className="button subtle"
                      onClick={() => {
                        preparationTicket.current++;
                        preparationEngine.current?.cancel();
                        setPreparation(null);
                      }}
                    >
                      Cancel preparation
                    </button>
                  </div>
                )}
                <label>
                  Viewing duration{" "}
                  <select
                    aria-label="Remote viewing duration"
                    value={duration}
                    onChange={(event) => setDuration(+event.target.value)}
                  >
                    <option value={30}>30 minutes</option>
                    <option value={60}>1 hour</option>
                    <option value={120}>2 hours</option>
                    <option value={240}>4 hours</option>
                  </select>
                </label>
                <label>
                  Host password{" "}
                  <input
                    type="password"
                    autoComplete="off"
                    value={password}
                    maxLength={256}
                    onChange={(event) => setPassword(event.target.value)}
                  />
                </label>
                <p className="fine-print">
                  If this sharing service has a host password, enter it here.
                  Guests do not need this password.
                </p>
                {creationFailed && (
                  <div className="remote-create-error" role="alert">
                    <strong>Invitation not created</strong>
                    <p>{state.message}</p>
                    <p>
                      {/password/i.test(state.message)
                        ? "Enter the correct host password above, then try again."
                        : "Check the message above, then try again."}
                    </p>
                  </div>
                )}
                <button
                  className="button primary"
                  disabled={busy || !selection.file}
                  onClick={() =>
                    void run(async () => {
                      if (!selection.file) return;
                      if (creationFailed) reset();
                      const ticket = ++preparationTicket.current;
                      let shared = selection.file;
                      if (optimize) {
                        const engine = new PlaybackService();
                        preparationEngine.current = engine;
                        setPreparation(0);
                        try {
                          const blob = await engine.convert(
                            shared,
                            "remote",
                            (n) => {
                              if (preparationTicket.current === ticket)
                                setPreparation(n);
                            },
                          );
                          if (preparationTicket.current !== ticket) return;
                          shared = new File([blob], "remote-sharing.mp4", {
                            type: "video/mp4",
                          });
                        } catch (error) {
                          if (preparationTicket.current !== ticket) return;
                          throw error;
                        } finally {
                          if (preparationEngine.current === engine)
                            preparationEngine.current = null;
                          if (preparationTicket.current === ticket)
                            setPreparation(null);
                        }
                      }
                      if (preparationTicket.current !== ticket) return;
                      await session.current?.host(
                        shared,
                        selection.entry.name,
                        duration,
                        password,
                        discovery,
                        relayOnly,
                      );
                      setPassword("");
                    })
                  }
                >
                  {busy
                    ? "Creating invitation…"
                    : creationFailed
                      ? "Try creating invitation again"
                      : "Create remote invitation"}
                </button>
              </div>
            )}
            {mode === "join" && (
              <div>
                <label>
                  Invitation code{" "}
                  <input
                    aria-label="Remote invitation code"
                    value={code}
                    maxLength={10}
                    onChange={(event) =>
                      setCode(event.target.value.toUpperCase())
                    }
                  />
                </label>
                <button
                  className="button primary"
                  disabled={busy}
                  onClick={() =>
                    void run(async () => {
                      const clean = code.trim().toUpperCase();
                      if (!/^[A-F0-9]{10}$/.test(clean))
                        throw new SetupError(
                          "Enter the ten-character invitation code from your host.",
                        );
                      if (!guestEntry) {
                        location.assign(
                          `/remote-spike/watch/#join=${clean}&connect=1&discovery=${discovery ? "1" : "0"}`,
                        );
                        return;
                      }
                      await session.current?.join(clean, discovery);
                    })
                  }
                >
                  Join remote session
                </button>
              </div>
            )}
            <details className="remote-advanced">
              <summary>Advanced connection settings</summary>
              <p className="fine-print">
                Automatic connection is recommended. Change these only when
                troubleshooting.
              </p>
              <label>
                <input
                  type="checkbox"
                  checked={discovery}
                  onChange={(event) => setDiscovery(event.target.checked)}
                />{" "}
                Help devices connect across networks
              </label>
              <p className="fine-print">
                Uses a public connection-discovery service. Your video stays
                between the approved devices.
              </p>
              {mode === "share" && (
                <>
                  <label>
                    <input
                      type="checkbox"
                      checked={relayOnly}
                      onChange={(event) => setRelayOnly(event.target.checked)}
                    />{" "}
                    Always use the configured relay
                  </label>
                  <p className="fine-print">
                    Requires a relay configured by the host. Automatic mode
                    already uses it when needed.
                  </p>
                </>
              )}
            </details>
          </>
        )}
        {state.role === "host" && active && (
          <>
            <h3>Sharing {state.title}</h3>
            {link && (
              <div
                className="remote-invitation"
                ref={invitationPanel}
                tabIndex={-1}
                aria-label="Share your invitation"
              >
                <div className="remote-share-heading">
                  <span className="eyebrow">3 · INVITE YOUR GUEST</span>
                  <h2>Your invitation is ready</h2>
                  <p>
                    Scan the QR, send the link, or share the code. You’ll
                    approve the guest before they can watch.
                  </p>
                </div>
                <div className="remote-share-grid">
                  <div className="remote-qr-wrap">
                    <canvas ref={qr} aria-label="Remote guest invitation QR" />
                    <p className="fine-print">
                      Scan with the guest device’s camera
                    </p>
                  </div>
                  <div className="remote-share-fields">
                    <label>
                      Invitation link
                      <input
                        aria-label="Remote guest invitation link"
                        ref={linkInput}
                        readOnly
                        value={link}
                        onFocus={(event) => event.target.select()}
                      />
                    </label>
                    <div className="remote-share-actions">
                      <button
                        className="button primary"
                        onClick={() => void copyInvitation(link, "link")}
                      >
                        Copy link
                      </button>
                      <button
                        className="button subtle"
                        disabled={sharing}
                        onClick={() => void shareInvitation()}
                      >
                        Share with apps
                      </button>
                    </div>
                    <label>
                      Invitation code
                      <input
                        aria-label="Remote invitation code to share"
                        className="remote-share-code"
                        ref={codeInput}
                        readOnly
                        value={state.invitationCode || ""}
                        onFocus={(event) => event.target.select()}
                      />
                    </label>
                    <button
                      className="button subtle"
                      onClick={() =>
                        void copyInvitation(state.invitationCode || "", "code")
                      }
                    >
                      Copy code
                    </button>
                    <button
                      className="button subtle"
                      onClick={() => {
                        if (!qr.current || !qrReady) return;
                        const anchor = document.createElement("a");
                        anchor.href = qr.current.toDataURL("image/png");
                        anchor.download = "cinecove-invitation.png";
                        anchor.click();
                      }}
                    >
                      Save QR image
                    </button>
                  </div>
                </div>
                {shareFallback && (
                  <div
                    className="remote-app-options"
                    aria-label="Share invitation using another app"
                  >
                    <a
                      className="button subtle"
                      href={`https://wa.me/?text=${encodeURIComponent(shareText)}`}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      WhatsApp
                    </a>
                    <a
                      className="button subtle"
                      href={`mailto:?subject=${encodeURIComponent("Join my CineCove screening")}&body=${encodeURIComponent(shareText)}`}
                    >
                      Email
                    </a>
                    <p className="fine-print">
                      For other apps, copy the link above and paste it into your
                      message.
                    </p>
                  </div>
                )}
                <p
                  className="remote-share-notice"
                  role="status"
                  aria-live="polite"
                >
                  {shareNotice}
                </p>
                <button
                  className="button subtle"
                  disabled={busy}
                  onClick={() =>
                    void run(async () => {
                      await session.current?.control("renew");
                    })
                  }
                >
                  Renew invitation
                </button>
              </div>
            )}
          </>
        )}

        {state.role === "host" && active && (
          <>
            {state.guestPending && (
              <button
                className="button primary"
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    await session.current?.control("approve");
                  })
                }
              >
                Approve remote guest
              </button>
            )}
            {state.guestPresent && (
              <button
                className="button subtle"
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    await session.current?.control("reject");
                  })
                }
              >
                Remove remote guest
              </button>
            )}
            <button
              className="button subtle"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  await session.current?.control("lock", !state.locked);
                })
              }
            >
              {state.locked ? "Unlock remote room" : "Lock remote room"}
            </button>
          </>
        )}
        {state.phase === "recovering" && state.role === "guest" && (
          <button
            className="button primary"
            disabled={busy}
            onClick={() =>
              void run(async () => {
                await session.current?.reconnect();
              })
            }
          >
            Reconnect remote playback
          </button>
        )}
        {source && (
          <article className="remote-source" aria-label="Approved remote video">
            <h3>{source.title || "Shared video"}</h3>
            <p>
              Available only while this session remains approved. Embedded
              tracks are prepared on the host when needed. Timeline thumbnails
              and video conversion remain unavailable for remote video.
            </p>
            <button
              className="button primary"
              onClick={() => setPlayerOpen(true)}
            >
              Play shared video
            </button>
          </article>
        )}
      </section>
      {playerOpen &&
        source &&
        entry &&
        entry.id === source.url &&
        createPortal(
          <div className={`playback-host ${mini ? "mini-host" : ""}`}>
            <VideoPlayer
              key={source.url}
              entry={entry}
              remote={{
                url: source.url,
                paused: source.resume?.paused ?? false,
                createTracks: source.createTracks,
                onCheckpoint: (position, paused) =>
                  session.current?.checkpoint(position, paused),
                diagnostics: () => session.current?.diagnostics() ?? null,
              }}
              prefs={prefs}
              setPrefs={setPrefs}
              onSave={(patch) =>
                setEntry((entry) => (entry ? { ...entry, ...patch } : entry))
              }
              onClose={() => {
                setPlayerOpen(false);
                setMini(false);
                setBlinds(false);
              }}
              onFavorite={() =>
                notify(
                  "Remote videos stay in this session and are not saved to your local library.",
                )
              }
              notify={notify}
              blinds={blinds}
              setBlinds={setBlinds}
              onNext={() => {}}
              queueCount={0}
              queuePanel={<p>Remote sessions share one video at a time.</p>}
              mini={mini}
              onMinimize={() => setMini(true)}
              onExpand={() => setMini(false)}
              onPrevious={() => {}}
            />
          </div>,
          document.body,
        )}
    </>
  );
}
