import { BareEdge } from '../src/edge';
import { BareJS } from '../src/index';
import { memoryStore } from '../src/utils/store';

// Part 1: Zero-dependency JSON Schema validation & response secret stripping on barejs/edge
export const edgeApp = new BareEdge().post(
  '/orders',
  {
    body: {
      type: 'object',
      properties: {
        item: { type: 'string', minLength: 1 },
        qty: { type: 'integer', minimum: 1 }
      },
      required: ['item', 'qty'],
      additionalProperties: false
    },
    query: {
      type: 'object',
      properties: {
        dryRun: { type: 'string' }
      }
    },
    response: {
      type: 'object',
      properties: {
        id: { type: 'integer' },
        item: { type: 'string' },
        qty: { type: 'integer' },
        dryRun: { type: 'boolean' }
      },
      required: ['id', 'item', 'qty']
    }
  },
  (ctx) => ({
    id: 101,
    item: ctx.body.item,
    qty: ctx.body.qty,
    dryRun: ctx.query.dryRun === 'true',
    // Removed automatically by the response schema before sending
    internal_cost: 42
  })
);

// Part 2: Timezone-aware calendar cron on barejs with a shared store
const store = memoryStore();
let lastReportAt: string | null = null;

export const serverApp = new BareJS()
  .cron(
    'weekly-summary',
    '0 9 * * 1',
    async () => {
      lastReportAt = new Date().toISOString();
    },
    { timezone: 'Asia/Vientiane', store }
  )
  .get('/status', () => ({ ok: true, lastReportAt }));

if (import.meta.main) {
  await serverApp.listen(Number(process.env.PORT || 3000));
}

export default serverApp;
