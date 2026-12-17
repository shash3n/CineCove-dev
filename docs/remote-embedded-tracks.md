# Embedded tracks for remote guests

The integrated guest player can now list and select audio and supported text-subtitle tracks inside the host's selected video. This addresses missing remote menus; it does not add automatic discovery of separate files beside the video.

Refresh both devices and create a fresh integrated invitation to load the update. After approval, choose **Play shared video**, then open **Audio tracks** or **Subtitles**. Inspection runs on the host when the guest opens the player. Original browser audio continues playing until the guest selects a prepared alternative. Guest choices stay local and do not control the host's player.

## Media behavior

- The original video range stream is unchanged and still carries original container bytes, including the original tracks. Video is neither transcoded nor uploaded to admission.
- The host reuses `EmbeddedMediaService` and read-only WORKERFS access to inspect the selected File and extract supported text subtitles. Cues travel over the approved peer and use guest subtitle appearance/offset controls.
- A selected alternate audio track is prepared on the host in bounded two-minute stereo AAC windows. The guest plays it alongside the original video, following position, pause/play, volume, and speed. The menu states that audio quality may differ. The original track and video file remain unchanged. Default browser audio needs no preparation.
- ASS/SSA retain existing plain-text limitations; image-based subtitles such as PGS remain unsupported. Unsupported tracks are marked. Unsupported audio codecs may fail preparation; **Original audio (browser)** remains available.
- Preparation can take time and seeks may buffer. Track selections/loaded sidecars may need re-selection after a fresh connection. No choice is broadcast as room-wide playback state.

## Transport and resource boundaries

`src/remote/tracks.ts` implements peer-only requests for a catalog, subtitle cues, or an audio window by validated track index/time. The host validates against the catalog for the already selected file. Guests cannot name paths, files, commands, or unrelated library entries. Error replies are fixed categories, without FFmpeg errors, filenames, paths, or response bodies.

Replies announce random temporary asset IDs, sizes, and MIME types. Asset bytes reuse existing request IDs, binary chunks, cancellation, backpressure, and range bounds, with an optional asset ID. Original video and auxiliary transfers share one `ReadWindow` scheduler, keeping at most 16 network reads active across both. The scoped worker remains responsible only for the video capability; audio Blob URLs and cues stay local to the approved guest.

At most two host preparation/output jobs may be retained per peer. Assets are capped at 8 MiB each; metadata/subtitle JSON at 2 MiB, with bounded track/cue validation. Assets release after transfer/cancellation. Disconnect/revocation disposes the host engine, aborts guest preparation/reads, stops guest audio, and releases temporary URLs. Non-interruptible preparation keeps its job slot until completion so cancellation cannot create an unbounded queue. Busy operations report that the guest can try again shortly without disconnecting original video.

The guest audio hook retains at most three prepared windows. These separate caches add memory beyond the video read-window budget; packet/read bounds are not a process-memory measurement. Large files, slow hosts, rapid switches, relay/mobile conditions, and CPU/process-memory behavior remain release checks.

The source message advertises optional track support. Existing title-free/track-free packets remain compatible; an older host does not cause indefinite track discovery. The diagnostic harness retains its original behavior and does not automatically prepare tracks.

No track catalog, language/title, caption text, audio window, selection, or media bytes enter admission/signaling HTTP APIs. Provider credentials, admission routes, relay settings, and production enablement are unchanged. This remains behind the existing flag and separate from watch synchronization.

## Verification

Unit checks cover peer catalog/cue/audio transfers, asset release, rejected IDs/times, and a shared 16-read budget while video/audio transfer concurrently. A synthetic MKV contains neutral video, two AAC language tracks, and embedded SRT captions. Browser checks cover guest captions, alternate-language audio, actual prepared audio playback/seeking, return to original audio, exact original video bytes, active audio/video shutdown on removal, and no guest FFmpeg-core load or track text in admission request bodies. Fixtures are generated locally only for tests. See the spike log for results.
