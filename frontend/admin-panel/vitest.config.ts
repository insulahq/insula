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
    // The shared package's tests run here, once, rather than in both panels.
    include: ['src/**/*.test.{ts,tsx}', '../../packages/ui-shared/src/**/*.test.{ts,tsx}'],
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
      // Resolve contracts from SOURCE in tests, not packages/api-contracts/dist.
      // Against dist, a stale build surfaces as "<someExport> is not a function"
      // — which reads like a product bug, not a missing build step, and is
      // invisible in CI because CI always builds fresh. See CLAUDE.md on
      // `tsc --build --force`.
      '@insula/api-contracts': path.resolve(__dirname, '../../packages/api-contracts/src/index.ts'),
      '@insula/ui-shared': path.resolve(__dirname, '../../packages/ui-shared/src'),
      '@insula/panel-api': path.resolve(__dirname, './src/lib/api-client.ts'),
    },
  },
});
