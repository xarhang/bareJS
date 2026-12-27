/**
 * Settings of the scheduled fuzz runs, and the choice of areas for one run.
 *
 *   EVENT_NAME=push bun scripts/bug-hunter/schedule.ts
 *
 * Reads EVENT_NAME, INPUT_AREAS and INPUT_MINUTES, prints the outputs and adds them to $GITHUB_OUTPUT.
 */
import { appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { areaIds } from './fuzz/areas/index.ts';

/** Fuzzing time of one area: every night, after a change of `src/` on `main`, and by hand when no time is given. */
export const MINUTES: Record<string, number> = { schedule: 10, push: 5, workflow_dispatch: 45 };
/** Longest time that can be asked for by hand. A GitHub job ends after 360 minutes. */
export const MAX_MINUTES = 300;
export const TOTAL_AREAS = areaIds.length;
/** Fuzz jobs that run at the same time. Fewer when nobody waits for them, so that the CI of a pull request finds free runners. */
export const MAX_PARALLEL: Record<string, number> = { schedule: 8, push: 8, workflow_dispatch: 16 };
/** Time of a fuzz job for setup and upload, on top of the fuzzing time. */
export const EXTRA_JOB_MINUTES = 15;
/** The optional uWebSockets.js engine, installed into its own folder. */
export const UWS_PACKAGE = 'uWebSockets.js@https://codeload.github.com/uNetworking/uWebSockets.js/tar.gz/refs/tags/v20.72.0';

const allAreas = (): number[] => [...areaIds];

export interface Inputs { areas?: string; minutes?: string }

const parseAreas = (text: string): number[] => {
  if (text === '' || text === 'all') return allAreas();
  const ids = text.split(',').map((part) => {
    const id = part.trim();
    if (!/^\d{1,2}$/.test(id) || !areaIds.includes(Number(id))) throw new Error(`areas: "${id}" is not a known area (${areaIds.join(', ')})`);
    return Number(id);
  });
  return [...new Set(ids)];
};

export const areasFor = (event: string, inputs: Inputs = {}): number[] => {
  if (!Object.hasOwn(MINUTES, event)) throw new Error(`Unknown event "${event}"`);
  return event === 'workflow_dispatch' ? parseAreas((inputs.areas ?? '').trim()) : allAreas();
};

export const minutesFor = (event: string, inputs: Inputs = {}): number => {
  const text = (inputs.minutes ?? '').trim();
  if (event !== 'workflow_dispatch' || text === '') return MINUTES[event]!;
  if (!/^\d{1,3}$/.test(text) || Number(text) < 1 || Number(text) > MAX_MINUTES) throw new Error(`minutes: "${text}" is not a number from 1 to ${MAX_MINUTES}`);
  return Number(text);
};

export const plan = (event: string, inputs: Inputs = {}): Record<string, string> => {
  const area = areasFor(event, inputs);
  const minutes = minutesFor(event, inputs);
  return {
    matrix: JSON.stringify({ area }),
    seconds: String(minutes * 60),
    timeout: String(minutes + EXTRA_JOB_MINUTES),
    max_parallel: String(MAX_PARALLEL[event]),
    uws: UWS_PACKAGE
  };
};

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const env = process.env;
  const outputs = plan(env.EVENT_NAME ?? '', { areas: env.INPUT_AREAS, minutes: env.INPUT_MINUTES });
  const lines = Object.entries(outputs).map(([k, v]) => `${k}=${v}`).join('\n') + '\n';
  process.stdout.write(lines);
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, lines);
}
