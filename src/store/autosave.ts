/**
 * The autosave: the module's JSON text (Module.createModuleJSONString), kept in
 * IndexedDB so that a reload resumes where the user left off.
 *
 * It used to be localStorage, which holds about 5 MB per origin: a module of
 * some 30,000 notes no longer fitted, and every edit's save failed (the old
 * text stayed, so a reload brought back whatever was saved last). Writing the
 * text there also cost the edit itself about 9 ms at 20,000 notes, since
 * localStorage writes synchronously. IndexedDB holds far more and writes off
 * the main thread.
 *
 * - An edit's text is written after the frame that shows the edit, and only
 *   the latest: edits in the same frame make one write. Writes land in the
 *   order they were started (IndexedDB runs read-write transactions on one
 *   store in creation order).
 * - Leaving the page or hiding it writes at once (saveModuleTextNow).
 * - A module in localStorage under `rmt:moduleSnapshot:v1` (a session saved
 *   before the move, or a module a script put there) opens first, and is
 *   moved here: the localStorage copy is removed once IndexedDB holds the text.
 * - Without IndexedDB (or when a write to it fails) the text goes to
 *   localStorage, as before.
 */
const DB_NAME = 'rmt-compose';
const DB_VERSION = 1;
const STORE = 'autosave';
const MODULE_KEY = 'module';
const CHUNK_PREFIX = 'module:chunk:';
const UNLOADABLE_KEY = 'unloadable';
const UNLOADABLE_HISTORY_KEY = 'unloadable_history';
const MAX_UNLOADABLE_HISTORY = 5;

export interface UnloadableSnapshotEntry {
  savedAt: string;
  text: string;
}
/** Threshold above which autosaves split into 1 MiB IndexedDB slices, bypassing single-value browser caps. */
const CHUNK_THRESHOLD_CHARS = 4 * 1024 * 1024;
const CHUNK_SIZE_CHARS = 1024 * 1024;
const MAX_CHUNKS = 256;
interface ChunkManifest { __rmtChunked: 1; gen: number; count: number; totalLen: number }
function isChunkManifest(v: unknown): v is ChunkManifest {
  if (!v || typeof v !== 'object') return false;
  const m = v as ChunkManifest;
  return m.__rmtChunked === 1
    && Number.isInteger(m.gen) && m.gen >= 0
    && Number.isInteger(m.count) && m.count >= 0 && m.count <= MAX_CHUNKS;
}
/** Where the autosave lived before, and where a script may still put a module to open. */
export const LEGACY_KEY = 'rmt:moduleSnapshot:v1';

let dbPromise: Promise<IDBDatabase> | null = null;
function openDb() {
  if (dbPromise) return dbPromise;
  const opening = new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof indexedDB === 'undefined' || !indexedDB) {
      reject(new Error('IndexedDB is not available'));
      return;
    }
    let req;
    try { req = indexedDB.open(DB_NAME, DB_VERSION); } catch (e) { reject(e); return; }
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
    };
    req.onsuccess = () => {
      const db = req.result;
      // Another tab upgrading or deleting the database: let it, and open again next time
      db.onversionchange = () => { try { db.close(); } catch {} dbPromise = null; };
      resolve(db);
    };
    req.onerror = () => reject(req.error);
  });
  dbPromise = opening;
  opening.catch(() => { if (dbPromise === opening) dbPromise = null; });
  return opening;
}

function request<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return openDb().then((db) => new Promise<T>((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    const req = run(tx.objectStore(STORE));
    tx.oncomplete = () => resolve(req.result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
    if (mode === 'readwrite' && typeof tx.commit === 'function') { try { tx.commit(); } catch {} }
  }));
}
const idbPut = (key: string, value: unknown) => request('readwrite', (s) => s.put(value, key));

let opQueue: Promise<void> = Promise.resolve();
function enqueueIdbOp<T>(fn: () => Promise<T>): Promise<T> {
  const run = opQueue.then(fn, fn);
  opQueue = run.then(() => undefined, () => undefined);
  return run;
}

