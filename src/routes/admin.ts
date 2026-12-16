import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { Role, SemesterType, UserStatus, type Prisma, type PrismaClient } from '@prisma/client';
import type { SupabaseClient } from '@supabase/supabase-js';
import { BadRequestError, ConflictError, NotFoundError } from '../lib/errors.js';
import { recordAuditLog } from '../lib/audit.js';
import { requireRole } from '../middleware/auth.js';
import type { AppContextEnv } from '../types/context.js';

const createUserSchema = z.object({
  email: z.string().email(),
  password: z.string().min(8).max(72).optional(),
  fullName: z.string().trim().min(2).max(120),
  role: z.nativeEnum(Role),
  nis: z.string().trim().max(40).nullable().optional(),
  nip: z.string().trim().max(40).nullable().optional(),
  phone: z.string().trim().max(30).nullable().optional(),
  classId: z.string().uuid().nullable().optional(),
  majorId: z.string().uuid().nullable().optional(),
});

const updateUserSchema = z.object({
  fullName: z.string().trim().min(2).max(120).optional(),
  role: z.nativeEnum(Role).optional(),
  status: z.nativeEnum(UserStatus).optional(),
  nis: z.string().trim().max(40).nullable().optional(),
  nip: z.string().trim().max(40).nullable().optional(),
  phone: z.string().trim().max(30).nullable().optional(),
  classId: z.string().uuid().nullable().optional(),
  majorId: z.string().uuid().nullable().optional(),
});

const academicYearSchema = z.object({
  name: z.string().trim().min(4).max(30),
  startDate: z.coerce.date(),
  endDate: z.coerce.date(),
  isActive: z.boolean().default(false),
});

const semesterSchema = z.object({
  academicYearId: z.string().uuid(),
  name: z.nativeEnum(SemesterType),
  startDate: z.coerce.date(),
  endDate: z.coerce.date(),
  isActive: z.boolean().default(false),
});

const majorSchema = z.object({
  code: z.string().trim().min(2).max(16).toUpperCase(),
  name: z.string().trim().min(2).max(120),
  description: z.string().trim().max(500).nullable().optional(),
});

const classSchema = z.object({
  name: z.string().trim().min(2).max(60),
  gradeLevel: z.number().int().min(10).max(13),
  majorId: z.string().uuid(),
  academicYearId: z.string().uuid(),
});

const subjectSchema = z.object({
  code: z.string().trim().min(2).max(20).toUpperCase(),
  name: z.string().trim().min(2).max(120),
  description: z.string().trim().max(1000).nullable().optional(),
  majorId: z.string().uuid().nullable().optional(),
  gradeLevel: z.number().int().min(10).max(13).nullable().optional(),
  isActive: z.boolean().default(true),
});

const teacherPoolSchema = z.object({
  teacherId: z.string().uuid(),
});

const courseSchema = z.object({
  title: z.string().trim().min(3).max(160),
  description: z.string().trim().max(2000).nullable().optional(),
  subjectId: z.string().uuid(),
  teacherId: z.string().uuid(),
  classId: z.string().uuid(),
  academicYearId: z.string().uuid(),
  semesterId: z.string().uuid(),
  kkm: z.number().int().min(0).max(100).default(75),
  isPublished: z.boolean().default(true),
});

const updateSettingsSchema = z.object({
  schoolName: z.string().trim().min(2).max(160).optional(),
  defaultKkm: z.number().int().min(0).max(100).optional(),
  allowStudentSelfProfileEdit: z.boolean().optional(),
});

