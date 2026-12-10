---
layout: home
title: Relative Music Theory — RMT Compose
description: Official documentation for Relative Music Theory (RMT) and RMT Compose. Compose with exact pitch ratios, Just Intonation, microtonal tunings, 400+ harmony modules, Rust/WASM studio audio, and DAW export.
hero:
  name: RMT Compose
  text: Relative Music Theory in pure pitch and time
  tagline: Write every note as an exact symbolic ratio or root relative to other notes. Hear an eight-bar canon, explore 400+ intervals and progressions in Just Intonation or equal temperament, and render studio WAV or DAW exports.
  image:
    src: /img/workspace-overview.png
    alt: The opening bars of the RMT Compose canon showing Relative Music Theory pitch ratio notation
  actions:
    - theme: brand
      text: Open RMT Compose
      link: https://rmt.world/
    - theme: alt
      text: What is Relative Music Theory?
      link: /relative-music-theory
    - theme: alt
      text: Make your first change
      link: /getting-started/first-composition
---

New to ratio-based notation? Read **[What Is Relative Music Theory (RMT)?](/relative-music-theory)** for a concise guide to exact fractions, pure Just Intonation vs. 12-TET, and comma drift. Returning from an earlier release? [Release notes](/release-notes) covers earlier published changes.

## Hear a relationship

Press **Play** in [RMT Compose](https://rmt.world/) to hear the startup canon. A second bass answers the first a bar later. Zoom in and select a note: its pitch can follow a note in another voice using an exact ratio (such as `3/2`, `5/4`, or `2^(7/12)`) while its timing follows the previous note in its own line. In bar 5 the answering bass takes its A from an E that has yet to sound. [Read the canon and its cadences](/tutorials/workflows/canon-and-cadences)

If the app has resumed an earlier session, download your piece with **+ → Save Module**. Choose **+ → Load Module ▾ → Reset Default Module** and confirm to hear the canon. Undo restores the previous score in this session. [Opening and restoring scores](/user-guide/modules/loading-modules)

## Built-in harmony, studio audio, and DAW bridge

- **Interval, Chord & Progression Library:** Browse **249 classified intervals** (3-limit through higher prime limits, commas, Indian 22 shruti, Partch 43, maqam, Bohlen-Pierce, and equal temperaments), **60 parametric chord shapes**, and **118 chord progressions** compiled live in 5-limit JI, 7-limit JI, Pythagorean, or exact 12-TET (`2^(k/12)`). [Module library](/user-guide/modules/module-library)
- **Forward & Backward Anchoring:** Drop a cadence or module starting after a note, or anchored backward so it resolves directly onto a future note's start time.
- **Rust/WASM Studio Engine & Export:** Play back through built-in DSP instruments or local SFZ/SF2 sample banks, bounce deterministic WAV mixes and multi-track stem ZIPs, or bridge with external DAWs via MIDI, MPE, MIDI 2.0 UMP, Scala (`.scl`/`.kbm`), AnaMark (`.tun`), DAWproject, and MusicXML. [Exporting MIDI](/user-guide/modules/exporting-midi)

Use the [Getting Started](/getting-started/) guide, [User Guide](/user-guide/), [Expression Reference](/reference/), and [Developer guide](/developer/) to explore every control and subsystem.
