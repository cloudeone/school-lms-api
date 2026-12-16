import type { MiddlewareHandler } from 'hono';
import type { PrismaClient, Role } from '@prisma/client';
import type { SupabaseClient } from '@supabase/supabase-js';
import { ForbiddenError, UnauthorizedError } from '../lib/errors.js';
import type { AppContextEnv, AuthUser } from '../types/context.js';

export type TokenVerifier = (token: string) => Promise<{ id: string; email?: string } | null>;

export function createSupabaseTokenVerifier(supabase: SupabaseClient | null): TokenVerifier {
  return async (token: string) => {
    if (!supabase) return null;
    const { data, error } = await supabase.auth.getUser(token);
    if (error || !data.user) return null;
    return { id: data.user.id, email: data.user.email };
  };
}

export function createRequireAuth(
  prisma: PrismaClient,
  verifyToken: TokenVerifier,
): MiddlewareHandler<AppContextEnv> {
  return async (c, next) => {
    const authHeader = c.req.header('authorization');
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      throw new UnauthorizedError('Token autentikasi tidak ditemukan');
    }

    const token = authHeader.slice(7).trim();
    if (!token) {
      throw new UnauthorizedError('Token autentikasi kosong');
    }

    const verified = await verifyToken(token);
    if (!verified) {
      throw new UnauthorizedError('Token tidak valid atau telah kedaluwarsa');
    }

    const profile = await prisma.profile.findUnique({
      where: { id: verified.id },
      select: {
        id: true,
        email: true,
        fullName: true,
        role: true,
        status: true,
        nis: true,
        nip: true,
        phone: true,
        avatarPath: true,
        classId: true,
        majorId: true,
      },
    });

    if (!profile) {
      throw new ForbiddenError('Profil pengguna belum terdaftar di sistem', 'PROFILE_NOT_FOUND');
    }

    if (profile.status !== 'ACTIVE') {
      throw new ForbiddenError('Akun Anda sedang dinonaktifkan', 'ACCOUNT_INACTIVE');
    }

    c.set('user', profile as AuthUser);
    await next();
  };
}

export function requireRole(...allowedRoles: Role[]): MiddlewareHandler<AppContextEnv> {
  return async (c, next) => {
    const user = c.get('user');
    if (!user || !allowedRoles.includes(user.role)) {
      throw new ForbiddenError('Peran Anda tidak diizinkan mengakses endpoint ini');
    }
    await next();
  };
}
