/** Compare parsed JSON without retaining a serialized copy between polls.
 * For unusually deep payloads, prefer a fresh render to unbounded recursion. */
export function sameJson(a: unknown, b: unknown, depth = 0): boolean {
  if (a === b) return true;
  if (depth >= 100 || !a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!sameJson(a[i], b[i], depth + 1)) return false;
    }
    return true;
  }
  if (Array.isArray(b)) return false;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  for (const key of keys) {
    if (!Object.hasOwn(right, key) || !sameJson(left[key], right[key], depth + 1)) return false;
  }
  return true;
}

/** A changed row should not invalidate memoized siblings on the same page. */
export function reuseRows<T>(previous: T[], next: T[]): T[] {
  let changed = previous.length !== next.length;
  const rows = next.map((row, i) => {
    if (sameJson(previous[i], row)) return previous[i];
    changed = true;
    return row;
  });
  return changed ? rows : previous;
}
