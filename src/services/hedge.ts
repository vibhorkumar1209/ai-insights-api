/**
 * Run `first`; start `second` if it fails, finds nothing, or is still going
 * after `afterMs`. The first usable answer wins. When neither has one: the
 * empty answer if either finished, otherwise the last error.
 */
export function firstUsable<T>(
  first: () => Promise<T>, second: () => Promise<T>, usable: (v: T) => boolean, afterMs: number
): Promise<T> {
  return new Promise((resolve, reject) => {
    let started = false, open = 1, lastErr: unknown;
    let empty: { v: T } | undefined;
    const run = (fn: () => Promise<T>) => {
      fn().then(
        (v) => { if (usable(v)) { clearTimeout(timer); resolve(v); } else { empty = { v }; settle(); } },
        (err) => { lastErr = err; settle(); },
      );
    };
    const startSecond = () => {
      if (started) return;
      started = true; open++;
      clearTimeout(timer);
      run(second);
    };
    const settle = () => {
      startSecond();
      if (--open > 0) return;
      if (empty) resolve(empty.v); else reject(lastErr);
    };
    const timer = setTimeout(startSecond, afterMs);
    run(first);
  });
}
