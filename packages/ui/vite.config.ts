import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

/**
 * ui dev server 配置（架构 §4；www 端口固定 5173，供 Playwright 的 webServer 使用）。
 * tailwind / design tokens 归 S1-UI-01，本期不装。
 */
export default defineConfig({
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
  },
  build: {
    outDir: 'dist',
    sourcemap: true,
  },
});
