import { describe, expect, it } from 'bun:test';
import { runLayer1Differential } from '../scripts/bug-hunter/layer1-differential';
import { runLayer2FuzzProperty } from '../scripts/bug-hunter/layer2-fuzz-property';
import { runLayer3StatefulChaos } from '../scripts/bug-hunter/layer3-stateful-chaos';
import { runLayer4Concurrency } from '../scripts/bug-hunter/layer4-concurrency';

const BASE_SEED = process.env.FUZZ_SEED ? (Number(process.env.FUZZ_SEED) >>> 0) : 20260302;
const IS_DEEP = process.env.HUNT_INTENSITY === 'deep';

describe('Autonomous Multi-Layer Bug-Hunter (Layers 1–4, Reproducible Seed)', () => {
  it('Layer 1 — Differential Oracle: JIT BareJS === Interpreted BareJS === BareEdge across randomized routes & URLs', async () => {
    const res = await runLayer1Differential({
      seed: BASE_SEED,
      rounds: IS_DEEP ? 6 : 3,
      requestsPerRound: IS_DEEP ? 160 : 80
    });
    expect(res.failures).toEqual([]);
    expect(res.passed).toBe(true);
    expect(res.checks).toBeGreaterThan(100);
  });

  it('Layer 2 — Property-Based & Security Fuzzing: JSON, schemas, URLs, CRLF, JWT, cookies, ReDoS, HTML XSS, MCP, SSRF', async () => {
    const res = await runLayer2FuzzProperty({
      seed: (BASE_SEED + 1) >>> 0,
      iterations: IS_DEEP ? 250 : 100
    });
    expect(res.failures).toEqual([]);
    expect(res.passed).toBe(true);
    expect(res.checks).toBeGreaterThan(300);
  });

  it('Layer 3 — Stateful Model Checking: Workflow multi-pod chaos, Memory tenant isolation, Store parity, 4-pod Queue restore', async () => {
    const res = await runLayer3StatefulChaos({
      seed: (BASE_SEED + 2) >>> 0,
      ops: IS_DEEP ? 100 : 50
    });
    expect(res.failures).toEqual([]);
    expect(res.passed).toBe(true);
    expect(res.checks).toBeGreaterThan(40);
  });

  it('Layer 4 — Concurrency & Context-Pool Isolation Hunter: zero cross-request leaks under tight poolSize & mid-flight aborts', async () => {
    const res = await runLayer4Concurrency({
      seed: (BASE_SEED + 3) >>> 0,
      concurrency: IS_DEEP ? 220 : 100
    });
    expect(res.failures).toEqual([]);
    expect(res.passed).toBe(true);
    expect(res.checks).toBeGreaterThan(100);
  });
});
