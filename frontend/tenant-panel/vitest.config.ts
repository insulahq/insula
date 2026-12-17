import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import path from 'path';

export default defineConfig({
  plugins: [react()],
  test: {
    globals: true,
    environment: 'jsdom',
    setupFiles: ['../../packages/ui-shared/src/vitest-setup.ts'],
    css: true,
  },
  resolve: {
    alias: {
      // Must precede '@': the real setup loads Monaco's ESM + `?worker` imports.
      '@/lib/monaco-setup': path.resolve(__dirname, './src/test-stubs/monaco-setup.ts'),
      '@': path.resolve(__dirname, './src'),
      // Resolve contracts from SOURCE in tests, not packages/api-contracts/dist.
      // Against dist, a stale build surfaces as "<someExport> is not a function"
      // — which reads like a product bug, not a missing build step, and is
      // invisible in CI because CI always builds fresh. See CLAUDE.md on
      // `tsc --build --force`.
      '@insula/api-contracts': path.resolve(__dirname, '../../packages/api-contracts/src/index.ts'),
      // The shared restore cart likewise (a worktree's node_modules is the main checkout's).
      '@insula/ui-restore-cart': path.resolve(__dirname, '../../packages/ui-restore-cart/src/index.ts'),
      '@insula/ui-shared': path.resolve(__dirname, '../../packages/ui-shared/src'),
      '@insula/panel-api': path.resolve(__dirname, './src/lib/api-client.ts'),
    },
  },
});
