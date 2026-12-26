import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { createAuthenticate } from '../middleware/auth.js';
import { INSIGHTS, createAiService } from '../services/ai.service.js';
import { createPublicService } from '../services/public.service.js';
import { createScoringService } from '../services/scoring.service.js';
import { AppError } from '../utils/AppError.js';
import { pageQuerySchema } from '../validators/superAdmin.validators.js';

const id = z.string().min(1).max(64);
const askSchema = z.strictObject({ question: z.string().trim().min(3).max(500), matchId: id.optional(), conversationId: id.optional() });
const insightSchema = z.strictObject({ kind: z.enum(Object.keys(INSIGHTS)) });

/** Loads the AI libraries on the first question. If they cannot load, only the AI routes fail. */
export async function loadGraph({ config, data, logger, models }) {
  const [{ createAsk, createModels }, { createQuestionGraph, createTools }] = await Promise.all([import('../ai/provider.js'), import('../ai/graph.js')]);
  const ask = createAsk({ models: models ?? createModels(config), logger, timeoutMs: config.AI_TIMEOUT_MS });
  const graph = createQuestionGraph({ ask, tools: createTools(data), logger });
  return (input) => graph.invoke(input, { recursionLimit: 25 });
}

/** Ask Match AI for signed-in people. Kept apart from scoring: nothing here can write cricket data. */
export function createAiRouter({ auth, prisma, config, logger, aiModels }) {
  const router = Router();
  if (!auth || !prisma) {
    router.use((req, res, next) => next(new AppError(503, 'AUTH_NOT_CONFIGURED', 'Authentication is not configured')));
    return router;
  }
  const data = createPublicService({ prisma, scoring: createScoringService({ prisma, audit: null }) });
  let graph = null;
  const runGraph = async (input) => {
    graph ??= loadGraph({ config, data, logger, models: aiModels }).catch((error) => { graph = null; throw error; });
    return (await graph)(input);
  };
  const service = createAiService({ prisma, data, runGraph, logger });
  const json = (run) => async (req, res) => res.json(await run(req));
  const idOf = (req) => z.object({ id }).parse(req.params).id;
  const perPerson = rateLimit({
    windowMs: 60_000, limit: 10, standardHeaders: 'draft-8', legacyHeaders: false, keyGenerator: (req) => req.user.id,
    handler: (req, res, next) => next(new AppError(429, 'RATE_LIMITED', 'Too many questions at once. Please wait a minute.')),
  });

  router.use(createAuthenticate({ authService: auth.service, tokens: auth.tokens }));
  router.post('/ask', perPerson, json((req) => service.ask({ actor: req.user, input: askSchema.parse(req.body) })));
  router.post('/matches/:id/insights', perPerson, json((req) => service.insight({ actor: req.user, matchId: idOf(req), ...insightSchema.parse(req.body) })));
  router.get('/conversations', json((req) => service.conversations({ actor: req.user, query: pageQuerySchema.parse(req.query) })));
  router.get('/conversations/:id', json((req) => service.conversation({ actor: req.user, id: idOf(req) })));
  router.delete('/conversations/:id', json((req) => service.removeConversation({ actor: req.user, id: idOf(req) })));
  return router;
}
