/* tslint:disable */
/* eslint-disable */

/**
 * Dependency graph with bidirectional indexing
 */
export class DependencyGraph {
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Add or update dependencies for a note from JavaScript
     */
    addNote(note_id: number, deps: Uint32Array, references_base: boolean): void;
    /**
     * Clear the entire graph
     */
    clear(): void;
    /**
     * Detect cycles and return them as a serialized value
     */
    detectCycles(): any;
    /**
     * Get all transitive dependencies as an array
     */
    getAllDependencies(note_id: number): Uint32Array;
    /**
     * Get all transitive dependents as an array
     */
    getAllDependents(note_id: number): Uint32Array;
    /**
     * Get base note dependents as an array
     */
    getBaseNoteDependents(): Uint32Array;
    /**
     * Get direct dependencies as an array
     */
    getDependencies(note_id: number): Uint32Array;
    /**
     * Get direct dependents as an array
     */
    getDependents(note_id: number): Uint32Array;
    /**
     * Get evaluation order for given note IDs
     */
    getEvaluationOrder(note_ids: Uint32Array): Uint32Array;
    /**
     * Get graph statistics as a JavaScript object
     */
    getStats(): any;
    /**
     * Check if there's a dependency path between two notes
     */
    hasDependencyPath(source: number, target: number): boolean;
    /**
     * Check if a note exists in the graph
     */
    hasNote(note_id: number): boolean;
    /**
     * Create a new empty dependency graph
     */
    constructor();
    /**
     * Remove a note from JavaScript
     */
    removeNote(note_id: number): void;
    /**
     * Bulk sync from JavaScript data
     */
    syncFromJs(data: any): void;
    /**
     * Get the number of notes in the graph
     */
    readonly noteCount: number;
}

/**
 * Expression compiler
 */
export class ExpressionCompiler {
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Compile a text expression to binary bytecode from JavaScript
     */
    compile(text_expr: string): any;
    /**
     * Create a new compiler
     */
    constructor();
}

/**
 * Arbitrary-precision rational number
 *
 * Wraps num-rational's BigRational to provide a JavaScript-compatible API.
 */
export class Fraction {
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Get the absolute value
     */
    abs(): Fraction;
    /**
     * Add two fractions
     */
    add(other: Fraction): Fraction;
    /**
     * Clone this fraction
     */
    clone(): Fraction;
    /**
     * Compare this fraction to another
     * Returns -1 if self < other, 0 if equal, 1 if self > other
     */
    compare(other: Fraction): number;
    /**
     * Get the denominator as a string (for large values)
     */
    denominatorStr(): string;
    /**
     * Divide two fractions
     */
    div(other: Fraction): Fraction;
    /**
     * Check if this fraction equals another
     */
    equals(other: Fraction): boolean;
    /**
     * Create a Fraction from a floating-point number
     */
    static fromF64(value: number): Fraction;
    /**
     * Create a Fraction from a single integer
     */
    static fromInt(n: number): Fraction;
    /**
     * Create a Fraction from a string like "3/4" or "1.5"
     */
    static fromString(s: string): Fraction;
    /**
     * Get the reciprocal (1/x)
     */
    inverse(): Fraction;
    /**
     * Check if this is negative
     */
    isNegative(): boolean;
    /**
     * Check if this is one
     */
    isOne(): boolean;
    /**
     * Check if this is positive
     */
    isPositive(): boolean;
    /**
     * Check if this is zero
     */
    isZero(): boolean;
    /**
     * Multiply two fractions
     */
    mul(other: Fraction): Fraction;
    /**
     * Negate the fraction
     */
    neg(): Fraction;
    /**
     * Create a new Fraction from numerator and denominator
     */
    constructor(num: number, den: number);
    /**
     * Get the numerator as a string (for large values)
     */
    numeratorStr(): string;
    /**
     * Subtract two fractions
     */
    sub(other: Fraction): Fraction;
    /**
     * Convert to f64
     */
    toF64(): number;
    /**
     * Convert to string representation "n/d" or "n" if d=1
     */
    toString(): string;
    /**
     * Get the denominator
     */
    readonly d: number;
    /**
     * Get the absolute numerator
     */
    readonly n: number;
    /**
     * Get the sign (-1, 0, or 1)
     */
    readonly s: number;
}

/**
 * Evaluator whose notes and values live in WASM memory across calls
 */
