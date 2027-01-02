---
title: Building a Module Library
description: How the shipped 87-module library is organised, how to add your own modules with Copy to Modules or uploads, and how to back up the layout.
---

# Building a Module Library

The module bar is the strip of tiles under the top bar. It ships with a catalog, it is
editable, and the fastest way to add to it is to select some notes and press one button.

## What ships

**87 modules in six sections.**

| Section | Modules | What's in it |
|---|---|---|
| **Intervals** | 46 | Every just ratio from 1/1 to the 23rd harmonic, plus six commas |
| **Chords** | 11 | Major, Minor, Dominant 7th, Harmonic 7th, Minor 7th, Major 7th, Diminished, Augmented, Sus4, Base-3 chord, Base-5 chord |
| **Progressions** | 8 | ii–V–I, I–IV–V–I, I–vi–IV–V, V7–I, plus four cadences |
| **Melodies** | 7 | Ode to Joy, Twinkle Twinkle, Frère Jacques, Amazing Grace, Greensleeves, Bach Minuet in G, Scarborough Fair |
| **Scale Systems** | 6 | 12-TET, 19-TET, 31-TET, Bohlen–Pierce, Tesla, Mixed-Base |
| **Custom** | 9 | `canon`, `canon base`, `canon melody`, Bach’s Prelude in C (`bwv846`), Silent Night (`silent night`), a nocturne for cello, viola and harp (`nocturne`), `a grain`, `glass rain kyoto`, and `Prometheus Odyssey` — and where your own modules land |

![The Intervals section begins with 1/1, 9/8, 32/27, 81/64 and 4/3 tiles](/img/module-library-icons.png)

*Read each interval as a fraction. The small line underneath gives its size in cents.*

Tiles are drawn from the module's metadata. An interval shows its ratio as a stacked fraction with a
cents caption (`3 / 2`, `702¢`); a chord shows its name with the colon ratio underneath
(`Major`, `4:5:6`); everything else shows its name. The tile colour is its **family**:

| Family | Colour |
|---|---|
| 3-limit | amber |
| 5-limit | green |
| 7-limit | blue |
| higher (11–23-limit) | violet |
| comma | grey |
| chord | coral |
| progression / cadence | magenta |
| melody | teal |
| scale | cyan |

::: tip Search, don't scroll
Click the **magnifier** at the left of the library toolbar to unfold the search field.
It matches name, **ratio**, **cents**, **family** and **tags** — so
`3/2`, `septimal` and `comma` all work as queries. Matches appear even inside collapsed sections.
Closing the field (magnifier again, `Escape`, or blurring it while empty) always clears the query.
:::

## Getting your work into the library

### Copy a selection to Modules

1. Hold **Shift** and drag from any point on the canvas, including a note. Cross note bodies and the triangle handles of measures you want to include. Shift-click an item to toggle it. On touch, hold still, then drag, or hold the first item and tap the others.
2. Check the counts in the group widget. A mixed selection lists notes and measures separately.
3. Press **Copy to Modules**.

The selection is saved into the **Custom** section with a name such as `Selection (2 notes and 1 measure)` (uniquified with a
trailing number if that name is taken), a toast confirms it, and the Custom section auto-expands if
it was collapsed. The selection stays live — the action is non-destructive.

What you get is a genuinely reusable module, not a snapshot:

- The earliest selected timed item starts at the new module’s time origin. Pitches keep their ratios to the source BaseNote.
- Expressions that reference only notes *inside* the selection are copied **verbatim** (ids
  renumbered). So `[1].t + [1].d` stays `[1].t + [1].d` — internal branching survives.
- Expressions that reached *outside* the selection would dangle, so they are rebuilt against the new
  base as ratios and time-unit offsets: `k * base.f`, `base.t + base.d * k`, `base.d * k`.
- The new BaseNote is a copy of your current one, so `base.f` and `base.d` keep meaning what
  they meant, and pitches survive as **ratios** — which is what lets the copy transpose correctly
  when you drop it on a different note.

