import { defineConfig } from 'vitest/config';

// Let `npm test` pick up TEST_DATABASE_URL from a local .env (Node built-in, no dependency).
try {
  process.loadEnvFile('.env');
} catch {
  // No .env file: database-backed tests are simply skipped.
}

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    // Database tests share one test database and truncate it, so files must not overlap.
    fileParallelism: false,
  },
});