export class PersistentEvaluator {
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Evaluate a batch of notes, one variable at a time in dependency order.
     *
     * Every note of the batch is evaluated from scratch; a note outside it
     * keeps its values and is read as it is. An id that is not registered
     * names a note that no longer exists, and its values are dropped.
     *
     * Returns the number of notes evaluated. Afterwards `hasProblems` tells
     * whether there is anything to report.
     */
    evaluateDirty(note_ids: Uint32Array): number;
    /**
     * Whether a note has evaluated values
     */
    hasCachedNote(note_id: number): boolean;
    /**
     * Forget every note and every value.
     * Expressions go too: after a module is replaced the same ids may carry
     * different expressions.
     */
    invalidateAll(): void;
    /**
     * Create an evaluator with no notes
     */
    constructor();
    /**
     * One exact value as text, `numerator/denominator` in hexadecimal with
     * the sign on the numerator (`-1f/a0`); empty when the note has no exact
     * value for the variable. For the values `readNote` marks as too large
     * for a number. Hexadecimal because both ends convert it in time
     * proportional to its length, which decimal digits do not allow.
     */
    readBigValue(note_id: number, var_index: number): string;
    /**
     * The evaluated values of one note; empty when it has none.
     *
     * The corruption flags come first, then three numbers per variable in
     * bytecode index order: a kind and two operands.
     *
     * | kind | meaning | operands |
     * |---|---|---|
     * | 0 | no value | |
     * | 1 | exact fraction | signed numerator, denominator |
     * | 2 | exact fraction too large for a number | none: call `readBigValue` |
     * | 3 | irrational | the float, its magnitude times 1,000,000 rounded |
     */
    readNote(note_id: number): Float64Array;
    /**
     * Register notes, replacing all expressions of each.
     *
     * `packed` is a sequence of notes, integers little-endian:
     *
     * ```text
     * u32  note id
     * u8   number of expressions that follow
     *        u8   variable index
     *        u32  bytecode length
     *        ...  bytecode
     * ```
     *
     * Returns the number of notes registered. Evaluated values are left
     * alone: pass the ids to `evaluateDirty` to bring them up to date.
     */
    registerNotes(packed: Uint8Array): number;
    /**
     * Forget a note: its expressions and its values
     */
    removeNote(note_id: number): void;
    /**
     * The true cycles of the last evaluation, and forget them. Each loop is
     * its length followed by its variables, packed `(noteId << 3) | varIndex`,
     * each reading the next and the last reading the first.
     */
    takeCycles(): Uint32Array;
    /**
     * How many divisions by zero the last evaluation replaced by 1, and forget them
     */
    takeDivisionsByZero(): number;
    /**
     * The expressions the last evaluation could not run, and forget them:
     * one line each, the packed variable, a tab, the reason.
     */
    takeFailures(): string;
    /**
     * The unresolved references of the last evaluation, and forget them:
     * pairs of packed variables, the reader and what it tried to read.
     */
    takeUnresolved(): Uint32Array;
    /**
     * Number of evaluated notes
     */
    readonly cacheSize: number;
    /**
     * Bumped whenever cached values may have changed
     */
    readonly generation: bigint;
    /**
     * Whether the last `evaluateDirty` left anything to report
     */
    readonly hasProblems: boolean;
    /**
     * Number of registered notes
     */
    readonly noteCount: number;
}

export function canonicalizeV2Expression(src: string, max_fuel: number): string;

export function decodeRmtbText(bytes: Uint8Array): string;

export function encodeRmtbText(text: string): Uint8Array;

/**
 * Detect cycles across flat packed `(from_var, to_var)` edges via Kahn's algorithm.
 * Returns `true` if a cycle exists.
 */
export function hasDependencyCycleFlat(edges: Uint32Array): boolean;

/**
 * Initialize the WASM module
 * Call this once when loading the module to set up panic hooks
 */
export function init(): void;

export function verifyV2Bytecode(code: Uint8Array, max_ops: number, max_big_bytes: number): number;

/**
 * Get the version of the rmt-core library
 */
