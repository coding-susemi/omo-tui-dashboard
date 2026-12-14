export function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function objectLabel(value) {
  if (value instanceof Map) return 'Map';
  if (value instanceof Set) return 'Set';
  if (value instanceof Date) return 'Date';
  if (value instanceof RegExp) return 'RegExp';
  const constructor = value.constructor;
  if (typeof constructor === 'function' && constructor.name && constructor.name !== 'Object') return constructor.name;
  return Object.prototype.toString.call(value);
}

function arrayExtraKeys(value) {
  const extra = [];
  for (const key of Object.getOwnPropertyNames(value)) {
    if (key === 'length') continue;
    if (/^(0|[1-9]\d*)$/.test(key) && Number(key) < value.length) continue;
    extra.push(key);
  }
  for (const symbol of Object.getOwnPropertySymbols(value)) extra.push(symbol.toString());
  return extra;
}

function arrayProblem(value, path) {
  if (Object.getPrototypeOf(value) !== Array.prototype) {
    return `${path}: unsupported non-plain object (array subclass ${objectLabel(value)}); use plain arrays with elements only.`;
  }
  const extra = arrayExtraKeys(value);
  if (extra.length > 0) {
    return `${path}: unsupported non-plain array with extra properties (${extra.join(', ')}); use plain arrays with elements only.`;
  }
  return null;
}

export function validateSlotValue(value, path, seen = new WeakSet()) {
  if (typeof value === 'function' || value === null) return null;
  if (typeof value !== 'object') {
    return typeof value === 'symbol' ? `${path}: unsupported symbol value; use plain objects, arrays, functions, or primitives.` : null;
  }
  if (seen.has(value)) return null;
  seen.add(value);
  if (Array.isArray(value)) {
    const problem = arrayProblem(value, path);
    if (problem !== null) return problem;
    for (let index = 0; index < value.length; index += 1) {
      const itemProblem = validateSlotValue(value[index], `${path}[${index}]`, seen);
      if (itemProblem !== null) return itemProblem;
    }
    return null;
  }
  if (!isPlainObject(value)) {
    return `${path}: unsupported non-plain object (${objectLabel(value)}); use plain objects, arrays, functions, or primitives.`;
  }
  for (const key of Object.keys(value)) {
    const problem = validateSlotValue(value[key], `${path}.${key}`, seen);
    if (problem !== null) return problem;
  }
  return null;
}

export function cloneSlotValue(value, seen = new WeakMap(), path = 'value') {
  if (typeof value === 'function' || value === null) return value;
  if (typeof value !== 'object') {
    if (typeof value === 'symbol') throw new TypeError(`${path}: unsupported symbol slot value.`);
    return value;
  }
  if (seen.has(value)) return seen.get(value);
  if (Array.isArray(value)) {
    const problem = arrayProblem(value, path);
    if (problem !== null) throw new TypeError(problem);
    const copy = [];
    seen.set(value, copy);
    for (let index = 0; index < value.length; index += 1) {
      if (Object.hasOwn(value, index)) copy[index] = cloneSlotValue(value[index], seen, `${path}[${index}]`);
    }
    copy.length = value.length;
    return copy;
  }
  if (!isPlainObject(value)) {
    throw new TypeError(`${path}: unsupported non-plain slot value (${objectLabel(value)}).`);
  }
  const copy = {};
  seen.set(value, copy);
  for (const key of Object.keys(value)) {
    Object.defineProperty(copy, key, {
      value: cloneSlotValue(value[key], seen, `${path}.${key}`),
      enumerable: true, writable: true, configurable: true,
    });
  }
  return copy;
}
