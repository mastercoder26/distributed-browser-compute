/** Policy registry. */
import { ewmaWeighted } from './ewma-weighted.js';
import { staticRoundRobin } from './static-rr.js';
import type { PolicyName, SchedulingPolicy } from './types.js';
import { workStealing } from './work-stealing.js';

export const POLICIES: Readonly<Record<PolicyName, SchedulingPolicy>> = {
  static: staticRoundRobin,
  'work-stealing': workStealing,
  ewma: ewmaWeighted,
};

export * from './types.js';
