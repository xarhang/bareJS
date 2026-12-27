import net from 'node:net';
import { pathToFileURL } from 'node:url';
const dist = process.argv[2], p = +process.argv[3];
const { BareJS } = await import(pathToFileURL(dist + '/dist/index.js').href);
const app = new BareJS();
app.post('/text', async c => c.text(String((await c.req.text()).length)));
app.post('/json-body', async c => c.text(String((await c.jsonBody(1_000_000)).length)));
const isBun = !!process.versions.bun, isDeno = !!process.versions.deno;
await app.listen(p, '127.0.0.1', undefined, (isBun||isDeno) ? { maxRequestBodySize: 100_000 } : { engine: 'http', maxRequestBodySize: 100_000 });
// OLD harness: blast 120,000 one-byte chunks, keep writing, socket.end, read reply only at close.
const old = (path, ct, n) => new Promise(res => {
  const s = net.connect(p, '127.0.0.1'); let reply = '';
  s.on('data', d => reply += d.toString('latin1'));
  s.on('error', () => {});
  s.on('close', () => res(reply.split('\r\n')[0] || 'NO REPLY/CLOSE'));
  s.write(`POST ${path} HTTP/1.1\r\nHost: a.test\r\nContent-Type: ${ct}\r\nTransfer-Encoding: chunked\r\n\r\n`);
  (async () => { const b = Buffer.alloc(n, 120), B = 4096;
    for (let i = 0; i < b.length; i += B) { const parts = [];
      for (let j = i; j < Math.min(i+B, b.length); j++) parts.push(Buffer.from(`1\r\n${String.fromCharCode(b[j])}\r\n`, 'latin1'));
      if (!s.write(Buffer.concat(parts))) await new Promise(r => s.once('drain', r)); }
    s.end('0\r\n\r\n'); })();
  setTimeout(() => { if (!reply) { try { s.destroy(); } catch {} res('TIMEOUT/HANG'); } }, 15000);
});
let pass = 0, fail = 0;
for (let i = 0; i < 5; i++) for (const [lab, path, ct] of [['text','/text','text/plain'],['json','/json-body','application/json']]) {
  const st = await old(path, ct, 120000); const ok = st.startsWith('HTTP/1.1 413');
  console.log(`run${i} ${lab} => ${st} ${ok ? 'OK' : 'FAIL'}`); ok ? pass++ : fail++;
}
console.log(`SUMMARY node=${process.version} pass=${pass} fail=${fail}`);
process.exit(fail ? 1 : 0);
