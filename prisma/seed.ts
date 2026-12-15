import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

async function main() {
  const year = await prisma.academicYear.upsert({
    where: { name: '2026/2027' },
    update: { isActive: true },
    create: {
      name: '2026/2027',
      startDate: new Date('2026-07-13T00:00:00Z'),
      endDate: new Date('2027-06-30T23:59:59Z'),
      isActive: true,
    },
  });

  const semester = await prisma.semester.upsert({
    where: { academicYearId_name: { academicYearId: year.id, name: 'GANJIL' } },
    update: { isActive: true },
    create: {
      academicYearId: year.id,
      name: 'GANJIL',
      startDate: new Date('2026-07-13T00:00:00Z'),
      endDate: new Date('2026-12-20T23:59:59Z'),
      isActive: true,
    },
  });

  const rpl = await prisma.major.upsert({
    where: { code: 'RPL' },
    update: {},
    create: {
      code: 'RPL',
      name: 'Rekayasa Perangkat Lunak',
      description: 'Kompetensi keahlian pengembangan perangkat lunak dan web.',
    },
  });

  await prisma.major.upsert({
    where: { code: 'TKJ' },
    update: {},
    create: {
      code: 'TKJ',
      name: 'Teknik Komputer dan Jaringan',
      description: 'Kompetensi keahlian infrastruktur jaringan dan administrasi server.',
    },
  });

  await prisma.schoolClass.upsert({
    where: { name_academicYearId: { name: 'XI RPL 1', academicYearId: year.id } },
    update: {},
    create: {
      name: 'XI RPL 1',
      gradeLevel: 11,
      majorId: rpl.id,
      academicYearId: year.id,
    },
  });

  await prisma.systemSetting.upsert({
    where: { key: 'defaultKkm' },
    update: {},
    create: { key: 'defaultKkm', value: 75 },
  });

  await prisma.systemSetting.upsert({
    where: { key: 'schoolName' },
    update: {},
    create: { key: 'schoolName', value: 'SMK Nusantara Digital' },
  });

  console.log('Seeded base academic year, semester, majors, class, and settings:', {
    year: year.name,
    semester: semester.name,
  });
}

main()
  .catch((err) => {
    console.error(err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
