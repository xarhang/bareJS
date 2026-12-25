export interface BarePlugin {
  /** Optional plugin name for automatic deduplication when `.use()` is called multiple times. */
  name?: string;
  /** Optional deduplication seed (plugins with the same `name` and `seed` install only once). */
  seed?: unknown;
  install: (app: any) => void;
}
