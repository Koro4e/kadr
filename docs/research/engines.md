# Playback engines and UI toolkits for a Rust 1080p media center

**Status:** research note, 2026-12-20 (Europe/Berlin). Scope: embedded playback core, GPU-native Rust UI/OSD, local files plus legal direct HTTP(S)/HLS, old laptop driving a 1080p TV. Torrent/P2P/TorrServer are out of scope and are not evaluated here.

**Evidence labels:** `[read]` = primary source or crate metadata read; `[measured]` = observed in crates.io/GitHub metadata on the date above; `[inferred]` = engineering consequence not yet tested on the target laptop. This is not legal advice.

## Bottom line

1. **Engine: embed libmpv 0.42.0 in-process.** It already supplies demuxing, decoding, A/V sync, seeking, audio output, HLS/HTTP(S), libass subtitles, hardware-decode APIs, and GPU rendering. Building those on raw FFmpeg or GStreamer would be substantially more product work. `[read]`
2. **Embedding: use the libmpv OpenGL render API, not `--wid`.** Let mpv render into an FBO/texture and let our UI composite its own shell and OSD above that texture. Window embedding cannot effectively support a custom OSD and is not a cross-platform path. `[read]`
3. **UI: Slint 1.19.1 is the best fit for a polished TV shell; commit only after a short go/no-go spike on the GL texture path.** If Slint's OpenGL underlay/texture lifecycle is unstable on the target, switch to **egui 0.38.1 + eframe/glow**; the playback design does not change. `[inferred]`
4. **Ship v1 as 1080p SDR.** In mpv 0.42 the libmpv render API does not expose `gpu-next`/libplacebo; that support exists only in unreleased master/0.43. HDR/Dolby Vision passthrough should not be a v1 promise. `[read]`
5. **Keep two seams:** a small `PlaybackEngine` trait around libmpv, and a renderer selection point so `gpu-next` can be enabled when 0.43 ships. Keep FFmpeg/mpv's own audio and subtitle rendering for v1. `[inferred]`

## 1. libmpv 0.42.0: what it gives us

### 1.1 Release, platform, and licence

