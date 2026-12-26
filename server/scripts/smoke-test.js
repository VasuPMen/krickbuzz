// Checks a deployed Krikbuzz Live from outside, changing nothing except one sign-in and sign-out when an account is given.
//
//   SITE_URL=https://... API_URL=https://... npm run smoke-test
//   optional: SMOKE_EMAIL=... SMOKE_PASSWORD=...
import WebSocket from 'ws';

const { SITE_URL, API_URL, SMOKE_EMAIL, SMOKE_PASSWORD } = process.env;
if (!SITE_URL || !API_URL) {
  console.error('Set SITE_URL (the website) and API_URL (the API).');
  process.exit(1);
}
const [site, api] = [SITE_URL, API_URL].map((url) => new URL(url).origin);
let failed = 0;

/** `run` returns a list of [what must be true, whether it is]. */
async function check(name, run) {
  let problems;
  try {
    problems = (await run()).filter(([, good]) => !good).map(([what]) => what);
  } catch (error) {
    problems = [error.cause?.code ?? error.message];
  }
  if (problems.length > 0) failed += 1;
  console.log(`${problems.length ? 'FAILED' : 'passed'}  ${name}${problems.length ? `: ${problems.join(', ')}` : ''}`);
}
// The first request may wake a sleeping free server, which takes about a minute.
const get = (url, options = {}) => fetch(url, { signal: AbortSignal.timeout(90_000), redirect: 'manual', ...options });

/** Opens the live connection as a visitor and resolves to what happened first. */
const openLive = (origin) => new Promise((resolve) => {
  const socket = new WebSocket(`${api.replace(/^http/, 'ws')}/api/live`, { origin, handshakeTimeout: 20_000 });
  const finish = (result) => { clearTimeout(timer); socket.terminate(); resolve(result); };
  const timer = setTimeout(() => finish('no answer'), 25_000);
  socket.on('open', () => socket.send(JSON.stringify({ type: 'guest' })));
  socket.on('message', (data) => finish(JSON.parse(data).type));
  socket.on('unexpected-response', (_, res) => finish(res.statusCode));
  socket.on('error', (error) => finish(error.code ?? error.message));
});

await check('the API process is up', async () => [['status 200', (await get(`${api}/api/health/live`)).status === 200]]);
await check('the database and Redis are reachable', async () => {
  const res = await get(`${site}/api/health`);
  return [[`health report ${(await res.text()).slice(0, 200)}`, res.status === 200]];
});
await check('the home page opens with its security headers', async () => {
  const res = await get(`${site}/`);
  return [['status 200', res.status === 200], ['the page', (await res.text()).includes('id="root"')], ['Content-Security-Policy', res.headers.has('content-security-policy')]];
});
await check('a page address opens directly', async () => {
  const res = await get(`${site}/matches`);
  return [['status 200', res.status === 200], ['the page', (await res.text()).includes('id="root"')]];
});
await check('the website reaches the match list and no shared cache keeps the answer', async () => {
  const res = await get(`${site}/api/public/matches`);
  return [['status 200', res.status === 200], ['a list', Array.isArray((await res.json()).items)], ['cache rule', /no-store|private/.test(res.headers.get('cache-control') ?? '')]];
});
await check('the API refuses requests that skip the website', async () => [['status 403', (await get(`${api}/api/public/matches`)).status === 403]]);

const visitor = async (headers) => /pk=:([^:]+):/.exec((await get(`${site}/api/public/matches`, { headers })).headers.get('ratelimit-policy') ?? '')?.[1];
let visitorCode;
await check('a visitor cannot invent another address', async () => {
  visitorCode = await visitor({});
  return [['a visitor code', Boolean(visitorCode)], ['the same code with a false address', visitorCode === await visitor({ 'X-Forwarded-For': '203.0.113.7' })]];
});
await check('live scores connect from the website', async () => { const got = await openLive(site); return [[`answer was ${got}`, got === 'authenticated']]; });
await check('live scores refuse another website', async () => { const got = await openLive('https://example.com'); return [[`answer was ${got}`, got === 403]]; });

if (SMOKE_EMAIL && SMOKE_PASSWORD) {
  await check('sign in, renew and sign out', async () => {
    const send = (path, cookie, body) => get(`${site}/api/auth/${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Krikbuzz-Client': 'web', ...(cookie ? { Cookie: cookie } : {}) }, body });
    const login = await send('login', null, JSON.stringify({ email: SMOKE_EMAIL, password: SMOKE_PASSWORD }));
    const cookie = login.headers.get('set-cookie') ?? '';
    const renewed = await send('refresh', cookie.split(';')[0]);
    const signedOut = await send('logout', (renewed.headers.get('set-cookie') ?? '').split(';')[0]);
    return [[`sign-in status ${login.status}`, login.status === 200], ['a protected cookie', /HttpOnly/i.test(cookie) && /Secure/i.test(cookie)], ['renewal', renewed.status === 200], ['sign-out', signedOut.status === 204]];
  });
} else console.log('skipped  sign-in: set SMOKE_EMAIL and SMOKE_PASSWORD to include it');

console.log(`\nVisitor code: ${visitorCode ?? 'none'}. Run this from a second network, such as a phone hotspot: the code must be different there.`);
console.log(failed ? `${failed} check(s) failed` : 'Every check passed');
process.exitCode = failed ? 1 : 0;
