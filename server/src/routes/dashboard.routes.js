import { Router } from 'express';
import { z } from 'zod';
import { authorize, createAuthenticate } from '../middleware/auth.js';
import { ROLES } from '../security/roles.js';
import { createDashboardViews } from '../services/dashboardViews.service.js';
import { createPersonalService } from '../services/personal.service.js';
import { AppError } from '../utils/AppError.js';
import { pageQuerySchema } from '../validators/superAdmin.validators.js';

const id = z.string().min(1).max(64);
const search = z.string().trim().min(1).max(60).optional();
const idOf = (req) => z.object({ id }).parse(req.params).id;
const listQuery = pageQuerySchema.extend({ search, teamId: id.optional() });
const matchQuery = pageQuerySchema.extend({ tournamentId: id.optional(), status: z.enum(['SCHEDULED', 'READY', 'LIVE', 'INNINGS_BREAK', 'COMPLETED', 'ABANDONED', 'NO_RESULT', 'CANCELLED']).optional() });
const tournamentQuery = pageQuerySchema.extend({ status: z.enum(['UPCOMING', 'ACTIVE', 'COMPLETED', 'INACTIVE']).optional() });
const flag = z.boolean();
const preferencesSchema = z.strictObject({ matchStart: flag, matchResult: flag, favoriteTeam: flag, favoritePlayer: flag, liveRelevant: flag });
const favoriteSchema = z.strictObject({ targetType: z.enum(['TEAM', 'PLAYER', 'TOURNAMENT']), targetId: id });
const profileSchema = z.strictObject({ displayName: z.string().trim().min(2).max(60) });
const json = (run) => async (req, res) => res.json(await run(req));

/** Adds a role check in front of a set of routes. */
function guarded({ auth, prisma }, roles, register) {
  const router = Router();
  if (!auth || !prisma) {
    router.use((req, res, next) => next(new AppError(503, 'AUTH_NOT_CONFIGURED', 'Authentication is not configured')));
    return router;
  }
  router.use(createAuthenticate({ authService: auth.service, tokens: auth.tokens }), authorize(...roles));
  register(router);
  return router;
}

/** Lists for the Admin workspace: /api/admin-views. */
export const createAdminViewsRouter = (deps) => guarded(deps, [ROLES.ADMIN], (router) => {
  const views = createDashboardViews(deps);
  router.get('/matches', json((req) => views.adminMatches({ actor: req.user, query: matchQuery.parse(req.query) })));
  router.get('/tournaments', json((req) => views.adminTournaments({ actor: req.user, query: tournamentQuery.parse(req.query) })));
  router.get('/tournaments/:id', json((req) => views.adminTournament({ actor: req.user, id: idOf(req) })));
  router.get('/tournaments/:id/analytics', json((req) => views.adminAnalytics({ actor: req.user, id: idOf(req) })));
  for (const name of ['teams', 'players', 'venues']) router.get(`/${name}`, json((req) => views[name]({ query: listQuery.parse(req.query) })));
});

/** Monitoring lists for the Super Admin workspace: /api/super-admin-views. */
export const createSuperAdminViewsRouter = (deps) => guarded(deps, [ROLES.SUPER_ADMIN], (router) => {
  const views = createDashboardViews(deps);
  router.get('/matches', json((req) => views.allMatches({ query: matchQuery.parse(req.query) })));
  router.get('/tournaments', json((req) => views.allTournaments({ query: tournamentQuery.parse(req.query) })));
  router.get('/roles', json(() => views.roles()));
});

/** Profile and notifications of whoever is signed in: /api/me. */
export const createMeRouter = (deps) => guarded(deps, Object.values(ROLES), (router) => {
  const personal = createPersonalService({ prisma: deps.prisma, audit: deps.auth.audit });
  const query = pageQuerySchema.extend({ unread: z.enum(['true', 'false']).transform((v) => v === 'true').optional() });
  router.get('/profile', json((req) => personal.profile({ actor: req.user })));
  router.patch('/profile', json((req) => personal.updateProfile({ actor: req.user, input: profileSchema.parse(req.body), requestId: req.id })));
  router.get('/notifications', json((req) => personal.notifications({ actor: req.user, query: query.parse(req.query) })));
  router.post('/notifications/read-all', json((req) => personal.markRead({ actor: req.user })));
  router.post('/notifications/:id/read', json((req) => personal.markRead({ actor: req.user, id: idOf(req) })));
});

/** What a cricket follower keeps: /api/user. */
export const createUserRouter = (deps) => guarded(deps, [ROLES.USER], (router) => {
  const personal = createPersonalService({ prisma: deps.prisma, audit: deps.auth.audit });
  router.get('/favorites', json((req) => personal.favorites({ actor: req.user })));
  router.post('/favorites', json((req) => personal.addFavorite({ actor: req.user, input: favoriteSchema.parse(req.body) })));
  router.delete('/favorites/:id', json((req) => personal.removeFavorite({ actor: req.user, id: idOf(req) })));
  router.get('/feed', json((req) => personal.feed({ actor: req.user })));
  router.get('/history', json((req) => personal.history({ actor: req.user, query: pageQuerySchema.parse(req.query) })));
  router.post('/history', json((req) => personal.recordWatched({ actor: req.user, input: z.strictObject({ matchId: id }).parse(req.body) })));
  router.delete('/history', json((req) => personal.clearHistory({ actor: req.user })));
  router.delete('/history/:id', json((req) => personal.clearHistory({ actor: req.user, matchId: idOf(req) })));
  router.get('/preferences', json((req) => personal.preferences({ actor: req.user })));
  router.put('/preferences', json((req) => personal.savePreferences({ actor: req.user, input: preferencesSchema.parse(req.body) })));
});
