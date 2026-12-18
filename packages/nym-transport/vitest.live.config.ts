// Live tests use the real Nym mainnet mixnet (free). Run on demand: npm run test:live
import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: { include: ['test/live/**/*.live.ts'], testTimeout: 900_000, hookTimeout: 900_000, fileParallelism: false },
});
