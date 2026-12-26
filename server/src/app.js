import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import pinoHttp from 'pino-http';
import { requestId } from './middleware/requestId.js';
import { requireProxy } from './middleware/requireProxy.js';
import { requireStorableText } from './middleware/storableText.js';
import { createErrorHandler, notFound } from './middleware/errorHandler.js';
import { createApiRouter } from './routes/index.js';
import { createHealthService } from './services/health.service.js';
import { buildAuth } from './security/buildAuth.js';

/**
 * Builds the Express application without starting a listener.
 * Dependencies are injected so tests can run without a live database or Redis. `onScoreSaved` is called after each
 * committed score, and `app.locals.auth` lets the live server check tokens the same way.
 * `aiModels` replaces the configured AI models in tests.
 */
export function createApp({ config, logger, prisma = null, redis = null, onScoreSaved, aiModels }) {
  const app = express();
  app.disable('x-powered-by');
  // Trust exactly the configured number of proxy hops, never "true" (which trusts any client-sent
  // X-Forwarded-For). Zero means the socket address is the client, which is correct without a proxy.
  app.set('trust proxy', config.TRUST_PROXY_HOPS ?? 0);

  app.use(requestId);
  app.use(
    pinoHttp({
      logger,
      genReqId: (req) => req.id,
      customLogLevel: (req, res, error) => (error || res.statusCode >= 500 ? 'error' : 'info'),
    }),
  );
  app.use(helmet());
  app.use(cors({ origin: config.FRONTEND_URL, credentials: true }));
  app.use('/api', (req, res, next) => {
    // The website's CDN sits in front of the API and must never keep an answer. The public pages let only the browser do so.
    res.set('Cache-Control', 'no-store');
    next();
  });
  if (config.PROXY_SECRET) app.use(requireProxy(config.PROXY_SECRET));
  app.use(cookieParser());
  app.use(express.json({ limit: '100kb' }));
  app.use(requireStorableText);

  const healthService = createHealthService({ prisma, redis, logger });
  const auth = buildAuth({ config, prisma, logger });
  app.locals.auth = auth;
  app.use('/api', createApiRouter({ healthService, auth, config, prisma, logger, onScoreSaved, aiModels }));

  app.use(notFound);
  app.use(createErrorHandler(logger));

  return app;
}
