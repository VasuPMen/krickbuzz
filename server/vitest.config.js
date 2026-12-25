import { defineConfig } from 'vitest/config';

// Database tests share one Prisma pool per process. Running their files in parallel would open
// several independent pools against the same branch, so they run one file at a time.
const databaseRun = Boolean(process.env.TEST_DATABASE_URL);

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.js'],
    testTimeout: 15000,
    fileParallelism: !databaseRun,
  },
});
