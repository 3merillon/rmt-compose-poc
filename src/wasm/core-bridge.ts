/**
 * Single-init memoized loader for the compiled Rust `rmt-core` WASM engine
 * (`/wasm/rmt_core/rmt_core.js` + `rmt_core_bg.wasm`).
 *
 * Prevents the repeated concurrent `init()` race from the earlier `rust-port-wip`
 * snapshot and degrades gracefully to `null` if WASM fails to load in a restricted host.
 */

export interface RmtCoreWasmApi {
  version: () => string;
  encodeRmtbText: (text: string) => Uint8Array;
  decodeRmtbText: (bytes: Uint8Array) => string;
  canonicalizeV2Expression: (src: string, maxFuel: number) => string;
  verifyV2Bytecode: (code: Uint8Array, maxOps: number, maxBigBytes: number) => number;
  hasDependencyCycleFlat: (edges: Uint32Array) => boolean;
}

let initPromise: Promise<RmtCoreWasmApi | null> | null = null;
let loadedApi: RmtCoreWasmApi | null = null;

export function getLoadedRmtCoreWasm(): RmtCoreWasmApi | null {
  return loadedApi;
}

export function initRmtCoreWasm(baseUrl = '/wasm/rmt_core'): Promise<RmtCoreWasmApi | null> {
  if (initPromise) return initPromise;
  initPromise = (async () => {
    try {
      const jsUrl = `${baseUrl.replace(/\/+$/, '')}/rmt_core.js`;
      const wasmUrl = `${baseUrl.replace(/\/+$/, '')}/rmt_core_bg.wasm`;
      const mod = (await import(/* @vite-ignore */ jsUrl)) as RmtCoreWasmApi & {
        default: (input?: { module_or_path: string | URL | Request | Response | BufferSource | WebAssembly.Module }) => Promise<unknown>;
      };
      await mod.default({ module_or_path: wasmUrl });
      loadedApi = {
        version: mod.version,
        encodeRmtbText: mod.encodeRmtbText,
        decodeRmtbText: mod.decodeRmtbText,
        canonicalizeV2Expression: mod.canonicalizeV2Expression,
        verifyV2Bytecode: mod.verifyV2Bytecode,
        hasDependencyCycleFlat: mod.hasDependencyCycleFlat,
      };
      return loadedApi;
    } catch (e) {
      console.warn('[rmt-wasm] Core WASM unavailable; keeping TypeScript engine active.', e);
      return null;
    }
  })();
  return initPromise;
}

/** Encode a score string into `.rmtb` binary when WASM is ready (otherwise raw UTF-8). */
export async function encodeScoreBinary(jsonText: string): Promise<{ bytes: Uint8Array; format: 'rmtb' | 'json' }> {
  const wasm = await initRmtCoreWasm();
  if (wasm) return { bytes: wasm.encodeRmtbText(jsonText), format: 'rmtb' };
  return { bytes: new TextEncoder().encode(jsonText), format: 'json' };
}

/** Decode either an `.rmtb` binary payload (magic `RMTB`) or UTF-8 JSON bytes. */
export async function decodeScoreBinary(bytes: Uint8Array): Promise<string> {
  if (bytes.length >= 4 && bytes[0] === 0x52 && bytes[1] === 0x4D && bytes[2] === 0x54 && bytes[3] === 0x42) {
    const wasm = await initRmtCoreWasm();
    if (!wasm) throw new Error('RMT Core WASM is required to decode .rmtb binary scores.');
    return wasm.decodeRmtbText(bytes);
  }
  return new TextDecoder().decode(bytes);
}
