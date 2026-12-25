import { Router } from 'express';
import { createHealthController } from '../controllers/health.controller.js';

/**
 * Registers all API routes under /api.
 * Later phases add their own route modules here.
 */
export function createApiRouter({ healthService }) {
  const router = Router();
  const health = createHealthController(healthService);

  // Liveness: process is up. Does not touch dependencies.
  router.get('/health/live', health.live);
  // Readiness: database and Redis are reachable. 503 when either is down.
  router.get('/health', health.ready);

  return router;
}
