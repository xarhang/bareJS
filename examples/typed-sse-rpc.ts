/**
 * BareJS Example: End-to-End Compile-Time Typed SSE Streaming + Rich Type Transformer
 * Run: bun run examples/typed-sse-rpc.ts
 */
import { BareJS, bareTreaty, bareTransformer } from '../src/index';

const app = new BareJS()
  .get('/ticker', (ctx) => {
    ctx.onAbort(() => console.log('Client disconnected from /ticker'));
    return ctx.sse<{ tick: number; at: Date }>((async function* () {
      for (let tick = 1; tick <= 3; tick++) {
        yield { data: bareTransformer.serialize({ tick, at: new Date() }) };
        await new Promise((r) => setTimeout(r, 50));
      }
    })());
  });

// Execute in-memory with full compile-time type safety (zero network sockets!)
const client = bareTreaty<typeof app>(app, { transformer: bareTransformer });
const res = await client.ticker.get();
if (res.ok) {
  for await (const chunk of res.data) {
    console.log(`Tick #${chunk.tick} at ${chunk.at.toISOString()}`);
  }
}
