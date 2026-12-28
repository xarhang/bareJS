/**
 * Run under a CPU limit: `node tests/cpu-limit.mjs 2` checks that `listenCluster()` starts 2 workers by itself.
 * CI sets the limit with systemd, which is cgroup v2 there. Needs `bun run build`.
 */
import assert from 'node:assert/strict';
import { BareJS } from '../dist/node.js';

const expected = Number(process.argv[2]);
const app = new BareJS();
app.get('/', () => 'ok');
const { workers, stop } = await app.listenCluster(0, undefined, '127.0.0.1');
// Only the main process has to check
if (!process.env.BARE_CLUSTER_LINK) {
  await stop();
  assert.equal(workers, expected);
  console.log(`${process.versions.bun ? 'Bun' : 'Node.js'}: ${workers} worker(s)`);
  process.exit(0);
}
