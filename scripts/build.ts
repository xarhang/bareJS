import { $ } from "bun";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

console.log("🛠  Building BareJS for Release...");

await $`rm -rf dist`;

const bunBuild = await Bun.build({
  entrypoints: ['./src/index.ts'],
  outdir: './dist',
  target: 'bun',
  minify: true,
  naming: "[name].[ext]",
  external: ['ws', '@node-rs/argon2', 'bcryptjs', 'uWebSockets.js']
});

if (!bunBuild.success) {
  console.error("❌ Bun build failed", bunBuild.logs);
  process.exit(1);
}
console.log("✅ Build core (bun) success!");

const nodeBuild = await Bun.build({
  entrypoints: ['./src/node.ts'],
  outdir: './dist',
  target: 'node',
  minify: true,
  naming: "[name].[ext]",
  external: ['ws', '@node-rs/argon2', 'bcryptjs', 'uWebSockets.js']
});

if (!nodeBuild.success) {
  console.error("❌ Node build failed", nodeBuild.logs);
  process.exit(1);
}
console.log("✅ Build node target success!");

const edgeBuild = await Bun.build({
  entrypoints: ['./src/edge.ts'],
  outdir: './dist',
  target: 'browser',
  minify: true,
  naming: "[name].[ext]",
  external: ['@sinclair/typebox', '@sinclair/typebox/compiler', 'zod']
});

if (!edgeBuild.success) {
  console.error("❌ Edge build failed", edgeBuild.logs);
  process.exit(1);
}
console.log("✅ Build edge (zero-node) target success!");

const clientBuild = await Bun.build({
  entrypoints: ['./src/client/index.ts'],
  outdir: './dist',
  target: 'browser',
  minify: true,
  naming: "client.[ext]",
  external: []
});

if (!clientBuild.success) {
  console.error("❌ Client build failed", clientBuild.logs);
  process.exit(1);
}
console.log("✅ Build client (browser-only barejs/client) target success!");

const optionalBuild = await Bun.build({
  entrypoints: [
    './src/utils/html.ts',
    './src/utils/etag.ts',
    './src/utils/cache.ts',
    './src/utils/jsx.ts',
    './src/utils/ssg.ts',
    './src/utils/mcp.ts',
    './src/utils/devtools.ts',
    './src/utils/queue.ts',
    './src/utils/webhooks.ts',
    './src/utils/metrics.ts',
    './src/utils/ai.ts',
    './src/utils/otel.ts',
    './src/utils/store.ts',
    './src/utils/workflow.ts',
    './src/utils/agent.ts',
    './src/utils/memory.ts',
    './src/adapters/aws-lambda.ts',
    './src/adapters/cloudflare-pages.ts',
    './src/adapters/netlify.ts',
    './src/adapters/vercel.ts'
  ],
  outdir: './dist',
  target: 'browser',
  minify: true,
  naming: "[name].[ext]",
  external: ['node:fs/promises']
});

if (!optionalBuild.success) {
  console.error("❌ Optional subpath build failed", optionalBuild.logs);
  process.exit(1);
}
console.log("✅ Build optional subpaths (html, etag, cache, jsx, ssg, mcp, devtools, queue, webhooks, metrics, ai, otel, store, workflow, agent, memory, aws-lambda, cloudflare-pages, netlify, vercel) success!");

const grpcBuild = await Bun.build({
  entrypoints: ['./src/grpc/index.ts'],
  outdir: './dist',
  target: 'node',
  minify: true,
  naming: "grpc.[ext]",
  external: []
});

if (!grpcBuild.success) {
  console.error("❌ gRPC build failed", grpcBuild.logs);
  process.exit(1);
}
console.log("✅ Build gRPC (barejs/grpc) target success!");

await $`bun x tsc`;

// TypeScript only follows relative imports with a file extension when a project uses `moduleResolution: "NodeNext"`
const typesDir = './dist/types';
for (const file of new Bun.Glob('**/*.d.ts').scanSync(typesDir)) {
  const path = join(typesDir, file);
  const source = readFileSync(path, 'utf8');
  const fixed = source.replace(/((?:\bfrom|\bimport)\s*\(?\s*['"])(\.{1,2}(?:\/[^'"]*)?)(?=['"])/g, (all, start: string, target: string) => {
    if (target.endsWith('.js')) return all;
    const base = join(dirname(path), target);
    if (existsSync(`${base}.d.ts`)) return `${start}${target}.js`;
    if (existsSync(join(base, 'index.d.ts'))) return `${start}${target.replace(/\/$/, '')}/index.js`;
    throw new Error(`${path}: no declaration file for '${target}'`);
  });
  if (fixed !== source) writeFileSync(path, fixed);
}
console.log("🚀 BareJS is ready to fly!");