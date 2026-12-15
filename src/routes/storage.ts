import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import type { PrismaClient } from '@prisma/client';
import type { SupabaseClient } from '@supabase/supabase-js';
import { AppError, BadRequestError, ForbiddenError } from '../lib/errors.js';
import { sanitizeFileName, validateUploadPolicy } from '../lib/domain.js';
import type { AppContextEnv } from '../types/context.js';

const signedUploadSchema = z.object({
  bucket: z.enum([
    'profile-images',
    'learning-materials',
    'assignment-attachments',
    'submission-attachments',
  ]),
  fileName: z.string().trim().min(1).max(200),
  mimeType: z.string().trim().min(3).max(120),
  fileSize: z.number().int().positive(),
  courseId: z.string().uuid().optional(),
});

const signedDownloadSchema = z.object({
  bucket: z.enum([
    'profile-images',
    'learning-materials',
    'assignment-attachments',
    'submission-attachments',
  ]),
  path: z.string().trim().min(3).max(400),
  courseId: z.string().uuid().optional(),
});

export function createStorageRoutes(
  prisma: PrismaClient,
  supabase: SupabaseClient | null,
) {
  const router = new Hono<AppContextEnv>();

  router.post('/signed-upload', zValidator('json', signedUploadSchema), async (c) => {
    if (!supabase) {
      throw new AppError(503, 'STORAGE_UNAVAILABLE', 'Konfigurasi Supabase Storage belum tersedia');
    }
    const user = c.get('user');
    const body = c.req.valid('json');
    const bucket = validateUploadPolicy(body.bucket, body.mimeType, body.fileSize);

    if (bucket === 'learning-materials' || bucket === 'assignment-attachments') {
      if (user.role !== 'TEACHER' && user.role !== 'ADMIN') {
        throw new ForbiddenError('Hanya guru atau admin yang dapat mengunggah berkas ini');
      }
      if (user.role === 'TEACHER') {
        if (!body.courseId) {
          throw new BadRequestError('courseId wajib diisi');
        }
        const course = await prisma.course.findUnique({
          where: { id: body.courseId },
          select: { teacherId: true },
        });
        if (!course || course.teacherId !== user.id) {
          throw new ForbiddenError('Anda bukan pengampu Course ini');
        }
      }
    }

    if (bucket === 'submission-attachments') {
      if (user.role !== 'STUDENT') {
        throw new ForbiddenError('Hanya murid yang dapat mengunggah lampiran pengumpulan');
      }
      if (!body.courseId) {
        throw new BadRequestError('courseId wajib diisi');
      }
      const access = await prisma.studentCourseAccess.findUnique({
        where: { studentId_courseId: { studentId: user.id, courseId: body.courseId } },
        select: { status: true },
      });
      if (!access || access.status !== 'ACTIVE') {
        throw new ForbiddenError('Anda belum mengakses Course ini');
      }
    }

    const safeName = sanitizeFileName(body.fileName);
    const scopeFolder = body.courseId ?? user.id;
    const objectPath = `${scopeFolder}/${user.id}/${Date.now()}-${safeName}`;

    const { data, error } = await supabase.storage
      .from(bucket)
      .createSignedUploadUrl(objectPath);

    if (error || !data) {
      throw new AppError(500, 'STORAGE_SIGN_FAILED', 'Gagal membuat URL unggahan');
    }

    return c.json({
      data: {
        bucket,
        path: objectPath,
        signedUrl: data.signedUrl,
        token: data.token,
      },
    });
  });

  router.post('/signed-download', zValidator('json', signedDownloadSchema), async (c) => {
    if (!supabase) {
      throw new AppError(503, 'STORAGE_UNAVAILABLE', 'Konfigurasi Supabase Storage belum tersedia');
    }
    const user = c.get('user');
    const body = c.req.valid('json');

    if (body.bucket === 'profile-images') {
      // Any authenticated user can request signed URL for avatar images
    } else if (user.role === 'ADMIN') {
      // Admin audit/monitoring access
    } else if (user.role === 'TEACHER') {
      if (!body.courseId) {
        throw new BadRequestError('courseId wajib diisi');
      }
      const course = await prisma.course.findUnique({
        where: { id: body.courseId },
        select: { teacherId: true },
      });
      if (!course || course.teacherId !== user.id) {
        throw new ForbiddenError('Anda bukan pengampu Course ini');
      }
    } else {
      // STUDENT
      if (!body.courseId) {
        throw new BadRequestError('courseId wajib diisi');
      }
      const access = await prisma.studentCourseAccess.findUnique({
        where: { studentId_courseId: { studentId: user.id, courseId: body.courseId } },
        include: { course: { select: { classId: true, majorId: true } } },
      });
      if (
        !access ||
        access.status !== 'ACTIVE' ||
        access.course.classId !== user.classId ||
        access.course.majorId !== user.majorId
      ) {
        throw new ForbiddenError('Anda tidak memiliki hak akses ke dokumen ini');
      }
    }

    const { data, error } = await supabase.storage
      .from(body.bucket)
      .createSignedUrl(body.path, 300);

    if (error || !data) {
      throw new AppError(500, 'STORAGE_DOWNLOAD_FAILED', 'Gagal membuat URL unduhan');
    }

    return c.json({ data: { signedUrl: data.signedUrl, expiresIn: 300 } });
  });

  return router;
}
