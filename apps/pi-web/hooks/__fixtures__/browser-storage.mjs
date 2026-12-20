/** Session-scoped storage for the hook's browser contract in Node tests. */
export function installSessionStorage(target) {
  if (target.sessionStorage) return;
  const values = new Map();
  Object.defineProperty(target, "sessionStorage", {
    configurable: true,
    value: {
      getItem: (key) => values.get(String(key)) ?? null,
      setItem: (key, value) => values.set(String(key), String(value)),
      removeItem: (key) => values.delete(String(key)),
      clear: () => values.clear(),
    },
  });
}
