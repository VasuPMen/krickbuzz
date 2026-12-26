// Runs once per release, before the new version starts (see docs/deployment.md):
//   1. applies the migrations that are not in the database yet. It never resets or deletes anything, and a database that
//      already holds other tables is refused.
//   2. creates the first Super Admin when SUPER_ADMIN_EMAIL and SUPER_ADMIN_PASSWORD are set and none exists.
// Any failure stops the release, so the previous version keeps running.
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PrismaClient } from '@prisma/client';
import { bootstrapSuperAdmin, describeBootstrapError } from '../src/services/bootstrap.service.js';

const { DATABASE_URL, SUPER_ADMIN_EMAIL, SUPER_ADMIN_PASSWORD } = process.env;
const fail = (message) => {
  console.error(`[release] ${message}`);
  process.exit(1);
};

// The local .env is deliberately not read: a release must be given its database explicitly.
if (!DATABASE_URL) fail('DATABASE_URL must be set.');

// Migrations take a session lock, which Neon's pooled address does not support, so they use the direct address.
let direct;
try {
  direct = new URL(DATABASE_URL);
  direct.hostname = direct.hostname.replace(/^([^.]+)-pooler\./, '$1.');
} catch {
  fail('DATABASE_URL is not a valid address.');
}
const migrate = spawnSync(
  process.execPath,
  [createRequire(import.meta.url).resolve('prisma/build/index.js'), 'migrate', 'deploy', '--schema', 'prisma/schema.prisma'],
  { cwd: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), env: { ...process.env, DATABASE_URL: direct.href }, stdio: 'inherit' },
);
if (migrate.status !== 0) fail('The migrations were not applied.');

if (SUPER_ADMIN_EMAIL && SUPER_ADMIN_PASSWORD) {
  const prisma = new PrismaClient();
  try {
    const { status } = await bootstrapSuperAdmin({ prisma, email: SUPER_ADMIN_EMAIL, password: SUPER_ADMIN_PASSWORD });
    console.log(`[release] ${status === 'exists' ? 'A Super Admin already exists.' : 'Super Admin created.'} Remove SUPER_ADMIN_EMAIL and SUPER_ADMIN_PASSWORD from the settings now.`);
  } catch (error) {
    console.error(`[release] ${describeBootstrapError(error)}`);
    process.exitCode = 1;
  } finally {
    await prisma.$disconnect().catch(() => {});
  }
}
if (!process.exitCode) console.log('[release] done');
