# Krikbuzz Live - going live (Phase 15)

```
browser --https--> Vercel (website) --/api, with a secret header--> Render (API) --> Neon, Upstash, Groq/Gemini
browser --wss (live scores only)---------------------------------> Render
```

- **One address for sign-in.** The website passes `/api` on, so the session cookie belongs to the website itself. Browsers that block
  other sites' cookies, such as Safari, keep people signed in.
- **The API refuses requests that skip the website**, except `/api/health/live` and live scores. It takes a visitor's address from what
  Vercel reports, so nobody can invent addresses to get around the sign-in limits.
- **Nothing goes live by itself.** Automatic deployments are off in `render.yaml` and `client/vercel.json`.

## Before the first release

- [ ] Every database test suite has passed on the Neon test branch.
- [ ] The production database password has been changed in the Neon console.
- [ ] The production database is empty, or holds only this project's tables. The release refuses any other database.
- [ ] Redis is not shared with another live application, or its owner accepts sharing the monthly limit.
- [ ] The commits are on GitHub.

The Render services `krikbuzz-live` and `krikbuzz-live-api` and the Vercel project `krikbuzz-live` belong to other repositories. Do not
reuse or change them.

## Settings

Make secrets with `node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"`. Enter values only in the dashboards.

| Setting | Render | Vercel | Value |
|---|---|---|---|
| `BACKEND_URL` | | yes | API address, `https://....onrender.com`, no trailing slash |
| `PROXY_SECRET` | yes | yes | The same secret in both places |
| `FRONTEND_URL` | yes | | Website address, `https://...` |
| `DATABASE_URL` | yes | | Neon production, pooled address, `sslmode=require` |
| `REDIS_URL` | yes | | Upstash, `rediss://` |
| `GROQ_API_KEY`, `GROQ_MODEL`, `GEMINI_API_KEY`, `GEMINI_MODEL` | yes | | Without them Match AI shows official figures only |
| `SUPER_ADMIN_EMAIL`, `SUPER_ADMIN_PASSWORD` | first release only | | At least 12 characters. Remove both afterwards |

`render.yaml` sets the rest. The API does not start when a required setting is missing, and names the missing ones.

## Release

1. **Vercel:** create a project from the repository with root directory `client`. Note its address. Do not deploy yet.
2. **Render:** create a Blueprint from `render.yaml` and enter the settings. The build installs, applies new migrations, creates the first
   Super Admin, and only then starts the new version. Note the API's address.
3. **Vercel:** set `BACKEND_URL` and `PROXY_SECRET`, then deploy.
4. **Check** from `server/`, with the addresses in `SITE_URL` and `API_URL`: `npm run smoke-test`.
5. **Check the visitor address:** run the smoke test on a second network, such as a phone hotspot. The visitor code must differ. If it is the
   same, `TRUST_PROXY_HOPS` is too low and all visitors share one limit: raise it by one and try again. Render does not document the number.
   3 is our best estimate. A number that is too high is safe here, because Vercel replaces the address list.
6. **By hand, with a controlled test match:** all four roles, scoring, two viewers, a dropped connection, a notification and an AI question.
7. Remove `SUPER_ADMIN_EMAIL` and `SUPER_ADMIN_PASSWORD` on Render.

## Going back

Use "Rollback" on Render and "Instant Rollback" on Vercel. Migrations are not undone: so far they only add, so the previous version still
works. Never reset the production database. Neon can restore an earlier moment to a new branch.

## Limits of the free plans

- **Render** stops the API after 15 minutes without visitors. The next visitor waits about a minute. Nothing is lost: waiting events are sent
  when it starts. It may also restart at any time. Use a paid plan for real matches.
- **Upstash** allows 500,000 commands a month. An idle API uses about 130,000 if it never sleeps, plus one for each ball.
- **Groq** stopped answering after about 15 questions in a few minutes.
- **Vercel Hobby** is for personal, non-commercial use.

## Known package warnings

`npm audit` in `server/` reports four high warnings (December 2026), all inside Prisma's command-line tool (`deepmerge-ts`, `effect`). The
running API does not load that code; it runs only during a release, on our own files. The fix is Prisma 8, a major upgrade that needs its
own change and full tests. Do not run `npm audit fix --force`.
