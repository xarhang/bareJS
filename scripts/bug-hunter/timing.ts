import { createHmac } from 'node:crypto';
import { BareJS, bareAuth, basicAuth, createToken } from '../../src';

/**
 * bun scripts/bug-hunter/timing.ts [rounds]
 *
 * Does a wrong secret take longer the more of it is right? Both forms of each pair run in turn, in random order, and
 * Welch's t is over about 4.5 when their times differ. The last pair uses `===` on purpose and must be found.
 */
const SECRET = 'a-secret-that-is-long-enough-for-hs256';
const PASSWORD = 'correct-horse-battery-staple';
const rounds = Number(process.argv[2] ?? 40_000);

const app = new BareJS();
app.get('/basic', basicAuth({ user: 'admin', pass: PASSWORD }), (ctx: any) => ctx.text('in'));
app.get('/token', bareAuth(SECRET), (ctx: any) => ctx.text('in'));
app.get('/cookie', (ctx: any) => ctx.json(ctx.getSignedCookie('u', SECRET)));

/** `text` with another letter at `at`, counted from the end when it is negative. */
const wrongAt = (text: string, at: number): string => {
  const i = at < 0 ? text.length + at : at;
  return text.slice(0, i) + (text[i] === 'A' ? 'B' : 'A') + text.slice(i + 1);
};
const send = (path: string, headers: Record<string, string>) => () => app.fetch(new Request(`http://localhost${path}`, { headers }));
const basic = (user: string, pass: string) => send('/basic', { authorization: `Basic ${btoa(`${user}:${pass}`)}` });
const token = await createToken({ sub: '1' }, SECRET);
const cookie = createHmac('sha256', SECRET).update('u=1').digest('base64url');
const long = 'x'.repeat(200_000);
let equal = 0;
const unsafe = (guess: string) => async () => { if (Buffer.from(guess).toString() === Buffer.from(long).toString()) equal++; };

const pairs: Array<[name: string, early: () => unknown, late: () => unknown]> = [
  ['basicAuth(): first or last letter of the password', basic('admin', wrongAt(PASSWORD, 0)), basic('admin', wrongAt(PASSWORD, -1))],
  ['basicAuth(): user or password', basic('root!', PASSWORD), basic('admin', wrongAt(PASSWORD, 0))],
  ['bareAuth(): first or last letter of the signature', send('/token', { authorization: `Bearer ${wrongAt(token, token.lastIndexOf('.') + 1)}` }), send('/token', { authorization: `Bearer ${wrongAt(token, -2)}` })],
  ['getSignedCookie(): first or last letter of the signature', send('/cookie', { cookie: `u=1.${wrongAt(cookie, 0)}` }), send('/cookie', { cookie: `u=1.${wrongAt(cookie, -2)}` })],
  ['=== on a long text, which must differ', unsafe(wrongAt(long, 0)), unsafe(wrongAt(long, -1))]
];

const stats = (times: number[], limit: number) => {
  const kept = times.filter((t) => t <= limit);
  const mean = kept.reduce((sum, t) => sum + t, 0) / kept.length;
  return { mean, n: kept.length, variance: kept.reduce((sum, t) => sum + (t - mean) ** 2, 0) / (kept.length - 1) };
};
for (const [name, early, late] of pairs) {
  for (let i = 0; i < 3000; i++) { await early(); await late(); }
  const times: [number[], number[]] = [[], []];
  for (let i = 0; i < rounds; i++) {
    const first = Math.random() < 0.5 ? 0 : 1;
    for (const which of [first, 1 - first] as Array<0 | 1>) {
      const start = performance.now();
      await (which === 0 ? early : late)();
      times[which].push(performance.now() - start);
    }
  }
  // The slowest tenth is garbage collection and other programs
  const limit = [...times[0], ...times[1]].sort((a, b) => a - b)[Math.floor(1.8 * rounds)]!;
  const [a, b] = [stats(times[0], limit), stats(times[1], limit)];
  const t = (a.mean - b.mean) / Math.sqrt(a.variance / a.n + b.variance / b.n);
  const differs = Math.abs(t) > 4.5;
  const isControl = name.startsWith('===');
  const mark = differs === isControl ? '✅' : isControl ? '⚠️ too noisy to say anything:' : '⚠️ ';
  console.log(`${mark} ${name}: ${((a.mean - b.mean) * 1e6).toFixed(0)} ns of ${(b.mean * 1000).toFixed(2)} µs, t = ${t.toFixed(1)}`);
}
process.exit(0);
