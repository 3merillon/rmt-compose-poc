---
title: RMT Compose v3 Studio Guide
description: Complete user guide to the RMT Compose v3 Library Browser, tuning profiles, backward drop anchoring, Studio Mixer, Rust/WASM DSP instruments, DAW interop, CC0-1.0 Community Hub & read-only Sandbox, Expression Lanes, and offline PWA workflow.
---

# RMT Compose v3 Studio Guide

RMT Compose v3 expands the relational workspace into a complete local-first Just Intonation and microtonal production studio — with an optional zero-trust, zero-free-form-text `CC0-1.0` Community Hub — while preserving exact rational and symbolic expressions end to end.

## Library Browser & Pinned Strip (`L`)

Press **`L`** (or choose **Library Browser…** from the `+` menu, or tap **+ Library** on the pinned quick strip) to browse:

- **249 classified intervals** covering 3-limit Pythagorean, 5-limit, 7-limit, 11-limit, and 13-limit JI, commas, Indian 22 shruti, Partch 43, maqam, Bohlen–Pierce, and equal temperaments.
- **60 parametric chord shapes** voiced in **Close**, **Drop-2**, **Bass + Triad**, or **Voice-led** styles across inversions.
- **118 cadences and chord progressions** across classical/galant, pop/rock, jazz/blues, modal/folk, film/epic, electronic, and microtonal traditions.
- **Official vs. User-Made separation:** Official curated tabs (**Progressions**, **Chords**, **Intervals**, **Melodies**, **Scales**, **Custom**, **All Official**) are visually separated from **User-Made** tabs (**My Uploads** stored locally in `IndexedDB` with no account required, and **Community Hub** on `hub.rmt.world` for browsing, auditioning, starring, and publishing pure symbolic RMT scores under `CC0-1.0`).

### Tuning profiles and comma modes

Every chord and progression compiles live into exact DSL relations:

- **5-limit JI** and **7-limit JI** emit pure prime-limit fractions.
- **Pythagorean (3-limit)** emits strictly `{2, 3}`-smooth ratios for all 12-tone-based chord shapes and scale degrees.
- **12-TET** emits exact symbolic roots (`2^(k/12)`), keeping the root chain on the 12-TET lattice so closed progressions always return cleanly to `1/1`.
- **Tonic-anchored vs. Pure-chain** switches between landing squarely on `1/1` at the end of a phrase and letting adjacent fifths/thirds chain purely (revealing genuine drift such as the `80/81` syntonic comma or `125/128` enharmonic diesis).

### Search & pinning

- Search by name, ratio (`7/4`), Roman numerals (`ii-V-I`, with hyphen or en dash normalized automatically), cents tolerance (`~386c`), or cents range (`340..400c`).
- Click **Pin to Bar** to add any library item to the scrollable quick strip at the top of the module bar. Drag a pinned pill directly onto any note on the canvas, onto a custom category section, or reorder it beside other pins.

## Forward & Backward Drop Anchoring

In the module-bar toolbar — or persistently inside **Settings** (where you can set your default early-arrival overflow preference) — choose where dropped modules anchor relative to the hovered note:

- **After / Same start (forward):** inserts starting at the target note's start or end time.
- **Before note / Land on (backward):** automatically adapts pitch to the target note — **Land on** aligns the module's final harmonic root onto the target note's time and pitch, while **Before note** finishes the module at the target note's start so cadences flagged `resolvesToBase` lead directly *toward* the target pitch as `1/1`.
- **Early-arrival overflow handling:** if dropping backward pushes notes earlier than `base.t`, RMT Compose follows your configured Settings preference or opens a dialog **upon drop** letting you shift the existing piece forward (optionally aligned to a whole opening measure), compress the module into the remaining space, or cancel.

## Studio Mixer & Rust/WASM DSP (`M`)

Press **`M`** (or tap the **Studio Mixer** button between Library and Search in the module-bar toolbar, or open **Studio Mixer & Bounce… (M)** from the `+` menu) to shape audio output and render files:

- **Sampled acoustic instruments & Studio DSP engines:** switch effortlessly between bundled VSCO-2 CC0 multisamples (**Upright Piano** `piano` with 14 zones & damper physics, **Solo Violin** `violin` with 15 looped zones & legato bow slurs), expressive Web Audio voices (`vibraphone`, `fm-epiano`, `harmonium`, `sine-wave`), and **6 built-in Studio DSP synths** powered by `rmt_dsp.wasm` (~88 KB) inside an `AudioWorkletProcessor`.
- **Live per-instrument channels:** **Mute (`M`)**, **Solo (`S`)**, **Gain**, **Pan**, **Reverb Send**, and **Delay Send** update live in real time across every instrument in your score (including held sampled piano and violin chords), plus a **`Pure` / `Expr`** tuning-purity toggle on Studio DSP synths.
- **Global acoustic space & master bus:** acoustic space presets (`chamber`, `studio`, `recital`, `hall`, `cathedral`, `plate`), stereo feedback delay, tilt EQ, ceiling trim/limiter, and real-time stereo Peak / dB RMS output metering across all sampled, Web Audio, SF2/SFZ, and Rust DSP voices (plus sympathetic string resonance on the Studio DSP bus).
- **Local SFZ / SF2 sample loader:** load local multisampled `.sfz` folders (alongside their audio files) or `.sf2` SoundFonts directly from disk in the browser with full microtonal retuning — everything runs offline and files never leave your device.
- **Deterministic WAV & stem export:** bounce bit-identical 16-bit, 24-bit, or 32-bit float stereo WAV mixes or a multi-track per-instrument WAV stems `.zip` offline directly through the Rust DSP engine. Parts assigned to Web Audio or sampled instruments are rendered using built-in Studio DSP stand-in voices during offline WAV/stem bounce.

