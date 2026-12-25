/**
 * BareJS Real-World Production SaaS API Example
 *
 * Demonstrates:
 *  - Security: securityHeaders, cors (RegExp + methods[] + maxAge), csrf (Origin + double-submit token),
 *    rateLimit, idempotency, Argon2id Hash, EdDSA (Ed25519) JWT in HttpOnly cookie only (no JSON token leak)
 *    + RBAC (hasRole) + logout revocation
 *  - Validation & Secret Stripping: TypeBox body + response schema (auto-strips passwordHash)
 *  - Reliability & Observability: ctx.defer() cleanup, RFC 9457 ctx.problem(), tracing, Prometheus /metrics, /health
 *  - Webhooks & OpenAPI: verifyWebhook() HMAC-SHA256 + Scalar OpenAPI 3.1 docs at /docs
 *  - Zero-network E2E verification via bareRpc(app)
 *
 * Run live server:   bun examples/saas-production-api.ts
 * Run E2E self-test: bun examples/saas-production-api.ts --verify
 */
import {
  BareJS,
  Type,
  Hash,
  bareAuth,
  createToken,
  hasRole,
  revokeToken,
  cors,
  csrf,
  securityHeaders,
  rateLimit,
  idempotency,
  tracing,
  healthcheck,
  bareRpc,
  type Context
} from '../src/index';
import { metrics } from '../src/utils/metrics';
import { memoryStore, toRateLimitStore, toIdempotencyStore } from '../src/utils/store';
import { verifyWebhook, signWebhookPayload } from '../src/utils/webhooks';

const WEBHOOK_SECRET =
  process.env.WEBHOOK_SECRET ??
  (process.env.NODE_ENV === 'production' ? '' : `whsec_${crypto.randomUUID()}${crypto.randomUUID()}`);
if (!WEBHOOK_SECRET || WEBHOOK_SECRET.length < 32) {
  throw new Error('WEBHOOK_SECRET (>= 32 random characters) must be configured');
}

const ALLOWED_ORIGIN = 'https://app.example.com';
const originGuard = csrf({ allowedOrigins: [ALLOWED_ORIGIN] });
const csrfGuard = csrf({ allowedOrigins: [ALLOWED_ORIGIN], requireToken: true });

// Shared store (swap memoryStore() -> sqliteStore(db) or upstashStore(...) in production)
const store = memoryStore();

// In-memory demo DB (seeded with Argon2id / scrypt hashed password)
const adminHash = await Hash.make('SuperSecret123!');
const users = [
  { id: 'u_1', email: 'admin@example.com', role: 'admin', passwordHash: adminHash }
];
const charges: Array<{ id: string; userId: string; amount: number }> = [];

// Generate Ed25519 (EdDSA) key pair via native Web Crypto (zero dependencies)
const { publicKey, privateKey } = (await crypto.subtle.generateKey(
  { name: 'Ed25519' },
  true,
  ['sign', 'verify']
)) as unknown as CryptoKeyPair;

const authGuard = bareAuth({
  publicKey,
  algorithms: ['EdDSA'],
  cookieName: 'session',
  issuer: 'urn:barejs-saas'
});

const UserPublicSchema = Type.Object({
  id: Type.String(),
  email: Type.String(),
  role: Type.String()
});

