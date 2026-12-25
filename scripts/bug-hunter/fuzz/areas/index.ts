/** Every `NN-name.ts` file next to this one is an area. */
import { readdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Area } from '../core.ts';

const files = readdirSync(dirname(fileURLToPath(import.meta.url))).filter((f) => /^\d\d-.*\.ts$/.test(f)).sort();
export const areaIds: number[] = files.map((f) => Number(f.slice(0, 2)));

export const areaById = async (id: number): Promise<Area> => {
  const file = files[areaIds.indexOf(id)];
  if (!file) throw new Error(`There is no area ${id}`);
  return (await import(`./${file}`)).default;
};
