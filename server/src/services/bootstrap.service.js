import { createPasswordService } from '../security/password.js';
import { createAuditService } from './audit.service.js';

export const MIN_PASSWORD_LENGTH = 12;

/** Input problems, reported without echoing the values supplied. */
export class BootstrapInputError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BootstrapInputError';
  }
}

/**
 * Creates the first Super Admin. Refuses when any Super Admin already exists.
 * Returns a status rather than throwing for that case, so callers can report it clearly.
 * Database errors propagate to the caller, which reports them safely.
 */
export async function bootstrapSuperAdmin({ prisma, email, password, passwords = createPasswordService({ rounds: 12 }) }) {
  const normalisedEmail = (email ?? '').trim().toLowerCase();
  if (!normalisedEmail.includes('@')) {
    throw new BootstrapInputError('SUPER_ADMIN_EMAIL must be a valid email address.');
  }
  if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH) {
    throw new BootstrapInputError(`SUPER_ADMIN_PASSWORD must be at least ${MIN_PASSWORD_LENGTH} characters.`);
  }

  const existing = await prisma.user.count({ where: { role: 'SUPER_ADMIN' } });
  if (existing > 0) {
    return { status: 'exists' };
  }

  const passwordHash = await passwords.hash(password);
  // Account and audit record commit together, or not at all.
  const user = await prisma.$transaction(async (tx) => {
    const created = await tx.user.create({
      data: { email: normalisedEmail, passwordHash, displayName: 'Super Admin', role: 'SUPER_ADMIN' },
    });
    await createAuditService(prisma).record({
      actorId: null,
      action: 'BOOTSTRAP_SUPER_ADMIN',
      targetType: 'User',
      targetId: created.id,
      result: 'SUCCESS',
      after: { role: 'SUPER_ADMIN' },
    }, tx);
    return created;
  });
  return { status: 'created', userId: user.id };
}

/**
 * Turns any failure into a short, safe message. Connection strings, passwords and stack traces
 * never reach the console. Only the error class and Prisma error code are shown.
 */
export function describeBootstrapError(error) {
  if (error?.name === 'BootstrapInputError') return error.message;
  const code = [error?.code, error?.errorCode].find((value) => typeof value === 'string' && /^P\d{4}$/.test(value));
  const name = typeof error?.name === 'string' ? error.name : 'Error';
  if (code) {
    return `Database error ${code} (${name}). Check DATABASE_URL and that the database is reachable.`;
  }
  if (name === 'PrismaClientInitializationError' || name === 'PrismaClientKnownRequestError') {
    return `Database error (${name}). Check DATABASE_URL and that the database is reachable.`;
  }
  return `Unexpected error (${name}). No changes were made to the database beyond the failing step.`;
}
