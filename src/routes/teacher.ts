import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { AssignmentStatus, ExamStatus, MaterialStatus, QuestionType, type PrismaClient } from '@prisma/client';
import { BadRequestError, ForbiddenError, NotFoundError } from '../lib/errors.js';
import { recordAuditLog } from '../lib/audit.js';
import { recomputeStudentCourseGrade } from '../lib/gradebook.js';
import { requireRole } from '../middleware/auth.js';
import type { AppContextEnv } from '../types/context.js';

const materialSchema = z.object({
  title: z.string().trim().min(2).max(160),
  description: z.string().trim().max(2000).nullable().optional(),
  content: z.string().max(30000).nullable().optional(),
  filePath: z.string().trim().max(400).nullable().optional(),
  fileName: z.string().trim().max(200).nullable().optional(),
  fileMimeType: z.string().trim().max(120).nullable().optional(),
  fileSize: z.number().int().nonnegative().nullable().optional(),
  orderIndex: z.number().int().min(0).default(0),
  status: z.nativeEnum(MaterialStatus).default('DRAFT'),
});

const assignmentSchema = z.object({
  title: z.string().trim().min(2).max(160),
  instructions: z.string().trim().min(3).max(10000),
  dueAt: z.coerce.date(),
  maxScore: z.number().int().min(1).max(1000).default(100),
  allowLate: z.boolean().default(false),
  status: z.nativeEnum(AssignmentStatus).default('DRAFT'),
});

const gradeSubmissionSchema = z.object({
  score: z.number().min(0).max(1000),
  feedback: z.string().trim().max(2000).nullable().optional(),
  isGradePublished: z.boolean().default(true),
});

const examSchema = z.object({
  title: z.string().trim().min(2).max(160),
  description: z.string().trim().max(2000).nullable().optional(),
  startAt: z.coerce.date(),
  endAt: z.coerce.date(),
  durationMinutes: z.number().int().min(5).max(360),
  status: z.nativeEnum(ExamStatus).default('DRAFT'),
  isScorePublished: z.boolean().default(false),
});

const questionSchema = z.object({
  questionText: z.string().trim().min(2).max(4000),
  questionType: z.nativeEnum(QuestionType).default('MULTIPLE_CHOICE'),
  points: z.number().int().min(1).max(100).default(10),
  orderIndex: z.number().int().min(0).default(0),
  options: z
    .array(
      z.object({
        label: z.string().trim().min(1).max(10),
        optionText: z.string().trim().min(1).max(1000),
        isCorrect: z.boolean(),
      }),
    )
    .min(2)
    .max(6),
});

async function assertTeacherOwnsCourse(prisma: PrismaClient, courseId: string, teacherId: string) {
  const course = await prisma.course.findUnique({
    where: { id: courseId },
    include: {
      subject: true,
      class: true,
      major: true,
      academicYear: true,
      semester: true,
    },
  });
  if (!course) throw new NotFoundError('Course tidak ditemukan');
  if (course.teacherId !== teacherId) {
    throw new ForbiddenError('Anda hanya dapat mengelola Course yang ditugaskan kepada Anda');
  }
  return course;
}

