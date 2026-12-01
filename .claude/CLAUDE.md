# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

**IFF Oportunidades** is a full-stack Next.js 15 application for managing internship (estágio) cycles and job vacancy publishing at IFF Itaperuna. It digitalizes the internship formalization process end-to-end, with role-based access for Student, Company, and Admin users.

## Commands

```bash
npm run dev              # Start Next.js dev server (http://localhost:3000)
npm run build            # Production build
npm run start            # Start production server (after build)
npm run lint             # ESLint check (next/core-web-vitals + next/typescript)
npm run admin:bootstrap  # Create/update the initial Admin user from ADMIN_BOOTSTRAP_EMAIL/PASSWORD env vars
```

### Database (Prisma + PostgreSQL)

```bash
docker compose up db -d      # Start only Postgres locally (uses .env.db)
npx prisma migrate dev       # Apply migrations + regenerate client (dev)
npx prisma migrate deploy    # Apply migrations (production)
npx prisma db seed           # Populate sample data (runs prisma/seed.ts; see README for seeded test users)
npx prisma studio            # Inspect DB
```

Schema lives at `prisma/schema.prisma`; config (including the seed command) is in `prisma.config.ts`, not `package.json`. Always edit `schema.prisma` and run `prisma migrate dev` together — never hand-edit migration SQL.

### Full production stack (Docker)

`docker compose up -d --build` builds and runs both the app and DB containers. The app container's `scripts/entrypoint.sh` runs `prisma migrate deploy` and `admin:bootstrap` automatically on startup — production doesn't rely on the seed script.

### Environment

Copy `.env.example` → `.env` and `.env.db.example` → `.env.db`. App vars: `DATABASE_URL`, `JWT_SECRET`, `CRON_SECRET`, `ADMIN_SEED_EMAIL`/`ADMIN_SEED_PASSWORD` (used only by the seed), `ADMIN_BOOTSTRAP_EMAIL`/`ADMIN_BOOTSTRAP_PASSWORD`/`ADMIN_BOOTSTRAP_FORCE_PASSWORD_UPDATE` (used by `admin:bootstrap`).

### Tests

Jest + React Testing Library + `jest-environment-jsdom` are installed as devDependencies, but there is no `jest.config.*` and no test files exist yet in the repo. If asked to add tests, you'll need to set up the Jest config first.

## Architecture

Next.js App Router serves both the frontend (React 19 Server/Client Components) and the backend (API Routes) from one project — there's no separate backend service.

- **`src/app/api/`** — API route handlers, organized by resource (`internships`, `vacancies`, `documents`, `admin/*`, `company/*`, `cron/*`, `auth/*`)
- **`src/app/(auth)/`**, **`src/app/dashboard/`** — page routes; dashboard is role-gated per section (`admin/`, `internships/`, `vacancies/`, `settings/`)
- **`src/lib/`** — shared server logic: `prisma.ts` (Prisma client singleton), `get-user-from-token.ts` (JWT decode), `api-response.ts` (response helpers), `file-upload.ts`, `date-utils.ts` (BRT-aware date helpers used by cron logic), plus domain policy modules (`internship-substatus.ts`, `internship-extension-policy.ts`, `final-documents-policy.ts`, `periodic-reports.ts`, `tce-document.ts`, `system-config.ts`)
- **`src/lib/validations/`** — `schemas.ts` (Zod schemas), `middleware.ts` (`withAuth`, `withRole`, `withBodyValidation`, `withErrorHandling`, etc. — composable route wrappers), `utils.ts` (`validateRequest`)
- **`src/components/`** — shared React components (`AuthGuard` for client-side route protection, `PendingTasksMenu`, `Toast`, `Footer`)
- **`src/contexts/`** — `AuthContext` (reducer-based auth state) and `NotificationContext`
- **`src/middleware.ts`** — Next.js edge middleware; verifies the `auth_token` JWT (via `jose`) for all `/api/*` routes except `/api/auth/*` and `/api/cron/*`, and injects `x-user-id`/`x-user-role` headers for downstream handlers. Its matcher includes `/dashboard/:path*`, but it does not check anything there — dashboard protection is only client-side, via `AuthGuard` in the dashboard layout.

### API route pattern

```typescript
const userPayload = await getUserFromToken(request);
if (!userPayload || userPayload.role !== 'EXPECTED_ROLE') {
  return createErrorResponse('Access denied', 403);
}

const parsed = someSchema.safeParse(data);
if (!parsed.success) return createValidationErrorResponse(parsed.error.flatten());

const result = await prisma.resource.create({ /* ... */ });
return createSuccessResponse(result, 201);
```

Wrap handlers with `withErrorHandling()` (from `src/lib/validations/middleware.ts`) to catch/log unhandled errors as 500s. Always validate with Zod (`src/lib/validations/schemas.ts`) at the API boundary before touching Prisma, even when TypeScript types already narrow the shape.

