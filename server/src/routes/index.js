import { Router } from 'express';
import { createHealthController } from '../controllers/health.controller.js';
import { createAuthRouter } from './auth.routes.js';
import { createSuperAdminRouter } from './superAdmin.routes.js';
import { createAdminOpsRouter } from './adminOps.routes.js';
import { createScoringRouter } from './scoring.routes.js';
import { createPublicRouter } from './public.routes.js';
import { createAiRouter } from './ai.routes.js';
import { createAdminViewsRouter, createMeRouter, createSuperAdminViewsRouter, createUserRouter } from './dashboard.routes.js';

/**
 * Registers all API routes under /api.
 * Later phases add their own route modules here.
 */
export function createApiRouter({ healthService, auth, config, prisma, logger, onScoreSaved, aiModels }) {
  const router = Router();
  const health = createHealthController(healthService);

  // Liveness: process is up. Does not touch dependencies.
  router.get('/health/live', health.live);
  // Readiness: database and Redis are reachable. 503 when either is down.
  router.get('/health', health.ready);

  router.use('/public', createPublicRouter({ prisma }));
  router.use('/auth', createAuthRouter({ auth, config }));
  router.use('/super-admin', createSuperAdminRouter({ auth, prisma, healthService }));
  router.use('/admin', createAdminOpsRouter({ auth, prisma, logger }));
  router.use('/super-admin-views', createSuperAdminViewsRouter({ auth, prisma }));
  router.use('/admin-views', createAdminViewsRouter({ auth, prisma }));
  router.use('/me', createMeRouter({ auth, prisma }));
  router.use('/user', createUserRouter({ auth, prisma }));
  router.use('/ai', createAiRouter({ auth, prisma, config, logger, aiModels }));
  router.use('/scoring', createScoringRouter({ auth, prisma, logger, onScoreSaved }));

  return router;
}
