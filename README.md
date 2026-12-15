# School LMS API (`school-lms-api`)

Backend REST API for **School LMS V0** built with Node.js, Hono, TypeScript, Prisma ORM, Zod, and Supabase (PostgreSQL, Auth, Storage).

## Tech Stack
- Node.js + Hono + TypeScript
- Prisma ORM + PostgreSQL (Supabase)
- Zod request & environment validation
- Structured JSON logging + centralized error handling + rate limiting
- Vitest (unit & integration tests)

## Getting Started
1. Copy `.env.example` to `.env` and set Supabase/PostgreSQL values.
2. Install dependencies: `npm install`
3. Generate Prisma Client: `npm run prisma:generate`
4. Run development server: `npm run dev`
5. Validate: `npm run lint`, `npm run typecheck`, `npm run test`, `npm run build`

## Branch Policy
- Default integration branch: `develop`
- Work on feature branches (`feat/...`, `fix/...`) and never merge without approval.
