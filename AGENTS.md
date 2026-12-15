# AGENTS.md — school-lms-api

## Permanent Rules
- Independent Node.js + Hono + TypeScript + Prisma REST API repository (NOT a monorepo).
- Default integration branch: `develop`. Never use `main` or `master`.
- Never commit secrets or `.env` files. Maintain `.env.example` without real secrets.
- Verify Supabase JWT on every protected endpoint and derive `userId` and `role` exclusively from server database `profiles`.
- Enforce all critical business rules in service + database layers:
  - `Subject` and `Course` are strictly separate entities.
  - Course `teacherId` MUST belong to `subject_teachers` for that `subjectId` (enforced via composite FK in PostgreSQL).
  - Student eligibility (`classId` & `majorId`), explicit enrollment (`student_course_accesses`), and access history (`course_access_logs`) are distinct.
  - Gradebook keeps `assignmentAverage` and `examAverage` separate with `kkm` (default 75); never invent weighted final scores.
- Always validate request payloads with Zod, use structured logging, centralized error handling, rate limiting on sensitive routes, and audit logging.
- Always run `npm run lint`, `npm run typecheck`, `npm run test`, and `npm run build` after changes.
