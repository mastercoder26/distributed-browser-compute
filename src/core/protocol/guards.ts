/** Minimal runtime type guards used by the message validators (no external schema library). */

export type Obj = Readonly<Record<string, unknown>>;

export const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
export const isStr = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 256;
export const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
export const isNonNeg = (v: unknown): v is number => isNum(v) && v >= 0;
export const isInt = (v: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
export const isStrArray = (v: unknown, maxLen = 4096): v is readonly string[] =>
  Array.isArray(v) && v.length <= maxLen && v.every(isStr);
export const isOneOf = <T extends string>(v: unknown, options: readonly T[]): v is T =>
  typeof v === 'string' && (options as readonly string[]).includes(v);

/** Collects the names of fields that failed their guard. */
export function failures(checks: Readonly<Record<string, boolean>>): string[] {
  return Object.entries(checks)
    .filter(([, passed]) => !passed)
    .map(([field]) => field);
}
