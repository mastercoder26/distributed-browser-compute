/** Discriminated success/failure value used instead of throwing across module boundaries. */
export type Result<T, E = string> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: E };

/** Build a success result. */
export const ok = <T>(value: T): Result<T, never> => ({ ok: true, value });

/** Build a failure result. */
export const err = <E>(error: E): Result<never, E> => ({ ok: false, error });
