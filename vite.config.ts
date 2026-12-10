import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';

const PUBLIC_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'public');
const RAW_PUBLIC_PREFIXES = ['wasm', 'worklets'] as const;
const RAW_MIME: Record<string, string> = {
  '.js': 'text/javascript; charset=utf-8',
  '.wasm': 'application/wasm',
};

// Vite 7 dev intercepts ES/worklet imports under public/ via transformMiddleware
// and throws, even with /* @vite-ignore */. Serve prebuilt WASM glue and AudioWorklet
// scripts verbatim in dev so behavior matches `vite preview` and production hosting.
function serveRawPublicRuntimeAssets(): Plugin {
  return {
    name: 'serve-raw-public-runtime-assets',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if ((req.method !== 'GET' && req.method !== 'HEAD') || !req.url) return next();
        let pathname: string;
        try {
          pathname = decodeURIComponent(req.url.split('?', 1)[0]);
        } catch {
          return next();
        }
        const rel = pathname.replace(/^\/+/, '');
        const prefix = RAW_PUBLIC_PREFIXES.find((dir) => rel.startsWith(`${dir}/`));
        if (!prefix) return next();
        const ext = path.extname(rel).toLowerCase();
        const mime = RAW_MIME[ext];
        if (!mime) return next();
        const allowedRoot = path.resolve(PUBLIC_ROOT, prefix) + path.sep;
        const absPath = path.resolve(PUBLIC_ROOT, rel);
        if (!absPath.startsWith(allowedRoot)) return next();
        let stat: fs.Stats;
        try {
          stat = fs.statSync(absPath);
        } catch {
          return next();
        }
        if (!stat.isFile()) return next();
        res.statusCode = 200;
        res.setHeader('Content-Type', mime);
        res.setHeader('Content-Length', stat.size);
        res.setHeader('Cache-Control', 'no-cache');
        if (req.method === 'HEAD') {
          res.end();
          return;
        }
        fs.createReadStream(absPath).pipe(res);
      });
    },
  };
}

export default defineConfig({
  plugins: [serveRawPublicRuntimeAssets()],
  server: {
    port: 3000,
    open: true
  },
  build: {
    outDir: 'dist',
    assetsDir: 'assets',
    rollupOptions: {
      output: {
        // Phase 8: split the ~653KB entry monolith into independently-cacheable chunks.
        // Each split is a verified singleton-free leaf (no eventBus/app-state/settingsStore),
        // so eventBus/app-state/settingsStore stay coalesced in the single entry chunk — no
        // duplication. `id` is normalized to forward slashes for reliable matching on Windows.
        manualChunks(id) {
          const s = id.replace(/\\/g, '/');
          // Third-party (fraction.js) — effectively immutable, highest cache value.
          if (s.includes('/node_modules/')) return 'vendor';
          if (!s.includes('/src/')) return;
          // Renderer: ~490KB clean leaf (imports only renderer-config.js).
          if (s.includes('/renderer/webgl2/renderer.ts') || s.includes('/renderer/webgl2/renderer-config.ts')) return 'renderer';
          // DSL grammar/compiler + the bytecode foundation it shares with core. Bundling
          // binary-note/binary-utils here breaks the core<->dsl cross-chunk cycle.
          if (s.includes('/src/dsl/') || s.endsWith('/src/binary-note.ts') || s.endsWith('/src/binary-utils.ts')) return 'dsl';
          // Instruments: singleton-free leaf (synth + sample + multisample).
          if (s.includes('/src/instruments/')) return 'instruments';
          // Everything else (player.js, module.js, workspace, menu-bar, modals, engine,
          // singletons, audio, theme, settings-store) -> default entry chunk.
        }
      }
    }
  },
  publicDir: 'public'
});