function idbPutModuleText(text: string): Promise<void> {
  return enqueueIdbOp(async () => {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        fn();
      };
      const tx = db.transaction(STORE, 'readwrite');
      const store = tx.objectStore(STORE);
      const prevReq = store.get(MODULE_KEY);
      prevReq.onsuccess = () => {
        const prev = prevReq.result;
        const nextGen = isChunkManifest(prev) ? prev.gen + 1 : 1;
        if (text.length <= CHUNK_THRESHOLD_CHARS) {
          store.put(text, MODULE_KEY);
        } else {
          const count = Math.ceil(text.length / CHUNK_SIZE_CHARS);
          if (count > MAX_CHUNKS) {
            done(() => reject(new Error(`Module exceeds maximum autosave chunk limit (${MAX_CHUNKS}).`)));
            try { tx.abort(); } catch {}
            return;
          }
          for (let i = 0; i < count; i++) {
            store.put(text.slice(i * CHUNK_SIZE_CHARS, (i + 1) * CHUNK_SIZE_CHARS), `${CHUNK_PREFIX}${nextGen}:${i}`);
          }
          const manifest: ChunkManifest = { __rmtChunked: 1, gen: nextGen, count, totalLen: text.length };
          store.put(manifest, MODULE_KEY);
        }
        if (isChunkManifest(prev)) {
          for (let i = 0; i < prev.count; i++) {
            store.delete(`${CHUNK_PREFIX}${prev.gen}:${i}`);
          }
        }
        if (typeof tx.commit === 'function') { try { tx.commit(); } catch {} }
      };
      tx.oncomplete = () => done(resolve);
      tx.onerror = () => done(() => reject(tx.error));
      tx.onabort = () => done(() => reject(tx.error || new Error('IndexedDB chunked write aborted')));
    });
  });
}

async function idbGetModuleText(): Promise<string | null> {
  const db = await openDb();
  return new Promise<string | null>((resolve, reject) => {
    const tx = db.transaction(STORE, 'readonly');
    const store = tx.objectStore(STORE);
    let directValue: string | null = null;
    let parts: string[] | null = null;
    let missing = false;
    const headReq = store.get(MODULE_KEY);
    headReq.onsuccess = () => {
      const value = headReq.result;
      if (typeof value === 'string') {
        directValue = value;
        return;
      }
      if (!isChunkManifest(value)) return;
      parts = new Array<string>(value.count);
      for (let i = 0; i < value.count; i++) {
        const chunkReq = store.get(`${CHUNK_PREFIX}${value.gen}:${i}`);
        chunkReq.onsuccess = () => {
          if (typeof chunkReq.result === 'string') parts![i] = chunkReq.result;
          else missing = true;
        };
      }
    };
    tx.oncomplete = () => {
      if (directValue !== null) resolve(directValue);
      else if (parts !== null) resolve(missing ? null : parts.join(''));
      else resolve(null);
    };
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('IndexedDB chunked read aborted'));
  });
}

function idbDeleteModuleText(): Promise<void> {
  return enqueueIdbOp(async () => {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      const store = tx.objectStore(STORE);
      const prevReq = store.get(MODULE_KEY);
      prevReq.onsuccess = () => {
        const prev = prevReq.result;
        store.delete(MODULE_KEY);
        if (isChunkManifest(prev)) {
          for (let i = 0; i < prev.count; i++) store.delete(`${CHUNK_PREFIX}${prev.gen}:${i}`);
        }
        if (typeof tx.commit === 'function') { try { tx.commit(); } catch {} }
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error('IndexedDB chunked delete aborted'));
    });
  });
}

// Whether localStorage holds a module under LEGACY_KEY that IndexedDB has not replaced
let legacyPresent = false;
// The text of the newest write started, and what waits for a frame
let lastStarted: string | null = null;
let pending: {text: string; context: string | undefined} | null = null; // { text, context }
let scheduleGen = 0;
let scheduled = false;
let inFlight = 0;
let waiters: (() => void)[] = [];
// Set by clearSavedModule({ hold: true }): nothing more is written from this page
let held = false;

function settle() {
  if (inFlight || pending || scheduled) return;
  const w = waiters;
  waiters = [];
  for (const resolve of w) resolve();
}

function dropLegacy() {
  if (!legacyPresent) return;
  legacyPresent = false;
  try { localStorage.removeItem(LEGACY_KEY); } catch {}
}