export const app = new BareJS()
  // Safe OWASP defaults (for pure JSON APIs without /docs UI, add { contentSecurityPolicy: 'strict-api', crossOriginResourcePolicy: 'same-origin' })
  .use(securityHeaders())
  .use(cors({
    origin: /^https:\/\/[a-z0-9-]+\.example\.com$/,
    methods: ['GET', 'POST', 'DELETE'],
    credentials: true,
    maxAge: 86400
  }))
  .use(tracing())
  .use(metrics('/metrics'))
  .use(healthcheck({ path: '/health' }))
  .use(rateLimit({ max: 100, windowMs: 60_000, store: toRateLimitStore(store) }))
  .docs('/docs', { title: 'BareJS SaaS API', version: '1.0.0' })

  // 1. Login: verify Argon2id password, issue EdDSA JWT in HttpOnly cookie only + CSRF token cookie/value
  .post('/auth/login', originGuard, {
    body: Type.Object({
      email: Type.String({ format: 'email' }),
      password: Type.String({ minLength: 8 })
    }),
    response: Type.Object({ user: UserPublicSchema, csrfToken: Type.String() })
  }, async (ctx) => {
    const user = users.find((u) => u.email === ctx.body.email);
    if (!user || !(await Hash.verify(ctx.body.password, user.passwordHash))) {
      return ctx.problem(401, 'Invalid email or password');
    }
    const token = await createToken(
      { sub: user.id, role: user.role, iss: 'urn:barejs-saas', jti: crypto.randomUUID() },
      privateKey,
      { expiresIn: '15m' }
    );
    const csrfToken = crypto.randomUUID();
    // `sameSite: 'Lax'` works for same-site subdomains (e.g. app.example.com -> api.example.com) with `credentials: 'include'`.
    // For truly cross-site SPAs (e.g. app.frontend.com -> api.backend.com), switch to `sameSite: 'None'` (with `secure: true`).
    // Returning `csrfToken` (NOT the session JWT) in JSON lets cross-subdomain/cross-site SPAs send `X-CSRF-Token`
    // even when `document.cookie` cannot read the API origin's cookies.
    ctx.setCookie('session', token, { httpOnly: true, secure: true, sameSite: 'Lax', maxAge: 900 });
    ctx.setCookie('csrf_token', csrfToken, { httpOnly: false, secure: true, sameSite: 'Lax', maxAge: 900 });
    // Cookie-only auth: return `{ user, csrfToken }` without exposing the JWT to client-side JS.
    // Note: passwordHash is automatically stripped by UserPublicSchema response projection!
    return { user, csrfToken };
  })

  // 2. Logout: enforce CSRF double-submit token, revoke JTI + clear cookies
  .post('/auth/logout', csrfGuard, authGuard, (ctx) => {
    if (ctx.user?.jti) revokeToken(String(ctx.user.jti), 900_000);
    ctx.deleteCookie('session', { path: '/', secure: true, sameSite: 'Lax' });
    ctx.deleteCookie('csrf_token', { path: '/', secure: true, sameSite: 'Lax' });
    return { ok: true };
  })

  // 3. Protected Admin Route (EdDSA JWT cookie + RBAC + response secret stripping)
  .get('/admin/users', { response: Type.Array(UserPublicSchema) }, authGuard, hasRole('admin'), () => users)

  // 4. CSRF-Protected Idempotent Billing Charge with ctx.defer() rollback safety
  .post('/billing/charge', {
    body: Type.Object({ amount: Type.Number({ minimum: 1 }) }),
    response: Type.Object({ id: Type.String(), userId: Type.String(), amount: Type.Number() })
  }, csrfGuard, authGuard, idempotency({ ttlMs: 300_000, store: toIdempotencyStore(store) }), async (ctx: Context) => {
    let committed = false;
    ctx.defer(() => {
      if (!committed) console.warn('[billing] rolled back uncommitted charge');
    });
    const charge = { id: `ch_${charges.length + 1}`, userId: String(ctx.user?.sub ?? ''), amount: ctx.body.amount };
    charges.push(charge);
    committed = true;
    return ctx.status(201).json(charge);
  })

  // 5. Signed Webhook Receiver (server-to-server HMAC-SHA256 + replay protection, no CSRF cookie guard)
  .post('/webhooks/stripe', verifyWebhook({ secret: WEBHOOK_SECRET }), (ctx: Context) => ({
    received: true,
    eventType: ctx.body?.type ?? 'unknown'
  }));

function readCookie(setCookies: string[], name: string): { value: string; raw: string } {
  const prefix = `${name}=`;
  const raw = setCookies.find((c) => c.startsWith(prefix));
  if (!raw) throw new Error(`Missing Set-Cookie header for ${name}`);
  const value = raw.slice(prefix.length).split(';')[0] ?? '';
  if (!value) throw new Error(`Empty value for cookie ${name}`);
  return { value, raw };
}

