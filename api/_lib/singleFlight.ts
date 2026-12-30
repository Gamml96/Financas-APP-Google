/**
 * Memoização assíncrona com single-flight para caches de processo (lambda
 * aquecida): chamadas concorrentes com a mesma chave compartilham UMA
 * execução do loader em vez de disparar N downloads/leituras idênticos
 * (stampede — auditoria de cota, item 12: CVM/history/quotes/indices/certs).
 *
 * - TTL por valor (função do valor e da chave): sucesso pode viver horas e
 *   resultado "negativo" (null/erro parcial) só segundos, sem esconder a
 *   série boa nem permitir martelada na fonte.
 * - Erro do loader NÃO é cacheado (a próxima chamada tenta de novo), salvo
 *   `staleIfError`: havendo valor vencido, ele é servido em vez do erro.
 * - Teto de entradas com despejo da mais antiga (Map preserva inserção;
 *   hit renova a posição — LRU aproximado).
 */

export interface MemoizedAsyncOptions<T> {
  /** TTL em ms, fixo ou calculado do valor/chave. <= 0 = só single-flight. */
  ttlMs: number | ((value: T, key: string) => number);
  maxEntries?: number;
  /** Servir valor vencido se o loader falhar ao renovar. */
  staleIfError?: boolean;
  now?: () => number;
}

export type MemoizedAsync<T> = ((key: string) => Promise<T>) & {
  /** Remove uma entrada (ou todas) — testes e invalidação pontual. */
  invalidate: (key?: string) => void;
  size: () => number;
};

export function createMemoizedAsync<T>(
  load: (key: string) => Promise<T>,
  options: MemoizedAsyncOptions<T>
): MemoizedAsync<T> {
  const maxEntries = options.maxEntries ?? 128;
  const now = options.now ?? Date.now;
  const cache = new Map<string, { value: T; expiresAt: number }>();
  const inflight = new Map<string, Promise<T>>();

  const memoized = (async (key: string): Promise<T> => {
    const hit = cache.get(key);
    if (hit && hit.expiresAt > now()) {
      // Renova posição LRU.
      cache.delete(key);
      cache.set(key, hit);
      return hit.value;
    }
    const pending = inflight.get(key);
    if (pending) return pending;

    const promise = (async (): Promise<T> => {
      try {
        const value = await load(key);
        const ttl =
          typeof options.ttlMs === 'function' ? options.ttlMs(value, key) : options.ttlMs;
        if (ttl > 0) {
          cache.delete(key);
          cache.set(key, { value, expiresAt: now() + ttl });
          while (cache.size > maxEntries) {
            const oldest = cache.keys().next().value;
            if (oldest === undefined) break;
            cache.delete(oldest);
          }
        } else {
          cache.delete(key);
        }
        return value;
      } catch (error) {
        if (options.staleIfError && hit) return hit.value;
        throw error;
      } finally {
        inflight.delete(key);
      }
    })();
    inflight.set(key, promise);
    return promise;
  }) as MemoizedAsync<T>;

  memoized.invalidate = (key?: string) => {
    if (key === undefined) cache.clear();
    else cache.delete(key);
  };
  memoized.size = () => cache.size;
  return memoized;
}

/**
 * Fila por chave: execuções com a mesma chave rodam em série (a segunda
 * enxerga o cache que a primeira aqueceu), chaves diferentes em paralelo.
 * Para quando subconjuntos sobrepostos não têm a mesma chave de cache —
 * ex.: getMonthSeries([A,B]) e getMonthSeries([A]) no mesmo mês da CVM:
 * sem a fila, os dois leem/gravam o Firestore e baixam o ZIP em paralelo.
 */
export function createKeyedQueue() {
  const tails = new Map<string, Promise<unknown>>();
  return async function runQueued<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = tails.get(key) ?? Promise.resolve();
    const run = previous.then(task, task);
    // A cauda nunca rejeita: erro de um não trava os próximos da fila.
    const tail = run.then(
      () => undefined,
      () => undefined
    );
    tails.set(key, tail);
    try {
      return await run;
    } finally {
      if (tails.get(key) === tail) tails.delete(key);
    }
  };
}
