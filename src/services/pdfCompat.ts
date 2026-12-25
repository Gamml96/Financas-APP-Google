/**
 * Compatibilidade do pdf.js com Safari/iOS mais antigos.
 *
 * O build "legacy" do pdf.js ainda depende de APIs que só existem em
 * versões recentes do Safari:
 *   - Promise.withResolvers  -> iOS 17.4+
 *   - Array/String.prototype.at, findLast, Object.hasOwn, toSorted...
 *   - structuredClone        -> iOS 15.4+
 *
 * Essas APIs faltam no iOS 16/17.0-17.3 (e em iPhones que pararam no 16).
 * Como o pdf.js executa parte do trabalho num Web Worker (outro contexto),
 * um polyfill aplicado só na thread principal não chega lá. Por isso,
 * quando detectamos que o navegador é antigo, rodamos o pdf.js na própria
 * thread principal (`needsMainThreadWorker = true`), onde os polyfills
 * abaixo valem.
 */

type AnyObject = Record<string, unknown>;
type Proto = Record<string, unknown>;

function define(obj: object, key: string | symbol, value: unknown): void {
  try {
    Object.defineProperty(obj, key, {
      value,
      configurable: true,
      writable: true,
      enumerable: false,
    });
  } catch {
    (obj as Record<string | symbol, unknown>)[key] = value;
  }
}

function installArrayAt(): void {
  const proto = Array.prototype as unknown as Proto;
  if (typeof proto.at !== 'function') {
    define(proto, 'at', function at(this: ArrayLike<unknown>, index: number) {
      const length = this.length >>> 0;
      let k = Math.trunc(index) || 0;
      if (k < 0) k += length;
      return k < 0 || k >= length ? undefined : this[k];
    });
  }
  const strProto = String.prototype as unknown as Proto;
  if (typeof strProto.at !== 'function') {
    define(strProto, 'at', function at(this: string, index: number) {
      const value = String(this);
      const length = value.length;
      let k = Math.trunc(index) || 0;
      if (k < 0) k += length;
      return k < 0 || k >= length ? undefined : value[k];
    });
  }
}

function installArraySearch(): void {
  const proto = Array.prototype as unknown as Proto;
  if (typeof proto.findLast !== 'function') {
    define(proto, 'findLast', function findLast(this: unknown[], predicate: (value: unknown, index: number, array: unknown[]) => unknown, thisArg?: unknown) {
      for (let i = this.length - 1; i >= 0; i--) {
        if (predicate.call(thisArg, this[i], i, this)) return this[i];
      }
      return undefined;
    });
  }
  if (typeof proto.findLastIndex !== 'function') {
    define(proto, 'findLastIndex', function findLastIndex(this: unknown[], predicate: (value: unknown, index: number, array: unknown[]) => unknown, thisArg?: unknown) {
      for (let i = this.length - 1; i >= 0; i--) {
        if (predicate.call(thisArg, this[i], i, this)) return i;
      }
      return -1;
    });
  }
}

function installArrayCopying(): void {
  const proto = Array.prototype as unknown as Proto;
  if (typeof proto.toReversed !== 'function') {
    define(proto, 'toReversed', function toReversed(this: unknown[]) {
      return Array.prototype.slice.call(this).reverse();
    });
  }
  if (typeof proto.toSorted !== 'function') {
    define(proto, 'toSorted', function toSorted(this: unknown[], compareFn?: (a: unknown, b: unknown) => number) {
      return Array.prototype.slice.call(this).sort(compareFn);
    });
  }
  if (typeof proto.toSpliced !== 'function') {
    define(proto, 'toSpliced', function toSpliced(this: unknown[], start: number, deleteCount?: number, ...items: unknown[]) {
      const copy = Array.prototype.slice.call(this);
      if (arguments.length <= 1) copy.splice(start);
      else copy.splice(start, deleteCount as number, ...items);
      return copy;
    });
  }
  if (typeof proto.with !== 'function') {
    define(proto, 'with', function withAt(this: unknown[], index: number, value: unknown) {
      const copy = Array.prototype.slice.call(this);
      let k = Math.trunc(index) || 0;
      if (k < 0) k += copy.length;
      if (k < 0 || k >= copy.length) throw new RangeError('Invalid index');
      copy[k] = value;
      return copy;
    });
  }
}

