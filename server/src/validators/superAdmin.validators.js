import { z } from 'zod';

export const createAdminSchema = z.object({
  email: z.email().max(254).transform((value) => value.trim().toLowerCase()),
  // Initial password set by the Super Admin. The Admin should change it at first sign-in (not yet built).
  password: z.string().min(12, 'must be at least 12 characters').max(128),
  displayName: z.string().trim().min(2).max(60),
});

export const updateUserSchema = z
  .object({
    displayName: z.string().trim().min(2).max(60).optional(),
    status: z.enum(['ACTIVE', 'SUSPENDED']).optional(),
  })
  .refine((value) => value.displayName !== undefined || value.status !== undefined, {
    message: 'at least one of displayName or status is required',
  });

export const userListQuerySchema = z.object({
  role: z.enum(['SUPER_ADMIN', 'ADMIN', 'SCORING_OPERATOR', 'USER']).optional(),
  status: z.enum(['ACTIVE', 'SUSPENDED']).optional(),
  search: z.string().trim().min(1).max(100).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});

export const pageQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});

export const auditQuerySchema = pageQuerySchema.extend({
  action: z.string().min(1).max(64).optional(),
  result: z.enum(['SUCCESS', 'FAILURE', 'DENIED']).optional(),
});

// Configuration keys are lowercase dotted names. Values are small JSON documents.
// Secrets belong in the environment, never in this table.
// Keys that name credentials are refused: secrets belong in the environment only.
const SECRET_KEY_PATTERN = /(secret|password|passwd|token|api_?key|private|credential)/;
export const configKeySchema = z
  .string()
  .regex(/^[a-z][a-z0-9_.]{2,63}$/, 'invalid configuration key')
  .refine((key) => !SECRET_KEY_PATTERN.test(key), 'configuration keys must not name credentials; use the environment');
export const configValueSchema = z.object({
  value: z.json(),
}).refine((input) => JSON.stringify(input.value).length <= 4096, {
  message: 'configuration value must be at most 4 KB',
});
