import Fraction from 'fraction.js';
import { Module } from './module.ts';
import { Note } from './note.ts';
import { InstrumentManager, SynthInstrument } from './instruments/instrument-manager.ts';
import * as SynthInstrumentsModule from './instruments/synth-instruments.ts';
import * as SampleInstrumentsModule from './instruments/sample-instruments.ts';
import { initStackClick } from './stack-click.ts';
import { initViewport } from './utils/viewport.ts';
import { initNumberSteppers } from './ui/number-stepper.ts';
import { eventBus } from './utils/event-bus.ts';
import { modals } from './modals/index.ts';
import { audioEngine } from './player/audio-engine.ts';
import './store/history.ts';


 // Globals are exposed via registerGlobals below to centralize window.* writes

// Synchronously enforce `noindex, nofollow, noarchive` before `DOMContentLoaded`
// whenever booting from a `/?m=<slug>` community share link so search crawlers
// never observe `index, follow` while lazy v3 chunks are loading.
try {
  if (typeof window !== 'undefined' && typeof document !== 'undefined' && new URLSearchParams(window.location.search).has('m')) {
    let robotsMeta = document.head?.querySelector<HTMLMetaElement>('meta[name="robots"]');
    if (!robotsMeta && document.head) {
      robotsMeta = document.createElement('meta');
      robotsMeta.setAttribute('name', 'robots');
      document.head.appendChild(robotsMeta);
    }
    robotsMeta?.setAttribute('content', 'noindex, nofollow, noarchive');
  }
} catch {}

// Desktop-app feel: ctrl/⌘ + wheel must NEVER page-zoom the app.
//
// Reaching for a modifier to zoom is a common reflex, and having the browser page-zoom
// the whole document on that reflex breaks the illusion that this is an application
// rather than a web page. Over the workspace, the camera turns ctrl+wheel into the SAME
// app zoom as a plain wheel (see camera-controller); over the UI chrome — top bar, module
// library, any panel — it does nothing at all.
//
// Capture phase at module scope, so it is live before the first frame and beats every
// other wheel listener. preventDefault() here does NOT stop propagation, so the camera
// still receives the event and zooms. It fires only for a MODIFIED wheel, so ordinary
// scrolling (the module library, widget bodies) is untouched. `passive: false` is
// mandatory: wheel listeners default to passive, where preventDefault is silently ignored.
try {
  window.addEventListener('wheel', (e) => {
    if (e.ctrlKey || e.metaKey) e.preventDefault();
  }, { passive: false, capture: true });
} catch {}

// Publish --app-width / --app-height before anything lays out. Not inside initApp():
// that awaits the menu's import, and the chrome would spend those frames sized against
// the wrong viewport.
try { initViewport(); } catch (e) {}
// Every number field gets the app's own up/down arrows (the native ones cannot be styled).
try { initNumberSteppers(); } catch (e) {}

// Create the SynthInstruments object with all instrument classes
const SynthInstruments = {
    SineInstrument: SynthInstrumentsModule.SineInstrument,
    SquareInstrument: SynthInstrumentsModule.SquareInstrument,
    SawtoothInstrument: SynthInstrumentsModule.SawtoothInstrument,
    TriangleInstrument: SynthInstrumentsModule.TriangleInstrument,
    OrganInstrument: SynthInstrumentsModule.OrganInstrument,
    VibraphoneInstrument: SynthInstrumentsModule.VibraphoneInstrument,
    FMEPianoInstrument: SynthInstrumentsModule.FMEPianoInstrument,
    HarmoniumInstrument: SynthInstrumentsModule.HarmoniumInstrument,
    SoftHarmoniumInstrument: SynthInstrumentsModule.SoftHarmoniumInstrument
};

// Create the SampleInstruments object
const SampleInstruments = {
    PianoInstrument: SampleInstrumentsModule.PianoInstrument,
    ViolinInstrument: SampleInstrumentsModule.ViolinInstrument
};


// Register built-in instruments in the shared audio engine
try {
    audioEngine.registerInstruments(SynthInstruments, SampleInstruments);
} catch (e) {
    console.error('Failed to register instruments in audioEngine', e);
}

// Register the player's DOMContentLoaded handler before documents finish loading.
import './player.ts';

async function initApp() {
    // Initialize stack click functionality
    initStackClick();

    // Initialize ES module modals (and keep window.modals for legacy callers)
    try {
        modals.init();
    } catch (e) {
        console.error('Failed to initialize modals', e);
    }

    // Load and initialize menu bar via dynamic import (ensures globals are set first)
    try {
        const { initMenuBar } = await import('./menu/index.ts');
        if (typeof initMenuBar === 'function') {
            initMenuBar();
        }
    } catch (e) {
        console.error('Failed to load or initialize ./menu/index.ts', e);
    }

    // Settings system: initialize the store (loads persisted settings) and wire the
    // top-bar gear. The old "Settings…" entry in the + menu is gone — the gear is
    // always visible, so the menu entry was a second door to the same room.
    try {
        const { settingsStore } = await import('./settings/settings-store.ts');
        const { toggleSettingsPanel } = await import('./settings/settings-panel.ts');
        // Touch the store so it loads + emits 'settings:loaded' early.
        settingsStore.getAll();

        // Top-bar gear: opens the panel, and a second click closes it again.
        const gearBtn = document.getElementById('settingsGearBtn');
        if (gearBtn) {
            gearBtn.addEventListener('click', () => toggleSettingsPanel());
            // Track the panel's REAL state, so the gear also un-lights when the
            // panel is closed from its own × or with Escape.
            eventBus.on('settings:panelToggled', ({ open }: { open: boolean }) => {
                gearBtn.classList.toggle('open', !!open);
                gearBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
            });
        }
    } catch (e) {
        console.error('Failed to initialize settings', e);
    }

    // Perf harness (dev tool): only loaded with ?perf=1 in the URL
    try {
        if (import.meta.env.DEV && new URLSearchParams(location.search).has('perf')) {
            await import('./dev/perf-harness.ts');
        }
    } catch (e) {
        console.warn('perf harness failed to load', e);
    }

    // RMT Compose v3 modules (Library Browser, pinned bar, editing/mobile tools, DSP mixer, interop, hub)
    try {
        const { initV3Features } = await import('./v3-bootstrap.ts');
        initV3Features();
    } catch (e) {
        console.error('Failed to initialize v3 features', e);
    }
    
    // Player is imported at top-level to ensure its DOMContentLoaded handler is registered before firing.

}

// Start the app when DOM is ready
if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initApp);
} else {
    initApp();
}

export { Module, Note, InstrumentManager, Fraction };