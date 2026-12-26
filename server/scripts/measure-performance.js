// Measures the whole API on a throwaway LOCAL database (Phase 14). Usage:
//   TEST_DATABASE_URL=postgresql://...@127.0.0.1/... node scripts/measure-performance.js
// It creates practice accounts and matches, so it refuses any database that is not on this machine.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';

const { hostname } = new URL(process.env.TEST_DATABASE_URL ?? 'http://missing');
if (!['127.0.0.1', 'localhost'].includes(hostname)) {
  console.error('Set TEST_DATABASE_URL to a throwaway database on this computer.');
  process.exit(1);
}
const env = { ...process.env, MEASURE_PERFORMANCE: '1', TEST_JWT_SECRET: randomBytes(32).toString('hex'), TEST_REFRESH_SECRET: randomBytes(32).toString('hex') };
delete env.DATABASE_URL;
spawn(process.execPath, ['node_modules/vitest/vitest.mjs', 'run', 'tests/performance.db.test.js', '--reporter=verbose'], { stdio: 'inherit', env }).on('close', (code) => process.exit(code ?? 1));
