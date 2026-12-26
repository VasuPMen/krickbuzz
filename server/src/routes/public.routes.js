import { Router } from 'express';
import { z } from 'zod';
import { createRateLimiter } from '../middleware/rateLimit.js';
import { createPublicService } from '../services/public.service.js';
import { BOARDS, createAnalyticsService } from '../services/analytics.service.js';
import { createScoringService } from '../services/scoring.service.js';
import { AppError } from '../utils/AppError.js';
import { pageQuerySchema } from '../validators/superAdmin.validators.js';

/** Read-only cricket data for everyone, without signing in. There are deliberately no write routes here. */
export function createPublicRouter({ prisma, requestsPerMinute = 300 }) {
  const router = Router();
  if (!prisma) {
    router.use((req, res, next) => next(new AppError(503, 'DATABASE_NOT_CONFIGURED', 'Cricket data is not available')));
    return router;
  }
  const scoring = createScoringService({ prisma, audit: null });
  const service = createPublicService({ prisma, scoring });
  const analytics = createAnalyticsService({ prisma, scoring });
  const id = z.object({ id: z.string().min(1).max(64) });
  const matches = pageQuerySchema.extend({ group: z.enum(['live', 'upcoming', 'completed']).optional() });
  const search = pageQuerySchema.extend({ search: z.string().trim().min(1).max(60).optional() });
  const format = z.object({ format: z.enum(['T20I', 'ODI']).default('T20I') });
  const board = pageQuerySchema.extend({ ...format.shape, board: z.enum(BOARDS).default('runs'), tournamentId: z.string().min(1).max(64).optional() });
  const compare = format.extend({ a: z.string().min(1).max(64), b: z.string().min(1).max(64) });
  const oneIn = (req) => ({ ...id.parse(req.params), ...format.parse(req.query) });
  // Lists may be a few seconds old. A single match is always current, because viewers reload it after each live event.
  const send = (run, cache = 'private, max-age=5') => async (req, res) => res.set('Cache-Control', cache).json(await run(req));

  router.use(createRateLimiter({ max: requestsPerMinute, windowMs: 60_000 }));
  router.get('/home', send(() => service.home()));
  router.get('/matches', send((req) => service.listMatches(matches.parse(req.query))));
  router.get('/matches/:id', send((req) => service.getMatch(id.parse(req.params)), 'no-store'));
  router.get('/tournaments', send((req) => service.listTournaments(pageQuerySchema.parse(req.query))));
  router.get('/tournaments/:id', send((req) => service.getTournament(id.parse(req.params))));
  router.get('/tournaments/:id/points-table', send((req) => service.getPointsTable(id.parse(req.params))));
  router.get('/teams', send((req) => service.listTeams(search.parse(req.query))));
  router.get('/teams/:id', send((req) => service.getTeam(id.parse(req.params))));
  router.get('/players', send((req) => service.listPlayers(search.parse(req.query))));
  router.get('/players/:id', send((req) => service.getPlayer(id.parse(req.params))));
  router.get('/matches/:id/charts', send((req) => analytics.matchCharts(id.parse(req.params)), 'no-store'));
  router.get('/leaderboards', send((req) => analytics.leaderboard(board.parse(req.query))));
  router.get('/compare-teams', send((req) => analytics.compareTeams(compare.parse(req.query))));
  router.get('/teams/:id/analytics', send((req) => analytics.teamAnalytics(oneIn(req))));
  router.get('/players/:id/analytics', send((req) => analytics.playerAnalytics(oneIn(req))));
  return router;
}
