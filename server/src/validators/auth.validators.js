import { z } from 'zod';

export const registerSchema = z.object({
  email: z.email().max(254).transform((value) => value.trim().toLowerCase()),
  // Length rules only. Composition rules are weaker than length for memorable passphrases.
  password: z.string().min(12, 'must be at least 12 characters').max(128),
  displayName: z.string().trim().min(2).max(60),
});

export const loginSchema = z.object({
  email: z.email().max(254).transform((value) => value.trim().toLowerCase()),
  password: z.string().min(1).max(128),
});
