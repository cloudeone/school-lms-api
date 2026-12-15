import { describe, expect, it } from 'vitest';
import {
  calculateAverage,
  computeSubmissionStatus,
  gradeObjectiveAttempt,
  isCourseEligibleForStudent,
  sanitizeFileName,
  validateUploadPolicy,
} from '../src/lib/domain.js';

describe('Domain business rules', () => {
  it('computes submission status against deadline and allowLate', () => {
    const dueAt = new Date('2026-12-20T10:00:00Z');
    const before = new Date('2026-12-20T09:00:00Z');
    const after = new Date('2026-12-20T10:30:00Z');

    expect(computeSubmissionStatus(dueAt, before, false)).toBe('SUBMITTED');
    expect(computeSubmissionStatus(dueAt, after, true)).toBe('LATE');
    expect(() => computeSubmissionStatus(dueAt, after, false)).toThrowError(
      'Batas waktu pengumpulan tugas telah berakhir',
    );
  });

  it('auto-grades objective exam attempts accurately', () => {
    const result = gradeObjectiveAttempt(
      [
        {
          id: 'q1',
          points: 20,
          options: [
            { id: 'o1', isCorrect: false },
            { id: 'o2', isCorrect: true },
          ],
        },
        {
          id: 'q2',
          points: 30,
          options: [
            { id: 'o3', isCorrect: true },
            { id: 'o4', isCorrect: false },
          ],
        },
      ],
      [
        { questionId: 'q1', selectedOptionId: 'o2' },
        { questionId: 'q2', selectedOptionId: 'o4' },
      ],
    );

    expect(result.rawScore).toBe(20);
    expect(result.maxScore).toBe(50);
    expect(result.percentageScore).toBe(40);
    expect(result.gradedAnswers[0]?.isCorrect).toBe(true);
    expect(result.gradedAnswers[1]?.isCorrect).toBe(false);
  });

  it('calculates separate averages cleanly', () => {
    expect(calculateAverage([])).toBeNull();
    expect(calculateAverage([80, 90, 85])).toBe(85);
  });

  it('checks student course eligibility by published flag, classId, and majorId', () => {
    const course = { classId: 'c1', majorId: 'm1', isPublished: true };
    expect(
      isCourseEligibleForStudent(course, { role: 'STUDENT', classId: 'c1', majorId: 'm1' }),
    ).toBe(true);
    expect(
      isCourseEligibleForStudent(course, { role: 'STUDENT', classId: 'c2', majorId: 'm1' }),
    ).toBe(false);
    expect(
      isCourseEligibleForStudent(course, { role: 'TEACHER', classId: 'c1', majorId: 'm1' }),
    ).toBe(false);
  });

  it('validates upload bucket, mime type, size, and filename sanitization', () => {
    expect(validateUploadPolicy('learning-materials', 'application/pdf', 1024)).toBe(
      'learning-materials',
    );
    expect(() => validateUploadPolicy('profile-images', 'application/pdf', 1024)).toThrowError();
    expect(() => validateUploadPolicy('profile-images', 'image/png', 5 * 1024 * 1024)).toThrowError();
    expect(sanitizeFileName('Modul Bab 1 (Final)!.pdf')).toBe('Modul-Bab-1-Final-.pdf');
  });
});