function installObjectStatics(): void {
  const O = Object as unknown as Proto;
  if (typeof O.hasOwn !== 'function') {
    define(O, 'hasOwn', (obj: object, key: PropertyKey) => Object.prototype.hasOwnProperty.call(obj, key));
  }
  if (typeof O.groupBy !== 'function') {
    define(O, 'groupBy', (items: Iterable<unknown>, callback: (item: unknown, index: number) => PropertyKey) => {
      const result: Record<PropertyKey, unknown[]> = Object.create(null);
      let index = 0;
      for (const item of items) {
        const key = callback(item, index++);
        (result[key] ||= []).push(item);
      }
      return result;
    });
  }
}

function installPromiseStatics(): void {
  const P = Promise as unknown as Proto;
  if (typeof P.withResolvers !== 'function') {
    define(P, 'withResolvers', function withResolvers<T>() {
      let resolve!: (value: T | PromiseLike<T>) => void;
      let reject!: (reason?: unknown) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    });
  }
  if (typeof P.try !== 'function') {
    define(P, 'try', function promiseTry<T>(callback: (...args: unknown[]) => T, ...args: unknown[]) {
      return new Promise<T>((resolve) => resolve(callback(...args)));
    });
  }
}

function installCollections(): void {
  const mapProto = Map.prototype as unknown as Proto;
  if (typeof mapProto.getOrInsert !== 'function') {
    define(mapProto, 'getOrInsert', function getOrInsert(this: Map<unknown, unknown>, key: unknown, value: unknown) {
      if (this.has(key)) return this.get(key);
      this.set(key, value);
      return value;
    });
  }
  if (typeof mapProto.getOrInsertComputed !== 'function') {
    define(mapProto, 'getOrInsertComputed', function getOrInsertComputed(this: Map<unknown, unknown>, key: unknown, callback: (key: unknown) => unknown) {
      if (this.has(key)) return this.get(key);
      const value = callback(key);
      this.set(key, value);
      return value;
    });
  }
  const weakProto = WeakMap.prototype as unknown as Proto;
  if (typeof weakProto.getOrInsert !== 'function') {
    define(weakProto, 'getOrInsert', function getOrInsert(this: WeakMap<object, unknown>, key: object, value: unknown) {
      if (this.has(key)) return this.get(key);
      this.set(key, value);
      return value;
    });
  }
  if (typeof weakProto.getOrInsertComputed !== 'function') {
    define(weakProto, 'getOrInsertComputed', function getOrInsertComputed(this: WeakMap<object, unknown>, key: object, callback: (key: object) => unknown) {
      if (this.has(key)) return this.get(key);
      const value = callback(key);
      this.set(key, value);
      return value;
    });
  }
  const setProto = Set.prototype as unknown as Proto;
  if (typeof setProto.union !== 'function') {
    define(setProto, 'union', function union(this: Set<unknown>, other: Set<unknown>) {
      const out = new Set(this);
      for (const value of other) out.add(value);
      return out;
    });
  }
  if (typeof setProto.intersection !== 'function') {
    define(setProto, 'intersection', function intersection(this: Set<unknown>, other: Set<unknown>) {
      const out = new Set<unknown>();
      for (const value of this) if (other.has(value)) out.add(value);
      return out;
    });
  }
  if (typeof setProto.difference !== 'function') {
    define(setProto, 'difference', function difference(this: Set<unknown>, other: Set<unknown>) {
      const out = new Set<unknown>();
      for (const value of this) if (!other.has(value)) out.add(value);
      return out;
    });
  }
  if (typeof setProto.symmetricDifference !== 'function') {
    define(setProto, 'symmetricDifference', function symmetricDifference(this: Set<unknown>, other: Set<unknown>) {
      const out = new Set<unknown>();
      for (const value of this) if (!other.has(value)) out.add(value);
      for (const value of other) if (!this.has(value)) out.add(value);
      return out;
    });
  }
  if (typeof setProto.isSubsetOf !== 'function') {
    define(setProto, 'isSubsetOf', function isSubsetOf(this: Set<unknown>, other: Set<unknown>) {
      for (const value of this) if (!other.has(value)) return false;
      return true;
    });
  }
  if (typeof setProto.isSupersetOf !== 'function') {
    define(setProto, 'isSupersetOf', function isSupersetOf(this: Set<unknown>, other: Set<unknown>) {
      for (const value of other) if (!this.has(value)) return false;
      return true;
    });
  }
  if (typeof setProto.isDisjointFrom !== 'function') {
    define(setProto, 'isDisjointFrom', function isDisjointFrom(this: Set<unknown>, other: Set<unknown>) {
      for (const value of this) if (other.has(value)) return false;
      return true;
    });
  }
}

