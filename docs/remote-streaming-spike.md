# Remote streaming spike

## Buffering and local MKV follow-up — November 10, 2026

Guest playback now uses `BufferedMediaReader` in both the diagnostic harness and
the integrated player. A source-scoped, in-memory LRU holds at most 16 MiB of
aligned original-byte chunks. Overlapping reads share network work and cached
bytes; audio/subtitle assets use their own uncached asset reads, so their offsets
cannot collide with video offsets. Up to 16 rolling speculative reads fill a
throughput-based horizon (approximately two seconds of measured transfer, clamped
between 510 KiB and 8 MiB). This horizon is measured in bytes, not playable time.
The existing shared 16-read scheduler prioritizes demanded chunks over queued
speculative chunks. Nonsequential requests cancel old speculation; individual
range cancellation releases its interest in shared reads. Disconnect/revocation
disposes the cache. Nothing is written to persistent media storage, and worker
HTTP responses retain `no-store` and tab-bound capability checks.

The sharing form offers **Optimize for remote sharing** before invitation creation.
For files up to the existing 256 MiB browser-conversion limit, it prepares a
temporary fast-start H.264 MP4 with a maximum width of 1280 pixels, a 2.5 Mbps
video rate cap/5 Mb encoder buffer, and 128 kbps stereo AAC when audio exists.
It uses the first video/audio streams and omits other tracks and embedded
captions, as disclosed by the form. The original file/library entry is unchanged;
the guest receives the prepared copy without loading FFmpeg. Preparation is
explicit, cancellable, and completes before creating an invitation. Small or
already-efficient input files are not guaranteed to shrink. This is one prepared
quality, not HLS/DASH, automatic quality switching, or a native host transcoder
for large movies. Network dips below that quality's bitrate can still stall.

**Playback settings → Copy playback details** is available during normal remote
playback and reports playable buffer seconds, waiting-event stall counts/duration,
cache bytes/hits, and transfer-rate estimates alongside peer diagnostics. These
are application observations; cache limits are not total browser-process memory
limits, and transfer estimates are not independent link-capacity measurements.

For local MKV playback, embedded audio now requests 30-second windows instead of
120 seconds and prefetches the next window in the final ten seconds. Remote
track protocol windows remain 120 seconds for compatibility. The local extraction
service deduplicates subtitle requests and retains up to three audio-window
promises for repeat selections/seeks. Source disposal clears those caches.
Internal audio-window pauses no longer change the player's visible play/pause
state, wake controls, or save a user-pause checkpoint; explicit Play/Pause during
preparation still updates playback intent. First-time engine loading, container
probing, and full subtitle extraction still take time, especially for large MKVs.

Verification: 125 unit tests pass, including overlapping exact-byte reads, rolling
prefetch past a slow chunk, cancellation with multiple consumers, cache eviction,
and revocation. Chrome checks cover optimized-copy host preparation and real
guest playback without guest FFmpeg, buffer diagnostics, removal, slow-file seek
cancellation, exact ranges/HTTP semantics/disconnect, and integrated playback and
reconnect. Enabled and disabled frontend builds pass. Physical/mobile/TURN
performance is still a release gate; local synthetic runs do not prove reduced
stalling on a real internet connection.

The local Chrome MKV regression also passes using a three-minute fixture with
two AAC tracks and SRT captions. It crosses the 120-second position with controls
hidden, observes an actual internal pause and a new decoded audio window, and
asserts that controls never become visible during the transition. Subtitle
defaults/toggle, alternate audio, seeking, playback speed, close/reopen/resume,
and independent output decoding remain covered. The test now explicitly closes
and expands the mini-player when testing a fresh player mount.

Phase 0 began on November 2, 2026, on `feature/remote-streaming-spike`. This is a disposable technical experiment, disabled by default. It has not been merged or deployed. The browser-only architecture remains provisional until the remaining acceptance checks below pass.

## Invitation actions and remote embedded tracks — November 2, 2026

