import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { secureHeaders } from 'hono/secure-headers';
import type { PrismaClient } from '@prisma/client';
import type { SupabaseClient } from '@supabase/supabase-js';
import { getCorsOrigins, loadEnv, type AppEnv } from './config/env.js';
import { createErrorHandler } from './lib/errors.js';
import { Logger } from './lib/logger.js';
import { getPrismaClient } from './lib/prisma.js';
import { createSupabaseAdmin } from './lib/supabase.js';
import {
  createRequireAuth,
  createSupabaseTokenVerifier,
  type TokenVerifier,
} from './middleware/auth.js';
import { createRateLimiter } from './middleware/rate-limit.js';
import { createAdminRoutes } from './routes/admin.js';
import { createAuthRoutes } from './routes/auth.js';
import { createNotificationRoutes } from './routes/notifications.js';
import { createStorageRoutes } from './routes/storage.js';
import { createStudentRoutes } from './routes/student.js';
import { createTeacherRoutes } from './routes/teacher.js';
import type { AppContextEnv } from './types/context.js';

export interface CreateAppOptions {
  env?: AppEnv;
  prisma?: PrismaClient;
  supabase?: SupabaseClient | null;
  tokenVerifier?: TokenVerifier;
  logger?: Logger;
}

export function createApp(options: CreateAppOptions = {}) {
  const env = options.env ?? loadEnv();
  const logger = options.logger ?? new Logger(env.LOG_LEVEL);
  const prisma = options.prisma ?? getPrismaClient();
  const supabase = options.supabase !== undefined ? options.supabase : createSupabaseAdmin(env);
  const tokenVerifier = options.tokenVerifier ?? createSupabaseTokenVerifier(supabase);

  const app = new Hono<AppContextEnv>();
  const allowedOrigins = getCorsOrigins(env.CORS_ORIGINS);

  app.use('*', secureHeaders());
  app.use(
    '*',
    cors({
      origin: (origin) => {
        if (!origin) return allowedOrigins[0] ?? '*';
        return allowedOrigins.includes(origin) ? origin : '';
      },
      allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowHeaders: ['Content-Type', 'Authorization'],
      credentials: true,
    }),
  );

  app.use('*', async (c, next) => {
    const requestId = crypto.randomUUID();
    const forwarded = c.req.header('x-forwarded-for');
    const ipAddress = forwarded?.split(',')[0]?.trim() || '127.0.0.1';
    c.set('requestId', requestId);
    c.set('ipAddress', ipAddress);
    c.header('X-Request-Id', requestId);

    const start = Date.now();
    await next();
    const durationMs = Date.now() - start;

    logger.info('HTTP Request', {
      requestId,
      method: c.req.method,
      path: c.req.path,
      status: c.res.status,
      durationMs,
    });
  });

  app.onError(createErrorHandler(logger));

  app.get('/health', async (c) => {
    let dbStatus = 'ok';
    try {
      await prisma.$queryRaw`SELECT 1`;
    } catch {
      dbStatus = 'unavailable';
    }
    return c.json({
      status: dbStatus === 'ok' ? 'ok' : 'degraded',
      service: 'school-lms-api',
      database: dbStatus,
      timestamp: new Date().toISOString(),
    });
  });

  const requireAuth = createRequireAuth(prisma, tokenVerifier);
  const writeRateLimiter = createRateLimiter({
    windowMs: 60_000,
    maxRequests: 60,
    keyPrefix: 'api-write',
  });

  const api = new Hono<AppContextEnv>();
  api.use('*', requireAuth);
  api.use('/storage/*', writeRateLimiter);
  api.use('/student/assignments/*/submit', writeRateLimiter);
  api.use('/student/exams/*/start', writeRateLimiter);
  api.use('/student/exams/*/submit', writeRateLimiter);

  api.route('/auth', createAuthRoutes(prisma));
  api.route('/admin', createAdminRoutes(prisma, supabase));
  api.route('/teacher', createTeacherRoutes(prisma));
  api.route('/student', createStudentRoutes(prisma));
  api.route('/notifications', createNotificationRoutes(prisma));
  api.route('/storage', createStorageRoutes(prisma, supabase));

  app.route('/api/v1', api);

  app.notFound((c) =>
    c.json(
      {
        error: {
          code: 'ROUTE_NOT_FOUND',
          message: 'Endpoint tidak ditemukan',
          requestId: c.get('requestId'),
        },
      },
      404,
    ),
  );

  return app;
}