export function createTeacherRoutes(prisma: PrismaClient) {
  const router = new Hono<AppContextEnv>();
  router.use('*', requireRole('TEACHER'));

  router.get('/dashboard', async (c) => {
    const teacher = c.get('user');

    const [courses, pendingSubmissions, grades] = await Promise.all([
      prisma.course.findMany({
        where: { teacherId: teacher.id },
        include: {
          subject: { select: { id: true, code: true, name: true } },
          class: { select: { id: true, name: true } },
          _count: {
            select: {
              studentAccesses: { where: { status: 'ACTIVE' } },
              materials: true,
              assignments: true,
              exams: true,
            },
          },
        },
        orderBy: { createdAt: 'desc' },
      }),
      prisma.assignmentSubmission.findMany({
        where: {
          assignment: { course: { teacherId: teacher.id } },
          status: { in: ['SUBMITTED', 'LATE'] },
        },
        take: 10,
        orderBy: { submittedAt: 'desc' },
        include: {
          student: { select: { id: true, fullName: true, nis: true } },
          assignment: {
            select: {
              id: true,
              title: true,
              course: { select: { id: true, title: true } },
            },
          },
        },
      }),
      prisma.grade.findMany({
        where: { course: { teacherId: teacher.id } },
        select: { courseId: true, assignmentAverage: true, examAverage: true },
      }),
    ]);

    return c.json({
      data: {
        assignedCourseCount: courses.length,
        pendingGradingCount: pendingSubmissions.length,
        courses,
        recentSubmissions: pendingSubmissions,
        courseGradeStats: courses.map((course) => {
          const courseGrades = grades.filter((g) => g.courseId === course.id);
          const aVals = courseGrades
            .map((g) => g.assignmentAverage)
            .filter((v): v is NonNullable<typeof v> => v !== null)
            .map(Number);
          const eVals = courseGrades
            .map((g) => g.examAverage)
            .filter((v): v is NonNullable<typeof v> => v !== null)
            .map(Number);
          return {
            courseId: course.id,
            courseTitle: course.title,
            assignmentAvg: aVals.length
              ? Number((aVals.reduce((a, b) => a + b, 0) / aVals.length).toFixed(2))
              : null,
            examAvg: eVals.length
              ? Number((eVals.reduce((a, b) => a + b, 0) / eVals.length).toFixed(2))
              : null,
          };
        }),
      },
    });
  });

  router.get('/subjects', async (c) => {
    const teacher = c.get('user');
    const subjects = await prisma.subject.findMany({
      where: { isActive: true },
      include: {
        major: { select: { id: true, code: true, name: true } },
        subjectTeachers: { where: { teacherId: teacher.id }, select: { id: true } },
        _count: { select: { courses: true } },
      },
      orderBy: { name: 'asc' },
    });
    return c.json({
      data: subjects.map((s) => ({
        ...s,
        isInMyPool: s.subjectTeachers.length > 0,
      })),
    });
  });

  router.get('/courses', async (c) => {
    const teacher = c.get('user');
    const scope = c.req.query('scope');
    const courses = await prisma.course.findMany({
      where: scope === 'mine' ? { teacherId: teacher.id } : {},
      include: {
        subject: { select: { id: true, code: true, name: true } },
        teacher: { select: { id: true, fullName: true } },
        class: { select: { id: true, name: true, gradeLevel: true } },
        major: { select: { id: true, code: true, name: true } },
        academicYear: { select: { id: true, name: true } },
        semester: { select: { id: true, name: true } },
        _count: {
          select: {
            studentAccesses: { where: { status: 'ACTIVE' } },
            materials: true,
            assignments: true,
            exams: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
    return c.json({ data: courses });
  });

  router.get('/courses/:courseId', async (c) => {
    const teacher = c.get('user');
    const courseId = c.req.param('courseId');
    const course = await assertTeacherOwnsCourse(prisma, courseId, teacher.id);

    const [materials, assignments, exams, accesses] = await Promise.all([
      prisma.learningMaterial.findMany({
        where: { courseId },
        orderBy: [{ orderIndex: 'asc' }, { createdAt: 'desc' }],
      }),
      prisma.assignment.findMany({
        where: { courseId },
        include: { _count: { select: { submissions: true } } },
        orderBy: { dueAt: 'asc' },
      }),
      prisma.exam.findMany({
        where: { courseId },
        include: { _count: { select: { questions: true, attempts: true } } },
        orderBy: { startAt: 'asc' },
      }),
      prisma.studentCourseAccess.findMany({
        where: { courseId, status: 'ACTIVE' },
        include: {
          student: { select: { id: true, fullName: true, nis: true, email: true } },
        },
        orderBy: { accessedAt: 'desc' },
      }),
    ]);

    return c.json({
      data: {
        course,
        materials,
        assignments,
        exams,
        enrolledStudents: accesses,
      },
    });
  });

  // Materials
  router.post('/courses/:courseId/materials', zValidator('json', materialSchema), async (c) => {
    const teacher = c.get('user');
    const courseId = c.req.param('courseId');
    await assertTeacherOwnsCourse(prisma, courseId, teacher.id);
    const body = c.req.valid('json');

    const material = await prisma.learningMaterial.create({
      data: {
        ...body,
        courseId,
        createdById: teacher.id,
        publishedAt: body.status === 'PUBLISHED' ? new Date() : null,
      },
    });
    return c.json({ data: material }, 201);
  });

  router.patch(
    '/courses/:courseId/materials/:materialId',
    zValidator('json', materialSchema.partial()),
    async (c) => {
      const teacher = c.get('user');
      const courseId = c.req.param('courseId');
      const materialId = c.req.param('materialId');
      await assertTeacherOwnsCourse(prisma, courseId, teacher.id);
      const body = c.req.valid('json');

      const existing = await prisma.learningMaterial.findFirst({
        where: { id: materialId, courseId },
      });
      if (!existing) throw new NotFoundError('Materi tidak ditemukan');

      const updated = await prisma.learningMaterial.update({
        where: { id: materialId },
        data: {
          ...body,
          ...(body.status === 'PUBLISHED' && !existing.publishedAt
            ? { publishedAt: new Date() }
            : {}),
        },
      });
      return c.json({ data: updated });
    },
  );

  router.delete('/courses/:courseId/materials/:materialId', async (c) => {
    const teacher = c.get('user');
    const courseId = c.req.param('courseId');
    const materialId = c.req.param('materialId');
    await assertTeacherOwnsCourse(prisma, courseId, teacher.id);

    const existing = await prisma.learningMaterial.findFirst({
      where: { id: materialId, courseId },
    });
    if (!existing) throw new NotFoundError('Materi tidak ditemukan');

    await prisma.learningMaterial.delete({ where: { id: materialId } });
    return c.json({ data: { deleted: true } });
  });

  router.get('/courses/:courseId/progress', async (c) => {
    const teacher = c.get('user');
    const courseId = c.req.param('courseId');
    await assertTeacherOwnsCourse(prisma, courseId, teacher.id);

    const [totalPublishedMaterials, accesses, progress] = await Promise.all([
      prisma.learningMaterial.count({ where: { courseId, status: 'PUBLISHED' } }),
      prisma.studentCourseAccess.findMany({
        where: { courseId, status: 'ACTIVE' },
        include: { student: { select: { id: true, fullName: true, nis: true } } },
      }),
      prisma.materialProgress.findMany({
        where: { material: { courseId, status: 'PUBLISHED' } },
        select: { studentId: true, materialId: true, completedAt: true },
      }),
    ]);

    return c.json({
      data: accesses.map((access) => {
        const completedCount = progress.filter((p) => p.studentId === access.studentId).length;
        return {
          student: access.student,
          accessedAt: access.accessedAt,
          lastAccessedAt: access.lastAccessedAt,
          accessCount: access.accessCount,
          completedMaterials: completedCount,
          totalMaterials: totalPublishedMaterials,
        };
      }),
    });
  });

  // Assignments
  router.post('/courses/:courseId/assignments', zValidator('json', assignmentSchema), async (c) => {
    const teacher = c.get('user');
    const courseId = c.req.param('courseId');
    await assertTeacherOwnsCourse(prisma, courseId, teacher.id);
    const body = c.req.valid('json');

    const created = await prisma.assignment.create({
      data: {
        ...body,
        courseId,
        createdById: teacher.id,
      },
    });
    return c.json({ data: created }, 201);
  });

  router.patch(
    '/courses/:courseId/assignments/:assignmentId',
    zValidator('json', assignmentSchema.partial()),
    async (c) => {
      const teacher = c.get('user');
      const courseId = c.req.param('courseId');
      const assignmentId = c.req.param('assignmentId');
      await assertTeacherOwnsCourse(prisma, courseId, teacher.id);

      const existing = await prisma.assignment.findFirst({
        where: { id: assignmentId, courseId },
      });
      if (!existing) throw new NotFoundError('Tugas tidak ditemukan');

      const updated = await prisma.assignment.update({
        where: { id: assignmentId },
        data: c.req.valid('json'),
      });
      return c.json({ data: updated });
    },
  );

  router.delete('/courses/:courseId/assignments/:assignmentId', async (c) => {
    const teacher = c.get('user');
    const courseId = c.req.param('courseId');
    const assignmentId = c.req.param('assignmentId');
    await assertTeacherOwnsCourse(prisma, courseId, teacher.id);
    const existing = await prisma.assignment.findFirst({
      where: { id: assignmentId, courseId },
    });
    if (!existing) throw new NotFoundError('Tugas tidak ditemukan');
    await prisma.assignment.delete({ where: { id: assignmentId } });
    return c.json({ data: { deleted: true } });
  });

  router.get('/assignments/:assignmentId/submissions', async (c) => {
    const teacher = c.get('user');
    const assignmentId = c.req.param('assignmentId');
    const assignment = await prisma.assignment.findUnique({
      where: { id: assignmentId },
      include: { course: { select: { id: true, title: true, teacherId: true } } },
    });
    if (!assignment) throw new NotFoundError('Tugas tidak ditemukan');
    if (assignment.course.teacherId !== teacher.id) {
      throw new ForbiddenError('Anda bukan pengampu Course ini');
    }

    const submissions = await prisma.assignmentSubmission.findMany({
      where: { assignmentId },
      include: {
        student: { select: { id: true, fullName: true, nis: true, email: true } },
      },
      orderBy: { submittedAt: 'desc' },
    });
    return c.json({ data: { assignment, submissions } });
  });

  router.patch(
    '/submissions/:submissionId/grade',
    zValidator('json', gradeSubmissionSchema),
    async (c) => {
      const teacher = c.get('user');
      const submissionId = c.req.param('submissionId');
      const body = c.req.valid('json');

      const submission = await prisma.assignmentSubmission.findUnique({
        where: { id: submissionId },
        include: { assignment: { include: { course: true } } },
      });
      if (!submission) throw new NotFoundError('Pengumpulan tugas tidak ditemukan');
      if (submission.assignment.course.teacherId !== teacher.id) {
        throw new ForbiddenError('Anda bukan pengampu Course ini');
      }
      if (body.score > submission.assignment.maxScore) {
        throw new BadRequestError(
          `Nilai tidak boleh melebihi nilai maksimal (${submission.assignment.maxScore})`,
        );
      }

      const updated = await prisma.$transaction(async (tx) => {
        const res = await tx.assignmentSubmission.update({
          where: { id: submissionId },
          data: {
            score: body.score,
            feedback: body.feedback ?? null,
            isGradePublished: body.isGradePublished,
            status: 'GRADED',
            gradedAt: new Date(),
            gradedById: teacher.id,
          },
        });
        await recomputeStudentCourseGrade(
          tx,
          submission.assignment.courseId,
          submission.studentId,
        );
        await recordAuditLog(tx, {
          actorId: teacher.id,
          actorRole: teacher.role,
          action: 'ASSIGNMENT_GRADED',
          entityType: 'assignment_submission',
          entityId: submissionId,
          metadata: { score: body.score, isGradePublished: body.isGradePublished },
          ipAddress: c.get('ipAddress'),
        });
        return res;
      });

      return c.json({ data: updated });
    },
  );

  // Exams & Questions
  router.post('/courses/:courseId/exams', zValidator('json', examSchema), async (c) => {
    const teacher = c.get('user');
    const courseId = c.req.param('courseId');
    await assertTeacherOwnsCourse(prisma, courseId, teacher.id);
    const body = c.req.valid('json');

    if (body.endAt <= body.startAt) {
      throw new BadRequestError('Waktu selesai ujian harus setelah waktu mulai');
    }

    const created = await prisma.exam.create({
      data: {
        ...body,
        courseId,
        createdById: teacher.id,
      },
    });
    return c.json({ data: created }, 201);
  });

  router.get('/exams/:examId', async (c) => {
    const teacher = c.get('user');
    const examId = c.req.param('examId');
    const exam = await prisma.exam.findUnique({
      where: { id: examId },
      include: {
        course: true,
        questions: {
          orderBy: { orderIndex: 'asc' },
          include: { options: { orderBy: { label: 'asc' } } },
        },
        attempts: {
          include: { student: { select: { id: true, fullName: true, nis: true } } },
          orderBy: { startedAt: 'desc' },
        },
      },
    });
    if (!exam) throw new NotFoundError('Ujian tidak ditemukan');
    if (exam.course.teacherId !== teacher.id) {
      throw new ForbiddenError('Anda bukan pengampu Course ini');
    }
    return c.json({ data: exam });
  });

  router.patch('/courses/:courseId/exams/:examId', zValidator('json', examSchema.partial()), async (c) => {
    const teacher = c.get('user');
    const courseId = c.req.param('courseId');
    const examId = c.req.param('examId');
    await assertTeacherOwnsCourse(prisma, courseId, teacher.id);
    const existing = await prisma.exam.findFirst({ where: { id: examId, courseId } });
    if (!existing) throw new NotFoundError('Ujian tidak ditemukan');

    const updated = await prisma.exam.update({
      where: { id: examId },
      data: c.req.valid('json'),
    });
    return c.json({ data: updated });
  });

  router.post('/exams/:examId/questions', zValidator('json', questionSchema), async (c) => {
    const teacher = c.get('user');
    const examId = c.req.param('examId');
    const body = c.req.valid('json');

    const exam = await prisma.exam.findUnique({
      where: { id: examId },
      include: { course: { select: { teacherId: true } } },
    });
    if (!exam) throw new NotFoundError('Ujian tidak ditemukan');
    if (exam.course.teacherId !== teacher.id) {
      throw new ForbiddenError('Anda bukan pengampu Course ini');
    }
    const correctCount = body.options.filter((o) => o.isCorrect).length;
    if (correctCount !== 1) {
      throw new BadRequestError('Soal objektif harus memiliki tepat satu jawaban benar');
    }

    const question = await prisma.examQuestion.create({
      data: {
        examId,
        questionText: body.questionText,
        questionType: body.questionType,
        points: body.points,
        orderIndex: body.orderIndex,
        options: {
          create: body.options,
        },
      },
      include: { options: true },
    });

    return c.json({ data: question }, 201);
  });

  router.delete('/exams/:examId/questions/:questionId', async (c) => {
    const teacher = c.get('user');
    const examId = c.req.param('examId');
    const questionId = c.req.param('questionId');
    const exam = await prisma.exam.findUnique({
      where: { id: examId },
      include: { course: { select: { teacherId: true } } },
    });
    if (!exam) throw new NotFoundError('Ujian tidak ditemukan');
    if (exam.course.teacherId !== teacher.id) {
      throw new ForbiddenError('Anda bukan pengampu Course ini');
    }
    await prisma.examQuestion.delete({ where: { id: questionId } });
    return c.json({ data: { deleted: true } });
  });

  router.patch(
    '/exams/:examId/publish-scores',
    zValidator('json', z.object({ isScorePublished: z.boolean() })),
    async (c) => {
      const teacher = c.get('user');
      const examId = c.req.param('examId');
      const { isScorePublished } = c.req.valid('json');

      const exam = await prisma.exam.findUnique({
        where: { id: examId },
        include: { course: { select: { id: true, teacherId: true } } },
      });
      if (!exam) throw new NotFoundError('Ujian tidak ditemukan');
      if (exam.course.teacherId !== teacher.id) {
        throw new ForbiddenError('Anda bukan pengampu Course ini');
      }

      const updated = await prisma.$transaction(async (tx) => {
        const res = await tx.exam.update({
          where: { id: examId },
          data: { isScorePublished },
        });
        const attempts = await tx.examAttempt.findMany({
          where: { examId },
          select: { studentId: true },
        });
        for (const attempt of attempts) {
          await recomputeStudentCourseGrade(tx, exam.courseId, attempt.studentId);
        }
        return res;
      });

      return c.json({ data: updated });
    },
  );

  // Gradebook
  router.get('/courses/:courseId/gradebook', async (c) => {
    const teacher = c.get('user');
    const courseId = c.req.param('courseId');
    const course = await assertTeacherOwnsCourse(prisma, courseId, teacher.id);

    const accesses = await prisma.studentCourseAccess.findMany({
      where: { courseId, status: 'ACTIVE' },
      include: {
        student: {
          select: {
            id: true,
            fullName: true,
            nis: true,
            grades: { where: { courseId } },
          },
        },
      },
      orderBy: { student: { fullName: 'asc' } },
    });

    return c.json({
      data: {
        course: { id: course.id, title: course.title, kkm: course.kkm },
        rows: accesses.map((a) => {
          const grade = a.student.grades[0];
          const assignmentAverage =
            grade?.assignmentAverage !== null && grade?.assignmentAverage !== undefined
              ? Number(grade.assignmentAverage)
              : null;
          const examAverage =
            grade?.examAverage !== null && grade?.examAverage !== undefined
              ? Number(grade.examAverage)
              : null;

          return {
            studentId: a.student.id,
            fullName: a.student.fullName,
            nis: a.student.nis,
            assignmentAverage,
            examAverage,
            kkm: course.kkm,
            meetsAssignmentKkm: assignmentAverage !== null ? assignmentAverage >= course.kkm : null,
            meetsExamKkm: examAverage !== null ? examAverage >= course.kkm : null,
          };
        }),
      },
    });
  });

  return router;
}
