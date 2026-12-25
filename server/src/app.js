import express from 'express';
import cors from 'cors';
import pinoHttp from 'pino-http';
import { requestId } from './middleware/requestId.js';
import { createErrorHandler, notFound } from './middleware/errorHandler.js';
import { createApiRouter } from './routes/index.js';
import { createHealthService } from './services/health.service.js';

/**
 * Builds the Express application without starting a listener.
 * Dependencies are injected so tests can run without a live database or Redis.
 */
export function createApp({ config, logger, prisma = null, redis = null }) {
  const app = express();
  app.disable('x-powered-by');

  app.use(requestId);
  app.use(
    pinoHttp({
      logger,
      genReqId: (req) => req.id,
      customLogLevel: (req, res, error) => (error || res.statusCode >= 500 ? 'error' : 'info'),
    }),
  );
  app.use(cors({ origin: config.FRONTEND_URL, credentials: true }));
  app.use(express.json({ limit: '100kb' }));

  const healthService = createHealthService({ prisma, redis, logger });
  app.use('/api', createApiRouter({ healthService }));

  app.use(notFound);
  app.use(createErrorHandler(logger));

  return app;
}
