/** Queue, workflow, webhooks, metrics, AI streams, OpenTelemetry, devtools and platform adapters. */
import { createHmac } from 'node:crypto';
import { EMOJI, LAO, TEXTS, WRONG, capture, checksOf, each, eq, env, failsWith, is, jsonInit, ok, sleep, through, until, wrongOptions, type Tools } from './lib.ts';

const sendable = TEXTS.filter((s) => s !== '\ud800');
const memory = async (t: Tools) => (await t.load('store')).memoryStore();

// ── queue ───────────────────────────────────────────────────────────────────
const queue = checksOf('queue');
queue({ covers: ['createQueue', 'createQueue.{concurrency,retries,backoffMs,maxBackoffMs,maxQueueSize,onDeadLetter}', 'createQueue().{process,enqueue,stats,deadLetter,retryDeadLetter,drain,stop}()', 'createQueue().enqueue.{delayMs,retries,id}'], kind: 'basic', name: 'runs, limits, delays, retries, dead letters' }, async (t) => {
  const dead: any[] = [];
  const q = t.lib.createQueue({ concurrency: 2, retries: 2, backoffMs: 5, maxBackoffMs: 8, maxQueueSize: 3, onDeadLetter: (j: any) => { dead.push(j.id); } });
  let running = 0; let most = 0; const done: any[] = []; const times: number[] = [];
  q.process('work', async (p: any, job: any) => { most = Math.max(most, ++running); await sleep(8); running--; done.push([p, job.id, job.attempts]); });
  let healthy = false;
  q.process('bad', () => { times.push(Date.now()); if (!healthy) throw new Error('no'); });
  for (let i = 0; i < 5; i++) q.enqueue('work', i, { id: `w${i}` });
  await failsWith(() => q.enqueue('work', 9), /capacity/);
  eq([q.stats().active, q.stats().pending], [2, 3]);
  is(await q.drain(1000), true);
  eq([most, done.length, done[0]], [2, 5, [0, 'w0', 1]]);
  q.enqueue('bad', LAO, { id: 'b' });
  is(await q.drain(1000), true);
  eq([times.length, dead, q.deadLetter().map((j: any) => [j.payload, j.error]), q.stats().deadLetter], [3, ['b'], [[LAO, 'no']], 1]);
  healthy = true;
  eq([q.retryDeadLetter('other'), q.retryDeadLetter('b')], [0, 1]);
  await q.drain(1000);
  eq([times.length, q.stats().deadLetter], [4, 0]);
  healthy = false;
  q.enqueue('bad', 1, { retries: 0 });
  await q.drain(1000);
  is(times.length, 5);
  const start = Date.now();
  q.enqueue('work', 'late', { delayMs: 40 });
  eq([q.stats().delayed, await q.drain(1), await q.drain(1000)], [1, false, true]);
  ok(Date.now() - start >= 38);
  await q.stop();
  await failsWith(() => q.enqueue('work', 1), /stopped/);
});
queue({ covers: ['createQueue.{store,storeKey}', 'createQueue().restore()', 'createQueue().restore.claimLockMs'], kind: 'basic', name: 'jobs survive in the store and only one instance takes them' }, async (t) => {
  const store = await memory(t);
  const o = { store, storeKey: 'mine', retries: 0 };
  const a = t.lib.createQueue(o);
  a.enqueue('none', 'dead', { id: 'd' });
  a.enqueue('later', LAO, { delayMs: 60, id: 'l' });
  await until(async () => (await store.keys('mine')).length);
  await sleep(5);
  const saved = await store.get('mine');
  await a.stop();
  await store.set('mine', saved);
  const got: any[] = [];
  const [b, c] = [t.lib.createQueue(o), t.lib.createQueue(o)];
  b.process('later', (p: any, j: any) => { got.push([p, j.id]); });
  is(await b.restore({ claimLockMs: 5000 }), 2);
  is(await c.restore({ claimLockMs: 5000 }), 0);
  is(await c.restore({ claimLockMs: 0 }), 2);
  await until(() => got.length === 1);
  eq([got, b.deadLetter().map((j: any) => j.id)], [[[LAO, 'l']], ['d']]);
  await Promise.all([b.stop(), c.stop()]);
  is(await t.lib.createQueue().restore(), 0);
});
queue({ covers: ['createQueue', 'createQueue.{retries,backoffMs,maxBackoffMs,onDeadLetter,store,storeKey}', 'createQueue().{process,enqueue,retryDeadLetter,drain}()', 'createQueue().enqueue.{delayMs,retries,id}'], kind: 'wrong-input', name: 'errors of any kind, hooks and stores that throw, strange numbers: the queue goes on' }, async (t) => {
  const bad = async () => { throw new Error('down'); };
  const q = t.lib.createQueue({ retries: 0, onDeadLetter: () => { throw new Error('hook'); }, store: { get: bad, set: bad, del: bad } });
  let n = 0;
  q.process('p', (p: any) => { n++; if (p === undefined) throw undefined; });
  await each([...TEXTS, undefined, null], (p) => { q.enqueue('p', p); });
  for (const v of [NaN, -1, null, 0] as any[]) q.enqueue('p', 1, { delayMs: v, retries: v });
  q.enqueue('unknown', 1);
  is(await q.drain(2000), true);
  eq([n, q.stats().deadLetter], [TEXTS.length + 6, 2]);
  await q.stop();
  for (const o of ['retries', 'backoffMs', 'maxBackoffMs', 'storeKey']) await each([null, 0, -1, 'x', NaN], async (v) => { let x: any; try { x = t.lib.createQueue({ [o]: v }); } catch (e: any) { ok(e.message.includes(o), e.message); return; } let ran = 0; x.process('a', () => { ran++; }); x.enqueue('a', 1); await x.drain(500); is(ran, 1); });
});
queue({ covers: ['createQueue.{concurrency,maxQueueSize}'], kind: 'wrong-input', name: 'a limit that is not a number is refused or replaced' }, (t) => each([NaN, 'x', null, 0, -1, Infinity], async (v: any) => {
  for (const o of ['maxQueueSize', 'concurrency']) {
    let q: any;
    try { q = t.lib.createQueue({ [o]: v }); } catch { continue; }
    let ran = 0;
    q.process('a', () => { ran++; });
    q.enqueue('a', 1);
    await q.drain(200);
    is(ran, 1, `${o}: the job never ran`);
  }
}));

