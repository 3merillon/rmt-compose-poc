import { eventBus } from '../utils/event-bus.ts';
import { escapeHtml, validateColorInput } from '../utils/html-escape.ts';
import { validateExpressionSyntax } from '../utils/safe-expression-validator.ts';
import { renderModuleIcon } from './icon-factory.ts';
import { settingsStore } from '../settings/settings-store.ts';
import { pointerOf } from '../utils/draggable-widget.ts';
import { viewportHeight } from '../utils/viewport.ts';
import { history } from '../store/history.ts';
import { EXPRESSION_VARS } from '../note.ts';
import { MAX_NOTE_ID } from '../binary-note.ts';
import { MAX_MODULE_NOTES } from '../limits.ts';
import { isLibraryManifest, type LibraryManifest, type LibraryItem, type LibrarySection } from '../library/manifest.ts';
import { isInputScore, isRecord, type InputScore } from '../model-types.ts';
import type { AppEvents } from '../utils/event-bus.ts';

import { normalizeDropMode, type DropMode, type BackwardPitchAnchor, isBackwardDropMode } from '../module-placement.ts';
import { isForbiddenObjectKey, isSafeRelativeAssetPath } from '../audio/mix-sanitize.ts';
import { inspectJsonSafety } from '../library/remote-client.ts';
type ModuleData = InputScore & { filename?: string };
type ModuleMeta = Partial<LibraryItem>;
export interface LibraryTile extends HTMLDivElement {
    moduleMeta?: ModuleMeta;
    moduleData?: ModuleData;
    _suppressClickUntil?: number;
}
interface StoredModule {
    name: string;
    filename?: string;
    file?: string | null;
    meta?: ModuleMeta | null;
    moduleData?: unknown;
    data?: unknown;
    isUploaded?: boolean;
    loadFailed?: boolean;
    hasData?: boolean;
    originalCategory?: string | null;
    currentCategory?: string;
}
interface StoredCategory { name: string; label?: string; collapsed?: boolean; modules?: StoredModule[] }
interface LibraryLayout {
    categories: StoredCategory[];
    libraryVersion?: number;
    dropMode?: DropMode | 'end';
    backwardPitchAnchor?: BackwardPitchAnchor;
    timestamp?: number;
    exportedAt?: string;
    version?: string;
}
interface SectionState {
    id: string; label: string; collapsed: boolean;
    modules: ReturnType<typeof normalizeModule>[];
}

// Recognize factory scores embedded in older UI exports. A user's edits can
// have the same path and name, so replace only a byte-equivalent factory score.
const releasedTileFingerprints = new Map([
    ['progressions/V7-I.json', ['1119:a1b5da86faba65f2e1752ae49bc5133f']],
    ['progressions/ii-V-I.json', ['1556:4a8527430960c0a2729415a8ed4022d0']],
    ['progressions/I-IV-V-I.json', ['1842:48d6edfa2d40f10a40d645fe7a3eaaaf']],
    ['progressions/I-vi-IV-V.json', ['1735:2390e22fe105138b7032622d9f6711a6']],
    ['progressions/authentic-cadence.json', ['1011:f0f607b07519a9b620a53419c8434d91']],
    ['progressions/plagal-cadence.json', ['1011:725b58ab665949cd4c4ed33c7b10b42f']],
    ['progressions/deceptive-cadence.json', ['913:c04382828b0e268b6f7990016471b902']],
    ['progressions/half-cadence.json', ['895:ba4655b50845aeb3cdfe07a31b8ef8ff']],
    ['custom/canon.json', ['19583:3e970100eb714ab482b5d2a2844ff860', '19017:eb7b7fa0a4578329694b22e67bec09c3']],
    ['custom/bwv846.json', ['88515:53e2c0a1c01e342bba937582c8dbd357']],
    ['custom/silent night.json', ['13559:e9a66464158480d11862024d031fc6e1']],
]);

function scoreText(score: ModuleData) {
    // The tile adds filename for drag-and-drop. Every other score field,
    // including IDs, colors, expressions and array order, belongs to the user.
    const { filename, ...content } = score;
    return JSON.stringify(content, (_key, value: unknown) => isRecord(value)
        ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
        : value);
}

// FNV-1a 128 over UTF-8 also works on the plain-HTTP Wi-Fi dev server.
function matchesReleasedTile(json: string, fingerprint: string) {
    const bytes = new TextEncoder().encode(json);
    if (!fingerprint.startsWith(bytes.length + ':')) return false;
    let hash = 0x6c62272e07bb014262b821756295c58dn;
    for (const byte of bytes) hash = BigInt.asUintN(128, (hash ^ BigInt(byte)) * 0x1000000000000000000013bn);
    return bytes.length + ':' + hash.toString(16) === fingerprint;
}

function isStoredModule(value: unknown): value is StoredModule {
    if (!isRecord(value) || typeof value.name !== 'string') return false;
    const meta = value.meta;
    if (meta != null && (!isRecord(meta)
        || !['name', 'file', 'ratio', 'family'].every(key => meta[key] === undefined || typeof meta[key] === 'string')
        || !(meta.cents === undefined || typeof meta.cents === 'number')
        || !(meta.tags === undefined || (Array.isArray(meta.tags) && meta.tags.every(tag => typeof tag === 'string'))))) return false;
    return ['filename', 'file', 'originalCategory', 'currentCategory'].every(key => value[key] == null || typeof value[key] === 'string')
        && ['isUploaded', 'hasData', 'loadFailed'].every(key => value[key] === undefined || typeof value[key] === 'boolean');
}

export function isLibraryLayout(value: unknown): value is LibraryLayout {
    return isRecord(value) && Array.isArray(value.categories)
        && value.categories.every((cat: unknown) => isRecord(cat) && typeof cat.name === 'string'
            && (cat.label === undefined || typeof cat.label === 'string')
            && (cat.collapsed === undefined || typeof cat.collapsed === 'boolean')
            && (cat.modules === undefined || (Array.isArray(cat.modules) && cat.modules.every(isStoredModule))));
}

function normalizeModule(m: StoredModule) {
    const embedded = m.moduleData || m.data;
    const moduleData: ModuleData | null = isInputScore(embedded) ? embedded : null;
    return {
        name: m.name,
        filename: m.filename || ((m.name || 'module') + '.json'),
        file: m.file || null,
        meta: m.meta || null,
        moduleData,
        isUploaded: !!m.isUploaded,
        loadFailed: !!m.loadFailed,
        originalCategory: m.originalCategory || null
    };
}


// JSON keys of the old time model (tempo, beats per measure, measure length)
const RETIRED_TIME_KEYS = ['tempo', 'beatsPerMeasure', 'measureLength'];

