import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    exclude: ['test/**/*.live.test.ts', 'test/**/*.fork.test.ts'],
    testTimeout: 30_000,
  },
});
