/**
 * Extensive RMT v3 Interval Catalog (~210 curated intervals).
 *
 * All exact harmonic-complexity metrics (prime limit, odd limit, Tenney height,
 * Benedetti height, cents, nearest 12-TET deviation, step class, and otonal/utonal
 * polarity) are derived programmatically from reduced coprime integers so they
 * can never drift out of sync with the emitted ratio expression.
 *
 * Supports both rational intervals (n/d) and exact symbolic equal-step intervals
 * (2^(k/n) and Bohlen-Pierce 3^(k/13)), plus instant ascending/descending flip.
 */
import type { InputScore } from '../model-types.ts';

export type IntervalStepClass =
  | 'unison'
  | 'comma'
  | 'micro'
  | '2nd'
  | '3rd'
  | '4th'
  | 'tritone'
  | '5th'
  | '6th'
  | '7th'
  | 'octave'
  | 'compound';

export type IntervalQuality =
  | 'perfect'
  | 'major'
  | 'minor'
  | 'neutral'
  | 'subminor'
  | 'supermajor'
  | 'augmented'
  | 'diminished'
  | 'harmonic'
  | 'subharmonic'
  | 'comma'
  | 'micro'
  | 'equal';

export type IntervalFamily =
  | '3-limit'
  | '5-limit'
  | '7-limit'
  | '11-limit'
  | '13-limit'
  | 'higher'
  | 'comma'
  | 'compound'
  | 'equal';

export type IntervalPolarity = 'otonal' | 'utonal' | 'balanced';
export type IntervalDirection = 'up' | 'down';

export interface Nearest12Tet {
  semitones: number;
  label: string;
  offsetCents: number;
}

export interface IntervalEntry {
  id: string;
  name: string;
  kind: 'rational' | 'radical';
  n?: number;
  d?: number;
  radBase?: number;
  radNum?: number;
  radDen?: number;
  ratio: string;        // e.g. "3/2" or "2^(7/12)"
  exprUp: string;       // DSL factor ascending: "(3/2)" or "2^(7/12)"
  exprDown: string;     // DSL factor descending: "(2/3)" or "2^(-7/12)"
  cents: number;
  nearest12Tet: Nearest12Tet;
  primeLimit: number | null;
  oddLimit: number | null;
  tenneyHeight: number | null;
  benedettiHeight: string | null;
  family: IntervalFamily;
  stepClass: IntervalStepClass;
  quality: IntervalQuality;
  polarity: IntervalPolarity;
  systems: string[];
  tags: string[];
  color: string;
  legacyFile?: string;
}

const FAMILY_COLOR: Record<IntervalFamily, string> = {
  '3-limit': 'rgba(242,167,27,0.75)',
  '5-limit': 'rgba(63,185,80,0.75)',
  '7-limit': 'rgba(74,144,226,0.75)',
  '11-limit': 'rgba(155,109,255,0.75)',
  '13-limit': 'rgba(219,104,209,0.75)',
  'higher': 'rgba(240,113,120,0.75)',
  'comma': 'rgba(154,160,166,0.75)',
  'compound': 'rgba(45,212,191,0.75)',
  'equal': 'rgba(99,102,241,0.75)',
};

const SEMI_NAMES = ['P1', 'm2', 'M2', 'm3', 'M3', 'P4', 'TT', 'P5', 'm6', 'M6', 'm7', 'M7'];

function gcdNum(a: number, b: number): number {
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 1;
  let x = Math.abs(Math.trunc(a));
  let y = Math.abs(Math.trunc(b));
  while (y !== 0) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x || 1;
}

function oddPart(x: number): number {
  let v = Math.abs(Math.trunc(x));
  if (v === 0) return 0;
  while (v % 2 === 0) v /= 2;
  return v;
}

function largestPrimeFactor(x: number): number {
  let v = Math.abs(Math.trunc(x));
  if (v <= 1) return 1;
  let maxP = 1;
  while (v % 2 === 0) { maxP = 2; v /= 2; }
  for (let p = 3; p * p <= v; p += 2) {
    while (v % p === 0) { maxP = p; v /= p; }
  }
  if (v > 1) maxP = v;
  return maxP;
}

const round3 = (x: number) => Math.round(x * 1000) / 1000;
const round2 = (x: number) => Math.round(x * 100) / 100;

function nearest12(cents: number): Nearest12Tet {
  const semi = Math.round(cents / 100);
  const offset = round2(cents - semi * 100);
  const oct = Math.floor(semi / 12);
  const pc = ((semi % 12) + 12) % 12;
  let label = SEMI_NAMES[pc];
  if (semi === 12) label = 'P8';
  else if (semi === 24) label = 'P15';
  else if (oct >= 1) {
    const comp = ['P8', 'm9', 'M9', 'm10', 'M10', 'P11', 'A11', 'P12', 'm13', 'M13', 'm14', 'M14'];
    label = oct === 1 ? comp[pc] : `${SEMI_NAMES[pc]}+${oct}oct`;
  }
  return { semitones: semi, label, offsetCents: offset };
}

function classifyStep(cents: number, isComma: boolean): IntervalStepClass {
  if (cents === 0) return 'unison';
  if (isComma || cents < 46) return 'comma';
  if (cents < 80) return 'micro';
  if (cents < 252) return '2nd';
  if (cents < 452) return '3rd';
  if (cents < 542) return '4th';
  if (cents < 655) return 'tritone';
  if (cents < 748) return '5th';
  if (cents < 950) return '6th';
  if (cents < 1165) return '7th';
  if (cents <= 1225) return 'octave';
  return 'compound';
}

const LEGACY_KEYS = new Set([
  '1/1','9/8','32/27','81/64','4/3','729/512','3/2','27/16','16/9','243/128','2/1',
  '16/15','10/9','6/5','5/4','45/32','64/45','8/5','5/3','9/5','15/8',
  '8/7','7/6','9/7','7/5','10/7','14/9','32/21','7/4','12/7','63/32',
  '11/8','11/9','11/6','13/8','13/9','13/12','17/16','19/16','23/16',
  '81/80','64/63','128/125','531441/524288','2048/2025','32805/32768',
]);

