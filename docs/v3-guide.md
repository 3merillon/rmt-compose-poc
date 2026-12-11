---
title: RMT Compose v3 Studio Guide
description: Complete user guide to the RMT Compose v3 Library Browser, tuning profiles, backward drop anchoring, Studio Mixer, Rust/WASM DSP instruments, DAW interop, and Community Hub sandbox.
---

# RMT Compose v3 Studio Guide

RMT Compose v3 expands the relational workspace into a complete Just Intonation and microtonal production studio while preserving exact rational and symbolic expressions end to end.

## Library Browser & Pinned Strip (`L`)

Press **`L`** (or choose **Library Browser…** from the `+` menu, or tap **+ Library** on the pinned quick strip) to browse:

- **249 classified intervals** covering 3-limit Pythagorean, 5-limit, 7-limit, 11-limit, and 13-limit JI, commas, Indian 22 shruti, Partch 43, maqam, Bohlen–Pierce, and equal temperaments.
- **60 parametric chord shapes** voiced in **Close**, **Drop-2**, **Bass + Triad**, or **Voice-led** styles across inversions.
- **118 cadences and chord progressions** across classical/galant, pop/rock, jazz/blues, modal/folk, film/epic, electronic, and microtonal traditions.
- **Melodies, Scales, Pieces, My Library (local IndexedDB), and Community Hub.**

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

In the module-bar toolbar (and Settings), choose where dropped modules anchor relative to the hovered note:

- **After / On Start (forward):** inserts starting at the target note's start or end time.
- **End before / Land on (backward):** **Land on** aligns the module's final harmonic root anchor and matches its evaluated final pitch ratio onto the target note. **End before** finishes the module at the target note's start, allowing open cadences flagged `resolvesToBase` to resolve *toward* the target pitch as `1/1` while other phrases resolve against their final root.
- **Early-arrival overflow dialog:** if dropping backward pushes notes earlier than `base.t`, a dialog appears **upon drop** letting you shift the existing piece forward (optionally aligned to a whole opening measure), compress the module into the remaining space, or cancel.

## Studio Mixer & Rust/WASM DSP (`M`)

Press **`M`** (or open **Studio Mixer & Bounce…** from the `+` menu) to shape audio output and render files:

- **6 built-in Studio DSP instruments** powered by `rmt_dsp.wasm` inside an `AudioWorkletProcessor`, available both for live playback and in **Settings → Audio → Default instrument** (including audition buttons directly in the mixer).
- **Per-instrument channels** with gain, pan, mute, solo, reverb send, delay send, and stereo peak/LUFS metering.
- **Global space presets** (4-line Hadamard FDN reverb), stereo delay, sympathetic string resonance, tilt EQ, and a brickwall ceiling limiter.
- **Local SFZ / SF2 sample loader:** load local multisampled `.sfz` folders (plus audio files) or `.sf2` SoundFonts directly in the browser with full microtonal retuning. Optional remote sample-pack cards remain disabled until you point the mixer at a sample CDN URL (`VITE_SAMPLES_CDN_URL` or saved manually).
- **Deterministic WAV & stem export:** bounce bit-identical 16-bit, 24-bit, or 32-bit float stereo WAV mixes or a multi-track per-instrument WAV stems `.zip` offline directly through the Rust DSP engine.

## DAW, Tuning & Exchange Bridge

Open **Import MIDI / Scala…** or **Export DAW / Tuning / WAV…** from the `+` menu:

- **Import MIDI / MPE:** handles Type 0/1 SMF ticks and SMPTE timecode headers, integrates multi-tempo maps, preserves channel 10 in MPE streams, avoids cumulative offset drift when **Preserve micro-timing** is active, and translates notes into **Adaptive JI**, **12-TET**, or **MPE rational** expressions with A/B audition.
- **Tuning files:** import and export Scala `.scl` (exact integer ratios preserved verbatim), and export Scala `.kbm`, AnaMark `.tun` v2, and MIDI Tuning Standard (MTS) Single-Program Bulk Tuning Dump `.syx`.
- **DAW & notation export:** MIDI Type 1 with pitch bends, MPE, MIDI 2.0 Clip File (`SMF2CLIP`) with non-colliding per-note indices and Pitch 7.9 tuning, Bitwig/Studio One `.dawproject`, voice-separated tied MusicXML 4.0, and portable `.rmt.zip` bundles (with optional `.rmtb` binary).

## Community Hub, Sandbox Preview & Moderation

When connected to a Community Hub instance (`VITE_HUB_API_URL`, zero requests are made at boot):

- **Zero-trust verification:** uploads pass client-side preflight and server-side Cloudflare Worker canonicalization (bounded UTF-8 read, JSON depth and forbidden-key guard, strict DSL grammar parsing, Kahn cycle detection, exact BigInt bit-growth limits, color normalization including `hsl`/`hsla`, and validated `instrumentRule`, `anchors`, and `mix` whitelisting).
- **Read-only Sandbox Preview:** opening any community module—or confirming a `?m=<slug>[@v<n>]` share link—flushes and preserves your active workspace backup outside sandbox autosave. Editing actions are blocked until you explicitly confirm **Copy to Workspace**; clicking **Return to My Piece** (or reloading the page) restores your original score untouched.
- **Trust & moderation queue:** sign-in uses OAuth (GitHub or Google) with cookie-bound state (`__Host-` on HTTPS), HttpOnly sessions, and CSRF protection. New accounts submit into `pending_review`; moderators and admins inspect items in Sandbox Preview from the **Mod Queue** tab to approve, unlist, remove, dismiss reports, or ban a canonical SHA-256 across all matching submissions.

## Mobile & PWA Support

On narrow screens or touch devices, RMT Compose displays a bottom quick dock giving one-tap access to the Library Browser, drop mode cycling, Undo/Redo, Studio Mixer, Expression & Tempo Lanes (positioned cleanly above the dock), and the Command Palette. A network-first service worker keeps unhashed stylesheets, WASM binaries, worklets, and modules fresh across deployments while caching immutable hashed bundles for fast reloads and offline resilience.
