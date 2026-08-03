import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  base: './',
  plugins: [react()],
  define: {
    __AC3_MODULE_URL__: JSON.stringify('ac3-mod.mjs')
  },
  build: {
    rollupOptions: {
      external: ['/ac3-mod.mjs']
    }
  },
  server: {
    host: true,
    port: 5173,
    allowedHosts: true,
    proxy: {
      '/socket.io': {
        target: 'http://localhost:3001',
        ws: true
      }
    }
  }
});
