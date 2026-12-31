/**
 * Direct shareable URL resolution for shipped library scores (`/?score=<slug>`).
 *
 * Strictly allowlists entries declared in `public/modules/library.json` so URL
 * query strings can never construct arbitrary fetch paths or traverse directories.
 */
import type { LibraryItem, LibraryManifest } from './manifest.ts';

const MAX_SCORE_PARAM_LEN = 128;

export interface ResolvedLibraryScore {
  sectionId: string;
  item: LibraryItem;
  slug: string;
}

/** Normalize a library item filename or display name into a clean URL slug. */
export function slugifyLibraryScore(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/\.json$/i, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/** Canonical slug derived from a shipped library item's filename stem. */
export function libraryItemSlug(item: Pick<LibraryItem, 'file' | 'name'>): string {
  const file = item.file.replace(/\\/g, '/');
  const base = file.slice(file.lastIndexOf('/') + 1);
  return slugifyLibraryScore(base) || slugifyLibraryScore(item.name);
}

/** Extract `?score=` (canonical) or `?piece=` (alias) from a query string. */
export function extractScoreLinkParam(search: string): string | null {
  try {
    const params = new URLSearchParams(search);
    const raw = params.get('score') ?? params.get('piece');
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > MAX_SCORE_PARAM_LEN) return null;
    return trimmed;
  } catch {
    return null;
  }
}

/**
 * Resolve a raw `?score=` / `?piece=` parameter strictly against the shipped
 * `library.json` manifest, preferring the `custom` section on slug ties.
 */
export function resolveLibraryScore(
  rawParam: string,
  manifest: LibraryManifest,
): ResolvedLibraryScore | null {
  const trimmed = rawParam.trim();
  if (!trimmed || trimmed.length > MAX_SCORE_PARAM_LEN) return null;
  // Reject traversal segments or protocol-like strings up front.
  if (trimmed.includes('..') || trimmed.includes('\\') || trimmed.includes('://')) return null;

  const lower = trimmed.toLowerCase();
  const normalizedFile = lower.endsWith('.json') ? lower : `${lower}.json`;
  const targetSlug = slugifyLibraryScore(trimmed);
  if (!targetSlug) return null;

  const orderedSections = [
    ...manifest.sections.filter((s) => s.id === 'custom'),
    ...manifest.sections.filter((s) => s.id !== 'custom'),
  ];

  // Pass 1: exact manifest file match (e.g. `custom/glass-rain-kyoto.json` or `custom/a-grain`)
  for (const section of orderedSections) {
    for (const item of section.items) {
      const f = item.file.replace(/\\/g, '/').toLowerCase();
      if (f === lower || f === normalizedFile) {
        return { sectionId: section.id, item, slug: libraryItemSlug(item) };
      }
    }
  }

  // Pass 2: filename stem slug match (e.g. `glass-rain-kyoto`, `a-grain`, `silent-night`)
  for (const section of orderedSections) {
    for (const item of section.items) {
      const stemSlug = libraryItemSlug(item);
      if (stemSlug === targetSlug) {
        return { sectionId: section.id, item, slug: stemSlug };
      }
    }
  }

  // Pass 3: display name slug match (e.g. `glass-rain-kyoto` for "glass rain kyoto")
  for (const section of orderedSections) {
    for (const item of section.items) {
      if (slugifyLibraryScore(item.name) === targetSlug) {
        return { sectionId: section.id, item, slug: libraryItemSlug(item) };
      }
    }
  }

  return null;
}

/** Build a safe relative fetch URL for a validated manifest `item.file` under `modules/`. */
export function libraryItemFetchPath(item: Pick<LibraryItem, 'file'>): string {
  const segments = item.file
    .replace(/\\/g, '/')
    .split('/')
    .filter((s) => s.length > 0 && s !== '.' && s !== '..')
    .map((s) => encodeURIComponent(s));
  return `modules/${segments.join('/')}`;
}

/** Build a clean shareable `/?score=<slug>` URL for any shipped library item. */
export function buildLibraryScoreShareUrl(
  item: Pick<LibraryItem, 'file' | 'name'>,
  baseUrl?: string,
): string {
  const slug = libraryItemSlug(item);
  const prefix = baseUrl
    ?? (typeof window !== 'undefined' ? `${window.location.origin}${window.location.pathname}` : 'https://rmt.world/');
  return `${prefix}?score=${encodeURIComponent(slug)}`;
}
