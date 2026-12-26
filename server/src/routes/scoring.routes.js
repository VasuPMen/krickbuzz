import { Router } from 'express';
import { z } from 'zod';
import { createAuthenticate, authorize } from '../middleware/auth.js';
import { createScoringService } from '../services/scoring.service.js';
import { ROLES } from '../security/roles.js';
import { AppError } from '../utils/AppError.js';

/**
 * Scoring Operator routes. Only SCORING_OPERATOR may call them, and the service checks on every call that this operator
 * is the one assigned to the match. Match and innings ids come from the path, never from the body.
 */
export function createScoringRouter({ auth, prisma, logger, onScoreSaved }) {
  const router = Router();

  if (!auth || !prisma) {
    router.use((req, res, next) => next(new AppError(503, 'AUTH_NOT_CONFIGURED', 'Authentication is not configured')));
    return router;
  }

  const onRetry = (event) => logger?.warn({ scope: 'scoring', ...event }, 'database retry');
  const service = createScoringService({ prisma, audit: auth.audit, onRetry, onSaved: onScoreSaved });
  router.use(createAuthenticate({ authService: auth.service, tokens: auth.tokens }), authorize(ROLES.SCORING_OPERATOR));

  const params = z.object({ matchId: z.string().min(1).max(64), inningsId: z.string().min(1).max(64).optional() });
  const read = (method) => async (req, res) => {
    res.json(await service[method]({ actor: req.user, ...params.parse(req.params), requestId: req.id }));
  };
  // The service validates the whole command. A path id wins over anything in the body.
  const command = (method, status = 200) => async (req, res) => {
    const body = z.record(z.string(), z.unknown()).parse(req.body ?? {});
    const saved = await service[method]({ actor: req.user, input: { ...body, ...params.parse(req.params) }, requestId: req.id });
    res.status(saved.duplicate ? 200 : status).json(saved);
  };

  router.get('/matches', async (req, res) => res.json(await service.listAssignedMatches({ actor: req.user })));
  router.get('/matches/:matchId', read('getMatch'));
  router.get('/matches/:matchId/readiness', read('getReadiness'));
  router.post('/matches/:matchId/innings', command('startInnings', 201));
  router.post('/matches/:matchId/complete', command('completeMatch'));
  router.post('/matches/:matchId/end-early', command('endMatchEarly'));
  router.get('/matches/:matchId/innings/:inningsId/history', read('getHistory'));
  router.post('/matches/:matchId/innings/:inningsId/deliveries', command('recordDelivery', 201));
  router.post('/matches/:matchId/innings/:inningsId/corrections', command('correctDeliveries', 201));
  router.post('/matches/:matchId/innings/:inningsId/complete', command('completeInnings'));

  return router;
}