### Authentication

1. Login/Register issues a JWT (`{userId, role}`) via `jose`, stored in the `auth_token` HTTP-only cookie.
2. `src/middleware.ts` validates the cookie for protected API routes and injects `x-user-id`/`x-user-role` headers.
3. Route handlers re-derive the user via `getUserFromToken(request)` (checks cookie first, falls back to `Authorization: Bearer`).
4. Frontend: `AuthContext` holds auth state; `AuthGuard` protects dashboard pages client-side.
5. Cron routes (`/api/cron/*`) skip JWT auth entirely and instead check `Authorization: Bearer ${CRON_SECRET}` themselves (see `docs/cron-job-setup.md`) — `CRON_SECRET` is optional locally but required in production.

### File uploads

FormData from the client, parsed with `formidable`. Validate MIME type and size (max 10MB) via `processUploadedFile()` (`src/lib/file-upload.ts`): PDF only, except `LIFE_INSURANCE` (PDF/JPG/PNG). Files are stored in `storage/documents/` (or `UPLOAD_DIR`), outside `public/`, with unique names (`{internshipId}_{documentType}_{timestamp}.{ext}`). They are never served statically: read them only through `/api/documents/[id]/download` (owner or admin). `Document.fileUrl` keeps the legacy `/uploads/documents/<name>` value as an identifier; resolve the real path with `resolveStoredFilePath()` and delete with `deleteStoredFile()` instead of hardcoding paths.

### Domain model (`prisma/schema.prisma`)

- **User** → one-to-one **Student** or **Company** profile
- **Internship** — large flat model (company/student address, insurance, supervisor, early-termination and extension request fields all live directly on it); belongs to a **Student**
- **Document** — belongs to an **Internship**; `DocumentType` has 11 variants (TCE, PAE, PERIODIC_REPORT, TRE, RFE, PARECER_AVALIATIVO, TERMINATION_TERM, EXTENSION_TERM, FINAL_DECLARATION, SIGNED_CONTRACT, LIFE_INSURANCE)
- **JobVacancy** — belongs to a **Company**; workflow via `VacancyStatus`
- **Notification** — belongs to a **User**; typed by `NotificationType`
- **AvailableCourse**, **SystemConfig** (singleton row, id `"global"`, e.g. `requireLifeInsuranceForNewInternships`)

Key enums:
- `InternshipStatus`: `IN_ANALYSIS → APPROVED → IN_PROGRESS → FINISHED` (or `REJECTED`/`CANCELED`)
- `InternshipType`: `DIRECT` (manual form) vs `INTEGRATOR` (aggregator-provided TCE/PAE)
- `DocumentStatus`: `PENDING_ANALYSIS → APPROVED` (or `REJECTED`, `SIGNED_VALIDATED`)
- `VacancyStatus`: `PENDING_APPROVAL → APPROVED` (or `REJECTED`/`CLOSED_BY_COMPANY`/`CLOSED_BY_ADMIN`)

### Cron jobs (`src/app/api/cron/*`, scheduled via `vercel.json`)

Four daily jobs drive internship/vacancy lifecycle transitions automatically — see `docs/cron-job-setup.md` for full rules:
- `start-internships` (6h UTC): starts `APPROVED` internships whose `startDate` has arrived and required documents (`SIGNED_CONTRACT` always, `LIFE_INSURANCE` if `insuranceRequired`) are approved; otherwise cancels with a detailed `rejectionReason`.
- `finish-internships` (7h UTC): finishes `IN_PROGRESS` internships past `endDate` or with an approved early termination.
- `release-periodic-reports` (8h UTC): notifies students when a periodic report window opens (idempotent per period/day).
- `auto-cancel-rejected` (9h UTC): auto-closes vacancies/internships that have sat `REJECTED` for 7+ days.

When changing lifecycle logic, keep the manual admin actions (e.g. `admin/internships/auto-cancel`, `admin/vacancies/auto-close`) and the cron routes consistent — the cron jobs were written to consolidate that logic.

## Conventions

- Path alias `@/*` → `src/*` (see `tsconfig.json`)
- `next.config.ts` uses `output: "standalone"` (required for the Docker runtime image)
- Course values (`studentCourse`, `eligibleCourses`) come from the `AvailableCourse` table / `src/lib/courses.ts`, not a hardcoded enum
- Always check role (`x-user-role` / `getUserFromToken().role`) against the expected role in every handler — don't rely on middleware alone

## Workflow

- Before writing or changing code, explain the planned change and wait for explicit approval.
- For API changes, name the Zod schema used or changed. For DB changes, explain the effect on Prisma migrations. For UI changes, confirm Tailwind CSS v4 styling and `AuthGuard` protection.
