# Selected-video sharing in CineCove

This player/library integration stays behind `VITE_REMOTE_STREAMING_SPIKE=true`. It shares one selected local library video with one approved remote guest. It does not implement a full remote catalog, playlist sharing, multiple guests, host-controlled watch synchronization, or a production rollout.

## Try the preview

After picking up the client/Vite configuration changes, restart the development server when ready and refresh both devices. Keep the existing HTTPS tunnel pointing to port 5186. Open CineCove's normal `/` page on the host, rather than the diagnostic harness.

1. Import a video, or reconnect its saved local file access.
2. Open **Remote sharing** in the sidebar and choose **Share a video**. Pick the video directly from the library selector. A video's **Share remotely** action also navigates here and selects it, including when CineCove was opened at the guest URL.
3. If file access was lost after a refresh, use **Reconnect selected video** on this page. The original filename, size, and modification time must match; a changed file must be imported again. The page opens even when automatic file access fails, and invitation creation stays disabled until the file is available.
4. Choose the viewing duration, enter the host password when required, and select **Create remote invitation**. Automatic connection is the default; network discovery and relay-only controls live under collapsed **Advanced connection settings** with plain-language labels.
5. Share the QR/link. The guest chooses **Join remote session**, the host approves, and the guest chooses **Play shared video**. A guest can also use **Join someone** from the sidebar; the app opens the worker-scoped guest page and continues joining.

This is a dedicated sidebar page, not a panel above the normal library. Navigation and refresh preserve the page, and navigating to another library page does not end an active session. Hosts can renew, lock/unlock, remove a guest, or explicitly end the session from this page. Guest source/transport behavior remains as described below.

The host must keep the source file accessible and the tab open/awake. Saved library entries whose files cannot be resolved need local reconnection before sharing. Selecting another video while a session is active does not silently change what the guest receives; end that session before creating the next one. The diagnostic harness remains at `/remote-spike/`, retaining manual exchange and the explicit legacy fallback. The integrated preview uses Trystero and never silently changes transport.

## Source and lifecycle boundaries

- `src/remote/session.ts` owns the integrated admission/peer lifecycle independently of React. It reuses the existing HTTP client, Trystero adapter, `RangePeer`, and bounded read scheduler. Host controls and reconnect mutations are serialized against older state polls. State polling retains bounded temporary-outage retries; recognized access/expiry errors close local access.
- `src/remote/media-bridge.ts` registers a fresh, tab-bound streaming capability after approval and peer source delivery. Disconnect, replacement, revocation, and disposal unregister it and abort active range ports. The four-stream/16-read bounds and existing original-byte protocol remain intact.
- `RangePeer` now supports an optional source title capped at 256 characters. The selected title travels only over the approved peer channel alongside size/MIME. Filenames, titles, local paths, unrelated library entries, subtitles, and playback positions are not sent to the admission API. Older title-free spike source packets still work.
- `VideoPlayer` accepts either a local `File` or a remote capability URL. Local files retain their inspection, conversion, previews, queue, and watch-history path. Guest remote sources use the URL directly without creating a full-file Blob, loading FFmpeg, or fetching the original movie into JavaScript memory. Embedded track inspection/preparation now runs on the host, with separate bounded auxiliary assets.
- The guest's remote entry and playback metadata stay in React/session state. They are not added to IndexedDB library entries, local watch history, favorites, playlists, or queue. Same-tab reload uses a separate sessionStorage resume record, including position, paused/playing intent, and the explicit STUN choice. End/revocation clears it. Session recovery restores position independently of the local-library auto-resume preference and respects rejected autoplay.
- The guest app entry stays under `/remote-spike/`, retaining the worker's existing scope. The ordinary local-library page does not register or gain control from that worker. A disabled build omits the guest HTML, lazy sharing/session/transport chunk, and sharing controls. Static worker files remain inert unless explicitly registered by enabled guest/harness code.

## Playback scope and limitations

Native play/pause/seek, volume, speed, fullscreen/PiP, keyboard controls, and guest-local sidecar subtitles use CineCove's normal player. Browser-exposed audio/subtitle choices remain local to the viewer. Embedded track discovery/text extraction and selected alternate-audio preparation now run on the host and are available to guests through the approved peer. Timeline thumbnails and video conversion remain unavailable for remote sources. See [embedded tracks](remote-embedded-tracks.md) for codec limits, AAC disclosure, and resource bounds. Unsupported remote formats show native-playback recovery instead of offering conversion. Remote playback is labeled **REMOTE VIDEO**.

