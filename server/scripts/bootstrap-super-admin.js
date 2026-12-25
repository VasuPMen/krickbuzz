// One-time bootstrap for the first Super Admin. Public registration can never create one.
// Credentials come from the environment and are never printed or stored in the repository.
//
//   SUPER_ADMIN_EMAIL=... SUPER_ADMIN_PASSWORD=... npm run admin:bootstrap
//
// Refuses to run when a Super Admin already exists. Errors are reported without connection
// strings, passwords or stack traces.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { PrismaClient } from '@prisma/client';
import { bootstrapSuperAdmin, describeBootstrapError } from '../src/services/bootstrap.service.js';

const here = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(here, '../../.env'), quiet: true });

function exitWith(message, code) {
  console.error(message);
  process.exitCode = code;
}

if (!process.env.DATABASE_URL) {
  exitWith('DATABASE_URL must be set.', 1);
} else {
  const prisma = new PrismaClient();
  try {
    const result = await bootstrapSuperAdmin({
      prisma,
      email: process.env.SUPER_ADMIN_EMAIL,
      password: process.env.SUPER_ADMIN_PASSWORD,
    });
    if (result.status === 'exists') {
      exitWith('A Super Admin already exists. Bootstrap refused; no changes made.', 1);
    } else {
      console.log(`Super Admin created with id ${result.userId}.`);
    }
  } catch (error) {
    exitWith(describeBootstrapError(error), 1);
  } finally {
    await prisma.$disconnect().catch(() => {});
  }
}