The user confirmed that a missing host password explained the absent invitation. Creation failures now keep the form available with an inline **Invitation not created** message and retry. Success scrolls/focuses a **Your invitation is ready** card with the actual QR, link, code, **Copy link**, **Copy code**, **Save QR image**, and **Share with apps**. App sharing uses the native dialog when available, with WhatsApp/email/copy options otherwise; cancellation and clipboard denial are handled. Passwords, participant credentials, and selected titles are excluded from shared invitation payloads. [Sharing control details](remote-player-integration.md#invitation-sharing-controls--november-2-2026).

The user clarified that embedded audio/subtitle tracks were missing only for the remote guest. The integrated peer now advertises track support and offers host-side catalog discovery, supported text-subtitle extraction, and explicitly selected alternate audio in bounded two-minute stereo AAC windows. The default browser audio continues until the guest chooses another track. Original video bytes remain unchanged, choices remain local, and no media/track metadata enters admission/signaling APIs. Auxiliary assets share the existing 16-read scheduler and are released on transfer/cancel/revocation. Guest FFmpeg loading is not required. Older track-free hosts remain compatible. [Track behavior, caps, and remaining gates](remote-embedded-tracks.md).

Verification: **95 unit tests pass**, including peer catalog/cue/audio transfer, asset release, invalid ID/time rejection, and shared read bounds. Chrome passes **11** local/integrated-player checks and **three** retained harness regressions. Edge passes invitation sharing/password retry and embedded-caption/alternate-audio checks. The MKV fixture contains two AAC tracks and SRT captions; checks verify actual audio playback/seeking, return to browser audio, exact original video range bytes, active audio/video stop on removal, no guest FFmpeg-core load, and no captions/language in admission HTTP bodies. QR decoding, clipboard denial, native-share request payload, app-link construction, and QR download are also covered. Native app sharing is mocked; tests do not send messages or prove OS/app delivery. Enabled and disabled builds pass; production remains disabled. Larger files, codecs/image subtitles, relay/mobile/slow-host performance, and process-memory measurements remain open release checks.

## Sharing-page usability fix — November 2, 2026

The normal app now has a dedicated **Remote sharing** sidebar page with **Share a video** and **Join someone** modes, a library picker, original-file reconnection, and collapsed plain-language connection settings. This fixes the guest-URL branch that hid host controls after selecting **Share remotely**. Refresh and navigation preserve the page/session; leaving the page does not implicitly disconnect playback. The feature flag still gates the sidebar and lazy module.

The main integrated playback case, guest-URL/file-reconnection case, and normal-app refresh case pass in Edge; Chrome verifies the same page paths and existing browser navigation. Mobile layout was visually inspected. All 92 unit tests and enabled/disabled builds pass. See [updated usage and checks](remote-player-integration.md).

## Selected-video player/library integration — November 2, 2026

The opt-in normal library now offers **Share remotely** for a selected local video, with host invitation/approval controls and a real CineCove guest-player entry at `/remote-spike/watch/`. An approved guest sees only the selected source, plays original bytes through the existing scoped worker/range transport, and can use the normal player with native tracks and their own sidecar subtitles. Remote entries/history remain ephemeral, titles are sent only on the approved peer channel, and local-file-only extraction/conversion/timeline previews are disabled for remote sources. The host's local-file path and diagnostic harness remain available.

[Integration setup, tested boundaries, and limitations](remote-player-integration.md) document the new reusable session/media bridge, reload/reconnect restoration, capability revocation, flag behavior, and the deliberately limited single-video scope. Watch synchronization, full remote catalogs/playlists, and production release remain staged. Integration test previews now use a neutral dark synthetic clip instead of the colorful “Selected Screening” fixture, as requested by the user.

Verification: **92 unit tests pass**. The integrated selected-video flow passes in Chrome against the Vite adapter and Edge against the built standalone service across origins. It covers real player playback/seek, exact bytes, guest-local subtitles, invitation renewal without interruption, reload, peer-loss reconnect, fresh capabilities, revocation, cleared resume credentials, no guest library persistence, and no FFmpeg-core loading for remote playback. A final Edge check verifies recovery with the guest's local-library auto-resume preference disabled. Three existing harness regressions pass (signaling interruptions/revocation, slow-file seek cancellation, exact ranges/disconnect). Six local-player checks pass across app playback/conversion/history/subtitles, episode/subtitle settings, timeline previews, and current queue layout. The older queue/blinds test's missing-button failure reproduces against unchanged HEAD source and remains a recorded pre-existing mismatch. Enabled and explicitly disabled builds are checked separately; the disabled artifact omits the guest entry, lazy sharing chunk, and sharing controls.

## Standalone admission foundation — November 2, 2026

Admission now has a buildable single-process Node service, with the same room store, request handler, and TURN issuer used by the preserved Vite adapter. Server code lives under `server/remote/`; `scripts/spike-signaling.ts` and `scripts/spike-turn.ts` are compatibility adapters for the existing harness/tests. `npm run admission:build` emits an independent `dist-admission/main.mjs` artifact; `npm run admission:start` runs it without Vite or frontend assets at runtime.

The standalone service requires explicit enablement, an exact frontend-origin allowlist, and its own private host-creation password. It adds restricted CORS/preflight behavior, browser-visible authoritative/version markers, readiness, and bounded HTTP server settings. The client optionally uses `VITE_REMOTE_ADMISSION_URL`, without cookies, redirects, or silent admission fallback; absent configuration preserves same-origin local pairing. The frontend spike remains disabled by default. No deployment, hosting provisioning, Docker/provider/firewall changes, or local credential-file edits were performed.

See [standalone setup, lifecycle limits, and verification](remote-admission-service.md). One process owns ephemeral rooms; restart invalidates them. This is the deployable Node option from the plan, not a durable or horizontally scalable production admission system. Production security/operational review, real hosted verification, player/library integration, and watch synchronization remain staged.

Verification: **91 unit tests pass**. Chrome passes all **15 streaming tests** through the extracted Vite adapter. Against the built standalone artifact on a separate origin, Chrome passes **five checks**: HTTP security/CORS boundaries, session controls, renewal/approved reload and replacement, exact range bytes/cancellation/disconnect, and MP4 playback with paused/playing/autoplay-blocked recovery. Edge passes **three standalone checks**: HTTP boundaries, renewal, and MP4 recovery. Readiness/version markers, explicit CORS preflight, origin denial, mandatory host password, participant roles, approval-gated TURN access, payload size, and revocation are covered. The standalone build, spike-enabled frontend with external admission configured, and explicitly disabled frontend build pass; the disabled build omits the spike HTML/client entry. Browser tests used separate local processes, synthetic media and passwords, and blanked TURN variables; they do not verify a hosted service or physical relay path.

## Invitation renewal — November 2, 2026

Trystero hosts now have **Renew invitation**. It replaces the QR/link/code with a fresh ten-minute invitation for the same live room. The old invitation immediately stops accepting new joins; approved participants retain their credentials, transport secret/revision, pending signaling, cached TURN issuance, and current media capability. Reload/reconnect uses a stable session locator instead of the replaceable invitation. Admission responses return that locator only after a valid join; host state exposes the current invitation so a lost renewal response can be reconciled by polling.

UI follow-up: **Renew invitation** now sits inside the **Current invitation** panel beside the QR. A successful response updates the QR, link, and displayed code immediately, scrolls the panel into view, selects the link for copying, and repeats the new code in the status message. Older in-flight state polls cannot replace the freshly rendered invitation. Chrome's renewal regression verifies viewport visibility and link focus while state polling is delayed, along with unchanged live guest access; all 89 unit tests and TypeScript checking pass.

Renewal does not unlock the room, remove an existing/pending guest, bypass approval, add a second guest, or extend the viewing deadline. A new guest can use the new QR only when the single guest slot is free and the room is unlocked, then must be approved. Existing pending guests still await approval. The invitation lifetime is clipped to the remaining viewing time when fewer than ten minutes remain. Before first approval, renewing a still-live waiting room resets its invitation/waiting expiry; a room that already expired or ended cannot be revived. If nobody was approved before the waiting room expired, create a new pairing instead. The legacy fallback retains its existing lifecycle and does not offer renewal.

The admission store keeps one current invitation mapping per room, cleans it on room end/expiry, and includes renewal in the global attempt limit. Invitation rotation does not rotate participant or media credentials; removal/end remain the revocation controls. No media or playback position enters admission/signaling. This increment stays behind the existing disabled-by-default feature flag, with no production admission, watch synchronization, merge, deployment, or TURN-provider changes.

Verification: **89 unit tests pass**, including renewal after invitation expiry, unchanged viewing deadline/transport generation/TURN cache, lock and approval enforcement, replacement admission, waiting-room renewal, expiry, and cleanup. Chrome passes all **15 streaming tests**; Edge passes the new renewal flow. The browser regression checks unchanged media capability and exact bytes during renewal, old-invitation rejection, approved guest reload, locked admission, replacement approval through the new invitation, unchanged viewing deadline, and room-end cleanup. Both opt-in and explicitly disabled builds pass; the disabled build omits the spike HTML/client entry. Tests use a separate local server with TURN variables blanked, not the physical relay path. The earlier physical disconnect near invitation expiry remains unexplained by the supplied healthy post-reconnect snapshots.

## Session controls and reconnect foundation — November 2, 2026

This increment remains inside the existing opt-in harness on `feature/remote-streaming-spike`. It supersedes historical fixed-duration and fresh-QR-only recovery guidance below. Production admission, player/library integration, and watch synchronization remain staged; no merge or deployment was performed.

- Hosts select 30, 60, 120, or 240 minutes before creating a Trystero room. The admission API validates integer durations from 1–240 minutes. First approval starts the server-enforced viewing deadline; repeated approval, reload, reconnect, and replacement approval cannot extend it. Invitation expiry remains ten minutes. Legacy signaling retains its historical ten-minute lifetime. Four hours remains the ceiling until TURN renewal is implemented.
- **Lock room / Unlock room** controls new admission without interrupting the approved guest or blocking that guest's credentialed resume. Locking does not reject an already pending guest. **Remove guest** revokes the participant, approval, signaling generation, and cached TURN issuance. A replacement requires approval and an unexpired, unlocked invitation. **End pairing / disconnect** ends the host's room; on a guest it leaves the room. Already issued TURN credentials still expire at the relay rather than being individually revoked.
- The UI and diagnostics expose connecting, connected, recovering, and ended states, with separate invitation and session deadlines. After genuine Trystero peer loss, the guest can choose **Reconnect playback** while the host remains open and approval/deadline remain valid. This is an explicit recovery action, not an unlimited automatic reconnect loop. A revision-checked request rotates the transport secret and clears old signaling; duplicate requests for the old revision cannot create another generation. Polling and reconnect mutation are serialized, and stale peer/worker callbacks are ignored.
- Disconnect revokes the old worker capability and closes active range ports. Recovery creates a fresh capability and restores the guest's own position and paused/playing intent. Rejected autoplay shows **choose Play to resume**. Same-tab reload stores the position/intent alongside the existing guest resume credential in sessionStorage; no filename, track choices, subtitle data, or playback position goes to admission/signaling. Recovery restores a position, not elapsed host playback time: watch synchronization is still deferred.
- Marked state authorization/expiry failures terminate local access and clear guest resume credentials. Temporary state outages retain retries but are bounded to a 30-second recovery window (checked between bounded requests) or the known session deadline. TURN setup errors remain visible rather than being retried as state outages.

Verification: **86 unit cases pass**. Chrome's full **14-test streaming suite** passes, including both QR transports, exact ranges/HTTP semantics/cancellation, simulated signaling interruptions, and native MP4/WebM/MKV playback. Follow-up Chrome checks verify session controls plus paused, playing, autoplay-blocked, and same-tab reload recovery. Edge passes the three targeted session-control, signaling-outage/revocation, and MP4 recovery checks. Opt-in and explicitly disabled builds pass; the disabled build omits the spike HTML/client entry. Browser tests use isolated local synthetic media and a separate server with TURN variables blanked, and do not establish physical-network recovery or production readiness.

Recovery requires the same live host and source file. Host reload/sleep recovery, lost file access, durable admission, worker restart, TURN renewal, automatic retry policy, and physical-device recovery remain release/integration work. A second tab holding a copied resume credential is not a supported independent viewer. Longer physical playback is a release gate, not a prerequisite for this foundation increment.

Manual follow-up: the user reports that guest reload, guest removal, room locking, and session end work. During a viewing-duration test, a peer disconnect occurred shortly before the displayed invitation expiry, and the guest had to reconnect. No diagnostics, exact timestamps, selected transport, or selected viewing duration were captured for this event. Its cause is unconfirmed; invitation expiry must not disconnect an approved Trystero viewer. At the time of this report, renewal was not implemented. The invitation-renewal increment above now adds it; **Create QR pairing** still replaces the entire room, while **Renew invitation** preserves it.

## Trystero migration — November 2, 2026

QR pairing now defaults to **Trystero**. The host can select **Existing WebRTC transport (fallback)** before creating a new pairing; the server tells the guest which transport to use. Manual SDP exchange still uses the existing transport. A failed Trystero pairing does not silently switch transports: end it, select the fallback, and create a fresh QR. Refresh both devices after updating the dev server.

The spike pins `@trystero-p2p/core` at **0.26.0** and uses its `createTopicStrategy` API with the existing authenticated HTTP pairing endpoint. No public Nostr, MQTT, BitTorrent, or other discovery service is used. This keeps discovery within the local dev server/tunnel already used for host approval. It is a local prototype strategy, not a production availability or operational-terms decision. Trystero manages room announcements, encrypted signaling, negotiation, password handshakes, peer lifecycle, and reliable data actions. CineCove retains approval, credentials, TURN issuance, range request IDs, cancellation, timeouts, and the Service Worker bridge.

Only approved participants receive a random 256-bit transport secret. It is separate from the QR locator and rotates on guest reload/replacement. Topic messages require participant authentication and the current revision. The server retains at most 128 messages and 512 KiB of message data per role per room, with a 64 KiB per-message ceiling. Existing room expiry, capacity, request limits, and same-origin checks also apply. Trystero rejects cross-mode raw SDP submissions. Rejection/end/expiry cuts off transport polling and closes established Trystero connections; legacy established connections retain their historical behavior described below. Room lock is now available in the foundation controls above; production rate limiting and multi-guest admission remain later work. Invitation rotation is described above.

The original 16 KiB file reads and 16-read concurrency cap remain. Each bounded reply is one Trystero action, rather than sending a whole file as one action. Binary typed-array views from this pinned version are normalized to exact `ArrayBuffer` packets. Application sending waits above 256 KiB queued data, with an additional hard 512 KiB queue cap; Trystero also applies its own wire backpressure and chunking. The action receive budget is `(16 KiB + 4) × 16`, with a per-action acceptance ceiling of 16 KiB + 4. Pending reads cancel on seek/abort and reject on disconnect; queued replies that arrive after cancellation are discarded. These limits do not establish browser-process memory usage. Metrics identify Trystero's **application queue bytes**, which differ from the fallback's `RTCDataChannel.bufferedAmount`; compare them accordingly.

Explicit `rtcConfig.iceServers` preserves the UI's selected ICE configuration and avoids Trystero's default external STUN list. Server-issued TURN credentials and relay-only policy are passed through unchanged. A physical relay-only playback/seek test now passes as recorded below. Trystero cannot guarantee connectivity on every network; broader cross-network coverage, mobile performance measurements, and Firefox remain open.

Chrome and Edge each pass all **10 browser checks**, including QR approval, byte-range transfer, guest reload, and the fallback QR flow. The full Trystero suite passes exact 2 MiB transfer, concurrent/suffix ranges, HTTP headers/status, cancellation recovery, tab isolation, disconnect/reconnect, and native MP4/WebM/MKV playback/seek. The 2 MiB same-machine benchmark measured approximately **7.1 MiB/s in Chrome** and **11.4 MiB/s in Edge**. All media paths were direct with zero waiting events during the brief playback checks. These results are not directly comparable to historical measurements from other runs and do not establish sustained throughput. All **67 unit cases** pass, covering transport-neutral read cancellation/cleanup and authenticated, bounded Trystero signaling. Default and opt-in builds pass.

The pinned core package has no runtime dependencies; the install audit reported zero vulnerabilities. Its MIT notice is distributed at [`public/remote-spike/TRYSTERO-LICENSE.txt`](../public/remote-spike/TRYSTERO-LICENSE.txt). API reference: [Trystero repository](https://github.com/dmotz/trystero). No production deployment or merge has been performed.

To run the existing playback/range browser checks through Trystero rather than manual SDP:

```powershell
$env:CINECOVE_TEST_TRANSPORT = 'trystero'
# Set CINECOVE_TEST_URL and CINECOVE_REMOTE_SPIKE_TEST as shown below.
npx playwright test tests/remote-streaming.spec.ts
```

Without that test variable the playback/range checks retain the manual transport baseline. Both QR transports are exercised regardless of the variable. The remaining sections include historical spike findings; this section describes the current QR default.

The Chrome manual fallback also passes its byte-range/cancellation/reconnect check and all three native playback/seek checks. The metrics assertions now wait for the asynchronous stats response so they cannot accidentally inspect a preceding verification result.

## Run the experiment

### Longer physical relay run — November 2, 2026

After signaling recovery was added, the user ran relay-only playback for 1,621,174.9 ms (27 minutes 1 second of session time). The guest received 210,272,232 bytes (approximately 200.5 MiB), reached media position 1,604.5 seconds, and reported a 1,437.1 ms loaded-data time, one buffering event, no seeks, and no media error. Both reports retained `path: relayed`, healthy signaling, zero consecutive signaling failures, and no recorded signaling failure. This run exceeds the earlier spontaneous disconnect times, but did not exercise transient recovery on the physical network because no signaling failure was recorded.

The user accidentally closed the laptop while attempting a longer test. The guest then reported `Peer left the Trystero room`, with its data channel closed. This is consistent with an externally interrupted peer connection; the exact sleep/power transition was not captured. The host report still showed an open connection, so the two snapshots cannot establish simultaneous connection state. No new spontaneous signaling or protocol failure is inferred from this run.

The host's peak application send queue was 263,992 bytes: slightly above the 256 KiB watermark, within the permitted one-packet overshoot, and below the hard 512 KiB queue cap. Guest outstanding reads peaked at 16. These application counters do not establish browser-process memory consumption or sustained link throughput. A still-longer playback run remains useful when convenient; no additional retry is needed solely to classify this laptop-closure event.

### Signaling interruption recovery — November 2, 2026

A subsequent relay run played smoothly for 954,982.9 ms (15 minutes 55 seconds), received 265,324,374 bytes (approximately 253 MiB), and recorded two buffering events without seeks. The host reported `path: relayed`, an open data channel, and a peak application send queue of 222,350 bytes, below the existing send-watermark bound. Both sides reported the same four-hour session deadline, `2026-11-02T22:09:20.922Z`. The guest then closed itself with `Trystero pairing expired or was revoked`; its selected-path stats were no longer available. These are session observations, not throughput or process-memory measurements.

Code inspection found that any failed Trystero message poll—including network errors, tunnel HTML responses, and HTTP 5xx—immediately closed the data transport and used that same expiry/revocation label. This report does not capture the precise failed request/status, so its upstream cause is unconfirmed. A transient signaling failure is a plausible explanation; the four-hour deadline had not elapsed during this run.

Pairing requests now classify HTTP, timeout, network, response-format, and cancellation failures without including URLs, credentials, or response bodies in diagnostics. The local API identifies its own responses with `X-CineCove-Pairing: 1`, so a tunnel error page is not mistaken for an application revocation. Recognized API authorization/session rejections (401/403/404/410) still terminate access promptly. Temporary network/tunnel/server failures retry with backoff, preserving the existing data channel during a maximum 30-second recovery grace. Persistent inability to confirm signaling closes the transport with an explicit service-outage reason. Signal publications also retry; state polling resumes after transient failure rather than stopping permanently.

Connected Trystero message and state polls now run every two seconds instead of 200/500 ms, reducing discovery-service request traffic during playback. Connection setup retains the faster polling cadence. Diagnostic reports include the failing operation, HTTP status, error category, and signaling recovery state. The last known selected direct/relay path is captured at connection and retained when closed-peer statistics disappear.

Regression coverage injects both an HTTP 502 tunnel page and a failed state request after connecting, verifies that the same media capability still serves exact bytes after recovery, then injects a recognized HTTP 403 and checks prompt closure. Unit tests cover retry bounds, 30-second outage closure, publication retries, authorization statuses, privacy of diagnostics, and cached path reporting. The physical sustained-playback test still needs a fresh retry with this update.

All 83 unit cases pass. Chrome's streaming checks pass, including the new outage/revocation regression and all three native playback/seek formats; the relay-configuration error check was rerun after restricting state retries so setup errors remain visible. Edge passes the outage/revocation and relay-configuration error checks. Both spike-enabled and disabled builds pass. These checks simulate the interruption; they do not identify the original tunnel response or replace the physical long-playback test.

### Viewing-session expiry fix — November 2, 2026

A subsequent uninterrupted-playback report received 181,320,354 bytes over 565.8 seconds (about 9 minutes 26 seconds after source assignment), with a 1,250.3 ms loaded-data time, two buffering events, no seeks, and `path: relayed`. It then disconnected with `Trystero pairing expired or was revoked`. Room setup predates source assignment, making the original ten-minute room expiry consistent with this timing. A server-clock regression confirmed that approval had not extended the room lifetime. The precise failed HTTP response was not captured, so a transient signaling failure cannot be excluded from the report alone.

Trystero invitations now retain their original ten-minute deadline, while first host approval starts a separate fixed **four-hour viewing-session deadline**. Existing guest credentials can resume after invitation expiry; a new guest cannot join through an expired invitation. Repeated approval and guest reload do not extend the active viewing deadline. End/reject still revoke access immediately. Four hours aligns with the current TURN credential validity; credential renewal remains unimplemented. The legacy transport retains its existing ten-minute signaling lifetime.

Acknowledged Trystero signaling is now discarded using absolute cursors, retaining unread messages and the existing 128-message/512-KiB limits per role. Previously the lifetime message count would eventually fill even during healthy viewing. Diagnostics include `pairingExpiresAt`; the client detects servers missing the new lifetime field and asks for a restart instead of silently using the old lifecycle.

Server-clock tests cover viewing beyond the invitation deadline, fixed session expiry, rejection, guest resume, and 600 signaling/acknowledgement cycles. Physical long-playback verification needs a new pairing after restarting the dev server. Configurable host-selected session durations are planned for feature integration, separate from invitation expiry and subject to server enforcement and TURN credential renewal for longer sessions.

### Physical relay-only test — November 2, 2026

After the seek fixes, the user reported that every requested check passed on the physical guest device. Guest metrics recorded 72,419,034 received bytes (approximately 69.1 MiB) over 214.2 seconds of session time, `firstFrameMs` of 602.4, and three completed seeks taking 2,911.8, 941.7, and 639.1 ms. There were eight buffering events; the user attributed five or six to jumping from the end back to the beginning. These counts do not measure buffering duration or establish steady-playback performance. Session-average received bytes are not a network throughput benchmark. Peak guest reads remained at 16.

The user then deliberately closed the host tab to check disconnect behavior. The guest subsequently reported `Trystero pairing expired or was revoked`, a closed data transport, and no media error. This is consistent with host room teardown; it is not evidence of a spontaneous expiry or another seek-related protocol failure. The host report was not captured before closure, so host send-buffer usage and the exact server response cannot be verified. Guest `peakSendBuffer: 0` is not a host buffering measurement.

Guest diagnostics show `iceTransportPolicy: relay` and connected ICE with relay candidates, supporting successful forced-relay playback. The separate metrics report still says `path: unknown`; selected-candidate-pair reporting remains a diagnostics gap. The router/hotspot configuration and media format/bitrate were not restated for this run, so no broader network or format acceptance is inferred. Longer playback, more networks, Firefox, process-memory measurements, and the remaining gates below are still required before release.

### Seek and report-copy fixes

The physical relay test connected, then a seek produced a host protocol error and the guest lost its peer. A regression test reproduced the same error when a seek replaced 16 cancelled reads before their non-interruptible file reads completed. A valid request now receives a bounded `BUSY` response and retries after 50 ms within its original 12-second deadline. It no longer closes the room merely because cancelled reads still occupy host slots. Cancellation/disconnect clears retry timers; malformed bounds and duplicate active IDs are still rejected.

Range chunks are now **16,320 bytes**, leaving room for the four-byte request ID and Trystero 0.26.0's 36-byte inline action header within its 16,384-byte wire-frame ceiling. Previously each full reply exceeded that ceiling and used Trystero's offer/accept transfer path; serial replies therefore incurred extra network round trips. The worker window/read-ahead is **255 KiB** so 16 chunks still fill one window. These values supersede earlier 16 KiB/256 KiB measurements below. Trystero's default 256 MiB receive budget is an allocation limit for received actions, not a playback cache or throughput guarantee; CineCove continues to override it with a small bounded budget.

**Copy JSON** copies the currently displayed diagnostic/metrics report. If clipboard permission is blocked, it selects the report for manual copying. Reports retain the last connected Trystero peer connection for ICE diagnostics after departure, and disconnection guidance identifies the QR recovery path. Automatic playback recovery after a genuine disconnect remains unfinished; end pairing and create a fresh QR.

Verification includes the reproduced cancelled-read race, busy retry cancellation/deadline cleanup, and a browser regression with eight rapid aborted ranges while host file reads are delayed by 200 ms. The follow-up range must match every byte and the host must remain connected. Clipboard copy and denied-permission text selection are also covered. Physical-phone relay playback and seek need a fresh retry after refreshing both peers.

After these fixes, all 69 unit cases pass. Chrome passes the streaming checks (including native playback/seek for all three formats), clipboard copy/fallback, and slow-file seek cancellation. Edge passes the targeted clipboard, slow-file seek, and exact range/cancellation/reconnect checks. Both opt-in and disabled-spike builds pass.

From PowerShell:

```powershell
$env:VITE_REMOTE_STREAMING_SPIKE = 'true'
npm run dev -- --port 5186 --strictPort
```

Open `http://127.0.0.1:5186/remote-spike/` in two tabs or isolated browser profiles. Normal CineCove stays at `/`; the experiment does not read or modify the library. Without the flag, the development route returns 404 and production builds omit the experiment's HTML and client entry point. Static worker modules are inert unless explicitly registered by the experiment.

Automatic development updates/reloads are disabled while the spike flag is enabled because a reload destroys the in-memory peer connection. Refresh both devices explicitly after code changes, then exchange fresh descriptions. Configuration changes can still restart the development server; avoid making them during a test.

### QR pairing for a phone

Start the dev server above and keep your HTTPS tunnel forwarding to port 5186. Open the tunnel's `/remote-spike/` URL **on the host** before creating the QR; a QR generated at `127.0.0.1` will point the phone at itself.

1. Host: select the source file, then choose **Create QR pairing**.
2. Phone: scan the QR with its camera and open the link in Chrome. Tap **Join pairing**.
3. Host: choose **Approve guest** for the person you invited. **Reject guest** removes a pending guest.
4. The descriptions are exchanged automatically. On the phone, choose Play when the video is ready. No copying back to the host is required.
5. Keep Chrome visible while testing. If the guest page reloads in the same tab, its session credential requests a fresh connection automatically while the host remains open. A new tab or cleared session storage needs a new invitation.
6. **End pairing / disconnect** ends the host pairing or releases the guest slot. Host refresh or local server restart requires a new QR.

The QR and displayed ten-character code contain a room locator, not SDP or participant credentials. The guest can also type the code into the page if the phone already has the tunnel URL open. Only one guest slot is supported per pairing. QR pairing's checked **Use Google STUN discovery** option uses `stun:stun.l.google.com:19302` when the ICE field is empty; an explicit ICE list takes precedence. Uncheck it to use local candidates only. STUN makes external discovery requests and cannot guarantee connectivity; some networks still need TURN.

QR pairing runs only on the opt-in **development server**, through a small HTTP signaling endpoint. It is not available on a static production preview; use the manual fallback there. Rooms and descriptions are held in server memory for at most ten minutes, with a 32-room cap and a global limit of 120 create/join attempts per minute. Oversized messages, unauthorized actions, and cross-site browser requests are rejected. Host approval is required before the guest receives an offer; separate random participant credentials authorize subsequent actions. Guest session storage holds only its code/token so the same tab can reconnect after reload. The server receives SDP/ICE signaling, never filenames, catalog metadata, subtitle cues, or video bytes. It does not log signaling bodies. Pairing expiry prevents further signaling/reconnect; an already established peer media connection can continue until disconnected.

This is a local convenience signaling stub for the spike, not the full Phase 1 service or a production security acceptance. The main deployment remains disabled by default. QR generation uses bundled `qrcode` locally; no QR image service receives the link. Verification includes decoding the rendered QR back to its exact URL with an independent test-only decoder, approval gating, byte transfer, reload recovery, HTTP authorization/body limits, rejection, revocation, expiry, and capacity limits.

QR update validation: all 54 unit cases pass. The QR pairing/reload browser flow and signaling HTTP boundary check pass in Chrome; the six existing setup/streaming/playback checks also pass. Default and opt-in production builds succeed. Physical phone scanning and playback still require user verification on the target mobile device/network.

The user confirmed the physical QR opened the phone page and host approval succeeded, but no playable video arrived. Subsequent diagnostics mixed a QR host session with manual answer application and a manual guest session; those reports do not establish the original QR failure. QR mode now clears and hides manual descriptions and disables manual exchange until **End QR pairing and switch to manual exchange** is used. Diagnostics explicitly identify the flow/role and whether a video source exists, media readiness/network state, and the media error code. The QR browser check covers stale-description removal, flow isolation, explicit fallback, and these diagnostic fields. Collect a fresh QR-only guest report to distinguish peer setup failure from media decoding/delivery failure on the phone.

A subsequent QR-only report isolated a signaling defect: the guest failed while still gathering, while the host remained at `have-local-offer` with no remote description. Both had server-reflexive candidates, and the guest never obtained a media source. QR pairing had been waiting for gathering completion before publishing the guest answer. It now publishes offer/answer immediately and delivers later ICE candidates separately, following the [ICE candidate event flow](https://developer.mozilla.org/en-US/docs/Web/API/RTCPeerConnection/icecandidate_event) and [`addIceCandidate()`](https://developer.mozilla.org/en-US/docs/Web/API/RTCPeerConnection/addIceCandidate). Manual copy/paste retains the complete-description fallback.

Signaling protocol 2 bounds each side to 128 candidate entries per revision, with batches of at most 16, validated field sizes and sequential offsets. Host candidate delivery is hidden until approval; guest candidate submission requires approval and a published answer. Restart/rejection clears both candidate streams. Diagnostics identify `trickle-v2`, local/remote description types, publication status, and candidate send/apply counts without logging addresses. Both pages must refresh after the local server update and use a new QR. This fixes delayed answer publication; a working direct path or TURN relay is still required after signaling succeeds.

### Manual fallback

1. Host: select a source file and choose **Create host offer**.
2. Copy the outgoing description into the guest's incoming field and choose **Accept offer as guest**.
3. Copy the guest's outgoing answer into the host's incoming field and choose **Accept guest answer**.
4. Guest: choose Play in the native player. Seek using its controls.
5. Optionally select the same file in the guest's verification input. **Verify sampled ranges** compares original bytes near the beginning, middle, end, and eight random positions. This reference file is only for verification; ordinary remote playback needs no guest copy.
6. **Measure transfer** consumes up to 32 MiB as a stream and reports MiB/s. **Record connection metrics** reports direct/relay status, loaded-data latency, seek timings, buffering events, received bytes, outstanding reads, and sender buffer peak. Record metrics on both peers; sender buffer peak belongs to the host.
7. **Disconnect** revokes the guest's local media URL. Reconnect by exchanging a fresh offer and answer. Refresh or worker restart also requires reconnecting; there is no automatic session recovery yet.

The manual description exchange remains a fallback without participant approval/authentication. QR pairing adds the limited local signaling stub described above. Use trusted test peers. Descriptions can contain network addresses and TURN credentials; do not log or publish them. A connected guest can save the original bytes.

The default ICE configuration is `[]`: no external STUN/TURN requests, intended for local testing. For different devices, serve the opt-in build on HTTPS and configure your own STUN/TURN entries identically on both peers before connecting. Localhost is only reachable on its own device. Copying descriptions is not a guarantee that separate networks can connect. TURN credentials must be short lived before any public release.

```powershell
$env:VITE_REMOTE_STREAMING_SPIKE = 'true'
npm run build
# Serve dist/ on HTTPS for cross-device testing. No deployment is performed here.
```

Remove the flag from the environment before a normal build:

```powershell
Remove-Item Env:VITE_REMOTE_STREAMING_SPIKE -ErrorAction SilentlyContinue
npm run build
```

This first experiment assumes hosting at the origin root. Subpath hosting is not supported by its worker URLs.

## Data flow and bounds

Guest native video → `/remote-spike/media/<random capability>` → scoped Service Worker → MessagePort to the creating guest tab → reliable ordered RTCDataChannel → host `File.slice()` → binary reply → streamed HTTP response.

- The worker scope is `/remote-spike/`, so it does not control the main CineCove application.
- Capabilities are random and tab bound. A different tab receives 410. This is local isolation, not the production access-control protocol.
- GET and HEAD support full, closed, open-ended, and suffix ranges. Partial responses have 206, Content-Range, Content-Length, and Accept-Ranges. Invalid/unsatisfiable/multipart ranges return 416; non-GET/HEAD requests return 405. Multipart ranges are deliberately unsupported.
- Each HTTP pull requests at most 64 KiB. The page divides this into at most four concurrent 16 KiB reads. At most four HTTP streams and sixteen peer reads are allowed per guest.
- Binary packets carry a four-byte request ID and at most 16 KiB of original source bytes. The host checks source bounds and packet limits. No full file is copied into JavaScript memory by the transport.
- The host pauses sending above 256 KiB buffered data; a send can overshoot by one packet. Reads and buffer waits time out after 12 seconds, worker waits after 15 seconds, and ICE gathering after 15 seconds.
- Stream cancellation aborts pending page reads and sends per-request cancellation to the host. Already-started file reads cannot be interrupted but their results are discarded. Disconnect rejects pending reads; new requests receive 410 after local revocation.
- No media, subtitle text, catalog, filename, or path is sent to a server by this prototype. No worker cache or database is used. All source bytes, including embedded tracks, remain unchanged. Track-selection UI and extraction are deferred.

The [Service Worker fetch API](https://developer.mozilla.org/en-US/docs/Web/API/ServiceWorkerGlobalScope/fetch_event), [HTTP range semantics](https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/Range_requests), and [data-channel buffer API](https://developer.mozilla.org/en-US/docs/Web/API/RTCDataChannel/bufferedAmount) define the browser boundaries exercised here.

## Automated verification

Keep the opt-in dev server running in another terminal:

```powershell
npm test
$env:CINECOVE_TEST_URL = 'http://127.0.0.1:5186'
$env:CINECOVE_REMOTE_SPIKE_TEST = '1'
npx playwright test tests/remote-streaming.spec.ts
$env:CINECOVE_TEST_CHANNEL = 'msedge'
npx playwright test tests/remote-streaming.spec.ts
```

`CINECOVE_TEST_CHANNEL` defaults to `chrome`. The spike browser tests skip unless explicitly enabled. Fixtures are generated locally using FFmpeg only for tests; remote streaming never invokes FFmpeg. VP9 fixture generation uses single-thread realtime encoding with lookahead disabled to avoid a crash in the bundled WASM encoder.

Verified on this Windows machine with installed Chrome and Edge, using separate host and guest browser contexts and a direct same-machine peer path:

| Check                                                                                      | Result                                                                               |
| ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------ |
| Range parser, including suffix, clamping, unsafe integers, malformed and empty-file ranges | 16 unit cases pass                                                                   |
| 2 MiB deterministic fixture                                                                | Full GET matches every byte; concurrent, suffix, and sampled ranges match            |
| HTTP headers and status                                                                    | GET, HEAD, 206, 416 and Content-Range checked                                        |
| Stream abort                                                                               | Subsequent range reads still succeed                                                 |
| Tab isolation, disconnect, reconnect                                                       | Other tab gets 410; disconnect revokes URL; new connection receives a new capability |
| MP4, H.264/AAC                                                                             | Native playback advances and resumes after seeking                                   |
| WebM, VP9/Opus                                                                             | Native playback advances and resumes after seeking                                   |
| MKV, H.264 with two AAC tracks and SRT subtitles                                           | Native playback and seek pass; sampled transferred bytes match                       |
| Bounds                                                                                     | Observed outstanding reads ≤16 and host send buffer ≤256 KiB + one packet            |
| Existing unit suite and normal production build                                            | Pass; spike client entry absent from default build                                   |

Initial small-fixture observations, before adding the transfer benchmark:

| Browser | MP4 loaded data / seek | WebM loaded data / seek | MKV loaded data / seek |
| ------- | ---------------------- | ----------------------- | ---------------------- |
| Chrome  | 51 / 9 ms              | 23 / 17 ms              | 62 / 8 ms              |
| Edge    | 39 / 8 ms              | 18 / 17 ms              | 41 / 8 ms              |

All six observed paths were direct with zero `waiting` events during the brief playback checks. `firstFrameMs` currently measures `loadeddata` from assigning the source URL, not first presented frame or connection establishment. These tiny synthetic files and same-machine connections do not establish product performance targets, sustained high-bitrate throughput, or general MKV compatibility. Exact bytes preserve embedded tracks; these tests do not prove native track selection or subtitle rendering.

The final 2 MiB streamed benchmark measured about 9.1 MiB/s in Chrome and 8.2 MiB/s in Edge. The same byte-range/reconnect test also passed against the opt-in production preview (about 9.3 MiB/s). These figures describe synthetic same-machine transfers only. All four browser tests passed in each browser; all 40 unit cases passed, including the 16 new range cases. Both default and opt-in builds succeeded.

Manual user verification: a real movie streamed successfully between different browsers on the same computer. The user also reported that the suggested playback, seeking, and disconnect/reconnect checks passed. Browser names, file format, duration, and metrics were not recorded. This adds real-file and cross-browser evidence; separate-device and cross-network behavior still require verification.

## Connection troubleshooting

A user reported separate devices on the same Wi-Fi failing to connect with ICE servers set to `[]`, despite loading the HTTPS tunnel successfully. This remains unresolved pending a retry with STUN and device diagnostics; same-machine success does not establish LAN connectivity.

The guest was subsequently identified as Chrome on mobile, with no media received before a reported page reload. Development server logs showed full reloads caused by harness edits; automatic development updates were disabled for the opt-in spike to remove that source of interruption. This does not establish why the initial peer connection failed. Capture both devices' ICE diagnostics on a fresh attempt before deciding whether TURN is required.

The guest later reported that **Connection diagnostics** itself said to create or accept an offer first. The former handler required a peer object, so it could not report failures before peer creation and could obscure the original error. Diagnostics now work from page load onward: they retain the setup stage/error and report secure-context, API, and worker-control availability, with `peer: null` when none exists. Guest setup validates the ICE field and incoming offer separately, creates the peer before registering the worker, bounds worker registration/activation waits, and clears stale outgoing descriptions when a new attempt starts. Invalid copied descriptions and offers pasted into the ICE field receive specific guidance. Native browser errors are reported by name without echoing SDP or credentials. The mobile failure remains unconfirmed until these updated diagnostics are collected.

Validation after this change: 49 unit cases and six Chrome browser tests pass, including early input errors, simulated worker-registration rejection, byte transfer/reconnect, and native MP4/WebM/MKV playback. The default production build passes.

The harness now preserves the disconnect reason and exposes **Connection diagnostics**, including ICE/connection/signaling states, candidate-type counts, and a bounded state history. Diagnostics omit addresses, SDP, server URLs, and credentials. Temporary network disconnects receive a 15-second recovery period instead of immediate teardown. Failure, channel closure, protocol error, and recovery timeout have distinct reasons. Four new unit cases cover recovery, timeout, failure reporting, and address-free diagnostics.

For a discovery test, put the following in the ICE servers field on both devices before creating a fresh offer and answer:

```json
[{ "urls": "stun:stun.l.google.com:19302" }]
```

This is the STUN endpoint used by the [official WebRTC sample](https://github.com/webrtc/samples/blob/gh-pages/src/content/peerconnection/trickle-ice/js/main.js). It makes external discovery requests; it does not relay media. It cannot guarantee connectivity through Wi-Fi client isolation, firewalls, or restrictive NAT. If the attempt fails, collect **Connection diagnostics** from both devices. `srflx` counts show server-reflexive candidates were gathered, not that they formed a working path. A TURN server with valid credentials may still be needed. Do not disable host firewalls to test.

## Remaining Phase 0 gates

Latest physical-device evidence is the successful Trystero relay-only playback/seek and deliberate host-close test recorded above. Earlier, Chrome mobile played a real movie over a mobile hotspot using a direct path (19,442,144 bytes over approximately 174 seconds of session time, 12 buffering events), while router Wi-Fi failed direct ICE establishment. Neither run is a throughput benchmark; the successful relay run does not establish that direct router connectivity was repaired.

TURN setup is documented in [TURN setup](turn-setup.md). Playback now requests 255 KiB windows with one bounded window of worker read-ahead, using 16,320-byte chunks. A shared scheduler caps network reads at 16 across up to four HTTP ranges; the host application send-buffer bounds remain. There is no persistent media cache. Live phone relay connectivity and seek recovery now have initial positive evidence; sustained buffering performance still needs measurement.

- Firefox and cross-browser pairs, including worker registration compatibility.
- Separate same-LAN devices and real cross-network peers; direct and forced TURN paths.
- Representative large/high-bitrate user-selected files, long playback, repeated random seeking under slow file reads, and slow-network backpressure.
- Host sleep, abrupt process termination, unresponsive host/read timeout, worker restart, refresh, and revoked file access.
- Measure sustained throughput, CPU, browser-process memory, buffering frequency, seek latency distribution, and actual presented first frame. Use browser performance tools for CPU/memory; packet/read bounds alone do not establish a process-memory ceiling.
- Confirm multi-audio and embedded text-subtitle usability on each browser. Phase 2 still needs per-viewer selection and subtitle extraction/sharing.
- Set performance targets from those measurements and decide whether to retain this bridge, narrow supported formats, or investigate the host helper fallback.

Do not merge this spike as a production feature or proceed on the assumption that all Phase 0 gates are complete. Sharing foundation and synchronized playback remain later phases.
