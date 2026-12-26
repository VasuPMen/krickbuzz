import { Router } from 'express';
import { createAuthenticate, authorize } from '../middleware/auth.js';
import { createAdminOpsService } from '../services/adminOps.service.js';
import { ROLES } from '../security/roles.js';
import { AppError } from '../utils/AppError.js';
import {
  tournamentCreateSchema, tournamentUpdateSchema, tournamentStatusSchema, tournamentTeamSchema,
  teamCreateSchema, teamUpdateSchema, playerCreateSchema, playerUpdateSchema, venueSchema,
  squadCreateSchema, squadPlayerSchema, matchCreateSchema, playingXISchema, tossSchema, assignOperatorSchema, officialsSchema,
  operatorCreateSchema, operatorUpdateSchema,
} from '../validators/adminOps.validators.js';
import { pageQuerySchema } from '../validators/superAdmin.validators.js';
import { z } from 'zod';

/**
 * Admin cricket operations. Only the ADMIN role may call these routes; Super Admin oversight is
 * under /api/super-admin. Ownership is enforced in the service on the loaded row.
 */
export function createAdminOpsRouter({ auth, prisma, audit: auditOverride, logger }) {
  const router = Router();

  if (!auth || !prisma) {
    router.use((req, res, next) => next(new AppError(503, 'AUTH_NOT_CONFIGURED', 'Authentication is not configured')));
    return router;
  }

  // Structured, redacted retry logs: the event carries only the error code, attempt number and outcome.
  const onRetry = (event) => logger?.warn({ scope: 'admin-ops', ...event }, 'database retry');
  const service = createAdminOpsService({ prisma, audit: auditOverride ?? auth.audit, passwords: auth.passwords, onRetry });
  const authenticate = createAuthenticate({ authService: auth.service, tokens: auth.tokens });
  router.use(authenticate, authorize(ROLES.ADMIN));

  // Reads retry inside the service (withReadRetry); writes retry only through runSafeTransaction.
  const handle = (fn, status = 200) => async (req, res) => {
    const body = await fn(req);
    res.status(status).json(body);
  };

  const id = z.object({ id: z.string().min(1).max(64) });
  const idParam = (req) => id.parse(req.params).id;

  router.get('/overview', handle((req) => service.overview({ actor: req.user })));

  // Tournaments
  router.get('/tournaments', handle((req) => service.listTournaments({ actor: req.user, query: pageQuerySchema.parse(req.query) })));
  router.post('/tournaments', handle((req) => service.createTournament({
    actor: req.user, input: tournamentCreateSchema.parse(req.body), requestId: req.id,
  }), 201));
  router.get('/tournaments/:id', handle((req) => service.getTournament({ actor: req.user, id: idParam(req) })));
  router.patch('/tournaments/:id', handle((req) => service.updateTournament({
    actor: req.user, id: idParam(req), input: tournamentUpdateSchema.parse(req.body), requestId: req.id,
  })));
  router.patch('/tournaments/:id/status', handle((req) => service.setTournamentStatus({
    actor: req.user, id: idParam(req), status: tournamentStatusSchema.parse(req.body).status, requestId: req.id,
  })));
  router.post('/tournaments/:id/teams', handle((req) => service.addTournamentTeam({
    actor: req.user, tournamentId: idParam(req), teamId: tournamentTeamSchema.parse(req.body).teamId, requestId: req.id,
  }), 201));
  router.delete('/tournaments/:id/teams/:teamId', handle((req) => service.removeTournamentTeam({
    actor: req.user, tournamentId: idParam(req), teamId: z.string().min(1).max(64).parse(req.params.teamId), requestId: req.id,
  })));

  // Shared master data
  router.get('/teams', handle((req) => service.listTeams({ query: pageQuerySchema.parse(req.query) })));
  router.post('/teams', handle((req) => service.createTeam({ actor: req.user, input: teamCreateSchema.parse(req.body), requestId: req.id }), 201));
  router.get('/teams/:id', handle((req) => service.getTeam({ id: idParam(req) })));
  router.patch('/teams/:id', handle((req) => service.updateTeam({
    actor: req.user, id: idParam(req), input: teamUpdateSchema.parse(req.body), requestId: req.id,
  })));

  router.get('/players', handle((req) => service.listPlayers({ query: pageQuerySchema.parse(req.query) })));
  router.post('/players', handle((req) => service.createPlayer({ actor: req.user, input: playerCreateSchema.parse(req.body), requestId: req.id }), 201));
  router.get('/players/:id', handle((req) => service.getPlayer({ id: idParam(req) })));
  router.patch('/players/:id', handle((req) => service.updatePlayer({
    actor: req.user, id: idParam(req), input: playerUpdateSchema.parse(req.body), requestId: req.id,
  })));

  router.get('/venues', handle((req) => service.listVenues({ query: pageQuerySchema.parse(req.query) })));
  router.post('/venues', handle((req) => service.createVenue({ actor: req.user, input: venueSchema.parse(req.body), requestId: req.id }), 201));
  router.get('/venues/:id', handle((req) => service.getVenue({ id: idParam(req) })));
  router.patch('/venues/:id', handle((req) => service.updateVenue({
    actor: req.user, id: idParam(req), input: venueSchema.partial().parse(req.body), requestId: req.id,
  })));

  // Squads
  router.post('/squads', handle((req) => service.createSquad({
    actor: req.user, input: squadCreateSchema.parse(req.body), requestId: req.id,
  }), 201));
  router.get('/squads/:id', handle((req) => service.getSquad({ actor: req.user, id: idParam(req) })));
  router.post('/squads/:id/players', handle((req) => service.addSquadPlayer({
    actor: req.user, squadId: idParam(req), playerId: squadPlayerSchema.parse(req.body).playerId, requestId: req.id,
  }), 201));
  router.delete('/squads/:id/players/:playerId', handle((req) => service.removeSquadPlayer({
    actor: req.user, squadId: idParam(req), playerId: z.string().min(1).max(64).parse(req.params.playerId), requestId: req.id,
  })));

  // Fixtures and match configuration
  router.get('/matches', handle((req) => service.listMatches({ actor: req.user,
    query: pageQuerySchema.extend({
      tournamentId: z.string().min(1).max(64).optional(),
      status: z.enum(['SCHEDULED', 'READY', 'LIVE', 'INNINGS_BREAK', 'COMPLETED', 'ABANDONED', 'NO_RESULT', 'CANCELLED']).optional(),
    }).parse(req.query),
  })));
  router.post('/matches', handle((req) => service.createMatch({ actor: req.user, input: matchCreateSchema.parse(req.body), requestId: req.id }), 201));
  router.get('/matches/:id', handle((req) => service.getMatch({ actor: req.user, id: idParam(req) })));
  router.put('/matches/:id/playing-xi', handle((req) => service.setPlayingXI({
    actor: req.user, matchId: idParam(req), input: playingXISchema.parse(req.body), requestId: req.id,
  })));
  router.put('/matches/:id/toss', handle((req) => service.setToss({
    actor: req.user, matchId: idParam(req), input: tossSchema.parse(req.body), requestId: req.id,
  })));
  router.post('/matches/:id/operator', handle((req) => service.assignOperator({
    actor: req.user, matchId: idParam(req), operatorId: assignOperatorSchema.parse(req.body).operatorId, requestId: req.id,
  }), 201));
  router.get('/matches/:id/assignments', handle((req) => service.assignmentHistory({ actor: req.user, matchId: idParam(req) })));
  router.put('/matches/:id/officials', handle((req) => service.setOfficials({
    actor: req.user, matchId: idParam(req), input: officialsSchema.parse(req.body), requestId: req.id,
  })));
  router.get('/matches/:id/readiness', handle((req) => service.readiness({ actor: req.user, matchId: idParam(req) })));
  router.post('/matches/:id/ready', handle((req) => service.markReady({ actor: req.user, matchId: idParam(req), requestId: req.id })));

  // Scoring Operator accounts, scoped to the Admin who created them
  router.get('/operators', handle((req) => service.listOperators({ actor: req.user, query: pageQuerySchema.parse(req.query) })));
  router.post('/operators', handle((req) => service.createOperator({ actor: req.user, input: operatorCreateSchema.parse(req.body), requestId: req.id }), 201));
  router.get('/operators/:id', handle((req) => service.getOperator({ actor: req.user, id: idParam(req) })));
  router.patch('/operators/:id', handle((req) => service.updateOperator({ actor: req.user, id: idParam(req), input: operatorUpdateSchema.parse(req.body), requestId: req.id })));

  return router;
}
