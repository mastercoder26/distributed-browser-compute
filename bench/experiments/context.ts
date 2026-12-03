/** Shared experiment context and logging. */
import type { Browser } from 'playwright';

export interface ExperimentContext {
  readonly browser: Browser;
  readonly baseUrl: string;
  readonly quick: boolean;
  readonly log: (msg: string) => void;
}

/** Progress logger for the bench CLI (stderr, timestamped). */
export function createLogger(t0: number): (msg: string) => void {
  return (msg) => process.stderr.write(`[${((performance.now() - t0) / 1000).toFixed(1).padStart(6)}s] ${msg}\n`);
}
