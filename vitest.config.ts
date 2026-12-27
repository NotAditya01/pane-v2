import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['registry/**/*.test.ts', 'src/**/*.test.ts', 'packages/*/test/**/*.test.ts'],
  },
});