// Built-in zero-network E2E verification (`bun examples/saas-production-api.ts --verify`)
async function verifyEndToEnd() {
  const api = bareRpc(app);

  // 1. Login via typed bareRpc RPC (Cookie-only auth: no token in JSON body)
  const login = await api.auth.login.post({
    headers: { Origin: ALLOWED_ORIGIN },
    body: { email: 'admin@example.com', password: 'SuperSecret123!' }
  });
  if (!login.ok) throw new Error(`Login failed: ${login.status}`);
  if ('passwordHash' in login.data.user) throw new Error('passwordHash leaked!');
  if ('token' in (login.data as Record<string, unknown>)) throw new Error('JWT token leaked in JSON body!');

  const setCookies = login.headers.getSetCookie();
  const sessionCookie = readCookie(setCookies, 'session');
  const csrfCookie = readCookie(setCookies, 'csrf_token');
  if (!/;\s*HttpOnly\b/i.test(sessionCookie.raw)) {
    throw new Error('session cookie must be HttpOnly');
  }
  if (login.data.csrfToken !== csrfCookie.value) {
    throw new Error('Returned csrfToken must match csrf_token cookie');
  }

  const cookieHeader = `session=${sessionCookie.value}; csrf_token=${csrfCookie.value}`;
  const authHeaders = { Cookie: cookieHeader };
  const csrfHeaders = {
    Cookie: cookieHeader,
    Origin: ALLOWED_ORIGIN,
    'X-CSRF-Token': login.data.csrfToken
  };

  // 2. Protected admin route (verifies EdDSA JWT cookie + RBAC + response secret stripping)
  const adminUsers = await api.admin.users.get({ headers: authHeaders });
  if (!adminUsers.ok || adminUsers.data.length !== 1 || 'passwordHash' in adminUsers.data[0]!) {
    throw new Error('Admin users check failed');
  }

  // 3. CSRF negative & positive checks on POST /billing/charge
  const missingCsrf = await api.billing.charge.post({
    headers: { Cookie: cookieHeader, Origin: ALLOWED_ORIGIN },
    body: { amount: 100 }
  });
  if (missingCsrf.ok || missingCsrf.status !== 403) {
    throw new Error(`Expected 403 for missing CSRF token, got ${missingCsrf.status}`);
  }

  const crossSite = await api.billing.charge.post({
    headers: {
      Cookie: cookieHeader,
      Origin: 'https://evil.example.com',
      'X-CSRF-Token': login.data.csrfToken
    },
    body: { amount: 100 }
  });
  if (crossSite.ok || crossSite.status !== 403) {
    throw new Error(`Expected 403 for cross-site Origin, got ${crossSite.status}`);
  }

  const sameOrigin = await api.billing.charge.post({
    headers: {
      Cookie: cookieHeader,
      Origin: 'http://localhost',
      'X-CSRF-Token': login.data.csrfToken,
      'Idempotency-Key': 'order-same-origin'
    },
    body: { amount: 250 }
  });
  if (!sameOrigin.ok || charges.length !== 1) {
    throw new Error(`Expected 201 for same-origin POST with CSRF token, got ${sameOrigin.status}`);
  }

  // 4. Allowed-origin idempotent billing charge (same Idempotency-Key replays without double-charging)
  const c1 = await api.billing.charge.post({
    headers: { ...csrfHeaders, 'Idempotency-Key': 'order-42' },
    body: { amount: 4900 }
  });
  const c2 = await api.billing.charge.post({
    headers: { ...csrfHeaders, 'Idempotency-Key': 'order-42' },
    body: { amount: 4900 }
  });
  if (!c1.ok || !c2.ok || c1.data.id !== c2.data.id || (charges.length as number) !== 2) {
    throw new Error('Idempotency check failed');
  }

  // 5. Signed webhook verification (no Origin / no CSRF cookie required)
  const hookBody = JSON.stringify({ type: 'invoice.paid', amount: 4900 });
  const signed = await signWebhookPayload(hookBody, WEBHOOK_SECRET);
  const hookRes = await app.request('/webhooks/stripe', {
    method: 'POST',
    headers: { 'x-bare-signature': signed.header },
    body: hookBody
  });
  if (hookRes.status !== 200) throw new Error(`Webhook failed: ${hookRes.status}`);

  // 6. Logout revokes token -> subsequent request returns 401
  const logout = await api.auth.logout.post({ headers: csrfHeaders });
  if (!logout.ok) throw new Error(`Logout failed: ${logout.status}`);
  const afterLogout = await api.admin.users.get({ headers: authHeaders });
  if (afterLogout.ok || afterLogout.status !== 401) {
    throw new Error('Revocation check failed');
  }

  // 7. Health & Prometheus metrics
  const health = await app.request('/health');
  const prom = await app.request('/metrics');
  if (health.status !== 200 || !(await prom.text()).includes('barejs_http_requests_total')) {
    throw new Error('Health/Metrics check failed');
  }

  console.log('✅ Real-world SaaS API E2E verification passed (Cookie-only EdDSA JWT, CSRF double-submit + Origin, Argon2id, RBAC, Idempotency, Webhooks, Revocation, Metrics)!');
}

if (import.meta.main) {
  if (process.argv.includes('--verify')) {
    await verifyEndToEnd();
  } else {
    const port = Number(process.env.PORT || 3000);
    app.listen(port);
    console.log(`SaaS API listening on http://localhost:${port} (Docs: /docs, Health: /health, Metrics: /metrics)`);
  }
}