- **Version:** official latest API release is **v0.42.0**, published **2026-11-05**; no 0.43 release was listed as of 2026-12-20. `[measured]` [release](https://github.com/mpv-player/mpv/releases/tag/v0.42.0)
- **Cadence:** releases once or twice a year; older releases get no maintenance except security fixes. `[read]` [README](https://github.com/mpv-player/mpv/blob/v0.42.0/README.md)
- **Build/runtime floor:** 0.42 requires **FFmpeg 6.1+** and **libplacebo 7.387.0+**. Windows 10 1607+ and recent Linux distributions are the supported desktop targets. `[read]` [release notes](https://github.com/mpv-player/mpv/blob/v0.42.0/RELEASE_NOTES)
- **Licence:** mpv is **GPLv2+ by default**; **LGPLv2.1+ only when built with `-Dgpl=false`**. The C API headers are **ISC**; the player core is not. `[read]` [README](https://github.com/mpv-player/mpv/blob/v0.42.0/README.md), [Copyright](https://github.com/mpv-player/mpv/blob/v0.42.0/Copyright)
- **LGPL trade-off:** LGPL mode is intended for libmpv and is not recommended for the mpv CLI. It disables GPL-only functionality (the Copyright file lists examples such as X11 VO, VDPAU on Linux/NVIDIA, JACK, DVD/CDDA/DVB); the render API path is the intended libmpv route. Linked FFmpeg and other libraries affect the final binary; if FFmpeg is a GPL build, the combined binary is effectively GPL. Legal review is required. `[read]`
- **Windows assets:** the published Windows libmpv archive is the **`...-gpl.zip`** asset. Do not assume the official Windows libmpv binary is LGPL; a proprietary product needs its own LGPL build and compliance review. `[read]` [assets](https://github.com/mpv-player/mpv/releases/tag/v0.42.0)
- **Old hardware warning:** the README says mpv is not focused on power-efficient embedded/integrated GPUs; low-power GPUs may tear or stutter; hardware decoding is not enabled by default; `--profile=fast` is suggested for such GPUs. It explicitly does not guarantee compatibility with old hardware. `[read]` [README](https://github.com/mpv-player/mpv/blob/v0.42.0/README.md)

### 1.2 Two video paths — the critical distinction

**A. Normal mpv video output (`vo=gpu-next`).** `gpu-next` is the recommended/default output driver in 0.42. It uses libplacebo and has the advanced HDR, colour-management, and Dolby Vision work. 0.42 adds Dolby Vision Profile 7 enhancement-layer support *in `gpu-next`*, plus scRGB, HDR signalling improvements, and other VO features. `[read]` [vo.rst](https://github.com/mpv-player/mpv/blob/v0.42.0/DOCS/man/vo.rst), [release notes](https://github.com/mpv-player/mpv/blob/v0.42.0/RELEASE_NOTES)

**B. libmpv render API.** In 0.42 the render API has **OpenGL, D3D11, and software** backends. The render-backend table in `vo_libmpv.c` registers only `render_backend_gpu` and `render_backend_sw` — there is **no gpu-next backend**. `[read]` [render.h](https://github.com/mpv-player/mpv/blob/v0.42.0/include/mpv/render.h), [render_d3d11.h](https://github.com/mpv-player/mpv/blob/v0.42.0/include/mpv/render_d3d11.h), [vo_libmpv.c](https://github.com/mpv-player/mpv/blob/v0.42.0/video/out/vo_libmpv.c)

The **master API changelog** says for **0.43.0 / API 2.7**: add `MPV_RENDER_PARAM_RENDERER` to select the renderer, and use the gpu-next renderer by default. That is **not in 0.42**. Issue #10810 (libplacebo/gpu-next in the render API) was closed as completed on 2026-11-22, but the implementation landed after 0.42; PR #16818 was an earlier unmerged draft, not a shipped 0.42 API. `[read]` [API changes](https://github.com/mpv-player/mpv/blob/master/DOCS/client-api-changes.rst), [#10810](https://github.com/mpv-player/mpv/issues/10810), [PR #16818](https://github.com/mpv-player/mpv/pull/16818)

**Consequences for this project:**

- With own-UI-over-video via the 0.42 render API, **the renderer is the legacy `gpu` path**. That is acceptable for 1080p SDR; it is not equivalent to `vo=gpu-next` quality/features. `[inferred]`
- **No upstream libmpv Vulkan render API** exists; a caller-owned Vulkan render API request was closed as not planned. A wgpu-native UI therefore needs GL interop/readback or a custom bridge, not direct mpv-to-wgpu texture sharing. `[read]` [#18343](https://github.com/mpv-player/mpv/issues/18343)
- **HDR/Dolby Vision passthrough is not a v1 feature.** The normal `gpu-next` path has documented HDR tools (for example `--target-colorspace-hint` for output metadata), but with the render API the host owns the GL/D3D11 surface and swapchain. Whether the host can supply all required output metadata through 0.42's render API was not verified; treat HDR as deferred. `[inferred]` [manual](https://mpv.io/manual/master/)
- D3D11 is a **new backend for the same 0.42 render API**, not evidence that gpu-next is available through libmpv in 0.42. `[read]`

**Hardware decoding:** `--hwdec` is opt-in; hardware decode is not enabled by default. 0.42 supports platform APIs including D3D11VA/DXVA2 on Windows and VA-API/NVDEC on Linux, with copy-back variants and fallback. Interop depends on the video output/GPU context: D3D11VA can decode on a caller-supplied D3D11 device through the D3D11 render API, but an OpenGL render API context is a different path. On Windows, OpenGL render API + D3D11VA zero-copy is therefore a specific risk to test, not an assumption. `[read]` [render_d3d11.h](https://github.com/mpv-player/mpv/blob/v0.42.0/include/mpv/render_d3d11.h), [manual](https://mpv.io/manual/master/); `[inferred]` for the Windows GL combination.

### 1.3 Audio, subtitles, and control

- **Audio should remain mpv-owned.** mpv has `--ao` drivers including `wasapi` (Windows) and `alsa`, `pulse`, `pipewire` (Linux); `--audio-device` selects a device; Windows exclusive mode is available with `--audio-exclusive=yes`. `--audio-spdif=ac3,dts,dts-hd,eac3,truehd` enables compressed HDMI/S/PDIF passthrough, but the default is PCM. Expose device, volume, mute, and delay; make HDMI passthrough an opt-in after testing the actual TV/laptop combination. `[read]` [manual](https://mpv.io/manual/master/)
- **Subtitles should remain inside mpv.** mpv uses **libass** for ASS/SSA and renders text subtitles with styling, positioning, and fonts. Useful controls include `--sub-file`, `--sid`, `--sub-delay` (negative values are allowed), `--sub-ass-override=<no|yes|force|scale|strip>`, and `--sub-codepage` for legacy encodings. `--sub-fonts-dir`/`--sub-font` and embedded-font handling let us ship fonts. SRT/ASS with Cyrillic, CP1251 input, embedded fonts, and negative delay must be tested on the target. `[read]` [manual](https://mpv.io/manual/master/)
- **Keep subtitles in mpv's rendered frame; draw only our OSD above them.** Reimplementing ASS styling or subtitle timing in the UI would add risk and lose libass behaviour. Image subtitles (PGS/DVD) cannot be restyled. `[inferred]`
- **Control surface:** in-process Rust should use the C API (commands, properties, events, `mpv_create`, `mpv_wait_event`) rather than the JSON IPC pipe. The JSON IPC (`--input-ipc-server`) is newline-delimited JSON and is useful for subprocess debugging/automation, but upstream warns it is unauthenticated/insecure and its `run` command can execute system commands; never expose it. `[read]` [client.h](https://github.com/mpv-player/mpv/blob/v0.42.0/include/mpv/client.h), [ipc.rst](https://github.com/mpv-player/mpv/blob/v0.42.0/DOCS/man/ipc.rst)

## 2. Embedding: render API versus window embedding

| Mode | How it works | Strengths | Costs / limits | Use |
|---|---|---|---|---|
| **OpenGL render API** | Our window/toolkit owns a GL context; mpv renders into our FBO/texture; UI draws over it | Own OSD; works with custom GPU UI; X11/Wayland via caller-created EGL/GL; no `--wid` | Same GL context and thread rules; toolkit texture lifecycle; 0.42 = legacy renderer; old GL drivers | **Recommended v1** |
| **D3D11 render API** | Caller supplies `ID3D11Device` and render-target texture; mpv renders into it | Native Windows path; D3D11VA can decode on same device | No Slint/egui D3D11 texture bridge found; custom interop; not v1 | Later Windows-specific option |
| **`--wid` embedding** | mpv attaches to an existing native window | Least integration code | mpv draws its own OSD; difficult to overlay own UI; focus/input problems; native window APIs only; Wayland embedding unsupported/open request | Reject for main architecture |
| **Separate process/window + IPC** | Run mpv as subprocess, control with JSON IPC | Crash isolation; easiest debug/automation | Separate window, no seamless overlay; unauthenticated IPC; not a TV UX | Debug/fallback only |
| **Software render API** | mpv produces RGBA in memory; host uploads to a texture | Works with any toolkit; useful test fallback | CPU/GPU copy at 1080p; high bandwidth | Tests/fallback |

The render API header explicitly recommends rendering over window embedding because embedding causes issues, especially with toolkits/platforms. It requires the GL context to be current on the calling thread, recommends rendering on a separate thread, forbids non-thread-safe libmpv calls on the render thread, and requires update callbacks not to block. `[read]` [render.h](https://github.com/mpv-player/mpv/blob/v0.42.0/include/mpv/render.h)

**Wayland:** mpv's `--wid` embedding has an open feature request for GUI embedding (#9654), so it cannot be the cross-platform plan. The render API lets our toolkit create the Wayland/EGL context and gives mpv the GL context; that is the path to validate. `[read]` [#9654](https://github.com/mpv-player/mpv/issues/9654); `[inferred]` for toolkit integration.

**D3D11 details:** the caller passes an `ID3D11Device*`; mpv adds a reference and renders to a caller-provided `ID3D11Texture2D*` that must be a 2D, non-MSAA, non-array, non-mipmapped render target with an accepted format. mpv uses the immediate context and does not restore state, so the host must manage device state and avoid concurrent immediate-context use. This is promising for a future native Windows renderer, but it is not a drop-in fit for the Slint/egui GL paths. `[read]` [render_d3d11.h](https://github.com/mpv-player/mpv/blob/v0.42.0/include/mpv/render_d3d11.h)

## 3. Rust bindings and UI toolkits

### 3.1 libmpv bindings

| Crate / version | Licence | What it is | Evidence / assessment |
|---|---|---|---|
| **`libmpv2` 7.0.1** + `libmpv2-sys` 4.0.1 | LGPL-2.1 (crate metadata) | Safe-ish wrapper over libmpv; events, properties, commands; examples include OpenGL rendering | Published 2026-11-07; most-used current wrapper; no turnkey Slint/egui/wgpu bridge. `[measured]` [crates.io](https://crates.io/crates/libmpv2), [repo](https://github.com/kohsine/libmpv-rs) |
| **`rsmpv` 0.2.1** | MIT OR Apache-2.0 | Clean-room safe wrapper over ISC headers; `render`, `stream-cb` features | Published 2026-09-07; very new and small download base; promising reference, not default without audit. `[measured]` [crates.io](https://crates.io/crates/rsmpv) |
| **`mpv-engine` 0.2.1** | MIT OR Apache-2.0 | Toolkit-agnostic embedding core; GL/software render, wgpu export/readback | Published 2026-09-07; young; useful reference for GL/wgpu interop, not a proven production dependency. `[measured]` [crates.io](https://crates.io/crates/mpv-engine), [docs](https://docs.rs/mpv-engine/latest/mpv_engine/) |
| **`mpv-wgpu-player` 0.1.0** | MIT OR Apache-2.0 | Uses mpv software render API, uploads RGBA8 to wgpu | Published 2026-09-29; tiny download count; CPU readback, experimental. `[measured]` [crates.io](https://crates.io/crates/mpv-wgpu-player) |
| Old `libmpv` 2.0.1 / `libmpv-sys` 3.1.0 | LGPL-2.1 | Older wrappers | Last published 2020; effectively dead. `[measured]` |

**Recommendation:** use `libmpv2` 7.0.1 pinned for the first prototype, behind our own `PlaybackEngine`/FFI boundary. Its crate is LGPL-2.1; for a proprietary product, static linking of the wrapper raises LGPL compliance questions, so either clear that with counsel or write a small project-owned wrapper over the ISC headers. `rsmpv`/`mpv-engine` are worth watching but are too young to make the production default without review. `[read]`/`[inferred]`

### 3.2 UI toolkits

| Toolkit / version | Licence | Rendering model / backends | Video texture path | Fit for this project |
|---|---|---|---|---|
| **Slint 1.19.1** | Triple: royalty-free desktop/mobile/web (attribution required), GPLv3, or commercial | Declarative `.slint`; stable 1.x; FemtoVG GL, software, optional Skia/Vello/wgpu | Official borrowed-OpenGL-texture API; OpenGL underlay examples; `lumiere` and `slint-mpv-widget` prove the concept, but are incomplete | **Best TV/OSD design fit**; integration needs a GL spike. `[measured]`/`[read]` [crates.io](https://crates.io/crates/slint), [licence](https://github.com/slint-ui/slint/blob/master/LICENSE.md), [GL texture docs](https://docs.slint.dev/latest/docs/rust/slint/struct.BorrowedOpenGLTextureBuilder.html) |
| **egui 0.38.1** + eframe/glow | MIT OR Apache-2.0 | Immediate-mode, pure Rust; glow (OpenGL) or wgpu backends | Custom GL texture/paint callback; `egui-sharkplayer` uses libmpv2 with GL/wgpu paths | **Lowest-friction fallback and fastest vertical prototype**; more manual theming. `[measured]`/`[read]` [crates.io](https://crates.io/crates/egui), [repo](https://github.com/emilk/egui) |
| **iced 0.14.0** | MIT | Elm-style retained model; wgpu (Vulkan/Metal/DX12) + tiny-skia software | No built-in video widget; libmpv GL interop needs custom work (`mpv-engine` as reference) | More work; README calls it experimental. `[measured]`/`[read]` [crates.io](https://crates.io/crates/iced) |
| **GPUI 0.3.0** | Apache-2.0 | GPU UI from Zed; Metal/DirectX 11/wgpu; pre-1.0 | No documented libmpv/video texture bridge | Performance/design potential, but unstable and unproven for this use; not v1. `[measured]`/`[read]` [crates.io](https://crates.io/crates/gpui), [repo](https://github.com/zed-industries/gpui) |

**Slint licensing in practice:** the royalty-free desktop licence permits proprietary desktop apps at no cost but requires visible attribution — an `AboutSlint` widget in an About screen/dialog or the Slint badge on the download page — and does not cover embedded systems. GPLv3 is the open-source option; commercial is for proprietary embedded use or if attribution is unacceptable. The legal terms should be checked at release time. `[read]` [LICENSE.md](https://github.com/slint-ui/slint/blob/master/LICENSE.md), [royalty-free terms](https://slint.dev/legal/royalty-free/2.0/)

**Slint video evidence:** `lumiere` is a proof-of-concept player that gets mpv to draw into a framebuffer bound to a texture underneath Slint; its README says it was built quickly, has play/pause and partly working seeking, and is "not really meant to be used". `slint-mpv-widget` says it is "not a complete widget"; its notes report difficulty with shared GL context/texture lifecycle and buggy audio events, while performance is good. Treat the bridge as a supported capability that still needs project-owned lifecycle code and tests. `[read]` [lumiere](https://github.com/vgarleanu/lumiere), [slint-mpv-widget](https://github.com/maurges/slint-mpv-widget)

**egui video evidence:** `egui-sharkplayer` 0.5.1 is a tiny (about 1.4k lines), newly published egui video widget backed by libmpv2; it is Unlicense and has few downloads. It is evidence the path works, not a dependency to trust. egui's GL route is the safer integration target because eframe exposes the OpenGL context directly; the wgpu backend cannot directly consume mpv 0.42 frames without readback/interop. `[measured]`/`[read]` [crate](https://crates.io/crates/egui-sharkplayer)

**Cyrillic and text:** Slint and egui use their own font/text stacks; bundle a Cyrillic-capable font (for example Noto Sans/Inter with Cyrillic coverage) rather than relying on host fonts. Cyrillic is left-to-right and low-risk compared with complex scripts, but actual shaping, fallback, and subtitle glyph coverage on the target OS still need a test. libass needs the same font coverage for subtitles. `[inferred]`

## 4. Alternatives

| Option | What it provides | Own UI / embedding | Licence and Rust story | Verdict |
|---|---|---|---|---|
| **libmpv 0.42** | Complete player: demux, decode, sync, audio, seek, HLS, libass, HW decode, GPU render | GL/D3D11/SW render API; own UI overlay | GPLv2+/LGPLv2.1+; headers ISC; `libmpv2` etc. | **Recommended.** Least product code; main gaps are gpu-next/HDR in 0.42 render API and GL/WGL risks |
| **GStreamer** | Framework: `playbin3`/`uridecodebin`, `hlsdemux`, `assrender`/`subtitleoverlay`, platform HW elements | GL via `gstgl`/`appsink` or toolkit integration; more pipeline assembly | Core/plugins LGPL2.1; some plugins GPL/patent-encumbered; `gstreamer-rs` 0.25.4 (2026-09-21), mature | Strong fallback if mpv limits are unacceptable; more integration and packaging work, not lowest-effort v1. `[read]` [FAQ](https://gstreamer.freedesktop.org/documentation/frequently-asked-questions/general.html), [crate](https://crates.io/crates/gstreamer) |
| **libVLC** | Complete VLC playback/network/HLS/HDR/HW features | Native window or video callbacks; not a clean GPU-texture bridge | libVLC core LGPLv2.1+; plugins vary; `vlc-rs` 0.3.0 last published 2018 | Poor fit for a GPU-native custom shell; Rust binding effectively unmaintained. `[read]` [libVLC](https://www.videolan.org/vlc/libvlc.html), [LGPL announcement](https://www.videolan.org/press/lgpl-libvlc.html), [vlc-rs](https://crates.io/crates/vlc-rs) |
| **Raw FFmpeg + libplacebo** | Codec/filter/render building blocks | We implement demux, sync, audio, HW interop, subtitles, HLS, seeking, UI | FFmpeg LGPL2.1+ by default, GPL if enabled; patents; `ffmpeg-next` bindings exist | Only if building a full engine; far too much for v1. `[read]` [FFmpeg legal](https://www.ffmpeg.org/legal.html) |
| **mpv subprocess + JSON IPC** | Same mpv engine, separate process | Separate window or `--wid`; no seamless own overlay | Same mpv licence; IPC unauthenticated | Useful debug/fallback and crash isolation; not the final architecture. `[read]` [ipc.rst](https://github.com/mpv-player/mpv/blob/v0.42.0/DOCS/man/ipc.rst) |

GStreamer is the credible plan B if, after testing, mpv's GL render path cannot deliver acceptable frame pacing or hardware decode on the target. It is not a drop-in replacement: playback, subtitle, and state logic would need to be re-created around GStreamer elements. `[inferred]`

## 5. Recommended v1 architecture and prototype plan

### 5.1 Architecture

```
Input (keyboard/remote/gamepad) ──> App state / navigation
                                      │
                                      ├── UI shell + OSD (Slint; egui fallback)
                                      │        ▲
                                      │        │ borrowed GL texture / overlay
                                      ▼        │
                                  Video surface (window, GL context, FBO/texture)
                                      ▲        ▲
              commands/properties     │        │ mpv render + update callback
                                      │        │
                               PlayerService ── libmpv (event thread, audio, decode, HLS)
```

- **One Rust process.** `app` owns navigation/state; `ui` is Slint (or egui); `playback` defines a small `PlaybackEngine` trait; `MpvEngine` adapts libmpv; `video_surface` owns the GL context/FBO/texture; platform modules handle input and settings. `[inferred]`
- **mpv setup:** create `mpv_handle`; set `vo=libmpv` explicitly (the manual warns not to rely on the default VO for the render API); create the render context before playback; use OpenGL render API into our FBO; keep mpv's own OSC/default input disabled so the shell owns interaction. Start with `hwdec=auto-safe`, an explicit audio device, and software fallback. `[read]`/`[inferred]`
- **Threads:** mpv event thread runs `mpv_wait_event` and forwards events/properties to the UI; UI commands are async or non-blocking; mpv render runs on the thread that owns the current GL context. The render callback only signals "new frame"; never block it. Start without `ADVANCED_CONTROL`; evaluate it only after basic pacing is correct. `[read]` [render.h](https://github.com/mpv-player/mpv/blob/v0.42.0/include/mpv/render.h)
- **UI:** full-screen TV layout; our own OSD for play/pause, seek, volume, track/subtitle selection, and status. Subtitles remain in mpv's frame; the shell draws above. Use large focus states and explicit navigation for remote/gamepad. `[inferred]`
- **Audio:** mpv AO and device selection; PCM default; optional HDMI passthrough; expose volume/mute/audio delay. No custom audio renderer. `[inferred]`
- **Subtitles:** mpv/libass; external and embedded tracks; delay; ASS override mode; bundle Cyrillic fonts; test CP1251/UTF-8. No custom ASS renderer. `[inferred]`
- **Network:** mpv/FFmpeg/libcurl for legal direct HTTP(S)/HLS; TLS verification stays on; disable yt-dlp integration; accept only user/library-supplied direct URLs or local files; no torrent/P2P code. `[inferred]`
- **Licensing/packaging:** decide GPLv3 open-source versus proprietary LGPL path early. If proprietary: own LGPL libmpv/FFmpeg build, dynamic linking/notices/source offer as required, and Slint attribution or commercial licence. Pin and ship exact library versions; keep the mpv/FFmpeg build reproducible. `[inferred]`
- **Upgrade path:** when mpv 0.43 is released, test `gpu-next` via the renderer-selection API and enable it behind a setting after target testing; HDR work can follow. Do not build against unreleased master for v1. `[inferred]`

### 5.2 First prototype (timeboxed vertical slice)

**Goal:** prove the video-under-UI path on the actual target laptop before building library features.

1. **Hardware baseline (half a day):** record OS, CPU/GPU, driver version, OpenGL level. Run stock mpv with `--vo=gpu-next --hwdec=auto-safe` on representative local 1080p H.264 and HEVC files, 24p and 60p; capture active decoder, dropped frames, CPU/GPU use, tearing/stutter. Test SDR first. This tells us whether software decode or hardware decode is viable and whether `gpu-next` itself is healthy. `[inferred]`
2. **Slint texture spike (1–2 days):** minimal Slint window showing a live GL texture through the borrowed-texture/underlay API; verify resize, fullscreen, vsync, no flicker, and acceptable CPU/GPU. Then attach libmpv OpenGL render API into the same context/FBO and display it. `[inferred]`
3. **Playback slice (2–4 days):** open a local file; play/pause/seek; keyboard focus; OSD overlay; audio output to HDMI; audio/subtitle track selection; subtitle delay; Cyrillic SRT and an ASS file; negative delay; 10-minute stability run. `[inferred]`
4. **Fallback spike (1–2 days):** repeat the video-under-UI step with egui/eframe/glow and the same libmpv render context. Compare time-to-working, frame pacing, texture lifecycle bugs, and UI iteration speed. `[inferred]`
5. **Network slice (after local playback):** legal HTTPS/HLS stream; TLS verification; pause/seek/live edge; network loss/reconnect behaviour; 10-minute run. `[inferred]`

**Go/no-go criteria:** no recurring flicker/tearing; stable 1080p24 playback on the target (record dropped-frame counter and CPU/GPU); seek works; audio stays in sync; subtitles render with Cyrillic; the UI remains responsive while video plays. Numeric thresholds for CPU and dropped frames should be set from the baseline run, not invented beforehand. `[inferred]`

**Decision:** if Slint passes, build the product shell in Slint. If it fails the texture/context lifecycle or performance check, use egui/glow for v1; keep Slint as a later design upgrade only if the bridge is fixed. `[inferred]`

### 5.3 Risks and mitigations

| Risk | Impact | Mitigation |
|---|---|---|
| **0.42 render API lacks gpu-next/libplacebo**; HDR/DV unavailable through our overlay path | High for HDR/quality ambitions | Ship 1080p SDR v1 with legacy gpu; tone-map HDR to SDR; keep renderer seam; revisit when 0.43 ships or use a separate mpv-window mode for HDR |
| **Windows OpenGL + D3D11VA interop** may force copy-back/software decode on an old laptop | High if HEVC/high-bitrate CPU-bound | Test target early with `hwdec=auto-safe`, copy-back variants, and software; if inadequate, evaluate D3D11 render API + a D3D11-capable UI or mpv-owned window |
| **Slint GL underlay/texture lifecycle** is proven only by small, incomplete examples | Medium-high | Timebox spike; follow official texture/underlay APIs; avoid per-frame texture recreation; fallback to egui/glow |
| **Old GPU/driver** may be weak for GL, tear, or stutter; mpv targets not power-efficient GPUs | Medium-high | Probe GL/driver; try `profile=fast`; lower render load; validate on the real TV at 1080p; do not promise smoothness before testing |
| **Licence compliance**: mpv GPL/LGPL build, FFmpeg, wrapper LGPL, Slint terms, codec patents | Medium; blocks distribution if ignored | Pick GPLv3 or LGPL path before release; own LGPL builds for proprietary distribution; counsel review; notices and Slint attribution |
| **No mature turnkey Rust UI+libmpv crate**; FFI is unsafe | Medium | Isolate FFI behind `PlaybackEngine`; pin `libmpv2` or write a minimal wrapper; add stress tests and logging |
| **Subtitles/Cyrillic**: legacy encodings, missing fonts, ASS override behaviour | Medium | Bundle Cyrillic fonts; test CP1251/UTF-8, embedded fonts, negative delay, ASS overrides on target |
| **HDMI audio/passthrough**: device naming, exclusive mode, TV codec support | Medium | Default PCM; expose device selection; test passthrough only after HDMI/TV validation; never make it default |
| **Wayland** has no `--wid` embedding; EGL/GL path unverified on target compositor | Medium if Linux/Wayland | Use render API with toolkit-created EGL context; test on the actual compositor; keep X11 fallback for v1 if needed |
| **In-process crash** in libmpv takes down UI | Low-medium | Accept for v1; keep optional subprocess/JSON-IPC crash-isolation mode as a later feature; don't make IPC the default architecture |

### 5.4 Open questions for the product owner

- Target OS and exact laptop CPU/GPU/driver? This decides whether Windows OpenGL/D3D11VA or Linux VA-API/GL is the critical path.
- Is HDR/Dolby Vision a v1 requirement? If yes, the own-UI render-API design cannot be promised on stable mpv 0.42.
- GPLv3 open-source or proprietary distribution? This changes which mpv/Slint builds and wrapper licence are acceptable.
- Remote/gamepad model and required navigation patterns? Input mapping is a separate product layer, not supplied by mpv.
- Is 4K or high-quality upscaling a near-term goal? If so, plan for gpu-next and stronger GPU sooner.

## Key sources

- mpv: [v0.42.0 release](https://github.com/mpv-player/mpv/releases/tag/v0.42.0), [README](https://github.com/mpv-player/mpv/blob/v0.42.0/README.md), [Copyright](https://github.com/mpv-player/mpv/blob/v0.42.0/Copyright), [release notes](https://github.com/mpv-player/mpv/blob/v0.42.0/RELEASE_NOTES), [manual](https://mpv.io/manual/master/)
- mpv APIs: [client.h](https://github.com/mpv-player/mpv/blob/v0.42.0/include/mpv/client.h), [render.h](https://github.com/mpv-player/mpv/blob/v0.42.0/include/mpv/render.h), [render_d3d11.h](https://github.com/mpv-player/mpv/blob/v0.42.0/include/mpv/render_d3d11.h), [vo_libmpv.c](https://github.com/mpv-player/mpv/blob/v0.42.0/video/out/vo_libmpv.c), [master API changes](https://github.com/mpv-player/mpv/blob/master/DOCS/client-api-changes.rst)
- mpv issues/PRs: [#10810](https://github.com/mpv-player/mpv/issues/10810), [PR #16818](https://github.com/mpv-player/mpv/pull/16818), [#18343](https://github.com/mpv-player/mpv/issues/18343), [#9654](https://github.com/mpv-player/mpv/issues/9654), [mpv-examples libmpv notes](https://github.com/mpv-player/mpv-examples/blob/master/libmpv/README.md)
- Rust bindings: [libmpv2](https://crates.io/crates/libmpv2), [rsmpv](https://crates.io/crates/rsmpv), [mpv-engine](https://crates.io/crates/mpv-engine), [mpv-wgpu-player](https://crates.io/crates/mpv-wgpu-player), [egui-sharkplayer](https://crates.io/crates/egui-sharkplayer)
- UI: [Slint crate](https://crates.io/crates/slint), [Slint licence](https://github.com/slint-ui/slint/blob/master/LICENSE.md), [royalty-free terms](https://slint.dev/legal/royalty-free/2.0/), [borrowed OpenGL texture](https://docs.slint.dev/latest/docs/rust/slint/struct.BorrowedOpenGLTextureBuilder.html), [lumiere](https://github.com/vgarleanu/lumiere), [slint-mpv-widget](https://github.com/maurges/slint-mpv-widget), [egui](https://crates.io/crates/egui), [iced](https://crates.io/crates/iced), [GPUI](https://crates.io/crates/gpui)
- Alternatives: [GStreamer FAQ/licensing](https://gstreamer.freedesktop.org/documentation/frequently-asked-questions/general.html), [GStreamer licensing guide](https://gstreamer.freedesktop.org/documentation/frequently-asked-questions/licensing.html), [assrender](https://gstreamer.freedesktop.org/documentation/assrender/index.html), [hlsdemux](https://gstreamer.freedesktop.org/documentation/hls/hlsdemux.html), [gstreamer-rs crate](https://crates.io/crates/gstreamer), [libVLC](https://www.videolan.org/vlc/libvlc.html), [VLC LGPL announcement](https://www.videolan.org/press/lgpl-libvlc.html), [vlc-rs](https://crates.io/crates/vlc-rs), [FFmpeg legal](https://www.ffmpeg.org/legal.html)

## Not verified / limitations

- No hardware measurements were made for this note; performance, thermals, frame pacing, and hardware-decode behaviour on the target laptop are unknown.
- HDR passthrough/metadata through the 0.42 render API, and exact D3D11 render-API/gpu-next status in future releases, were not tested.
- Slint's texture bridge on this target OS, Cyrillic shaping/font fallback, and HDMI audio/passthrough were not tested.
- Whether a 0.43 release appears during implementation should be re-checked before freezing the mpv version.
