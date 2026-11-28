/**
 * Fan-out `pi.on` for fake ExtensionAPI harnesses.
 *
 * Real pi runs every registered handler for an event in registration order; a
 * single-slot Map silently replaced the earlier one, which hides any extension
 * that registers the same event twice. A single handler keeps its exact return
 * value (sync stays sync); multiple handlers merge to the last defined result.
 */

/** Merge fan-out results: the last defined value wins, as with pi's own dispatch. */
function mergeResults(values: unknown[]): unknown {
  return values.reduce<unknown>(
    (merged, value) => (value !== undefined ? value : merged),
    undefined,
  );
}

/** Run every handler in registration order; sync handlers stay sync. */
function runHandlers(list: Function[], args: unknown[]): unknown {
  if (list.length === 1) return list[0]!(...args);
  const results = list.map((entry) => entry(...args));
  return results.some((result) => result instanceof Promise)
    ? Promise.all(results).then(mergeResults)
    : mergeResults(results);
}

export function createHookRegistry(): {
  hooks: Map<string, Function>;
  on: (name: string, handler: Function) => () => void;
} {
  const lists = new Map<string, Function[]>();
  const hooks = new Map<string, Function>();

  const on = (name: string, handler: Function) => {
    const list = lists.get(name) ?? [];
    list.push(handler);
    lists.set(name, list);
    hooks.set(name, (...args: unknown[]) => runHandlers(list, args));
    return () => {};
  };

  return { hooks, on };
}
