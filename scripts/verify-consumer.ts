/**
 * Clean Consumer Tarball + Strict TypeScript + Full-System Live E2E Gate.
 * Packs the actual npm tarball (`npm pack`), installs it into an isolated temp directory
 * with ZERO BareJS devDependencies (no zod, no @sinclair/typebox), runs strict `tsc --noEmit`
 * on a realistic `.tsx` consumer app and on the published declarations (`skipLibCheck: false`), and executes live HTTP/WS/SQLite/Edge/Serverless E2E checks.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { build } from 'esbuild';

const repoRoot = process.cwd();
const workDir = mkdtempSync(join(tmpdir(), 'barejs-consumer-e2e-'));
let tgzPath = '';

const run = (cmd: string[], cwd: string) => {
  const proc = Bun.spawnSync(cmd, { cwd, stdout: 'pipe', stderr: 'pipe' });
  const out = proc.stdout.toString();
  const err = proc.stderr.toString();
  if (proc.exitCode !== 0) {
    console.error(`❌ Command failed (${cmd.join(' ')}):\n${out}\n${err}`);
    throw new Error(`exit code ${proc.exitCode}`);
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

  // The usual settings of a Node.js project, which need file extensions in the published type declarations
  writeFileSync(
    join(workDir, 'tsconfig.nodenext.json'),
    JSON.stringify(
      {
        extends: './tsconfig.json',
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['nodenext.ts']
      },
      null,
      2
    )
  );
  writeFileSync(
    join(workDir, 'nodenext.ts'),
    `
import { BareJS, cors } from 'barejs';
import { BareEdge } from 'barejs/edge';
import { createQueue } from 'barejs/queue';

type IsAny<T> = 0 extends 1 & T ? true : false;
const notAny = <T>(_value: T, _check: IsAny<T> extends true ? never : true) => {};

const app = new BareJS().use(cors());
// Without types for \`c\` this is an implicit \`any\`, which strict mode refuses
app.get('/users/:id', (c) => { notAny(c.params, true); return c.json({ id: c.params.id }); });
type Same<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : never;
const files = app.get('/files/:name{[^/]+}', () => 1).get('/files/:name{[^/]+}/v/:no{a/b}?', () => 1);
type Names<P extends string> = typeof files extends BareJS<any, infer R, any> ? P extends keyof R ? R[P] extends { params: infer T } ? keyof T : never : never : never;
const one: Same<Names<'GET /files/:name{[^/]+}'>, 'name'> = true;
const two: Same<Names<'GET /files/:name{[^/]+}/v/:no{a/b}?'>, 'name' | 'no'> = true;
new BareEdge().get('/', (c) => { notAny(c, true); return c.text('ok'); });
notAny(createQueue(), true);
`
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
  createSingleflight, circuitBreaker, healthcheck, file, type Context
} from 'barejs';
import { BareEdge } from 'barejs/edge';
import { bareRpc, bareClient as bareBrowserClient, bareTransformer as bareBrowserTransformer } from 'barejs/client';
import { aiDataStream } from 'barejs/ai';
import { mcp } from 'barejs/mcp';
import { createMemory, toMcpTools } from 'barejs/memory';
import { createAgent, toolsFromApp, type AgentModel } from 'barejs/agent';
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
  .get('/events', (ctx: Context) => ctx.sse(async (send, close) => { send({ ok: true }, 'ping', '1'); close(); }))
  .get('/sf', async () => (await sf('k', async () => ({ v: 1 }))).data)
  .get('/metrics', basicAuth({ user: 'ops', pass: 'secret' }), () => 'ok')
  .post('/login', async (ctx: Context) => {
    const hash = await Hash.make('p@ss123');
    const ok = await Hash.verify('p@ss123', hash);
    await ctx.setCookie('sid', 'sess-42', { secret: SECRET, httpOnly: true });
    return { ok };
  })
  .get('/session', async (ctx: Context) => ({ sid: await ctx.getSignedCookie('sid', SECRET) }))
  .post('/pay', idempotency({ ttlMs: 60_000 }), () => ({ paid: true, tx: Math.random() }))
  .post('/upload', async (ctx: Context) => {
    const { files } = await ctx.upload({ maxFileSize: 1024 * 1024, maxFiles: 1 });
    const f = files[0]!;
    await Bun.write(\`./uploads/\${f.safeName}\`, f.file);
    return { saved: f.safeName };
  })
  .get('/download/:name', (ctx: Context) => file(ctx.params.name, { root: './uploads', download: true }))
  .ws('/ws/:room', {
    body: Type.Object({ text: Type.String({ minLength: 1 }) }),
    open(ws) { ws.subscribe(\`room:\${ws.data.params.room}\`); },
    message(ws, data) { ws.send(JSON.stringify({ room: ws.data.params.room, echo: data.text })); }
  })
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

let cronTicks = 0;
baseApp.cron('heartbeat', 40, () => { cronTicks++; });

// Add 16 filler routes to ensure >= 20-route JIT _rel path is exercised
let multiApp: any = baseApp;
for (let i = 1; i <= 16; i++) multiApp = multiApp.get(\`/filler/\${i}\`, (ctx: any) => ({ i, tenant: ctx.tenant }));

// 3. BareEdge with cache() + etag() (must pass strict tsc --noEmit & run with ZERO zod/typebox!)
const edgeApp = new BareEdge<{ KEY: string }>({ prefix: '/edge' })
  .use(securityHeaders(), cors(), cache({ cacheControl: 'public, max-age=60' }), etag({ weak: true }))
  // Inline middleware on a route has types
  .get('/typed', (ctx, next) => {
    const key: string = ctx.env.KEY;
    // @ts-expect-error not in Env
    void ctx.env.OTHER;
    return key ? next() : next();
  }, (ctx) => ctx.env.KEY)
  .get('/ping', (ctx) => ({ ok: true, hasKey: Boolean(ctx.env?.KEY) }));

// 4. Meta Framework prefixed app
const metaApp = new BareJS({ prefix: '/api' }).get('/hello', () => ({ hi: true }));

// 5. Execute live E2E assertions
const server = multiApp.listen(0);
const baseUrl = \`http://127.0.0.1:\${server.port}\`;
try {
  // bareRpc (barejs/client) + bareTreaty strict regex param type check ({ id: 1 } NOT "id{[0-9]+}"!)
  const rpc = bareRpc<typeof baseApp>(baseUrl);
  const rpcItemRes = await rpc.items({ id: 1 }).get();
  assert.equal(rpcItemRes.status, 200);
  assert.equal((rpcItemRes.data as any).name, 'Widget');
  assert.equal((rpcItemRes.data as any).internal_cost, undefined, 'internal_cost must be stripped');
  assert.equal(typeof bareBrowserClient, 'function');
  assert.equal(typeof bareBrowserTransformer, 'object');

  const treaty = bareTreaty<typeof baseApp>(baseUrl);
  const itemRes = await treaty.items({ id: 1 }).get();
  assert.equal(itemRes.status, 200);
  assert.equal((itemRes.data as any).name, 'Widget');
  assert.equal((itemRes.data as any).internal_cost, undefined, 'internal_cost must be stripped');

  const aiRes = aiDataStream((emit) => { emit.text('hi'); emit.finish({ finishReason: 'stop' }); });
  assert.equal(aiRes.headers.get('x-vercel-ai-data-stream'), 'v1');
  assert.ok((await aiRes.text()).includes('0:"hi"\\n'));

  // Regex fall-through & optional param & 20-route derive()
  assert.deepEqual(await (await fetch(\`\${baseUrl}/items/featured\`)).json(), { slug: 'featured' });
  assert.deepEqual(await (await fetch(\`\${baseUrl}/items/list\`, { headers: { 'x-tenant': 'lao' } })).json(), { cat: 'all', tenant: 'lao' });
  assert.deepEqual(await (await fetch(\`\${baseUrl}/filler/12\`, { headers: { 'x-tenant': 'vte' } })).json(), { i: 12, tenant: 'vte' });

  // Hash + Signed Cookie + Idempotency replay + ETag 304
  const loginRes = await fetch(\`\${baseUrl}/login\`, { method: 'POST' });
  assert.deepEqual(await loginRes.json(), { ok: true });
  const cookieHeader = loginRes.headers.get('set-cookie')!.split(';')[0]!;
  assert.deepEqual(await (await fetch(\`\${baseUrl}/session\`, { headers: { Cookie: cookieHeader } })).json(), { sid: 'sess-42' });

  const pay1 = await fetch(\`\${baseUrl}/pay\`, { method: 'POST', headers: { 'Idempotency-Key': 'k-1' } });
  const pay1Json = await pay1.json() as any;
  const pay2 = await fetch(\`\${baseUrl}/pay\`, { method: 'POST', headers: { 'Idempotency-Key': 'k-1' } });
  assert.equal(pay2.headers.get('x-idempotent-replayed'), 'true');
  assert.deepEqual(await pay2.json(), pay1Json);

  const etag1 = await fetch(\`\${baseUrl}/items/featured\`);
  const tag = etag1.headers.get('etag');
  assert.ok(tag);
  assert.equal((await fetch(\`\${baseUrl}/items/featured\`, { headers: { 'If-None-Match': tag! } })).status, 304);

  // Multipart Upload -> Disk -> Download -> Traversal 403
  const fd = new FormData();
  fd.append('doc', new File(['hello-disk'], 'hello.txt', { type: 'text/plain' }));
  const upRes = await fetch(\`\${baseUrl}/upload\`, { method: 'POST', body: fd });
  assert.deepEqual(await upRes.json(), { saved: 'hello.txt' });
  assert.equal(await (await fetch(\`\${baseUrl}/download/hello.txt\`)).text(), 'hello-disk');
  assert.equal((await fetch(\`\${baseUrl}/download/..%2Fpackage.json\`)).status, 403);

  // Live WebSocket + SSE + Generator Stream + JSON-RPC 2.0 Batch + Cron
  const wsEcho = await new Promise<string>((resolveWs, rejectWs) => {
    const ws = new WebSocket(\`ws://127.0.0.1:\${server.port}/ws/orders\`);
    ws.onopen = () => ws.send(JSON.stringify({ text: 'ping-ws' }));
    ws.onmessage = (ev) => { ws.close(); resolveWs(String(ev.data)); };
    ws.onerror = rejectWs;
  });
  assert.deepEqual(JSON.parse(wsEcho), { room: 'orders', echo: 'ping-ws' });

  const sseBody = await (await fetch(\`\${baseUrl}/events\`)).text();
  assert.ok(sseBody.includes('event: ping') && sseBody.includes('"ok":true'));
  const ndjson = await (await fetch(\`\${baseUrl}/stream\`)).text();
  assert.ok(ndjson.includes('"a":1') && ndjson.includes('"a":2'));

  const rpcRes = await fetch(\`\${baseUrl}/rpc\`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify([{ jsonrpc: '2.0', method: 'add', params: { a: 2, b: 3 }, id: 1 }])
  });
  assert.deepEqual(await rpcRes.json(), [{ jsonrpc: '2.0', result: 5, id: 1 }]);

  await new Promise((r) => setTimeout(r, 90));
  assert.ok(cronTicks >= 1, 'cron must tick while running');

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

  // Streaming JSX <Suspense>, XSS-safe HTML, custom 404, healthcheck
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

  // AI-native subpaths: MCP OAuth 2.1 + scoped memory + agent loop over the real tarball
  {
    const mem = createMemory();
    const aiApp = new BareJS().use(mcp({
      auth: { resource: 'https://c.test/mcp', authorizationServers: ['https://a.test'], verifyToken: (t) => t === 'tok' ? { sub: 'u1', scopes: [] } : null },
      tools: toMcpTools(mem, (ctx) => ({ tenantId: 't', userId: (ctx.get('mcpAuth') as { sub: string }).sub }))
    }));
    const meta = await aiApp.fetch(new Request('http://x/.well-known/oauth-protected-resource/mcp'));
    assert.equal(meta.status, 200);
    const denied = await aiApp.fetch(new Request('http://x/mcp', { method: 'POST', body: '{}' }));
    assert.equal(denied.status, 401);
    assert.ok((denied.headers.get('www-authenticate') ?? '').includes('resource_metadata='));
    const tools = await toolsFromApp(aiApp, { headers: { authorization: 'Bearer tok' } });
    let turn = 0;
    const model: AgentModel = { async generate() {
      return turn++ === 0
        ? { text: '', toolCalls: [{ id: '1', name: 'memory_save', arguments: { content: 'consumer ok' } }] }
        : { text: 'saved', toolCalls: [] };
    } };
    const out = await createAgent({ model, tools }).run('remember');
    assert.equal(out.text, 'saved');
    assert.equal((await mem.search({ tenantId: 't', userId: 'u1' }, 'consumer')).length, 1);
  }

  console.log('✅ Clean Consumer Full-System E2E (Live HTTP/WS/SSE/Upload/SQLite/Auth/Idempotency/RPC/Cron/JSX/Adapters) PASSED!');
} finally {
  await multiApp.stop();
}
`
  );

  console.log('📥 Installing clean tarball (zero devDependencies)...');
  run(['bun', 'install'], workDir);

  // Every subpath of package.json "exports", taken from the packed package, so that a new one cannot be forgotten
  const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
  const specifiers = Object.keys(pkg.exports).map((key) => 'barejs' + key.slice(1));
  writeFileSync(
    join(workDir, 'subpaths.mjs'),
    `const failed = [];
for (const specifier of ${JSON.stringify(specifiers)}) {
  try {
    const mod = await import(specifier);
    if (Object.keys(mod).length === 0) failed.push(specifier + ': no exports');
  } catch (err) {
    failed.push(specifier + ': ' + err.message);
  }
}
if (failed.length) {
  console.error(failed.join('\\n'));
  process.exit(1);
}
`
  );
  for (const runtime of ['bun', 'node']) {
    run([runtime, 'subpaths.mjs'], workDir);
    console.log(`✅ All ${specifiers.length} package subpaths import on ${runtime}`);
  }

  const compiler = (path: string) => [process.execPath, resolve(repoRoot, 'node_modules', path)];
  // The installed version, and the older ones that users have
  const compilers: Array<[string, string[]]> = [
    ['7', compiler('typescript/bin/tsc')],
    ['6', compiler('typescript6/bin/tsc')],
    ['5', compiler('typescript5/bin/tsc')]
  ];
  console.log('🔎 Running strict consumer TypeScript check (tsc --noEmit)...');
  run([...compilers[0]![1], '--noEmit', '-p', join(workDir, 'tsconfig.json')], workDir);
  console.log('✅ Strict Consumer TypeScript check PASSED (0 errors)!');

  // The declaration files themselves: an app with `skipLibCheck: false` sees every error in them. The optional peers
  // are part of the declarations, so they come from the repository here.
  console.log('🔎 Checking the published declarations of all subpaths (skipLibCheck: false)...');
  writeFileSync(
    join(workDir, 'declarations.ts'),
    specifiers.map((specifier, i) => `export * as m${i} from '${specifier}';`).join('\n')
  );
  const peerLinks = Object.keys(pkg.peerDependencies).map((peer) => join(workDir, 'node_modules', peer));
  for (const [i, peer] of Object.keys(pkg.peerDependencies).entries()) {
    mkdirSync(dirname(peerLinks[i]!), { recursive: true });
    symlinkSync(resolve(repoRoot, 'node_modules', peer), peerLinks[i]!);
  }
  for (const [name, module, moduleResolution] of [['bundler', 'ESNext', 'bundler'], ['nodenext', 'NodeNext', 'NodeNext']]) {
    writeFileSync(
      join(workDir, `tsconfig.declarations.${name}.json`),
      JSON.stringify({
        extends: './tsconfig.json',
        compilerOptions: { module, moduleResolution, skipLibCheck: false },
        include: ['declarations.ts', 'nodenext.ts']
      }, null, 2)
    );
  }
  await Promise.all(compilers.flatMap(([version, tsc]) => ['bundler', 'nodenext'].map(async (name) => {
    const proc = Bun.spawn([...tsc, '--noEmit', '-p', join(workDir, `tsconfig.declarations.${name}.json`)], { cwd: workDir, stdout: 'pipe' });
    const out = await new Response(proc.stdout).text();
    if ((await proc.exited) !== 0) throw new Error(`TypeScript ${version}, ${name}:\n${out}`);
  })));
  // A library that exports an app: its own declarations are written, and another project reads the types of its routes
  writeFileSync(
    join(workDir, 'library.tsx'),
    `
import { BareJS, cors, bareRpc, bareClient } from 'barejs';
import { BareEdge } from 'barejs/edge';
import { memoryStore } from 'barejs/store';
import { Suspense } from 'barejs/jsx';

export const app = new BareJS()
  .derive(() => ({ started: 1 }))
  .macro({ auth: { beforeHandle: (_ctx: any, _role: string) => undefined, resolve: () => ({ who: 'x' }) } })
  .use(cors())
  .get('/users/:id', { auth: 'admin' }, (ctx) => ({ id: ctx.params.id, n: ctx.started, who: ctx.who }))
  .get('/maybe', () => ({ a: 1 }) as { a: number; b?: string });
export const edge = new BareEdge().derive(() => ({ v: 1 })).get('/e/:slug?', (ctx) => ({ v: ctx.v }));
export const rpc = bareRpc<typeof app>('http://localhost');
export const client = bareClient<typeof app>('http://localhost');
export const store = memoryStore();
export const Page = () => <main class="a"><Suspense fallback={<i>wait</i>}><b>x</b></Suspense></main>;
`
  );
  writeFileSync(
    join(workDir, 'library-user.ts'),
    `
import { rpc, client } from './library-out/library.js';
type Same<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : never;
export const read = async () => {
  const user = await rpc.users({ id: 1 }).get();
  if (user.ok) { const same: Same<typeof user.data, { id: string; n: number; who: string }> = true; void same; }
  const maybe = await rpc.maybe.get();
  if (maybe.ok) { const same: Same<typeof maybe.data, { a: number; b?: string }> = true; void same; }
  const plain = await client.get('/maybe');
  const same: Same<typeof plain, { a: number; b?: string }> = true;
  // @ts-expect-error there is no such route
  await rpc.nothing.get();
  return same;
};
`
  );
  const strictest = { module: 'NodeNext', moduleResolution: 'NodeNext', skipLibCheck: false, exactOptionalPropertyTypes: true, noUncheckedIndexedAccess: true };
  await Promise.all(compilers.map(async ([version, tsc]) => {
    const out = join(workDir, `library-out${version}`);
    const steps = [
      { file: 'library.tsx', options: { ...strictest, noEmit: false, declaration: true, emitDeclarationOnly: true, outDir: out, rootDir: workDir } },
      { file: 'library-user.ts', options: strictest }
    ];
    for (const { file, options } of steps) {
      const dir = file === 'library.tsx' ? workDir : out;
      if (dir === out) writeFileSync(join(out, 'user.ts'), readFileSync(join(workDir, file), 'utf8').replace('./library-out/', './'));
      const config = join(dir, `tsconfig.library.${version}.json`);
      writeFileSync(config, JSON.stringify({ extends: join(workDir, 'tsconfig.json'), compilerOptions: options, include: [], files: [dir === out ? 'user.ts' : file] }));
      const proc = Bun.spawn([...tsc, '-p', config], { cwd: workDir, stdout: 'pipe' });
      const text = await new Response(proc.stdout).text();
      if ((await proc.exited) !== 0) throw new Error(`TypeScript ${version}, ${file}:\n${text}`);
    }
  }));
  console.log('✅ The declarations of a library with an app keep the types of its routes on TypeScript 5, 6 and 7 (exactOptionalPropertyTypes)!');
  // The live app must run without them
  for (const link of peerLinks) unlinkSync(link);
  // Edge and browser apps have no optional peers and no Node.js types
  writeFileSync(join(workDir, 'edge-client.ts'), `export * as edge from 'barejs/edge';\nexport * as client from 'barejs/client';`);
  writeFileSync(
    join(workDir, 'tsconfig.edge-client.json'),
    JSON.stringify({
      extends: './tsconfig.json',
      compilerOptions: { lib: ['ESNext', 'DOM', 'DOM.Iterable'], types: [], skipLibCheck: false },
      include: ['edge-client.ts']
    }, null, 2)
  );
  for (const [, tsc] of compilers) run([...tsc, '--noEmit', '-p', join(workDir, 'tsconfig.edge-client.json')], workDir);
  console.log('✅ Published declarations have 0 errors on TypeScript 5, 6 and 7, with bundler and NodeNext resolution!');

  console.log('🚀 Running live consumer E2E app...');
  const runtimeOut = run(['bun', 'run', 'consumer.tsx'], workDir);
  console.log(runtimeOut);

  // Many apps go to AWS Lambda or into a container as one file, and Workers are always bundled
  const exported: Record<string, unknown> = JSON.parse(readFileSync(join(workDir, 'node_modules/barejs/package.json'), 'utf8')).exports;
  for (const [platform, names] of [
    ['node', Object.keys(exported).filter((name) => name !== './package.json')],
    ['browser', ['./edge', './client']]
  ] as const) {
    await build({
      stdin: { contents: names.map((name, i) => `export * as m${i} from '${name.replace('.', 'barejs')}';`).join('\n'), resolveDir: workDir },
      bundle: true, platform, format: 'esm', write: false, logLevel: 'error'
    });
    console.log(`✅ esbuild bundles ${names.length} imports for ${platform}`);
  }
} finally {
  rmSync(workDir, { recursive: true, force: true });
  if (tgzPath && existsSync(tgzPath)) rmSync(tgzPath, { force: true });
}