// ── workflow ────────────────────────────────────────────────────────────────
const workflow = checksOf('workflow');
workflow({ covers: ['defineWorkflow', 'defineWorkflow.{store,ttlMs,suspendOnSleep}', 'defineWorkflow(step).{run,sleep,waitForEvent}()', 'defineWorkflow().name', 'defineWorkflow().{start,resume,resumeDue,sendEvent,status}()', 'defineWorkflow().start.runId', 'defineWorkflow().resumeDue.{now,limit}', 'defineWorkflow().sendEvent.bufferIfNotFound'], kind: 'basic', name: 'steps run once, sleep, wait, events, resume' }, async (t) => {
  const store = await memory(t);
  let ran = 0; let broken = true;
  const make = (o: any = {}) => t.lib.defineWorkflow('order', async (input: any, step: any) => {
    const a = await step.run('a', () => { ran++; return { v: input.v }; });
    if (broken) { broken = false; throw new Error('crash'); }
    await step.sleep('nap', 40);
    const e = await step.waitForEvent('w', 'paid');
    return { a: a.v, e };
  }, { store, suspendOnSleep: true, ...o });
  const wf = make();
  is(wf.name, 'order');
  is((await wf.start({ v: LAO }, { runId: 'r1' })).status, 'failed');
  const s = await wf.resume('r1');
  eq([s.status, ran, typeof s.wakeAt], ['waiting', 1, 'number']);
  eq((await wf.resumeDue({ now: Date.now() - 1000 })), []);
  await wf.start({ v: 2 }, { runId: 'r2' });
  is((await wf.resumeDue({ now: Date.now() + 1000, limit: 1 })).length <= 1, true);
  await sleep(50);
  await wf.resumeDue();
  await wf.resumeDue();
  // Another process with the same store delivers the event
  const end = await make().sendEvent('r1', 'paid', { n: EMOJI });
  eq([end.status, end.output, ran], ['completed', { a: LAO, e: { n: EMOJI } }, 2]);
  eq((await wf.status('r1')).output, end.output);
  is(await wf.status('none'), undefined);
  await failsWith(() => wf.sendEvent('r3', 'paid', 1), /./);
  await wf.sendEvent('r3', 'paid', 7, { bufferIfNotFound: true });
  const held = make({ suspendOnSleep: false });
  eq((await held.start({ v: 3 }, { runId: 'r3' })).output, { a: 3, e: 7 });
  const short = t.lib.defineWorkflow('short', () => 1, { store, ttlMs: 30 });
  const { runId } = await short.start(0);
  is((await short.status(runId)).output, 1);
  await sleep(50);
  is(await short.status(runId), undefined);
});
workflow({ covers: ['defineWorkflow.{lockTtlMs,lockRetryMs,lockTimeoutMs}'], kind: 'basic', name: 'one worker per run; the other waits, then gives up' }, async (t) => {
  const store = await memory(t);
  let open = () => {}; const gate = new Promise<void>((r) => { open = r; });
  let ran = 0;
  const make = (o: any) => t.lib.defineWorkflow('l', (_: any, step: any) => step.run('a', async () => { ran++; await gate; return 1; }), { store, lockTtlMs: 5000, lockRetryMs: 5, lockTimeoutMs: 40, ...o });
  const first = make({}).start(0, { runId: 'r' });
  await until(() => ran === 1);
  const start = Date.now();
  await failsWith(() => make({}).start(0, { runId: 'r' }), /lock/i);
  ok(Date.now() - start >= 35 && Date.now() - start < 1000);
  const patient = make({ lockTimeoutMs: 3000 }).start(0, { runId: 'r' });
  open();
  eq([(await first).output, (await patient).output, ran], [1, 1, 1]);
  is((await make({ lockTtlMs: 0 }).start(0, { runId: 'free' })).output, 1);
});
workflow({ covers: ['defineWorkflow', 'defineWorkflow.{store,ttlMs,lockTtlMs,lockRetryMs,lockTimeoutMs}', 'defineWorkflow(step).{run,sleep,waitForEvent}()', 'defineWorkflow().{start,resume,sendEvent,status,resumeDue}()', 'defineWorkflow().resumeDue.{now,limit}'], kind: 'wrong-input', name: 'any run id, step id and event name; strange numbers; unknown runs' }, async (t) => {
  const store = await memory(t);
  const wf = t.lib.defineWorkflow('w', async (input: any, step: any) => [await step.run(input, () => input), await step.waitForEvent('e', input)], { store });
  await each(TEXTS.filter((s) => s !== '\ud800'), async (s) => {
    let run: any;
    try { run = await wf.start(s, { runId: `r${s}` }); } catch (e) { ok(e instanceof Error); return; }
    if (run.status === 'failed') { ok(typeof run.error === 'string'); return; }
    eq((await wf.sendEvent(`r${s}`, s, 1)).output, [s, 1]);
  });
  await failsWith(() => wf.resume('none'), /./);
  await each([NaN, -1, null, 0, 'x'], async (v: any) => { ok(Array.isArray(await wf.resumeDue({ now: v, limit: v }))); });
  for (const o of ['ttlMs', 'lockTtlMs', 'lockRetryMs']) await each([NaN, -1, 0, null], async (v) => { let r: any; try { r = await t.lib.defineWorkflow('x', (_: any, s: any) => s.sleep('s', v as any).then(() => 5), { [o]: v }).start(0); } catch (e) { ok(e instanceof Error); return; } is(r.output, 5, `${o}: ${r.error}`); });
  const { kvStore } = await t.load('store');
  await failsWith(async () => t.lib.defineWorkflow('k', () => 1, { store: kvStore({ get: async () => null, put: async () => {}, delete: async () => {} }) }).start(0), /atomic|lock/i);
});

