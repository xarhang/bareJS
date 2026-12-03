/**
 * BareJS Example: Durable Multi-Step Workflow with Crash-Resumable Replay & Events
 * Run: bun run examples/durable-workflow.ts
 */
import { memoryStore } from '../src/utils/store';
import { defineWorkflow } from '../src/utils/workflow';

const store = memoryStore(); // Swap for sqliteStore(db) or upstashStore(...) in production

const orderFlow = defineWorkflow(
  'order-fulfillment',
  async (input: { orderId: string; amount: number }, step) => {
    const payment = await step.run('charge-card', () => {
      console.log(`Charging $${input.amount} for ${input.orderId}`);
      return { receiptId: `rcpt_${input.orderId}`, paid: true };
    });

    await step.sleep('fraud-cooldown', 20);

    const approval = await step.waitForEvent<{ approvedBy: string }>('wait-approval', 'order.approved');

    const shipment = await step.run('ship', () => ({
      tracking: `TRK_${input.orderId}`,
      approvedBy: approval.approvedBy
    }));

    return { payment, shipment };
  },
  { store }
);

const paused = await orderFlow.start({ orderId: 'ORD-42', amount: 199 }, { runId: 'ORD-42' });
console.log('Workflow paused:', paused.status, paused.waitingFor);

const completed = await orderFlow.sendEvent('ORD-42', 'order.approved', { approvedBy: 'alice' });
console.log('Workflow completed:', completed.status, completed.output);