const SHRUTI_22 = new Set([
  '1/1','256/243','16/15','10/9','9/8','32/27','6/5','5/4','81/64','4/3','27/20',
  '45/32','729/512','3/2','128/81','8/5','5/3','27/16','16/9','9/5','15/8','243/128','2/1',
]);

const PARTCH_43 = new Set([
  '1/1','81/80','33/32','21/20','16/15','12/11','11/10','10/9','9/8','8/7','7/6',
  '32/27','6/5','11/9','5/4','14/11','9/7','21/16','4/3','27/20','11/8','7/5',
  '10/7','16/11','40/27','3/2','32/21','14/9','11/7','8/5','18/11','5/3','27/16',
  '12/7','7/4','16/9','9/5','20/11','11/6','15/8','40/21','64/33','160/81','2/1',
]);

type RawRatio = [n: number, d: number, name: string, quality: IntervalQuality, systems?: string[], tags?: string[], forceFamily?: IntervalFamily];

const RAW_RATIOS: RawRatio[] = [
  // ---- 3-limit / Pythagorean (full circle of fifths & diatonic core) ----
  [1, 1, 'Unison', 'perfect', ['pythagorean', '5-limit-ji'], ['P1', 'unison', 'prime']],
  [256, 243, 'Pythagorean minor 2nd (Limma)', 'minor', ['pythagorean', 'ancient-greek'], ['m2', 'limma', 'diesis', 'hemitone']],
  [2187, 2048, 'Pythagorean augmented unison (Apotome)', 'augmented', ['pythagorean'], ['A1', 'apotome', 'chromatic semitone']],
  [65536, 59049, 'Pythagorean diminished 3rd', 'diminished', ['pythagorean'], ['d3']],
  [9, 8, 'Major 2nd (Epogdoon)', 'major', ['pythagorean', '5-limit-ji', 'maqam'], ['M2', 'whole tone', 'major tone']],
  [19683, 16384, 'Pythagorean augmented 2nd', 'augmented', ['pythagorean'], ['A2']],
  [32, 27, 'Pythagorean minor 3rd (Semiditone)', 'minor', ['pythagorean', 'ancient-greek'], ['m3', 'semiditone']],
  [81, 64, 'Pythagorean major 3rd (Ditone)', 'major', ['pythagorean', 'ancient-greek'], ['M3', 'ditone']],
  [8192, 6561, 'Pythagorean diminished 4th', 'diminished', ['pythagorean'], ['d4']],
  [4, 3, 'Perfect 4th (Diatessaron)', 'perfect', ['pythagorean', '5-limit-ji', 'maqam'], ['P4', 'fourth', 'diatessaron']],
  [177147, 131072, 'Pythagorean augmented 3rd', 'augmented', ['pythagorean'], ['A3']],
  [1024, 729, 'Pythagorean diminished 5th', 'diminished', ['pythagorean'], ['d5', 'tritone']],
  [729, 512, 'Pythagorean tritone (A4)', 'augmented', ['pythagorean'], ['A4', 'tritone']],
  [3, 2, 'Perfect 5th (Diapente)', 'perfect', ['pythagorean', '5-limit-ji', 'maqam'], ['P5', 'fifth', 'diapente']],
  [128, 81, 'Pythagorean minor 6th', 'minor', ['pythagorean'], ['m6']],
  [6561, 4096, 'Pythagorean augmented 5th', 'augmented', ['pythagorean'], ['A5']],
  [27, 16, 'Pythagorean major 6th', 'major', ['pythagorean'], ['M6']],
  [32768, 19683, 'Pythagorean diminished 7th', 'diminished', ['pythagorean'], ['d7']],
  [59049, 32768, 'Pythagorean augmented 6th', 'augmented', ['pythagorean'], ['A6']],
  [16, 9, 'Pythagorean minor 7th', 'minor', ['pythagorean', '5-limit-ji', 'maqam'], ['m7']],
  [243, 128, 'Pythagorean major 7th', 'major', ['pythagorean'], ['M7']],
  [4096, 2187, 'Pythagorean diminished octave', 'diminished', ['pythagorean'], ['d8']],
  [2, 1, 'Octave (Diapason)', 'perfect', ['pythagorean', '5-limit-ji', 'maqam'], ['P8', 'octave', 'diapason']],

  // ---- 5-limit Just Intonation ----
  [25, 24, 'Classic chromatic semitone', 'augmented', ['5-limit-ji'], ['A1', 'minor chroma']],
  [135, 128, 'Major chroma (Major limma)', 'augmented', ['5-limit-ji'], ['A1', 'major limma']],
  [27, 25, 'Large just limma', 'minor', ['5-limit-ji', 'ancient-greek'], ['m2', 'alternate semitone']],
  [16, 15, 'Just minor 2nd', 'minor', ['5-limit-ji'], ['m2', 'diatonic semitone']],
  [800, 729, 'Grave major 2nd', 'major', ['5-limit-ji'], ['M2']],
  [10, 9, 'Minor whole tone', 'major', ['5-limit-ji'], ['M2', 'minor tone']],
  [256, 225, 'Diminished 3rd', 'diminished', ['5-limit-ji'], ['d3']],
  [75, 64, 'Classic augmented 2nd', 'augmented', ['5-limit-ji'], ['A2']],
  [6, 5, 'Just minor 3rd', 'minor', ['5-limit-ji'], ['m3', 'minor third']],
  [243, 200, 'Acute minor 3rd', 'minor', ['5-limit-ji'], ['m3']],
  [5, 4, 'Just major 3rd', 'major', ['5-limit-ji'], ['M3', 'major third']],
  [32, 25, 'Classic diminished 4th', 'diminished', ['5-limit-ji'], ['d4']],
  [125, 96, 'Classic augmented 3rd', 'augmented', ['5-limit-ji'], ['A3']],
  [320, 243, 'Grave fourth', 'perfect', ['5-limit-ji'], ['P4']],
  [27, 20, 'Acute fourth (Didymus 4th)', 'perfect', ['5-limit-ji'], ['P4', 'wolf fourth']],
  [25, 18, 'Classic augmented 4th (lesser)', 'augmented', ['5-limit-ji'], ['A4', 'tritone']],
  [45, 32, 'Just augmented 4th', 'augmented', ['5-limit-ji'], ['A4', 'tritone', 'diatonic tritone']],
  [64, 45, 'Just diminished 5th', 'diminished', ['5-limit-ji'], ['d5', 'tritone']],
  [36, 25, 'Classic diminished 5th (greater)', 'diminished', ['5-limit-ji'], ['d5', 'tritone']],
  [40, 27, 'Grave fifth (Wolf fifth)', 'perfect', ['5-limit-ji'], ['P5', 'wolf fifth']],
  [243, 160, 'Acute fifth', 'perfect', ['5-limit-ji'], ['P5']],
  [25, 16, 'Classic augmented 5th', 'augmented', ['5-limit-ji'], ['A5']],
  [8, 5, 'Just minor 6th', 'minor', ['5-limit-ji'], ['m6', 'minor sixth']],
  [128, 75, 'Classic diminished 7th (wide)', 'diminished', ['5-limit-ji'], ['d7']],
  [5, 3, 'Just major 6th', 'major', ['5-limit-ji'], ['M6', 'major sixth']],
  [125, 72, 'Classic augmented 6th (narrow)', 'augmented', ['5-limit-ji'], ['A6']],
  [225, 128, 'Just augmented 6th', 'augmented', ['5-limit-ji'], ['A6']],
  [9, 5, 'Just minor 7th', 'minor', ['5-limit-ji'], ['m7', 'large minor seventh']],
  [50, 27, 'Grave major 7th', 'major', ['5-limit-ji'], ['M7']],
  [15, 8, 'Just major 7th', 'major', ['5-limit-ji'], ['M7', 'leading tone']],
  [256, 135, 'Narrow diminished octave', 'diminished', ['5-limit-ji'], ['d8']],
  [48, 25, 'Classic diminished octave', 'diminished', ['5-limit-ji'], ['d8']],
  [125, 64, 'Augmented 7th', 'augmented', ['5-limit-ji'], ['A7']],
  [160, 81, 'Grave octave (Octave minus syntonic comma)', 'diminished', ['5-limit-ji'], ['d8', 'comma-flat octave']],

  // ---- 7-limit Septimal ----
  [28, 27, 'Archytas 1/3-tone', 'neutral', ['7-limit-ji', 'ancient-greek'], ['third-tone', 'archytas']],
  [21, 20, 'Septimal minor semitone', 'minor', ['7-limit-ji', 'bohlen-pierce'], ['m2', 'septimal semitone']],
  [15, 14, 'Septimal diatonic semitone', 'minor', ['7-limit-ji'], ['m2', 'septimal half-step']],
  [35, 32, 'Septimal neutral 2nd', 'neutral', ['7-limit-ji'], ['n2', 'septimal']],
  [25, 22, 'Hard undecimal major 2nd', 'neutral', ['11-limit-ji'], ['n2', 'undecimal']],
  [14, 13, 'Tridecimal 2/3-tone', 'neutral', ['13-limit-ji'], ['n2', 'tridecimal']],
  [8, 7, 'Septimal whole tone', 'supermajor', ['7-limit-ji', 'archytas', 'bohlen-pierce'], ['M2', 'supermajor 2nd', 'septimal']],
  [7, 6, 'Septimal minor 3rd', 'subminor', ['7-limit-ji', 'barbershop', 'bohlen-pierce'], ['m3', 'subminor 3rd', 'septimal']],
  [25, 21, 'Septimal augmented 2nd', 'augmented', ['7-limit-ji'], ['A2', 'septimal']],
  [49, 40, 'Septimal neutral 3rd (49/40)', 'neutral', ['7-limit-ji'], ['n3', 'septimal']],
  [64, 49, 'Septimal diminished 4th (Double 8/7)', 'diminished', ['7-limit-ji'], ['d4', 'subfourth', 'septimal']],
  [9, 7, 'Septimal major 3rd', 'supermajor', ['7-limit-ji', 'bohlen-pierce'], ['M3', 'supermajor 3rd', 'septimal']],
  [35, 27, 'Septimal wide major 3rd (35/27)', 'supermajor', ['7-limit-ji'], ['M3', 'd4', 'septimal']],
  [21, 16, 'Septimal fourth (Narrow 4th)', 'perfect', ['7-limit-ji'], ['P4', 'septimal fourth', 'subfourth']],
  [49, 36, 'Arabic lute acute 4th (Double 7/6)', 'augmented', ['7-limit-ji', 'maqam'], ['A4', 'septimal', 'zalzal']],
  [48, 35, 'Septimal wide 4th', 'augmented', ['7-limit-ji'], ['P4', 'septimal']],
  [7, 5, 'Septimal tritone (Huygens)', 'diminished', ['7-limit-ji', 'bohlen-pierce'], ['d5', 'tritone', 'lesser tritone', 'septimal']],
  [10, 7, 'Septimal tritone (Euler wide)', 'augmented', ['7-limit-ji'], ['A4', 'tritone', 'greater tritone', 'septimal']],
  [35, 24, 'Septimal semidiminished 5th', 'diminished', ['7-limit-ji'], ['d5', 'septimal']],
  [32, 21, 'Septimal wide 5th (Superfifth)', 'perfect', ['7-limit-ji'], ['P5', 'septimal', 'superfifth']],
  [49, 32, 'Double harmonic 7th (49/32)', 'augmented', ['7-limit-ji'], ['P5', 'A5', 'septimal']],
  [14, 9, 'Septimal minor 6th', 'subminor', ['7-limit-ji'], ['m6', 'subminor 6th', 'septimal']],
  [81, 49, 'Pyth-septimal major 6th', 'major', ['7-limit-ji'], ['M6', 'septimal']],
  [49, 30, 'Septimal neutral 6th', 'neutral', ['7-limit-ji'], ['n6', 'septimal']],
  [63, 40, 'Septimal narrow m6', 'minor', ['7-limit-ji'], ['m6', 'septimal']],
  [12, 7, 'Septimal major 6th', 'supermajor', ['7-limit-ji', 'bohlen-pierce'], ['M6', 'supermajor 6th', 'septimal']],
  [42, 25, 'Septimal diminished 7th', 'diminished', ['7-limit-ji'], ['d7', 'septimal']],
  [7, 4, 'Harmonic 7th', 'harmonic', ['7-limit-ji', 'barbershop'], ['m7', 'septimal minor 7th', 'subminor 7th', '7th harmonic']],
  [25, 14, 'Septimal augmented 6th', 'augmented', ['7-limit-ji'], ['A6', 'septimal']],
  [64, 35, 'Septimal neutral 7th', 'neutral', ['7-limit-ji'], ['n7', 'septimal']],
  [28, 15, 'Septimal grave major 7th', 'major', ['7-limit-ji'], ['M7', 'septimal']],
  [40, 21, 'Septimal supermajor 7th', 'supermajor', ['7-limit-ji'], ['M7', 'septimal']],
  [27, 14, 'Septimal high major 7th', 'supermajor', ['7-limit-ji'], ['M7', 'septimal']],
  [63, 32, 'Septimal major 7th (Octave-reduced 63rd)', 'supermajor', ['7-limit-ji'], ['M7', 'septimal']],
  [49, 25, 'Septimal acute 7th', 'augmented', ['7-limit-ji'], ['A7', 'septimal']],
  [63, 50, 'Quasi-meantone major 3rd', 'major', ['7-limit-ji'], ['M3', 'septimal']],
  [80, 63, 'Grave major 3rd', 'major', ['7-limit-ji'], ['M3', 'septimal']],
  [75, 49, 'Acute fifth (75/49)', 'augmented', ['7-limit-ji'], ['P5', 'septimal']],

  // ---- 11-limit Undecimal ----
  [22, 21, 'Hard undecimal semitone', 'minor', ['11-limit-ji'], ['m2', 'undecimal']],
  [12, 11, 'Undecimal neutral 2nd (3/4-tone)', 'neutral', ['11-limit-ji', 'maqam'], ['n2', 'three-quarter tone', 'undecimal']],
  [11, 10, 'Ptolemy lesser neutral 2nd (4/5-tone)', 'neutral', ['11-limit-ji', 'maqam'], ['n2', 'undecimal']],
  [27, 22, 'Zalzal minor 3rd (rast)', 'neutral', ['11-limit-ji', 'maqam'], ['m3', 'undecimal', 'zalzal']],
  [11, 9, 'Undecimal neutral 3rd (Zalzal wosta)', 'neutral', ['11-limit-ji', 'maqam'], ['n3', 'neutral third', 'undecimal', 'zalzal']],
  [14, 11, 'Undecimal diminished 4th', 'diminished', ['11-limit-ji'], ['d4', 'undecimal']],
  [33, 25, 'Undecimal augmented 3rd', 'augmented', ['11-limit-ji'], ['A3', 'undecimal']],
  [11, 8, 'Undecimal tritone (11th harmonic)', 'harmonic', ['11-limit-ji', 'maqam'], ['A4', 'tritone', '11th harmonic', 'semiaugmented 4th']],
  [15, 11, 'Undecimal augmented 4th', 'augmented', ['11-limit-ji'], ['A4', 'tritone', 'undecimal']],
  [16, 11, 'Undecimal semidiminished 5th', 'subharmonic', ['11-limit-ji'], ['d5', 'tritone', 'undecimal']],
  [22, 15, 'Undecimal subfifth', 'diminished', ['11-limit-ji'], ['d5', 'tritone', 'undecimal']],
  [11, 7, 'Undecimal augmented 5th', 'augmented', ['11-limit-ji'], ['A5', 'undecimal']],
  [44, 27, 'Undecimal neutral 6th (wide)', 'neutral', ['11-limit-ji', 'maqam'], ['n6', 'undecimal']],
  [18, 11, 'Undecimal neutral 6th', 'neutral', ['11-limit-ji', 'maqam'], ['n6', 'neutral sixth', 'undecimal']],
  [33, 20, 'Undecimal major 6th', 'major', ['11-limit-ji'], ['M6', 'undecimal']],
  [56, 33, 'Septimal-undecimal major 6th', 'major', ['11-limit-ji'], ['M6', 'undecimal']],
  [55, 32, 'Undecimal diminished 7th', 'diminished', ['11-limit-ji'], ['d7', 'undecimal']],
  [20, 11, 'Undecimal minor 7th', 'minor', ['11-limit-ji'], ['m7', 'undecimal']],
  [11, 6, 'Undecimal neutral 7th', 'neutral', ['11-limit-ji', 'maqam'], ['n7', 'neutral seventh', 'undecimal']],
  [21, 11, 'Undecimal supermajor 7th', 'supermajor', ['11-limit-ji'], ['M7', 'undecimal']],
  [64, 33, 'Undecimal suboctave', 'diminished', ['11-limit-ji'], ['d8', 'undecimal']],
  [99, 80, 'Undecimal soft major 3rd', 'major', ['11-limit-ji'], ['M3', 'undecimal']],
  [99, 64, 'Undecimal sharp fifth', 'augmented', ['11-limit-ji'], ['A5', 'undecimal']],
  [33, 28, 'Submajor minor 3rd', 'minor', ['11-limit-ji'], ['m3', 'undecimal']],

  // ---- 13-limit Tridecimal ----
  [27, 26, 'Tridecimal third-tone', 'micro', ['13-limit-ji'], ['third-tone', 'tridecimal']],
  [26, 25, 'Tridecimal 1/3-tone', 'micro', ['13-limit-ji'], ['tridecimal']],
  [13, 12, 'Tridecimal neutral 2nd', 'neutral', ['13-limit-ji'], ['n2', 'neutral second', 'tridecimal']],
  [13, 11, 'Tridecimal minor 3rd (narrow)', 'subminor', ['13-limit-ji'], ['m3', 'tridecimal']],
  [13, 10, 'Tridecimal major 3rd (454¢)', 'supermajor', ['13-limit-ji'], ['M3', 'tridecimal']],
  [39, 32, 'Tridecimal minor 3rd (342¢)', 'neutral', ['13-limit-ji'], ['n3', 'tridecimal']],
  [16, 13, 'Tridecimal neutral 3rd (359¢)', 'subharmonic', ['13-limit-ji'], ['n3', 'tridecimal']],
  [65, 48, 'Tridecimal acute fourth', 'augmented', ['13-limit-ji'], ['P4', 'tridecimal']],
  [13, 9, 'Tridecimal diminished 5th', 'diminished', ['13-limit-ji'], ['d5', 'tridecimal']],
  [18, 13, 'Tridecimal augmented 4th', 'augmented', ['13-limit-ji'], ['A4', 'tridecimal']],
  [20, 13, 'Tridecimal subminor 6th', 'subminor', ['13-limit-ji'], ['m6', 'tridecimal']],
  [21, 13, 'Tridecimal minor 6th (Fibonacci)', 'minor', ['13-limit-ji'], ['m6', 'tridecimal', 'fibonacci']],
  [13, 8, 'Tridecimal neutral 6th (13th harmonic)', 'harmonic', ['13-limit-ji'], ['n6', '13th harmonic', 'tridecimal']],
  [22, 13, 'Tridecimal supermajor 6th', 'supermajor', ['13-limit-ji'], ['M6', 'tridecimal']],
  [26, 15, 'Tridecimal minor 7th', 'minor', ['13-limit-ji'], ['m7', 'tridecimal']],
  [65, 36, 'Tridecimal large minor 7th', 'minor', ['13-limit-ji'], ['m7', 'tridecimal']],
  [24, 13, 'Tridecimal neutral 7th', 'neutral', ['13-limit-ji'], ['n7', 'tridecimal']],
  [64, 39, 'Tridecimal major 6th', 'major', ['13-limit-ji'], ['M6', 'tridecimal']],
  [26, 21, 'Tridecimal neutral 3rd (370¢)', 'neutral', ['13-limit-ji'], ['n3', 'tridecimal']],

  // ---- Higher primes (17, 19, 23, 29, 31) ----
  [18, 17, 'Arabic lute half-step (18/17 ≈ 99¢)', 'minor', ['maqam', 'higher-prime'], ['m2', '17-limit', '12-tet approx']],
  [17, 16, '17th harmonic (Septendecimal semitone)', 'harmonic', ['higher-prime'], ['m2', '17-limit', '17th harmonic']],
  [17, 15, 'Septendecimal whole tone', 'major', ['higher-prime'], ['M2', '17-limit']],
  [17, 14, 'Septendecimal neutral 3rd', 'neutral', ['higher-prime'], ['n3', '17-limit']],
  [17, 12, 'Septendecimal tritone', 'augmented', ['higher-prime'], ['A4', 'tritone', '17-limit']],
  [17, 10, 'Septendecimal major 6th', 'major', ['higher-prime'], ['M6', '17-limit']],
  [17, 9, 'Septendecimal major 7th', 'major', ['higher-prime'], ['M7', '17-limit']],
  [32, 17, 'Subharmonic 17th (M7)', 'subharmonic', ['higher-prime'], ['M7', '17-limit']],
  [20, 19, 'Undevicesimal small semitone', 'minor', ['higher-prime'], ['m2', '19-limit']],
  [19, 18, 'Undevicesimal minor 2nd', 'minor', ['higher-prime'], ['m2', '19-limit']],
  [19, 16, '19th harmonic (Overtone minor 3rd)', 'harmonic', ['higher-prime'], ['m3', '19-limit', '19th harmonic']],
  [19, 15, 'Undevicesimal major 3rd', 'major', ['higher-prime'], ['M3', '19-limit']],
  [19, 12, 'Undevicesimal minor 6th', 'minor', ['higher-prime'], ['m6', '19-limit']],
  [19, 10, 'Undevicesimal major 7th', 'major', ['higher-prime'], ['M7', '19-limit']],
  [32, 19, 'Subharmonic 19th (M6)', 'subharmonic', ['higher-prime'], ['M6', '19-limit']],
  [24, 23, '23-limit small semitone', 'micro', ['higher-prime'], ['23-limit']],
  [23, 20, '23-limit wide whole tone', 'major', ['higher-prime'], ['M2', '23-limit']],
  [23, 18, '23-limit supermajor 3rd', 'supermajor', ['higher-prime'], ['M3', '23-limit']],
  [23, 16, '23rd harmonic (Vicesimotertial tritone)', 'harmonic', ['higher-prime'], ['A4', 'tritone', '23-limit', '23rd harmonic']],
  [32, 23, 'Subharmonic 23rd (d5)', 'subharmonic', ['higher-prime'], ['d5', '23-limit']],
  [29, 24, '29-limit neutral 3rd', 'neutral', ['higher-prime'], ['n3', '29-limit']],
  [29, 16, '29th harmonic', 'harmonic', ['higher-prime'], ['m7', '29-limit', '29th harmonic']],
  [32, 29, 'Subharmonic 29th (M2)', 'subharmonic', ['higher-prime'], ['M2', '29-limit']],
  [31, 30, '31-limit quarter-tone', 'micro', ['higher-prime'], ['31-limit', 'quarter-tone']],
  [31, 24, '31-limit supermajor 3rd', 'supermajor', ['higher-prime'], ['M3', '31-limit']],
  [31, 16, '31st harmonic', 'harmonic', ['higher-prime'], ['M7', '31-limit', '31st harmonic']],
  [32, 31, 'Subharmonic 31st', 'subharmonic', ['higher-prime'], ['micro', '31-limit']],

  // ---- Commas, Dieses, Kleismas & Schismas Atlas ----
  [4375, 4374, 'Ragisma', 'comma', ['7-limit-ji', 'comma'], ['comma', 'ragisma'], 'comma'],
  [2401, 2400, 'Breedsma (Fokker comma)', 'comma', ['7-limit-ji', 'comma'], ['comma', 'breedsma'], 'comma'],
  [32805, 32768, 'Schisma', 'comma', ['5-limit-ji', 'comma'], ['comma', 'schisma', 'grad'], 'comma'],
  [513, 512, 'Boehm comma', 'comma', ['higher-prime', 'comma'], ['comma', '19-limit'], 'comma'],
  [225, 224, 'Septimal kleisma (Marvel comma)', 'comma', ['7-limit-ji', 'comma'], ['comma', 'kleisma', 'marvel'], 'comma'],
  [15625, 15552, 'Kleisma', 'comma', ['5-limit-ji', 'comma'], ['comma', 'kleisma'], 'comma'],
  [1029, 1024, 'Gamelan residue', 'comma', ['7-limit-ji', 'comma'], ['comma', 'gamelan'], 'comma'],
  [1728, 1715, 'Orwell comma', 'comma', ['7-limit-ji', 'comma'], ['comma', 'orwell'], 'comma'],
  [126, 125, 'Septimal semicomma (Starling)', 'comma', ['7-limit-ji', 'comma'], ['comma', 'semicomma'], 'comma'],
  [245, 243, 'Minor Bohlen-Pierce diesis', 'comma', ['7-limit-ji', 'bohlen-pierce', 'comma'], ['comma', 'diesis'], 'comma'],
  [100, 99, "Ptolemy's 11-limit comma", 'comma', ['11-limit-ji', 'comma'], ['comma', 'undecimal'], 'comma'],
  [99, 98, 'Undecimal diesis', 'comma', ['11-limit-ji', 'comma'], ['comma', 'undecimal'], 'comma'],
  [2048, 2025, 'Diaschisma', 'comma', ['5-limit-ji', 'comma'], ['comma', 'diaschisma'], 'comma'],
  [81, 80, 'Syntonic comma (Didymus)', 'comma', ['5-limit-ji', 'comma'], ['comma', 'didymus', 'ptolemaic'], 'comma'],
  [531441, 524288, 'Pythagorean comma (Ditonic)', 'comma', ['pythagorean', 'comma'], ['comma', 'ditonic'], 'comma'],
  [88, 87, '29-limit quarter-comma', 'comma', ['higher-prime', 'comma'], ['comma', '29-limit'], 'comma'],
  [65, 64, 'Tridecimal comma', 'comma', ['13-limit-ji', 'comma'], ['comma', 'tridecimal'], 'comma'],
  [64, 63, 'Septimal comma (Archytas)', 'comma', ['7-limit-ji', 'comma'], ['comma', 'archytas'], 'comma'],
  [56, 55, 'Ptolemy enharmonic 1/6-tone', 'comma', ['11-limit-ji', 'comma'], ['comma', 'undecimal'], 'comma'],
  [50, 49, 'Erlich decatonic comma (Tritone diesis)', 'comma', ['7-limit-ji', 'comma'], ['comma', 'diesis'], 'comma'],
  [49, 48, 'Septimal slendro diesis', 'comma', ['7-limit-ji', 'comma'], ['comma', 'diesis'], 'comma'],
  [3125, 3072, 'Magic comma', 'comma', ['5-limit-ji', 'comma'], ['comma', 'magic'], 'comma'],
  [45, 44, 'Undecimal fifth-tone', 'comma', ['11-limit-ji', 'comma'], ['comma', 'fifth-tone'], 'comma'],
  [40, 39, 'Tridecimal fifth-tone', 'comma', ['13-limit-ji', 'comma'], ['comma', 'fifth-tone'], 'comma'],
  [128, 125, 'Enharmonic diesis (Lesser)', 'comma', ['5-limit-ji', 'comma'], ['comma', 'diesis', 'lesser diesis'], 'comma'],
  [36, 35, 'Septimal quarter-tone', 'comma', ['7-limit-ji', 'comma'], ['quarter-tone', 'diesis'], 'comma'],
  [250, 243, 'Maximal diesis', 'comma', ['5-limit-ji', 'comma'], ['comma', 'diesis'], 'comma'],
  [33, 32, 'Undecimal quarter-tone', 'comma', ['11-limit-ji', 'maqam', 'comma'], ['quarter-tone', 'al-farabi'], 'comma'],
  [648, 625, 'Greater diesis', 'comma', ['5-limit-ji', 'comma'], ['comma', 'diesis'], 'comma'],
  [2187, 2000, 'Large Pythagorean-5th diesis', 'major', ['5-limit-ji'], ['M2']],

  // ---- Compound intervals (> octave) ----
  [17, 8, '17th harmonic (Compound m9)', 'harmonic', ['higher-prime'], ['m9', 'compound'], 'compound'],
  [9, 4, 'Major 9th', 'major', ['pythagorean', '5-limit-ji'], ['M9', 'ninth', 'compound'], 'compound'],
  [20, 9, 'Minor major 9th', 'major', ['5-limit-ji'], ['M9', 'compound'], 'compound'],
  [16, 7, 'Septimal major 9th', 'supermajor', ['7-limit-ji'], ['M9', 'septimal', 'compound'], 'compound'],
  [19, 8, 'Harmonic minor 10th (19:8)', 'harmonic', ['higher-prime'], ['m10', 'compound'], 'compound'],
  [7, 3, 'Septimal minor 10th (7:3)', 'subminor', ['7-limit-ji', 'bohlen-pierce'], ['m10', 'compound', 'septimal'], 'compound'],
  [12, 5, 'Just minor 10th', 'minor', ['5-limit-ji'], ['m10', 'compound'], 'compound'],
  [5, 2, 'Just major 10th (5:2)', 'major', ['5-limit-ji'], ['M10', 'tenth', 'compound'], 'compound'],
  [21, 8, 'Septimal 11th (21:8)', 'perfect', ['7-limit-ji'], ['P11', 'compound', 'septimal'], 'compound'],
  [8, 3, 'Perfect 11th', 'perfect', ['pythagorean', '5-limit-ji'], ['P11', 'eleventh', 'compound'], 'compound'],
  [11, 4, 'Harmonic 11th (11:4)', 'harmonic', ['11-limit-ji'], ['A11', 'compound', 'undecimal'], 'compound'],
  [3, 1, 'Tritave / Perfect 12th (3:1)', 'perfect', ['pythagorean', '5-limit-ji', 'bohlen-pierce'], ['P12', 'tritave', 'twelfth', 'compound', 'base-3'], 'compound'],
  [13, 4, 'Harmonic 13th (13:4)', 'harmonic', ['13-limit-ji'], ['n13', 'compound', 'tridecimal'], 'compound'],
  [10, 3, 'Just major 13th (10:3)', 'major', ['5-limit-ji'], ['M13', 'thirteenth', 'compound'], 'compound'],
  [7, 2, 'Compound harmonic 7th (7:2)', 'harmonic', ['7-limit-ji'], ['m14', 'compound', 'septimal'], 'compound'],
  [15, 4, 'Just major 14th (15:4)', 'major', ['5-limit-ji'], ['M14', 'compound'], 'compound'],
  [4, 1, 'Double octave (Disdiapason)', 'perfect', ['pythagorean', '5-limit-ji'], ['P15', 'double octave', 'compound'], 'compound'],
  [9, 2, 'Compound major 9th + octave', 'major', ['pythagorean', '5-limit-ji'], ['M16', 'compound'], 'compound'],
  [5, 1, 'Two octaves + major 3rd (5:1)', 'major', ['5-limit-ji'], ['M17', 'compound', 'base-5'], 'compound'],
  [7, 1, 'Two octaves + harmonic 7th (7:1)', 'harmonic', ['7-limit-ji'], ['m21', 'compound'], 'compound'],
  [9, 1, 'Double tritave (9:1)', 'perfect', ['pythagorean', 'bohlen-pierce'], ['double tritave', 'compound', 'base-3'], 'compound'],
];

