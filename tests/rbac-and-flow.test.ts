import { describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { createApp } from '../src/app.js';
import { Logger } from '../src/lib/logger.js';

const IDS = {
  admin: '00000000-0000-0000-0000-000000000001',
  teacher1: '00000000-0000-0000-0000-000000000002',
  teacher2: '00000000-0000-0000-0000-000000000003',
  student: '00000000-0000-0000-0000-000000000004',
  class1: '00000000-0000-0000-0000-000000000010',
  major1: '00000000-0000-0000-0000-000000000020',
  year1: '00000000-0000-0000-0000-000000000030',
  sem1: '00000000-0000-0000-0000-000000000040',
  subject1: '00000000-0000-0000-0000-000000000050',
  course1: '00000000-0000-0000-0000-000000000060',
};

const profiles = new Map([
  [
    IDS.admin,
    {
      id: IDS.admin,
      email: 'admin@smk.sch.id',
      fullName: 'Admin Sekolah',
      role: 'ADMIN',
      status: 'ACTIVE',
      nis: null,
      nip: 'ADM01',
      phone: null,
      avatarPath: null,
      classId: null,
      majorId: null,
    },
  ],
  [
    IDS.teacher1,
    {
      id: IDS.teacher1,
      email: 'budi@smk.sch.id',
      fullName: 'Budi Santoso, S.Kom.',
      role: 'TEACHER',
      status: 'ACTIVE',
      nis: null,
      nip: '19870101',
      phone: null,
      avatarPath: null,
      classId: null,
      majorId: null,
    },
  ],
  [
    IDS.teacher2,
    {
      id: IDS.teacher2,
      email: 'siti@smk.sch.id',
      fullName: 'Siti Aminah, S.Pd.',
      role: 'TEACHER',
      status: 'ACTIVE',
      nis: null,
      nip: '19880202',
      phone: null,
      avatarPath: null,
      classId: null,
      majorId: null,
    },
  ],
  [
    IDS.student,
    {
      id: IDS.student,
      email: 'akhwan@smk.sch.id',
      fullName: 'Akhwan Dalil Saban',
      role: 'STUDENT',
      status: 'ACTIVE',
      nis: '2025001',
      nip: null,
      phone: null,
      avatarPath: null,
      classId: IDS.class1,
      majorId: IDS.major1,
    },
  ],
]);

function buildMockPrisma() {
  let studentAccessRecord: null | {
    id: string;
    studentId: string;
    courseId: string;
    status: 'ACTIVE';
    accessedAt: Date;
    lastAccessedAt: Date;
    accessCount: number;
  } = null;

  const courseObj = {
    id: IDS.course1,
    title: 'Pemrograman Web - XI RPL 1',
    description: 'Belajar Next.js dan API',
    subjectId: IDS.subject1,
    teacherId: IDS.teacher1,
    classId: IDS.class1,
    majorId: IDS.major1,
    academicYearId: IDS.year1,
    semesterId: IDS.sem1,
    kkm: 75,
    isPublished: true,
    subject: { id: IDS.subject1, code: 'PW-XI', name: 'Pemrograman Web' },
    teacher: { id: IDS.teacher1, fullName: 'Budi Santoso, S.Kom.', email: 'budi@smk.sch.id' },
    class: { id: IDS.class1, name: 'XI RPL 1', gradeLevel: 11 },
    major: { id: IDS.major1, code: 'RPL', name: 'Rekayasa Perangkat Lunak' },
    academicYear: { id: IDS.year1, name: '2026/2027' },
    semester: { id: IDS.sem1, name: 'GANJIL' },
  };

  const txMock = {
    studentCourseAccess: {
      findUnique: vi.fn(async () => studentAccessRecord),
      create: vi.fn(async () => {
        studentAccessRecord = {
          id: 'access-1',
          studentId: IDS.student,
          courseId: IDS.course1,
          status: 'ACTIVE',
          accessedAt: new Date(),
          lastAccessedAt: new Date(),
          accessCount: 1,
        };
        return studentAccessRecord;
      }),
      update: vi.fn(async () => {
        if (studentAccessRecord) {
          studentAccessRecord.accessCount += 1;
        }
        return studentAccessRecord;
      }),
    },
    courseAccessLog: {
      create: vi.fn(async () => ({ id: 'log-1' })),
    },
    auditLog: {
      create: vi.fn(async () => ({ id: 'audit-1' })),
    },
  };

  const prisma = {
    $queryRaw: vi.fn(async () => [{ '?column?': 1 }]),
    $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(txMock)),
    profile: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => profiles.get(where.id) ?? null),
    },
    subjectTeacher: {
      findUnique: vi.fn(async ({ where }: { where: { subjectId_teacherId: { teacherId: string } } }) =>
        where.subjectId_teacherId.teacherId === IDS.teacher1 ? { id: 'pool-1' } : null,
      ),
    },
    schoolClass: {
      findUnique: vi.fn(async () => ({ id: IDS.class1, majorId: IDS.major1 })),
    },
    semester: {
      findUnique: vi.fn(async () => ({ id: IDS.sem1, academicYearId: IDS.year1 })),
    },
    course: {
      findUnique: vi.fn(async () => courseObj),
    },
    studentCourseAccess: {
      findUnique: vi.fn(async () =>
        studentAccessRecord ? { ...studentAccessRecord, course: courseObj } : null,
      ),
      findMany: vi.fn(async () =>
        studentAccessRecord
          ? [
              {
                ...studentAccessRecord,
                course: {
                  ...courseObj,
                  grades: [{ assignmentAverage: 88.5, examAverage: 82.0, kkmSnapshot: 75 }],
                },
              },
            ]
          : [],
      ),
    },
    learningMaterial: { findMany: vi.fn(async () => []) },
    materialProgress: { findMany: vi.fn(async () => []) },
    assignment: { findMany: vi.fn(async () => []) },
    exam: { findMany: vi.fn(async () => []) },
    grade: { findUnique: vi.fn(async () => null) },
  } as unknown as PrismaClient;

  return prisma;
}