## DAW, Tuning & Exchange Bridge

Open **Import MIDI / Scala…** or **Export DAW / Tuning / WAV…** from the `+` menu:

- **Import MIDI / MPE:** handles Type 0/1 SMF ticks and SMPTE timecode headers, integrates multi-tempo maps, preserves channel 10 in MPE streams, avoids cumulative offset drift when **Preserve micro-timing** is active, and translates notes into **Adaptive JI**, **12-TET**, or **MPE rational** expressions with A/B audition.
- **Tuning files:** import and export Scala `.scl` (exact integer ratios preserved verbatim), and export Scala `.kbm`, AnaMark `.tun` v2, and MIDI Tuning Standard (MTS) Single-Program Bulk Tuning Dump `.syx`.
- **DAW & notation export:** MIDI Type 1 with pitch bends, MPE, **MIDI 2.0 Clip (`.midi2`, `SMF2CLIP`)** with non-colliding per-note indices and Pitch 7.9 tuning, Bitwig/Studio One `.dawproject`, voice-separated tied MusicXML 4.0, and portable `.rmt.zip` bundles containing canonical score JSON and metadata.

## Community Hub & Read-Only Sandbox (`hub.rmt.world`)

When connected to the Community Hub, RMT Compose lets composers share and remix pure symbolic scores without sacrificing local workspace safety or exposing free-form user text on a public surface:

- **Isolated read-only Sandbox preview (`/?m=<slug>@v<n>`):** Opening any Community card or shared `/?m=<slug>` / `/?m=<slug>@v<n>` link loads the piece inside an isolated read-only **Sandbox** with attenuated/limited preview audio and **zero writes** to your active workspace, undo history, `IndexedDB` autosave, Studio Mixer state, pinned quick strip, or user settings until you explicitly click **Copy into My Workspace**.
- **Zero-free-form-text public surface:** Public catalog entries display **deterministic server-derived musicological titles** computed from the canonical score (such as `5-Limit Chord · 4 notes · 4:5:6:7 · 2.0s` or `12-TET Progression · 16 notes · 8.0s`), opaque vowel-free random slugs (`m-...`), deterministic interval-spectrum / ratio-wheel badges (instead of raw 2D bitmap piano-roll thumbnails), and up to **4 tags** chosen from a fixed server-owned musical allowlist (tuning family, texture, and form). Optional author working titles and notes stay strictly private inside the author's own **My Modules** view, and all `hub.rmt.world` responses and `/?m=<slug>` views carry `noindex, nofollow, noarchive` robot directives.
- **Canonical `CC0-1.0` direct publishing & acoustic bounds:** Public uploads require `CC0-1.0` public-domain dedication (so phrases can be dropped and remixed freely without attribution strings) and publish immediately upon passing lockstep client + edge verification. Canonicalization strips all `#` comments, remaps voice labels to neutral slots (`v1`–`v16`), restricts instruments to the **17 built-in** Web Audio, sampled, and Rust/WASM studio instruments, normalizes colors to `rgba(...)`, and clamps mixer settings. Public scores must satisfy ear-safe and render-safe bounds (`2–512` notes, peak polyphony `<= 16`, `27.5–8000 Hz`, `0.25–180 s` duration, amplitude `[0, 1]`, `<= 32` onsets/s, exact-math bit/fuel budgets, anti-raster bitmap grid rejection, and dual `sha256` + transposition/tempo-invariant `structure_sha256` deduplication) within progressive account upload quotas.
- **Privacy-preserving pseudonyms, self-service erasure & grief-proof reporting:** Signing in via GitHub (verified email + minimum account age) or Google (verified email) assigns a non-reversible HMAC musical pseudonym (for example, `amber-comma-4821`) without storing raw OAuth email addresses, real names, usernames/handles, bios, or avatars; Cloudflare Turnstile loads lazily only when publishing. Authors can delete individual modules or erase their entire hub account at any time (see the [Privacy Policy](https://rmt.world/privacy.html)). Authenticated reports use a 5-value enum (`abusive-pattern`, `audio-hazard`, `spam-duplicate`, `copyright`, `other`) and require multiple distinct aged accounts from distinct IP hashes to temporarily quarantine a module, without ever auto-suspending authors from user reports alone.

## Expression Lanes, Transforms & Local Storage

- **Expression Lanes:** open **Expression Lanes** from the `+` menu to inspect and paint per-note **Amplitude**, **Attack**, and **Release** values in a collapsible bottom drawer.
- **Voices & Layers and Command Palette (`Ctrl/Cmd + K`):** manage instrument voices in one modal, and trigger relational score transforms (inversion, retrograde, duration scaling, splitting, tail repeat, and pitch rationalization) from the palette.
- **Local-first verification, Safe Mode (`?safe=1`) & storage:** all active workspace scores, imported files, and audio stay on your device in `IndexedDB` (autosave snapshots and **My Library**), with timeout-bounded Web Worker watchdog checks guarding against malformed syntax, prototype pollution, dependency cycles, and runaway evaluations without restricting local files to Community Hub limits. If you ever want to open the shipped default piece without restoring your last autosaved session, visit `/?safe=1` — your local library and up to five recovery snapshots (`unloadable_history`) remain intact.

## Mobile & PWA Support

On narrow screens or touch devices, the top module-bar toolbar scales compactly down to 360px phones (giving direct access to Library Browser, Studio Mixer, Search, Live Tempo, Drop Anchoring, and Undo/Redo without obscuring the bottom of the score canvas), paired with an on-screen **Fraction Keypad** for editing ratios without summoning a full OS keyboard. A network-first service worker keeps unhashed stylesheets, WASM binaries, worklets, and modules fresh across deployments while caching immutable hashed bundles for fast reloads and offline resilience.
