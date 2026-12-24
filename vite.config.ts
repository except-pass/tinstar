import { defineConfig } from 'vite'
import type { InlineConfig } from 'vitest'
import react from '@vitejs/plugin-react'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

function devTitle(): import('vite').Plugin {
  return {
    name: 'dev-title',
    apply: 'serve',
    transformIndexHtml(html) {
      return html.replace('<title>Tinstar', '<title>[DEV] Tinstar')
    },
  }
}

function tinsnipsPage(): import('vite').Plugin {
  return {
    name: 'tinsnips-page',
    configureServer(server) {
      server.middlewares.use((req, _res, next) => {
        const raw = req.url ?? '/'
        const path = raw.split('?')[0]
        if (path === '/tinsnips' || path === '/tinsnips/') {
          req.url = '/tinsnips.html' + (raw.includes('?') ? raw.slice(raw.indexOf('?')) : '')
        }
        next()
      })
    },
  }
}

const backendPort = process.env.TINSTAR_BACKEND_PORT ?? '5281'
const frontendPort = parseInt(process.env.TINSTAR_FRONTEND_PORT ?? '5280')

const testConfig = {
  globals: true,
  environment: 'jsdom',
  // Backend tests are pure Node (filesystem and child_process) and have no
  // business booting jsdom. Running them under the `node` environment is both
  // faster and avoids jsdom's dependency chain (html-encoding-sniffer →
  // @exodus/bytes), which is ESM-only and unrequireable on Node < 22.12.
  // Anything that genuinely needs the DOM stays on the default jsdom env.
  environmentMatchGlobs: [
    ['src/server/**', 'node'],
    ['tests/server/**', 'node'],
  ],
  setupFiles: ['./tests/setup.ts'],
} satisfies InlineConfig

function buildSha() {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  } catch {
    return null // Packaged source may lack Git.
  }
}

export default defineConfig(({ command }) => ({
  // vitest 2 nests its own vite 5, so its `test` augmentation never reaches
  // the root vite 6 UserConfig. Spreading skips the excess-property check
  // (TS2769); `satisfies InlineConfig` above keeps the test config typed.
  ...{ test: testConfig },
  plugins: [react(), devTitle(), tinsnipsPage()],
  resolve: {
    alias: {
      '@tinstar/plugin-api': fileURLToPath(new URL('./packages/plugin-api/src/index.ts', import.meta.url)),
    },
  },
  build: {
    outDir: 'dist/client',
    rollupOptions: {
      input: {
        main: fileURLToPath(new URL('./index.html', import.meta.url)),
        tinsnips: fileURLToPath(new URL('./tinsnips.html', import.meta.url)),
      },
    },
  },
  define: {
    __TINSTAR_BUILD_SHA__: JSON.stringify(command === 'build' ? buildSha() : null),
    // Expose backend port so the SSE EventSource can connect directly,
    // bypassing the Vite proxy (which blocks other requests while SSE is active)
    '__TINSTAR_BACKEND_PORT__': JSON.stringify(backendPort),
  },
  server: {
    port: frontendPort,
    host: true,
    allowedHosts: true,
    proxy: {
      '/api/': {
        target: `http://localhost:${backendPort}`,
        configure: proxy => proxy.on('proxyReq', (proxyReq, req) => {
          // A forwarded identity would make a remote dev client look like the local owner.
          for (const header of Object.keys(req.headers)) {
            if (header.startsWith('tailscale-')) proxyReq.removeHeader(header)
          }
          const { origin, host } = req.headers
          if (host && (origin === `http://${host}` || origin === `https://${host}`)) {
            proxyReq.setHeader('origin', `http://localhost:${backendPort}`)
          }
        }),
      },
      '/s/': {
        target: `http://localhost:${backendPort}`,
        ws: true,
      },
    },
  },
}))