function write(text: string, context?: string) {
  if (held) { settle(); return; }
  lastStarted = text;
  inFlight++;
  idbPutModuleText(text)
    .then(dropLegacy, (e) => {
      // The old store, as a fallback, so that the session is not lost
      try {
        localStorage.setItem(LEGACY_KEY, text);
        legacyPresent = true;
        console.warn(`[RMT] Autosave (${context}): IndexedDB failed, saved to localStorage instead:`, e);
      } catch (e2) {
        console.error(`[RMT] Autosave failed (${context}):`, e, e2);
      }
    })
    .finally(() => { inFlight--; settle(); });
}

function runPending() {
  scheduled = false;
  if (!pending) { settle(); return; }
  const { text, context } = pending;
  pending = null;
  write(text, context);
}

/**
 * Save the module's text after the frame that shows the edit (a requestAnimationFrame
 * callback runs just before the paint; a timer set from it runs after). A hidden tab
 * draws no frames, so a timer writes it too. Only the latest text is written.
 */
export function saveModuleText(text: unknown, context = 'history capture') {
  if (typeof text !== 'string') return;
  pending = { text, context };
  if (scheduled) return;
  scheduled = true;
  const gen = ++scheduleGen;
  const go = () => { if (scheduled && gen === scheduleGen) runPending(); };
  try {
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => setTimeout(go, 0));
  } catch {}
  setTimeout(go, 250);
}

/**
 * Save the module's text now (leaving or hiding the page). Nothing is written when
 * it is the text of the newest write and nothing newer waits.
 */
export function saveModuleTextNow(text: unknown, context?: string) {
  if (typeof text !== 'string') return;
  if (!pending && text === lastStarted) return;
  pending = null;
  scheduled = false;
  scheduleGen++;
  write(text, context);
}

/** Start a waiting write now. */
export function flushAutosave() {
  if (scheduled) runPending();
  return whenSaved();
}

/** Resolves once nothing waits to be written and every write started has finished. */
export function whenSaved() {
  if (!inFlight && !pending && !scheduled) return Promise.resolve();
  return new Promise<void>((resolve) => waiters.push(resolve));
}

/**
 * The saved module's text and where it came from ('localStorage' or 'indexedDB'),
 * or null. localStorage first: a session saved before the move, or a module a
 * script put there to open.
 */
export async function loadSavedModuleText() {
  let text = null;
  try { text = localStorage.getItem(LEGACY_KEY); } catch {}
  if (text != null) {
    legacyPresent = true;
    return { text, source: 'localStorage' as const };
  }
  try {
    const value = await idbGetModuleText();
    if (typeof value === 'string') {
      lastStarted = value;
      return { text: value, source: 'indexedDB' as const };
    }
  } catch (e) {
    console.error('[RMT] Could not read the autosave from IndexedDB:', e);
  }
  return null;
}

/** The saved module's text as it is now in the store (for checks), or null. */
export async function readSavedModuleText() {
  if (legacyPresent) {
    try { return localStorage.getItem(LEGACY_KEY); } catch { return null; }
  }
  try {
    const value = await idbGetModuleText();
    return typeof value === 'string' ? value : null;
  } catch {
    try { return localStorage.getItem(LEGACY_KEY); } catch { return null; }
  }
}

/**
 * Forget the saved module (both stores), and anything waiting to be written. With
 * hold, this page writes nothing more (for a reload that should start from the
 * default module: leaving the page would otherwise save it again).
 */
export async function clearSavedModule({ hold = false } = {}) {
  if (hold) held = true;
  pending = null;
  scheduled = false;
  scheduleGen++;
  lastStarted = null;
  legacyPresent = false;
  try { localStorage.removeItem(LEGACY_KEY); } catch {}
  try { await idbDeleteModuleText(); } catch {}
  settle();
}

/**
 * Make text the saved module, and write nothing more from this page (for a reload
 * that should open it: leaving the page would otherwise save the current module).
 */
export async function replaceSavedModule(text: string) {
  held = true;
  pending = null;
  scheduled = false;
  scheduleGen++;
  try {
    await idbPutModuleText(text);
    legacyPresent = true; // the localStorage copy, if any, would open first: remove it
    dropLegacy();
  } catch (e) {
    localStorage.setItem(LEGACY_KEY, text); // throws when it does not fit either
  }
  settle();
}

