---
title: What Is Relative Music Theory (RMT)?
description: Complete introduction to Relative Music Theory (RMT) — composing pitch and rhythm as exact symbolic relationships, pure Just Intonation fractions, and equal-tempered roots without fixed piano-roll rounding.
sidebar: /getting-started/
---

# What Is Relative Music Theory (RMT)?

**Relative Music Theory (RMT)** is a mathematical framework for music composition in which a note has no fixed absolute pitch slot or quantized beat grid of its own. Instead, every note defines its **frequency**, **start time**, and **duration** as exact symbolic relationships referencing other notes in the piece (or a shared origin called the `BaseNote`).

In [RMT Compose](https://rmt.world/), that relationship graph *is* the score. Change the pitch or length of a single anchor note and every interval, chord tone, imitation, and rhythmic entrance built on top of it updates simultaneously with exact arithmetic and zero floating-point drift.

## Why Relational Notation Matters

Most notation editors and DAW piano rolls hard-code two assumptions:

1. **Absolute 12-tone equal temperament (12-TET):** Every pitch is rounded to a fixed integer semitone `2^(k/12)` above A4 = 440 Hz.
2. **One-way absolute timestamps:** Notes live at fixed bar/tick offsets independent of the voices they respond to.

Those assumptions obscure acoustic harmony. A major third in a resonant vocal, string, or brass chord beats cleanly at the pure **5/4** ratio (`386.31¢`), nearly `14¢` narrower than the 12-TET major third (`400¢`). Likewise, in adaptive counterpoint a voice often tunes its note to a pitch in *another* voice — even a later target note it is preparing to resolve onto.

Relative Music Theory keeps those musical intentions explicit inside each expression:

- **Pitch (`frequency` / `f`):** Write `[1].f * 5/4` for a pure just major third above note 1, `[1].f * 7/4` for a harmonic seventh, or `[1].f * 2^(4/12)` when you specifically want an equal-tempered major third.
- **Onset (`startTime` / `t`):** Write `[1].t + [1].d` to enter immediately when note 1 finishes, or anchor **backward** so a cadence resolves directly onto a future note's start time.
- **Duration (`duration` / `d`):** Write `base.d * 3/2` for a dotted unit or `base.d / 3` for an exact triplet without losing precision across nested tuplets.

## Pure Fractions vs. 12-TET Equal Temperament

Because RMT evaluates rational numbers and symbolic roots (`SymbolicPower`) side by side, pure Just Intonation and equal temperaments coexist in the same score:

| Interval | Pure Ratio (JI) | Exact Cents | 12-TET Expression | 12-TET Cents | Difference |
| --- | --- | --- | --- | --- | --- |
| Unison | `1/1` | `0.00¢` | `2^(0/12)` | `0¢` | `0.00¢` |
| Minor Third | `6/5` | `315.64¢` | `2^(3/12)` | `300¢` | `+15.64¢` |
| Major Third | `5/4` | `386.31¢` | `2^(4/12)` | `400¢` | `−13.69¢` |
| Perfect Fourth | `4/3` | `498.04¢` | `2^(5/12)` | `500¢` | `−1.96¢` |
| Perfect Fifth | `3/2` | `701.96¢` | `2^(7/12)` | `700¢` | `+1.96¢` |
| Major Sixth | `5/3` | `884.36¢` | `2^(9/12)` | `900¢` | `−15.64¢` |
| Harmonic Seventh | `7/4` | `968.83¢` | `2^(10/12)` | `1000¢` | `−31.17¢` |
| Octave | `2/1` | `1200.00¢` | `2^(12/12)` | `1200¢` | `0.00¢` |

## Comma Drift Made Explicit

When chaining pure intervals around a tonal cycle such as `I – ii – V – I`, exact ratios reveal why keyboard temperaments exist:

- Stepping by pure fifths and fourths (`I → V → ii` gives `9/8`, descending `V → I` via `4/5` and `2/3` when tuning `ii` as a pure minor triad `10/9` over `IV = 4/3`) separates the major whole tone (`9/8`) from the minor whole tone (`10/9`) by the **syntonic comma `81/80`** (`21.51¢`).
- In RMT Compose you choose deliberately between **Tonic-locked** realizations (anchoring each chord root directly to `1/1` so the progression returns with `0¢` drift) and **Pure-chain** realizations (linking each root strictly to the previous root so the exact comma drift is displayed and heard).

## Prime Limits, Non-Octave Systems, and Global Traditions

Relative Music Theory is not restricted to 5-limit Western harmony. Any ratio or root can be expressed directly:

- **3-limit (Pythagorean):** Chains of `3/2` fifths and `2/1` octaves.
- **5-limit & 7-limit Just Intonation:** Smooth triads (`4:5:6`), septimal dominant sevenths (`4:5:6:7`), and subminor/supermajor colors.
- **11-limit, 13-limit & higher:** Neutral thirds (`11/9`), acoustic fourths (`11/8`), and tridecimal harmony (`13/8`).
- **Global & microtonal systems:** Indian 22 shruti, Harry Partch's 43-tone scale, maqam-inspired ratios, **Bohlen-Pierce** (`3^(k/13)` tritave steps), and custom equal divisions of the octave (`19-TET`, `24-TET`, `31-TET`, `53-TET`, or any `N-TET`).

## Forward and Backward Dependencies

Dependencies in RMT are checked per `(note, variable)` rather than strictly chronologically. A note in bar 1 can match the pitch of a note arriving in bar 5 (`[future].f * 4/5`) while still taking its rhythm forward from the preceding beat. In RMT Compose you can also drop an entire cadence or reusable module backward so that it ends right before—or lands straight onto—a target note.

## Frequently Asked Questions

### What is Relative Music Theory (RMT)?
Relative Music Theory (RMT) represents every note in a composition through exact symbolic dependencies on other notes—for pitch (frequency ratios such as `3/2`, `5/4`, or `2^(7/12)`), start time, and duration—instead of locking notes to a fixed absolute grid. Updating one anchor note immediately retunes or retimes every dependent voice with zero rounding drift.

### How is RMT Compose different from 12-TET piano-roll DAWs?
Traditional piano-roll DAWs quantize harmony to 12 equal semitones per octave and represent time separately from tuning. RMT Compose stores a live dependency graph evaluated with exact arithmetic, allowing pure Just Intonation chords, adaptive tuning chains, comma exploration (such as the `81/80` syntonic comma), Bohlen–Pierce, custom EDOs, and 12-TET inside the same piece.

### What intervals, chords, and progressions are built into RMT Compose?
The built-in Library Browser ships with 249 classified intervals (3-limit through higher prime limits, commas, Indian 22 shruti, Partch 43, maqam, Bohlen–Pierce, and equal temperaments), 60 parametric chord shapes, and 118 cadences and progressions that compile live into 5-limit JI, 7-limit JI, Pythagorean, or exact 12-TET expressions.

### Which audio and DAW file formats can RMT Compose export and import?
RMT Compose exports deterministic 16/24/32-bit studio WAV mixes and multi-track WAV stems via its Rust/WASM DSP engine, plus standard MIDI, MPE, MIDI 2.0 Clip (`.midi2`, `SMF2CLIP`), Scala (`.scl`/`.kbm`), AnaMark (`.tun`), MTS SysEx (`.syx`), DAWproject, MusicXML 4.0, and `.rmt.zip`. You can also import MIDI/MPE performances, Scala tunings, and local SFZ/SF2 sample instruments.

### Is RMT Compose free and open source?
Yes. RMT Compose is free to run in any modern WebGL2 and Web Audio browser on desktop or mobile and is released under the MIT License.

## Explore Further in RMT Compose

- [Launch RMT Compose](https://rmt.world/) directly in your browser (free, MIT-licensed).
- [RMT Compose v3 Studio Guide](/v3-guide) — explore the Library Browser, Studio Mixer, backward drops, Expression Lanes, and DAW bridge.
- [Getting Started](/getting-started/) — hear and edit the startup eight-bar canon.
- [Core Concepts](/getting-started/concepts) — how `BaseNote` and relative expressions work in practice.
- [Pure Ratios](/user-guide/tuning/ratios) and [Equal Temperament](/user-guide/tuning/equal-temperament) — tuning guides inside the studio.
- [Expression Syntax](/reference/expressions/syntax) and [Exact Values](/developer/core/symbolic-power) — formal reference for ratios and symbolic roots.