export function createAdminRoutes(prisma: PrismaClient, supabase: SupabaseClient | null) {
  const router = new Hono<AppContextEnv>();
  router.use('*', requireRole('ADMIN'));

  router.get('/dashboard', async (c) => {
    const [
      totalUsers,
      totalStudents,
      totalTeachers,
      totalSubjects,
      totalCourses,
      totalAccesses,
      majors,
      recentAuditLogs,
    ] = await Promise.all([
      prisma.profile.count(),
      prisma.profile.count({ where: { role: 'STUDENT', status: 'ACTIVE' } }),
      prisma.profile.count({ where: { role: 'TEACHER', status: 'ACTIVE' } }),
      prisma.subject.count({ where: { isActive: true } }),
      prisma.course.count(),
      prisma.studentCourseAccess.count({ where: { status: 'ACTIVE' } }),
      prisma.major.findMany({
        include: {
          _count: { select: { profiles: { where: { role: 'STUDENT' } }, classes: true, courses: true } },
        },
        orderBy: { code: 'asc' },
      }),
      prisma.auditLog.findMany({
        orderBy: { createdAt: 'desc' },
        take: 10,
        include: { actor: { select: { id: true, fullName: true, role: true } } },
      }),
    ]);

    return c.json({
      data: {
        summary: {
          totalUsers,
          totalStudents,
          totalTeachers,
          totalSubjects,
          totalCourses,
          totalAccesses,
        },
        majorDistribution: majors.map((m) => ({
          id: m.id,
          code: m.code,
          name: m.name,
          studentCount: m._count.profiles,
          classCount: m._count.classes,
          courseCount: m._count.courses,
        })),
        recentAuditLogs,
      },
    });
  });

  // Users
  router.get('/users', async (c) => {
    const roleFilter = c.req.query('role') as Role | undefined;
    const search = c.req.query('q')?.trim();
    const where: Prisma.ProfileWhereInput = {
      ...(roleFilter && Object.values(Role).includes(roleFilter) ? { role: roleFilter } : {}),
      ...(search
        ? {
            OR: [
              { fullName: { contains: search, mode: 'insensitive' } },
              { email: { contains: search, mode: 'insensitive' } },
              { nis: { contains: search, mode: 'insensitive' } },
              { nip: { contains: search, mode: 'insensitive' } },
            ],
          }
        : {}),
    };

    const users = await prisma.profile.findMany({
      where,
      include: {
        class: { select: { id: true, name: true, gradeLevel: true } },
        major: { select: { id: true, code: true, name: true } },
      },
      orderBy: [{ role: 'asc' }, { fullName: 'asc' }],
    });
    return c.json({ data: users });
  });

  router.post('/users', zValidator('json', createUserSchema), async (c) => {
    const actor = c.get('user');
    const body = c.req.valid('json');

    let majorId = body.majorId ?? null;
    if (body.role === 'STUDENT') {
      if (!body.classId) {
        throw new BadRequestError('Murid wajib memiliki kelas');
      }
      const cls = await prisma.schoolClass.findUnique({ where: { id: body.classId } });
      if (!cls) throw new BadRequestError('Kelas tidak ditemukan');
      majorId = cls.majorId;
    }

    let userId: string;
    if (supabase) {
      const password = body.password ?? `LmsV0!${crypto.randomUUID().slice(0, 10)}`;
      const { data, error } = await supabase.auth.admin.createUser({
        email: body.email,
        password,
        email_confirm: true,
        user_metadata: { full_name: body.fullName },
      });
      if (error || !data.user) {
        throw new BadRequestError(error?.message ?? 'Gagal membuat akun Supabase Auth');
      }
      userId = data.user.id;
    } else {
      userId = crypto.randomUUID();
    }

    const created = await prisma.$transaction(async (tx) => {
      const profile = await tx.profile.create({
        data: {
          id: userId,
          email: body.email,
          fullName: body.fullName,
          role: body.role,
          nis: body.nis ?? null,
          nip: body.nip ?? null,
          phone: body.phone ?? null,
          classId: body.role === 'STUDENT' ? body.classId : null,
          majorId: body.role === 'STUDENT' ? majorId : null,
        },
        include: {
          class: { select: { id: true, name: true } },
          major: { select: { id: true, code: true, name: true } },
        },
      });
      await recordAuditLog(tx, {
        actorId: actor.id,
        actorRole: actor.role,
        action: 'USER_CREATED',
        entityType: 'profile',
        entityId: profile.id,
        metadata: { role: profile.role, email: profile.email },
        ipAddress: c.get('ipAddress'),
      });
      return profile;
    });

    return c.json({ data: created }, 201);
  });

  router.patch('/users/:id', zValidator('json', updateUserSchema), async (c) => {
    const actor = c.get('user');
    const id = c.req.param('id');
    const body = c.req.valid('json');

    const existing = await prisma.profile.findUnique({ where: { id } });
    if (!existing) throw new NotFoundError('Pengguna tidak ditemukan');

    const nextRole = body.role ?? existing.role;
    let nextClassId = body.classId !== undefined ? body.classId : existing.classId;
    let nextMajorId = body.majorId !== undefined ? body.majorId : existing.majorId;

    if (nextRole === 'STUDENT' && nextClassId) {
      const cls = await prisma.schoolClass.findUnique({ where: { id: nextClassId } });
      if (!cls) throw new BadRequestError('Kelas tidak ditemukan');
      nextMajorId = cls.majorId;
    } else if (nextRole !== 'STUDENT') {
      nextClassId = null;
      nextMajorId = null;
    }

    const updated = await prisma.$transaction(async (tx) => {
      const profile = await tx.profile.update({
        where: { id },
        data: {
          ...(body.fullName !== undefined ? { fullName: body.fullName } : {}),
          ...(body.role !== undefined ? { role: body.role } : {}),
          ...(body.status !== undefined ? { status: body.status } : {}),
          ...(body.nis !== undefined ? { nis: body.nis } : {}),
          ...(body.nip !== undefined ? { nip: body.nip } : {}),
          ...(body.phone !== undefined ? { phone: body.phone } : {}),
          classId: nextClassId,
          majorId: nextMajorId,
        },
        include: {
          class: { select: { id: true, name: true } },
          major: { select: { id: true, code: true, name: true } },
        },
      });
      await recordAuditLog(tx, {
        actorId: actor.id,
        actorRole: actor.role,
        action: 'USER_UPDATED',
        entityType: 'profile',
        entityId: id,
        metadata: { role: profile.role, status: profile.status },
        ipAddress: c.get('ipAddress'),
      });
      return profile;
    });

    return c.json({ data: updated });
  });

  // Academic Years
  router.get('/academic-years', async (c) => {
    const years = await prisma.academicYear.findMany({
      include: { semesters: true, _count: { select: { classes: true, courses: true } } },
      orderBy: { startDate: 'desc' },
    });
    return c.json({ data: years });
  });

  router.post('/academic-years', zValidator('json', academicYearSchema), async (c) => {
    const actor = c.get('user');
    const body = c.req.valid('json');
    if (body.endDate <= body.startDate) {
      throw new BadRequestError('Tanggal selesai harus setelah tanggal mulai');
    }

    const year = await prisma.$transaction(async (tx) => {
      if (body.isActive) {
        await tx.academicYear.updateMany({ where: { isActive: true }, data: { isActive: false } });
      }
      const created = await tx.academicYear.create({ data: body });
      await recordAuditLog(tx, {
        actorId: actor.id,
        actorRole: actor.role,
        action: 'ACADEMIC_YEAR_CREATED',
        entityType: 'academic_year',
        entityId: created.id,
        ipAddress: c.get('ipAddress'),
      });
      return created;
    });

    return c.json({ data: year }, 201);
  });

  router.patch('/academic-years/:id', zValidator('json', academicYearSchema.partial()), async (c) => {
    const id = c.req.param('id');
    const body = c.req.valid('json');
    const updated = await prisma.$transaction(async (tx) => {
      if (body.isActive) {
        await tx.academicYear.updateMany({
          where: { isActive: true, id: { not: id } },
          data: { isActive: false },
        });
      }
      return tx.academicYear.update({ where: { id }, data: body });
    });
    return c.json({ data: updated });
  });

  // Semesters
  router.get('/semesters', async (c) => {
    const semesters = await prisma.semester.findMany({
      include: { academicYear: { select: { id: true, name: true, isActive: true } } },
      orderBy: { startDate: 'desc' },
    });
    return c.json({ data: semesters });
  });

  router.post('/semesters', zValidator('json', semesterSchema), async (c) => {
    const body = c.req.valid('json');
    if (body.endDate <= body.startDate) {
      throw new BadRequestError('Tanggal selesai semester harus setelah tanggal mulai');
    }
    const semester = await prisma.$transaction(async (tx) => {
      if (body.isActive) {
        await tx.semester.updateMany({ where: { isActive: true }, data: { isActive: false } });
      }
      return tx.semester.create({ data: body });
    });
    return c.json({ data: semester }, 201);
  });

  router.patch('/semesters/:id', zValidator('json', semesterSchema.partial()), async (c) => {
    const id = c.req.param('id');
    const body = c.req.valid('json');
    const updated = await prisma.$transaction(async (tx) => {
      if (body.isActive) {
        await tx.semester.updateMany({
          where: { isActive: true, id: { not: id } },
          data: { isActive: false },
        });
      }
      return tx.semester.update({ where: { id }, data: body });
    });
    return c.json({ data: updated });
  });

  // Majors
  router.get('/majors', async (c) => {
    const majors = await prisma.major.findMany({
      include: { _count: { select: { classes: true, profiles: true, subjects: true } } },
      orderBy: { code: 'asc' },
    });
    return c.json({ data: majors });
  });

  router.post('/majors', zValidator('json', majorSchema), async (c) => {
    const body = c.req.valid('json');
    const created = await prisma.major.create({ data: body });
    return c.json({ data: created }, 201);
  });

  router.patch('/majors/:id', zValidator('json', majorSchema.partial()), async (c) => {
    const id = c.req.param('id');
    const updated = await prisma.major.update({ where: { id }, data: c.req.valid('json') });
    return c.json({ data: updated });
  });

  router.delete('/majors/:id', async (c) => {
    const id = c.req.param('id');
    await prisma.major.delete({ where: { id } });
    return c.json({ data: { deleted: true } });
  });

  // Classes
  router.get('/classes', async (c) => {
    const classes = await prisma.schoolClass.findMany({
      include: {
        major: { select: { id: true, code: true, name: true } },
        academicYear: { select: { id: true, name: true, isActive: true } },
        _count: { select: { students: true, courses: true } },
      },
      orderBy: [{ gradeLevel: 'asc' }, { name: 'asc' }],
    });
    return c.json({ data: classes });
  });

  router.post('/classes', zValidator('json', classSchema), async (c) => {
    const body = c.req.valid('json');
    const created = await prisma.schoolClass.create({
      data: body,
      include: { major: true, academicYear: true },
    });
    return c.json({ data: created }, 201);
  });

  router.patch('/classes/:id', zValidator('json', classSchema.partial()), async (c) => {
    const id = c.req.param('id');
    const updated = await prisma.schoolClass.update({ where: { id }, data: c.req.valid('json') });
    return c.json({ data: updated });
  });

  router.delete('/classes/:id', async (c) => {
    const id = c.req.param('id');
    await prisma.schoolClass.delete({ where: { id } });
    return c.json({ data: { deleted: true } });
  });

  // Subjects & Teacher Pool
  router.get('/subjects', async (c) => {
    const subjects = await prisma.subject.findMany({
      include: {
        major: { select: { id: true, code: true, name: true } },
        subjectTeachers: {
          include: {
            teacher: { select: { id: true, fullName: true, email: true, nip: true } },
          },
        },
        _count: { select: { courses: true } },
      },
      orderBy: { name: 'asc' },
    });
    return c.json({ data: subjects });
  });

  router.post('/subjects', zValidator('json', subjectSchema), async (c) => {
    const actor = c.get('user');
    const body = c.req.valid('json');
    const created = await prisma.subject.create({
      data: body,
      include: { major: true, subjectTeachers: { include: { teacher: true } } },
    });
    await recordAuditLog(prisma, {
      actorId: actor.id,
      actorRole: actor.role,
      action: 'SUBJECT_CREATED',
      entityType: 'subject',
      entityId: created.id,
      ipAddress: c.get('ipAddress'),
    });
    return c.json({ data: created }, 201);
  });

  router.patch('/subjects/:id', zValidator('json', subjectSchema.partial()), async (c) => {
    const id = c.req.param('id');
    const updated = await prisma.subject.update({ where: { id }, data: c.req.valid('json') });
    return c.json({ data: updated });
  });

  router.post('/subjects/:id/teachers', zValidator('json', teacherPoolSchema), async (c) => {
    const actor = c.get('user');
    const subjectId = c.req.param('id');
    const { teacherId } = c.req.valid('json');

    const [subject, teacher] = await Promise.all([
      prisma.subject.findUnique({ where: { id: subjectId } }),
      prisma.profile.findUnique({ where: { id: teacherId } }),
    ]);

    if (!subject) throw new NotFoundError('Subject tidak ditemukan');
    if (!teacher || teacher.role !== 'TEACHER') {
      throw new BadRequestError('Hanya pengguna dengan role TEACHER yang dapat masuk ke teacher pool');
    }

    const entry = await prisma.subjectTeacher.create({
      data: { subjectId, teacherId },
      include: { teacher: { select: { id: true, fullName: true, email: true, nip: true } } },
    });

    await recordAuditLog(prisma, {
      actorId: actor.id,
      actorRole: actor.role,
      action: 'SUBJECT_TEACHER_ADDED',
      entityType: 'subject_teacher',
      entityId: entry.id,
      metadata: { subjectId, teacherId },
      ipAddress: c.get('ipAddress'),
    });

    return c.json({ data: entry }, 201);
  });

  router.delete('/subjects/:id/teachers/:teacherId', async (c) => {
    const actor = c.get('user');
    const subjectId = c.req.param('id');
    const teacherId = c.req.param('teacherId');

    const activeCourse = await prisma.course.findFirst({
      where: { subjectId, teacherId },
      select: { id: true, title: true },
    });
    if (activeCourse) {
      throw new ConflictError(
        `Guru masih mengampu Course "${activeCourse.title}". Pindahkan guru pengampu Course terlebih dahulu.`,
      );
    }

    await prisma.subjectTeacher.delete({
      where: { subjectId_teacherId: { subjectId, teacherId } },
    });

    await recordAuditLog(prisma, {
      actorId: actor.id,
      actorRole: actor.role,
      action: 'SUBJECT_TEACHER_REMOVED',
      entityType: 'subject_teacher',
      metadata: { subjectId, teacherId },
      ipAddress: c.get('ipAddress'),
    });

    return c.json({ data: { deleted: true } });
  });

  // Courses & Teacher Assignment
  router.get('/courses', async (c) => {
    const courses = await prisma.course.findMany({
      include: {
        subject: { select: { id: true, code: true, name: true } },
        teacher: { select: { id: true, fullName: true, email: true, nip: true } },
        class: { select: { id: true, name: true, gradeLevel: true } },
        major: { select: { id: true, code: true, name: true } },
        academicYear: { select: { id: true, name: true } },
        semester: { select: { id: true, name: true } },
        _count: { select: { studentAccesses: true, materials: true, assignments: true, exams: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
    return c.json({ data: courses });
  });

  router.post('/courses', zValidator('json', courseSchema), async (c) => {
    const actor = c.get('user');
    const body = c.req.valid('json');

    const [poolMember, schoolClass, semester] = await Promise.all([
      prisma.subjectTeacher.findUnique({
        where: { subjectId_teacherId: { subjectId: body.subjectId, teacherId: body.teacherId } },
      }),
      prisma.schoolClass.findUnique({ where: { id: body.classId } }),
      prisma.semester.findUnique({ where: { id: body.semesterId } }),
    ]);

    if (!poolMember) {
      throw new BadRequestError(
        'Guru pengampu Course wajib terdaftar pada teacher pool Subject terkait',
        'TEACHER_NOT_IN_SUBJECT_POOL',
      );
    }
    if (!schoolClass) throw new BadRequestError('Kelas tidak ditemukan');
    if (!semester || semester.academicYearId !== body.academicYearId) {
      throw new BadRequestError('Semester tidak sesuai dengan Tahun Ajaran');
    }

    const created = await prisma.$transaction(async (tx) => {
      const course = await tx.course.create({
        data: {
          title: body.title,
          description: body.description ?? null,
          subjectId: body.subjectId,
          teacherId: body.teacherId,
          classId: body.classId,
          majorId: schoolClass.majorId,
          academicYearId: body.academicYearId,
          semesterId: body.semesterId,
          kkm: body.kkm,
          isPublished: body.isPublished,
        },
        include: {
          subject: true,
          teacher: { select: { id: true, fullName: true, email: true } },
          class: true,
          major: true,
          academicYear: true,
          semester: true,
        },
      });
      await recordAuditLog(tx, {
        actorId: actor.id,
        actorRole: actor.role,
        action: 'COURSE_CREATED',
        entityType: 'course',
        entityId: course.id,
        metadata: { subjectId: body.subjectId, teacherId: body.teacherId, classId: body.classId },
        ipAddress: c.get('ipAddress'),
      });
      return course;
    });

    return c.json({ data: created }, 201);
  });

  router.patch('/courses/:id', zValidator('json', courseSchema.partial()), async (c) => {
    const actor = c.get('user');
    const id = c.req.param('id');
    const body = c.req.valid('json');

    const existing = await prisma.course.findUnique({ where: { id } });
    if (!existing) throw new NotFoundError('Course tidak ditemukan');

    const nextSubjectId = body.subjectId ?? existing.subjectId;
    const nextTeacherId = body.teacherId ?? existing.teacherId;

    const poolMember = await prisma.subjectTeacher.findUnique({
      where: { subjectId_teacherId: { subjectId: nextSubjectId, teacherId: nextTeacherId } },
    });
    if (!poolMember) {
      throw new BadRequestError(
        'Guru pengampu Course wajib terdaftar pada teacher pool Subject terkait',
        'TEACHER_NOT_IN_SUBJECT_POOL',
      );
    }

    let nextMajorId = existing.majorId;
    if (body.classId) {
      const cls = await prisma.schoolClass.findUnique({ where: { id: body.classId } });
      if (!cls) throw new BadRequestError('Kelas tidak ditemukan');
      nextMajorId = cls.majorId;
    }

    const updated = await prisma.course.update({
      where: { id },
      data: {
        ...body,
        majorId: nextMajorId,
      },
      include: {
        subject: true,
        teacher: { select: { id: true, fullName: true, email: true } },
        class: true,
        major: true,
      },
    });

    await recordAuditLog(prisma, {
      actorId: actor.id,
      actorRole: actor.role,
      action: 'COURSE_UPDATED',
      entityType: 'course',
      entityId: id,
      ipAddress: c.get('ipAddress'),
    });

    return c.json({ data: updated });
  });

  router.get('/monitoring', async (c) => {
    const [courses, accessLogs] = await Promise.all([
      prisma.course.findMany({
        include: {
          subject: { select: { code: true, name: true } },
          teacher: { select: { fullName: true } },
          class: { select: { name: true } },
          _count: {
            select: {
              studentAccesses: { where: { status: 'ACTIVE' } },
              materials: { where: { status: 'PUBLISHED' } },
              assignments: { where: { status: 'PUBLISHED' } },
              exams: { where: { status: 'PUBLISHED' } },
            },
          },
        },
        orderBy: { title: 'asc' },
      }),
      prisma.courseAccessLog.findMany({
        orderBy: { occurredAt: 'desc' },
        take: 25,
        include: {
          student: { select: { id: true, fullName: true, nis: true } },
          course: { select: { id: true, title: true } },
        },
      }),
    ]);

    return c.json({ data: { courses, accessLogs } });
  });

  router.get('/reports', async (c) => {
    const grades = await prisma.grade.findMany({
      include: {
        course: {
          select: {
            id: true,
            title: true,
            kkm: true,
            subject: { select: { name: true } },
            class: { select: { name: true } },
            major: { select: { code: true, name: true } },
          },
        },
        student: { select: { id: true, fullName: true, nis: true } },
      },
      orderBy: { updatedAt: 'desc' },
    });
    return c.json({ data: grades });
  });

  router.get('/settings', async (c) => {
    const settings = await prisma.systemSetting.findMany();
    const map = Object.fromEntries(settings.map((s) => [s.key, s.value]));
    return c.json({ data: map });
  });

  router.patch('/settings', zValidator('json', updateSettingsSchema), async (c) => {
    const actor = c.get('user');
    const body = c.req.valid('json');
    const entries = Object.entries(body).filter(([, v]) => v !== undefined);

    await prisma.$transaction(async (tx) => {
      for (const [key, value] of entries) {
        await tx.systemSetting.upsert({
          where: { key },
          update: { value: value as Prisma.InputJsonValue, updatedById: actor.id },
          create: { key, value: value as Prisma.InputJsonValue, updatedById: actor.id },
        });
      }
      await recordAuditLog(tx, {
        actorId: actor.id,
        actorRole: actor.role,
        action: 'SYSTEM_SETTINGS_UPDATED',
        entityType: 'system_setting',
        metadata: body,
        ipAddress: c.get('ipAddress'),
      });
    });

    const settings = await prisma.systemSetting.findMany();
    return c.json({ data: Object.fromEntries(settings.map((s) => [s.key, s.value])) });
  });

  router.get('/audit-logs', async (c) => {
    const logs = await prisma.auditLog.findMany({
      orderBy: { createdAt: 'desc' },
      take: 100,
      include: { actor: { select: { id: true, fullName: true, email: true, role: true } } },
    });
    return c.json({ data: logs });
  });

  return router;
}
