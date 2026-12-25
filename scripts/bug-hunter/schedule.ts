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

/** Fuzzing time of one area in one run. */
export const MINUTES_PER_RUN = 45;
/** Longest time that can be asked for by hand. A GitHub job ends after 360 minutes. */
export const MAX_MINUTES = 300;
/** Areas of one hourly run. TOTAL_AREAS divided by this is the length of one rotation in hours. */
export const AREAS_PER_HOUR = 4;
export const TOTAL_AREAS = 16;
/** Fuzz jobs that run at the same time. */
export const MAX_PARALLEL = 16;
/** Time of a fuzz job for setup and upload, on top of the fuzzing time. */
export const EXTRA_JOB_MINUTES = 15;
/** The optional uWebSockets.js engine, installed into its own folder. */
export const UWS_PACKAGE = 'uWebSockets.js@https://codeload.github.com/uNetworking/uWebSockets.js/tar.gz/refs/tags/v20.72.0';

const allAreas = (): number[] => Array.from({ length: TOTAL_AREAS }, (_, i) => i + 1);

export interface Inputs { areas?: string; minutes?: string }

const parseAreas = (text: string): number[] => {
  if (text === '' || text === 'all') return allAreas();
  const ids = text.split(',').map((part) => {
    const id = part.trim();
    if (!/^\d{1,2}$/.test(id) || Number(id) < 1 || Number(id) > TOTAL_AREAS) throw new Error(`areas: "${id}" is not a number from 1 to ${TOTAL_AREAS}`);
    return Number(id);
  });
  return [...new Set(ids)];
};

/** The areas of one run. A scheduled run takes its turn from the UTC hour, also when it starts late. */
export const areasFor = (event: string, date: Date, inputs: Inputs = {}): number[] => {
  if (event === 'schedule') {
    const turn = date.getUTCHours() % (TOTAL_AREAS / AREAS_PER_HOUR);
    return allAreas().slice(turn * AREAS_PER_HOUR, (turn + 1) * AREAS_PER_HOUR);
  }
  if (event === 'workflow_dispatch') return parseAreas((inputs.areas ?? '').trim());
  if (event === 'push') return allAreas();
  throw new Error(`Unknown event "${event}"`);
};

export const minutesFor = (event: string, inputs: Inputs = {}): number => {
  const text = (inputs.minutes ?? '').trim();
  if (event !== 'workflow_dispatch' || text === '') return MINUTES_PER_RUN;
  if (!/^\d{1,3}$/.test(text) || Number(text) < 1 || Number(text) > MAX_MINUTES) throw new Error(`minutes: "${text}" is not a number from 1 to ${MAX_MINUTES}`);
  return Number(text);
};

export const plan = (event: string, date: Date, inputs: Inputs = {}): Record<string, string> => {
  const minutes = minutesFor(event, inputs);
  return {
    matrix: JSON.stringify({ area: areasFor(event, date, inputs) }),
    seconds: String(minutes * 60),
    timeout: String(minutes + EXTRA_JOB_MINUTES),
    max_parallel: String(MAX_PARALLEL),
    uws: UWS_PACKAGE
  };
};

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const env = process.env;
  const outputs = plan(env.EVENT_NAME ?? '', new Date(), { areas: env.INPUT_AREAS, minutes: env.INPUT_MINUTES });
  const lines = Object.entries(outputs).map(([k, v]) => `${k}=${v}`).join('\n') + '\n';
  process.stdout.write(lines);
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, lines);
}
