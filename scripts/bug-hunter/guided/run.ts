import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

/**
 * bun scripts/bug-hunter/guided/run.ts [--target=jwt,url] [--seconds=60] [--corpus=dir]
 *
 * Fuzzing led by the lines that an input reaches, with Jazzer.js on Node.js. An input that breaks a rule of targets.ts is
 * written to the folder that is printed at the end. The corpus is kept when --corpus is given.
 */
const arg = (name: string, other: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? other;

const SEEDS: Record<string, Array<string | Uint8Array>> = {
  protobuf: [Buffer.from('08011202616218012100000000000000f03f2d0000803f3001380245010000004a020801520201025a050a01611001620161', 'hex')],
  frames: [Buffer.from('02000000000161000000000262630100000000', 'hex')],
  multipart: ['\x05~\ncontent-disposition: form-data; name="a"\n\n1\n~\ncontent-disposition: form-data; name="f"; filename="x.txt"\ncontent-type: text/plain\n\nfile\n~--\n', '\x01~\nContent-Disposition: form-data; name="a"; filename*=UTF-8\'\'%41.txt\n\n\n~--'],
  schema: ['{"id":3,"name":"abc","n":-5.4,"tags":["ab",null,7],"map":{"a":true},"tuple":[1,"x"],"deep":{"a":true}}', '{"id":0,"name":"\\u0e81"}', '{"id":3,"name":"a","tags":["a","a",7]}', '{"id":3,"name":"a","tags":["a",["b"]],"n":-5.5}'],
  url: ['a/1/b?a=1&a=%202+3&b', 'w/x/../y//%2e%2e/%2F?__proto__=1', 'a/%E0%BA%A5?a[]=1#x'],
  cookie: ['a=1; s=1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA; b="x y"; c=%20;d', '__proto__=1; =2; a=b=c'],
  jwt: ['\x01{"alg":"HS256","typ":"JWT"}\n{"sub":"1","exp":99999999999,"nbf":1,"iat":1}', '\x01{"alg":"none","crit":["x"],"b64":false}\n{"exp":"1","aud":["a"]}', '\x00a.b.c'],
  // The first letter of a line stands for the name of a header, see NAMES in targets.ts
  headers: ['\x01dgzip;q=0.5, br;q=0, *', '\x00fbytes=0-5', '\x00fbytes=-5\ng"x"', '\x02nBasic dTpw', '\x01eW/"a", "b,c"\nihttp://a.test\nj1.2.3.4, ::1', '\xc8ihttp://a.test\nqGET\nrx-a, x-b', '\x00hMon, 28 Dec 2026 00:00:00 GMT']
};

const seconds = Number(arg('seconds', '60'));
const names = arg('target', Object.keys(SEEDS).join(',')).split(',');
const work = mkdtempSync(join(tmpdir(), 'barejs-guided-'));
const node = process.env.NODE_BIN ?? 'node';
// Not in package.json: it brings 99 packages that nothing else here needs
const JAZZER = '@jazzer.js/core@4.0.0';
const tools = resolve(arg('tools', join(tmpdir(), 'barejs-jazzer-4.0.0')));
const jazzer = join(tools, 'node_modules/@jazzer.js/core/dist/cli.js');
if (!existsSync(jazzer)) {
  mkdirSync(tools, { recursive: true });
  if (spawnSync('npm', ['install', '--prefix', tools, '--no-save', '--ignore-scripts', '--no-audit', '--no-fund', JAZZER], { stdio: 'inherit', shell: process.platform === 'win32' }).status !== 0) throw new Error(`npm could not install ${JAZZER}`);
}

// One CommonJS file: Jazzer.js counts the lines of what `require()` loads
const built = await Bun.build({ entrypoints: [join(import.meta.dir, 'targets.ts')], outdir: work, target: 'node', format: 'cjs', naming: 'targets.cjs' });
if (!built.success) throw new AggregateError(built.logs, 'the targets cannot be bundled');
mkdirSync(join(work, 'root/file'), { recursive: true });
writeFileSync(join(work, 'root/file/package.json'), JSON.stringify({ name: 'x', text: 'a'.repeat(500) }));

let bad = 0;
for (const name of names) {
  if (!SEEDS[name]) throw new Error(`No target "${name}". There are: ${Object.keys(SEEDS).join(', ')}`);
  const corpus = resolve(arg('corpus', join(work, 'corpus')), name);
  const found = join(work, `found-${name}`);
  mkdirSync(corpus, { recursive: true });
  mkdirSync(found);
  SEEDS[name]!.forEach((seed, i) => writeFileSync(join(corpus, `seed-${i}`), typeof seed === 'string' ? Buffer.from(seed, 'latin1') : seed));
  const child = spawn(node, [jazzer, join(work, 'targets.cjs'), corpus, '-f', name, '-i', 'targets.cjs', '--timeout', '5000',
    // Its detectors replace functions of node:fs, and `realpathSync.native` is lost. targets.ts looks at prototypes itself.
    '--disableBugDetectors=.*', '--', `-max_total_time=${seconds}`, '-max_len=600', `-artifact_prefix=${found}/`, '-print_final_stats=1'], {
    cwd: work, env: { ...process.env, GUIDED_ROOT: join(work, 'root') }
  });
  let log = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (d) => { log = (log + d).slice(-20_000); });
  const code = await new Promise((done) => child.on('close', done));
  const runs = /stat::number_of_executed_units:\s*(\d+)/.exec(log)?.[1] ?? '?';
  const lines = [...log.matchAll(/cov: (\d+)/g)].at(-1)?.[1] ?? '?';
  console.log(`${code === 0 ? '✅' : '❌'} ${name}: ${runs} inputs, ${lines} branches, ${readdirSync(corpus).length} kept`);
  if (code === 0) continue;
  bad++;
  console.log(log.split('\n').filter((l) => /==.*(ERROR|Uncaught)|^\w*Error|^ {4}at /.test(l)).slice(0, 12).join('\n') || log.slice(-3000));
  for (const file of readdirSync(found)) console.log(`   ${join(found, file)}: ${JSON.stringify(readFileSync(join(found, file)).toString('latin1'))}`);
}
if (bad > 0) process.exitCode = 1;