Playback choices are independent; this is not synchronized watch-together. Reconnect/reload restores position and intent, not elapsed host playback time. Guest-loaded subtitle files/native track selections may need re-selection after a fresh player connection; no track choice is broadcast to other participants. Remote player state is ephemeral and is not a replacement for saved library history.

When remote playback is still opening or buffering after 20 seconds, the player offers **Copy playback details**. The report includes browser/media readiness and peer path/transfer counters, but omits the invitation, capability URL, and filename. It is intended to diagnose browser-specific startup and unstable network paths.

The user's objection to the colorful “Selected Screening” test image was addressed by using a neutral dark synthetic clip and the title “Shared Film” for integration previews. No generated placeholder/loading artwork is used in the player; real user-video frames remain the playback content.

## Verification and remaining gates

Unit coverage includes the bounded optional peer title, while the existing room/security/range suites remain intact. The integrated browser check exercises actual host library import and selection, no guest source before approval, selected title visibility without an unrelated library entry, actual player playback/seek, exact bytes, guest-local subtitles, renewal without a media-URL change, same-tab paused-position recovery, genuine peer loss/reconnect with fresh capability, stale-URL 410, removal, cleared resume credentials, no guest library persistence, and no guest FFmpeg-core load. It also asserts selected titles and subtitle text do not enter admission request bodies. Synthetic media is generated locally only for testing.

Chrome checks use an isolated Vite admission adapter. Edge checks use a separate frontend against the built standalone admission service across origins, with synthetic passwords and TURN variables blanked. These are same-machine direct paths, not physical relay/high-bitrate acceptance. Existing local-player checks cover local playback/history/subtitles, unsupported-file recovery, conversion, episode/subtitle settings, timeline previews, and the current queue layout.

An older `queue-and-blinds.spec.ts` still expects the removed **Playback queue (1)** button. It fails at the same locator when serving unchanged HEAD versions of App/Library/VideoPlayer through an isolated, read-only baseline adapter. The current `queue-layout.spec.ts` passes. This pre-existing test mismatch was recorded without changing unrelated queue behavior or marking that older test as passing.

Hosted admission/security acceptance, Firefox/mobile and cross-network coverage, long/high-bitrate playback and process-memory measurements, host sleep/file-access loss, worker restart, broader remote audio/subtitle compatibility, full catalog/sharing scopes, and watch synchronization remain release gates. Nothing has been merged or deployed.


## Sidebar usability follow-up — November 2, 2026

The reported no-action bug was reproduced by code inspection: guest-URL detection hid host controls even after a library video was selected. Sharing mode is now an explicit page choice; a selected library video switches to host mode on any app entry. Missing File access also shows an inline reconnection action instead of leaving the user on an unchanged library screen.

Browser regressions cover the guest-URL selection path, direct sidebar picker, original-file reconnection after refresh, normal-app sidebar refresh, mobile layout without horizontal overflow, and navigation without disconnecting active playback. The main player flow still covers approval, native playback/seek, renewal, reload/reconnect, and revocation. Four Edge checks pass (three sharing-page cases plus existing browser navigation); Chrome's page/reconnection cases and the main integration flow pass. All 92 unit tests and enabled/disabled builds pass. The old technical STUN/TURN labels remain only in the diagnostic harness; the normal sharing page uses automatic connection with collapsed, explained troubleshooting options. No admission, transport, TURN-provider, or credential configuration was changed by this follow-up.


## Invitation sharing controls — November 2, 2026

Successful creation scrolls/focuses **Your invitation is ready**, with a scannable QR, link, and code together. **Copy link**, **Copy code**, and **Save QR image** are explicit actions. **Share with apps** uses the device share dialog when available and otherwise offers WhatsApp/email links plus copying. Clipboard denial selects text with copying instructions. Native-share cancellation does not report completion. The payload contains only a generic invitation title and public invitation URL/code, without host passwords, participant credentials, or the selected video title.

A missing/wrong host password produces **Invitation not created** next to the password field, with retry on the same page. Tests simulate marked password rejection, retry against the real test API, decode the actual QR, verify clipboard/native-share payloads and denial fallback, inspect app link targets, and verify QR download. Native share is mocked and app links are inspected: tests do not send messages or prove delivery through installed OS apps.

References: [Web Share specification](https://www.w3.org/TR/web-share/), [WhatsApp click-to-chat help](https://faq.whatsapp.com/5913398998672934).
