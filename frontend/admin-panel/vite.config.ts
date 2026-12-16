import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'path';

export default defineConfig({
  plugins: [react()],
  resolve: {
    // Force a single React instance. The workspace package
    // `@insula/ui-restore-cart` is built standalone and (in the Docker
    // build) gets its own `node_modules/react` from its devDependencies.
    // Without dedupe, Vite bundles that second copy into the package's
    // chunk; its hooks dispatcher is null, so any hook in RestoreCartLayout
    // (e.g. useState) crashes with "Cannot read properties of null
    // (reading 'useState')" — which broke the /backups/restore page.
    dedupe: ['react', 'react-dom'],
    alias: {
      '@': path.resolve(__dirname, './src'),
      // Shared panel code, consumed as source (packages/ui-shared/AGENTS.md).
      '@insula/ui-shared': path.resolve(__dirname, '../../packages/ui-shared/src'),
      // The one panel module the shared code may use: this panel's API client.
      '@insula/panel-api': path.resolve(__dirname, './src/lib/api-client.ts'),
    },
  },
  server: {
    proxy: {
      '/api': {
        target: 'http://localhost:3000',
        changeOrigin: true,
      },
    },
  },
});