type RawRadical = [base: number, num: number, den: number, name: string, system: string, tags: string[]];

const RAW_RADICALS: RawRadical[] = [
  [2, 1, 12, '12-TET semitone (m2)', '12-tet', ['equal', 'm2', '100c']],
  [2, 2, 12, '12-TET whole tone (M2)', '12-tet', ['equal', 'M2', '200c']],
  [2, 3, 12, '12-TET minor 3rd (m3)', '12-tet', ['equal', 'm3', '300c']],
  [2, 4, 12, '12-TET major 3rd (M3)', '12-tet', ['equal', 'M3', '400c']],
  [2, 5, 12, '12-TET perfect 4th (P4)', '12-tet', ['equal', 'P4', '500c']],
  [2, 6, 12, '12-TET tritone (TT)', '12-tet', ['equal', 'TT', '600c']],
  [2, 7, 12, '12-TET perfect 5th (P5)', '12-tet', ['equal', 'P5', '700c']],
  [2, 8, 12, '12-TET minor 6th (m6)', '12-tet', ['equal', 'm6', '800c']],
  [2, 9, 12, '12-TET major 6th (M6)', '12-tet', ['equal', 'M6', '900c']],
  [2, 10, 12, '12-TET minor 7th (m7)', '12-tet', ['equal', 'm7', '1000c']],
  [2, 11, 12, '12-TET major 7th (M7)', '12-tet', ['equal', 'M7', '1100c']],
  [2, 1, 24, '24-TET quarter-tone', '24-tet', ['equal', 'quarter-tone', '50c']],
  [2, 3, 24, '24-TET neutral 2nd', '24-tet', ['equal', 'n2', '150c']],
  [2, 7, 24, '24-TET neutral 3rd', '24-tet', ['equal', 'n3', '350c']],
  [2, 11, 24, '24-TET half-sharp 4th', '24-tet', ['equal', '550c']],
  [2, 17, 24, '24-TET neutral 6th', '24-tet', ['equal', 'n6', '850c']],
  [2, 21, 24, '24-TET neutral 7th', '24-tet', ['equal', 'n7', '1050c']],
  [2, 5, 19, '19-TET minor 3rd', '19-tet', ['equal', 'meantone', 'm3']],
  [2, 6, 19, '19-TET major 3rd', '19-tet', ['equal', 'meantone', 'M3']],
  [2, 11, 19, '19-TET fifth', '19-tet', ['equal', 'meantone', 'P5']],
  [2, 1, 31, '31-TET diesis (1 step)', '31-tet', ['equal', 'meantone', 'diesis']],
  [2, 8, 31, '31-TET minor 3rd', '31-tet', ['equal', 'meantone', 'm3']],
  [2, 10, 31, '31-TET major 3rd (≈ 5/4)', '31-tet', ['equal', 'meantone', 'M3']],
  [2, 18, 31, '31-TET fifth', '31-tet', ['equal', 'meantone', 'P5']],
  [2, 25, 31, '31-TET harmonic 7th (≈ 7/4)', '31-tet', ['equal', 'meantone', 'septimal', '7/4']],
  [2, 1, 53, '53-TET Holdrian comma', '53-tet', ['equal', 'comma', 'turkish']],
  [2, 17, 53, '53-TET just major 3rd', '53-tet', ['equal', 'M3']],
  [2, 31, 53, '53-TET fifth', '53-tet', ['equal', 'P5']],
  [3, 1, 13, 'Bohlen-Pierce 1 step', 'bohlen-pierce', ['equal', 'tritave', 'bp-13']],
  [3, 4, 13, 'Bohlen-Pierce 4 steps (≈ 7/5)', 'bohlen-pierce', ['equal', 'tritave', 'bp-13']],
  [3, 6, 13, 'Bohlen-Pierce 6 steps (≈ 5/3)', 'bohlen-pierce', ['equal', 'tritave', 'bp-13']],
  [3, 7, 13, 'Bohlen-Pierce 7 steps (≈ 9/5)', 'bohlen-pierce', ['equal', 'tritave', 'bp-13']],
  [3, 10, 13, 'Bohlen-Pierce 10 steps (≈ 7/3)', 'bohlen-pierce', ['equal', 'tritave', 'bp-13']],
];