describe('RBAC & Critical Business Flows', () => {
  const prisma = buildMockPrisma();
  const app = createApp({
    env: {
      NODE_ENV: 'test',
      PORT: 4000,
      LOG_LEVEL: 'error',
      CORS_ORIGINS: 'http://localhost:3000',
    },
    prisma,
    supabase: null,
    logger: new Logger('error'),
    tokenVerifier: async (token: string) => {
      if (token === 'admin-token') return { id: IDS.admin };
      if (token === 'teacher1-token') return { id: IDS.teacher1 };
      if (token === 'teacher2-token') return { id: IDS.teacher2 };
      if (token === 'student-token') return { id: IDS.student };
      return null;
    },
  });

  it('rejects unauthenticated access to protected routes', async () => {
    const res = await app.request('/api/v1/auth/me');
    expect(res.status).toBe(401);
  });

  it('prevents student from accessing admin or teacher routes', async () => {
    const adminRes = await app.request('/api/v1/admin/users', {
      headers: { Authorization: 'Bearer student-token' },
    });
    expect(adminRes.status).toBe(403);

    const teacherRes = await app.request('/api/v1/teacher/dashboard', {
      headers: { Authorization: 'Bearer student-token' },
    });
    expect(teacherRes.status).toBe(403);
  });

  it('prevents teacher from accessing a course assigned to another teacher', async () => {
    const res = await app.request(`/api/v1/teacher/courses/${IDS.course1}`, {
      headers: { Authorization: 'Bearer teacher2-token' },
    });
    expect(res.status).toBe(403);
  });

  it('blocks assigning a teacher who is not in the subject teacher pool', async () => {
    const res = await app.request('/api/v1/admin/courses', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer admin-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        title: 'Pemrograman Web - XI RPL 1',
        subjectId: IDS.subject1,
        teacherId: IDS.teacher2,
        classId: IDS.class1,
        academicYearId: IDS.year1,
        semesterId: IDS.sem1,
      }),
    });

    expect(res.status).toBe(400);
    const json = (await res.json()) as { error: { code: string } };
    expect(json.error.code).toBe('TEACHER_NOT_IN_SUBJECT_POOL');
  });

  it('enforces explicit Access Course before opening Course Workspace and returns separated grade averages', async () => {
    const blockedWorkspace = await app.request(`/api/v1/student/courses/${IDS.course1}/workspace`, {
      headers: { Authorization: 'Bearer student-token' },
    });
    expect(blockedWorkspace.status).toBe(403);

    const enrollRes = await app.request(`/api/v1/student/courses/${IDS.course1}/access`, {
      method: 'POST',
      headers: { Authorization: 'Bearer student-token' },
    });
    expect(enrollRes.status).toBe(201);

    const openWorkspace = await app.request(`/api/v1/student/courses/${IDS.course1}/workspace`, {
      headers: { Authorization: 'Bearer student-token' },
    });
    expect(openWorkspace.status).toBe(200);

    const gradesRes = await app.request('/api/v1/student/grades', {
      headers: { Authorization: 'Bearer student-token' },
    });
    expect(gradesRes.status).toBe(200);
    const gradesJson = (await gradesRes.json()) as {
      data: Array<{ assignmentAverage: number; examAverage: number; kkm: number }>;
    };
    expect(gradesJson.data[0]?.assignmentAverage).toBe(88.5);
    expect(gradesJson.data[0]?.examAverage).toBe(82);
    expect(gradesJson.data[0]?.kkm).toBe(75);
  });
});
