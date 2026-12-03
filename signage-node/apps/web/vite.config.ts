import { defineConfig } from 'vite';

export default defineConfig(({ mode }) => ({
  define: {
    // SN0-2 / ND-04: SIGNAGE_ALLOW_INSECURE hanya diteruskan pada mode development; produksi selalu kosong
    __SIGNAGE_ALLOW_INSECURE__: JSON.stringify(
      mode === 'development' && process.env.SIGNAGE_ALLOW_INSECURE === '1' ? '1' : ''
    )
  },
  server: {
    host: true,
    port: 5174,
    proxy: {
      '/api': {
        target: 'http://localhost:3000',
        changeOrigin: true
      },
      '/ws': {
        target: 'ws://localhost:3000',
        ws: true
      }
    }
  },
  preview: {
    host: true,
    port: 5174,
    proxy: {
      '/api': {
        target: 'http://localhost:3000',
        changeOrigin: true
      },
      '/ws': {
        target: 'ws://localhost:3000',
        ws: true
      }
    }
  },
  build: {
    rollupOptions: {
      external: ['node:crypto', 'crypto', 'ws']
    }
  }
}));
