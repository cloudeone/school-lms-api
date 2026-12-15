import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import type { PrismaClient } from '@prisma/client';
import { BadRequestError, ForbiddenError, NotFoundError } from '../lib/errors.js';
import { recordAuditLog } from '../lib/audit.js';
import {
  computeSubmissionStatus,
  gradeObjectiveAttempt,
  isCourseEligibleForStudent,
} from '../lib/domain.js';
import { recomputeStudentCourseGrade } from '../lib/gradebook.js';
import { requireRole } from '../middleware/auth.js';
import type { AppContextEnv } from '../types/context.js';

const submitAssignmentSchema = z.object({
  answerText: z.string().trim().max(20000).nullable().optional(),
  attachmentPath: z.string().trim().max(400).nullable().optional(),
  attachmentName: z.string().trim().max(200).nullable().optional(),
  attachmentMimeType: z.string().trim().max(120).nullable().optional(),
  attachmentSize: z.number().int().nonnegative().nullable().optional(),
});

const saveAnswerSchema = z.object({
  questionId: z.string().uuid(),
  selectedOptionId: z.string().uuid().nullable(),
});

const submitExamSchema = z.object({
  answers: z
    .array(
      z.object({
        questionId: z.string().uuid(),
        selectedOptionId: z.string().uuid().nullable(),
      }),
    )
    .optional(),
});

async function assertStudentCourseAccess(
  prisma: PrismaClient,
  student: { id: string; classId: string | null; majorId: string | null },
  courseId: string,
) {
  const access = await prisma.studentCourseAccess.findUnique({
    where: { studentId_courseId: { studentId: student.id, courseId } },
    include: {
      course: {
        include: {
          subject: true,
          teacher: { select: { id: true, fullName: true, email: true } },
          class: true,
          major: true,
          academicYear: true,
          semester: true,
        },
      },
    },
  });

  if (!access || access.status !== 'ACTIVE') {
    throw new ForbiddenError(
      'Anda harus menekan Access Course terlebih dahulu untuk membuka workspace ini',
      'COURSE_ACCESS_REQUIRED',
    );
  }

  if (
    !access.course.isPublished ||
    access.course.classId !== student.classId ||
    access.course.majorId !== student.majorId
  ) {
    throw new ForbiddenError(
      'Course ini tidak lagi memenuhi kriteria kelas atau jurusan Anda',
      'COURSE_ELIGIBILITY_MISMATCH',
    );
  }

  return access;
}