function familyForPrime(p: number, cents: number, force?: IntervalFamily): IntervalFamily {
  if (force) return force;
  if (cents > 1225) return 'compound';
  if (p <= 3) return '3-limit';
  if (p <= 5) return '5-limit';
  if (p <= 7) return '7-limit';
  if (p <= 11) return '11-limit';
  if (p <= 13) return '13-limit';
  return 'higher';
}

function buildCatalog(): IntervalEntry[] {
  const seen = new Set<string>();
  const out: IntervalEntry[] = [];

  for (const [rawN, rawD, name, quality, rawSys = [], rawTags = [], forceFamily] of RAW_RATIOS) {
    const g = gcdNum(rawN, rawD);
    const n = rawN / g;
    const d = rawD / g;
    if (n <= 0 || d <= 0) continue;
    const ratio = `${n}/${d}`;
    if (seen.has(ratio)) continue;
    seen.add(ratio);

    const pLim = Math.max(largestPrimeFactor(n), largestPrimeFactor(d));
    const on = oddPart(n);
    const od = oddPart(d);
    const oLim = Math.max(on, od);
    const prod = BigInt(n) * BigInt(d);
    const cents = round3(1200 * Math.log2(n / d));
    const tenney = round3(Math.log2(n) + Math.log2(d));
    const family = familyForPrime(pLim, cents, forceFamily);
    const stepClass = classifyStep(cents, family === 'comma');
    const polarity: IntervalPolarity = on === od ? 'balanced' : (on > od ? 'otonal' : 'utonal');

    const sysSet = new Set(rawSys);
    if (SHRUTI_22.has(ratio)) sysSet.add('indian-22-shruti');
    if (PARTCH_43.has(ratio)) sysSet.add('partch-43');
    const systems = [...sysSet];

    const tagSet = new Set<string>([
      ...rawTags,
      `${pLim}-limit`,
      `odd-${oLim}`,
      stepClass,
      quality,
      polarity,
      ...systems,
    ]);

    const legacyFile = LEGACY_KEYS.has(ratio) ? `intervals/${n}-${d}.json` : undefined;
    out.push({
      id: `int:${n}-${d}`,
      name,
      kind: 'rational',
      n,
      d,
      ratio,
      exprUp: n === d ? '1' : `(${n}/${d})`,
      exprDown: n === d ? '1' : `(${d}/${n})`,
      cents,
      nearest12Tet: nearest12(cents),
      primeLimit: pLim,
      oddLimit: oLim,
      tenneyHeight: tenney,
      benedettiHeight: prod.toString(),
      family,
      stepClass,
      quality,
      polarity,
      systems,
      tags: [...tagSet],
      color: FAMILY_COLOR[family],
      legacyFile,
    });
  }

  for (const [base, rawNum, rawDen, name, system, rawTags] of RAW_RADICALS) {
    const g = gcdNum(rawNum, rawDen);
    const num = rawNum / g;
    const den = rawDen / g;
    const key = `${base}^(${num}/${den})`;
    if (seen.has(key)) continue;
    seen.add(key);
    const cents = round3(1200 * (num / den) * Math.log2(base));
    const stepClass = classifyStep(cents, false);
    const exprUp = den === 1 ? `${base}^${num}` : `${base}^(${num}/${den})`;
    const exprDown = den === 1 ? `${base}^(-${num})` : `${base}^(-${num}/${den})`;
    out.push({
      id: `int:rad-${base}-${num}-${den}`,
      name,
      kind: 'radical',
      radBase: base,
      radNum: num,
      radDen: den,
      ratio: exprUp,
      exprUp,
      exprDown,
      cents,
      nearest12Tet: nearest12(cents),
      primeLimit: null,
      oddLimit: null,
      tenneyHeight: null,
      benedettiHeight: null,
      family: 'equal',
      stepClass,
      quality: 'equal',
      polarity: 'balanced',
      systems: [system],
      tags: [...new Set([...rawTags, system, stepClass, 'equal', 'irrational'])],
      color: FAMILY_COLOR.equal,
    });
  }

  out.sort((a, b) => a.cents - b.cents || (a.tenneyHeight ?? 999) - (b.tenneyHeight ?? 999));
  return out;
}

