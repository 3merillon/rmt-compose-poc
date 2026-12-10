---
title: Keyboard Shortcuts
description: Every key and modifier RMT Compose v3 responds to — global shortcuts (undo/redo, Library Browser, Studio Mixer, Command Palette), layered Escape handling, and Shift/long-press gestures.
---

# Keyboard Shortcuts

RMT Compose is pointer-first, with a small set of global shortcuts for history and v3 studio panels. Everything else is either scoped to one panel or acts as a pointer modifier.

## Global shortcuts

| Shortcut | Action |
|---|---|
| `Ctrl + Z` / `Cmd + Z` | Undo |
| `Ctrl + Y` / `Cmd + Y` | Redo |
| `Ctrl + Shift + Z` / `Cmd + Shift + Z` | Redo |
| `L` | Toggle the **Library Browser** |
| `M` | Toggle the **Studio Mixer & Bounce** window |
| `Ctrl + K` / `Cmd + K` | Open the **Transforms & Command Palette** |

All of them are ignored while focus is on an input (including a slider), a textarea, a select element, or editable content — so typing an expression into the note widget never triggers them.

The module bar's toolbar carries **Undo (`Ctrl+Z`)** / **Redo (`Ctrl+Y`)** buttons, as does the "+" menu. All of them drive one shared history.

## Escape

`Escape` closes whichever floating layer is currently on top without dismissing panels underneath:

| Topmost layer | What Escape does |
|---|---|
| An active **dialog modal** (Studio Mixer, Publish to Community, Report module, MIDI import wizard, Export bridge, or confirmation) | Closes or cancels only that topmost dialog, leaving the Library Browser open behind it if present. |
| **Library Browser** (with no modal stacked above it) | Closes the Library Browser drawer. |
| Focus inside the **Settings panel** | Closes the panel from a panel button. In a text, number or select field it blurs the field. Use the panel’s **×** to close it after focus leaves the panel. |
| Focus inside the **group widget** | Clears the multi-note selection. The same as its **×** (*Clear selection*). |
| Active **anchor pick** or **module tile drag** | Cancels picking or dragging cleanly without mutating the score. |
| Focus in the **module-bar search field** | Closes the search field. |

There is no global "Escape to deselect". To clear a selection, click empty canvas or use the group widget's **×**.

## Modifiers and gestures

Shift is load-bearing in three places. On touch, a **long-press — 500 ms with the finger held still, within about 8 px** — is the stand-in for Shift.

| Mouse / trackpad | Touch | Result |
|---|---|---|
| **Shift + drag** from background, a note or a triangle | **Hold still**, then drag from any of those targets | Add intersecting note bodies and measure triangles to the group |
| **Shift + click** a note or triangle | **Hold** the first item, lift, then **tap** items | Toggle a note or measure in or out of the group |
| **Shift + click** the Play button | **Long-press** the Play button | Toggle [loop playback](/user-guide/interface/top-bar#loop-playback) |
| `Ctrl`/`Cmd` **+ wheel** over the canvas | Two-finger pinch | Zoom the camera. The browser's page-zoom is suppressed app-wide, so `Ctrl` + wheel never resizes the page. Over the top bar or a panel it does nothing at all. |

A hold on an item toggles it before a subsequent marquee drag. Before the half-second threshold, moving more than about 8 px, putting a second finger down, or lifting early all cancel it, so panning, pinch-zoom and ordinary note drags are untouched.

See [Multi-Note Selection](/user-guide/notes/selection) for what you can do with a group once you have one.

Inside the group widget, **Enter** in the ratio field scales the selected property. **Enter** in the colour field applies the colour.

## Native browser behaviour

These are not app shortcuts, but they are real and worth knowing:

- `Space` or `Enter` on a **focused button** clicks it, as on any web page. If the Play button happens to have focus, `Space` plays or pauses. There is no global `Space` binding — click elsewhere and it stops working.
- `Shift + Space` on a focused Play button does **not** toggle loop mode. The app deliberately rejects that one.

## Shortcuts that do not exist

Do not go looking for these — none of them are implemented:

`Space` (play/pause), `Escape` (global deselect), `Delete` / `Backspace` (delete a note), `Ctrl + S` (save), `Ctrl + O` (open), arrow keys, copy/paste, zoom shortcuts.

There is also **no double-click gesture** anywhere in the app, and **no right-click context menu**. Repeated single clicks on the same spot do [stack cycling](/user-guide/interface/workspace#overlapping-notes-click-again), which is a different thing.

## History

| | |
|---|---|
| **Depth** | Up to 50 states. Small edits share the rest of the score, so you can undo a series of changes even in a large piece. Edits that replace many notes can exhaust the history budget sooner. |
| **Tracked** | Note creation, deletion, moves, resizes, transposes, expression edits, group moves and deletes, module loads, Reset Default Module. |
| **Not tracked** | Camera (pan/zoom), playback position, the lock, playhead tracking, loop mode, and the **module library**. |

The redo stack is cleared as soon as you make a new change after undoing.

::: warning
The undo/redo buttons in the module bar's toolbar drive the **note** history, not the library's. They will not restore a category you deleted from the library, or undo a module you dragged into it.
:::

History lives in memory. It is gone when you close the tab — the module itself is restored from browser storage, but its history is not.

## Next

- [Multi-Note Selection](/user-guide/notes/selection) — what the Shift gestures are for
- [Mobile](/user-guide/interface/mobile) — the long-press gesture set in context
- [Top Bar](/user-guide/interface/top-bar) — the buttons behind Undo, Redo and loop playback