Measures keep their flags, offsets, lengths and internal links. Choose **Start** or **End** in the library toolbar, then drag the copy onto a sounding note, the BaseNote or a measure triangle. Start aligns the earliest item with the target start. End aligns it with the end of a note or bar.

Open the copied phrase as its own score to keep the original pitches, or drop it onto a new pitch to transpose it. The [330 Hz octave example](/user-guide/notes/selection#when-a-copy-will-be-opened-on-its-own) shows which pitch to change if you want the copy to follow a different anchor.

Per-note `color` and `instrument` are carried into the copied module too, along with the BaseNote's
instrument — the copy keeps its look and its timbre, not just its pitch, timing and structure.

::: info Copy to Modules is not undoable
It writes to the library, not to your composition — so `Ctrl+Z` will not remove it. To get rid of a
copy, delete its tile (the red **×** on the icon).
:::

### Upload a file

1. **+ menu** → **Save Module**. A file downloads, always named **`module.json`** — which is why you
   have to rename it.
2. Rename it descriptively.
3. Click the dashed **`+` placeholder** at the end of any section. It is an **upload** button, not a
   "new module" button — it opens a file picker (`.json` only).
4. Pick your file. On success: `Module "NAME" uploaded successfully`.

The file is validated on the way in: it must have a `baseNote` object and a `notes` array, at most
500 000 notes, unique integer ids in 0…16777215 (the same ceiling the loader and both expression
parsers enforce), and every expression and colour must pass validation.
A bad file is rejected with `Invalid module: <errors>`.

::: warning Save Module reindexes
The exported file is not a byte-copy of what you were looking at. Everything is renumbered from 1 in
one run: measures first (sorted by start time), then the notes (also sorted by start time), so a
module with three measures hands its first note the id 4. Every `[N]` reference is rewritten to
match. The music is identical; the ids are not.
:::

## Using a module

Drag a tile out of the bar and drop it **on a note, on the BaseNote circle, or on a measure bar**.
The module's notes are grafted in, with every `base.*` reference re-anchored to the drop target and
its internal ids renumbered so nothing collides.

| Drop target | Result |
|---|---|
| A note | Imported and re-rooted onto that note's start and pitch; its durations stay in the workspace's time unit |
| The BaseNote circle | Imported keeping its `base.*` anchors |
| A measure bar | Timing starts at the chosen edge of the bar. Lengths expressed in `base.d` use the workspace time unit. Pitch anchors to the BaseNote. |
| A silence | **Rejected** — *"Cannot drop onto a silence."* |
| Empty background | **Rejected** — *"Drop onto a note or the BaseNote circle to import a module."* |

::: warning You cannot drop a module onto empty workspace
There is no "load it wherever" fallback. A drop that misses a note, the BaseNote or a measure bar
produces an error toast and does nothing. Modules are always imported *onto a target*.
:::

### Drop mode: Start / End

The **Start / End drop-mode buttons** are the two arrow-against-a-bar icons in the library toolbar,
just left of Undo/Redo. They work as a radio pair — exactly one is lit — and a fresh library starts in **End** mode. A saved choice takes precedence.

| Mode | Button | Effect on a note |
|---|---|---|
| **Start** | ⇤ | The module's notes anchor to the target's **start time** |
| **End** | ⇥ | The same, plus `+ [target].d` on the start expressions — the module lands at the target's **end** |

Start stacks (chords). End chains (scales, melodies). The choice is remembered across sessions.

**Dropping on the BaseNote ignores the drop mode entirely.** The End adjustment only applies to a
sounding note or measure.

An import is one undo entry (`Import Module at <id>`), and playback pauses first if it was running.

## Organising the bar

| Action | How |
|---|---|
| Collapse / expand a section | Click its label chip. `▾` = expanded, `▸` = collapsed with a count badge |
| Reorder sections | Drag one label chip onto another |
| Reorder modules | Drag a tile onto another tile — they **swap**, including across sections |
| Move a module to another section | Drag it onto that section's `+` placeholder |
| Delete a module | The red **×** on the tile → *Yes, Remove* |
| Delete a section | The red **×** on its label chip → *Yes, Remove Category* |
| Add a section | **Add Category** → type a name |
| Resize the bar | Drag the small pull-tab hanging below it |

Collapse state, section order and tile order all persist.

::: info Sections are flat
There is one level of section. No nested subcategories. With search matching ratios, families and
tags, this matters much less than it used to.
:::

## Settings that affect the library

Open the Settings panel from the **gear in the top bar**, then the **Library** tab:

| Setting | Default | Range |
|---|---|---|
| **Icon size** | 56 px | 32–96, step 4 |
| **Show cents** | on | — |

Both apply live.

![The Library tab of the Settings panel, with the Icon size slider and the Show cents toggle](/img/settings-library.png)

## Undo and Redo

The library toolbar has its own **Undo** and **Redo** buttons at the right end (`Ctrl+Z` / `Ctrl+Y`).
They are the same history as the "+" menu's buttons — they exist so you can reach history without
leaving the bar. Clicking them does not clear your note selection.

## Backing up

| Action | What it does |
|---|---|
| **Save UI** | Downloads the whole layout as **`ui-state.json`** — sections, order, collapse state, uploads, drop mode |
| **Load UI** | Imports a `ui-state.json`. Every embedded module is re-validated; invalid ones are skipped and reported |
| **Reload Defaults** | Confirms, then wipes your layout and rebuilds from the shipped catalog. Irreversible |

The layout also **autosaves to browser localStorage** (key `ui-state`) — 200 ms after any structural
change, every 30 seconds, and on page unload.

::: warning Clearing browser data wipes your library layout
Built-in modules are stored by reference and come back on their own. **Your uploads and
Copy-to-Modules results are stored only in localStorage** — clearing site data destroys them. Press
**Save UI** and keep the file if they matter.
:::

Good news: on every load, the stored layout is **reconciled against the shipped catalog**. Modules
whose files no longer exist are dropped (no broken tiles), kept built-ins get fresh metadata, and
newly-shipped modules and sections are appended — all without you pressing Reload Defaults. Your
Custom section, your own sections and your uploads are always preserved.

## Designing a module worth reusing

### Anchor to `base`, not to numbers

```
base.f * (5/4)          # transposes when the BaseNote changes
```

```
263 * (5/4)             # frozen; a dead number
```

A module whose pitches are ratios of `base.f` re-roots correctly onto whatever note you drop it on.
A module full of absolute frequencies does not.

### Keep it self-contained

Every `[N]` in a module must name a note **inside that module**. A reference that reaches outside
would dangle the moment the module is imported somewhere else. This is enforced for every shipped
module by `npm test`, and it is what lets a module be dropped onto both a note and the BaseNote.

### Build a real tree, not a flat list

This is the design decision the shipped catalog is built on, and it is worth copying.

In **I – IV – V – I**, the first sounding root takes its pitch from `base.f`. The other voices
in that chord take their pitches from its root. Each later root follows the previous one.
Raise the first root an octave to transpose the whole progression, or raise the IV root
to hear just the last three chords move.

Compare a scale, which the Scale Systems modules build as a chain — each note is the previous note's
frequency times one step:

```
[4].f * 2 ^ (1/12)
```

Lift one note and every note after it follows.

## Adding a module to the shipped catalog

If you are working on RMT Compose itself, the shipped catalog is driven by a single v2 manifest,
**`public/modules/library.json`** — the per-directory `index.json` files are a legacy fallback the
live bar never reads. Put the module file under `public/modules/<section>/`, add an item entry to
the manifest (its `name`, `ratio`, `cents`, `family` and `tags` drive the tile artwork and the
search), and run `npm test` to validate it. The manifest format and full steps are in
[Module Bar](/user-guide/interface/module-bar#adding-a-module-to-the-shipped-catalog).

## Next

- [Exploring Intervals](/tutorials/workflows/intervals) — the 46 intervals in detail
- [Microtonal Experiments](/tutorials/workflows/microtonal-experiments) — building a microtonal collection
- [Module Bar](/user-guide/interface/module-bar) — full interface reference
- [Module Schema](/reference/module-schema) — every field in the file format