export const INTERVAL_CATALOG: readonly IntervalEntry[] = buildCatalog();

/** Compile any interval entry into an exact RMT InputScore ascending (up) or descending (down). */
export function compileIntervalScore(entry: IntervalEntry, direction: IntervalDirection = 'up'): InputScore {
  const factor = direction === 'down' ? entry.exprDown : entry.exprUp;
  const freq = factor === '1' ? 'base.f' : `${factor} * base.f`;
  return {
    baseNote: { frequency: '263', startTime: '0', duration: '1' },
    notes: [
      {
        id: 1,
        startTime: 'base.t',
        duration: 'base.d',
        frequency: freq,
        color: entry.color,
      },
    ],
    meta: {
      title: `${entry.name} ${direction === 'down' ? '↓' : '↑'}`,
      tuning: entry.kind === 'radical' ? entry.systems[0] : `${entry.primeLimit}-limit JI`,
      tags: [...entry.tags],
    },
  };
}

/** Display label of an interval flipped when descending. */
export function formatIntervalRatio(entry: IntervalEntry, direction: IntervalDirection): string {
  if (direction === 'up') return entry.ratio;
  if (entry.kind === 'rational' && entry.n != null && entry.d != null) return `${entry.d}/${entry.n}`;
  return entry.exprDown;
}
