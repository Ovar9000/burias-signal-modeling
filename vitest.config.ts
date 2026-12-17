import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts', 'tests/**/*.test.ts'],
    exclude: ['**/*.gpu.test.ts'],
    testTimeout: 35_000,
    hookTimeout: 35_000,
  },
});