function installUrlAndMath(): void {
  const U = URL as unknown as Proto;
  if (typeof U.parse !== 'function') {
    define(U, 'parse', (url: string, base?: string) => {
      try {
        return new URL(url, base);
      } catch {
        return null;
      }
    });
  }
  const M = Math as unknown as Proto;
  if (typeof M.sumPrecise !== 'function') {
    define(M, 'sumPrecise', (values: Iterable<number>) => {
      let total = 0;
      for (const value of values) total += value;
      return total;
    });
  }
}

/**
 * O `getTextContent` do pdf.js faz `for await (const value of readableStream)`.
 * O Safari/iOS só passou a implementar `ReadableStream[Symbol.asyncIterator]`
 * recentemente; sem ele o `for await` lança
 * "undefined is not a function (near '...i of e...')".
 */
function installReadableStreamAsyncIterator(): void {
  const g = globalThis as unknown as AnyObject;
  const ReadableStreamCtor = g.ReadableStream as { prototype: Record<symbol, unknown> } | undefined;
  const asyncSymbol = (Symbol as unknown as Record<string, unknown>).asyncIterator;
  if (
    !ReadableStreamCtor ||
    typeof asyncSymbol !== 'symbol' ||
    typeof ReadableStreamCtor.prototype[asyncSymbol] === 'function'
  ) {
    return;
  }

  define(ReadableStreamCtor.prototype, asyncSymbol, function asyncIterator(this: ReadableStream<unknown>) {
    const reader = this.getReader();
    return {
      next() {
        return reader.read();
      },
      async return(value?: unknown) {
        try {
          await reader.cancel(value);
        } finally {
          try {
            reader.releaseLock();
          } catch {
            // ignore
          }
        }
        return { done: true, value };
      },
      [asyncSymbol]() {
        return this;
      },
    };
  });
}

/** Cópia profunda simples para navegadores sem `structuredClone`. */
function cloneFallback(value: unknown, seen: Map<object, unknown>): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return seen.get(value);

  if (value instanceof ArrayBuffer) return value.slice(0);
  if (ArrayBuffer.isView(value)) {
    const buffer = value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
    return new (value.constructor as new (buffer: ArrayBuffer) => unknown)(buffer);
  }
  if (value instanceof Date) return new Date(value.getTime());
  if (value instanceof RegExp) return new RegExp(value.source, value.flags);
  if (value instanceof Map) {
    const out = new Map();
    seen.set(value, out);
    for (const [k, v] of value) out.set(cloneFallback(k, seen), cloneFallback(v, seen));
    return out;
  }
  if (value instanceof Set) {
    const out = new Set();
    seen.set(value, out);
    for (const v of value) out.add(cloneFallback(v, seen));
    return out;
  }
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    seen.set(value, out);
    for (const v of value) out.push(cloneFallback(v, seen));
    return out;
  }
  const out = Object.create(Object.getPrototypeOf(value));
  seen.set(value, out);
  for (const key of Object.keys(value)) out[key] = cloneFallback((value as Record<string, unknown>)[key], seen);
  return out;
}

/**
 * Instala os polyfills que faltam e informa se o pdf.js precisa rodar na
 * thread principal (porque o Web Worker teria as mesmas APIs ausentes).
 */
export function installPdfPolyfills(): { needsMainThreadWorker: boolean } {
  const g = globalThis as unknown as AnyObject;
  const asyncSymbol = (Symbol as unknown as Record<string, unknown>).asyncIterator;
  const hasWithResolvers = typeof (g.Promise as Proto | undefined)?.withResolvers === 'function';
  const hasAt = typeof (Array.prototype as unknown as Proto).at === 'function';
  const hasFindLast = typeof (Array.prototype as unknown as Proto).findLast === 'function';
  const hasHasOwn = typeof (Object as unknown as Proto).hasOwn === 'function';
  const hasStructuredClone = typeof g.structuredClone === 'function';
  const hasStreamAsyncIterator =
    !g.ReadableStream ||
    typeof asyncSymbol !== 'symbol' ||
    typeof (g.ReadableStream as { prototype: Record<symbol, unknown> }).prototype[asyncSymbol] === 'function';

  const needsMainThreadWorker =
    !hasWithResolvers ||
    !hasAt ||
    !hasFindLast ||
    !hasHasOwn ||
    !hasStructuredClone ||
    !hasStreamAsyncIterator;

  installPromiseStatics();
  installArrayAt();
  installArraySearch();
  installArrayCopying();
  installObjectStatics();
  installCollections();
  installUrlAndMath();
  installReadableStreamAsyncIterator();

  if (!hasStructuredClone) {
    define(g, 'structuredClone', (value: unknown) => cloneFallback(value, new Map()));
  }

  return { needsMainThreadWorker };
}