export function createStudentRoutes(prisma: PrismaClient) {
  const router = new Hono<AppContextEnv>();
  router.use('*', requireRole('STUDENT'));

  router.get('/dashboard', async (c) => {
    const student = c.get('user');
    const now = new Date();

    const [
      myAccesses,
      eligibleSubjectCount,
      upcomingAssignments,
      upcomingExams,
      recentAnnouncements,
      recentLogs,
    ] = await Promise.all([
      prisma.studentCourseAccess.findMany({
        where: {
          studentId: student.id,
          status: 'ACTIVE',
          course: {
            isPublished: true,
            ...(student.classId && student.majorId
              ? { classId: student.classId, majorId: student.majorId }
              : {}),
          },
        },
        include: {
          course: {
            include: {
              subject: { select: { id: true, code: true, name: true } },
              teacher: { select: { id: true, fullName: true } },
              class: { select: { id: true, name: true } },
              _count: { select: { materials: { where: { status: 'PUBLISHED' } } } },
            },
          },
        },
        orderBy: { lastAccessedAt: 'desc' },
      }),
      student.classId && student.majorId
        ? prisma.subject.count({
            where: {
              isActive: true,
              courses: {
                some: {
                  isPublished: true,
                  classId: student.classId,
                  majorId: student.majorId,
                },
              },
            },
          })
        : Promise.resolve(0),
      prisma.assignment.findMany({
        where: {
          status: 'PUBLISHED',
          dueAt: { gte: now },
          course: {
            studentAccesses: { some: { studentId: student.id, status: 'ACTIVE' } },
          },
        },
        orderBy: { dueAt: 'asc' },
        take: 5,
        include: {
          course: { select: { id: true, title: true } },
          submissions: { where: { studentId: student.id }, select: { id: true, status: true } },
        },
      }),
      prisma.exam.findMany({
        where: {
          status: 'PUBLISHED',
          endAt: { gte: now },
          course: {
            studentAccesses: { some: { studentId: student.id, status: 'ACTIVE' } },
          },
        },
        orderBy: { startAt: 'asc' },
        take: 5,
        include: {
          course: { select: { id: true, title: true } },
          attempts: { where: { studentId: student.id }, select: { id: true, status: true } },
        },
      }),
      prisma.notification.findMany({
        where: {
          OR: [
            { recipientId: student.id },
            { recipientId: null, courseId: null, OR: [{ targetRole: null }, { targetRole: 'STUDENT' }] },
          ],
        },
        orderBy: { createdAt: 'desc' },
        take: 4,
        include: { sender: { select: { fullName: true } } },
      }),
      prisma.courseAccessLog.findMany({
        where: { studentId: student.id },
        orderBy: { occurredAt: 'desc' },
        take: 6,
        include: { course: { select: { id: true, title: true } } },
      }),
    ]);

    return c.json({
      data: {
        stats: {
          myCourseCount: myAccesses.length,
          availableSubjectCount: eligibleSubjectCount,
          upcomingAssignmentCount: upcomingAssignments.length,
          upcomingExamCount: upcomingExams.length,
        },
        myCoursesPreview: myAccesses.slice(0, 4).map((a) => ({
          accessId: a.id,
          accessedAt: a.accessedAt,
          lastAccessedAt: a.lastAccessedAt,
          course: a.course,
        })),
        upcomingAssignments,
        upcomingExams,
        recentAnnouncements,
        recentActivities: recentLogs,
      },
    });
  });

  // 1. Subject Catalog
  router.get('/subjects', async (c) => {
    const student = c.get('user');
    const search = c.req.query('q')?.trim();

    const subjects = await prisma.subject.findMany({
      where: {
        isActive: true,
        ...(search
          ? {
              OR: [
                { name: { contains: search, mode: 'insensitive' } },
                { code: { contains: search, mode: 'insensitive' } },
              ],
            }
          : {}),
      },
      include: {
        major: { select: { id: true, code: true, name: true } },
        courses: {
          where: {
            isPublished: true,
            ...(student.classId && student.majorId
              ? { classId: student.classId, majorId: student.majorId }
              : { id: '00000000-0000-0000-0000-000000000000' }),
          },
          include: {
            studentAccesses: { where: { studentId: student.id, status: 'ACTIVE' }, select: { id: true } },
          },
        },
      },
      orderBy: { name: 'asc' },
    });

    return c.json({
      data: subjects.map((s) => ({
        id: s.id,
        code: s.code,
        name: s.name,
        description: s.description,
        gradeLevel: s.gradeLevel,
        major: s.major,
        availableCourseCount: s.courses.length,
        accessedCourseCount: s.courses.filter((cr) => cr.studentAccesses.length > 0).length,
      })),
    });
  });

  // 2. Subject Detail + Available Courses (filtered by student's classId & majorId)
  router.get('/subjects/:subjectId', async (c) => {
    const student = c.get('user');
    const subjectId = c.req.param('subjectId');

    const subject = await prisma.subject.findUnique({
      where: { id: subjectId },
      include: {
        major: { select: { id: true, code: true, name: true } },
        subjectTeachers: {
          include: { teacher: { select: { id: true, fullName: true } } },
        },
      },
    });
    if (!subject) throw new NotFoundError('Subject tidak ditemukan');

    const availableCourses =
      student.classId && student.majorId
        ? await prisma.course.findMany({
            where: {
              subjectId,
              isPublished: true,
              classId: student.classId,
              majorId: student.majorId,
            },
            include: {
              teacher: { select: { id: true, fullName: true, email: true } },
              class: { select: { id: true, name: true, gradeLevel: true } },
              major: { select: { id: true, code: true, name: true } },
              academicYear: { select: { id: true, name: true } },
              semester: { select: { id: true, name: true } },
              studentAccesses: {
                where: { studentId: student.id },
                select: { id: true, status: true, accessedAt: true },
              },
              _count: {
                select: {
                  materials: { where: { status: 'PUBLISHED' } },
                  assignments: { where: { status: 'PUBLISHED' } },
                  exams: { where: { status: 'PUBLISHED' } },
                },
              },
            },
            orderBy: { title: 'asc' },
          })
        : [];

    return c.json({
      data: {
        subject,
        availableCourses: availableCourses.map((course) => {
          const access = course.studentAccesses[0];
          return {
            ...course,
            hasAccess: access?.status === 'ACTIVE',
            accessedAt: access?.accessedAt ?? null,
          };
        }),
      },
    });
  });

  // 3. Explicit Access Course
  router.post('/courses/:courseId/access', async (c) => {
    const student = c.get('user');
    const courseId = c.req.param('courseId');

    const course = await prisma.course.findUnique({
      where: { id: courseId },
      include: {
        subject: { select: { id: true, code: true, name: true } },
        class: { select: { id: true, name: true } },
      },
    });
    if (!course) throw new NotFoundError('Course tidak ditemukan');

    if (!isCourseEligibleForStudent(course, student)) {
      throw new ForbiddenError(
        'Course ini tidak tersedia untuk kelas dan jurusan Anda',
        'COURSE_NOT_ELIGIBLE',
      );
    }

    const access = await prisma.$transaction(async (tx) => {
      const existing = await tx.studentCourseAccess.findUnique({
        where: { studentId_courseId: { studentId: student.id, courseId } },
      });

      const saved = existing
        ? await tx.studentCourseAccess.update({
            where: { id: existing.id },
            data: {
              status: 'ACTIVE',
              lastAccessedAt: new Date(),
              accessCount: { increment: 1 },
            },
          })
        : await tx.studentCourseAccess.create({
            data: {
              studentId: student.id,
              courseId,
              status: 'ACTIVE',
            },
          });

      await tx.courseAccessLog.create({
        data: {
          studentId: student.id,
          courseId,
          action: existing ? 'OPENED_WORKSPACE' : 'ENROLLED',
          metadata: { courseTitle: course.title },
        },
      });

      await recordAuditLog(tx, {
        actorId: student.id,
        actorRole: student.role,
        action: existing ? 'STUDENT_REACCESSED_COURSE' : 'STUDENT_ENROLLED_COURSE',
        entityType: 'student_course_access',
        entityId: saved.id,
        metadata: { courseId },
        ipAddress: c.get('ipAddress'),
      });

      return saved;
    });

    return c.json({ data: { access, course } }, 201);
  });

  // 4. My Course (only explicitly accessed courses)
  router.get('/my-courses', async (c) => {
    const student = c.get('user');
    const accesses = await prisma.studentCourseAccess.findMany({
      where: {
        studentId: student.id,
        status: 'ACTIVE',
        course: {
          isPublished: true,
          ...(student.classId && student.majorId
            ? { classId: student.classId, majorId: student.majorId }
            : {}),
        },
      },
      include: {
        course: {
          include: {
            subject: { select: { id: true, code: true, name: true } },
            teacher: { select: { id: true, fullName: true } },
            class: { select: { id: true, name: true } },
            major: { select: { id: true, code: true, name: true } },
            semester: { select: { id: true, name: true } },
            academicYear: { select: { id: true, name: true } },
            _count: {
              select: {
                materials: { where: { status: 'PUBLISHED' } },
                assignments: { where: { status: 'PUBLISHED' } },
                exams: { where: { status: 'PUBLISHED' } },
              },
            },
          },
        },
      },
      orderBy: { lastAccessedAt: 'desc' },
    });

    return c.json({ data: accesses });
  });

  // 5. Course Workspace
  router.get('/courses/:courseId/workspace', async (c) => {
    const student = c.get('user');
    const courseId = c.req.param('courseId');
    const access = await assertStudentCourseAccess(prisma, student, courseId);

    await prisma.$transaction(async (tx) => {
      await tx.studentCourseAccess.update({
        where: { id: access.id },
        data: { lastAccessedAt: new Date(), accessCount: { increment: 1 } },
      });
      await tx.courseAccessLog.create({
        data: { studentId: student.id, courseId, action: 'OPENED_WORKSPACE' },
      });
    });

    const [materials, completedProgress, assignments, exams, grade] = await Promise.all([
      prisma.learningMaterial.findMany({
        where: { courseId, status: 'PUBLISHED' },
        orderBy: [{ orderIndex: 'asc' }, { createdAt: 'asc' }],
      }),
      prisma.materialProgress.findMany({
        where: { studentId: student.id, material: { courseId } },
        select: { materialId: true, completedAt: true },
      }),
      prisma.assignment.findMany({
        where: { courseId, status: 'PUBLISHED' },
        orderBy: { dueAt: 'asc' },
        include: {
          attachments: true,
          submissions: { where: { studentId: student.id } },
        },
      }),
      prisma.exam.findMany({
        where: { courseId, status: 'PUBLISHED' },
        orderBy: { startAt: 'asc' },
        include: {
          _count: { select: { questions: true } },
          attempts: { where: { studentId: student.id } },
        },
      }),
      prisma.grade.findUnique({
        where: { courseId_studentId: { courseId, studentId: student.id } },
      }),
    ]);

    const completedSet = new Set(completedProgress.map((p) => p.materialId));

    return c.json({
      data: {
        course: access.course,
        access: {
          accessedAt: access.accessedAt,
          lastAccessedAt: access.lastAccessedAt,
        },
        materials: materials.map((m) => ({
          ...m,
          isCompleted: completedSet.has(m.id),
        })),
        assignments: assignments.map((a) => {
          const sub = a.submissions[0] ?? null;
          return {
            ...a,
            submission: sub
              ? {
                  ...sub,
                  score: sub.isGradePublished ? sub.score : null,
                  feedback: sub.isGradePublished ? sub.feedback : null,
                }
              : null,
          };
        }),
        exams: exams.map((e) => {
          const attempt = e.attempts[0] ?? null;
          return {
            ...e,
            attempt: attempt
              ? {
                  ...attempt,
                  rawScore: e.isScorePublished ? attempt.rawScore : null,
                  percentageScore: e.isScorePublished ? attempt.percentageScore : null,
                }
              : null,
          };
        }),
        grade,
      },
    });
  });

  router.post('/materials/:materialId/complete', async (c) => {
    const student = c.get('user');
    const materialId = c.req.param('materialId');

    const material = await prisma.learningMaterial.findUnique({
      where: { id: materialId },
      select: { id: true, courseId: true, status: true },
    });
    if (!material || material.status !== 'PUBLISHED') {
      throw new NotFoundError('Materi tidak ditemukan');
    }
    await assertStudentCourseAccess(prisma, student, material.courseId);

    const progress = await prisma.materialProgress.upsert({
      where: { materialId_studentId: { materialId, studentId: student.id } },
      update: { completedAt: new Date() },
      create: { materialId, studentId: student.id },
    });

    return c.json({ data: progress });
  });

  // Assignments
  router.get('/assignments', async (c) => {
    const student = c.get('user');
    const assignments = await prisma.assignment.findMany({
      where: {
        status: 'PUBLISHED',
        course: {
          isPublished: true,
          studentAccesses: { some: { studentId: student.id, status: 'ACTIVE' } },
        },
      },
      include: {
        course: { select: { id: true, title: true, subject: { select: { name: true } } } },
        submissions: { where: { studentId: student.id } },
      },
      orderBy: { dueAt: 'asc' },
    });

    return c.json({
      data: assignments.map((a) => {
        const sub = a.submissions[0] ?? null;
        return {
          ...a,
          submission: sub
            ? {
                ...sub,
                score: sub.isGradePublished ? sub.score : null,
                feedback: sub.isGradePublished ? sub.feedback : null,
              }
            : null,
        };
      }),
    });
  });

  router.post(
    '/assignments/:assignmentId/submit',
    zValidator('json', submitAssignmentSchema),
    async (c) => {
      const student = c.get('user');
      const assignmentId = c.req.param('assignmentId');
      const body = c.req.valid('json');

      const assignment = await prisma.assignment.findUnique({
        where: { id: assignmentId },
        select: { id: true, courseId: true, dueAt: true, allowLate: true, status: true },
      });
      if (!assignment || assignment.status !== 'PUBLISHED') {
        throw new NotFoundError('Tugas tidak ditemukan atau belum dipublikasikan');
      }

      await assertStudentCourseAccess(prisma, student, assignment.courseId);

      if (!body.answerText && !body.attachmentPath) {
        throw new BadRequestError('Isi jawaban teks atau unggah lampiran terlebih dahulu');
      }

      const status = computeSubmissionStatus(assignment.dueAt, new Date(), assignment.allowLate);

      const submission = await prisma.assignmentSubmission.upsert({
        where: { assignmentId_studentId: { assignmentId, studentId: student.id } },
        update: {
          answerText: body.answerText ?? null,
          attachmentPath: body.attachmentPath ?? null,
          attachmentName: body.attachmentName ?? null,
          attachmentMimeType: body.attachmentMimeType ?? null,
          attachmentSize: body.attachmentSize ?? null,
          status,
          submittedAt: new Date(),
        },
        create: {
          assignmentId,
          studentId: student.id,
          answerText: body.answerText ?? null,
          attachmentPath: body.attachmentPath ?? null,
          attachmentName: body.attachmentName ?? null,
          attachmentMimeType: body.attachmentMimeType ?? null,
          attachmentSize: body.attachmentSize ?? null,
          status,
        },
      });

      return c.json({ data: submission }, 201);
    },
  );

  // Exams
  router.get('/exams', async (c) => {
    const student = c.get('user');
    const exams = await prisma.exam.findMany({
      where: {
        status: 'PUBLISHED',
        course: {
          isPublished: true,
          studentAccesses: { some: { studentId: student.id, status: 'ACTIVE' } },
        },
      },
      include: {
        course: { select: { id: true, title: true, subject: { select: { name: true } } } },
        _count: { select: { questions: true } },
        attempts: { where: { studentId: student.id } },
      },
      orderBy: { startAt: 'asc' },
    });

    return c.json({
      data: exams.map((e) => {
        const attempt = e.attempts[0] ?? null;
        return {
          ...e,
          attempt: attempt
            ? {
                ...attempt,
                rawScore: e.isScorePublished ? attempt.rawScore : null,
                percentageScore: e.isScorePublished ? attempt.percentageScore : null,
              }
            : null,
        };
      }),
    });
  });

  router.post('/exams/:examId/start', async (c) => {
    const student = c.get('user');
    const examId = c.req.param('examId');
    const now = new Date();

    const exam = await prisma.exam.findUnique({
      where: { id: examId },
      include: {
        questions: {
          orderBy: { orderIndex: 'asc' },
          include: {
            options: {
              orderBy: { label: 'asc' },
              select: { id: true, label: true, optionText: true },
            },
          },
        },
      },
    });
    if (!exam || exam.status !== 'PUBLISHED') {
      throw new NotFoundError('Ujian tidak ditemukan atau belum dibuka');
    }

    await assertStudentCourseAccess(prisma, student, exam.courseId);

    if (now < exam.startAt) {
      throw new BadRequestError('Jadwal ujian belum dimulai', 'EXAM_NOT_STARTED');
    }
    if (now > exam.endAt) {
      throw new BadRequestError('Jadwal ujian telah berakhir', 'EXAM_ENDED');
    }

    let attempt = await prisma.examAttempt.findUnique({
      where: { examId_studentId: { examId, studentId: student.id } },
      include: { answers: true },
    });

    if (attempt && attempt.status !== 'IN_PROGRESS') {
      throw new BadRequestError('Anda sudah menyelesaikan ujian ini', 'EXAM_ALREADY_SUBMITTED');
    }

    if (!attempt) {
      const durationEnd = new Date(now.getTime() + exam.durationMinutes * 60_000);
      const expiresAt = durationEnd < exam.endAt ? durationEnd : exam.endAt;
      attempt = await prisma.examAttempt.create({
        data: {
          examId,
          studentId: student.id,
          startedAt: now,
          expiresAt,
          status: 'IN_PROGRESS',
        },
        include: { answers: true },
      });
    }

    return c.json({
      data: {
        exam: {
          id: exam.id,
          title: exam.title,
          description: exam.description,
          durationMinutes: exam.durationMinutes,
          startAt: exam.startAt,
          endAt: exam.endAt,
        },
        attempt,
        questions: exam.questions,
      },
    });
  });

  router.post('/exams/:examId/answer', zValidator('json', saveAnswerSchema), async (c) => {
    const student = c.get('user');
    const examId = c.req.param('examId');
    const body = c.req.valid('json');
    const now = new Date();

    const attempt = await prisma.examAttempt.findUnique({
      where: { examId_studentId: { examId, studentId: student.id } },
    });
    if (!attempt || attempt.status !== 'IN_PROGRESS') {
      throw new BadRequestError('Sesi ujian tidak aktif');
    }
    if (now > attempt.expiresAt) {
      throw new BadRequestError('Waktu pengerjaan ujian telah habis', 'EXAM_TIME_EXPIRED');
    }

    const answer = await prisma.examAnswer.upsert({
      where: {
        attemptId_questionId: { attemptId: attempt.id, questionId: body.questionId },
      },
      update: { selectedOptionId: body.selectedOptionId },
      create: {
        attemptId: attempt.id,
        questionId: body.questionId,
        selectedOptionId: body.selectedOptionId,
      },
    });

    return c.json({ data: answer });
  });

  router.post('/exams/:examId/submit', zValidator('json', submitExamSchema), async (c) => {
    const student = c.get('user');
    const examId = c.req.param('examId');
    const body = c.req.valid('json');
    const now = new Date();

    const attempt = await prisma.examAttempt.findUnique({
      where: { examId_studentId: { examId, studentId: student.id } },
      include: { answers: true },
    });
    if (!attempt) throw new NotFoundError('Percobaan ujian tidak ditemukan');
    if (attempt.status !== 'IN_PROGRESS') {
      throw new BadRequestError('Ujian sudah pernah dikumpulkan');
    }

    const exam = await prisma.exam.findUnique({
      where: { id: examId },
      include: {
        questions: {
          include: { options: { select: { id: true, isCorrect: true } } },
        },
      },
    });
    if (!exam) throw new NotFoundError('Ujian tidak ditemukan');

    const mergedMap = new Map<string, string | null>(
      attempt.answers.map((a) => [a.questionId, a.selectedOptionId]),
    );
    for (const ans of body.answers ?? []) {
      mergedMap.set(ans.questionId, ans.selectedOptionId);
    }

    const grading = gradeObjectiveAttempt(
      exam.questions,
      Array.from(mergedMap.entries()).map(([questionId, selectedOptionId]) => ({
        questionId,
        selectedOptionId,
      })),
    );

    const finalStatus = now > attempt.expiresAt ? 'TIMED_OUT' : 'GRADED';

    const result = await prisma.$transaction(async (tx) => {
      for (const ga of grading.gradedAnswers) {
        await tx.examAnswer.upsert({
          where: {
            attemptId_questionId: { attemptId: attempt.id, questionId: ga.questionId },
          },
          update: {
            selectedOptionId: ga.selectedOptionId,
            isCorrect: ga.isCorrect,
            pointsEarned: ga.pointsEarned,
          },
          create: {
            attemptId: attempt.id,
            questionId: ga.questionId,
            selectedOptionId: ga.selectedOptionId,
            isCorrect: ga.isCorrect,
            pointsEarned: ga.pointsEarned,
          },
        });
      }

      const updatedAttempt = await tx.examAttempt.update({
        where: { id: attempt.id },
        data: {
          status: finalStatus,
          submittedAt: now,
          rawScore: grading.rawScore,
          maxScore: grading.maxScore,
          percentageScore: grading.percentageScore,
        },
      });

      await recomputeStudentCourseGrade(tx, exam.courseId, student.id);

      await recordAuditLog(tx, {
        actorId: student.id,
        actorRole: student.role,
        action: 'EXAM_SUBMITTED',
        entityType: 'exam_attempt',
        entityId: attempt.id,
        metadata: { examId, status: finalStatus },
        ipAddress: c.get('ipAddress'),
      });

      return updatedAttempt;
    });

    return c.json({
      data: {
        ...result,
        rawScore: exam.isScorePublished ? result.rawScore : null,
        percentageScore: exam.isScorePublished ? result.percentageScore : null,
        isScorePublished: exam.isScorePublished,
      },
    });
  });

  // Gradebook (Assignment Average & Exam Average separated!)
  router.get('/grades', async (c) => {
    const student = c.get('user');
    const accesses = await prisma.studentCourseAccess.findMany({
      where: { studentId: student.id, status: 'ACTIVE' },
      include: {
        course: {
          include: {
            subject: { select: { id: true, code: true, name: true } },
            teacher: { select: { id: true, fullName: true } },
            grades: { where: { studentId: student.id } },
          },
        },
      },
      orderBy: { course: { title: 'asc' } },
    });

    return c.json({
      data: accesses.map((a) => {
        const g = a.course.grades[0];
        const assignmentAverage =
          g?.assignmentAverage !== null && g?.assignmentAverage !== undefined
            ? Number(g.assignmentAverage)
            : null;
        const examAverage =
          g?.examAverage !== null && g?.examAverage !== undefined
            ? Number(g.examAverage)
            : null;
        return {
          courseId: a.course.id,
          courseTitle: a.course.title,
          subject: a.course.subject,
          teacher: a.course.teacher,
          kkm: a.course.kkm,
          assignmentAverage,
          examAverage,
          meetsAssignmentKkm: assignmentAverage !== null ? assignmentAverage >= a.course.kkm : null,
          meetsExamKkm: examAverage !== null ? examAverage >= a.course.kkm : null,
        };
      }),
    });
  });

  router.get('/calendar', async (c) => {
    const student = c.get('user');
    const [assignments, exams] = await Promise.all([
      prisma.assignment.findMany({
        where: {
          status: 'PUBLISHED',
          course: { studentAccesses: { some: { studentId: student.id, status: 'ACTIVE' } } },
        },
        select: {
          id: true,
          title: true,
          dueAt: true,
          course: { select: { id: true, title: true } },
        },
        orderBy: { dueAt: 'asc' },
      }),
      prisma.exam.findMany({
        where: {
          status: 'PUBLISHED',
          course: { studentAccesses: { some: { studentId: student.id, status: 'ACTIVE' } } },
        },
        select: {
          id: true,
          title: true,
          startAt: true,
          endAt: true,
          durationMinutes: true,
          course: { select: { id: true, title: true } },
        },
        orderBy: { startAt: 'asc' },
      }),
    ]);

    return c.json({ data: { assignments, exams } });
  });

  return router;
}
