import type { MiddlewareHandler } from 'hono';
import { TooManyRequestsError } from '../lib/errors.js';
import type { AppContextEnv } from '../types/context.js';

interface BucketEntry {
  timestamps: number[];
}

export function createRateLimiter(options: {
  windowMs: number;
  maxRequests: number;
  keyPrefix: string;
}): MiddlewareHandler<AppContextEnv> {
  const store = new Map<string, BucketEntry>();

  return async (c, next) => {
    const now = Date.now();
    const user = c.get('user');
    const ip = c.get('ipAddress') ?? 'unknown';
    const key = `${options.keyPrefix}:${user?.id ?? ip}`;
    const entry = store.get(key) ?? { timestamps: [] };
    entry.timestamps = entry.timestamps.filter((ts) => now - ts < options.windowMs);

    if (entry.timestamps.length >= options.maxRequests) {
      throw new TooManyRequestsError();
    }

    entry.timestamps.push(now);
    store.set(key, entry);

    if (store.size > 5000) {
      for (const [k, v] of store.entries()) {
        if (v.timestamps.length === 0 || now - (v.timestamps[v.timestamps.length - 1] ?? 0) >= options.windowMs) {
          store.delete(k);
        }
      }
    }

    await next();
  };
}
