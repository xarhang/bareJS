/** Request bodies, uploads and server-sent events: what is read is exactly what was sent, whatever the chunks. */
import type { Rng } from '../../prng.ts';
import { fail, text, type Area } from '../core.ts';
import { exchange, rawRequest } from '../net.ts';

interface Case {
  kind: 'json' | 'raw' | 'upload' | 'stream' | 'sse' | 'limit'; app: 'bare' | 'edge'; net: boolean;
  doc: string; parts: Array<{ name: string; file: string; data: string; big: number }>; cuts: number[]; reads: string[]; events: Array<{ data: string; event: string; id: string }>; limit: number;
}
const UNSAFE = new Set(['__proto__', 'constructor', 'prototype']);
const clean = (v: any): any => Array.isArray(v) ? v.map(clean) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).filter((k) => !UNSAFE.has(k)).map((k) => [k, clean(v[k])])) : v;
const canon = (v: any): string => JSON.stringify(v, (_, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]])) : x)) ?? 'undefined';
const doc = (r: Rng, depth = 0): any => {
  const k = r.int(0, depth > 4 ? 4 : 7);
  if (k === 0) return r.pick([null, true, false]);
  if (k < 3) return r.pick([0, -0, 1.5, 1e21, 9007199254740993, -1, 1e-7]);
  if (k < 5) return text(r);
  if (k === 5) return Array.from({ length: r.int(0, 4) }, () => doc(r, depth + 1));
  return JSON.parse(`{${Array.from({ length: r.int(0, 4) }, () => `${JSON.stringify(r.bool(0.25) ? r.pick([...UNSAFE]) : text(r, 5))}:${JSON.stringify(doc(r, depth + 1))}`).join(',')}}`);
};

