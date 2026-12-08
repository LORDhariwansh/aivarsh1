import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'
import path from 'path'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@/site.config': path.resolve(import.meta.dirname, './src/offbeat/site.config.ts'),
      '@/lib/collage': path.resolve(import.meta.dirname, './src/offbeat/lib/collage.ts'),
      '@/data/work': path.resolve(import.meta.dirname, './src/offbeat/data/work.ts'),
      '@/components': path.resolve(import.meta.dirname, './src/offbeat/components'),
      'next/link': path.resolve(import.meta.dirname, './src/offbeat/ui/Link.tsx'),
      '@': path.resolve(import.meta.dirname, './src'),
    },
  },
})
