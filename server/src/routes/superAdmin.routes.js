import { Router } from 'express';
import { createAuthenticate, authorize } from '../middleware/auth.js';
import { createSuperAdminService } from '../services/superAdmin.service.js';
import { ROLES } from '../security/roles.js';
import { AppError } from '../utils/AppError.js';
import {
  createAdminSchema, updateUserSchema, userListQuerySchema, pageQuerySchema,
  auditQuerySchema, configKeySchema, configValueSchema,
} from '../validators/superAdmin.validators.js';

/**
 * Super Admin routes. Every route requires a valid access token for an ACTIVE SUPER_ADMIN.
 * Access tokens are bearer tokens in the Authorization header, not cookies, so these routes do not
 * need the cookie CSRF header.
 */
export function createSuperAdminRouter({ auth, prisma, healthService }) {
  const router = Router();

  if (!auth || !prisma) {
    router.use((req, res, next) => next(new AppError(503, 'AUTH_NOT_CONFIGURED', 'Authentication is not configured')));
    return router;
  }

  const service = createSuperAdminService({ prisma, passwords: auth.passwords, audit: auth.audit });
  const authenticate = createAuthenticate({ authService: auth.service, tokens: auth.tokens });
  router.use(authenticate, authorize(ROLES.SUPER_ADMIN));

  // Wraps a handler so thrown errors reach the central error handler.
  const handle = (fn) => async (req, res) => {
    const result = await fn(req);
    res.status(result.status ?? 200).json(result.body);
  };

  router.get('/overview', handle(async () => ({ body: await service.overview() })));

  router.get('/users', handle(async (req) => ({
    body: await service.listAccounts({ query: userListQuerySchema.parse(req.query) }),
  })));

  router.post('/admins', handle(async (req) => ({
    status: 201,
    body: {
      user: await service.createAdmin({
        actor: req.user, input: createAdminSchema.parse(req.body), requestId: req.id,
      }),
    },
  })));

  router.patch('/users/:id', handle(async (req) => ({
    body: {
      user: await service.updateAccount({
        actor: req.user, targetId: req.params.id, input: updateUserSchema.parse(req.body), requestId: req.id,
      }),
    },
  })));

  router.post('/users/:id/revoke-sessions', handle(async (req) => ({
    body: await service.revokeSessions({ actor: req.user, targetId: req.params.id, requestId: req.id }),
  })));

  router.get('/tournaments', handle(async (req) => ({
    body: await service.listTournaments({ query: pageQuerySchema.parse(req.query) }),
  })));
  router.get('/teams', handle(async (req) => ({
    body: await service.listTeams({ query: pageQuerySchema.parse(req.query) }),
  })));
  router.get('/players', handle(async (req) => ({
    body: await service.listPlayers({ query: pageQuerySchema.parse(req.query) }),
  })));
  router.get('/matches', handle(async (req) => ({
    body: await service.listMatches({ query: pageQuerySchema.parse(req.query) }),
  })));

  router.get('/operators', handle(async (req) => ({
    body: await service.listOperators({ query: pageQuerySchema.parse(req.query) }),
  })));

  router.get('/audit-logs', handle(async (req) => ({
    body: await service.listAuditLogs({ query: auditQuerySchema.parse(req.query) }),
  })));

  router.get('/system-health', handle(async () => {
    const { healthy, body } = await healthService.readiness();
    return { status: healthy ? 200 : 503, body: { ...body, liveness: healthService.liveness() } };
  }));

  router.get('/configuration', handle(async () => ({ body: await service.listConfiguration() })));

  router.get('/configuration/:key', handle(async (req) => ({
    body: await service.getConfiguration({ key: configKeySchema.parse(req.params.key) }),
  })));

  router.put('/configuration/:key', handle(async (req) => {
    const key = configKeySchema.parse(req.params.key);
    const { value } = configValueSchema.parse(req.body);
    return {
      body: await service.setConfiguration({ actor: req.user, key, value, requestId: req.id }),
    };
  }));

  return router;
}
