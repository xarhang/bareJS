import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineService, grpc, proto, toProto } from '../../dist/grpc.js';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../..');
const tmp = mkdtempSync(join(tmpdir(), 'barejs-grpc-interop-'));

const TEST_KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQggupBn/d5Fbswqcmo
shLP8KVMRa+iooELNKlq//d2wSChRANCAATbZV6fgGwKDXI0oxNy9NhIyIQoP8eN
IiUFIMSlY7hvwgJzh7hbyr0rm4SOhEzFoBezfdV2GFNCcW1UmyRywsCJ
-----END PRIVATE KEY-----`;

const TEST_CERT = `-----BEGIN CERTIFICATE-----
MIIBmDCCAT+gAwIBAgIUVEH0iRBjMLuCv2sUAKHckveExVEwCgYIKoZIzj0EAwIw
FDESMBAGA1UEAwwJbG9jYWxob3N0MB4XDTI2MTIyNzA1MjYzNFoXDTM2MTIyNDA1
MjYzNFowFDESMBAGA1UEAwwJbG9jYWxob3N0MFkwEwYHKoZIzj0CAQYIKoZIzj0D
AQcDQgAE22Ven4BsCg1yNKMTcvTYSMiEKD/HjSIlBSDEpWO4b8ICc4e4W8q9K5uE
joRMxaAXs33VdhhTQnFtVJskcsLAiaNvMG0wHQYDVR0OBBYEFJO2/74XaAgq6bl2
1pf9vIXfOeldMB8GA1UdIwQYMBaAFJO2/74XaAgq6bl21pf9vIXfOeldMA8GA1Ud
EwEB/wQFMAMBAf8wGgYDVR0RBBMwEYIJbG9jYWxob3N0hwR/AAABMAoGCCqGSM49
BAMCA0cAMEQCIGE61vgfQZ+MzIrl6g+1JuQUucJf2fpyGcC+Opn6Imh7AiBXh+vk
E2JjRpu7aWiBqHefEnd9s356h65F2Rim7/5gOw==
-----END CERTIFICATE-----`;

function assert(cond, msg) {
  if (!cond) throw new Error(`FAIL: ${msg}`);
}

function runProtocRoundTrip() {
  const Status = { STATUS_UNSPECIFIED: 0, STATUS_OK: 1, STATUS_BUSY: 2 };
  const Sub = proto.message({ label: proto.string(1), n: proto.int32(2) }, 'Sub');
  const AllTypes = proto.message(
    {
      i32: proto.int32(1),
      i64: proto.int64(2),
      u32: proto.uint32(3),
      u64: proto.uint64(4),
      s32: proto.sint32(5),
      s64: proto.sint64(6),
      f32: proto.fixed32(7),
      f64: proto.fixed64(8),
      sf32: proto.sfixed32(9),
      sf64: proto.sfixed64(10),
      flt: proto.float(11),
      dbl: proto.double(12),
      flag: proto.bool(13),
      text: proto.string(14),
      raw: proto.bytes(15),
      status: proto.enum(16, Status),
      sub: proto.nested(17, Sub),
      opt_n: proto.optional(proto.int32(18)),
      nums: proto.repeated(proto.int32(19)),
      tags: proto.repeated(proto.string(20)),
      meta: proto.map(21, proto.string(1), proto.int32(2))
    },
    'AllTypes'
  );

  const idl = toProto(
    [defineService('interop.Echo', { Send: { request: AllTypes, response: AllTypes, handler: (x) => x } })],
    'interop'
  );
  const protoFile = join(tmp, 'test.proto');
  writeFileSync(protoFile, idl);

  const textProto = [
    'i32: -42',
    'i64: -9007199254740993',
    'u32: 4000000000',
    'u64: 18446744073709551615',
    's32: -12345',
    's64: -9876543210123456',
    'f32: 3735928559',
    'f64: 81985529216486895',
    'sf32: -777',
    'sf64: -88888888888',
    'flt: 1.5',
    'dbl: 3.141592653589793',
    'flag: true',
    'text: "hello barejs"',
    'raw: "\\001\\002\\377"',
    'status: STATUS_OK',
    'sub { label: "inner" n: 7 }',
    'opt_n: 0',
    'nums: 1',
    'nums: -2',
    'nums: 300',
    'tags: "a"',
    'tags: "b"',
    'meta { key: "k" value: 9 }'
  ].join('\n');

  // protoc -> BareJS
  const enc = spawnSync('protoc', [`--proto_path=${tmp}`, '--encode=interop.AllTypes', protoFile], {
    input: textProto,
    encoding: null
  });
  assert(enc.status === 0, `protoc --encode failed: ${enc.stderr?.toString()}`);
  const decoded = AllTypes.decode(new Uint8Array(enc.stdout));
  assert(decoded.i32 === -42, 'i32 mismatch');
  assert(decoded.i64 === -9007199254740993n, 'i64 mismatch');
  assert(decoded.u32 === 4_000_000_000, 'u32 mismatch');
  assert(decoded.u64 === 18446744073709551615n, 'u64 mismatch');
  assert(decoded.s32 === -12345, 's32 mismatch');
  assert(decoded.s64 === -9876543210123456n, 's64 mismatch');
  assert(decoded.f32 === 0xdeadbeef, 'f32 mismatch');
  assert(decoded.f64 === 81985529216486895n, 'f64 mismatch');
  assert(decoded.sf32 === -777, 'sf32 mismatch');
  assert(decoded.sf64 === -88888888888n, 'sf64 mismatch');
  assert(decoded.flt === 1.5, 'flt mismatch');
  assert(decoded.dbl === Math.PI, 'dbl mismatch');
  assert(decoded.flag === true, 'flag mismatch');
  assert(decoded.text === 'hello barejs', 'text mismatch');
  assert(Array.from(decoded.raw).join(',') === '1,2,255', 'raw mismatch');
  assert(decoded.status === 1, 'status mismatch');
  assert(decoded.sub?.label === 'inner' && decoded.sub?.n === 7, 'sub mismatch');
  assert(decoded.opt_n === 0, 'opt_n mismatch');
  assert(decoded.nums.join(',') === '1,-2,300', 'nums mismatch');
  assert(decoded.tags.join(',') === 'a,b', 'tags mismatch');
  assert(decoded.meta.k === 9, 'meta mismatch');

  // BareJS -> protoc
  const bareBytes = AllTypes.encode(decoded);
  const dec = spawnSync('protoc', [`--proto_path=${tmp}`, '--decode=interop.AllTypes', protoFile], {
    input: Buffer.from(bareBytes),
    encoding: 'utf8'
  });
  assert(dec.status === 0, `protoc --decode failed: ${dec.stderr}`);
  assert(dec.stdout.includes('i32: -42'), 'protoc decoded i32 missing');
  assert(dec.stdout.includes('u32: 4000000000'), 'protoc decoded u32 missing');
  assert(dec.stdout.includes('text: "hello barejs"'), 'protoc decoded text missing');
  assert(dec.stdout.includes('status: STATUS_OK'), 'protoc decoded status missing');
  assert(dec.stdout.includes('opt_n: 0'), 'protoc decoded opt_n missing');
  console.log('PASS protoc two-way wire compatibility (all Proto3 types)');
}

function getFreePort() {
  return new Promise((resolveOk, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const port = s.address().port;
      s.close(() => resolveOk(port));
    });
  });
}

function startServer(bin, env) {
  return new Promise((resolveOk, reject) => {
    const child = spawn(bin, [join(here, 'server.mjs')], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stderr = '';
    let buf = '';
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.stdout.on('data', (d) => {
      buf += d.toString();
      let idx;
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line.startsWith('{')) {
          try {
            const info = JSON.parse(line);
            if (info.ready) resolveOk({ child, info });
          } catch {}
        }
      }
    });
    child.once('exit', (code) => reject(new Error(`server exited (${code}): ${stderr}`)));
    setTimeout(() => reject(new Error(`server timeout: ${stderr}`)), 10_000).unref();
  });
}

function runGo(args, env = {}) {
  const res = spawnSync(join(tmp, 'grpc_interop'), args, { encoding: 'utf8', timeout: 60_000, env: { ...process.env, ...env } });
  if (res.status !== 0) {
    throw new Error(`grpc_interop failed (${res.status}):\n${res.stdout}\n${res.stderr}`);
  }
  process.stdout.write(res.stdout);
}

try {
  runProtocRoundTrip();

  const caPath = join(tmp, 'ca.pem');
  writeFileSync(caPath, TEST_CERT);

  const tidy = spawnSync('go', ['mod', 'tidy'], { cwd: here, stdio: 'inherit' });
  assert(tidy.status === 0, 'go mod tidy failed');
  const build = spawnSync('go', ['build', '-o', join(tmp, 'grpc_interop'), '.'], { cwd: here, stdio: 'inherit' });
  assert(build.status === 0, 'go build failed');

  const bunBin = typeof Bun !== 'undefined' ? process.execPath : 'bun';
  const nodeBin = typeof Bun === 'undefined' ? process.execPath : 'node';

  for (const [label, bin, tls, samePort] of [
    ['Bun h2c', bunBin, false, false],
    ['Bun TLS', bunBin, true, false],
    ['Node h2c', nodeBin, false, false],
    ['Node TLS', nodeBin, true, false],
    ['Bun h2c, HTTP on the same port', bunBin, false, true],
    ['Bun TLS, HTTPS on the same port', bunBin, true, true],
    ['Node h2c, HTTP on the same port', nodeBin, false, true],
    ['Node TLS, HTTPS on the same port', nodeBin, true, true]
  ]) {
    console.log(`--- ${label} ---`);
    const { child, info } = await startServer(bin, {
      GRPC_TLS: tls ? '1' : '0',
      GRPC_SAME_PORT: samePort ? '1' : '0',
      GRPC_TLS_KEY: TEST_KEY,
      GRPC_TLS_CERT: TEST_CERT
    });
    try {
      if (samePort) assert(info.grpcPort === info.httpPort, 'HTTP and gRPC must have the same port');
      const scheme = samePort && tls ? 'https' : 'http';
      runGo([
        '-addr', `127.0.0.1:${info.grpcPort}`,
        '-http', `${scheme}://127.0.0.1:${info.httpPort}`,
        ...(tls ? ['-ca', caPath] : []),
        '-mode', 'full'
      ], { SSL_CERT_FILE: caPath });
    } finally {
      child.kill('SIGTERM');
      await new Promise((r) => child.once('exit', r));
    }
  }

  // Bun 4-worker reusePort TLS
  console.log('--- Bun 4-worker reusePort TLS ---');
  const reuseGrpcPort = await getFreePort();
  const reuseHttpPort = await getFreePort();
  const workers = [];
  try {
    for (let i = 0; i < 4; i++) {
      const w = await startServer(bunBin, {
        GRPC_TLS: '1',
        GRPC_REUSE: '1',
        GRPC_PORT: String(reuseGrpcPort),
        HTTP_PORT: String(reuseHttpPort),
        GRPC_TLS_KEY: TEST_KEY,
        GRPC_TLS_CERT: TEST_CERT
      });
      workers.push(w.child);
    }
    runGo([
      '-addr', `127.0.0.1:${reuseGrpcPort}`,
      '-http', `http://127.0.0.1:${reuseHttpPort}`,
      '-ca', caPath,
      '-mode', 'reuse'
    ]);
  } finally {
    for (const w of workers) w.kill('SIGTERM');
    await Promise.all(workers.map((w) => new Promise((r) => w.once('exit', r))));
  }

  console.log('ALL gRPC interop checks PASSED');
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
