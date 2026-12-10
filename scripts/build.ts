import { $ } from "bun";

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
    './src/adapters/netlify.ts'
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
console.log("✅ Build optional subpaths (html, etag, cache, jsx, ssg, mcp, devtools, queue, webhooks, metrics, ai, otel, store, workflow, agent, memory, aws-lambda, cloudflare-pages, netlify) success!");

await $`bun x tsc`;
console.log("🚀 BareJS is ready to fly!");