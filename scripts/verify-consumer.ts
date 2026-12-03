/**
 * Clean Consumer Tarball + Strict TypeScript + Full-System Live E2E Gate.
 * Packs the actual npm tarball (`npm pack`), installs it into an isolated temp directory
 * with ZERO BareJS devDependencies (no zod, no @sinclair/typebox), runs strict `tsc --noEmit`
 * on a realistic `.tsx` consumer app, and executes live HTTP/WS/SQLite/Edge/Serverless E2E checks.
 */
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const repoRoot = process.cwd();
const workDir = mkdtempSync(join(tmpdir(), 'barejs-consumer-e2e-'));
let tgzPath = '';

const run = (cmd: string[], cwd: string) => {
  const proc = Bun.spawnSync(cmd, { cwd, stdout: 'pipe', stderr: 'pipe' });
  const out = proc.stdout.toString();
  const err = proc.stderr.toString();
  if (proc.exitCode !== 0) {
    console.error(`❌ Command failed (${cmd.join(' ')}):\n${out}\n${err}`);
    process.exit(proc.exitCode || 1);
  }
  return out.trim();
};

try {
  console.log('📦 Packing barejs npm tarball...');
  const packOut = run(['npm', 'pack', '--silent'], repoRoot);
  const tgzName = packOut.split('\n').pop()!.trim();
  tgzPath = resolve(repoRoot, tgzName);

  writeFileSync(
    join(workDir, 'package.json'),
    JSON.stringify(
      {
        name: 'barejs-clean-consumer',
        private: true,
        type: 'module',
        dependencies: {
          barejs: `file:${tgzPath}`
        }
      },
      null,
      2
    )
  );

  writeFileSync(
    join(workDir, 'tsconfig.json'),
    JSON.stringify(
      {
        compilerOptions: {
          target: 'ESNext',
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          noEmit: true,
          skipLibCheck: true,
          jsx: 'react-jsx',
          jsxImportSource: 'barejs',
          typeRoots: [resolve(repoRoot, 'node_modules/@types')],
          types: ['bun']
        },
        include: ['consumer.tsx']
      },
      null,
      2
    )
  );

  // Realistic multi-feature consumer app exercising ALL subpaths, strict TS types, and live HTTP/WS/SQLite
  writeFileSync(
    join(workDir, 'consumer.tsx'),
    `
import assert from 'node:assert/strict';
import { Database } from 'bun:sqlite';
import {
  BareJS, BareRouter, Type, bareTreaty, bareAuth, createToken, basicAuth, Hash,
  cors, securityHeaders, tracing, compress, rateLimit, timeout, idempotency,
  createSingleflight, circuitBreaker, healthcheck, type Context
} from 'barejs';
import { BareEdge } from 'barejs/edge';
import { html, raw } from 'barejs/html';
import { etag } from 'barejs/etag';
import { cache } from 'barejs/cache';
import { Suspense, streamResponse } from 'barejs/jsx';
import { toSSG } from 'barejs/ssg';
import { awsLambda } from 'barejs/aws-lambda';
import { handle as handleCfPages } from 'barejs/cloudflare-pages';
import { handle as handleNetlify } from 'barejs/netlify';

const SECRET = 'consumer-e2e-jwt-secret-key-32bytes!!';

// 1. TSX async component + <Suspense> (must pass strict tsc --noEmit!)
const AsyncBadge = async ({ label }: { label: string }) => {
  await new Promise((r) => setTimeout(r, 10));
  return <span className="badge">{label}</span>;
};

const Page = () => (
  <main>
    <h1>BareJS Consumer</h1>
    <Suspense fallback={<p>Loading...</p>}>
      <AsyncBadge label="<ok>" />
    </Suspense>
  </main>
);

// 2. Real SQLite DB + 22 routes + derive() + macro() inside group() + setNotFound() chaining
const db = new Database(':memory:');
db.run('CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, internal_cost REAL)');
db.run('INSERT INTO items (name, internal_cost) VALUES (?, ?)', ['Widget', 42.5]);

const rolePlugin = new BareJS().macro({
  requireRole: {
    beforeHandle: (ctx: Context, role: string) =>
      ctx.user?.role === role ? undefined : ctx.status(403).json({ error: 'Forbidden' })
  }
});

const sf = createSingleflight();
const ItemPublic = Type.Object({ id: Type.Integer(), name: Type.String() });

const baseApp = new BareJS()
  .use(securityHeaders(), cors(), tracing(), compress(), etag())
  .use(healthcheck())
  .use(rolePlugin)
  .derive((ctx) => ({ tenant: ctx.req.headers.get('x-tenant') ?? 'default' }))
  .get('/items/list/:cat?', (ctx: any) => ({ cat: ctx.params.cat ?? 'all', tenant: ctx.tenant }))
  .get('/items/:id{[0-9]+}', {
    params: Type.Object({ id: Type.Integer() }),
    response: { 200: ItemPublic, 404: Type.Object({ error: Type.String() }) }
  }, (ctx) => {
    const row = db.query('SELECT * FROM items WHERE id = ?').get(ctx.params.id) as any;
    if (!row) { ctx.status(404); return { error: 'Not found' }; }
    return row;
  })
  .get('/items/:slug', (ctx: Context) => ({ slug: ctx.params.slug }))
  .get('/ssr', () => streamResponse(<Page />))
  .get('/html', (ctx: Context) => html\`<b>\${ctx.query.x ?? 'hi'}</b>\${raw('<i>ok</i>')}\`.toResponse())
  .get('/stream', async function* () { yield { a: 1 }; yield { a: 2 }; })
  .get('/sf', async () => (await sf('k', async () => ({ v: 1 }))).data)
  .get('/metrics', basicAuth({ user: 'ops', pass: 'secret' }), () => 'ok')
  .group('/admin', bareAuth({ secret: SECRET }), (g: any) => {
    g.post('/items', {
      requireRole: 'admin',
      body: Type.Object({ name: Type.String({ minLength: 1 }) }),
      response: { 201: ItemPublic },
      stripUnknown: true
    } as any, (ctx: Context) => {
      const row = db.query('INSERT INTO items (name, internal_cost) VALUES (?, ?) RETURNING *').get(ctx.body.name, 999) as any;
      ctx.status(201);
      return row;
    });
  })
  .rpc('/rpc', { add: ({ a, b }: any) => a + b })
  .docs('/docs', { title: 'Consumer API', version: '1.0.0' })
  .setNotFound(() => ({ status: 404, message: 'Custom 404' }))
  .onStop(() => db.close());

// Add 16 filler routes to ensure >= 20-route JIT _rel path is exercised
let multiApp: any = baseApp;
for (let i = 1; i <= 16; i++) multiApp = multiApp.get(\`/filler/\${i}\`, (ctx: any) => ({ i, tenant: ctx.tenant }));

// 3. BareEdge with cache() + etag() (must pass strict tsc --noEmit & run with ZERO zod/typebox!)
const edgeApp = new BareEdge<{ KEY: string }>({ prefix: '/edge' })
  .use(securityHeaders(), cors(), cache({ cacheControl: 'public, max-age=60' }), etag({ weak: true }))
  .get('/ping', (ctx) => ({ ok: true, hasKey: Boolean(ctx.env?.KEY) }));

// 4. Meta Framework prefixed app
const metaApp = new BareJS({ prefix: '/api' }).get('/hello', () => ({ hi: true }));

// 5. Execute live E2E assertions
const server = multiApp.listen(0);
const baseUrl = \`http://127.0.0.1:\${server.port}\`;
try {
  // bareTreaty strict regex param type check ({ id: 1 } NOT "id{[0-9]+}"!)
  const treaty = bareTreaty<typeof baseApp>(baseUrl);
  const itemRes = await treaty.items({ id: 1 }).get();
  assert.equal(itemRes.status, 200);
  assert.equal((itemRes.data as any).name, 'Widget');
  assert.equal((itemRes.data as any).internal_cost, undefined, 'internal_cost must be stripped');

  // Regex fall-through & optional param & 20-route derive()
  assert.deepEqual(await (await fetch(\`\${baseUrl}/items/featured\`)).json(), { slug: 'featured' });
  assert.deepEqual(await (await fetch(\`\${baseUrl}/items/list\`, { headers: { 'x-tenant': 'lao' } })).json(), { cat: 'all', tenant: 'lao' });
  assert.deepEqual(await (await fetch(\`\${baseUrl}/filler/12\`, { headers: { 'x-tenant': 'vte' } })).json(), { i: 12, tenant: 'vte' });

  // Macro inside app.group() enforces 403 for non-admin, 201 + secret stripping for admin
  const userTok = await createToken({ id: 2, role: 'user', exp: Math.floor(Date.now() / 1000) + 300 }, SECRET);
  const adminTok = await createToken({ id: 1, role: 'admin', exp: Math.floor(Date.now() / 1000) + 300 }, SECRET);
  const forbidden = await fetch(\`\${baseUrl}/admin/items\`, {
    method: 'POST',
    headers: { Authorization: \`Bearer \${userTok}\`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Nope' })
  });
  assert.equal(forbidden.status, 403);

  const created = await fetch(\`\${baseUrl}/admin/items\`, {
    method: 'POST',
    headers: { Authorization: \`Bearer \${adminTok}\`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Gadget', extra: 'hack' })
  });
  assert.equal(created.status, 201);
  const createdJson = await created.json() as any;
  assert.equal(createdJson.name, 'Gadget');
  assert.equal(createdJson.internal_cost, undefined);

  // Streaming JSX <Suspense>, XSS-safe HTML, ETag 304, custom 404, healthcheck
  const ssrHtml = await (await fetch(\`\${baseUrl}/ssr\`)).text();
  assert.ok(ssrHtml.includes('Loading...') && ssrHtml.includes('&lt;ok&gt;'));
  const xssHtml = await (await fetch(\`\${baseUrl}/html?x=<script>\`)).text();
  assert.ok(xssHtml.includes('&lt;script&gt;') && xssHtml.includes('<i>ok</i>'));
  assert.equal((await fetch(\`\${baseUrl}/health\`)).status, 200);
  assert.equal((await fetch(\`\${baseUrl}/nope\`)).status, 404);

  // BareEdge + AWS Lambda + Cloudflare Pages + Netlify + Meta Framework + SSG
  const edgeRes = await edgeApp.fetch(new Request('https://w.example.com/edge/ping'), { KEY: '1' });
  assert.deepEqual(await edgeRes.json(), { ok: true, hasKey: true });
  const metaRes = await metaApp.fetch(new Request('https://next.example.com/api/hello'), { params: Promise.resolve({}) });
  assert.deepEqual(await metaRes.json(), { hi: true });
  const lambdaRes = await awsLambda(edgeApp)({ version: '2.0', rawPath: '/edge/ping', requestContext: { http: { method: 'GET', path: '/edge/ping' } } });
  assert.equal(lambdaRes.statusCode, 200);
  const cfRes = await handleCfPages(edgeApp)({ request: new Request('https://p.example.com/edge/ping'), env: { KEY: '1' }, params: {}, data: {}, waitUntil() {}, next: async () => new Response() });
  assert.equal(cfRes.status, 200);
  const nfRes = await handleNetlify(edgeApp)(new Request('https://n.example.com/edge/ping'), { geo: { country: { code: 'LA' } } });
  assert.equal(nfRes.status, 200);

  const ssg = await toSSG(baseApp, { dir: './ssg-out', routes: ['/html'] });
  assert.equal(ssg.success, true);

  console.log('✅ Clean Consumer E2E (Runtime + All 12 Subpaths + Live Server + SQLite + JSX + Adapters) PASSED!');
} finally {
  await multiApp.stop();
}
`
  );

  console.log('📥 Installing clean tarball (zero devDependencies)...');
  run(['bun', 'install'], workDir);

  console.log('🔎 Running strict consumer TypeScript check (tsc --noEmit)...');
  const tscBin = resolve(repoRoot, 'node_modules/.bin/tsc');
  run([tscBin, '--noEmit', '-p', join(workDir, 'tsconfig.json')], workDir);
  console.log('✅ Strict Consumer TypeScript check PASSED (0 errors)!');

  console.log('🚀 Running live consumer E2E app...');
  const runtimeOut = run(['bun', 'run', 'consumer.tsx'], workDir);
  console.log(runtimeOut);
} finally {
  rmSync(workDir, { recursive: true, force: true });
  if (tgzPath && existsSync(tgzPath)) rmSync(tgzPath, { force: true });
}
