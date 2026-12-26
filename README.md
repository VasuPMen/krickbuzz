# Krikbuzz Live

International T20I and ODI cricket platform. JavaScript only (no TypeScript).

## Layout

```
client/   React + Vite frontend (React Router, TanStack Query, Zustand, Recharts)
server/   Express API (Zod, pino, ioredis, Prisma) with Vitest + Supertest tests
  prisma/ schema.prisma, migrations, seed.js
  docs/   scoring, live updates, analytics, Match AI, notifications, testing, deployment
render.yaml, client/vercel.json   hosting settings
.env      local configuration (git-ignored, never committed)
.env.example  documented variable template
```

## Setup

1. Copy `.env.example` to `.env` and fill in values locally. Never commit `.env`.
2. Install dependencies:

```powershell
npm run install:all
```

## Commands

| Task | Command |
|---|---|
| Start API and frontend together | `npm run dev` |
| Start API only (port 4000) | `npm run dev:server` |
| Start frontend only (port 5173) | `npm run dev:client` |
| Production frontend build | `npm run build:client` |
| Run server tests | `npm run test:server` |
| Run client tests | `npm run test:client` |
| Validate Prisma schema | `npm run db:validate` |
| Run migrations (dev) | `npm run db:migrate` |
| Check a deployed site | `npm --prefix server run smoke-test` |
| Seed development data | `npm run db:seed` |

`db:validate` only parses the schema, but Prisma still requires `DATABASE_URL` to be set. It makes no connection.

## Workspaces

| Role | Address | API |
|---|---|---|
| Everyone | `/` | `/api/public` |
| Super Admin | `/super-admin` | `/api/super-admin`, `/api/super-admin-views` |
| Admin | `/admin` | `/api/admin`, `/api/admin-views` |
| Scoring Operator | `/scoring` | `/api/scoring` |
| User | `/user` | `/api/user` |

Profile and notifications of any signed-in person are under `/api/me`. The server checks the role on every request.

## Health endpoints

- `GET /api/health/live`: process is up. Does not touch dependencies.
- `GET /api/health`: database (`SELECT 1`) and Redis (`PING`) checks. Returns 200 when both are up, otherwise 503 with per-check status. Error text is not returned.

## Configuration rules

- Only `VITE_`-prefixed variables reach the browser. Secrets must never use that prefix.
- In `NODE_ENV=production`, startup fails if `DATABASE_URL`, `REDIS_URL`, `JWT_SECRET`, `REFRESH_TOKEN_SECRET`, `PROXY_SECRET`, `TRUST_PROXY_HOPS` or an https `FRONTEND_URL` is missing. Error messages list variable names only, never values.
- Blank values are treated as unset.

Going live is described in [server/docs/deployment.md](server/docs/deployment.md).
