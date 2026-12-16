import type { Context } from 'hono';
import { Prisma } from '@prisma/client';
import { ZodError } from 'zod';
import type { Logger } from './logger.js';

export class AppError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = 'AppError';
  }
}

export class BadRequestError extends AppError {
  constructor(message: string, code = 'BAD_REQUEST', details?: unknown) {
    super(400, code, message, details);
  }
}

export class UnauthorizedError extends AppError {
  constructor(message = 'Autentikasi diperlukan', code = 'UNAUTHORIZED') {
    super(401, code, message);
  }
}

export class ForbiddenError extends AppError {
  constructor(message = 'Anda tidak memiliki akses ke resource ini', code = 'FORBIDDEN') {
    super(403, code, message);
  }
}

export class NotFoundError extends AppError {
  constructor(message = 'Data tidak ditemukan', code = 'NOT_FOUND') {
    super(404, code, message);
  }
}

export class ConflictError extends AppError {
  constructor(message: string, code = 'CONFLICT') {
    super(409, code, message);
  }
}

export class TooManyRequestsError extends AppError {
  constructor(message = 'Terlalu banyak permintaan, coba lagi nanti', code = 'RATE_LIMITED') {
    super(429, code, message);
  }
}

export function createErrorHandler(logger: Logger) {
  return (err: unknown, c: Context) => {
    const requestId = c.get('requestId') as string | undefined;

    if (err instanceof AppError) {
      return c.json(
        {
          error: {
            code: err.code,
            message: err.message,
            details: err.details,
            requestId,
          },
        },
        err.statusCode as 400 | 401 | 403 | 404 | 409 | 422 | 429 | 500,
      );
    }

    if (err instanceof ZodError) {
      return c.json(
        {
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Data permintaan tidak valid',
            details: err.flatten(),
            requestId,
          },
        },
        400,
      );
    }

    if (err instanceof Prisma.PrismaClientKnownRequestError) {
      if (err.code === 'P2002') {
        return c.json(
          {
            error: {
              code: 'UNIQUE_CONSTRAINT_VIOLATION',
              message: 'Data duplikat sudah terdaftar',
              requestId,
            },
          },
          409,
        );
      }
      if (err.code === 'P2003' || err.code === 'P2025') {
        return c.json(
          {
            error: {
              code: 'RELATIONAL_CONSTRAINT_ERROR',
              message: 'Referensi data tidak valid atau data masih digunakan',
              requestId,
            },
          },
          400,
        );
      }
    }

    const message = err instanceof Error ? err.message : 'Unknown internal error';
    logger.error('Unhandled request error', { requestId, error: message });

    return c.json(
      {
        error: {
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Terjadi kesalahan pada server',
          requestId,
        },
      },
      500,
    );
  };
}