const area: Area<Case> = {
  id: 4, name: 'body', title: 'Bodies, uploads and server-sent events', engines: ['bun', 'http', 'uws'],
  free: ['doc', 'name', 'file', 'data', 'big', 'cuts', 'event', 'id', 'limit'],
  seeds: [
    { kind: 'json', app: 'bare', net: true, doc: '{"a":[null,1,[{"__proto__":{"x":1},"b":{"constructor":1,"\\u0070rototype":2,"ok":3}}]]}', parts: [], cuts: [3], reads: [], events: [], limit: 0 },
    { kind: 'raw', app: 'bare', net: true, doc: '\ufeffA\ufffd', parts: [], cuts: [1, 1, 1], reads: ['rawText', 'rawBytes', 'rawText'], events: [], limit: 0 },
    { kind: 'upload', app: 'bare', net: true, doc: '', parts: [{ name: 'a', file: '', data: '1\r\n--b', big: 0 }, { name: 'f', file: 'x.txt', data: '\r\n', big: 70_000 }], cuts: [1, 5, 60], reads: [], events: [], limit: 0 },
    { kind: 'stream', app: 'bare', net: true, doc: '', parts: [{ name: 'a', file: '', data: '1', big: 0 }, { name: 'f', file: 'x.txt', data: '\r\n--BOUND', big: 70_000 }], cuts: [1, 5, 60], reads: [], events: [], limit: 0 },
    { kind: 'sse', app: 'bare', net: true, doc: '', parts: [], cuts: [], reads: [], events: [{ data: 'a\n\ndata: evil', event: 'x\ndata: evil2', id: '1\n\n' }, { data: 'b\rc', event: '', id: '' }], limit: 0 },
    { kind: 'limit', app: 'bare', net: true, doc: 'x'.repeat(50), parts: [], cuts: [10], reads: ['rawText'], events: [], limit: 20 }
  ],
  gen(r) {
    const kind = r.pick(['json', 'raw', 'upload', 'stream', 'sse', 'limit'] as const);
    const j = JSON.stringify(doc(r));
    return {
      kind, app: kind !== 'json' || r.bool(0.75) ? 'bare' : 'edge', net: r.bool(0.7),
      doc: kind === 'json' && r.bool(0.25) ? j.slice(0, r.int(0, j.length)) + text(r, 4) : kind === 'json' ? j : text(r, 60),
      parts: kind === 'upload' || kind === 'stream' ? Array.from({ length: r.int(0, 5) }, () => ({ name: text(r, 6), file: r.bool() ? text(r, 8) || 'f' : '', data: r.bool(0.3) ? r.pick(['\r\n--BOUND', '--BOUND--', '\r\n--BOUN', '\r', '\r\n\r\n']) + text(r) : text(r, 30), big: r.pick([0, 0, 0, 1, 8190, 65_536, 100_000]) })) : [],
      cuts: Array.from({ length: r.int(0, 12) }, () => r.pick([1, 2, 3, 5, 16, 100, 1000])),
      reads: Array.from({ length: r.int(1, 4) }, () => r.pick(['rawText', 'rawBytes'])),
      events: kind === 'sse' ? Array.from({ length: r.int(1, 5) }, () => ({ data: text(r, 20), event: r.bool() ? text(r, 6) : '', id: r.bool() ? text(r, 6) : '' })) : [],
      limit: r.int(0, 80)
    };
  },
  async run(c, t) {
    const { BareJS } = await t.lib();
    const { BareEdge } = await t.lib('edge');
    const app = new (c.app === 'edge' && c.kind === 'json' ? BareEdge : BareJS)();
    const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
    app.post('/json', async (ctx: any) => { let v; try { v = await ctx.jsonBody(undefined, true); } catch (e: any) { return ctx.status(e?.status ?? 400).json({ bad: true }); } return Response.json({ v: canon(v) }); });
    app.post('/raw', async (ctx: any) => { const o: any[] = []; for (const m of c.reads) o.push(m === 'rawText' ? { t: await ctx.rawText() } : { b: hex(await ctx.rawBytes()) }); return Response.json(o); });
    app.post('/limit', async (ctx: any) => { const x = await ctx.rawText(c.limit); return Response.json({ n: x.length }); });
    app.post('/upload', async (ctx: any) => { const u = await ctx.upload({ maxFileSize: 1e6, maxFiles: 50 }); return Response.json({ fields: Object.entries(u.fields), files: await Promise.all(u.files.map(async (f: any) => [f.fieldName, f.filename, hex(new Uint8Array(await f.file.arrayBuffer()))])) }); });
    app.post('/stream', async (ctx: any) => {
      const out: any = { fields: [], files: [] };
      for await (const p of ctx.uploadStream({ maxFileSize: 1e6, maxFiles: 50 })) {
        if (p.type === 'field') out.fields.push([p.fieldName, p.value]);
        else out.files.push([p.fieldName, p.filename, hex(new Uint8Array(await new Response(p.stream).arrayBuffer()))]);
      }
      return Response.json(out);
    });
    app.post('/sse', (ctx: any) => ctx.sse((send: any, close: any) => { for (const e of c.events) send(e.data, e.event || undefined, e.id || undefined); close(); }));

    // Names that need escaping are written differently by browsers, so only plain ones are compared
    const plain = (s: string) => s.toWellFormed().replace(/[\0-\x1f"\\%/\x7f;]/g, '_').trim() || 'n';
    // upload() uses the form parser of the runtime, which has its own limits: a BOM is dropped, and Node.js refuses the boundary word
    // Excluded: formData() of Deno reads a name with `=` wrong, also without BareJS
    const sent = (text: string): string => (t.engine === 'deno' && c.kind === 'upload' ? plain(text).replaceAll('=', '-') : plain(text));
    const parts = c.parts.map((p, i) => ({ name: UNSAFE.has(p.name) ? `n${i}` : `${sent(p.name)}${i}`, file: p.file ? sent(p.file) : '', data: Buffer.from((c.kind === 'upload' ? p.data.replace(/^\ufeff+/, '').replaceAll('BOUND', 'BOUN') : p.data).toWellFormed().replaceAll('\r\n--BOUND', '\r\n--bOUND') + 'z'.repeat(Math.min(p.big, 200_000))) }));
    let body: Buffer;
    let type = 'application/json';
    if (c.kind === 'upload' || c.kind === 'stream') {
      type = 'multipart/form-data; boundary=BOUND';
      body = Buffer.concat([...parts.map((p) => Buffer.concat([Buffer.from(`--BOUND\r\nContent-Disposition: form-data; name="${p.name}"${p.file ? `; filename="${p.file}"\r\nContent-Type: text/plain` : ''}\r\n\r\n`), p.data, Buffer.from('\r\n')])), Buffer.from('--BOUND--\r\n')]);
    } else body = Buffer.from(c.kind === 'sse' ? '' : c.doc);

    const pieces: Buffer[] = [];
    let at = 0;
    for (let i = 0; at < body.length; i++) {
      const n = c.cuts.length === 0 ? body.length : i < 400 ? Math.max(1, c.cuts[i % c.cuts.length]!) : body.length;
      pieces.push(body.subarray(at, at + n));
      at += n;
    }
    let status = 0;
    let out = '';
    const path = `/${c.kind}`;
    if (c.net && c.app === 'bare') {
      const port = await t.serve(app);
      const chunked = c.cuts.length > 0;
      const send = chunked
        ? [rawRequest('POST', path, [['Content-Type', type], ['Transfer-Encoding', 'chunked']]), ...pieces.map((p) => Buffer.concat([Buffer.from(p.length.toString(16) + '\r\n'), p, Buffer.from('\r\n')])), '0\r\n\r\n']
        : [rawRequest('POST', path, [['Content-Type', type]], body)];
      const x = await exchange(port, send, ['POST'], { ms: 4000 });
      if (!x.list[0]) fail('body: no answer', { kind: c.kind, bytes: body.length });
      if (!x.list[0]!.complete) fail('body: answer is cut', { kind: c.kind });
      status = x.list[0]!.status;
      out = x.list[0]!.body.toString();
    } else {
      let i = 0;
      const stream = new ReadableStream({ pull(k) { if (i < pieces.length) k.enqueue(new Uint8Array(pieces[i++]!)); else k.close(); } });
      const res: Response = await app.fetch(new Request(`http://localhost${path}`, { method: 'POST', headers: { 'content-type': type }, body: stream, duplex: 'half' } as any));
      status = res.status;
      out = await res.text();
    }
    if (status >= 500) fail(`body: valid ${c.kind} request ends in ${status}`, { out: out.slice(0, 300) });
    if (c.kind === 'json') {
      const src = new TextDecoder().decode(body);
      let want: any;
      let ok = true;
      try { want = clean(JSON.parse(src)); } catch { ok = false; }
      if (src.trim() === '') return ['json:empty'];
      if (ok && (status !== 200 || JSON.parse(out).v !== canon(want))) fail('body: JSON is read differently from JSON.parse', { doc: c.doc, status, out: out.slice(0, 300), app: c.app });
      if (!ok && status !== 400) fail('body: broken JSON is accepted', { doc: c.doc, status, out: out.slice(0, 300) });
      return [`json:${ok}:${status}:${c.app}`];
    }
    if (c.kind === 'raw') {
      const got = JSON.parse(out);
      for (const g of got) {
        if ('b' in g && g.b !== body.toString('hex')) fail('body: rawBytes() is not the body that was sent', { want: body.toString('hex').slice(0, 200), got: g.b.slice(0, 200), reads: c.reads });
        if ('t' in g && g.t !== new TextDecoder().decode(body) && g.t !== new TextDecoder('utf-8', { ignoreBOM: true }).decode(body)) fail('body: rawText() is not the body that was sent', { got: g.t, reads: c.reads });
      }
      return [`raw:${c.reads.join()}`];
    }
    if (c.kind === 'limit') {
      if (body.length > c.limit && status !== 413) fail('body: size limit is not enforced', { size: body.length, limit: c.limit, status });
      if (body.length <= c.limit && status !== 200) fail('body: body within the limit is refused', { size: body.length, limit: c.limit, status });
      return [`limit:${status}`];
    }
    if (c.kind === 'sse') {
      const events: any[] = [];
      let cur: any = { data: undefined };
      for (const line of out.split(/\r\n|\n|\r/)) {
        if (line === '') { if (cur.data !== undefined) events.push(cur); cur = { data: undefined }; continue; }
        const i = line.indexOf(':');
        const k = i === -1 ? line : line.slice(0, i);
        const v = i === -1 ? '' : line.slice(i + 1).replace(/^ /, '');
        if (k === 'data') cur.data = cur.data === undefined ? v : `${cur.data}\n${v}`;
        else if (k) cur[k] = v;
      }
      const want = c.events.map((e) => e.data.toWellFormed().replace(/\r\n|\r/g, '\n'));
      if (canon(events.map((e) => e.data)) !== canon(want)) fail('sse: client sees other events than were sent', { want, got: events });
      return ['sse'];
    }
    if (status !== 200) fail(`body: valid ${c.kind} is refused`, { status, out: out.slice(0, 200) });
    const got = JSON.parse(out);
    const want = { fields: parts.filter((p) => !p.file).map((p) => [p.name, p.data.toString()]), files: parts.filter((p) => p.file).map((p) => [p.name, p.file, p.data.toString('hex')]) };
    // Object keys that look like numbers are listed first, so fields are compared as a set
    const sorted = (x: any) => canon({ fields: [...x.fields].sort((a: any, b: any) => (a[0] < b[0] ? -1 : 1)), files: x.files });
    // A byte order mark at the start of a text may be dropped by its decoder
    const noMark = (x: Parameters<typeof sorted>[0]) => sorted(x).replaceAll('\ufeff', '');
    if (noMark(got) !== noMark(want)) fail(`body: ${c.kind} returns other parts than were sent`, { want: sorted(want).slice(0, 400), got: sorted(got).slice(0, 400) });
    return [`${c.kind}:${want.fields.length}:${want.files.length}`];
  }
};
export default area;