export function version(): string;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_persistentevaluator_free: (a: number, b: number) => void;
    readonly persistentevaluator_new: () => number;
    readonly persistentevaluator_registerNotes: (a: number, b: number, c: number) => [number, number, number];
    readonly persistentevaluator_removeNote: (a: number, b: number) => void;
    readonly persistentevaluator_invalidateAll: (a: number) => void;
    readonly persistentevaluator_noteCount: (a: number) => number;
    readonly persistentevaluator_evaluateDirty: (a: number, b: number, c: number) => number;
    readonly persistentevaluator_hasProblems: (a: number) => number;
    readonly persistentevaluator_takeCycles: (a: number) => [number, number];
    readonly persistentevaluator_takeUnresolved: (a: number) => [number, number];
    readonly persistentevaluator_takeFailures: (a: number) => [number, number];
    readonly persistentevaluator_takeDivisionsByZero: (a: number) => number;
    readonly persistentevaluator_cacheSize: (a: number) => number;
    readonly persistentevaluator_generation: (a: number) => bigint;
    readonly persistentevaluator_hasCachedNote: (a: number, b: number) => number;
    readonly persistentevaluator_readNote: (a: number, b: number) => [number, number];
    readonly persistentevaluator_readBigValue: (a: number, b: number, c: number) => [number, number];
    readonly __wbg_expressioncompiler_free: (a: number, b: number) => void;
    readonly expressioncompiler_new: () => number;
    readonly expressioncompiler_compile: (a: number, b: number, c: number) => any;
    readonly __wbg_fraction_free: (a: number, b: number) => void;
    readonly fraction_new: (a: number, b: number) => number;
    readonly fraction_fromInt: (a: number) => number;
    readonly fraction_fromString: (a: number, b: number) => [number, number, number];
    readonly fraction_fromF64: (a: number) => number;
    readonly fraction_add: (a: number, b: number) => number;
    readonly fraction_sub: (a: number, b: number) => number;
    readonly fraction_mul: (a: number, b: number) => number;
    readonly fraction_div: (a: number, b: number) => number;
    readonly fraction_neg: (a: number) => number;
    readonly fraction_abs: (a: number) => number;
    readonly fraction_inverse: (a: number) => number;
    readonly fraction_equals: (a: number, b: number) => number;
    readonly fraction_compare: (a: number, b: number) => number;
    readonly fraction_toF64: (a: number) => number;
    readonly fraction_s: (a: number) => number;
    readonly fraction_n: (a: number) => number;
    readonly fraction_d: (a: number) => number;
    readonly fraction_numeratorStr: (a: number) => [number, number];
    readonly fraction_denominatorStr: (a: number) => [number, number];
    readonly fraction_toString: (a: number) => [number, number];
    readonly fraction_clone: (a: number) => number;
    readonly fraction_isZero: (a: number) => number;
    readonly fraction_isOne: (a: number) => number;
    readonly fraction_isNegative: (a: number) => number;
    readonly fraction_isPositive: (a: number) => number;
    readonly hasDependencyCycleFlat: (a: number, b: number) => number;
    readonly canonicalizeV2Expression: (a: number, b: number, c: number) => [number, number, number, number];
    readonly verifyV2Bytecode: (a: number, b: number, c: number, d: number) => [number, number, number];
    readonly __wbg_dependencygraph_free: (a: number, b: number) => void;
    readonly dependencygraph_new: () => number;
    readonly dependencygraph_noteCount: (a: number) => number;
    readonly dependencygraph_hasNote: (a: number, b: number) => number;
    readonly dependencygraph_clear: (a: number) => void;
    readonly dependencygraph_addNote: (a: number, b: number, c: number, d: number, e: number) => void;
    readonly dependencygraph_removeNote: (a: number, b: number) => void;
    readonly dependencygraph_getAllDependents: (a: number, b: number) => [number, number];
    readonly dependencygraph_getAllDependencies: (a: number, b: number) => [number, number];
    readonly dependencygraph_getDependents: (a: number, b: number) => [number, number];
    readonly dependencygraph_getDependencies: (a: number, b: number) => [number, number];
    readonly dependencygraph_getBaseNoteDependents: (a: number) => [number, number];
    readonly dependencygraph_getEvaluationOrder: (a: number, b: number, c: number) => [number, number];
    readonly dependencygraph_detectCycles: (a: number) => any;
    readonly dependencygraph_hasDependencyPath: (a: number, b: number, c: number) => number;
    readonly dependencygraph_getStats: (a: number) => any;
    readonly dependencygraph_syncFromJs: (a: number, b: any) => [number, number];
    readonly encodeRmtbText: (a: number, b: number) => [number, number];
    readonly decodeRmtbText: (a: number, b: number) => [number, number, number, number];
    readonly version: () => [number, number];
    readonly init: () => void;
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_exn_store: (a: number) => void;
    readonly __externref_table_alloc: () => number;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __externref_table_dealloc: (a: number) => void;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