// ── webhooks ────────────────────────────────────────────────────────────────
const webhooks = checksOf('webhooks');
const hmac = (secret: string, s: string) => createHmac('sha256', secret).update(s).digest('hex');
webhooks({ covers: ['signWebhookPayload', 'verifyWebhook', 'verifyWebhook.{secret,header,format,toleranceSec,maxBytes,parseJson}'], kind: 'basic', name: 'signature by another implementation, formats, rotation, age, size' }, async (t) => {
  const { signWebhookPayload, verifyWebhook } = t.lib;
  const body = JSON.stringify({ a: LAO });
  const now = Math.floor(Date.now() / 1000);
  const signed = await signWebhookPayload(body, 'k', now);
  eq([signed.timestamp, signed.signature, signed.header], [now, hmac('k', `${now}.${body}`), `t=${now},v1=${hmac('k', `${now}.${body}`)}`]);
  const go = async (o: any, headers: Record<string, string>, b = body) => { const r = await through(t, verifyWebhook({ secret: 'k', ...o }), { method: 'POST', headers, body: b }, (c: any) => ({ body: c.body ?? null, raw: c.get('rawBody') })); return [r.status, await r.json() as any] as const; };
  const h = { 'x-bare-signature': signed.header };
  eq(await go({}, h), [200, { body: { a: LAO }, raw: body }]);
  is((await go({}, h, `${body} `))[0], 401);
  is((await go({}, {}))[0], 401);
  is((await go({ secret: ['new', 'k'] }, h))[0], 200);
  is((await go({ secret: 'other' }, h))[0], 401);
  const old = { 'x-bare-signature': (await signWebhookPayload(body, 'k', now - 400)).header };
  eq([(await go({}, old))[0], (await go({ toleranceSec: 500 }, old))[0]], [401, 200]);
  is((await go({ header: 'x-hub-signature-256' }, { 'x-hub-signature-256': `sha256=${hmac('k', body)}` }))[0], 200);
  is((await go({ header: 'X-Sig', format: 'hex' }, { 'x-sig': hmac('k', body) }))[0], 200);
  is((await go({ maxBytes: 5 }, h))[0], 413);
  eq((await go({ parseJson: false }, h))[1], { body: null, raw: body });
  const text = 'not json';
  is((await go({}, { 'x-bare-signature': (await signWebhookPayload(text, 'k')).header }, text))[0], 400);
});
webhooks({ covers: ['signWebhookPayload', 'verifyWebhook', 'verifyWebhook.{secret,header,format,toleranceSec,maxBytes,parseJson}'], kind: 'wrong-input', name: 'no secret is an error at the start; no header text and no wrong option lets a body in' }, async (t) => {
  await each([undefined, null, '', [], [''], 0], (secret) => failsWith(() => t.lib.verifyWebhook({ secret }), /secret/));
  const body = '{}';
  const go = async (o: any, sig: string) => (await through(t, t.lib.verifyWebhook({ secret: 'k', ...o }), { method: 'POST', headers: { 'x-bare-signature': sig }, body })).status;
  await each([...sendable.map((s) => Buffer.from(s).toString('latin1').replace(/[\0\r\n]/g, ' ')), 't=1,v1=', 't=,v1=a', `t=NaN,v1=${hmac('k', `NaN.${body}`)}`, `t=1e9,v1=${hmac('k', `1000000000.${body}`)}`, 'v1=a,'.repeat(600)], async (s) => is(await go({}, s), 401));
  for (const o of ['header', 'format', 'toleranceSec', 'maxBytes', 'parseJson']) await each(WRONG, async (v) => { let s: number; try { s = await go({ [o]: v }, 't=1,v1=ab'); } catch (e) { ok(e instanceof Error); return; } ok(s >= 400); });
});
webhooks({ covers: ['sendWebhook', 'sendWebhook.{secret,header,headers,retries,backoffMs,timeoutMs,fetchImpl,allowRedirects,allowPrivateIps}'], kind: 'basic', name: 'signs, retries 5xx and 429, not 4xx; timeout; redirects and private addresses only when allowed' }, async (t) => {
  const { sendWebhook, verifyWebhook } = t.lib;
  const { BareJS } = await t.load('');
  const seen: any[] = []; let status = 200;
  const app = new BareJS().post('/in', verifyWebhook({ secret: 'k', header: 'x-s' }), (c: any) => { seen.push([c.body, c.req.headers.get('x-a')]); return c.status(status).json({}); })
    .post('/move', () => new Response(null, { status: 307, headers: { location: '/in' } })).post('/slow', () => sleep(400).then(() => 1));
  const url = await t.serve(app);
  const o = { secret: 'k', header: 'x-s', headers: { 'x-a': '1' }, retries: 2, backoffMs: 1, allowPrivateIps: true };
  eq(await sendWebhook(`${url}/in`, { a: LAO }, o), { ok: true, status: 200, attempts: 1 });
  eq(seen, [[{ a: LAO }, '1']]);
  status = 503;
  eq(await sendWebhook(`${url}/in`, {}, o), { ok: false, status: 503, attempts: 3 });
  status = 429;
  is((await sendWebhook(`${url}/in`, {}, o)).attempts, 3);
  status = 404;
  is((await sendWebhook(`${url}/in`, {}, o)).attempts, 1);
  status = 200;
  eq([(await sendWebhook(`${url}/move`, {}, o)).ok, (await sendWebhook(`${url}/move`, {}, { ...o, allowRedirects: true })).ok], [false, true]);
  const start = Date.now();
  is((await sendWebhook(`${url}/slow`, {}, { ...o, timeoutMs: 100, retries: 0 })).ok, false);
  ok(Date.now() - start < 350);
  await failsWith(() => sendWebhook(`${url}/in`, {}, { ...o, allowPrivateIps: undefined }), /private|blocked|allowPrivateIps/i);
  const asked: any[] = [];
  eq(await sendWebhook('https://x.test/', 'text', { secret: 'k', fetchImpl: async (u: any, i: any) => { asked.push([u, i.body]); return new Response(null, { status: 204 }); } }), { ok: true, status: 204, attempts: 1 });
  eq(asked, [['https://x.test/', 'text']]);
});
webhooks({ covers: ['sendWebhook', 'sendWebhook.{secret,headers,retries,backoffMs,timeoutMs,allowPrivateIps}'], kind: 'wrong-input', name: 'no other protocol, no private address in any spelling' }, async (t) => {
  const { sendWebhook } = t.lib;
  await each([...TEXTS, 'file:///etc/passwd', 'ftp://x.test'], (u) => failsWith(() => sendWebhook(u, {}, { secret: 'k', retries: 0 }), /./));
  await each(['127.0.0.1', '127.1', '2130706433', '0x7f000001', '0177.0.0.1', '[::1]', '[::ffff:127.0.0.1]', 'localhost', '10.0.0.1', '169.254.169.254', '0.0.0.0', 'localhost.'], (h) => failsWith(() => sendWebhook(`http://${h}:9/`, {}, { secret: 'k', retries: 0 }), /private|blocked|reserved|allowPrivateIps/i));
  const fetchImpl = async () => new Response(null, { status: 204 });
  for (const o of ['retries', 'backoffMs', 'timeoutMs']) await each([null, -1, 0], async (v) => ok((await sendWebhook('https://x.test', {}, { secret: 'k', fetchImpl, [o]: v })).ok));
  await failsWith(() => sendWebhook('https://x.test', {}, { secret: '', fetchImpl }), /./);
});
webhooks({ covers: ['sendWebhook.retries'], kind: 'wrong-input', name: 'a number of retries that is not a number still sends once' }, async (t) => {
  let sent = 0;
  try { await t.lib.sendWebhook('https://x.test', {}, { secret: 'k', retries: Number(undefined), fetchImpl: async () => { sent++; return new Response(null, { status: 204 }); } }); } catch { return; }
  is(sent, 1);
});