const menuAPI = (function() {
    const domCache = {
        secondTopBar: document.querySelector<HTMLElement>('.second-top-bar')!,
        iconsWrapper: document.querySelector<HTMLElement>('.icons-wrapper')!,
        iconsContainer: document.querySelector<HTMLElement>('.icons-container')!,
        pullTab: document.querySelector<HTMLElement>('.pull-tab')!,
        topBar: document.querySelector<HTMLElement>('.top-bar')!
    };

    const PULL_TAB_HEIGHT = 16, TOP_BAR_HEIGHT = 50, SAFETY_MARGIN = 10;
    let isDragging = false, startY: number, startHeight: number;
    let categoryContainers: HTMLElement[] = [];
    let draggedElement: HTMLElement | null = null, draggedElementType: 'module' | 'category' | null = null, draggedElementCategory: string | null = null;
    let activeDragModuleData: ModuleData | null = null;
    let maxMenuBarHeight = 0, hasAppliedDefaultHeight = false, userHasResizedBar = false, targetFitHeight: number | null = null;

    // Module drop mode split conceptually into direction (before vs after) × edge snap.
    const defaultModuleDropMode: DropMode = 'after';
    let moduleDropMode: DropMode = defaultModuleDropMode;
    let lastBackwardMode: 'before' | 'land-on' = 'before';
    let lastForwardMode: 'start' | 'after' = 'after';
    let backwardPitchAnchor: BackwardPitchAnchor = 'resolve';

    // === Manifest v2 support (Phase 6.1) ===
    // The library is described by a single top-level manifest,
    // public/modules/library.json = { version:2, sections:[{id,label,items:[...]}] }.
    // Each item = { file, name, ratio?, cents?, family?, tags?, icon? }.
    // Loaders branch on the manifest: v2 object -> section-driven; missing/legacy
    // array -> the old per-category index.json path (kept as a fallback).
    const LIBRARY_VERSION = 2;
    // Built-in section ids the app ships. Used by the ui-state migration to
    // decide what to rebuild (built-ins) vs. preserve (user 'custom' + uploads).
    const BUILTIN_SECTION_IDS = ['intervals', 'chords', 'progressions', 'melodies', 'scale-systems', 'custom'];
    let libraryManifest: LibraryManifest | null = null; // cached parsed library.json (v2), or null if legacy/absent

    // Fetch + validate the top-level v2 manifest.
    // Returns the manifest object, or null when absent/legacy so callers fall back.
    async function loadLibraryManifest() {
        if (libraryManifest) return libraryManifest;
        try {
            // no-store: the manifest is the library index and changes as content is
            // added/removed; a stale HTTP-cached copy would strand users on an old
            // layout that references deleted module files (404s).
            const res = await fetch('modules/library.json', { cache: 'no-store' });
            if (!res.ok) return null;
            const json: unknown = await res.json();
            if (isLibraryManifest(json)) {
                libraryManifest = json;
                return json;
            }
        } catch (e) {}
        return null;
    }

    // Encode each path segment of a manifest-relative module path (handles spaces) after safety check.
    function encodeModulePath(path: string) {
        const trimmed = String(path).trim();
        if (!isSafeRelativeAssetPath(trimmed)) {
            throw new Error('Unsafe module path: ' + path);
        }
        return trimmed.split('/').map(encodeURIComponent).join('/');
    }

    // Fetch a module file by its manifest-relative path (e.g. "intervals/5th.json"),
    // with a spaces->underscores fallback (mirrors the legacy per-file fetch).
    async function fetchModuleFile(file: string) {
        if (!isSafeRelativeAssetPath(file)) {
            throw new Error('Unsafe module path: ' + file);
        }
        const trimmed = file.trim();
        const options: RequestInit | undefined = releasedTileFingerprints.has(trimmed) ? { cache: 'no-cache' } : undefined;
        let res = await fetch('modules/' + encodeModulePath(trimmed), options);
        if (!res.ok) {
            const altPath = trimmed.split('/').map(s => s.replace(/\s+/g, '_')).join('/');
            const alt = 'modules/' + encodeModulePath(altPath);
            res = await fetch(alt, options);
        }
        if (!res.ok) throw new Error('Network response not ok for ' + file);
        return res.json();
    }

    // === Icon sizing (Phase 6.2 / 6.5) ===
    function getIconSizePx() {
        try { const v = settingsStore.get('library.iconSizePx'); if (typeof v === 'number' && v > 0) return v; } catch (e) {}
        return 56;
    }
    function getShowCents() {
        try { const v = settingsStore.get('library.showCents'); if (typeof v === 'boolean') return v; } catch (e) {}
        return true;
    }
    // Place the delete × with its centre on the centre of the corner arc (radius r in
    // from each edge), so a larger icon — which has a larger radius — pushes it inward
    // rather than letting the rounded corner clip it. Box and glyph scale with the icon;
    // everything else about the button lives in CSS.
    function styleDeleteButton(btn: HTMLElement | null, size = getIconSizePx()) {
        if (!btn) return;
        const radius = Math.round(size * 0.14);
        const box = Math.max(14, Math.min(20, Math.round(size * 0.25)));
        const offset = Math.max(1, radius - Math.round(box / 2));
        Object.assign(btn.style, {
            width: box + 'px', height: box + 'px', fontSize: box + 'px',
            top: offset + 'px', right: offset + 'px'
        });
    }

    // Size a section label so it matches the module icons around it: same height,
    // same corner-radius treatment, with the type and padding scaled to follow.
    // Called on creation and again from applyIconSizeToAll() when the setting changes.
    function styleLabelIcon(labelIcon: HTMLElement, size = getIconSizePx()) {
        const fontSize = Math.max(11, Math.min(18, Math.round(size * 0.28)));
        Object.assign(labelIcon.style, {
            height: size + 'px',
            borderRadius: Math.round(size * 0.14) + 'px',
            padding: '0 ' + Math.max(6, Math.round(size * 0.16)) + 'px',
            fontSize: fontSize + 'px'
        });
        const chevron = labelIcon.querySelector<HTMLElement>('.category-collapse-chevron');
        if (chevron) {
            const chevSize = Math.max(8, Math.round(fontSize * 0.68));
            Object.assign(chevron.style, {
                fontSize: chevSize + 'px',
                width: (chevSize + 2) + 'px',
                marginRight: Math.max(4, Math.round(fontSize * 0.35)) + 'px'
            });
        }
        styleDeleteButton(labelIcon.querySelector<HTMLButtonElement>('.category-delete-btn'), size);
    }

    // Live-apply icon size + cents visibility to every rendered icon/placeholder/label.
    function applyIconSizeToAll() {
        const size = getIconSizePx();
        const showCents = getShowCents();
        const radius = Math.round(size * 0.14);
        document.querySelectorAll<LibraryTile>('.icons-container .icon').forEach(icon => {
            icon.style.width = size + 'px';
            icon.style.height = size + 'px';
            if (icon.classList.contains('empty-placeholder')) return;
            icon.style.borderRadius = radius + 'px';
            styleDeleteButton(icon.querySelector<HTMLButtonElement>(':scope > .module-delete-btn'), size);
            const tc = icon.querySelector<HTMLElement>(':scope > div');
            if (tc && icon.moduleMeta) {
                renderModuleIcon(tc, icon.moduleMeta, size, { showCents, name: icon.getAttribute('data-name') ?? undefined });
            }
        });
        // Labels are not .icon elements (icon-only selectors deliberately exclude
        // them), so they need their own pass to track the setting.
        document.querySelectorAll<HTMLElement>('.icons-container .category-label').forEach(label => styleLabelIcon(label, size));
        try { updateMaxHeight(); } catch (e) {}
    }

    // The module count shown on a collapsed section chip, via `content: attr(data-count)`.
    // Written as an attribute (not text) so it never lands inside .category-label-text,
    // which drag/reorder and saveUIState read, and so it can't retrigger the
    // childList MutationObserver that autosaves.
    function refreshSectionCounts() {
        categoryContainers.forEach(section => {
            if (!section) return;
            const label = section.querySelector<HTMLElement>(':scope > .category-label');
            if (!label) return;
            const count = String(section.querySelectorAll<LibraryTile>(':scope > .icon:not(.empty-placeholder)').length);
            if (label.getAttribute('data-count') !== count) label.setAttribute('data-count', count);
        });
    }

    // === Collapsible sections (Phase 6.5) ===
    // Collapse hides a section's module icons + trailing placeholder (via a CSS
    // class), leaving just the label chip. The chip stops being a full-width row
    // (.library-section drops to `flex: 0 0 auto`), and updateSectionFlow() drops
    // the row-break between consecutive chips so they pack onto shared rows.
    // Height re-fits through the same path as wrap/unwrap so the pull-tab stays
    // consistent on desktop and mobile.
    function setSectionCollapsed(container: HTMLElement, collapsed: boolean) {
        if (!container) return;
        container.setAttribute('data-collapsed', collapsed ? 'true' : 'false');
        container.classList.toggle('section-collapsed', !!collapsed);
        const chevron = container.querySelector<HTMLElement>('.category-label .category-collapse-chevron');
        if (chevron) chevron.textContent = collapsed ? '▸' : '▾';
        refreshSectionCounts();
        updateSectionFlow();
        // Reclaim space when collapsing (shrink-only, same path as wrap/unwrap).
        try { adjustHeightToContent(); } catch (e) {}
    }

    // An expanded section is a full-width flex item, so it always starts its own row;
    // the dotted separator between sections is likewise full-width. This pass decides
    // which separators are still wanted:
    //   - between two collapsed chips: none, so the chips share a row;
    //   - around a section hidden by search: none, so filtering leaves no blank rows
    //     or orphan dividers;
    //   - otherwise exactly one divider per visible section boundary.
    // Reads only classes and writes only classes, so it is safe to call from the
    // childList MutationObserver that autosaves.
    function updateSectionFlow() {
        const container = domCache.iconsContainer;
        if (!container) return;
        const has = (el: Element, cls: string) => !!el.classList && el.classList.contains(cls);

        let owner: Element | null = null;   // last visible section seen
        let run: Element[] = [];       // separators since that section

        // Keep the last divider of the run, unless the run sits between two chips
        // (they share a row) or has no visible section above it.
        const flush = (next: Element | null) => {
            const packed = owner && next && has(owner, 'section-collapsed') && has(next, 'section-collapsed');
            const keep = (owner && !packed) ? run[run.length - 1] : null;
            for (const el of run) el.classList.toggle('library-hidden', el !== keep);
            run = [];
        };

        for (const el of Array.from(container.children)) {
            if (has(el, 'library-section')) {
                if (has(el, 'library-hidden')) continue; // its dividers fold into the current run
                flush(el);
                owner = el;
            } else if (has(el, 'separator')) {
                run.push(el);
            }
        }
        flush(null); // trailing run: keeps the divider above the action buttons
    }

    // === Library search (Phase 6.5) ===
    let currentSearchQuery = '';
    let heightBeforeSearch: number | null = null;

    function moduleMatchesQuery(icon: LibraryTile, q: string) {
        const parts = [];
        const dn = icon.getAttribute('data-name');
        if (dn) parts.push(dn);
        const nameEl = icon.querySelector('div');
        if (nameEl && nameEl.textContent) parts.push(nameEl.textContent);
        const meta = icon.moduleMeta;
        if (meta) {
            if (meta.ratio) parts.push(String(meta.ratio));
            if (meta.family) parts.push(String(meta.family));
            if (meta.cents != null) parts.push(String(meta.cents));
            if (Array.isArray(meta.tags)) parts.push(meta.tags.join(' '));
            if (meta.file) parts.push(meta.file);
        } else {
            const fn = icon.getAttribute('data-filename');
            if (fn) parts.push(fn);
        }
        return parts.join(' ').toLowerCase().includes(q);
    }

    // Filter visible modules by name/ratio/tags/family. While searching, matching
    // modules are shown even inside collapsed sections; empty sections are hidden.
    // Visibility is toggled with the .library-hidden class only — never with inline
    // style.display, which would wipe the .library-section display and drop each
    // section back to `display: block` (one icon per row).
    function applyModuleSearch(query: string) {
        const wasSearching = currentSearchQuery.trim().length > 0;
        currentSearchQuery = query || '';
        const q = currentSearchQuery.trim().toLowerCase();
        const searching = q.length > 0;
        // Filtering shrinks the content, and the ResizeObserver shrinks the bar to
        // match — but the bar never auto-grows, so without this the bar would stay
        // stranded at the results' height once the search is cleared. Remember the
        // height the search started from and hand it back when it ends.
        if (searching && !wasSearching) {
            heightBeforeSearch = parseInt(window.getComputedStyle(domCache.secondTopBar).height, 10) || null;
        }
        categoryContainers.forEach(section => {
            if (!section) return;
            const icons = Array.from(section.querySelectorAll<LibraryTile>(':scope > .icon:not(.empty-placeholder):not(.category-label)'));
            const placeholder = section.querySelector<HTMLElement>(':scope > .empty-placeholder');
            let anyMatch = false;
            icons.forEach(icon => {
                const show = !searching || moduleMatchesQuery(icon, q);
                icon.classList.toggle('library-hidden', !show);
                if (show) anyMatch = true;
            });
            if (placeholder) placeholder.classList.toggle('library-hidden', searching);
            if (searching) {
                section.classList.remove('section-collapsed'); // reveal matches regardless of collapse
                section.classList.toggle('library-hidden', !anyMatch);
            } else {
                section.classList.remove('library-hidden');
                // Restore the collapsed state the search temporarily revealed.
                section.classList.toggle('section-collapsed', section.getAttribute('data-collapsed') === 'true');
            }
        });
        refreshSectionCounts();
        updateSectionFlow();
        try { eventBus.emit('library:searchChanged', { query: currentSearchQuery }); } catch {}
        if (!searching && wasSearching && heightBeforeSearch != null) {
            // Never above the fit height or the max — this restores, it doesn't grow.
            const restored = Math.min(maxMenuBarHeight, getContentFitHeight(), heightBeforeSearch);
            domCache.secondTopBar.style.height = Math.max(0, restored) + 'px';
            heightBeforeSearch = null;
        }
    }

    // === Toolbar (search + history) ===
    // 24x24, stroke-only, currentColor — the idiom the gear and docs icons in index.html
    // already use, so a button colours its glyph just by setting `color`.
    function toolIconSVG(paths: string) {
        return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"
                     stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${paths}</svg>`;
    }
    const ICON_SEARCH = '<circle cx="10.5" cy="10.5" r="6.5"/><path d="M15.6 15.6 21 21"/>';
    const ICON_UNDO = '<path d="M4 9h10a5.5 5.5 0 0 1 0 11h-3"/><path d="M8 5 4 9l4 4"/>';
    const ICON_REDO = '<path d="M20 9H10a5.5 5.5 0 0 0 0 11h3"/><path d="m16 5 4 4-4 4"/>';
    // Arrow-to-bar (⇤ / ⇥): the bar is the target note's edge, the arrow is the module
    // being pushed against it.
    const ICON_LIBRARY = '<rect x="3" y="4" width="4" height="16" rx="1"/><rect x="10" y="4" width="4" height="16" rx="1"/><path d="m17 5 4 14"/>';
    // Two-tone miniature timeline glyphs: filled pill = dropped module, hollow outline = target note.
    const ICON_DIR_BEFORE = '<rect x="2" y="8" width="9" height="8" rx="2" fill="currentColor" stroke="none"/><rect x="14" y="8" width="8" height="8" rx="2" stroke-width="1.8" opacity="0.65"/>';
    const ICON_DIR_AFTER = '<rect x="2" y="8" width="8" height="8" rx="2" stroke-width="1.8" opacity="0.65"/><rect x="13" y="8" width="9" height="8" rx="2" fill="currentColor" stroke="none"/>';
    const ICON_SNAP_BEFORE_EDGE = '<rect x="2" y="7" width="9" height="10" rx="2" fill="currentColor" stroke="none"/><path d="M13 4v16" stroke-width="1.6" stroke-dasharray="2 2" opacity="0.75"/><rect x="15" y="7" width="7" height="10" rx="2" stroke-width="1.6" opacity="0.6"/>';
    const ICON_SNAP_BEFORE_LAND = '<rect x="2" y="5.5" width="12" height="6" rx="1.5" fill="currentColor" stroke="none"/><rect x="10" y="12.5" width="11" height="6" rx="1.5" stroke-width="1.7" opacity="0.75"/><path d="M10 3.5v17" stroke-width="1.4" opacity="0.6"/>';
    const ICON_SNAP_AFTER_START = '<path d="M5 3.5v17" stroke-width="1.4" opacity="0.6"/><rect x="5" y="5.5" width="13" height="6" rx="1.5" fill="currentColor" stroke="none"/><rect x="5" y="12.5" width="11" height="6" rx="1.5" stroke-width="1.7" opacity="0.75"/>';
    const ICON_SNAP_AFTER_END = '<rect x="2" y="7" width="7" height="10" rx="2" stroke-width="1.6" opacity="0.6"/><path d="M11 4v16" stroke-width="1.6" stroke-dasharray="2 2" opacity="0.75"/><rect x="13" y="7" width="9" height="10" rx="2" fill="currentColor" stroke="none"/>';
    const ICON_PITCH_LOCK = '<path d="M9 18V6l10-2v12"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="16.5" cy="16" r="2.5"/>';
    const ICON_COMMIT = '<path d="M5 12.5 10 17.5 19 7"/>';

    function createToolButton(cls: string, label: string, iconPaths: string) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'library-tool-btn ' + cls;
        btn.title = label;
        btn.setAttribute('aria-label', label);
        btn.innerHTML = toolIconSVG(iconPaths);
        return btn;
    }

    function getToolbar() {
        return domCache.secondTopBar ? domCache.secondTopBar.querySelector<HTMLElement>('.library-toolbar') : null;
    }

    let searchOpen = false;

    // Open/close the search field. Closing ALWAYS clears the query: a filter still applied
    // behind a folded-away field is a library that is silently missing modules, with
    // nothing on screen to say why. Clearing is also what hands the bar back the height
    // the search shrank it to (applyModuleSearch's heightBeforeSearch).
    function setSearchOpen(open: boolean, { focus = true } = {}) {
        const row = getToolbar();
        if (!row) return;
        const input = row.querySelector<HTMLInputElement>('.library-search-input');
        const toggle = row.querySelector<HTMLButtonElement>('.library-search-toggle');
        searchOpen = !!open;
        row.classList.toggle('search-open', searchOpen);
        if (toggle) toggle.setAttribute('aria-expanded', searchOpen ? 'true' : 'false');
        if (!input) return;
        // Collapsed it is 0-wide and unpaintable, so keep it out of the tab order too —
        // otherwise Tab lands on a field nobody can see.
        input.tabIndex = searchOpen ? 0 : -1;
        if (searchOpen) {
            if (focus) input.focus();
            return;
        }
        const hadFocus = document.activeElement === input;
        input.value = '';
        if (currentSearchQuery) applyModuleSearch('');
        // Hand focus back to the magnifier rather than dropping it on <body>: the field the
        // user was in is gone, and Enter has to be able to bring it back. (Only if the field
        // actually held focus — a programmatic close must not steal it from elsewhere.)
        if (hadFocus) {
            if (toggle) toggle.focus();
            else input.blur();
        }
    }

    // The toolbar is bar chrome, not library content: it lives in .library-body above
    // .icons-wrapper, so it survives a library rebuild (which wipes .icons-container) and
    // does not scroll with the icons.
    //
    // Left: a magnifier that unfolds the search field — collapsed by default, because a
    // permanently-open field sat there costing a module row's worth of width to show a
    // control most sessions never touch. Right: the drop-mode pair (start/end — where a
    // dropped module lands relative to the target note; it used to hide at the bottom of
    // the library, a long scroll from the notes being edited), then undo/redo, which is
    // the whole point of putting them here — history without opening the "+" menu, for
    // anyone not using Ctrl+Z. Undo/redo emit the same eventBus events the menu's
    // Undo/Redo buttons do.
    //
    // Every control is 30px tall and border-boxed, and the field collapses by WIDTH (never
    // display/height), so the row's height is a constant 42px. That matters: its height is
    // .icons-wrapper's top inset and part of the pull-tab's fit height, and neither is
    // recomputed when the field opens (see getToolbarHeight).
    function createToolbar() {
        const row = document.createElement('div');
        row.className = 'library-toolbar';

        const browseBtn = createToolButton('library-browse-btn', 'Open Full Library Browser (L)', ICON_LIBRARY);
        browseBtn.addEventListener('click', () => {
            try { eventBus.emit('library:openBrowser', {}); } catch {}
        });
        row.appendChild(browseBtn);

        const toggle = createToolButton('library-search-toggle', 'Search modules', ICON_SEARCH);
        toggle.setAttribute('aria-expanded', 'false');
        toggle.addEventListener('click', () => setSearchOpen(!searchOpen));
        // Keep the focus where it is while the toggle is pressed: without this, mousedown
        // blurs the field, the blur handler below folds it shut, and the click that follows
        // reads `searchOpen === false` and immediately reopens what the user just closed.
        toggle.addEventListener('mousedown', (e) => e.preventDefault());

        const input = document.createElement('input');
        // Deliberately NOT type="search": WebKit gives that one a native Escape-to-clear
        // that resets the value WITHOUT firing `input`, which would leave the library
        // filtered against a query the field no longer shows. Escape is handled below.
        input.type = 'text';
        input.setAttribute('aria-label', 'Search modules by name, ratio, cents, family or tag');
        const narrowToolbar = window.matchMedia('(max-width: 440px)');
        const updateSearchHint = () => {
            input.placeholder = narrowToolbar.matches ? 'e.g. 3/2' : 'Search name, ratio, tag…';
        };
        updateSearchHint();
        narrowToolbar.addEventListener('change', updateSearchHint);
        input.className = 'library-search-input';
        input.value = currentSearchQuery;
        input.tabIndex = -1;
        input.setAttribute('autocomplete', 'off');
        input.setAttribute('autocorrect', 'off');
        input.setAttribute('spellcheck', 'false');
        input.addEventListener('input', () => applyModuleSearch(input.value));
        // An empty field that has lost focus is just chrome in the way — fold it back to
        // the icon. A field with a live query stays open: the library is filtered, and the
        // query has to remain visible and clearable.
        input.addEventListener('blur', () => {
            // The `searchOpen` guard makes this re-entrancy-safe: closing moves focus to the
            // magnifier, which fires this blur, which would otherwise re-enter setSearchOpen.
            if (searchOpen && !input.value.trim()) setSearchOpen(false);
        });
        input.addEventListener('keydown', (e) => {
            if (e.key !== 'Escape') return;
            // Only swallow Escape when this field is the thing it closes — the listener is
            // on the input, so it can only fire while the field has focus.
            e.stopPropagation();
            setSearchOpen(false);
        });

        // Drop placement split into two orthogonal segmented switches + a distinct
        // backward pitch-resolution switch so state reads immediately at a glance.
        const dropGroup = document.createElement('div');
        dropGroup.className = 'library-drop-group';

        const makeSegBtn = (cls: string, label: string, title: string, iconPaths: string) => {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'library-seg-btn ' + cls;
            btn.title = title;
            btn.setAttribute('aria-label', title);
            btn.innerHTML = `${toolIconSVG(iconPaths)}<span class="library-seg-txt">${label}</span>`;
            return btn;
        };

        const dropLabel = document.createElement('span');
        dropLabel.className = 'library-drop-caption';
        dropLabel.textContent = 'Drop';
        dropLabel.title = 'Controls where a dropped module is placed relative to the target note (filled = dropped module, outline = target note)';

        const dirSeg = document.createElement('div');
        dirSeg.className = 'library-seg library-seg-dir';
        dirSeg.setAttribute('role', 'radiogroup');
        dirSeg.setAttribute('aria-label', 'Where to drop module relative to target note');
        const dirBefore = makeSegBtn(
            'library-dir-before-btn',
            'Before note',
            'Drop BEFORE the target note so the phrase leads into it',
            ICON_DIR_BEFORE
        );
        const dirAfter = makeSegBtn(
            'library-dir-after-btn',
            'On / after',
            'Drop ON the target note start or AFTER it ends',
            ICON_DIR_AFTER
        );
        dirBefore.addEventListener('click', () => setModuleDropMode(lastBackwardMode));
        dirAfter.addEventListener('click', () => setModuleDropMode(lastForwardMode));
        dirSeg.appendChild(dirBefore);
        dirSeg.appendChild(dirAfter);

        const edgeSeg = document.createElement('div');
        edgeSeg.className = 'library-seg library-seg-edge';
        edgeSeg.setAttribute('role', 'radiogroup');
        edgeSeg.setAttribute('aria-label', 'Exact alignment on the target note');
        const edgeFirst = makeSegBtn('library-edge-first-btn', 'Same start', '', ICON_SNAP_AFTER_START);
        const edgeSecond = makeSegBtn('library-edge-second-btn', 'After end', '', ICON_SNAP_AFTER_END);
        edgeFirst.addEventListener('click', () => {
            setModuleDropMode(isBackwardDropMode(moduleDropMode) ? 'before' : 'start');
        });
        edgeSecond.addEventListener('click', () => {
            setModuleDropMode(isBackwardDropMode(moduleDropMode) ? 'land-on' : 'after');
        });
        edgeSeg.appendChild(edgeFirst);
        edgeSeg.appendChild(edgeSecond);

        const pitchDivider = document.createElement('span');
        pitchDivider.className = 'library-drop-divider';
        pitchDivider.setAttribute('aria-hidden', 'true');

        const pitchBtn = document.createElement('button');
        pitchBtn.type = 'button';
        pitchBtn.className = 'library-pitch-toggle';
        pitchBtn.setAttribute('role', 'switch');
        pitchBtn.innerHTML = `<span class="library-pitch-dot" aria-hidden="true"></span>${toolIconSVG(ICON_PITCH_LOCK)}<span class="library-seg-txt">Match pitch</span>`;
        pitchBtn.addEventListener('click', () => {
            backwardPitchAnchor = backwardPitchAnchor === 'resolve' ? 'base' : 'resolve';
            syncDropModeButtons();
            saveUIStateToLocalStorage();
        });

        dropGroup.appendChild(dropLabel);
        dropGroup.appendChild(dirSeg);
        dropGroup.appendChild(edgeSeg);
        dropGroup.appendChild(pitchDivider);
        dropGroup.appendChild(pitchBtn);

        const group = document.createElement('div');
        group.className = 'library-tool-group';
        const undo = createToolButton('library-undo-btn', 'Undo (Ctrl+Z)', ICON_UNDO);
        const redo = createToolButton('library-redo-btn', 'Redo (Ctrl+Y)', ICON_REDO);
        // Born disabled, like their counterparts in index.html: an empty history is the
        // truth at boot, and syncHistoryButtons() (which needs the row mounted to find
        // them) only runs once ensureToolbar has inserted it.
        undo.disabled = true;
        redo.disabled = true;
        undo.addEventListener('click', () => { try { eventBus.emit('history:undo'); } catch (e) {} });
        redo.addEventListener('click', () => { try { eventBus.emit('history:redo'); } catch (e) {} });
        group.appendChild(undo);
        group.appendChild(redo);

        // Live tempo (a performance setting, outside the notation): a slider in whole
        // BPM, the effective tempo, and a commit button that appears only while the
        // tempo differs from the written one. player.js owns the behaviour and finds
        // these by id (refreshTempoUI, and delegated listeners on the document).
        const tempo = document.createElement('div');
        tempo.className = 'library-tempo';
        tempo.title = 'Live tempo: plays faster or slower without changing the piece. Double-click to return to the written tempo.';
        const tempoSlider = document.createElement('input');
        tempoSlider.type = 'range';
        tempoSlider.id = 'tempoSlider';
        tempoSlider.className = 'library-tempo-slider';
        tempoSlider.min = '15'; tempoSlider.max = '240'; tempoSlider.step = '1'; tempoSlider.value = '60';
        tempoSlider.setAttribute('aria-label', 'Live tempo');
        const tempoValue = document.createElement('span');
        tempoValue.id = 'tempoValue';
        tempoValue.className = 'library-tempo-value';
        tempoValue.textContent = '60';
        const tempoUnit = document.createElement('span');
        tempoUnit.className = 'library-tempo-unit';
        tempoUnit.textContent = 'BPM';
        // The number over its unit, both in the accent colour: two short lines in the
        // 30px control instead of one wide one.
        const readout = document.createElement('span');
        readout.className = 'library-tempo-readout';
        readout.appendChild(tempoValue);
        readout.appendChild(tempoUnit);
        tempo.appendChild(tempoSlider);
        tempo.appendChild(readout);
        const tempoCommit = createToolButton('library-tempo-commit', 'Commit tempo: the BaseNote\'s duration becomes exactly 60 / BPM', ICON_COMMIT);
        tempoCommit.id = 'tempoCommitBtn';
        tempoCommit.hidden = true;

        row.appendChild(toggle);
        row.appendChild(input);
        row.appendChild(tempo);
        row.appendChild(tempoCommit);
        row.appendChild(dropGroup);
        row.appendChild(group);
        return row;
    }

    // The single writer of moduleDropMode from the UI side. Persists immediately, like
    // the old bottom-of-library toggle did — the mode is part of the saved UI state.
    function setModuleDropMode(value: string) {
        const next = normalizeDropMode(value, defaultModuleDropMode);
        if (moduleDropMode === next) return;
        moduleDropMode = next;
        syncDropModeButtons();
        saveUIStateToLocalStorage();
        try { eventBus.emit('library:dropModeChanged', { mode: moduleDropMode }); } catch {}
    }

    function syncDropModeButtons() {
        const bw = isBackwardDropMode(moduleDropMode);
        if (moduleDropMode === 'before' || moduleDropMode === 'land-on') lastBackwardMode = moduleDropMode;
        else lastForwardMode = moduleDropMode;

        const row = getToolbar();
        if (!row) return;

        const dirBefore = row.querySelector<HTMLButtonElement>('.library-dir-before-btn');
        const dirAfter = row.querySelector<HTMLButtonElement>('.library-dir-after-btn');
        if (dirBefore) {
            dirBefore.classList.toggle('active', bw);
            dirBefore.setAttribute('aria-checked', bw ? 'true' : 'false');
            dirBefore.setAttribute('role', 'radio');
        }
        if (dirAfter) {
            dirAfter.classList.toggle('active', !bw);
            dirAfter.setAttribute('aria-checked', !bw ? 'true' : 'false');
            dirAfter.setAttribute('role', 'radio');
        }

        const edgeFirst = row.querySelector<HTMLButtonElement>('.library-edge-first-btn');
        const edgeSecond = row.querySelector<HTMLButtonElement>('.library-edge-second-btn');
        if (edgeFirst && edgeSecond) {
            const firstActive = bw ? moduleDropMode === 'before' : moduleDropMode === 'start';
            if (bw) {
                edgeFirst.innerHTML = `${toolIconSVG(ICON_SNAP_BEFORE_EDGE)}<span class="library-seg-txt">End at start</span>`;
                edgeFirst.title = 'Dropped module finishes right where the target note starts (no overlap)';
                edgeFirst.setAttribute('aria-label', edgeFirst.title);
                edgeSecond.innerHTML = `${toolIconSVG(ICON_SNAP_BEFORE_LAND)}<span class="library-seg-txt">Land on</span>`;
                edgeSecond.title = 'Dropped module’s final chord lands directly on the target note’s start';
                edgeSecond.setAttribute('aria-label', edgeSecond.title);
            } else {
                edgeFirst.innerHTML = `${toolIconSVG(ICON_SNAP_AFTER_START)}<span class="library-seg-txt">Same start</span>`;
                edgeFirst.title = 'Dropped module starts at the same time as the target note (stacked)';
                edgeFirst.setAttribute('aria-label', edgeFirst.title);
                edgeSecond.innerHTML = `${toolIconSVG(ICON_SNAP_AFTER_END)}<span class="library-seg-txt">After end</span>`;
                edgeSecond.title = 'Dropped module begins right after the target note finishes';
                edgeSecond.setAttribute('aria-label', edgeSecond.title);
            }
            edgeFirst.classList.toggle('active', firstActive);
            edgeFirst.setAttribute('aria-checked', firstActive ? 'true' : 'false');
            edgeFirst.setAttribute('role', 'radio');
            edgeSecond.classList.toggle('active', !firstActive);
            edgeSecond.setAttribute('aria-checked', !firstActive ? 'true' : 'false');
            edgeSecond.setAttribute('role', 'radio');
        }

        const divider = row.querySelector<HTMLElement>('.library-drop-divider');
        if (divider) divider.hidden = !bw;
        const pitchBtn = row.querySelector<HTMLButtonElement>('.library-pitch-toggle');
        if (pitchBtn) {
            pitchBtn.hidden = !bw;
            const locked = backwardPitchAnchor === 'resolve';
            pitchBtn.classList.toggle('active', locked);
            pitchBtn.setAttribute('aria-checked', locked ? 'true' : 'false');
            pitchBtn.title = locked
                ? 'Match pitch ON: transpose backward drop so it resolves onto the target note pitch (click for time-only)'
                : 'Match pitch OFF: keep base pitch (time-only backward drop; click to resolve onto target pitch)';
        }
    }

    // Enable/disable from the live stacks. The bus does not replay, and this row is built
    // during boot — possibly before the module's first snapshot is seeded — so the initial
    // state is read from the store rather than waited for. `state` is the payload when this
    // runs as a history:stackChanged subscriber (see init).
    function syncHistoryButtons(state?: AppEvents['history:stackChanged'][0]) {
        const row = getToolbar();
        if (!row) return;
        let canUndo = false, canRedo = false;
        try {
            canUndo = state ? !!state.canUndo : history.canUndo();
            canRedo = state ? !!state.canRedo : history.canRedo();
        } catch (e) {}
        const undo = row.querySelector<HTMLButtonElement>('.library-undo-btn');
        const redo = row.querySelector<HTMLButtonElement>('.library-redo-btn');
        if (undo) undo.disabled = !canUndo;
        if (redo) redo.disabled = !canRedo;
    }

    // The clipping box for the bar's contents (toolbar + scrolling icons). The clip
    // cannot live on .second-top-bar itself: the pull-tab hangs below it (bottom: -16px)
    // and would be clipped away. With it here, dragging the bar shut closes over the
    // toolbar exactly as it does over the icons.
    function ensureLibraryBody() {
        const bar = domCache.secondTopBar, wrapper = domCache.iconsWrapper;
        if (!bar || !wrapper) return null;
        let body = bar.querySelector<HTMLElement>(':scope > .library-body');
        if (!body) {
            body = document.createElement('div');
            body.className = 'library-body';
            bar.insertBefore(body, wrapper);
            body.appendChild(wrapper);
        }
        return body;
    }

    // Create the toolbar once, above the scrolling icons wrapper. Kept (not recreated)
    // across library rebuilds so an in-flight query, the input's focus, and the open/closed
    // state survive; the query is simply re-applied to the freshly built icons.
    function ensureToolbar() {
        const body = ensureLibraryBody();
        if (!body) return;
        // Drop a stale row from the pre-move layout, if one is still in the container.
        const orphan = domCache.iconsContainer && domCache.iconsContainer.querySelector<HTMLElement>(':scope > .library-toolbar');
        if (orphan) orphan.remove();
        if (!body.querySelector<HTMLElement>(':scope > .library-toolbar')) {
            body.insertBefore(createToolbar(), body.firstChild);
            // The live-tempo control in it is filled in by player.js.
            try { eventBus.emit('toolbar:built'); } catch (e) {}
        }
        // Only now that the row is IN the document can syncHistoryButtons find its buttons.
        // It has to run here and not merely on the next history:stackChanged: the bus does
        // not replay, and the module's initial snapshot may already have been seeded before
        // this module ever subscribed.
        syncHistoryButtons();
        syncDropModeButtons();
        // Re-apply an in-flight query to freshly built icons.
        if (currentSearchQuery.trim()) applyModuleSearch(currentSearchQuery);
    }

    // Constant by construction (30px controls + 6px padding top/bottom = 42px), and it has
    // to stay that way: this is .icons-wrapper's top inset and part of the pull-tab's fit
    // height, and nothing re-measures it when the search field opens or closes.
    function getToolbarHeight() {
        const row = getToolbar();
        return row ? row.offsetHeight : 0;
    }

    // The one description of "what the library looks like right now". Both persistence
    // paths — the localStorage autosave and the "Save UI" download — serialize exactly
    // this, so an exported file carries the same fields as a stored state. It has to
    // carry `meta`: without a family/ratio an icon has no identity to draw, and
    // rehydrates as the flat accent tile instead of its procedural one.
    function captureUIState() {
        const uiState: LibraryLayout = { categories: [], version: "1.0", libraryVersion: LIBRARY_VERSION, timestamp: Date.now(), dropMode: moduleDropMode, backwardPitchAnchor };
        categoryContainers.forEach(container => {
            if (!container) return;
            const categoryLabel = container.querySelector<HTMLElement>('.category-label');
            if (!categoryLabel) return;
            const category = categoryLabel.getAttribute('data-category');
            if (!category) return;
            const labelTextEl = categoryLabel.querySelector<HTMLElement>('.category-label-text');
            const labelText = labelTextEl ? labelTextEl.textContent.trim() : (categoryLabel.textContent || '').trim() || category;
            const moduleIcons = Array.from(container.querySelectorAll<LibraryTile>(':scope > .icon:not(.empty-placeholder):not(.category-label)'));
            const categoryObj: StoredCategory & { modules: StoredModule[] } = { name: category, label: labelText, collapsed: container.getAttribute('data-collapsed') === 'true', modules: [] };
            moduleIcons.forEach(icon => {
                // data-name, never the tile's text: the tile holds an SVG now, so its
                // textContent reads back as the glyphs of a fraction ("3 2 702¢").
                const moduleName = icon.getAttribute('data-name')
                    || (icon.moduleMeta && icon.moduleMeta.name)
                    || (icon.getAttribute('data-filename') || '').replace(/\.json$/i, '')
                    || '';
                const dataFilename = icon.getAttribute('data-filename') || moduleName;
                const file = icon.getAttribute('data-file') || (icon.moduleMeta && icon.moduleMeta.file) || null;
                const isUploaded = icon.getAttribute('data-uploaded') === 'true';
                const moduleEntry: StoredModule = {
                    name: moduleName,
                    filename: dataFilename,
                    file: file,
                    originalCategory: icon.getAttribute('data-original-category') || category,
                    currentCategory: category,
                    isUploaded: isUploaded
                };
                if (icon.moduleMeta) moduleEntry.meta = icon.moduleMeta;
                // Embed full module JSON when there is no re-fetchable `file`
                // (uploads, or built-ins carried over from a pre-v2 state without
                // a file path). Built-ins with a `file` are re-fetched on rehydrate,
                // keeping both localStorage and the exported file small even with a
                // large shipped catalog.
                if (icon.moduleData && (isUploaded || !file || icon.dataset.keepEmbedded === 'true')) {
                    if (!icon.moduleData.filename) icon.moduleData.filename = moduleName;
                    moduleEntry.moduleData = icon.moduleData;
                    moduleEntry.hasData = true;
                }
                if (icon.getAttribute('data-load-failed') === 'true') moduleEntry.loadFailed = true;
                categoryObj.modules.push(moduleEntry);
            });
            uiState.categories.push(categoryObj);
        });
        return uiState;
    }

    function saveUIStateToLocalStorage() {
        try {
            localStorage.setItem('ui-state', JSON.stringify(captureUIState()));
        } catch (error) {
            console.error('Error saving UI state to localStorage:', error);
        }
    }

    // Normalize a stored ui-state module entry into a common section-state module shape.
    // `data` is the legacy v1 export's key for the embedded module JSON.


    // Index the manifest by file path and by name, so a stored module that lost its
    // metadata can be matched back to its manifest item.
    function manifestIndex(manifest: LibraryManifest | null) {
        const byFile = new Map<string, LibraryItem>(), byName = new Map<string, LibraryItem>();
        if (!manifest) return { byFile, byName };
        for (const section of manifest.sections) {
            for (const item of (section.items || [])) {
                byFile.set(item.file, item);
                // First item wins: two manifest entries can share a display name
                // (e.g. "Harmonic 7th"), and a name-only match cannot tell them apart.
                const stem = item.file.split('/').pop()!.replace(/\.json$/i, '');
                for (const key of [item.name, stem]) {
                    const k = String(key || '').trim().toLowerCase();
                    if (k && !byName.has(k)) byName.set(k, item);
                }
            }
        }
        return { byFile, byName };
    }

    function findManifestItem(m: StoredModule, index: ReturnType<typeof manifestIndex>) {
        const file = m.file || m.meta?.file;
        const byFile = file && index.byFile.get(file);
        if (byFile) return byFile;
        for (const name of [m.name, (m.filename || '').replace(/\.json$/i, '')]) {
            const item = index.byName.get(name.trim().toLowerCase());
            if (item) return item;
        }
        return null;
    }

    async function restoreEmbeddedTile(m: StoredModule, index: ReturnType<typeof manifestIndex> | null,
        currentScores: Map<string, Promise<ModuleData | null>>) {
        if (m.isUploaded) return;
        const score = m.moduleData || m.data;
        if (!isInputScore(score)) return;
        const file = m.file || m.meta?.file;
        // A saved path can identify a revised factory tile even if the manifest
        // request failed. Other embedded tiles can be verified on the next load.
        let item: LibraryItem | null = index ? findManifestItem(m, index) : null;
        if (!index && file && releasedTileFingerprints.has(file)) {
            item = { ...m.meta, file, name: m.meta?.name || m.name };
        }
        if (!item || (file && file !== item.file)) {
            if (index) m.isUploaded = true;
            return;
        }
        const name = m.name.trim().replace(/\.json$/i, '').toLowerCase();
        const stem = item.file.split('/').pop()!.replace(/\.json$/i, '').toLowerCase();
        if (name && name !== item.name.toLowerCase() && name !== stem) {
            m.isUploaded = true;
            return;
        }
        let request = currentScores.get(item.file);
        if (!request) {
            request = fetchModuleFile(item.file).then((data: unknown) => isInputScore(data) ? data : null).catch(() => null);
            currentScores.set(item.file, request);
        }
        const current = await request;
        const embedded = scoreText(score);
        const prior = releasedTileFingerprints.get(item.file);
        if ((current && scoreText(current) === embedded) || prior?.some(fingerprint => matchesReleasedTile(embedded, fingerprint))) {
            m.file = item.file;
            m.meta = item;
            // Retry through the normal file loader if the old factory score was
            // recognized but its replacement could not be fetched.
            m.moduleData = current;
            m.data = null;
            m.loadFailed = false;
        } else {
            // Preserve a custom score even when an old writer omitted its
            // upload marker or gave it the path of a similarly named tile.
            m.isUploaded = true;
        }
    }

    // Give a stored module its manifest metadata back — the file path, and the family /
    // ratio / cents / tags the icon is drawn from. Matches on the file path first, then
    // on the name, which is all a state written by the old exporter kept. Without this,
    // such a state rehydrates into a library of flat accent tiles, and (because the
    // autosave then writes those metadata-less icons straight back) stays that way.
    // Uploads are never healed: a user's module that happens to be called "Major" is
    // not the built-in Major, and adopting its file would re-fetch over their data.
    // Returns true if the module now carries real metadata.
    function healModuleMeta(m: ReturnType<typeof normalizeModule>, index: ReturnType<typeof manifestIndex>) {
        if (m.isUploaded) return false;
        if (m.meta && m.meta.family) return true;
        const item = findManifestItem(m, index);
        if (!item) return false;
        m.meta = item;
        m.file = item.file;
        if (!m.name) m.name = item.name;
        return true;
    }

    // Convert a v2 manifest section into a render-ready section-state.
    function manifestSectionToState(section: LibrarySection): SectionState {
        return {
            id: section.id,
            label: section.label || section.id,
            collapsed: false,
            modules: (section.items || []).map(item => ({
                name: item.name || item.file.split('/').pop()!.replace(/\.json$/i, ''),
                filename: item.file.split('/').pop()!,
                file: item.file,
                meta: item,
                moduleData: null,
                isUploaded: false,
                loadFailed: false,
                originalCategory: section.id
            }))
        };
    }

    // Build a section container (label + icons + trailing placeholder) from a
    // section-state and append it (plus breaker/separator) to the icons container.
    // Icons fetch their data lazily (same as the cold-load path).
    function renderSectionState(state: SectionState, index: number, count: number, keepEmbedded: boolean) {
        const iconsContainer = domCache.iconsContainer;
        const sectionContainer = createSectionContainer();
        categoryContainers.push(sectionContainer);
        const labelIcon = createLabelIcon(state.label || state.id, state.id);
        sectionContainer.appendChild(labelIcon);
        if (state.collapsed) {
            sectionContainer.setAttribute('data-collapsed', 'true');
            sectionContainer.classList.add('section-collapsed');
            const chev = labelIcon.querySelector<HTMLElement>('.category-collapse-chevron');
            if (chev) chev.textContent = '▸';
        }

        for (const m of state.modules) {
            let icon;
            if (m.isUploaded && m.moduleData) {
                if (!m.moduleData.filename) m.moduleData.filename = m.name;
                icon = createModuleIcon(state.id, m.name, m.moduleData, m.meta ? { ...m.meta, name: m.name } : null);
                icon.setAttribute('data-uploaded', 'true');
            } else if (m.loadFailed) {
                icon = createModuleIcon(state.id, m.filename, null, m.meta || null);
                icon.classList.add('failed-to-load');
                Object.assign(icon.style, { background: '#888888', color: '#ffffff' });
                icon.setAttribute('data-load-failed', 'true');
                const warningIcon = document.createElement('div');
                Object.assign(warningIcon.style, { position: 'absolute', bottom: '2px', left: '2px', width: '10px', height: '10px', borderRadius: '50%', backgroundColor: 'var(--rmt-danger, #ff0000)', zIndex: '5' });
                warningIcon.title = 'Module data failed to load';
                icon.appendChild(warningIcon);
                const tc = icon.querySelector<HTMLElement>('div:first-child');
                if (tc) tc.style.opacity = '0.7';
            } else {
                // Built-in / re-fetchable: embedded data if present, else fetch via meta.file.
                const meta = m.meta || (m.file ? { file: m.file, name: m.name } : null);
                icon = createModuleIcon(state.id, m.filename, m.moduleData || null, meta);
            }
            if (keepEmbedded && m.moduleData) icon.dataset.keepEmbedded = 'true';
            if (m.originalCategory) icon.setAttribute('data-original-category', m.originalCategory);
            sectionContainer.appendChild(icon);
        }

        const emptyPlaceholder = createEmptyPlaceholder(state.id);
        sectionContainer.appendChild(emptyPlaceholder);
        iconsContainer.appendChild(sectionContainer);
        if (index < count - 1) iconsContainer.appendChild(createSectionSeparator());
        return sectionContainer;
    }

    // Migrate a pre-v2 ui-state to v2 section-states: rebuild built-in sections from
    // the manifest, preserve the user's 'custom' section wholesale + any user-created
    // sections, and rescue uploads dragged into built-in sections (into custom).
    function buildMigratedSectionStates(oldState: LibraryLayout, manifest: LibraryManifest) {
        const index = manifestIndex(manifest);
        const rescuedUploads = [];
        const oldCustom = [];
        const userSections = [];
        for (const cat of oldState.categories) {
            const isBuiltin = BUILTIN_SECTION_IDS.includes(cat.name);
            if (cat.name === 'custom') {
                for (const m of (cat.modules || [])) oldCustom.push(normalizeModule(m));
            } else if (!isBuiltin) {
                userSections.push({ id: cat.name, label: cat.label || cat.name, collapsed: !!cat.collapsed,
                                    modules: (cat.modules || []).map(normalizeModule) });
            } else {
                // The built-in sections are rebuilt from the manifest below, so only user
                // content in them needs rescuing. A pre-v2 state — and the old exporter —
                // didn't record `isUploaded`, so treat anything the manifest doesn't
                // recognise but that carries its own data as the user's, and keep it.
                for (const raw of (cat.modules || [])) {
                    const m = normalizeModule(raw);
                    if (!m.moduleData) continue;
                    if (m.isUploaded || !healModuleMeta(m, index)) {
                        m.isUploaded = true;
                        rescuedUploads.push(m);
                    }
                }
            }
        }
        // Sections the user arranged keep their modules, so let those modules reclaim
        // their manifest metadata (and file) first. Rebuilding the built-in sections
        // below then skips what they already hold — otherwise a module the user had
        // dragged into Custom would be dealt out a second time in its home section.
        const claimed = new Set<string>();
        for (const m of oldCustom.concat(...userSections.map(s => s.modules))) {
            if (healModuleMeta(m, index) && m.file) claimed.add(m.file);
        }
        const unclaimed = (state: SectionState) => ({ ...state, modules: state.modules.filter(m => !m.file || !claimed.has(m.file)) });

        const states: SectionState[] = [];
        for (const section of manifest.sections) {
            if (section.id === 'custom') continue;
            states.push(unclaimed(manifestSectionToState(section)));
        }
        const manifestCustom = manifest.sections.find(s => s.id === 'custom');
        const customModules = (oldCustom.length
            ? oldCustom
            : (manifestCustom ? unclaimed(manifestSectionToState(manifestCustom)).modules : []))
            .concat(rescuedUploads);
        states.push({ id: 'custom', label: (manifestCustom && manifestCustom.label) || 'Custom', collapsed: false, modules: customModules });
        for (const us of userSections) states.push(us);
        return states;
    }

    // Reconcile a stored layout against the CURRENT manifest so library content
    // updates take effect without a manual "Reload Defaults":
    //   - re-derive metadata a lossy writer dropped, so built-ins get their icons back;
    //   - drop stored built-in modules whose file no longer exists in the manifest
    //     (prevents 404s / failed icons on renamed or removed modules);
    //   - keep uploads + fileless embedded modules; refresh kept built-ins' meta;
    //   - append manifest items not present in the stored state to their section
    //     (creating the section if it is new).
    function reconcileWithManifest(states: SectionState[], manifest: LibraryManifest | null) {
        if (!manifest) return states;
        const index = manifestIndex(manifest);
        const fileToItem = index.byFile;
        const presentFiles = new Set<string>();
        const outStates = states.map((st) => {
            const modules = [];
            for (const m of st.modules) {
                if (m.isUploaded) { modules.push(m); continue; }
                healModuleMeta(m, index); // no-op once the module already has its metadata
                if (m.file && fileToItem.has(m.file)) {
                    m.meta = fileToItem.get(m.file)!; // refresh metadata from the manifest
                    presentFiles.add(m.file);
                    modules.push(m);
                } else if (!m.file && m.moduleData) {
                    modules.push(m); // user upload / fileless embedded module
                }
                // else: built-in whose file was removed/renamed → drop (no 404)
            }
            return { ...st, modules };
        });
        const stateById = new Map(outStates.map((s) => [s.id, s]));
        for (const section of manifest.sections) {
            for (const item of (section.items || [])) {
                if (presentFiles.has(item.file)) continue;
                let target = stateById.get(section.id);
                if (!target) {
                    target = { id: section.id, label: section.label || section.id, collapsed: false, modules: [] };
                    stateById.set(section.id, target);
                    outStates.push(target);
                }
                target.modules.push({
                    name: item.name || item.file.split('/').pop()!.replace(/\.json$/i, ''),
                    filename: item.file.split('/').pop()!,
                    file: item.file,
                    meta: item,
                    moduleData: null,
                    isUploaded: false,
                    loadFailed: false,
                    originalCategory: section.id,
                });
                presentFiles.add(item.file);
            }
        }
        return outStates;
    }

    // The one way a ui-state becomes a library. Boot-time rehydration from localStorage
    // and the "Load UI" file import both land here, so an imported file gets the same
    // treatment a stored one does: pre-v2 migration, reconciliation against the current
    // manifest, metadata healing, and the full post-build layout pass.
    // Resolves false when the state is unusable, so the caller can cold-load instead.
    function applyUIState(uiState: unknown, { persist = false } = {}) {
        if (!isLibraryLayout(uiState) || uiState.categories.length === 0) {
            return Promise.resolve(false);
        }
        moduleDropMode = normalizeDropMode(uiState.dropMode, defaultModuleDropMode);
        if (uiState.backwardPitchAnchor === 'resolve' || uiState.backwardPitchAnchor === 'base' || uiState.backwardPitchAnchor === 'target-start') {
            backwardPitchAnchor = uiState.backwardPitchAnchor;
        } else {
            backwardPitchAnchor = 'resolve';
        }
        syncDropModeButtons();
        try { eventBus.emit('library:dropModeChanged', { mode: moduleDropMode }); } catch {}
        const needsMigration = uiState.libraryVersion !== LIBRARY_VERSION;

        return loadLibraryManifest().then(async manifest => {
            // Pre-v2 state with no manifest available: let the caller cold-load (legacy).
            if (needsMigration && !manifest) return false;
            const index = manifest && manifestIndex(manifest);
            const currentScores = new Map<string, Promise<ModuleData | null>>();
            await Promise.all(uiState.categories.flatMap(cat =>
                (cat.modules || []).map(m => restoreEmbeddedTile(m, index, currentScores))));

            let sectionStates = needsMigration && manifest
                ? buildMigratedSectionStates(uiState, manifest)
                : uiState.categories.map(cat => ({
                      id: cat.name,
                      label: cat.label || cat.name,
                      collapsed: !!cat.collapsed,
                      modules: (cat.modules || []).map(normalizeModule)
                  }));
            // Heal the layout against the current manifest: new/removed content, and the
            // metadata a lossy writer dropped. Safe after a migration too — it only fills
            // in what is missing.
            sectionStates = reconcileWithManifest(sectionStates, manifest);

            domCache.iconsContainer.innerHTML = '';
            categoryContainers = [];
            sectionStates.forEach((state, i) => renderSectionState(state, i, sectionStates.length, !manifest));

            const actionButtons = createActionButtons();
            domCache.iconsContainer.appendChild(createSectionSeparator());
            domCache.iconsContainer.appendChild(actionButtons);
            ensurePlaceholdersAtEnd();
            normalizeLayoutSeparators();
            injectLibraryStyle();
            refreshSectionCounts();
            updateSectionFlow();
            ensureToolbar();
            updateMaxHeight();
            applyDefaultOpenHeight();
            // Write the migrated/healed/imported layout back, so the repair happens once
            // and an import survives the next reload.
            if (persist || needsMigration) { try { saveUIStateToLocalStorage(); } catch (e) {} }
            return true;
        });
    }

    function loadUIStateFromLocalStorage() {
        let uiState: unknown;
        try {
            const storedState = localStorage.getItem('ui-state');
            if (!storedState) return false;
            uiState = JSON.parse(storedState);
        } catch (error) {
            console.error('Error loading UI state from localStorage:', error);
            return false;
        }
        return applyUIState(uiState).catch(error => {
            console.error('Error loading UI state from localStorage:', error);
            return false;
        });
    }

    function clearUIStateFromLocalStorage() {
        try {
            localStorage.removeItem('ui-state');
        } catch (error) {
            console.error('Error clearing UI state from localStorage:', error);
        }
    }

    function init() {
        // Inject before any section is built: sections get their layout from
        // .library-section, so the sheet has to exist before they are rendered.
        injectLibraryStyle();
        ensureToolbar(); // bar chrome — must exist before the height math runs
        // One subscription for the life of the page: the toolbar itself is created once
        // and survives every library rebuild, so its buttons never need re-wiring.
        try { eventBus.on('history:stackChanged', syncHistoryButtons); } catch (e) {}
        updateMaxHeight();
        domCache.secondTopBar.style.height = '50px'; // replaced by applyDefaultOpenHeight() once the library is built
        setupResizeEvents();
        setupTouchEdgeAutoscroll();
        const loaded = loadUIStateFromLocalStorage();
        // loadUIStateFromLocalStorage returns false (sync) or a Promise (async)
        if (loaded === false) {
            loadModuleIcons();
        } else if (loaded && typeof loaded.then === 'function') {
            // It's a Promise - wait for it and fallback to loadModuleIcons on failure
            loaded.then(success => {
                if (!success) loadModuleIcons();
            }).catch(() => {
                loadModuleIcons();
            });
        }
        let resizeRaf: number | null = null;
        window.addEventListener('resize', () => {
            if (resizeRaf !== null) return;
            resizeRaf = requestAnimationFrame(() => {
                resizeRaf = null;
                updateMaxHeight();
            });
        }, { passive: true });
        setupAutoSave();
        // Live-apply library icon size + cents visibility from Settings.
        try {
            settingsStore.subscribe(({ path }) => {
                // resetSection('library') emits the bare section name, not a
                // 'library.' path — match both or "Reset this tab" is a no-op here.
                if (!path || path === 'library' || path.startsWith('library.')) applyIconSizeToAll();
            });
        } catch (e) {}
    }

    function setupAutoSave() {
        window.addEventListener('beforeunload', saveUIStateToLocalStorage);
        setInterval(saveUIStateToLocalStorage, 30000);
        const onUIChanged = debounce(() => {
            try { saveUIStateToLocalStorage(); } catch (e) {}
            // Re-derive chip counts + row-breaks after any structural change (reorder,
            // add/delete). Both only write classes/attributes, which this observer
            // does not watch, so they cannot re-trigger it.
            try { refreshSectionCounts(); updateSectionFlow(); } catch (e) {}
            // If content got shorter (e.g., unwrapping on wider screens), shrink bar automatically.
            adjustHeightToContent();
        }, 200);
        const observer = new MutationObserver(onUIChanged);
        observer.observe(domCache.iconsContainer, { childList: true, subtree: true, attributes: false, characterData: false });

        // Also observe layout-driven size changes (wrapping/unwrapping), coalesced to rAF.
        if (window.ResizeObserver) {
            let roRaf: number | null = null;
            const ro = new ResizeObserver(() => {
                if (roRaf !== null) return;
                roRaf = requestAnimationFrame(() => {
                    roRaf = null;
                    adjustHeightToContent();
                });
            });
            ro.observe(domCache.iconsContainer);
            ro.observe(domCache.iconsWrapper);
        }
    }
    
    function debounce(func: () => void, wait: number) {
        let timeout: ReturnType<typeof setTimeout>;
        return function() {
            clearTimeout(timeout);
            timeout = setTimeout(() => func(), wait);
        };
    }

    function getPinnedStripHeight() {
        const strip = domCache.iconsWrapper ? domCache.iconsWrapper.querySelector<HTMLElement>(':scope > .rmt-pinned-strip') : null;
        return strip ? (strip.offsetHeight || 0) : 0;
    }
    // Non-scrolling height above .icons-wrapper that is NOT already embedded inside wrapper paddingTop.
    function getTopChromeOverhead() {
        const wrapper = domCache.iconsWrapper;
        const padTop = wrapper ? (parseFloat(window.getComputedStyle(wrapper).paddingTop) || 0) : 0;
        return Math.max(0, getToolbarHeight() - padTop);
    }

    // Open the bar far enough to show the toolbar row, the full pinned quick strip,
    // and one complete row of square icons (including its category container chrome).
    function applyDefaultOpenHeight(force = false) {
        if (userHasResizedBar || (hasAppliedDefaultHeight && !force)) return;
        try {
            if (domCache.secondTopBar.classList.contains('collapsed')) return;
            const container = domCache.iconsContainer;
            const firstSection = container ? container.querySelector<HTMLElement>('.library-section') : null;
            if (!container || !firstSection) return; // not built yet
            const cs = window.getComputedStyle(container);
            const padTop = parseFloat(cs.paddingTop) || 0;
            const scs = window.getComputedStyle(firstSection);
            const secTop = (parseFloat(scs.paddingTop) || 0) + (parseFloat(scs.borderTopWidth) || 0);
            const sampleTile = firstSection.querySelector<HTMLElement>(':scope > .icon:not(.library-hidden), :scope > .category-label');
            const firstRow = Math.max(getIconSizePx(), sampleTile ? sampleTile.offsetHeight : 0);
            const target = getToolbarHeight() + getPinnedStripHeight() + padTop + secTop + firstRow + 4 + getSeparatorHeight();
            const h = Math.min(maxMenuBarHeight, getContentFitHeight(), target);
            domCache.secondTopBar.style.height = Math.max(0, Math.ceil(h)) + 'px';
            hasAppliedDefaultHeight = true;
        } catch (e) {}
    }

    function refreshDefaultHeight() {
        updateMaxHeight();
        if (!userHasResizedBar && !currentSearchQuery.trim()) {
            applyDefaultOpenHeight(true);
        }
    }

    function expandForSearch() {
        if (!currentSearchQuery.trim() || domCache.secondTopBar.classList.contains('collapsed')) return;
        const current = parseInt(window.getComputedStyle(domCache.secondTopBar).height, 10) || 0;
        const desired = Math.min(maxMenuBarHeight, Math.max(current, Math.min(360, getContentFitHeight())));
        if (desired > current) {
            domCache.secondTopBar.style.height = Math.ceil(desired) + 'px';
        }
    }

    function updateMaxHeight() {
        const windowHeight = viewportHeight();
        const topBarHeight = domCache.topBar ? domCache.topBar.offsetHeight : TOP_BAR_HEIGHT;
        maxMenuBarHeight = windowHeight - topBarHeight - PULL_TAB_HEIGHT - SAFETY_MARGIN;
        const currentHeight = parseInt(domCache.secondTopBar.style.height || '50', 10);
        if (currentHeight > maxMenuBarHeight) domCache.secondTopBar.style.height = maxMenuBarHeight + 'px';

        // Only mutate wrapper styles when values actually change to avoid layout thrashing during resize.
        const nextPadTop = getToolbarHeight() + 'px';
        if (domCache.iconsWrapper.style.paddingTop !== nextPadTop) {
            domCache.iconsWrapper.style.paddingTop = nextPadTop;
        }
        const nextMaxH = Math.max(0, (maxMenuBarHeight - getSeparatorHeight())) + 'px';
        if (domCache.iconsWrapper.style.maxHeight !== nextMaxH) {
            domCache.iconsWrapper.style.maxHeight = nextMaxH;
        }

        // Auto-shrink to fit current content if window got wider and content unwrapped.
        adjustHeightToContent();
    }

    function setupResizeEvents() {
        domCache.pullTab.addEventListener('mousedown', initResize);
        document.addEventListener('mousemove', resize);
        document.addEventListener('mouseup', stopResize);
        domCache.pullTab.addEventListener('touchstart', initResize, { passive: false });
        document.addEventListener('touchmove', resize, { passive: false });
        document.addEventListener('touchend', stopResize);
    }

    function initResize(e: MouseEvent | TouchEvent) {
        const y = pointerOf(e).y;
        if (y === undefined || !Number.isFinite(y)) return;
        isDragging = true;
        userHasResizedBar = true;
        startY = y;
        startHeight = parseInt(window.getComputedStyle(domCache.secondTopBar).height, 10);
        // Lock the target fit height at drag start so we don't chase layout while dragging
        targetFitHeight = Math.min(maxMenuBarHeight, getContentFitHeight());
        e.preventDefault();
    }

    function resize(e: MouseEvent | TouchEvent) {
        if (!isDragging) return;
        const clientY = pointerOf(e).y;
        if (clientY === undefined || !Number.isFinite(clientY)) return;
        const deltaY = clientY - startY;

        // Clamp to the precomputed fit height so growth stops exactly when all content is visible (with 1px underflow).
        const fitHeight = Math.min(maxMenuBarHeight, targetFitHeight != null ? targetFitHeight : getContentFitHeight());
        const newHeight = Math.max(0, Math.min(startHeight + deltaY, fitHeight));
        domCache.secondTopBar.style.height = newHeight + 'px';

        e.preventDefault();
    }

    function stopResize() {
        if (!isDragging) return;
        isDragging = false;
        // Snap to exact fit height to avoid tiny scrollbars due to rounding.
        const snapHeight = Math.min(maxMenuBarHeight, targetFitHeight != null ? targetFitHeight : getContentFitHeight());
        const currentHeight = parseInt(domCache.secondTopBar.style.height || '0', 10);
        if (currentHeight > snapHeight) {
            domCache.secondTopBar.style.height = snapHeight + 'px';
        }
        // Reset for next interaction
        targetFitHeight = null;
    }
    function getContentHeight() { return domCache.iconsWrapper.scrollHeight; }
    function getMaxHeight() { return Math.min(maxMenuBarHeight, getContentHeight()); }

    // Height of the bar's own chrome separator (index.html), including its vertical
    // margins. Scoped to a direct child: an unscoped '.separator' resolves in tree
    // order to the FIRST section separator inside .icons-container, which
    // updateSectionFlow() may have hidden (offsetHeight 0) — measuring the wrong
    // element as 0 would understate the pull-tab fit height.
    function getSeparatorHeight() {
        const sep = domCache.secondTopBar ? domCache.secondTopBar.querySelector<HTMLElement>(':scope > .separator') : null;
        if (!sep) return 0;
        const h = sep.offsetHeight || 0;
        const cs = window.getComputedStyle(sep);
        const mb = parseFloat(cs.marginBottom) || 0;
        const mt = parseFloat(cs.marginTop) || 0;
        return h + mt + mb;
    }
    // Height required to show everything: the wrapper's full scroll height (which
    // already includes the inset for the overlaid search row) plus the separator.
    function getIconsContentHeight() {
        const wrapper = domCache.iconsWrapper;
        return wrapper ? (wrapper.scrollHeight || 0) : 0;
    }
    function getContentFitHeight() {
        const exact = getIconsContentHeight() + getTopChromeOverhead() + getSeparatorHeight();
        return Math.max(0, Math.ceil(exact));
    }
    // Auto-shrink the second bar when content height becomes smaller (e.g., screen widens and icons unwrap).
    // Never auto-grow automatically; user expands via the pull tab. Enforce a minimum initial open height.
    function adjustHeightToContent() {
        try {
            const second = domCache.secondTopBar;
            if (!second) return;
            const MIN_OPEN = 50; // px minimum visible height on initial load
            const fit = Math.min(maxMenuBarHeight, getContentFitHeight());
            const clampedFit = Math.max(MIN_OPEN, fit);
            const current = parseInt(window.getComputedStyle(second).height, 10) || 0;
            if (current > clampedFit) {
                second.style.height = clampedFit + 'px';
            }
        } catch (e) {
            // no-op: guard against early layout timing
        }
    }

    // Touch edge auto-scroll for menu wrapper: delayed scroll when pointer hovers near edges (mobile)
    function createEdgeScroller(container: HTMLElement, { zone = 28, delay = 250, speed = 16 } = {}) {
        let raf: number | null = null, active = false, dir = 0, timer: ReturnType<typeof setTimeout> | null = null, pendingDir = 0;

        function step() {
            if (!active || dir === 0) { raf = null; return; }
            if (!container) return;
            const canScroll = (container.scrollHeight || 0) > (container.clientHeight || 0);
            if (!canScroll) { stop(); return; }
            container.scrollTop += dir * speed;
            raf = requestAnimationFrame(step);
        }
        function start(d: number) {
            if (active && dir === d) return;
            active = true; dir = d;
            if (!raf) raf = requestAnimationFrame(step);
        }
        function stop() {
            active = false; dir = 0;
            if (raf) { cancelAnimationFrame(raf); raf = null; }
            if (timer) { clearTimeout(timer); timer = null; }
            pendingDir = 0;
        }
        function update(clientX: number, clientY: number) {
            if (!container) return;
            const rect = container.getBoundingClientRect();
            if (clientX < rect.left || clientX > rect.right || clientY < rect.top - zone || clientY > rect.bottom + zone) {
                stop(); return;
            }
            const atTop = clientY <= rect.top + zone;
            const atBottom = clientY >= rect.bottom - zone;
            const desired = atTop ? -1 : (atBottom ? 1 : 0);
            if (desired === 0) { stop(); return; }
            if (dir === desired) return;
            if (pendingDir === desired && timer) return;
            if (timer) clearTimeout(timer);
            pendingDir = desired;
            timer = setTimeout(() => { pendingDir = 0; start(desired); }, delay);
        }
        return { update, stop };
    }

    function setupTouchEdgeAutoscroll() {
        try {
            const container = domCache.iconsWrapper;
            if (!container) return;
            const scroller = createEdgeScroller(container, { zone: 28, delay: 250, speed: 16 });
            const onMove = (e: PointerEvent) => {
                if (e.pointerType !== 'touch') return;
                if (draggedElementType === 'module' || draggedElementType === 'category') {
                    scroller.update(e.clientX, e.clientY);
                } else {
                    scroller.stop();
                }
            };
            const onEnd = () => scroller.stop();
            document.addEventListener('pointermove', onMove, { passive: true });
            document.addEventListener('pointerup', onEnd);
            document.addEventListener('pointercancel', onEnd);
        } catch (e) {}
    }

    function createLabelIcon(text: string, category: string) {
        const labelIcon: LibraryTile = document.createElement('div');
        labelIcon.classList.add('category-label');
        labelIcon.setAttribute('data-category', category);
        Object.assign(labelIcon.style, {
            touchAction: 'none', display: 'flex', alignItems: 'center', justifyContent: 'center',
            textTransform: 'uppercase', fontFamily: "'Roboto Mono', monospace",
            color: 'var(--rmt-accent, #ffa800)', boxSizing: 'border-box',
            cursor: 'pointer', position: 'relative', whiteSpace: 'nowrap'
        });
        // Collapse chevron + text kept in dedicated spans so drag/save/read logic
        // (which reads the label text) ignores the chevron glyph.
        const chevron = document.createElement('span');
        chevron.className = 'category-collapse-chevron';
        chevron.textContent = '▾'; // ▾ expanded
        Object.assign(chevron.style, {
            display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
            flex: '0 0 auto', opacity: '0.85', pointerEvents: 'none'
        });
        const labelTextSpan = document.createElement('span');
        labelTextSpan.className = 'category-label-text';
        labelTextSpan.textContent = text;
        labelTextSpan.style.pointerEvents = 'none';
        labelIcon.appendChild(chevron);
        labelIcon.appendChild(labelTextSpan);
        labelIcon.setAttribute('draggable', 'true');

        // Click / tap toggles collapse. Guarded against the synthetic click that can
        // follow a touch reorder-drag (see the pointerup handler below).
        labelIcon.addEventListener('click', function(e) {
            if (labelIcon._suppressClickUntil && Date.now() < labelIcon._suppressClickUntil) return;
            const container = this.parentElement;
            if (!container) return;
            const collapsed = container.getAttribute('data-collapsed') === 'true';
            setSectionCollapsed(container, !collapsed);
            try { saveUIStateToLocalStorage(); } catch (err) {}
        });

        labelIcon.addEventListener('dragstart', function(event) {
            if (!event.dataTransfer) return;
            draggedElement = this;
            draggedElementType = 'category';
            this.classList.add('dragging');
            this.style.opacity = '0.5';
            if (event.dataTransfer.setDragImage) event.dataTransfer.setDragImage(this, 0, 0);
            event.dataTransfer.setData('text/plain', category);
            event.dataTransfer.effectAllowed = 'move';
        });
        
        labelIcon.addEventListener('dragover', function(event) {
            if (draggedElementType === 'category' && draggedElement !== this) {
                event.preventDefault();
                this.classList.add('drag-over');
                Object.assign(this.style, { border: '1px dashed var(--rmt-danger, #ff0000)', backgroundColor: 'rgba(var(--rmt-danger-rgb), 0.1)' });
            }
        });
        
        labelIcon.addEventListener('dragleave', function() {
            this.classList.remove('drag-over');
            this.style.border = '';
            this.style.backgroundColor = '';
        });
        
        labelIcon.addEventListener('drop', function(event) {
            event.preventDefault();
            this.classList.remove('drag-over');
            this.style.border = '';
            this.style.backgroundColor = '';
            if (draggedElementType === 'category' && draggedElement !== this) {
                const draggedIndex = Array.from(categoryContainers).findIndex(container => 
                    container.querySelector<HTMLElement>('.category-label') === draggedElement);
                const targetIndex = Array.from(categoryContainers).findIndex(container => 
                    container.querySelector<HTMLElement>('.category-label') === this);
                if (draggedIndex !== -1 && targetIndex !== -1) {
                    const draggedContainer = categoryContainers[draggedIndex];
                    const targetContainer = categoryContainers[targetIndex];
                    const draggedParent = draggedContainer.parentNode;
                    const targetParent = targetContainer.parentNode;
                    if (!draggedParent || !targetParent) return;
                    const draggedNext = draggedContainer.nextElementSibling;
                    const targetNext = targetContainer.nextElementSibling;
                    if (draggedNext === targetContainer) {
                        draggedParent.insertBefore(targetContainer, draggedContainer);
                    } else if (targetNext === draggedContainer) {
                        targetParent.insertBefore(draggedContainer, targetContainer);
                    } else {
                        draggedParent.insertBefore(targetContainer, draggedNext);
                        targetParent.insertBefore(draggedContainer, targetNext);
                    }
                    [categoryContainers[draggedIndex], categoryContainers[targetIndex]] =
                    [categoryContainers[targetIndex], categoryContainers[draggedIndex]];
                    updateSectionFlow(); // the reorder can change which row-breaks are needed
                    saveUIStateToLocalStorage();
                }
            }
        });

        labelIcon.addEventListener('dragend', function() {
            this.classList.remove('dragging');
            this.style.opacity = '1';
            draggedElement = null;
            draggedElementType = null;
            document.querySelectorAll<HTMLElement>('.category-label').forEach(label => {
                label.style.border = '';
                label.style.backgroundColor = '';
            });
        });

        labelIcon.addEventListener('pointerdown', function(e) {
            if (e.pointerType !== 'touch') return;
            const startX = e.clientX, startY = e.clientY;
            let dragStarted = false, ghost: HTMLElement | null = null, scrollPrevented = false;
            const thisLabel = this, category = thisLabel.getAttribute('data-category');
            labelIcon.setPointerCapture(e.pointerId);
            const scrollContainer = domCache.iconsWrapper;
            
            function onPointerMove(ev: PointerEvent) {
                const deltaX = Math.abs(ev.clientX - startX), deltaY = Math.abs(ev.clientY - startY);
                if (!dragStarted && (deltaX > 10 || deltaY > 10)) {
                    ev.preventDefault();
                    scrollPrevented = true;
                    dragStarted = true;
                    ghost = document.createElement('div');
                    ghost.textContent = category + ' +';
                    Object.assign(ghost.style, {
                        position: 'fixed', width: 'auto', minWidth: '80px', height: '42px', padding: '0 8px',
                        display: 'flex', alignItems: 'center', justifyContent: 'center',
                        fontFamily: "'Roboto Mono', monospace", fontSize: '14px', textTransform: 'uppercase',
                        color: 'var(--rmt-accent, #ffa800)', border: '1px solid var(--rmt-accent, #ffa800)', borderRadius: '4px',
                        boxShadow: '0 2px 6px rgba(0,0,0,0.5)', zIndex: '9999', pointerEvents: 'none',
                        opacity: '0.7', background: 'rgba(var(--rmt-bg-rgb), 0.8)'
                    });
                    document.body.appendChild(ghost);
                    draggedElement = thisLabel;
                    draggedElementType = 'category';
                    thisLabel.classList.add('dragging');
                    thisLabel.style.opacity = '0.5';
                    const indicator = document.createElement('div');
                    indicator.textContent = 'Dragging: ' + category;
                    Object.assign(indicator.style, {
                        position: 'fixed', top: '10px', left: '50%', transform: 'translateX(-50%)',
                        background: 'rgba(0,0,0,0.7)', color: '#fff', padding: '5px 10px',
                        borderRadius: '5px', zIndex: '10000'
                    });
                    indicator.id = 'drag-indicator';
                    document.body.appendChild(indicator);
                }
                if (dragStarted && ghost) {
                    ev.preventDefault();
                    ghost.style.left = (ev.clientX - ghost.offsetWidth / 2) + 'px';
                    ghost.style.top = (ev.clientY - ghost.offsetHeight / 2) + 'px';
                    ghost.style.display = 'none';
                    const elemBelow = document.elementFromPoint(ev.clientX, ev.clientY);
                    ghost.style.display = 'flex';
                    const targetLabel = elemBelow ? elemBelow.closest<HTMLElement>('.category-label') : null;
                    document.querySelectorAll<HTMLElement>('.category-label').forEach(label => {
                        label.classList.remove('drag-over');
                        label.style.border = '';
                        label.style.backgroundColor = '';
                    });
                    if (targetLabel && targetLabel !== thisLabel) {
                        targetLabel.classList.add('drag-over');
                        Object.assign(targetLabel.style, { border: '2px dashed var(--rmt-danger, #ff0000)', backgroundColor: 'rgba(var(--rmt-danger-rgb), 0.1)' });
                        const indicator = document.getElementById('drag-indicator');
                        if (indicator) indicator.textContent = 'Drop on: ' + targetLabel.getAttribute('data-category');
                    }
                }
            }
            
            function onPointerUp(ev: PointerEvent) {
                try { labelIcon.releasePointerCapture(e.pointerId); } catch (err) {}
                // Restore to stylesheet-controlled overflow so we consistently keep the vertical scrollbar.
                if (scrollContainer) scrollContainer.style.overflow = '';
                if (ghost && ghost.parentNode) { ghost.parentNode.removeChild(ghost); ghost = null; }
                const indicator = document.getElementById('drag-indicator');
                if (indicator) indicator.remove();
                if (dragStarted) {
                    if (ghost) ghost.style.display = 'none';
                    const elemBelow = document.elementFromPoint(ev.clientX, ev.clientY);
                    if (ghost) ghost.style.display = 'flex';
                    const targetLabel = elemBelow ? elemBelow.closest<HTMLElement>('.category-label') : null;
                    if (targetLabel && targetLabel !== thisLabel) {
                        const draggedIndex = Array.from(categoryContainers).findIndex(container => 
                            container.querySelector<HTMLElement>('.category-label') === thisLabel);
                        const targetIndex = Array.from(categoryContainers).findIndex(container => 
                            container.querySelector<HTMLElement>('.category-label') === targetLabel);
                        if (draggedIndex !== -1 && targetIndex !== -1) {
                            const draggedContainer = categoryContainers[draggedIndex];
                            const targetContainer = categoryContainers[targetIndex];
                            const draggedParent = draggedContainer.parentNode;
                            const targetParent = targetContainer.parentNode;
                            if (!draggedParent || !targetParent) return;
                            const draggedNext = draggedContainer.nextElementSibling;
                            const targetNext = targetContainer.nextElementSibling;
                            if (draggedNext === targetContainer) {
                                draggedParent.insertBefore(targetContainer, draggedContainer);
                            } else if (targetNext === draggedContainer) {
                                targetParent.insertBefore(draggedContainer, targetContainer);
                            } else {
                                draggedParent.insertBefore(targetContainer, draggedNext);
                                targetParent.insertBefore(draggedContainer, targetNext);
                            }
                            [categoryContainers[draggedIndex], categoryContainers[targetIndex]] =
                            [categoryContainers[targetIndex], categoryContainers[draggedIndex]];
                            ensurePlaceholdersAtEnd();
                            updateSectionFlow(); // the reorder can change which row-breaks are needed
                            saveUIStateToLocalStorage();
                        }
                    }
                }
                document.querySelectorAll<HTMLElement>('.category-label').forEach(label => {
                    label.classList.remove('drag-over');
                    Object.assign(label.style, { border: '1px solid var(--rmt-accent, #ffa800)', backgroundColor: 'transparent' });
                });
                thisLabel.classList.remove('dragging');
                thisLabel.style.opacity = '1';
                // Suppress the synthetic click that follows a touch drag so a reorder
                // doesn't also toggle the section collapse.
                if (dragStarted) labelIcon._suppressClickUntil = Date.now() + 400;
                draggedElement = null;
                draggedElementType = null;
                document.removeEventListener('pointermove', onPointerMove);
                document.removeEventListener('pointerup', onPointerUp);
                document.removeEventListener('pointercancel', onPointerUp);
            }
            
            document.addEventListener('pointermove', onPointerMove, { passive: false });
            document.addEventListener('pointerup', onPointerUp);
            document.addEventListener('pointercancel', onPointerUp);
        });
        // Add category delete button (red ×)
        const catDelete = document.createElement('div');
        catDelete.className = 'category-delete-btn';
        catDelete.innerHTML = '×';
        catDelete.title = 'Delete category';
        catDelete.addEventListener('click', function(e) {
            e.stopPropagation();
            e.preventDefault();
            try {
                const sectionContainer = labelIcon.parentElement;
                if (!sectionContainer) return;
                const categoryName = labelIcon.getAttribute('data-category');
                if (categoryName && typeof showRemoveCategoryConfirmation === 'function') {
                    showRemoveCategoryConfirmation(sectionContainer, categoryName);
                }
            } catch {}
        });
        labelIcon.appendChild(catDelete);

        // Height / radius / type / delete-× placement all scale with the library
        // icon-size setting; re-applied live by applyIconSizeToAll() when it changes.
        styleLabelIcon(labelIcon);

        return labelIcon;
        }

    function createEmptyPlaceholder(category: string) {
        const placeholder = document.createElement('div');
        placeholder.classList.add('icon', 'empty-placeholder');
        placeholder.setAttribute('data-category', category);
        const phSize = getIconSizePx();
        Object.assign(placeholder.style, {
            width: phSize + 'px', height: phSize + 'px', borderRadius: Math.round(phSize * 0.14) + 'px',
            boxSizing: 'border-box', cursor: 'pointer',
            display: 'flex', alignItems: 'center', justifyContent: 'center'
        });
        const plusSign = document.createElement('div');
        plusSign.textContent = '+';
        Object.assign(plusSign.style, {
            fontSize: '18px', fontWeight: '600', display: 'flex',
            alignItems: 'center', justifyContent: 'center', width: '100%', height: '100%'
        });
        placeholder.appendChild(plusSign);
        
        placeholder.addEventListener('click', function() {
            const targetParent = this.parentElement;
            if (!targetParent) return;
            handleFileUpload(category, targetParent);
        });
        
        placeholder.addEventListener('dragover', function(event) {
            if (draggedElement && draggedElementType === 'module' && draggedElement !== this) {
                event.preventDefault();
                this.classList.add('drag-over');
                Object.assign(this.style, { border: '2px dashed var(--rmt-danger, #ff0000)', backgroundColor: 'rgba(var(--rmt-danger-rgb), 0.2)' });
            }
        });
        
        placeholder.addEventListener('dragleave', function() {
            this.classList.remove('drag-over');
            Object.assign(this.style, { border: '2px dashed #ffffff', backgroundColor: 'transparent' });
        });
        
        placeholder.addEventListener('drop', function(event) {
            event.preventDefault();
            this.classList.remove('drag-over');
            Object.assign(this.style, { border: '2px dashed #ffffff', backgroundColor: 'transparent' });
            if (draggedElement && draggedElementType === 'module' && draggedElement !== this) {
                const targetParent = this.parentElement;
                if (!targetParent) return;
                const draggedParent = draggedElement.parentNode;
                targetParent.appendChild(draggedElement);
                const targetCategory = this.getAttribute('data-category');
                if (targetCategory) draggedElement.setAttribute('data-category', targetCategory);
                ensurePlaceholdersAtEnd();
                saveUIStateToLocalStorage();
            }
        });
        return placeholder;
    }

    /**
     * Validate a module JSON object for structure and expression safety.
     * Returns { valid, errors } where errors is an array of strings.
     */
    function validateModuleData(data: unknown) {
        const errors: string[] = [];
        // The note's expression variables, plus the keys of the old time model:
        // a module saved before relational time is still accepted (it is converted
        // exactly when it loads), so its old expressions are checked here too.
        const expressionVars = [...EXPRESSION_VARS, ...RETIRED_TIME_KEYS];

        if (!isRecord(data)) {
            return { valid: false, errors: ['Module must be a JSON object'] };
        }
        if (!isRecord(data.baseNote)) {
            return { valid: false, errors: ['Module must have a baseNote object'] };
        }
        if (!Array.isArray(data.notes)) {
            return { valid: false, errors: ['Module must have a notes array'] };
        }
        // src/limits.js: memory, not ids, limits a module
        if (data.notes.length > MAX_MODULE_NOTES) {
            return { valid: false, errors: [`Module exceeds maximum note count (${MAX_MODULE_NOTES})`] };
        }

        for (const key of Object.keys(data)) {
            if (isForbiddenObjectKey(key)) {
                errors.push(`Forbidden property key "${key}"`);
            }
        }

        // Validate baseNote expressions
        for (const key of Object.keys(data.baseNote)) {
            const baseName = key.endsWith('String') ? key.slice(0, -6) : key;
            if (isForbiddenObjectKey(key) || isForbiddenObjectKey(baseName)) {
                errors.push(`baseNote: forbidden property key "${key}"`);
                continue;
            }
            if (expressionVars.includes(key) || (key.endsWith('String') && expressionVars.includes(baseName))) {
                const val = data.baseNote[key];
                if (typeof val === 'string') {
                    const result = validateExpressionSyntax(val);
                    if (!result.valid) {
                        errors.push(`baseNote.${key}: ${result.error}`);
                    }
                }
            } else if (key === 'repeat' || key === 'repeatString') {
                const val = data.baseNote[key];
                if (typeof val === 'string') {
                    if (val.trim() !== '') {
                        const result = validateExpressionSyntax(val);
                        if (!result.valid) {
                            errors.push(`baseNote.${key}: ${result.error}`);
                        }
                    }
                } else if (typeof val === 'number') {
                    if (!Number.isFinite(val) || val <= 0) {
                        errors.push(`baseNote.${key}: must be a finite positive value`);
                    }
                } else if (val !== null && val !== undefined) {
                    errors.push(`baseNote.${key}: invalid repeat value`);
                }
            } else if (key === 'instrument') {
                const val = data.baseNote.instrument;
                if (typeof val === 'string' && isForbiddenObjectKey(val.trim().toLowerCase())) {
                    errors.push('baseNote.instrument: forbidden instrument name');
                }
            } else if (key === 'color') {
                if (typeof data.baseNote.color === 'string' && !validateColorInput(data.baseNote.color)) {
                    errors.push('baseNote.color: invalid color value');
                }
            }
        }

        // Validate each note
        const seenIds = new Set<number>();
        for (let i = 0; i < data.notes.length; i++) {
            const note = data.notes[i];
            if (!isRecord(note)) {
                errors.push(`notes[${i}]: must be an object`);
                continue;
            }
            const noteId = parseInt(String(note.id), 10);
            // MAX_NOTE_ID (src/binary-note.js): the same cap the JSON loader
            // and both expression parsers enforce.
            if (isNaN(noteId) || noteId < 0 || noteId > MAX_NOTE_ID) {
                errors.push(`notes[${i}]: invalid id ${note.id}`);
                continue;
            }
            if (seenIds.has(noteId)) {
                errors.push(`notes[${i}]: duplicate id ${noteId}`);
            }
            seenIds.add(noteId);

            for (const key of Object.keys(note)) {
                if (key === 'id') continue;
                const baseName = key.endsWith('String') ? key.slice(0, -6) : key;
                if (isForbiddenObjectKey(key) || isForbiddenObjectKey(baseName)) {
                    errors.push(`note ${noteId}: forbidden property key "${key}"`);
                    continue;
                }
                if (expressionVars.includes(key) || (key.endsWith('String') && expressionVars.includes(baseName))) {
                    const val = note[key];
                    if (typeof val === 'string') {
                        const result = validateExpressionSyntax(val);
                        if (!result.valid) {
                            errors.push(`note ${noteId}.${key}: ${result.error}`);
                        }
                    }
                } else if (key === 'instrument') {
                    const val = note.instrument;
                    if (typeof val === 'string' && isForbiddenObjectKey(val.trim().toLowerCase())) {
                        errors.push(`note ${noteId}.instrument: forbidden instrument name`);
                    }
                } else if (key === 'color') {
                    if (typeof note.color === 'string' && !validateColorInput(note.color)) {
                        errors.push(`note ${noteId}.color: invalid color value`);
                    }
                }
            }
        }

        return { valid: errors.length === 0, errors };
    }

    // Add a module built in-app (today: "Copy to Modules" from a group selection) to the
    // Custom section. Takes the SAME path an uploaded .json takes — validate, build an
    // icon carrying moduleData, mark it uploaded, persist to ui-state — because that is
    // what makes it survive a reload and be draggable back into the workspace.
    // Returns the final (uniquified) name, or null if it could not be added.
    function listCategories(): Array<{ id: string; label: string; collapsed: boolean }> {
        const out: Array<{ id: string; label: string; collapsed: boolean }> = [];
        for (const container of categoryContainers) {
            if (!container || !container.isConnected) continue;
            const lbl = container.querySelector<HTMLElement>('.category-label');
            const id = lbl?.getAttribute('data-category');
            if (!lbl || !id) continue;
            const text = lbl.querySelector<HTMLElement>('.category-label-text')?.textContent?.trim() || id;
            out.push({ id, label: text, collapsed: container.getAttribute('data-collapsed') === 'true' });
        }
        return out;
    }

    // Add a validated module tile into any category section, persisting its embedded JSON
    // and optional procedural SVG icon metadata across reloads.
    function addModuleToCategory(
        categoryId: string,
        baseName: string,
        moduleData: ModuleData,
        meta: ModuleMeta | null = null,
        insertBeforeEl: HTMLElement | null = null,
    ) {
        try {
            if (!moduleData) return null;

            const validation = validateModuleData(moduleData);
            if (!validation.valid) {
                console.error('[Security] Generated module failed validation:', validation.errors);
                showNotification(`Could not add module: ${validation.errors.slice(0, 2).join('; ')}`, 'error');
                return null;
            }

            const sectionContainer = categoryContainers.find(
                (c) => c && c.querySelector<HTMLElement>('.category-label')?.getAttribute('data-category') === categoryId
            );
            if (!sectionContainer) {
                showNotification(`Category "${categoryId}" not found`, 'error');
                return null;
            }

            // Don't collide with an existing name inside the destination category.
            const taken = new Set(
                [...sectionContainer.querySelectorAll<LibraryTile>('.icon')].map((i) => i.getAttribute('data-name'))
            );
            let name = String(baseName || 'Module').trim() || 'Module';
            if (taken.has(name)) {
                let i = 2;
                while (taken.has(`${name} ${i}`)) i++;
                name = `${name} ${i}`;
            }

            const data = { ...moduleData, filename: name };
            const resolvedMeta: ModuleMeta | null = meta ? { ...meta, name: meta.name || name } : null;
            const icon = createModuleIcon(categoryId, name, data, resolvedMeta);
            icon.setAttribute('data-uploaded', 'true');
            icon.dataset.keepEmbedded = 'true';

            const placeholder = sectionContainer.querySelector<HTMLElement>(':scope > .empty-placeholder');
            if (insertBeforeEl && insertBeforeEl.parentElement === sectionContainer && !insertBeforeEl.classList.contains('category-label')) {
                sectionContainer.insertBefore(icon, insertBeforeEl);
            } else if (placeholder && placeholder.parentElement === sectionContainer) {
                sectionContainer.insertBefore(icon, placeholder);
            } else {
                sectionContainer.appendChild(icon);
            }
            ensurePlaceholdersAtEnd();

            // Reveal the destination category if it was collapsed so the user sees the new tile.
            if (sectionContainer.getAttribute('data-collapsed') === 'true') {
                setSectionCollapsed(sectionContainer, false);
            }
            refreshSectionCounts();
            updateSectionFlow();
            saveUIStateToLocalStorage();
            updateMaxHeight();
            return name;
        } catch (e) {
            console.error('addModuleToCategory failed', e);
            return null;
        }
    }

    function addCustomModule(baseName: string, moduleData: ModuleData) {
        return addModuleToCategory('custom', baseName, moduleData);
    }

    function handleFileUpload(category: string, sectionContainer: HTMLElement) {
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = '.json';
        input.style.display = 'none';
        input.addEventListener('change', function(event) {
            const file = input.files?.[0];
            if (file) {
                const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
                if (file.size > MAX_UPLOAD_BYTES) {
                    showNotification('Module file too large (max 25 MB)', 'error');
                    return;
                }
                const reader = new FileReader();
                reader.onload = function(e) {
                    try {
                        const safety = inspectJsonSafety(String(reader.result ?? ''), MAX_UPLOAD_BYTES, 32);
                        if (!safety.ok) {
                            showNotification(`Invalid JSON file: ${safety.error}`, 'error');
                            return;
                        }
                        const moduleData: unknown = safety.value;

                        // Validate module structure and expression safety
                        const validation = validateModuleData(moduleData);
                        if (!validation.valid) {
                            const errorSummary = validation.errors.length <= 3
                                ? validation.errors.join('; ')
                                : validation.errors.slice(0, 3).join('; ') + ` (+${validation.errors.length - 3} more)`;
                            console.error('[Security] Module validation failed:', validation.errors);
                            showNotification(`Invalid module: ${errorSummary}`, 'error');
                            return;
                        }

                        const originalFilename = file.name.replace(/\.json$/i, '');
                        if (!isInputScore(moduleData)) return;
                        const uploaded: ModuleData = moduleData;
                        uploaded.filename = originalFilename;
                        const icon = createModuleIcon(category, originalFilename, uploaded);
                        icon.setAttribute('data-uploaded', 'true');
                        icon.setAttribute('data-original-filename', file.name);
                        const placeholder = sectionContainer.querySelector<HTMLElement>('.empty-placeholder');
                        if (placeholder) sectionContainer.removeChild(placeholder);
                        sectionContainer.appendChild(icon);
                        ensurePlaceholdersAtEnd();
                        saveUIStateToLocalStorage();
                        showNotification(`Module "${escapeHtml(originalFilename)}" uploaded successfully`, 'success');
                    } catch (error) {
                        console.error("Error parsing JSON:", error);
                        showNotification(`Invalid JSON file: ${(error instanceof Error ? error.message : String(error))}`, 'error');
                    }
                };
                reader.readAsText(file);
            }
        });
        document.body.appendChild(input);
        input.click();
        document.body.removeChild(input);
    }

    function createModuleIcon(category: string, filename: string, moduleData: ModuleData | null = null, meta: ModuleMeta | null = null) {
        const moduleIcon: LibraryTile = document.createElement('div');
        moduleIcon.classList.add('icon');
        moduleIcon.setAttribute('data-category', category);
        if (!moduleIcon.hasAttribute('data-original-category')) {
            moduleIcon.setAttribute('data-original-category', category);
        }
        const isUploaded = moduleIcon.getAttribute('data-uploaded') === 'true' || /module_-/.test(filename);
        moduleIcon.setAttribute('data-uploaded', isUploaded ? 'true' : 'false');
        moduleIcon.setAttribute('data-filename', filename);
        // v2 manifest metadata (file path, ratio, cents, family, tags) — stashed on
        // the icon so ui-state can round-trip it and 6.2 can render richer icons.
        if (meta) {
            moduleIcon.moduleMeta = meta;
            if (meta.file) moduleIcon.setAttribute('data-file', meta.file);
            if (meta.family) moduleIcon.setAttribute('data-family', meta.family);
        }
        const iconSize = getIconSizePx();
        let displayName = (meta && meta.name) ? meta.name : filename.replace(/\.json$/i, '');
        moduleIcon.setAttribute('data-name', displayName);
        // Themed procedural SVG tile when the metadata says what the module IS; plain
        // text tile otherwise (uploads, and the bare {file, name} stub a restore falls
        // back to when the manifest is unreachable). Drawing that stub would hue it with
        // the 'default' family — an amber tile that reads as a module whose icon broke.
        const useSvg = !!(meta && (meta.family || meta.ratio));
        Object.assign(moduleIcon.style, {
            width: iconSize + 'px', height: iconSize + 'px', display: 'flex', alignItems: 'center', justifyContent: 'center',
            fontFamily: "'Roboto Mono', monospace", fontSize: '8px', lineHeight: '1.2', color: '#151525',
            cursor: 'grab', touchAction: 'none', padding: useSvg ? '0' : '2px', boxSizing: 'border-box',
            textAlign: 'center', wordWrap: 'break-word', overflow: 'hidden',
            background: useSvg ? 'transparent' : 'var(--rmt-accent, #ffa800)',
            borderRadius: Math.round(iconSize * 0.14) + 'px',
            position: 'relative', border: '1px solid transparent', transition: 'border-color 0.3s, box-shadow 0.3s'
        });
        moduleIcon.setAttribute('draggable', 'true');
        const textContainer = document.createElement('div');
        Object.assign(textContainer.style, {
            width: '100%', height: '100%', display: 'flex', alignItems: 'center',
            justifyContent: 'center', overflow: 'hidden', padding: '0'
        });
        if (useSvg) {
            renderModuleIcon(textContainer, meta, iconSize, { showCents: getShowCents(), name: displayName });
        } else {
            textContainer.textContent = displayName;
        }
        moduleIcon.appendChild(textContainer);
        moduleIcon.title = displayName + (meta && meta.ratio ? `  (${meta.ratio}${meta.cents != null ? `, ${Math.round(meta.cents)}¢` : ''})` : '');

        const deleteButton = document.createElement('div');
        deleteButton.className = 'module-delete-btn';
        deleteButton.innerHTML = '×';
        styleDeleteButton(deleteButton, iconSize);

        deleteButton.addEventListener('click', function(e) {
            e.stopPropagation();
            e.preventDefault();
            showRemoveModuleConfirmation(moduleIcon, displayName);
        });
        moduleIcon.appendChild(deleteButton);
        
        // The × grows only on its own :hover (from its own centre, see CSS). Scaling it
        // from the icon's hover as well made it twitch as the pointer crossed into it.
        moduleIcon.addEventListener('mouseenter', function() {
            Object.assign(this.style, { borderColor: 'white', boxShadow: '0 0 5px var(--rmt-accent, #ffa800)' });
        });

        moduleIcon.addEventListener('mouseleave', function() {
            Object.assign(this.style, { borderColor: 'transparent', boxShadow: 'none' });
        });

        const markAsFailed = () => {
            moduleIcon.classList.add('failed-to-load');
            Object.assign(moduleIcon.style, { background: '#888888', color: '#ffffff' });
            moduleIcon.setAttribute('data-load-failed', 'true');
            textContainer.style.opacity = '0.7';
            const warningIcon = document.createElement('div');
            Object.assign(warningIcon.style, {
                position: 'absolute', bottom: '2px', left: '2px', width: '10px', height: '10px',
                borderRadius: '50%', backgroundColor: 'var(--rmt-danger, #ff0000)', zIndex: '5'
            });
            warningIcon.title = 'Module data failed to load';
            moduleIcon.appendChild(warningIcon);
        };

        if (moduleData) {
            if (!moduleData.filename) moduleData.filename = displayName;
            moduleIcon.moduleData = moduleData;
        } else if (isUploaded) {
            markAsFailed();
        } else {
            // v2: fetch by the manifest file path; legacy: fetch modules/<category>/<filename>.
            const safeCategory = isSafeRelativeAssetPath(category);
            const safeFilename = isSafeRelativeAssetPath(filename);
            const fetchPromise = (meta && meta.file)
                ? fetchModuleFile(meta.file)
                : (!safeCategory || !safeFilename)
                    ? Promise.reject(new Error('Unsafe module path: ' + category + '/' + filename))
                    : fetch('modules/' + encodeModulePath(category) + '/' + encodeModulePath(filename))
                        .then(response => {
                            if (!response.ok) {
                                const altFile = filename.trim().split('/').map(s => s.replace(/\s+/g, '_')).join('/');
                                const altUrl = 'modules/' + encodeModulePath(category) + '/' + encodeModulePath(altFile);
                                return fetch(altUrl);
                            }
                            return response;
                        })
                        .then(response => {
                            if (!response.ok) throw new Error('Network response not ok for ' + filename);
                            return response.json();
                        });
            fetchPromise
                .then((data: unknown) => {
                    if (!isInputScore(data)) throw new Error('Invalid module file');
                    const score: ModuleData = data;
                    score.filename = displayName;
                    moduleIcon.moduleData = score;
                })
                .catch(err => {
                    console.error("Error loading moduleData for", filename, err);
                    markAsFailed();
                });
        }

        moduleIcon.addEventListener('dragstart', function(event) {
            if (!event.dataTransfer) return;
            draggedElement = this;
            draggedElementType = 'module';
            draggedElementCategory = category;
            this.classList.add('dragging');
            this.style.opacity = '0.5';
            if (moduleIcon.moduleData) {
                if (!moduleIcon.moduleData.filename) {
                    moduleIcon.moduleData.filename = filename.replace(/\.json$/i, '');
                }
                activeDragModuleData = moduleIcon.moduleData;
                const jsonData = JSON.stringify(moduleIcon.moduleData);
                event.dataTransfer.setData('application/json', jsonData);
                event.dataTransfer.setData('text/plain', jsonData);
            } else {
                activeDragModuleData = null;
            }
            event.dataTransfer.setData('module/swap', displayName);
            event.dataTransfer.effectAllowed = 'copyMove';
            if (event.dataTransfer.setDragImage) event.dataTransfer.setDragImage(this, 0, 0);
        });
        
        moduleIcon.addEventListener('dragover', function(event) {
            if (draggedElement && draggedElementType === 'module' && draggedElement !== this) {
                event.preventDefault();
                this.classList.add('drag-over');
                Object.assign(this.style, { border: '2px dashed var(--rmt-danger, #ff0000)', backgroundColor: 'rgba(var(--rmt-danger-rgb), 0.2)' });
            }
        });
        
        const tileBaseBg = (tile: LibraryTile) =>
            (tile.moduleMeta && (tile.moduleMeta.family || tile.moduleMeta.ratio)) ? 'transparent' : 'var(--rmt-accent, #ffa800)';

        moduleIcon.addEventListener('dragleave', function() {
            this.classList.remove('drag-over');
            Object.assign(this.style, { border: '1px solid transparent', backgroundColor: tileBaseBg(this) });
        });
        
        moduleIcon.addEventListener('drop', function(event) {
            event.preventDefault();

            const sourceIcon = draggedElement;
            const targetIcon = this;
            if (
                sourceIcon &&
                sourceIcon !== targetIcon &&
                sourceIcon.classList.contains('icon') &&
                targetIcon.classList.contains('icon')
            ) {
                const sourceParent = sourceIcon.parentNode;
                const targetParent = targetIcon.parentNode;
                if (!sourceParent || !targetParent) return;
                const sourceNext = sourceIcon.nextSibling;
                const targetNext = targetIcon.nextSibling;
                targetParent.insertBefore(sourceIcon, targetNext);
                sourceParent.insertBefore(targetIcon, sourceNext);

                const targetCategory = targetIcon.getAttribute('data-category');
                const sourceCategory = sourceIcon.getAttribute('data-category');
                if (targetCategory && sourceCategory && targetCategory !== sourceCategory) {
                    sourceIcon.setAttribute('data-category', targetCategory);
                    targetIcon.setAttribute('data-category', sourceCategory);
                }

                [sourceIcon, targetIcon].forEach(icon => {
                    icon.classList.remove('drag-over');
                    icon.style.border = '1px solid transparent';
                    icon.style.backgroundColor = tileBaseBg(icon as LibraryTile);
                });

                saveUIStateToLocalStorage();
                return;
            }

            if (this.classList.contains('empty-placeholder') && draggedElement && draggedElementType === 'module' && draggedElement !== this) {
                const targetParent = this.parentElement;
                if (!targetParent) return;
                const targetCategory = this.getAttribute('data-category');
                targetParent.appendChild(draggedElement);
                if (targetCategory) draggedElement.setAttribute('data-category', targetCategory);
                if (typeof ensurePlaceholdersAtEnd === 'function') ensurePlaceholdersAtEnd();
                saveUIStateToLocalStorage();
                return;
            }
        });
        
        moduleIcon.addEventListener('dragend', function() {
            this.classList.remove('dragging');
            this.style.opacity = '1';
            draggedElement = null;
            draggedElementType = null;
            draggedElementCategory = null;
            activeDragModuleData = null;
            try { eventBus.emit('library:dragPreview', { active: false }); } catch {}
            document.querySelectorAll<LibraryTile>('.icon').forEach(icon => {
                if (icon.classList.contains('empty-placeholder')) {
                    icon.style.border = '';
                } else if (!icon.classList.contains('category-label')) {
                    Object.assign(icon.style, { border: '1px solid transparent', backgroundColor: tileBaseBg(icon) });
                }
            });
        });

        moduleIcon.addEventListener('pointerdown', function(e) {
            if (e.pointerType !== 'touch') return;
            e.preventDefault();
            const startX = e.clientX, startY = e.clientY;
            let dragStarted = false, ghost: HTMLElement | null = null;
            moduleIcon.setPointerCapture(e.pointerId);
        
            function onPointerMove(ev: PointerEvent) {
                const deltaX = Math.abs(ev.clientX - startX), deltaY = Math.abs(ev.clientY - startY);
                if (!dragStarted && (deltaX > 5 || deltaY > 5)) {
                    dragStarted = true;
                    draggedElement = moduleIcon;
                    draggedElementType = 'module';
                    draggedElementCategory = category;
                    moduleIcon.classList.add('dragging');
                    moduleIcon.style.opacity = '0.5';
                    const ghostSize = getIconSizePx();
                    ghost = document.createElement('div');
                    Object.assign(ghost.style, {
                        position: 'fixed', width: ghostSize + 'px', height: ghostSize + 'px', display: 'flex',
                        alignItems: 'center', justifyContent: 'center', fontFamily: "'Roboto Mono', monospace",
                        fontSize: '10px', color: '#151525', borderRadius: Math.round(ghostSize * 0.14) + 'px',
                        boxShadow: '0 2px 6px rgba(0,0,0,0.5)', zIndex: '9999', pointerEvents: 'none', opacity: '0.6',
                        overflow: 'hidden'
                    });
                    if (moduleIcon.moduleMeta) {
                        renderModuleIcon(ghost, moduleIcon.moduleMeta, ghostSize, { showCents: getShowCents(), name: displayName });
                    } else {
                        ghost.textContent = displayName;
                        ghost.style.background = 'var(--rmt-accent, #ffa800)';
                    }
                    document.body.appendChild(ghost);
                }
                if (dragStarted && ghost) {
                    const gh = (ghost.offsetWidth || getIconSizePx()) / 2;
                    ghost.style.left = (ev.clientX - gh) + 'px';
                    ghost.style.top = (ev.clientY - gh) + 'px';
                    const elemBelow = document.elementFromPoint(ev.clientX, ev.clientY);
                    document.querySelectorAll<HTMLElement>('.drag-over').forEach(el => {
                        el.classList.remove('drag-over');
                        if (el.classList.contains('icon') && !el.classList.contains('category-label')) {
                            if (el.classList.contains('empty-placeholder')) {
                                el.style.border = '2px dashed #ffffff';
                            } else {
                                Object.assign(el.style, { border: '1px solid transparent', backgroundColor: 'var(--rmt-accent, #ffa800)' });
                            }
                        }
                    });
                    if (elemBelow) {
                        const targetIcon = elemBelow.closest<LibraryTile>('.icon');
                        if (targetIcon && targetIcon !== moduleIcon) {
                            targetIcon.classList.add('drag-over');
                            if (!targetIcon.classList.contains('category-label')) {
                                Object.assign(targetIcon.style, { border: '2px dashed var(--rmt-danger, #ff0000)', backgroundColor: 'rgba(var(--rmt-danger-rgb), 0.2)' });
                            }
                        }
                        const noteTarget = elemBelow.closest<HTMLElement>('[data-note-id]');
                        if (noteTarget) noteTarget.classList.add('drag-over');
                        if (!targetIcon && moduleIcon.moduleData) {
                            try { eventBus.emit('library:dragPreview', { active: true, moduleData: moduleIcon.moduleData, clientX: ev.clientX, clientY: ev.clientY }); } catch {}
                        } else {
                            try { eventBus.emit('library:dragPreview', { active: false }); } catch {}
                        }
                    }
                }
            }
        
            function onPointerUp(ev: PointerEvent) {
                try { moduleIcon.releasePointerCapture(e.pointerId); } catch (err) {}
                if (ghost && ghost.parentNode) { ghost.parentNode.removeChild(ghost); ghost = null; }
                document.querySelectorAll<HTMLElement>('.drag-over').forEach(el => {
                    el.classList.remove('drag-over');
                    if (el.classList.contains('icon') && !el.classList.contains('category-label')) {
                        if (el.classList.contains('empty-placeholder')) {
                            el.style.border = '2px dashed #ffffff';
                        } else {
                            Object.assign(el.style, { border: '1px solid transparent', backgroundColor: 'var(--rmt-accent, #ffa800)' });
                        }
                    }
                });
                if (dragStarted) {
                    const elemBelow = document.elementFromPoint(ev.clientX, ev.clientY);
                    if (elemBelow) {
                        const targetIcon = elemBelow.closest<LibraryTile>('.icon');
                        if (targetIcon && targetIcon !== moduleIcon) {
                            if (targetIcon.classList.contains('empty-placeholder')) {
                                const targetParent = targetIcon.parentNode;
                                const targetCategory = targetIcon.getAttribute('data-category');
                                if (!targetParent || !targetCategory) return;
                                const draggedParent = moduleIcon.parentNode;
                                targetParent.appendChild(moduleIcon);
                                moduleIcon.setAttribute('data-category', targetCategory);
                                ensurePlaceholdersAtEnd();
                                saveUIStateToLocalStorage();
                            } else {
                                const draggedParent = moduleIcon.parentNode;
                                const targetParent = targetIcon.parentNode;
                                if (!draggedParent || !targetParent) return;
                                const draggedNext = moduleIcon.nextElementSibling;
                                const targetNext = targetIcon.nextElementSibling;
                                if (draggedNext === targetIcon) {
                                    draggedParent.insertBefore(targetIcon, moduleIcon);
                                } else if (targetNext === moduleIcon) {
                                    targetParent.insertBefore(moduleIcon, targetIcon);
                                } else {
                                    draggedParent.insertBefore(targetIcon, draggedNext);
                                    targetParent.insertBefore(moduleIcon, targetNext);
                                }
                                const targetCategory = targetIcon.getAttribute('data-category');
                                const draggedCategory = moduleIcon.getAttribute('data-category');
                                if (draggedCategory && targetCategory && draggedCategory !== targetCategory) {
                                    moduleIcon.setAttribute('data-category', targetCategory);
                                    targetIcon.setAttribute('data-category', draggedCategory);
                                }
                                ensurePlaceholdersAtEnd();
                                saveUIStateToLocalStorage();
                            }
                        } else {
    if (moduleIcon.moduleData) {
        let noteId = null;
        try {
            const noteTarget = elemBelow && elemBelow.closest ? elemBelow.closest<HTMLElement>('[data-note-id]') : null;
            if (noteTarget) {
                const raw = noteTarget.getAttribute('data-note-id');
                if (raw != null) noteId = Number(raw);
            }
        } catch {}
        try {
            eventBus.emit('player:importModuleAtTarget', {
                targetNoteId: noteId,
                moduleData: moduleIcon.moduleData,
                clientX: ev.clientX,
                clientY: ev.clientY
            });
        } catch {}
    }
}
                    }
                }
                try { eventBus.emit('library:dragPreview', { active: false }); } catch {}
                moduleIcon.classList.remove('dragging');
                moduleIcon.style.opacity = '1';
                draggedElement = null;
                draggedElementType = null;
                draggedElementCategory = null;
                document.removeEventListener('pointermove', onPointerMove);
                document.removeEventListener('pointerup', onPointerUp);
                document.removeEventListener('pointercancel', onPointerUp);
            }
        
            document.addEventListener('pointermove', onPointerMove);
            document.addEventListener('pointerup', onPointerUp);
            document.addEventListener('pointercancel', onPointerUp);
        });
        return moduleIcon;
    }

    function showReloadDefaultsConfirmation() {
        const overlay = document.createElement('div');
        overlay.className = 'delete-confirm-overlay';
        const modal = document.createElement('div');
        modal.className = 'delete-confirm-modal';
        const message = document.createElement('p');
        message.innerHTML = "This will <span style='color: var(--rmt-danger, #ff0000);'>remove any changes</span> to the UI, this action is <span style='color: var(--rmt-danger, #ff0000);'>irreversible</span>, are you sure you wish to proceed?";
        const btnContainer = document.createElement('div');
        btnContainer.className = 'modal-btn-container';
        const yesButton = document.createElement('button');
        yesButton.textContent = 'Yes, Reload Defaults';
        Object.assign(yesButton.style, { backgroundColor: 'var(--rmt-danger, #ff0000)', color: '#fff', border: 'none', padding: '10px 20px', borderRadius: '4px', cursor: 'pointer', marginRight: '10px' });
        const cancelButton = document.createElement('button');
        cancelButton.textContent = 'Cancel';
        Object.assign(cancelButton.style, { backgroundColor: '#add8e6', color: '#000', border: 'none', padding: '10px 20px', borderRadius: '4px', cursor: 'pointer' });
        yesButton.addEventListener('click', function() { reloadModuleIcons(); document.body.removeChild(overlay); });
        cancelButton.addEventListener('click', function() { document.body.removeChild(overlay); });
        overlay.addEventListener('click', function(e) { if (e.target === overlay) document.body.removeChild(overlay); });
        btnContainer.appendChild(yesButton);
        btnContainer.appendChild(cancelButton);
        modal.appendChild(message);
        modal.appendChild(btnContainer);
        overlay.appendChild(modal);
        document.body.appendChild(overlay);
    }

    function showRemoveModuleConfirmation(moduleIcon: HTMLElement, moduleName: string) {
        const overlay = document.createElement('div');
        overlay.className = 'delete-confirm-overlay';
        const modal = document.createElement('div');
        modal.className = 'delete-confirm-modal';
        const message = document.createElement('p');
        // SECURITY: Escape moduleName to prevent XSS
        message.innerHTML = `Are you sure you want to <span style='color: var(--rmt-danger, #ff0000);'>remove</span> the module "<span style='color: var(--rmt-accent, #ffa800);'>${escapeHtml(moduleName)}</span>" from the menu?`;
        const btnContainer = document.createElement('div');
        btnContainer.className = 'modal-btn-container';
        const yesButton = document.createElement('button');
        yesButton.textContent = 'Yes, Remove';
        Object.assign(yesButton.style, { backgroundColor: 'var(--rmt-danger, #ff0000)', color: '#fff', border: 'none', padding: '10px 20px', borderRadius: '4px', cursor: 'pointer', marginRight: '10px' });
        const cancelButton = document.createElement('button');
        cancelButton.textContent = 'Cancel';
        Object.assign(cancelButton.style, { backgroundColor: '#add8e6', color: '#000', border: 'none', padding: '10px 20px', borderRadius: '4px', cursor: 'pointer' });
        yesButton.addEventListener('click', function() {
            if (moduleIcon && moduleIcon.parentNode) {
                moduleIcon.parentNode.removeChild(moduleIcon);
                const category = moduleIcon.getAttribute('data-category');
                if (!category) return;
                const categoryContainer = categoryContainers.find(container => 
                    container.querySelector<HTMLElement>('.category-label')?.getAttribute('data-category') === category);
                if (categoryContainer) {
                    const moduleIcons = categoryContainer.querySelectorAll<LibraryTile>('.icon:not(.empty-placeholder)');
                    if (moduleIcons.length === 0) {
                        if (categoryContainer.querySelectorAll<HTMLElement>('.empty-placeholder').length === 0) {
                            const emptyPlaceholder = createEmptyPlaceholder(category);
                            categoryContainer.appendChild(emptyPlaceholder);
                        }
                    }
                }
            }
            document.body.removeChild(overlay);
        });
        cancelButton.addEventListener('click', function() { document.body.removeChild(overlay); });
        overlay.addEventListener('click', function(e) { if (e.target === overlay) document.body.removeChild(overlay); });
        btnContainer.appendChild(yesButton);
        btnContainer.appendChild(cancelButton);
        modal.appendChild(message);
        modal.appendChild(btnContainer);
        overlay.appendChild(modal);
        document.body.appendChild(overlay);
    }

    function showRemoveCategoryConfirmation(sectionContainer: HTMLElement, categoryName: string) {
        const overlay = document.createElement('div');
        overlay.className = 'delete-confirm-overlay';
        const modal = document.createElement('div');
        modal.className = 'delete-confirm-modal';
        const message = document.createElement('p');
        // SECURITY: Escape categoryName to prevent XSS
        message.innerHTML = `Are you sure you want to <span style='color: var(--rmt-danger, #ff0000);'>remove</span> the category "<span style='color: var(--rmt-accent, #ffa800);'>${escapeHtml((categoryName || '').toUpperCase())}</span>" and all its icons from the menu?`;
        const btnContainer = document.createElement('div');
        btnContainer.className = 'modal-btn-container';
        const yesButton = document.createElement('button');
        yesButton.textContent = 'Yes, Remove Category';
        Object.assign(yesButton.style, { backgroundColor: 'var(--rmt-danger, #ff0000)', color: '#fff', border: 'none', padding: '10px 20px', borderRadius: '4px', cursor: 'pointer', marginRight: '10px' });
        const cancelButton = document.createElement('button');
        cancelButton.textContent = 'Cancel';
        Object.assign(cancelButton.style, { backgroundColor: '#add8e6', color: '#000', border: 'none', padding: '10px 20px', borderRadius: '4px', cursor: 'pointer' });

        yesButton.addEventListener('click', function() {
            try {
                if (sectionContainer && sectionContainer.parentNode) {
                    const container = sectionContainer.parentNode;
                    // Take the section's own divider with it. For the last section that
                    // is the divider above the action buttons, so fall back to the one
                    // above the section instead — never leave two stacked or none.
                    const next = sectionContainer.nextElementSibling;
                    const prev = sectionContainer.previousElementSibling;
                    const isSep = (el: Element | null) => !!(el && el.classList && el.classList.contains('separator'));
                    const nextSection = next && next.nextElementSibling;
                    const divider = (isSep(next) && nextSection && nextSection.classList.contains('library-section'))
                        ? next
                        : (isSep(prev) ? prev : (isSep(next) ? next : null));

                    container.removeChild(sectionContainer);
                    if (divider && divider.parentNode === container) container.removeChild(divider);

                    const idx = categoryContainers.indexOf(sectionContainer);
                    if (idx !== -1) categoryContainers.splice(idx, 1);

                    ensurePlaceholdersAtEnd();
                    normalizeLayoutSeparators();
                    refreshSectionCounts();
                    updateSectionFlow();
                    updateMaxHeight();
                    saveUIStateToLocalStorage();
                }
            } catch (e) {}
            document.body.removeChild(overlay);
        });
        cancelButton.addEventListener('click', function() { document.body.removeChild(overlay); });
        overlay.addEventListener('click', function(e) { if (e.target === overlay) document.body.removeChild(overlay); });

        btnContainer.appendChild(yesButton);
        btnContainer.appendChild(cancelButton);
        modal.appendChild(message);
        modal.appendChild(btnContainer);
        overlay.appendChild(modal);
        document.body.appendChild(overlay);
    }

    function reloadModuleIcons() {
        moduleDropMode = defaultModuleDropMode;
        backwardPitchAnchor = 'resolve';
        userHasResizedBar = false;
        hasAppliedDefaultHeight = false;
        syncDropModeButtons();
        try { eventBus.emit('library:dropModeChanged', { mode: moduleDropMode }); } catch {}
        domCache.iconsContainer.innerHTML = '';
        categoryContainers = [];
        libraryManifest = null; // bust the in-memory cache so a fresh manifest is fetched
        clearUIStateFromLocalStorage();
        loadModuleIcons();
    }

    function ensurePlaceholdersAtEnd() {
        categoryContainers.forEach(container => {
            if (!container) return;
            const categoryLabel = container.querySelector<HTMLElement>('.category-label');
            if (!categoryLabel) return;
            const category = categoryLabel.getAttribute('data-category');
            if (!category) return;
            const placeholders = container.querySelectorAll<HTMLElement>('.empty-placeholder');
            if (placeholders.length > 1) {
                for (let i = 0; i < placeholders.length - 1; i++) {
                    container.removeChild(placeholders[i]);
                }
            }
            if (placeholders.length === 1) container.appendChild(placeholders[0]);
            if (placeholders.length === 0) {
                const emptyPlaceholder = createEmptyPlaceholder(category);
                container.appendChild(emptyPlaceholder);
            }
            const moduleIcons = container.querySelectorAll<LibraryTile>('.icon:not(.empty-placeholder):not(.category-label)');
            if (moduleIcons.length === 0) {
                if (container.querySelectorAll<HTMLElement>('.empty-placeholder').length === 0) {
                    const emptyPlaceholder = createEmptyPlaceholder(category);
                    container.appendChild(emptyPlaceholder);
                }
            }
        });
    }

    // Remove duplicate separators and leading extras after dynamic changes (delete/add categories)
    function normalizeLayoutSeparators() {
        const container = domCache.iconsContainer;
        if (!container) return;

        // Remove leading separators, and collapse consecutive separators
        const children = Array.from(container.children);
        let lastWasSeparator = false;
        for (let i = 0; i < children.length; i++) {
            const el = children[i];
            const isSeparator = !!(el.classList && el.classList.contains('separator'));
            if (isSeparator) {
                if (lastWasSeparator) {
                    container.removeChild(el);
                    // Adjust index because NodeList changed
                    i--;
                    continue;
                }
                lastWasSeparator = true;
            } else {
                lastWasSeparator = false;
            }
        }

        // Remove a separator if it's the very first element
        const first = container.firstElementChild;
        if (first && first.classList && first.classList.contains('separator')) {
            container.removeChild(first);
        }

        // Remove a separator if it's directly before another separator (robustness if DOM changed since first pass)
        let found = true;
        while (found) {
            found = false;
            const kids = Array.from(container.children);
            for (let i = 1; i < kids.length; i++) {
                const prev = kids[i - 1];
                const curr = kids[i];
                if (
                    prev.classList && prev.classList.contains('separator') &&
                    curr.classList && curr.classList.contains('separator')
                ) {
                    container.removeChild(curr);
                    found = true;
                    break;
                }
            }
        }
    }

    function createActionButtons() {
        const buttonsContainer = document.createElement('div');
        buttonsContainer.className = 'library-actions-row';
        Object.assign(buttonsContainer.style, { display: 'flex', justifyContent: 'space-between', padding: '10px 4px', marginTop: '10px', gap: '10px', flex: '0 0 100%', boxSizing: 'border-box' });
        
        const createButton = (text: string, color: string, action: () => void) => {
            const button = document.createElement('div');
            button.textContent = text;
            Object.assign(button.style, {
                padding: '8px 12px', border: `1px solid ${color}`, borderRadius: '4px', color: color,
                cursor: 'pointer', textAlign: 'center', flex: '1', fontFamily: "'Roboto Mono', monospace",
                fontSize: '14px', transition: 'background-color 0.3s, color 0.3s', backgroundColor: 'transparent',
                display: 'flex', alignItems: 'center', justifyContent: 'center'
            });
            button.addEventListener('mouseenter', function() {
                this.style.backgroundColor = color;
                this.style.color = color === 'var(--rmt-danger, #ff0000)' ? '#fff' : '#151525';
            });
            button.addEventListener('mouseleave', function() {
                this.style.backgroundColor = 'transparent';
                this.style.color = color;
            });
            button.addEventListener('click', action);
            return button;
        };
        
        buttonsContainer.appendChild(createButton('Save UI', 'var(--rmt-accent, #ffa800)', saveUIState));
        buttonsContainer.appendChild(createButton('Load UI', 'var(--rmt-accent, #ffa800)', loadUIState));

        const onAddCategory = () => {
            try {
                const name = (prompt('Enter category name') || '').trim();
                if (!name) return;
                const displayName = name.toUpperCase();
                const slug = name.toLowerCase().trim()
                    .replace(/\s+/g, '-')
                    .replace(/[^a-z0-9\-_]/g, '');
                if (!slug) {
                    showNotification('Invalid category name', 'error');
                    return;
                }

                const iconsContainer = domCache.iconsContainer;
                if (!iconsContainer) return;

                const sectionContainer = createSectionContainer();
                categoryContainers.push(sectionContainer);

                const labelIcon = createLabelIcon(displayName, slug);
                sectionContainer.appendChild(labelIcon);

                const emptyPlaceholder = createEmptyPlaceholder(slug);
                sectionContainer.appendChild(emptyPlaceholder);

                // Insert before the final separator + action buttons, with its own
                // divider so it is separated from the section above it.
                const actionButtons = iconsContainer.lastElementChild;
                const sep = actionButtons && actionButtons.previousElementSibling && actionButtons.previousElementSibling.classList && actionButtons.previousElementSibling.classList.contains('separator')
                    ? actionButtons.previousElementSibling
                    : null;
                const before = sep || actionButtons;

                if (before) {
                    iconsContainer.insertBefore(createSectionSeparator(), before);
                    iconsContainer.insertBefore(sectionContainer, before);
                } else {
                    // Fallback: append at end
                    iconsContainer.appendChild(createSectionSeparator());
                    iconsContainer.appendChild(sectionContainer);
                }

                ensurePlaceholdersAtEnd();
                normalizeLayoutSeparators();
                refreshSectionCounts();
                updateSectionFlow();
                saveUIStateToLocalStorage();
                updateMaxHeight();
                showNotification(`Category "${displayName}" added`, 'success');
            } catch (e) {}
        };

        buttonsContainer.appendChild(createButton('Add Category', 'var(--rmt-accent, #ffa800)', onAddCategory));
        buttonsContainer.appendChild(createButton('Reload Defaults', 'var(--rmt-danger, #ff0000)', showReloadDefaultsConfirmation));

        return buttonsContainer;
    }

    // A section row (label + module icons + trailing placeholder). Layout lives in
    // .library-section (injectLibraryStyle) rather than inline styles, so code that
    // shows/hides a section can toggle a class without clobbering `display: flex`.
    function createSectionContainer() {
        const sectionContainer = document.createElement('div');
        sectionContainer.classList.add('library-section');
        return sectionContainer;
    }

    function createSectionSeparator() {
        const separator = document.createElement('div');
        separator.classList.add('separator');
        // Rely on CSS (.separator { height: 1px; border-bottom: 1px dotted var(--rmt-accent, #ffa800); })
        // to draw a single line. Do not add a top border here to avoid double lines.
        Object.assign(separator.style, { width: '100%', opacity: '0.3', marginTop: '0px', marginBottom: '0px' });
        return separator;
    }

    // Ensure a valid viewport meta exists (touch panning is controlled via CSS touch-action).
    function ensureLibraryViewport() {
        const metaTag = document.querySelector('meta[name="viewport"]');
        if (!metaTag) {
            const newMeta = document.createElement('meta');
            newMeta.name = 'viewport';
            newMeta.content = 'width=device-width, initial-scale=1.0';
            document.head.appendChild(newMeta);
        }
    }

    // Append a section container (label + module icons + trailing placeholder) plus
    // its breaker and separator to the icons container. Shared by both build paths.
    function appendSection(iconsContainer: HTMLElement, { id, label, buildItems }: {id: string; label: string; buildItems: (container: HTMLElement) => void}, index: number, count: number) {
        const sectionContainer = createSectionContainer();
        categoryContainers.push(sectionContainer);
        const labelIcon = createLabelIcon(label || id, id);
        sectionContainer.appendChild(labelIcon);
        buildItems(sectionContainer);
        const emptyPlaceholder = createEmptyPlaceholder(id);
        sectionContainer.appendChild(emptyPlaceholder);
        iconsContainer.appendChild(sectionContainer);
        if (index < count - 1) iconsContainer.appendChild(createSectionSeparator());
        return sectionContainer;
    }

    // v2 path: build sections directly from the manifest (all metadata is inline).
    function buildSectionsFromManifest(sections: LibrarySection[]) {
        const iconsContainer = domCache.iconsContainer;
        sections.forEach((section, index) => {
            appendSection(iconsContainer, {
                id: section.id,
                label: section.label,
                buildItems: (container) => {
                    (section.items || []).forEach(item => {
                        const filename = item.file.split('/').pop()!;
                        const icon = createModuleIcon(section.id, filename, null, item);
                        container.appendChild(icon);
                    });
                }
            }, index, sections.length);
        });
        finalizeLibraryLayout();
    }

    // Legacy path: per-category index.json arrays (kept as a fallback for when
    // the top-level v2 manifest is missing or itself an Array).
    function buildSectionsLegacy() {
        const iconsContainer = domCache.iconsContainer;
        const categories = ['intervals', 'chords', 'melodies', 'custom'];
        categories.forEach((category, index) => {
            const sectionContainer = createSectionContainer();
            categoryContainers.push(sectionContainer);
            const labelIcon = createLabelIcon(category, category);
            sectionContainer.appendChild(labelIcon);
            fetch('modules/' + category + '/index.json')
                .then(response => {
                    if (!response.ok) throw new Error('Network response not ok for category ' + category);
                    return response.json();
                })
                .then((fileList: unknown) => {
                    if (!Array.isArray(fileList) || !fileList.every(item => typeof item === 'string')) throw new Error('Invalid category index');
                    const existingPlaceholders = sectionContainer.querySelectorAll<HTMLElement>('.empty-placeholder');
                    existingPlaceholders.forEach(placeholder => sectionContainer.removeChild(placeholder));
                    fileList.forEach((filename: string) => {
                        const icon = createModuleIcon(category, filename);
                        sectionContainer.appendChild(icon);
                    });
                    const emptyPlaceholder = createEmptyPlaceholder(category);
                    sectionContainer.appendChild(emptyPlaceholder);
                    setTimeout(updateMaxHeight, 100);
                })
                .catch(err => {
                    console.error("Error fetching category index for", category, err);
                    const existingPlaceholders = sectionContainer.querySelectorAll<HTMLElement>('.empty-placeholder');
                    if (existingPlaceholders.length === 0) {
                        const emptyPlaceholder = createEmptyPlaceholder(category);
                        sectionContainer.appendChild(emptyPlaceholder);
                    }
                });
            iconsContainer.appendChild(sectionContainer);
                if (index < categories.length - 1) {
                iconsContainer.appendChild(createSectionSeparator());
            }
        });
        finalizeLibraryLayout();
    }

    // Append the action buttons + normalize separators. Shared by both build paths.
    function finalizeLibraryLayout() {
        const iconsContainer = domCache.iconsContainer;
        const actionButtons = createActionButtons();
        iconsContainer.appendChild(createSectionSeparator());
        iconsContainer.appendChild(actionButtons);
        normalizeLayoutSeparators();
        refreshSectionCounts();
        updateSectionFlow();
    }

    function loadModuleIcons() {
        const iconsContainer = domCache.iconsContainer;
        if (!iconsContainer) return;
        iconsContainer.innerHTML = '';
        categoryContainers = [];
        ensureLibraryViewport();
        loadLibraryManifest().then(manifest => {
            if (manifest) {
                buildSectionsFromManifest(manifest.sections);
            } else {
                buildSectionsLegacy();
            }
            injectLibraryStyle();
            ensureToolbar();
            setTimeout(() => { updateMaxHeight(); applyDefaultOpenHeight(); }, 100);
        });
    }

    function injectLibraryStyle() {
        if (document.getElementById('rmt-library-style')) return;
        const style = document.createElement('style');
        style.id = 'rmt-library-style';
        style.textContent = `
            .icon { position: relative; }
            .icon > div:first-child { width: 100%; height: 100%; display: flex; align-items: center; justify-content: center; text-align: center; padding: 0; }
            .icon.dragging, .category-label.dragging { opacity: 0.5; }
            .icon.drag-over, .category-label.drag-over, .empty-placeholder.drag-over { border: 2px dashed var(--rmt-danger, #ff0000) !important; background-color: rgba(var(--rmt-danger-rgb), 0.1); }
            .icons-wrapper { overflow-y: scroll; overflow-x: hidden; scrollbar-gutter: stable both-edges; }
            /* No margin: it would make an expanded row taller than the icons in it, so
               collapsing a section (which hides the placeholder) would change the row
               height. Spacing comes from the container/section gap alone. */
            .empty-placeholder { box-sizing: border-box; background: transparent; cursor: pointer; margin: 0; display: flex; align-items: center; justify-content: center; opacity: 0.7; transition: opacity 0.3s, border-color 0.3s, background-color 0.3s; }
            .empty-placeholder:hover { opacity: 1; border-color: var(--rmt-accent, #ffa800); background-color: rgba(var(--rmt-accent-rgb), 0.1); }
            /* The × is centred on the corner arc's centre (its top/right offsets are set
               in JS from the icon's corner radius) so it never clips on large icons.
               Flex-centred with a fixed box + centre transform-origin, so :hover grows it
               in place instead of nudging it around. */
            .module-delete-btn, .category-delete-btn {
                position: absolute; display: flex; align-items: center; justify-content: center;
                line-height: 1; font-weight: bold; text-align: center; color: var(--rmt-danger, #ff0000);
                background: transparent !important; border-radius: 0; cursor: pointer; pointer-events: auto;
                transform-origin: 50% 50%; transition: transform 0.15s ease, text-shadow 0.15s ease;
            }
            .module-delete-btn { z-index: 10; }
            .category-delete-btn { z-index: 12; }
            .module-delete-btn:hover, .category-delete-btn:hover {
                transform: scale(1.25); color: var(--rmt-danger, #ff0000);
                text-shadow: 0 0 3px rgba(var(--rmt-danger-rgb), 0.5); background-color: transparent !important;
            }
            .category-label { touch-action: none; -webkit-touch-callout: none; -webkit-user-select: none; user-select: none; }
            .icons-wrapper { -webkit-overflow-scrolling: touch; }
            .icons-wrapper.dragging { overflow: hidden !important; }
            .buttonsContainer div { display: flex; align-items: center; justify-content: center; text-align: center; }
            /* Layout of a section lives here, NOT in an inline style: search hides
               sections with a class, and an inline display would be wiped by a
               style.display = '' reset (dropping the section to display:block, i.e.
               one icon per row). */
            .library-section { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; flex: 0 0 100%; box-sizing: border-box; }
            /* A collapsed section is just its label chip, so it no longer claims a
               full row — consecutive chips pack onto shared rows (see updateSectionFlow). */
            .library-section.section-collapsed { flex: 0 0 auto; }
            .library-hidden { display: none !important; }
            .section-collapsed .icon { display: none !important; }
            .category-collapse-chevron { line-height: 1; }
            /* Module count on a collapsed chip, so it still says what's inside. */
            .category-label::after { content: attr(data-count); display: none; }
            .section-collapsed .category-label::after {
                display: inline-flex; align-items: center; justify-content: center;
                margin-left: 0.5em; padding: 0 0.4em; min-width: 1.1em; height: 1.4em;
                border-radius: 999px; font-size: 0.75em; line-height: 1;
                background: rgba(var(--rmt-accent-rgb), 0.18);
                border: 1px solid rgba(var(--rmt-accent-rgb), 0.45);
            }
            /* Clips the bar's contents so dragging it shut closes over the toolbar
               too, without clipping the pull-tab that hangs below the bar. */
            .library-body { position: relative; flex: 1 1 auto; min-height: 0; overflow: hidden; display: flex; flex-direction: column; }
            /* Chrome, not content: it overlays the top of the scroll area (which is
               padded to match) rather than scrolling with it, so it never moves. The row
               itself is invisible and transparent to the pointer — only its controls are
               there — so a module peeking out between them can still be grabbed.
               z-index sits above the delete × buttons (10/12), or the controls would have
               them punching through unblurred while the icons behind are frosted. */
            .library-toolbar { position: absolute; top: 0; left: 0; right: 0; z-index: 30; display: flex; align-items: center; gap: 6px; padding: 6px 8px; margin: 0; box-sizing: border-box; background: transparent; pointer-events: none; }
            /* The right-end cluster: drop-mode pair, then undo/redo. The drop group
               carries the auto margin that pins the cluster right; the tool group's own
               margin (on top of the row's 6px gap) is what visually separates the two
               pairs, so start/end cannot be misread as more history buttons. Both are
               inert, like the row: only the buttons inside them take the pointer. */
            .library-drop-group { margin-left: auto; display: flex; align-items: center; gap: 5px; pointer-events: none; }
            .library-drop-caption { font-family: 'Roboto Mono', monospace; font-size: 9.5px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.08em; color: var(--rmt-accent, #ffa800); background: rgba(var(--rmt-bg-rgb), 0.52); backdrop-filter: blur(2px); -webkit-backdrop-filter: blur(2px); padding: 3px 6px; border-radius: 5px; opacity: 0.85; white-space: nowrap; }
            .library-seg { pointer-events: auto; display: inline-flex; align-items: center; height: 30px; padding: 2px; box-sizing: border-box; border-radius: 7px; border: 1px solid var(--rmt-surface-border, rgba(255,168,0,0.4)); background: rgba(var(--rmt-bg-rgb), 0.56); backdrop-filter: blur(2.5px); -webkit-backdrop-filter: blur(2.5px); gap: 2px; }
            .library-seg-btn { display: inline-flex; align-items: center; justify-content: center; gap: 4px; height: 24px; padding: 0 8px; border: 1px solid transparent; border-radius: 5px; background: transparent; color: var(--rmt-text-secondary, rgba(255,205,120,0.84)); font-family: 'Roboto Mono', monospace; font-size: 10.5px; font-weight: 600; letter-spacing: 0.01em; cursor: pointer; white-space: nowrap; transition: background-color 0.14s ease, color 0.14s ease, border-color 0.14s ease; }
            .library-seg-btn svg { width: 14px; height: 14px; flex-shrink: 0; display: block; }
            .library-seg-btn:hover:not(.active) { color: var(--rmt-accent, #ffa800); background: rgba(var(--rmt-accent-rgb), 0.16); }
            .library-seg-dir .library-seg-btn.active { background: rgba(var(--rmt-accent-rgb, 255, 168, 0), 0.84); color: var(--rmt-bg, #151525); font-weight: 700; }
            .library-seg-edge .library-seg-btn.active { background: rgba(var(--rmt-accent-rgb), 0.22); border-color: rgba(var(--rmt-accent-rgb), 0.72); color: var(--rmt-accent, #ffa800); font-weight: 700; }
            .library-drop-divider { width: 1px; height: 18px; background: rgba(var(--rmt-accent-rgb), 0.34); margin: 0 1px; }
            .library-drop-divider[hidden], .library-pitch-toggle[hidden] { display: none; }
            .library-pitch-toggle { pointer-events: auto; display: inline-flex; align-items: center; gap: 5px; height: 30px; padding: 0 9px; box-sizing: border-box; border-radius: 999px; border: 1px solid var(--rmt-surface-border, rgba(255,255,255,0.24)); background: rgba(var(--rmt-bg-rgb), 0.56); color: var(--rmt-text-secondary, rgba(220,225,235,0.82)); font-family: 'Roboto Mono', monospace; font-size: 10.5px; font-weight: 600; cursor: pointer; white-space: nowrap; backdrop-filter: blur(2.5px); -webkit-backdrop-filter: blur(2.5px); transition: border-color 0.14s ease, background-color 0.14s ease, color 0.14s ease; }
            .library-pitch-toggle svg { width: 13px; height: 13px; flex-shrink: 0; }
            .library-pitch-dot { width: 7px; height: 7px; border-radius: 50%; background: rgba(160,170,185,0.45); flex-shrink: 0; transition: background-color 0.14s ease, box-shadow 0.14s ease; }
            .library-pitch-toggle:hover { border-color: rgba(52, 211, 153, 0.7); color: #d1fae5; }
            .library-pitch-toggle.active { border-color: rgba(52, 211, 153, 0.78); background: rgba(16, 185, 129, 0.18); color: #6ee7b7; }
            .library-pitch-toggle.active .library-pitch-dot { background: #34d399; box-shadow: 0 0 6px rgba(52, 211, 153, 0.85); }
            @media (max-width: 1080px) {
              .library-drop-caption { display: none; }
              .library-pitch-toggle .library-seg-txt { display: none; }
              .library-pitch-toggle { padding: 0 7px; }
              .library-seg-btn { padding: 0 6px; font-size: 10px; }
            }
            @media (max-width: 820px) {
              .library-seg-btn .library-seg-txt { display: none; }
              .library-seg-btn { padding: 0 5px; }
            }
            .library-tool-group { margin-left: 8px; display: flex; align-items: center; gap: 6px; pointer-events: none; }
            /* The painted, clickable parts of the row: frosted, translucent so the icons
               scrolling under them stay faintly readable. 30px tall, like the field, which
               is what keeps the row's height constant (see getToolbarHeight). */
            .library-tool-btn { pointer-events: auto; flex: 0 0 auto; display: inline-flex; align-items: center; justify-content: center; width: 30px; height: 30px; padding: 0; box-sizing: border-box; border-radius: 6px; border: 1px solid var(--rmt-surface-border, rgba(255,168,0,0.4)); background: rgba(var(--rmt-bg-rgb), 0.62); backdrop-filter: blur(2px); -webkit-backdrop-filter: blur(2px); color: var(--rmt-accent, #ffa800); cursor: pointer; -webkit-appearance: none; appearance: none; transition: color 0.2s ease-in-out, border-color 0.2s ease-in-out, background-color 0.2s ease-in-out, opacity 0.2s ease-in-out; }
            .library-tool-btn svg { width: 18px; height: 18px; display: block; }
            .library-tempo { pointer-events: auto; flex: 0 0 auto; display: inline-flex; align-items: center; gap: 8px; height: 30px; padding: 0 10px; box-sizing: border-box; border-radius: 6px; border: 1px solid var(--rmt-surface-border, rgba(255,168,0,0.4)); background: rgba(var(--rmt-bg-rgb), 0.62); backdrop-filter: blur(2px); -webkit-backdrop-filter: blur(2px); transition: border-color 0.2s ease-in-out, background-color 0.2s ease-in-out; }
            .library-tempo:hover, .library-tempo.changed { border-color: var(--rmt-accent, #ffa800); }
            .library-tempo-slider { -webkit-appearance: none; appearance: none; width: 64px; height: 2px; margin: 0; border-radius: 2px; background: var(--rmt-accent, #ffa800); outline: none; cursor: pointer; }
            .library-tempo-slider::-webkit-slider-thumb { -webkit-appearance: none; appearance: none; width: 12px; height: 12px; border-radius: 50%; background: var(--rmt-accent, #ffa800); box-shadow: 0 0 8px rgba(var(--rmt-accent-rgb), 0.6); transition: background-color 0.2s ease-in-out; }
            .library-tempo-slider::-moz-range-thumb { width: 12px; height: 12px; border: none; border-radius: 50%; background: var(--rmt-accent, #ffa800); box-shadow: 0 0 8px rgba(var(--rmt-accent-rgb), 0.6); }
            .library-tempo-slider:active::-webkit-slider-thumb, .library-tempo-slider:hover::-webkit-slider-thumb { background: var(--rmt-danger, #ff0000); box-shadow: 0 0 8px rgba(var(--rmt-danger-rgb), 0.6); }
            .library-tempo-slider:active::-moz-range-thumb, .library-tempo-slider:hover::-moz-range-thumb { background: var(--rmt-danger, #ff0000); }
            .library-tempo-readout { display: inline-flex; flex-direction: column; align-items: center; justify-content: center; line-height: 1; gap: 1px; }
            .library-tempo-value { min-width: 3ch; text-align: center; font-family: 'Roboto Mono', monospace; font-size: 12px; font-variant-numeric: tabular-nums; color: var(--rmt-accent, #ffa800); white-space: nowrap; user-select: none; -webkit-user-select: none; }
            .library-tempo-unit { font-family: 'Roboto Mono', monospace; font-size: 8px; letter-spacing: 0.06em; color: var(--rmt-accent, #ffa800); user-select: none; -webkit-user-select: none; }
            .library-tempo-commit[hidden] { display: none; }
            /* Phones: the row was already full. A shorter slider, and the tempo
               steps aside while the search field is open so the field keeps its width. */
            @media (max-width: 420px) {
              .library-tempo { gap: 6px; padding: 0 8px; }
              .library-tempo-slider { width: 44px; }
            }
            @media (max-width: 600px) {
              .library-toolbar.search-open .library-tempo, .library-toolbar.search-open .library-tempo-commit { display: none; }
            }
            .library-tool-btn:hover:not(:disabled), .library-tool-btn:focus-visible { outline: none; border-color: var(--rmt-accent, #ffa800); background: rgba(var(--rmt-accent-rgb), 0.18); }
            /* Nothing on the stack: dimmed and inert, but still drawn — the row must not
               change shape as history fills up. */
            .library-tool-btn:disabled { opacity: 0.3; cursor: default; }
            /* The magnifier stays lit while the field is unfolded, so the open state reads
               even when the field itself is scrolled behind a wall of icons. */
            .library-toolbar.search-open .library-search-toggle { border-color: var(--rmt-accent, #ffa800); background: rgba(var(--rmt-accent-rgb), 0.18); }
            /* The selected drop mode: solid accent fill with a dark glyph — a state, so it
               must read stronger than the translucent hover wash the other buttons get.
               The :hover selector isn't redundant: the shared hover rule above ties this
               one's specificity, and hovering the lit button must not wash out its fill. */
            .library-drop-btn.active, .library-drop-btn.active:hover { border-color: var(--rmt-accent, #ffa800); background: var(--rmt-accent, #ffa800); color: var(--rmt-bg, #151525); }
            /* The app sets user-select: none on html/body (styles.css), which takes the caret
               and text selection out of any input that does not opt back in. */
            .library-search-input { pointer-events: auto; flex: 0 1 320px; min-width: 0; height: 30px; box-sizing: border-box; padding: 4px 12px; border-radius: 6px; border: 1px solid var(--rmt-surface-border, rgba(255,168,0,0.4)); background: rgba(var(--rmt-bg-rgb), 0.62); backdrop-filter: blur(2px); -webkit-backdrop-filter: blur(2px); color: var(--rmt-text-primary, #ffa800); font-family: 'Roboto Mono', monospace; font-size: 13px; outline: none; -webkit-appearance: none; appearance: none; user-select: text; -webkit-user-select: text;
                transition-property: flex-basis, padding, opacity, border-color, visibility;
                /* visibility gets NO duration, so opening makes the field focusable in the
                   same style recalc as the class change. It has to: setSearchOpen focuses the
                   field synchronously inside the click handler, and a focus() deferred to a
                   later frame loses the user activation that opens the on-screen keyboard on
                   iOS. (Given a duration, visibility still computes as hidden at progress 0
                   and the browser refuses the focus outright.) The delay that hides it lives
                   on the collapsed rule below, so only the CLOSE direction waits. */
                transition-duration: 0.18s, 0.18s, 0.18s, 0.18s, 0s;
                transition-timing-function: ease-in-out;
                transition-delay: 0s; }
            .library-search-input::placeholder { color: var(--rmt-text-secondary, rgba(255,168,0,0.5)); }
            .library-search-input:focus { border-color: var(--rmt-accent, #ffa800); box-shadow: 0 0 0 2px rgba(var(--rmt-accent-rgb), 0.25); }
            /* Folded away: collapsed by WIDTH, never by display or height. The 30px box stays
               in the row (with nothing painted in it), so the row's height — which is the
               icon grid's top inset and part of the pull-tab's fit height — cannot move when
               the field opens. A shrink-only bar (adjustHeightToContent) would not give back
               the height a height-changing row cost it.
               visibility (which is NOT a layout property, so the row still measures 42px) is
               what takes the folded field out of the accessibility tree and out of reach of
               programmatic focus. Without it, opacity:0 alone leaves a screen reader an
               invisible 2px textbox it can focus and type into — filtering the library with
               no field on screen to say why. It is in the transition list so the field still
               fades out rather than vanishing on the first frame. */
            .library-toolbar:not(.search-open) .library-search-input { flex-basis: 0; padding-left: 0; padding-right: 0; border-color: transparent; opacity: 0; visibility: hidden; pointer-events: none; backdrop-filter: none; -webkit-backdrop-filter: none;
                /* Same property order as the base rule: hold the hide back until the field has
                   finished folding away, so it shrinks out rather than blinking out. */
                transition-delay: 0s, 0s, 0s, 0s, 0.18s; }
            /* Touch: the row is absolutely positioned across the WHOLE bar, but the icon
               grid beneath it is inset by the touch scrollbar's 18px gutter. Left
               full-bleed, the right end of the row lands on top of the scrollbar thumb —
               the one thing that has to stay grabbable. Match the grid's inset, so the
               undo/redo buttons stop short of the track. */
            @media (pointer: coarse) {
              .library-toolbar { padding-left: 18px; padding-right: 18px; }
            }
        `;
        document.head.appendChild(style);
    }

    // "Save UI": download the live layout. The payload is captureUIState() — the same
    // one the autosave writes — so the file carries everything the library now has
    // (module metadata, section labels, collapse state, uploads, drop mode) and comes
    // back through the same restore path.
    function saveUIState() {
        try {
            const uiState = captureUIState();
            uiState.exportedAt = new Date().toISOString();
            const jsonString = JSON.stringify(uiState, null, 2);
            const blob = new Blob([jsonString], { type: 'application/json' });
            const a = document.createElement('a');
            a.href = URL.createObjectURL(blob);
            a.download = 'ui-state.json';
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            URL.revokeObjectURL(a.href);
            showNotification('UI state saved successfully!', 'success');
        } catch (error) {
            console.error('Error saving UI state:', error);
            showNotification('Error saving UI state: ' + (error instanceof Error ? error.message : String(error)), 'error');
        }
    }

    // An imported file is untrusted: every module JSON it embeds gets the same check an
    // uploaded .json does, and a module that fails it is stripped of its data rather
    // than being allowed to reach the workspace. Returns how many were rejected.
    function sanitizeImportedState(uiState: LibraryLayout) {
        let rejected = 0;
        for (const cat of uiState.categories) {
            for (const m of (cat.modules || [])) {
                const data = m.moduleData || m.data;
                if (!data || typeof data !== 'object') continue;
                const validation = validateModuleData(data);
                if (validation.valid) continue;
                console.warn(`[Security] Skipping invalid module "${m.name}" from UI state:`, validation.errors);
                m.moduleData = null;
                m.data = null;
                rejected++;
            }
        }
        return rejected;
    }

    function loadUIState() {
        try {
            const fileInput = document.createElement('input');
            fileInput.type = 'file';
            fileInput.accept = '.json';
            fileInput.style.display = 'none';
            fileInput.addEventListener('change', function(event) {
                const file = fileInput.files?.[0];
                if (!file) return;
                const MAX_UI_STATE_BYTES = 10 * 1024 * 1024;
                if (file.size > MAX_UI_STATE_BYTES) {
                    showNotification('UI state file too large (max 10 MB)', 'error');
                    return;
                }
                const reader = new FileReader();
                reader.onload = function(e) {
                    let uiState: unknown;
                    try {
                        const safety = inspectJsonSafety(String(reader.result ?? ''), MAX_UI_STATE_BYTES, 32);
                        if (!safety.ok) {
                            throw new Error(safety.error);
                        }
                        uiState = safety.value;
                        if (!isLibraryLayout(uiState) || uiState.categories.length === 0) {
                            throw new Error('Invalid UI state format');
                        }
                    } catch (error) {
                        console.error('Error parsing UI state:', error);
                        showNotification('Error loading UI state: ' + (error instanceof Error ? error.message : String(error)), 'error');
                        return;
                    }
                    const rejected = sanitizeImportedState(uiState);
                    // persist: an import is a deliberate change to the library, so it has
                    // to outlive the reload — and it must not be left to the autosave,
                    // which would capture the layout mid-build.
                    applyUIState(uiState, { persist: true })
                        .then(ok => {
                            if (!ok) {
                                showNotification('Error loading UI state: no sections to restore', 'error');
                                return;
                            }
                            showNotification(
                                rejected
                                    ? `UI state loaded — ${rejected} invalid module${rejected > 1 ? 's' : ''} skipped`
                                    : 'UI state loaded successfully!',
                                rejected ? 'info' : 'success'
                            );
                        })
                        .catch(error => {
                            console.error('Error applying UI state:', error);
                            showNotification('Error loading UI state: ' + (error instanceof Error ? error.message : String(error)), 'error');
                        });
                };
                reader.readAsText(file);
            });
            document.body.appendChild(fileInput);
            fileInput.click();
            document.body.removeChild(fileInput);
        } catch (error) {
            console.error('Error loading UI state:', error);
            showNotification('Error loading UI state: ' + (error instanceof Error ? error.message : String(error)), 'error');
        }
    }

    function showNotification(message: string, type = 'info') {
        const notification = document.createElement('div');
        notification.textContent = message;
        Object.assign(notification.style, {
            position: 'fixed', bottom: '20px', right: '20px', padding: '10px 20px', borderRadius: '4px',
            zIndex: '9999', fontFamily: "'Roboto Mono', monospace", fontSize: '14px', transition: 'opacity 0.3s ease-in-out'
        });
        if (type === 'success') {
            Object.assign(notification.style, { backgroundColor: 'rgba(0, 255, 0, 0.8)', color: '#000' });
        } else if (type === 'error') {
            Object.assign(notification.style, { backgroundColor: 'rgba(var(--rmt-danger-rgb), 0.8)', color: '#fff' });
        } else {
            Object.assign(notification.style, { backgroundColor: 'rgba(var(--rmt-accent-rgb), 0.8)', color: '#000' });
        }
        document.body.appendChild(notification);
        setTimeout(() => {
            notification.style.opacity = '0';
            setTimeout(() => {
                if (notification.parentNode) document.body.removeChild(notification);
            }, 300);
        }, 3000);
    }

    return {
        init: init,
        resize: resize,
        updateMaxHeight: updateMaxHeight,
        reloadModuleIcons: reloadModuleIcons,
        saveUIState: saveUIState,
        loadUIState: loadUIState,
        saveUIStateToLocalStorage: saveUIStateToLocalStorage,
        loadUIStateFromLocalStorage: loadUIStateFromLocalStorage,
        clearUIStateFromLocalStorage: clearUIStateFromLocalStorage,
        addCustomModule: addCustomModule,
        addModuleToCategory: addModuleToCategory,
        listCategories: listCategories,
        refreshDefaultHeight: refreshDefaultHeight,
        expandForSearch: expandForSearch,
        getDraggedModuleData: () => activeDragModuleData,
        notify: showNotification,
        getModuleDropMode: () => moduleDropMode,
        setModuleDropMode: setModuleDropMode,
        getBackwardPitchAnchor: () => backwardPitchAnchor,
        setBackwardPitchAnchor: (v: BackwardPitchAnchor) => { backwardPitchAnchor = v; syncDropModeButtons(); saveUIStateToLocalStorage(); }
    };
})();


// ES module exports (no window.menuBar)
export const menuBar = menuAPI;

/**
 * initMenuBar()
 * Initialize the menu bar from module code.
 * Kept for API stability; calls the pure module export.
 */
export function initMenuBar() {
  if (menuAPI && typeof menuAPI.init === 'function') {
    menuAPI.init();
  }
}
