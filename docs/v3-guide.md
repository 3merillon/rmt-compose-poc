---
title: RMT Compose v3 Studio Guide
description: Complete user guide to the RMT Compose v3 Library Browser, tuning profiles, backward drop anchoring, Studio Mixer, Rust/WASM DSP instruments, DAW interop, Expression Lanes, and offline PWA workflow.
---

# RMT Compose v3 Studio Guide

RMT Compose v3 expands the relational workspace into a complete local-first Just Intonation and microtonal production studio while preserving exact rational and symbolic expressions end to end.

## Library Browser & Pinned Strip (`L`)

Press **`L`** (or choose **Library Browser…** from the `+` menu, or tap **+ Library** on the pinned quick strip) to browse:

- **249 classified intervals** covering 3-limit Pythagorean, 5-limit, 7-limit, 11-limit, and 13-limit JI, commas, Indian 22 shruti, Partch 43, maqam, Bohlen–Pierce, and equal temperaments.
- **60 parametric chord shapes** voiced in **Close**, **Drop-2**, **Bass + Triad**, or **Voice-led** styles across inversions.
- **118 cadences and chord progressions** across classical/galant, pop/rock, jazz/blues, modal/folk, film/epic, electronic, and microtonal traditions.
- **Melodies, Scales, Pieces, and My Library (local IndexedDB)** — save and organize your own verified reusable phrases, chords, and pieces directly in your browser with no account required.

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

In the module-bar toolbar — or persistently inside **Settings** (where you can set your default backward-drop anchor and early-arrival overflow preferences) — choose where dropped modules anchor relative to the hovered note:

- **After / On Start (forward):** inserts starting at the target note's start or end time.
- **End before / Land on (backward):** **Land on** aligns the module's final harmonic root anchor and matches its evaluated final pitch ratio onto the target note. **End before** finishes the module at the target note's start, allowing open cadences flagged `resolvesToBase` to resolve *toward* the target pitch as `1/1` while other phrases resolve against their final root.
- **Early-arrival overflow handling:** if dropping backward pushes notes earlier than `base.t`, RMT Compose follows your configured Settings preference or opens a dialog **upon drop** letting you shift the existing piece forward (optionally aligned to a whole opening measure), compress the module into the remaining space, or cancel.

## Studio Mixer & Rust/WASM DSP (`M`)

Press **`M`** (or open **Studio Mixer & Bounce… (M)** from the `+` menu) to shape audio output and render files:

- **6 built-in Studio DSP instruments** powered by `rmt_dsp.wasm` (~88 KB, compiled from `rust-dsp`) inside an `AudioWorkletProcessor`, available both for live playback and in **Settings → Audio → Default instrument** (including audition buttons directly in the mixer).
- **Per-instrument channels:** **Mute (`M`)**, **Solo (`S`)**, **Gain**, and **Pan** work live across every instrument in your score. **Reverb** and **Delay** send controls and the **`Pure` / `Expr`** tuning-purity switch apply to the 6 built-in Studio DSP instruments.
- **Global space presets** (4-line Hadamard FDN reverb), stereo delay, sympathetic string resonance, tilt EQ, stereo peak/RMS metering, and a brickwall ceiling limiter for the Studio DSP bus.
- **Local SFZ / SF2 sample loader:** load local multisampled `.sfz` folders (alongside their audio files) or `.sf2` SoundFonts directly from disk in the browser with full microtonal retuning — everything runs offline and files never leave your device.
- **Deterministic WAV & stem export:** bounce bit-identical 16-bit, 24-bit, or 32-bit float stereo WAV mixes or a multi-track per-instrument WAV stems `.zip` offline directly through the Rust DSP engine. Parts assigned to Web Audio or sampled instruments are rendered using built-in Studio DSP stand-in voices during offline WAV/stem bounce.

## DAW, Tuning & Exchange Bridge

Open **Import MIDI / Scala…** or **Export DAW / Tuning / WAV…** from the `+` menu:

- **Import MIDI / MPE:** handles Type 0/1 SMF ticks and SMPTE timecode headers, integrates multi-tempo maps, preserves channel 10 in MPE streams, avoids cumulative offset drift when **Preserve micro-timing** is active, and translates notes into **Adaptive JI**, **12-TET**, or **MPE rational** expressions with A/B audition.
- **Tuning files:** import and export Scala `.scl` (exact integer ratios preserved verbatim), and export Scala `.kbm`, AnaMark `.tun` v2, and MIDI Tuning Standard (MTS) Single-Program Bulk Tuning Dump `.syx`.
- **DAW & notation export:** MIDI Type 1 with pitch bends, MPE, **MIDI 2.0 Clip (`.midi2`, `SMF2CLIP`)** with non-colliding per-note indices and Pitch 7.9 tuning, Bitwig/Studio One `.dawproject`, voice-separated tied MusicXML 4.0, and portable `.rmt.zip` bundles containing canonical score JSON and metadata.

## Expression Lanes, Transforms & Local Storage

- **Expression Lanes:** open **Expression Lanes** from the `+` menu (or the mobile bottom dock) to inspect and paint per-note **Amplitude**, **Attack**, and **Release** values in a collapsible bottom drawer.
- **Voices & Layers and Command Palette (`Ctrl/Cmd + K`):** manage instrument voices in one modal, and trigger relational score transforms (inversion, retrograde, duration scaling, splitting, tail repeat, and pitch rationalization) from the palette.
- **Local-only verification & storage:** all scores, imported files, and audio stay on your device in `IndexedDB` (autosave snapshots and **My Library**), with client-side safety checks guarding loaded and stored modules against malformed syntax, prototype pollution, dependency cycles, and unsafe expression blowup.

## Mobile & PWA Support

On narrow screens or touch devices, RMT Compose displays a bottom quick dock giving one-tap access to the Library Browser, drop mode cycling, Undo/Redo, Studio Mixer, Expression Lanes (positioned cleanly above the dock), and the Command Palette. A network-first service worker keeps unhashed stylesheets, WASM binaries, worklets, and modules fresh across deployments while caching immutable hashed bundles for fast reloads and offline resilience.