// ── metrics, devtools ───────────────────────────────────────────────────────
checksOf('metrics')({ covers: ['metrics', 'metrics.{path,prefix,buckets,maxRoutes}', 'metrics().{incCounter,setGauge}()'], kind: 'basic', name: 'counts by route, histogram, own counters' }, async (t) => {
  const m = t.lib.metrics({ path: '/m', prefix: 'my_', buckets: [0.5, 9], maxRoutes: 1 });
  const app = new t.App().use(m).get('/u/:id', () => 1).get('/w/*', () => 1);
  for (const p of ['/u/1', '/u/2', '/w/a', '/w/b']) await app.request(p);
  m.incCounter('jobs', 'Jobs done', { q: `${LAO}"\\\n` }, 2);
  m.incCounter('jobs', 'Jobs done', { q: `${LAO}"\\\n` });
  m.setGauge('heat', 'Heat', 7.5);
  m.setGauge('heat', 'Heat', 3);
  const r = await app.request('/m');
  const lines: string[] = (await r.text()).split('\n');
  ok(r.headers.get('content-type')!.startsWith('text/plain'));
  const line = (re: RegExp) => lines.find((l) => re.test(l)) ?? `none like ${re}`;
  ok(/ 2$/.test(line(/^my_http_requests_total\{.*path="\/u\/:id"/)), lines.slice(0, 9).join('|'));
  ok(/ 2$/.test(line(/^my_http_request_duration_seconds_bucket\{.*\/u\/:id.*le="9"/)) && !lines.some((l) => l.includes('le="0.005"')));
  ok(/ 3$/.test(line(/^my_jobs\{/)) && line(/^my_jobs\{/).includes(`${LAO}\\"\\\\\\n`), line(/^my_jobs/));
  is(line(/^my_heat /), 'my_heat 3');
  is((await new t.App().use(t.lib.metrics('/own')).request('/own')).status, 200);
  is((await new t.App().use(t.lib.metrics()).request('/metrics')).status, 200);
});
checksOf('metrics')({ covers: ['metrics', 'metrics.{path,prefix,buckets,maxRoutes}', 'metrics().{incCounter,setGauge}()'], kind: 'wrong-input', name: 'text of a client or an option never breaks a line; unknown paths do not fill the memory' }, async (t) => {
  const m = t.lib.metrics();
  const app = new t.App().use(m).get('/', () => 1);
  await each(sendable, (s) => app.request(`/${encodeURIComponent(s)}`));
  await each(TEXTS, (s) => { try { m.incCounter('ok_name', s, { l: s }); m.setGauge('g', s, NaN, { l: s }); } catch (e) { ok(e instanceof Error); } });
  const body: string = await (await app.request('/metrics')).text();
  await each(body.split('\n'), (l) => ok(l === '' || l.startsWith('# ') || /^[a-zA-Z_:][\w:]*(\{.*\})? (-?[\d.e+-]+|NaN|[+-]Inf)$/.test(l), l));
  await wrongOptions(['path', 'prefix', 'buckets', 'maxRoutes'], (o) => new t.App().use(t.lib.metrics(o)).get('/', () => 1).request('/'));
});
const devtools = checksOf('devtools');
devtools({ covers: ['devtools', 'devtools.{path,enabled,maxEntries,redactHeaders,showHeaders,allowReplay,allowedHosts}'], kind: 'basic', name: 'page, last requests, redaction, replay, off in production' }, async (t) => {
  env(t, 'NODE_ENV', 'development');
  let n = 0;
  const app = new t.App().use(t.lib.devtools({ path: '/dev', maxEntries: 10, redactHeaders: ['x-mine'], showHeaders: ['x-ok'] })).get('/a', () => ++n).get('/b', () => 1);
  const url = await t.serve(app);
  for (const p of ['/b', ...Array(10).fill('/a')]) await fetch(url + p, { headers: { 'x-mine': 'SECRET1', authorization: 'SECRET2', cookie: 'SECRET3', 'x-ok': 'seen' } }).then((r) => r.text());
  is((await fetch(`${url}/dev`)).headers.get('content-type')?.startsWith('text/html'), true);
  const text = await (await fetch(`${url}/dev/api/state`)).text();
  ok(text.includes('seen') && !text.includes('SECRET') && !text.includes('"GET","path":"/b","status"'), text.slice(0, 300));
  const replay = (o = url) => fetch(`${o}/dev/api/replay`, jsonInit({ method: 'GET', path: '/a' }, { origin: o }));
  is((await replay()).status, 200);
  is(n, 11);
  const off = await t.serve(new t.App().use(t.lib.devtools({ path: '/dev', allowReplay: false })).get('/a', () => 1));
  is((await replay(off)).status, 404);
  const named = new t.App().use(t.lib.devtools({ allowedHosts: ['myapp.local'] }));
  is((await named.request('/__bare', { headers: { host: 'myapp.local:3000' } })).status, 200);
  is((await named.request('/__bare', { headers: { host: 'evil.test' } })).status, 403);
  is((await new t.App().use(t.lib.devtools({ enabled: false })).request('/__bare')).status, 404);
  env(t, 'NODE_ENV', 'production');
  is((await new t.App().use(t.lib.devtools()).request('/__bare')).status, 404);
  ok((await new t.App().use(t.lib.devtools({ enabled: true })).request('/__bare')).status !== 404);
});
devtools({ covers: ['devtools', 'devtools.{path,enabled,maxEntries,redactHeaders,showHeaders,allowReplay,allowedHosts}'], kind: 'wrong-input', name: 'strange options, replay of another host or method, markup in a path' }, async (t) => {
  env(t, 'NODE_ENV', 'development');
  await wrongOptions(['path', 'enabled', 'maxEntries', 'redactHeaders', 'allowReplay', 'allowedHosts'], (o) => new t.App().use(t.lib.devtools(o)).get('/', () => 1).request('/'));
  const url = await t.serve(new t.App().use(t.lib.devtools()).get('/', () => 1));
  await each(['http://169.254.169.254/', '//evil.test/', '\\\\evil', '/%zz', null, 5, {}, ''], async (path: any) => { const r = await fetch(`${url}/__bare/api/replay`, jsonInit({ method: 'GET', path }, { origin: url })); ok(r.status < 500 || r.status === 502, String(r.status)); });
  ok((await fetch(`${url}/__bare/api/replay`, jsonInit({ method: 'CONNECT', path: '/' }, { origin: url }))).status >= 400);
  ok((await fetch(`${url}/__bare/api/replay`, jsonInit({ method: 'GET', path: '/' }, { origin: 'https://evil.test' }))).status >= 400);
});

// ── ai ──────────────────────────────────────────────────────────────────────
const ai = checksOf('ai');
const events = (text: string) => text.trim().split('\n\n').map((b) => { const [e, d] = b.split('\ndata: '); return [e!.replace('event: ', ''), JSON.parse(d!)]; });
ai({ covers: ['aiStream', 'aiStream.{headers,status}', 'aiStream(emit).{text,json,toolCall,toolResult,usage,error,done}()', 'aiStream(emit).signal', 'aiDataStream', 'aiDataStream.{headers,status}', 'aiDataStream(emit).{text,data,error,toolCall,toolResult,finish}()', 'aiDataStream(emit).signal'], kind: 'basic', name: 'every event in its documented form; the signal ends with the client' }, async (t) => {
  const { aiStream, aiDataStream } = t.lib;
  const r = aiStream((e: any) => { e.text(LAO); e.json({ a: 1 }); e.toolCall({ id: '1', name: 'n', arguments: {} }); e.toolResult({ id: '1', result: 2 }); e.usage({ totalTokens: 3 }); e.error('m', 'c'); e.done(); e.text('after'); }, { status: 201, headers: { 'x-a': '1' } });
  eq([r.status, r.headers.get('x-a'), r.headers.get('content-type')], [201, '1', 'text/event-stream; charset=utf-8']);
  eq(events(await r.text()), [['text', { delta: LAO }], ['json', { a: 1 }], ['tool_call', { id: '1', name: 'n', arguments: {} }], ['tool_result', { id: '1', result: 2 }], ['usage', { totalTokens: 3 }], ['error', { message: 'm', code: 'c' }], ['done', { ok: true }]]);
  const d = aiDataStream((e: any) => { e.text(`${LAO}\n`); e.data({ a: 1 }); e.toolCall({ toolCallId: '1', toolName: 'n', args: {} }); e.toolResult({ toolCallId: '1', result: 2 }); e.error('m'); e.finish({ finishReason: 'length', usage: { totalTokens: 3 } }); }, { status: 202, headers: { 'x-a': '1' } });
  eq([d.status, d.headers.get('x-a'), d.headers.get('x-vercel-ai-data-stream')], [202, '1', 'v1']);
  eq((await d.text()).trim().split('\n').map((l: string) => [l[0], JSON.parse(l.slice(2))]), [['0', `${LAO}\n`], ['2', [{ a: 1 }]], ['9', { toolCallId: '1', toolName: 'n', args: {} }], ['a', { toolCallId: '1', result: 2 }], ['3', 'm'], ['d', { finishReason: 'length', usage: { totalTokens: 3 } }]]);
  for (const make of [aiStream, aiDataStream]) {
    let signal: any;
    const s = make(async (e: any) => { signal = e.signal; e.text('x'); await sleep(200); });
    const reader = s.body.getReader();
    await reader.read();
    is(signal.aborted, false);
    await reader.cancel();
    is(signal.aborted, true);
  }
});
ai({ covers: ['aiStream', 'aiDataStream', 'aiStream(emit).{text,json,error,toolCall}()', 'aiDataStream(emit).{text,data,error}()'], kind: 'wrong-input', name: 'no text can forge an event; a producer that throws ends with an error event; no detail in production' }, async (t) => {
  const { aiStream, aiDataStream } = t.lib;
  const bad = [...TEXTS, 'x\n\nevent: done\ndata: {}', '0:"x"\n'];
  await each(bad, async (s) => {
    eq(events(await aiStream((e: any) => { e.text(s); }).text()), [['text', { delta: s }], ['done', { ok: true }]]);
    eq((await aiDataStream((e: any) => { e.text(s); }).text()).trim().split('\n').length, 2);
  });
  const loop: any = {}; loop.loop = loop;
  await aiStream((e: any) => { e.json(loop); }).text();
  const boom = async () => { throw new Error('secret detail'); };
  env(t, 'NODE_ENV', 'development');
  ok((await aiStream(boom).text()).startsWith('event: error') && (await aiDataStream(boom).text()).startsWith('3:'));
  env(t, 'NODE_ENV', 'production');
  ok(!(await aiStream(boom).text()).includes('secret') && !(await aiDataStream(boom).text()).includes('secret'));
});
const bytesOf = (text: string, size: number) => { const b = Buffer.from(text); return new ReadableStream({ start(c) { for (let i = 0; i < b.length; i += size) c.enqueue(new Uint8Array(b.subarray(i, i + size))); c.close(); } }); };
ai({ covers: ['parseOpenAISSE'], kind: 'basic', name: 'text, tool calls, end and usage, cut at any byte' }, async (t) => {
  const data = (o: any) => `data: ${JSON.stringify(o)}\r\n\r\n`;
  const text = `: ping\n\n${data({ choices: [{ delta: { content: LAO } }] })}${data({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'i', function: { name: 'f', arguments: '{' } }] } }] })}${data({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 } })}data: [DONE]\n\n${data({ choices: [{ delta: { content: 'after' } }] })}`;
  for (const size of [1, 7, 9999]) {
    const out: any[] = [];
    for await (const c of t.lib.parseOpenAISSE(bytesOf(text, size))) out.push(c);
    eq(out, [{ text: LAO }, { toolCalls: [{ index: 0, id: 'i', name: 'f', arguments: '{' }] }, { finishReason: 'stop', usage: { promptTokens: 1, completionTokens: 2, totalTokens: 3 } }]);
  }
});
ai({ covers: ['parseOpenAISSE'], kind: 'wrong-input', name: 'nothing, broken JSON and other shapes give no chunk' }, async (t) => {
  await each([null, ...sendable.map((s) => bytesOf(`data: ${s}\n\ndata: null\n\ndata: {"choices":5}\n\n${s}`, 5))], async (b) => { for await (const c of t.lib.parseOpenAISSE(b)) ok(false, JSON.stringify(c)); });
});

// ── otel ────────────────────────────────────────────────────────────────────
const otel = checksOf('otel');
const span = (path = '/a') => ({ traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), traceparent: '', method: 'GET', path, status: 200, durationMs: 5 });
const collector = () => { const got: any[] = []; return { got, fetchImpl: async (url: any, init: any) => { got.push({ url: String(url), h: new Headers(init.headers), body: JSON.parse(init.body) }); return new Response('{}'); } }; };
otel({ covers: ['createOtlpExporter', 'createOtlpExporter.{url,serviceName,serviceVersion,headers,batchSize,flushIntervalMs,fetchImpl,onError}', 'createOtlpExporter().{record,flush,stop}()', 'createOtlpExporter().buffered', 'otel', 'otel.{setResponseHeader,url,serviceName,serviceVersion,headers,batchSize,flushIntervalMs,fetchImpl,onError}', 'otel().exporter', 'otel().{flush,stop}()'], kind: 'basic', name: 'exports in batches, by time, on stop; reports errors; one span per request' }, async (t) => {
  const c = collector();
  const o = { url: 'http://c.test/v1/traces', serviceName: LAO, serviceVersion: '3', headers: { 'x-team': 't' }, batchSize: 2, flushIntervalMs: 0, fetchImpl: c.fetchImpl };
  const e = t.lib.createOtlpExporter(o);
  e.record(span());
  eq([e.buffered, c.got.length], [1, 0]);
  e.record(span('/b'));
  await until(() => c.got.length === 1);
  is(e.buffered, 0);
  const res = c.got[0].body.resourceSpans[0];
  const attr = (list: any[], k: string) => list.find((a) => a.key === k)?.value.stringValue;
  eq([c.got[0].url, c.got[0].h.get('x-team'), attr(res.resource.attributes, 'service.name'), attr(res.resource.attributes, 'service.version')], ['http://c.test/v1/traces', 't', LAO, '3']);
  const s = res.scopeSpans[0].spans;
  eq([s.length, s[0].traceId, s[0].spanId, BigInt(s[0].endTimeUnixNano) - BigInt(s[0].startTimeUnixNano) > 3_000_000n], [2, 'a'.repeat(32), 'b'.repeat(16), true]);
  e.record(span());
  is(await e.flush(), true);
  e.record(span());
  await e.stop();
  is(c.got.length, 3);
  const timed = t.lib.createOtlpExporter({ ...o, batchSize: 99, flushIntervalMs: 20 });
  timed.record(span());
  await until(() => c.got.length === 4, 500);
  await timed.stop();
  const errors: any[] = [];
  const bad = t.lib.createOtlpExporter({ ...o, onError: (x: any) => errors.push(String(x)), fetchImpl: async () => new Response('', { status: 500 }) });
  bad.record(span());
  is(await bad.flush(), false);
  ok(errors.length === 1 && errors[0].includes('500'));
  const mw = t.lib.otel({ ...o, batchSize: 99, onError: () => {} });
  ok((await through(t, mw)).headers.get('traceparent'));
  is((await through(t, t.lib.otel({ ...o, setResponseHeader: false }))).headers.get('traceparent'), null);
  is(mw.exporter.buffered, 1);
  await mw.flush();
  is(c.got.length, 5);
  await through(t, mw);
  await mw.stop();
  is(c.got.length, 6);
});
otel({ covers: ['createOtlpExporter', 'createOtlpExporter.{batchSize,flushIntervalMs,fetchImpl,onError}', 'createOtlpExporter().{record,flush}()', 'otel', 'otel.{batchSize,setResponseHeader,fetchImpl,onError}'], kind: 'wrong-input', name: 'a collector that is down never breaks a request; strange options and paths' }, async (t) => {
  const down = async () => { throw new Error('down'); };
  const mw = t.lib.otel({ url: 'http://c.test', fetchImpl: down, batchSize: 1, flushIntervalMs: 0 });
  is((await through(t, mw)).status, 200);
  await each(sendable, async (s) => is((await through(t, mw, {}, () => 1, `/${encodeURIComponent(s)}`)).status, 200));
  for (const o of ['batchSize', 'flushIntervalMs', 'setResponseHeader', 'headers', 'serviceName']) await each([undefined, null, 0, -1, NaN, '', LAO], async (v) => { const c = collector(); const m = t.lib.otel({ url: 'http://c.test', fetchImpl: c.fetchImpl, [o]: v }); is((await through(t, m)).status, 200); await m.exporter.stop(); ok(c.got.length === 1 || o === 'headers', `${o}: ${c.got.length} exports`); });
});

// ── Platform adapters ───────────────────────────────────────────────────────
checksOf('aws-lambda')({ covers: ['awsLambda'], kind: 'basic', name: 'HTTP API v2, REST v1 and ALB events, binary bodies, cookies' }, async (t) => {
  const app = new t.App().post('/p', async (c: any) => { c.setCookie('a', '1'); c.setCookie('b', '2'); return c.json({ q: c.query, b: await c.req.text(), h: c.req.headers.get('x-h'), k: c.req.headers.get('cookie') }); }).get('/bin', () => new Response(new Uint8Array([0, 255]), { headers: { 'content-type': 'image/png' } }));
  const run = t.lib.awsLambda(app);
  const v2 = await run({ version: '2.0', rawPath: '/p', rawQueryString: 'x=1', cookies: ['c=1', 'd=2'], headers: { 'x-h': 'h', host: 'l.test' }, requestContext: { http: { method: 'POST', path: '/p' } }, body: Buffer.from(LAO).toString('base64'), isBase64Encoded: true });
  eq([v2.statusCode, JSON.parse(v2.body), v2.cookies?.length], [200, { q: { x: '1' }, b: LAO, h: 'h', k: 'c=1; d=2' }, 2]);
  const v1 = await run({ httpMethod: 'POST', path: '/p', queryStringParameters: { x: '1' }, multiValueQueryStringParameters: { x: ['1'] }, headers: { 'x-h': 'h' }, multiValueHeaders: { 'x-h': ['h'] }, body: LAO, requestContext: {} });
  eq([v1.statusCode, JSON.parse(v1.body).b, JSON.parse(v1.body).q, v1.multiValueHeaders?.['set-cookie']?.length], [200, LAO, { x: '1' }, 2]);
  const alb = await run({ httpMethod: 'GET', path: '/bin', headers: {}, body: null, requestContext: { elb: { targetGroupArn: 'x' } } });
  eq([alb.isBase64Encoded, alb.body], [true, 'AP8=']);
});
checksOf('aws-lambda')({ covers: ['awsLambda'], kind: 'wrong-input', name: 'incomplete events are answered' }, async (t) => {
  capture(t, 'error');
  const run = t.lib.awsLambda(new t.App().get('/', () => 1));
  await each([{}, { rawPath: LAO }, { rawPath: '//evil.test/x' }, { path: '/%zz', httpMethod: 'GET', headers: null }, { httpMethod: 'POST', path: '/', body: '*', isBase64Encoded: true }, { rawPath: '/', headers: { host: 'a b' } }], async (e: any) => { const r = await run(e); ok(typeof r.statusCode === 'number' && r.statusCode < 500, String(r.statusCode)); });
});
checksOf('cloudflare-pages')({ covers: ['cloudflarePages'], kind: 'basic', name: 'passes request, env and waitUntil' }, async (t) => {
  const { BareEdge } = await t.load('edge');
  const waited: any[] = [];
  const app = new BareEdge().get('/', (c: any) => { c.executionCtx.waitUntil(Promise.resolve(1)); return { key: c.env.KEY }; });
  const r = await t.lib.cloudflarePages(app)({ request: new Request('http://x.test/'), env: { KEY: LAO }, params: {}, waitUntil: (p: any) => waited.push(p), next: async () => new Response(), data: {} });
  eq([r.status, await r.json(), waited.length], [200, { key: LAO }, 1]);
});
checksOf('netlify')({ covers: ['handle'], kind: 'basic', name: 'passes request, context and address' }, async (t) => {
  const { BareEdge } = await t.load('edge');
  const waited: any[] = [];
  const app = new BareEdge().get('/', (c: any) => { c.executionCtx?.waitUntil(Promise.resolve(1)); return { ok: LAO }; });
  const r = await t.lib.handle(app)(new Request('http://x.test/'), { ip: '1.2.3.4', waitUntil: (p: any) => waited.push(p) });
  eq([r.status, await r.json(), waited.length], [200, { ok: LAO }, 1]);
});
for (const [module, name] of [['cloudflare-pages', 'cloudflarePages'], ['netlify', 'handle']] as const) checksOf(module)({ covers: [name], kind: 'wrong-input', name: 'an empty platform context and odd paths are answered' }, async (t) => {
  const { BareEdge } = await t.load('edge');
  const run = t.lib[name](new BareEdge().get('/', () => 1));
  await each(['/', ...sendable.map((s) => `/${encodeURIComponent(s)}`), '//x'], async (p) => { const request = new Request(`http://x.test${p}`); const r = await (module === 'netlify' ? run(request) : run({ request })); ok(r.status < 500, String(r.status)); });
});
