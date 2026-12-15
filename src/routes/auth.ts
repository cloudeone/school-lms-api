import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import type { PrismaClient } from '@prisma/client';
import { recordAuditLog } from '../lib/audit.js';
import type { AppContextEnv } from '../types/context.js';

const updateMeSchema = z.object({
  phone: z.string().trim().max(30).nullable().optional(),
  avatarPath: z.string().trim().max(300).nullable().optional(),
});

export function createAuthRoutes(prisma: PrismaClient) {
  const router = new Hono<AppContextEnv>();

  router.get('/me', async (c) => {
    const user = c.get('user');
    const fullProfile = await prisma.profile.findUnique({
      where: { id: user.id },
      include: {
        class: { select: { id: true, name: true, gradeLevel: true } },
        major: { select: { id: true, code: true, name: true } },
      },
    });
    return c.json({ data: fullProfile });
  });

  router.patch('/me', zValidator('json', updateMeSchema), async (c) => {
    const user = c.get('user');
    const body = c.req.valid('json');

    const updated = await prisma.profile.update({
      where: { id: user.id },
      data: {
        ...(body.phone !== undefined ? { phone: body.phone } : {}),
        ...(body.avatarPath !== undefined ? { avatarPath: body.avatarPath } : {}),
      },
      include: {
        class: { select: { id: true, name: true, gradeLevel: true } },
        major: { select: { id: true, code: true, name: true } },
      },
    });

    await recordAuditLog(prisma, {
      actorId: user.id,
      actorRole: user.role,
      action: 'PROFILE_SELF_UPDATED',
      entityType: 'profile',
      entityId: user.id,
      ipAddress: c.get('ipAddress'),
    });

    return c.json({ data: updated });
  });

  return router;
}
