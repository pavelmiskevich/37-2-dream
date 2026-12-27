/**
 * Recursively freezes an object or array in place so runtime mutation throws a
 * `TypeError` in strict mode. Cycle-safe; preserves the caller's TypeScript type.
 */
export function deepFreeze<T>(value: T): T {
  const seen = new WeakSet<object>();
  const visit = (node: unknown): void => {
    if (node === null || typeof node !== 'object' || seen.has(node)) return;
    seen.add(node);
    for (const key of Reflect.ownKeys(node)) {
      const descriptor = Object.getOwnPropertyDescriptor(node, key);
      if (descriptor && 'value' in descriptor) visit(descriptor.value);
    }
    Object.freeze(node);
  };
  visit(value);
  return value;
}
