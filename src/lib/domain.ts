import { BadRequestError } from './errors.js';

export const ALLOWED_BUCKETS = {
  'profile-images': {
    maxBytes: 2 * 1024 * 1024,
    mimeTypes: ['image/png', 'image/jpeg', 'image/webp'],
  },
  'learning-materials': {
    maxBytes: 15 * 1024 * 1024,
    mimeTypes: [
      'application/pdf',
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'image/png',
      'image/jpeg',
      'application/zip',
    ],
  },
  'assignment-attachments': {
    maxBytes: 15 * 1024 * 1024,
    mimeTypes: [
      'application/pdf',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/zip',
      'image/png',
      'image/jpeg',
    ],
  },
  'submission-attachments': {
    maxBytes: 15 * 1024 * 1024,
    mimeTypes: [
      'application/pdf',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/zip',
      'image/png',
      'image/jpeg',
    ],
  },
} as const;

export type StorageBucket = keyof typeof ALLOWED_BUCKETS;

export function validateUploadPolicy(bucket: string, mimeType: string, fileSize: number): StorageBucket {
  if (!(bucket in ALLOWED_BUCKETS)) {
    throw new BadRequestError('Bucket penyimpanan tidak valid', 'INVALID_BUCKET');
  }
  const policy = ALLOWED_BUCKETS[bucket as StorageBucket];
  if (fileSize <= 0 || fileSize > policy.maxBytes) {
    throw new BadRequestError(
      `Ukuran file melebihi batas maksimal (${Math.round(policy.maxBytes / (1024 * 1024))} MB)`,
      'FILE_TOO_LARGE',
    );
  }
  if (!(policy.mimeTypes as readonly string[]).includes(mimeType)) {
    throw new BadRequestError('Tipe file tidak diizinkan untuk bucket ini', 'INVALID_MIME_TYPE');
  }
  return bucket as StorageBucket;
}

export function sanitizeFileName(fileName: string): string {
  return fileName
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .slice(0, 120);
}

export function computeSubmissionStatus(
  dueAt: Date,
  now: Date,
  allowLate: boolean,
): 'SUBMITTED' | 'LATE' {
  if (now.getTime() <= dueAt.getTime()) {
    return 'SUBMITTED';
  }
  if (allowLate) {
    return 'LATE';
  }
  throw new BadRequestError('Batas waktu pengumpulan tugas telah berakhir', 'DEADLINE_PASSED');
}

export interface GradeableQuestion {
  id: string;
  points: number;
  options: Array<{ id: string; isCorrect: boolean }>;
}

export interface AnswerSelection {
  questionId: string;
  selectedOptionId: string | null;
}

export interface ObjectiveGradingResult {
  rawScore: number;
  maxScore: number;
  percentageScore: number;
  gradedAnswers: Array<{
    questionId: string;
    selectedOptionId: string | null;
    isCorrect: boolean;
    pointsEarned: number;
  }>;
}

export function gradeObjectiveAttempt(
  questions: GradeableQuestion[],
  answers: AnswerSelection[],
): ObjectiveGradingResult {
  const answerMap = new Map(answers.map((a) => [a.questionId, a.selectedOptionId]));
  let rawScore = 0;
  let maxScore = 0;

  const gradedAnswers = questions.map((question) => {
    maxScore += question.points;
    const selectedOptionId = answerMap.get(question.id) ?? null;
    const correctOption = question.options.find((opt) => opt.isCorrect);
    const isCorrect = Boolean(selectedOptionId && correctOption && selectedOptionId === correctOption.id);
    const pointsEarned = isCorrect ? question.points : 0;
    rawScore += pointsEarned;

    return {
      questionId: question.id,
      selectedOptionId,
      isCorrect,
      pointsEarned,
    };
  });

  const percentageScore =
    maxScore > 0 ? Number(((rawScore / maxScore) * 100).toFixed(2)) : 0;

  return {
    rawScore: Number(rawScore.toFixed(2)),
    maxScore: Number(maxScore.toFixed(2)),
    percentageScore,
    gradedAnswers,
  };
}

export function calculateAverage(values: number[]): number | null {
  if (values.length === 0) return null;
  const total = values.reduce((sum, v) => sum + v, 0);
  return Number((total / values.length).toFixed(2));
}

export function isCourseEligibleForStudent(
  course: { classId: string; majorId: string; isPublished: boolean },
  student: { role: string; classId: string | null; majorId: string | null },
): boolean {
  if (!course.isPublished) return false;
  if (student.role !== 'STUDENT') return false;
  if (!student.classId || !student.majorId) return false;
  return course.classId === student.classId && course.majorId === student.majorId;
}
