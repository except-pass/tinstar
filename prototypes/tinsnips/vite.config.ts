import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { fileURLToPath } from 'node:url'
import tailwindcss from 'tailwindcss'
import autoprefixer from 'autoprefixer'

const protoDir = fileURLToPath(new URL('.', import.meta.url))
const rootDir = fileURLToPath(new URL('../..', import.meta.url))

export default defineConfig({
  root: protoDir,
  base: './',
  publicDir: fileURLToPath(new URL('./public', import.meta.url)),
  plugins: [react()],
  css: {
    postcss: {
      plugins: [
        tailwindcss({
          config: fileURLToPath(new URL('../../tailwind.config.ts', import.meta.url)),
        }),
        autoprefixer(),
      ],
    },
  },
  build: {
    outDir: fileURLToPath(new URL('../../dist-tinsnips', import.meta.url)),
    emptyOutDir: true,
    rollupOptions: {
      input: fileURLToPath(new URL('./index.html', import.meta.url)),
    },
  },
  resolve: {
    alias: {
      '@tinsnips': fileURLToPath(new URL('../../src/tinsnips', import.meta.url)),
    },
  },
  server: {
    fs: {
      allow: [rootDir],
    },
  },
})
