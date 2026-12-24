const counts = new Map<string, number>();

/** `name` is one of our own fixed names: a method or an API group, never a path or an input. */
export function countRequest(name: string): void {
  counts.set(name, (counts.get(name) ?? 0) + 1);
}

/** Since the app started. */
export const requestCounts: ReadonlyMap<string, number> = counts;
