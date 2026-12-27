import { mkdirSync, mkdtempSync, writeFileSync, realpathSync } from 'node:fs';
import { execSync, spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { BareJS, file, staticFile } from '../src';
const win = process.platform === 'win32';
for (const base of [realpathSync.native(tmpdir()), process.cwd()]) {
  const dir = mkdtempSync(join(base, 'probe-'));
  mkdirSync(join(dir, 'administrator')); mkdirSync(join(dir, '.git'));
  writeFileSync(join(dir, 'administrator', 'secret.html'), 'SECRET'); writeFileSync(join(dir, '.environment'), 'DOTENV'); writeFileSync(join(dir, '.env'), 'DOTENV'); writeFileSync(join(dir, '.git', 'config'), 'GIT');
  writeFileSync(join(dir, 'café.txt'), 'CAFE');
  if (win) console.log(execSync(`cmd /c dir /x /a "${dir}"`).toString());
  const app = new BareJS(); app.get('/administrator/*', (c: any) => c.status(401).send('no')); app.get('/*', staticFile(dir));
  for (const p of ['/administrator/secret.html', '/ADMINISTRATOR/secret.html', '/administrator./secret.html', '/administrator%20/secret.html', '/ADMINI~1/secret.html', '/ADMINI~1/SECRET~1.HTM', '/ENV~1', '/ENVIRO~1', '/GIT~1/config', '/x/administrator/secret.html',
    '/administrator::$INDEX_ALLOCATION/secret.html', '/administrator:$I30:$INDEX_ALLOCATION/secret.html', '/cafe%CC%81.txt', '/caf%C3%A9.txt', '/caf%C3%A9.txt.', '/caf%C3%A9.txt::$DATA', '/nul', '/con', '/com1', '/aux.html', '/C:/Windows/win.ini', '/C:Windows/win.ini', '/%5C%5Clocalhost/c$/Windows/win.ini', '/%5C%5C.%5CC:/Windows/win.ini', '/%3F%3F/C:/Windows/win.ini']) {
    const r: any = await Promise.race([app.fetch(new Request(`http://x${p}`)), new Promise((r) => setTimeout(() => r({ status: 'HANG', text: async () => '' }), 3000))]);
    console.log(base.slice(0, 2), 'static', p, r.status, JSON.stringify((await r.text()).slice(0, 40)));
  }
  for (const n of ['ENV~1', 'ENVIRO~1', 'GIT~1/config', 'CAFÉ.txt', 'café.txt', 'café.txt.', '.env ', 'nul', 'con', 'C:/Windows/win.ini', 'café.txt::$DATA', 'administrator/../ENV~1', 'x:.env', 'file:.env']) {
    try { const r = file(n, { root: dir }); console.log(base.slice(0, 2), 'file', n, r.status, JSON.stringify((await r.text()).slice(0, 40))); } catch (e: any) { console.log('file', n, 'THROWS', e.message); }
  }
  for (const root of [dir.toLowerCase(), dir.toUpperCase()]) console.log('other case of the root', root, file('café.txt', { root }).status, (await staticFile(root)({ req: new Request('http://x/caf%C3%A9.txt'), status: (s: number) => ({ send: (b: string) => new Response(b, { status: s }) }) } as any, () => new Response('', { status: 404 }))).status);
}
for (const [cmd, entry] of [['bun', '../src/index.ts'], ['node', '../dist/node.js']] as const) {
  const f = join(mkdtempSync(join(tmpdir(), 'pc-')), 'a.mjs');
  writeFileSync(f, `import { BareJS } from ${JSON.stringify(new URL(entry, pathToFileURL(import.meta.path)).href)};
  const app = new BareJS(); app.get('/pid', () => String(process.pid)); app.get('/die', () => { setTimeout(() => process.exit(3), 20); return 'x'; });
  await app.listenCluster(23456, 3, '127.0.0.1', { engine: 'http' }); console.log('main ready');`);
  const main = spawn(cmd, [f], { stdio: 'inherit' });
  const pid = async () => { const c = new Map<string, number>(); let bad = 0; for (let i = 0; i < 60; i++) { try { const p = await (await fetch('http://127.0.0.1:23456/pid', { headers: { connection: 'close' } })).text(); c.set(p, (c.get(p) ?? 0) + 1); } catch { bad++; await Bun.sleep(20); } } return [[...c], 'failed', bad]; };
  await Bun.sleep(3000); console.log(cmd, 'before', JSON.stringify(await pid()));
  for (let i = 0; i < 2; i++) { await fetch('http://127.0.0.1:23456/die').catch(() => {}); await Bun.sleep(1500); console.log(cmd, 'after a death', JSON.stringify(await pid())); }
  main.kill(); await Bun.sleep(1500); console.log(cmd, 'left after kill', JSON.stringify(await pid()));
}
process.exit(0);
