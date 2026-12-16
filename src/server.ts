import { serve } from '@hono/node-server';
import { loadEnv } from './config/env.js';
import { Logger } from './lib/logger.js';
import { createApp } from './app.js';

const env = loadEnv();
const logger = new Logger(env.LOG_LEVEL);
const app = createApp({ env, logger });

serve(
  {
    fetch: app.fetch,
    port: env.PORT,
  },
  (info) => {
    logger.info('School LMS API listening', { port: info.port, env: env.NODE_ENV });
  },
);
