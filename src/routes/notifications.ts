import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { Role, type PrismaClient } from '@prisma/client';
import { ForbiddenError, NotFoundError } from '../lib/errors.js';
import { recordAuditLog } from '../lib/audit.js';
import type { AppContextEnv } from '../types/context.js';

const createNotificationSchema = z.object({
  title: z.string().trim().min(3).max(160),
  message: z.string().trim().min(3).max(4000),
  targetRole: z.nativeEnum(Role).nullable().optional(),
  courseId: z.string().uuid().nullable().optional(),
  recipientId: z.string().uuid().nullable().optional(),
  category: z.string().trim().min(2).max(50).default('ANNOUNCEMENT'),
});

export function createNotificationRoutes(prisma: PrismaClient) {
  const router = new Hono<AppContextEnv>();

  router.get('/', async (c) => {
    const user = c.get('user');

    let accessedCourseIds: string[] = [];
    if (user.role === 'STUDENT') {
      const accesses = await prisma.studentCourseAccess.findMany({
        where: { studentId: user.id, status: 'ACTIVE' },
        select: { courseId: true },
      });
      accessedCourseIds = accesses.map((a) => a.courseId);
    } else if (user.role === 'TEACHER') {
      const courses = await prisma.course.findMany({
        where: { teacherId: user.id },
        select: { id: true },
      });
      accessedCourseIds = courses.map((cr) => cr.id);
    }

    const where =
      user.role === 'ADMIN'
        ? {}
        : {
            OR: [
              { recipientId: user.id },
              {
                AND: [
                  { recipientId: null },
                  { courseId: null },
                  { OR: [{ targetRole: null }, { targetRole: user.role }] },
                ],
              },
              ...(accessedCourseIds.length > 0
                ? [{ courseId: { in: accessedCourseIds } }]
                : []),
            ],
          };

    const items = await prisma.notification.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: 50,
      include: {
        sender: { select: { id: true, fullName: true, role: true } },
        course: { select: { id: true, title: true } },
        reads: {
          where: { userId: user.id },
          select: { readAt: true },
        },
      },
    });

    return c.json({
      data: items.map((item) => ({
        id: item.id,
        title: item.title,
        message: item.message,
        category: item.category,
        targetRole: item.targetRole,
        course: item.course,
        sender: item.sender,
        createdAt: item.createdAt,
        isRead: item.reads.length > 0,
      })),
    });
  });

  router.post('/', zValidator('json', createNotificationSchema), async (c) => {
    const user = c.get('user');
    const body = c.req.valid('json');

    if (user.role === 'STUDENT') {
      throw new ForbiddenError('Murid tidak dapat mengirim pengumuman');
    }

    if (user.role === 'TEACHER') {
      if (!body.courseId) {
        throw new ForbiddenError('Guru hanya dapat mengirim pengumuman untuk Course miliknya');
      }
      const course = await prisma.course.findUnique({
        where: { id: body.courseId },
        select: { teacherId: true },
      });
      if (!course || course.teacherId !== user.id) {
        throw new ForbiddenError('Anda bukan pengampu Course ini');
      }
    }

    const created = await prisma.notification.create({
      data: {
        senderId: user.id,
        title: body.title,
        message: body.message,
        targetRole: body.targetRole ?? null,
        courseId: body.courseId ?? null,
        recipientId: body.recipientId ?? null,
        category: body.category,
      },
    });

    await recordAuditLog(prisma, {
      actorId: user.id,
      actorRole: user.role,
      action: 'NOTIFICATION_CREATED',
      entityType: 'notification',
      entityId: created.id,
      ipAddress: c.get('ipAddress'),
    });

    return c.json({ data: created }, 201);
  });

  router.post('/:id/read', async (c) => {
    const user = c.get('user');
    const notificationId = c.req.param('id');

    const exists = await prisma.notification.findUnique({
      where: { id: notificationId },
      select: { id: true },
    });
    if (!exists) {
      throw new NotFoundError('Pengumuman tidak ditemukan');
    }

    await prisma.notificationRead.upsert({
      where: { notificationId_userId: { notificationId, userId: user.id } },
      update: { readAt: new Date() },
      create: { notificationId, userId: user.id },
    });

    return c.json({ data: { notificationId, read: true } });
  });

  return router;
}
