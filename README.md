# RMT Compose

RMT Compose is a browser instrument for writing music in relationships. A pitch can be a fifth above another pitch. A phrase can begin when another ends. Change the note they follow and hear how the music moves.

**[Open RMT Compose](https://rmt.world/) · [What is Relative Music Theory?](https://docs.rmt.world/relative-music-theory) · [v3 Studio Guide](https://docs.rmt.world/v3-guide) · [Documentation](https://docs.rmt.world/)**

![The opening of the canon, with a blue bass note selected and its relationships visible](docs/public/img/workspace-overview.png)

## Listen to the canon

Press **Play**. A second bass voice answers the first one bar later. Press **Stop** to return to the opening. If the app reopened your own piece, use **+ → Save Module** to download it, then **+ → Load Module ▾ → Reset Default Module → Yes, Reset**.

Select a blue bass note and look at the frequency, start and duration in its widget. Each field can follow a different note. In bar 5 the green A (startup note 81) takes its pitch from the *following* E, a fifth above it. This lets the composer tune a passage toward its resolution. The [canon and cadences tutorial](docs/tutorials/workflows/canon-and-cadences.md) traces that choice and follows the voices in the revoiced **V7 – I**.

| Expression | What you hear |
|---|---|
| `base.f * (3/2)` in Frequency | A just fifth above the BaseNote |
| `[1].t + [1].d` in Start time | An entrance when note 1 ends |
| `base.d * 2` in Duration | Two time units, 1.2 seconds at the canon’s written 100 BPM |
| `base.f * 2^(7/12)` in Frequency | A twelve-tone equal-tempered fifth above the BaseNote |

`base.d` is the BaseNote’s duration in seconds. Counting one unit per beat gives `60 / base.d` BPM. Ratios and representable symbolic powers stay exact in the score. The equal-tempered fifth above is irrational and exact. An explicit `~` number requests approximation. [Musical model](docs/getting-started/concepts.md) · [Expression syntax](docs/reference/expressions/syntax.md)

## Compose and keep a version

- To change a relationship, edit the note’s **Raw** expression and press **Save** in that row. Replay the passage and use **Undo** to compare. [First composition](docs/getting-started/first-composition.md)
- Shift-drag across a phrase or use touch selection to work with notes and measure markers together. [Selection and group editing](docs/user-guide/notes/selection.md)
- Pull down the library (or press **`L`**) and drop an interval, chord, or progression onto the BaseNote or any note — anchored forward (`After` / `On Start`) or backward (`Before note` / `Land on`) so a cadence resolves directly onto a target note. Browse **249 classified intervals**, **60 parametric chord shapes**, and **118 progressions** compiled live in 5-limit JI, 7-limit JI, Pythagorean, or exact 12-TET (`2^(k/12)`), clearly separated from **User-Made** local uploads and `CC0-1.0` Community Hub shares. [Module library](docs/user-guide/modules/module-library.md) · [v3 Studio Guide](docs/v3-guide.md)
- Open **Studio Mixer (`M`)** from the library toolbar to play multisampled acoustic **Upright Piano** and **Solo Violin** (VSCO-2 CC0), core Web Audio voices, local `.sf2` / `.sfz` microtonal sample banks, or 6 phase-locked Rust/WASM DSP synths (`rmt_dsp.wasm`) through live acoustic space IRs, stereo delay, and tilt EQ — or bounce deterministic 16/24/32-bit stereo WAV mixes and per-instrument stem `.zip` archives faster than real time.
- **Save Module** downloads the editable score, and IndexedDB autosave resumes your browser session locally (append `?safe=1` to the URL at any time to bypass restoring the last autosaved piece while keeping your local library intact). Export to external DAWs and synths via **MIDI Type 1**, **MPE**, **MIDI 2.0 Clip (`.midi2`)**, **Scala (`.scl` / `.kbm`)**, **AnaMark (`.tun`)**, **MTS SysEx (`.syx`)**, **`.dawproject`**, or **MusicXML 4.0**. [Saving and history](docs/user-guide/modules/saving-modules.md) · [MIDI export](docs/user-guide/modules/exporting-midi.md)

## What changed in v3

Release **3.0.0** expands RMT Compose into a complete local-first Just Intonation and microtonal studio: a 427-item parametric harmony catalog with backward resolution anchoring, a live Studio Mixer unifying acoustic multisamples and Rust/WASM DSP with offline WAV/stem bounce, bidirectional MIDI/MPE/Scala and DAW interop, Expression Lanes and Command Palette transforms, and an optional zero-free-form-text **`CC0-1.0` Community Hub** (`hub.rmt.world`) with isolated read-only `/?m=<slug>` Sandbox previews. See the [v3 Studio Guide](docs/v3-guide.md) and [Release Notes](docs/release-notes.md) for the full tour (alongside everything introduced in v2).

## Run locally

Use Node 20.19+ on the 20.x line or Node 22.12+ and a browser with WebGL2 and Web Audio.

```sh
npm ci
npm run dev
```

Open the address Vite prints (normally `http://localhost:3000`). From the repository root, `npm run typecheck` checks the app, scripts, Worker, and docs TypeScript projects; `npm test` and `npm run test:v3` run the core, exact-math, audio, interop, and adversarial hub security suites; `npm run build` builds the web app; and `npm run docs:build` builds the VitePress documentation site. For self-hosting or operating the optional Cloudflare Workers + D1 Community Hub, see [worker/README.md](worker/README.md). [Developer setup](docs/developer/contributing/setup.md) · [Build and deployment](docs/developer/contributing/build-and-deploy.md) · [Measured performance and limits](docs/developer/performance.md)

## License

RMT Compose is released under the [MIT License](LICENSE.md), © 2026 Cyril Monkewitz. The samples, font and dependencies have their own [third-party notices](THIRD_PARTY_NOTICES.md).
