/**
 * 32-bit FNV-1a hash of a byte buffer, rendered as 8 hex chars. Used to compare
 * redundant task results cheaply (not a cryptographic integrity check).
 */
export function fnv1a(bytes: Uint8Array): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    h ^= bytes[i]!;
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}
