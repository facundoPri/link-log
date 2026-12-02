import { useLayoutEffect, useMemo, useRef } from "react";

type Callbacks = Record<string, (...args: never[]) => unknown>;

/**
 * An object of callbacks whose identity never changes and whose calls always reach the newest `impl`. Pass it to
 * memoized children so a new closure on every render doesn't re-render them. The keys of `impl` must not change.
 */
export function useStableCallbacks<T extends Callbacks>(impl: T): T {
  const latest = useRef(impl);
  useLayoutEffect(() => {
    latest.current = impl;
  });
  return useMemo(
    () =>
      Object.fromEntries(
        Object.keys(impl).map((key) => [key, (...args: never[]) => latest.current[key]!(...args)]),
      ) as T,
    // The wrappers only read `latest`; they stay valid for the life of the component.
    [],
  );
}
