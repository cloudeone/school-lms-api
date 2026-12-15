import type { Prisma, PrismaClient } from '@prisma/client';
import { calculateAverage } from './domain.js';

export async function recomputeStudentCourseGrade(
  db: PrismaClient | Prisma.TransactionClient,
  courseId: string,
  studentId: string,
): Promise<void> {
  const course = await db.course.findUnique({
    where: { id: courseId },
    select: { kkm: true },
  });
  if (!course) return;

  const publishedSubmissions = await db.assignmentSubmission.findMany({
    where: {
      studentId,
      isGradePublished: true,
      score: { not: null },
      assignment: { courseId },
    },
    select: {
      score: true,
      assignment: { select: { maxScore: true } },
    },
  });

  const assignmentScores = publishedSubmissions.map((item) => {
    const raw = Number(item.score);
    const max = item.assignment.maxScore || 100;
    return Number(((raw / max) * 100).toFixed(2));
  });

  const publishedAttempts = await db.examAttempt.findMany({
    where: {
      studentId,
      status: { in: ['GRADED', 'TIMED_OUT'] },
      percentageScore: { not: null },
      exam: { courseId, isScorePublished: true },
    },
    select: { percentageScore: true },
  });

  const examScores = publishedAttempts.map((item) => Number(item.percentageScore));

  const assignmentAverage = calculateAverage(assignmentScores);
  const examAverage = calculateAverage(examScores);

  await db.grade.upsert({
    where: { courseId_studentId: { courseId, studentId } },
    update: {
      assignmentAverage,
      examAverage,
      kkmSnapshot: course.kkm,
    },
    create: {
      courseId,
      studentId,
      assignmentAverage,
      examAverage,
      kkmSnapshot: course.kkm,
    },
  });
}
