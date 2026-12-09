import { types } from 'node:util';
import { bodyErrors, type Redactor } from './redact.ts';
import { attempt, failure } from './shared.ts';

const maximumScrubDepth = 8;
const maximumCopiedItems = 100;
const maximumCopiedObjects = 1_000;
const nestedErrorFields: readonly PropertyKey[] = ['cause', 'errors'];

const errorPrototypes: readonly unknown[] = [
  Error,
  TypeError,
  RangeError,
  SyntaxError,
  ReferenceError,
  EvalError,
  URIError,
  AggregateError,
  DOMException,
  ...bodyErrors,
].map((type) => type.prototype);

const isPrimitive = (value: unknown) =>
  value === null || ['string', 'number', 'boolean', 'bigint', 'undefined'].includes(typeof value);

const readField = (source: object, key: PropertyKey): unknown => attempt(() => Reflect.get(source, key), undefined);

const knownErrorPrototype = (value: object): object => {
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype === null || typeof prototype !== 'object') return Error.prototype;
  return errorPrototypes.includes(prototype) ? prototype : knownErrorPrototype(prototype);
};

export const createScrubber = (redactor: Redactor): ((error: unknown) => unknown) => {
  const copyOf = (value: unknown, depth: number, budget: { left: number }): unknown => {
    if (typeof value === 'string') return redactor.text(value);
    if (isPrimitive(value)) return value;
    if (depth > maximumScrubDepth || typeof value !== 'object' || value === null) return undefined;
    budget.left -= 1;
    if (budget.left < 0) return undefined;
    if (Array.isArray(value)) {
      return value.slice(0, maximumCopiedItems).map((item) => scrub(item, depth + 1, budget));
    }
    if (value instanceof URL) return redactor.text(value.href);
    const error = value instanceof Error || types.isNativeError(value);
    const prototype: unknown = Object.getPrototypeOf(value);
    if (!error && prototype !== Object.prototype && prototype !== null) return undefined;
    const keys = error
      ? ['name', 'message', 'stack', 'code', ...Object.getOwnPropertyNames(value)]
      : Object.keys(value);
    const fields = [...new Set(keys)]
      .filter((key) => redactor.text(key) === key)
      .flatMap((key) => {
        const field = readField(value, key);
        const cleaned =
          error && nestedErrorFields.includes(key)
            ? scrub(field, depth + 1, budget)
            : isPrimitive(field)
              ? scrub(field, 0, budget)
              : undefined;
        const enumerable = Object.prototype.propertyIsEnumerable.call(value, key);
        return cleaned === undefined ? [] : [[key, { value: cleaned, enumerable, writable: true, configurable: true }]];
      });
    return Object.create(error ? knownErrorPrototype(value) : Object.prototype, Object.fromEntries(fields));
  };
  const scrub = (value: unknown, depth = 0, budget = { left: maximumCopiedObjects }): unknown =>
    attempt(() => copyOf(value, depth, budget), undefined);
  return (error) => {
    const copy = scrub(error);
    return copy === undefined && error !== undefined ? failure('the thrown value could not be copied safely') : copy;
  };
};
