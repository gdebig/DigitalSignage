import { defineConfig } from 'vite';

export default defineConfig(({ mode }) => ({
  define: {
    // SN0-2 / ND-04: SIGNAGE_ALLOW_INSECURE hanya diteruskan pada mode development; produksi selalu kosong
    __SIGNAGE_ALLOW_INSECURE__: JSON.stringify(
      mode === 'development' && process.env.SIGNAGE_ALLOW_INSECURE === '1' ? '1' : ''
    )
  },
  server: {
    // SN0-3 / ND-02: ikat hanya ke loopback 127.0.0.1 (dev server tidak untuk produksi)
    host: '127.0.0.1',
    port: 5174,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:3000',
        changeOrigin: true
      },
      '/ws': {
        target: 'ws://127.0.0.1:3000',
        ws: true
      }
    }
  },
  preview: {
    // SN0-3 / ND-02: ikat hanya ke loopback 127.0.0.1 (vite preview tidak untuk produksi)
    host: '127.0.0.1',
    port: 5174,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:3000',
        changeOrigin: true
      },
      '/ws': {
        target: 'ws://127.0.0.1:3000',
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
