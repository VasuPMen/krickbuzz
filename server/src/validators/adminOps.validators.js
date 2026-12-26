import { z } from 'zod';

// Phase 5 input rules. Only T20I and ODI are accepted anywhere a format is given.
const id = z.string().min(1).max(64);
const format = z.enum(['T20I', 'ODI']);
const date = z.coerce.date();
const optionalUrl = z.url().max(500).optional();
const text = (min, max) => z.string().trim().min(min).max(max);

export const tournamentCreateSchema = z.object({
  name: text(3, 80),
  format,
  startDate: date,
  endDate: date,
  description: z.string().trim().max(1000).optional(),
}).refine((t) => t.endDate >= t.startDate, { message: 'endDate must not be before startDate', path: ['endDate'] });

export const tournamentUpdateSchema = z.object({
  name: text(3, 80).optional(),
  description: z.string().trim().max(1000).optional(),
  startDate: date.optional(),
  endDate: date.optional(),
}).refine((t) => Object.keys(t).length > 0, { message: 'at least one field is required' });

export const tournamentStatusSchema = z.object({
  status: z.enum(['UPCOMING', 'ACTIVE', 'COMPLETED', 'INACTIVE']),
});

export const teamCreateSchema = z.object({
  name: text(2, 60),
  countryCode: z.string().regex(/^[A-Z]{3}$/, 'use a three-letter uppercase country code'),
  logoUrl: optionalUrl,
});

export const teamUpdateSchema = z.object({
  name: text(2, 60).optional(),
  logoUrl: optionalUrl,
}).refine((t) => Object.keys(t).length > 0, { message: 'at least one field is required' });

export const playerCreateSchema = z.object({
  fullName: text(2, 80),
  role: z.enum(['BATTER', 'BOWLER', 'ALL_ROUNDER', 'WICKET_KEEPER']),
  teamId: id.optional(),
  battingStyle: z.string().trim().max(40).optional(),
  bowlingStyle: z.string().trim().max(40).optional(),
  photoUrl: optionalUrl,
  dateOfBirth: date.optional(),
});

export const playerUpdateSchema = z.object({
  fullName: text(2, 80).optional(),
  role: z.enum(['BATTER', 'BOWLER', 'ALL_ROUNDER', 'WICKET_KEEPER']).optional(),
  teamId: id.nullable().optional(),
  battingStyle: z.string().trim().max(40).nullable().optional(),
  bowlingStyle: z.string().trim().max(40).nullable().optional(),
  photoUrl: optionalUrl.nullable(),
}).refine((t) => Object.keys(t).length > 0, { message: 'at least one field is required' });

export const venueSchema = z.object({
  name: text(2, 100),
  city: text(2, 80),
  country: text(2, 80),
  capacity: z.coerce.number().int().min(1).max(200000).optional(),
});

export const squadCreateSchema = z.object({ tournamentId: id, teamId: id });
export const squadPlayerSchema = z.object({ playerId: id });
export const tournamentTeamSchema = z.object({ teamId: id });

export const matchCreateSchema = z.object({
  tournamentId: id,
  teamAId: id,
  teamBId: id,
  venueId: id,
  scheduledStart: date,
}).refine((m) => m.teamAId !== m.teamBId, { message: 'the two teams must be different', path: ['teamBId'] });

export const playingXISchema = z.object({
  teamId: id,
  playerIds: z.array(id).length(11, 'a playing XI has exactly 11 players'),
});

export const tossSchema = z.object({
  winnerTeamId: id,
  decision: z.enum(['BAT', 'BOWL']),
});

export const officialsSchema = z.object({
  officials: z.array(z.object({
    role: z.enum(['UMPIRE', 'MATCH_REFEREE', 'THIRD_UMPIRE', 'OTHER']),
    name: text(2, 80),
  }).strict()).max(10),
}).strict();

export const assignOperatorSchema = z.object({ operatorId: id });

// Operator accounts. The role is fixed by the server; any role field in a request is rejected.
export const operatorCreateSchema = z.object({
  email: z.email().max(254).transform((value) => value.trim().toLowerCase()),
  password: z.string().min(12, 'must be at least 12 characters').max(128),
  displayName: text(2, 60),
}).strict();

export const operatorUpdateSchema = z.object({
  displayName: text(2, 60).optional(),
  status: z.enum(['ACTIVE', 'SUSPENDED']).optional(),
}).strict().refine((t) => Object.keys(t).length > 0, { message: 'at least one field is required' });