/** Keep a session that could not be loaded, beside the autosave (preserving up to 5 snapshots without overwriting older incidents). */
export async function keepUnloadable(text: string) {
  const savedAt = new Date().toISOString();
  try {
    let history: UnloadableSnapshotEntry[] = [];
    try {
      const existing = await request('readonly', (s) => s.get(UNLOADABLE_HISTORY_KEY));
      if (Array.isArray(existing)) {
        history = existing.filter(
          (item): item is UnloadableSnapshotEntry =>
            !!item && typeof item === 'object' && typeof (item as UnloadableSnapshotEntry).text === 'string',
        );
      } else {
        const prevSingle = await request('readonly', (s) => s.get(UNLOADABLE_KEY));
        if (typeof prevSingle === 'string' && prevSingle !== text) {
          history = [{ savedAt, text: prevSingle }];
        }
      }
    } catch {}
    if (!history.length || history[history.length - 1].text !== text) {
      history.push({ savedAt, text });
      if (history.length > MAX_UNLOADABLE_HISTORY) {
        history = history.slice(history.length - MAX_UNLOADABLE_HISTORY);
      }
    }
    await idbPut(UNLOADABLE_KEY, text);
    await idbPut(UNLOADABLE_HISTORY_KEY, history);
    return `IndexedDB (rmt-compose / autosave / "unloadable" + "unloadable_history"[${history.length}])`;
  } catch {
    try {
      localStorage.setItem(`${LEGACY_KEY}:unloadable`, text);
      try {
        const rawHist = localStorage.getItem(`${LEGACY_KEY}:unloadable_history`);
        const parsed = rawHist ? JSON.parse(rawHist) : [];
        const hist: UnloadableSnapshotEntry[] = Array.isArray(parsed)
          ? parsed.filter((x: unknown): x is UnloadableSnapshotEntry => !!x && typeof x === 'object' && typeof (x as UnloadableSnapshotEntry).text === 'string')
          : [];
        if (!hist.length || hist[hist.length - 1].text !== text) {
          hist.push({ savedAt, text });
          while (hist.length > MAX_UNLOADABLE_HISTORY) hist.shift();
          localStorage.setItem(`${LEGACY_KEY}:unloadable_history`, JSON.stringify(hist));
        }
      } catch {}
      return `localStorage ${LEGACY_KEY}:unloadable`;
    } catch {}
  }
  return null;
}

/** Read preserved unloadable recovery snapshots (newest last). */
export async function loadUnloadableHistory(): Promise<UnloadableSnapshotEntry[]> {
  try {
    const existing = await request('readonly', (s) => s.get(UNLOADABLE_HISTORY_KEY));
    if (Array.isArray(existing)) {
      return existing.filter(
        (item): item is UnloadableSnapshotEntry =>
          !!item && typeof item === 'object' && typeof (item as UnloadableSnapshotEntry).text === 'string',
      );
    }
    const prevSingle = await request('readonly', (s) => s.get(UNLOADABLE_KEY));
    if (typeof prevSingle === 'string' && prevSingle.length > 0) {
      return [{ savedAt: '', text: prevSingle }];
    }
  } catch {}
  try {
    const raw = localStorage.getItem(`${LEGACY_KEY}:unloadable_history`);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed.filter(
          (item: unknown): item is UnloadableSnapshotEntry =>
            !!item && typeof item === 'object' && typeof (item as UnloadableSnapshotEntry).text === 'string',
        );
      }
    }
    const single = localStorage.getItem(`${LEGACY_KEY}:unloadable`);
    if (typeof single === 'string' && single.length > 0) {
      return [{ savedAt: '', text: single }];
    }
  } catch {}
  return [];
}

/** Clear all set-aside recovery snapshots once the user has downloaded or dismissed them. */
export async function clearUnloadableHistory(): Promise<void> {
  try { localStorage.removeItem(`${LEGACY_KEY}:unloadable`); } catch {}
  try { localStorage.removeItem(`${LEGACY_KEY}:unloadable_history`); } catch {}
  try {
    await request('readwrite', (s) => s.delete(UNLOADABLE_KEY));
    await request('readwrite', (s) => s.delete(UNLOADABLE_HISTORY_KEY));
  } catch {}
}

// A write that waits for a frame goes out at once when the page is hidden or left
if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  const now = () => { if (scheduled) runPending(); };
  try {
    window.addEventListener('pagehide', now);
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') now(); });
  } catch {}
}
