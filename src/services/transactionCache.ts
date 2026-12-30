/**
 * Cache incremental de transações: IndexedDB próprio + watermark.
 *
 * Espelha o desenho dos investimentos (`investmentCache.ts`), com uma
 * diferença deliberada de armazenamento: transações são a coleção que
 * mais cresce e o saldo exato depende do conjunto completo, então o
 * payload vive em IndexedDB (sem o teto ~5 MB do localStorage) em vez
 * de localStorage. A economia de leitura cobrada vem da query
 * `userId == uid + updatedAt > cursor` depois da primeira
 * sincronização completa; o cache sozinho só hidrata/offline.
 *
 * Deleções são tombstone (`deletedAt` + `updatedAt:
 * serverTimestamp()`), reconciliação completa periódica (7 dias) e
 * manual corrigem escrita de cliente antigo/API que apague de verdade
 * ou grave sem `updatedAt`. Cursor, folga de 100 ms, teto anti-futuro,
 * legado sem `updatedAt` (`cursorlessReconciled`) e classificação de
 * erro são reusados de `investmentCache.ts` — uma implementação só da
 * máquina de watermark.
 *
 * Módulo sem Firebase: o armazenamento é injetável para teste; no app
 * é o IndexedDB do navegador via `defaultTransactionCacheStore()`.
 */

import {
  FULL_RECONCILIATION_INTERVAL_MS,
  WATERMARK_MAX_FUTURE_SKEW_MS,
  applyInvestmentDocChanges,
  decodeCacheValue,
  encodeCacheValue,
  isFutureWatermark,
  planInvestmentSync,
  reconcileInvestmentSnapshot,
  type InvestmentCacheCorruption,
  type InvestmentCollectionCacheMeta,
  type InvestmentDoc,
  type InvestmentDocChange,
  type InvestmentSyncPlan,
  type InvestmentWatermark,
} from './investmentCache';
import { toDateValue } from './paidStatus';
import type { Transaction } from '../types';

export {
  FULL_RECONCILIATION_INTERVAL_MS as TRANSACTION_FULL_RECONCILIATION_INTERVAL_MS,
};
export type TransactionCacheMeta = InvestmentCollectionCacheMeta;
export type TransactionSyncPlan = InvestmentSyncPlan;
export type TransactionWatermark = InvestmentWatermark;
export type TransactionDocChange = InvestmentDocChange;
export type TransactionDoc = InvestmentDoc;

const PAYLOAD_VERSION = 1;
const DB_NAME = 'vidi-transactions-cache-v1';
const STORE_NAME = 'entries';
/** Flag anti-flush do logout (localStorage, compartilhada entre abas). */
const CLEARED_FLAG_KEY = 'vidi:transactions-cache:cleared';
/**
 * Teto de segurança do payload. IndexedDB aguenta muito mais que o
 * localStorage, mas um payload absurdo indica corrupção/loop; acima
 * disso descartamos o cache (próxima abertura sincroniza completo) em
 * vez de gravar dezenas de MB a cada snapshot.
 */
export const MAX_TRANSACTION_CACHE_CHARS = 25_000_000;
export const MAX_TRANSACTION_CACHE_ITEMS = 100_000;

export interface TransactionCacheStore {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
  remove(key: string): Promise<void>;
  clearAll(): Promise<void>;
}

export interface LoadedTransactionCache {
  transactions: Transaction[];
  meta: TransactionCacheMeta;
}

const EMPTY_META: TransactionCacheMeta = {
  savedAt: null,
  cursor: null,
  lastFullSyncAt: null,
  cursorlessReconciled: false,
  hasCache: false,
  corruption: null,
};

function corruptMeta(corruption: InvestmentCacheCorruption): TransactionCacheMeta {
  return { ...EMPTY_META, corruption };
}

// ---------------------------------------------------------------------------
// Flag de logout (mesmo contrato do cache de investimentos)
// ---------------------------------------------------------------------------

interface FlagStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

function defaultFlagStorage(): FlagStorage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function isTransactionCachePersistSuppressed(
  storage: FlagStorage | null = defaultFlagStorage()
): boolean {
  if (!storage) return false;
  try {
    return storage.getItem(CLEARED_FLAG_KEY) !== null;
  } catch {
    return false;
  }
}

/**
 * Logout: arma a flag anti-flush e apaga o IndexedDB de transações de
 * todos os usuários deste aparelho. A flag é síncrona (vence flush de
 * desmontagem de qualquer aba); a remoção é assíncrona best-effort —
 * mesmo se falhar, a flag faz a próxima leitura descartar o payload.
 */
export function clearTransactionCache(
  store: TransactionCacheStore | null = defaultTransactionCacheStore(),
  storage: FlagStorage | null = defaultFlagStorage(),
  now: number = Date.now()
): Promise<void> {
  try {
    storage?.setItem(CLEARED_FLAG_KEY, String(now));
  } catch {
    // Sem flag, ao menos tenta remover os dados abaixo.
  }
  if (!store) return Promise.resolve();
  return store.clearAll().catch(() => undefined);
}

/** Login confirmado: persistir volta a ser permitido. */
export function resumeTransactionCachePersist(
  storage: FlagStorage | null = defaultFlagStorage()
): void {
  try {
    storage?.removeItem?.(CLEARED_FLAG_KEY);
  } catch {
    // Se a flag não sair, o cache só não persiste nesta sessão.
  }
}

// ---------------------------------------------------------------------------
// IndexedDB (adapter padrão) e memória (teste)
// ---------------------------------------------------------------------------

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE_NAME)) {
        request.result.createObjectStore(STORE_NAME);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('IndexedDB bloqueado por outra aba'));
  });
}

function idbRequest<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function idbTransaction<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>
): Promise<T> {
  const db = await openDb();
  try {
    const tx = db.transaction(STORE_NAME, mode);
    const result = await idbRequest(run(tx.objectStore(STORE_NAME)));
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
    return result;
  } finally {
    db.close();
  }
}

let defaultStore: TransactionCacheStore | null | undefined;

/** Store IndexedDB do navegador, ou null fora dele/sem suporte. */
export function defaultTransactionCacheStore(): TransactionCacheStore | null {
  if (defaultStore !== undefined) return defaultStore;
  if (typeof indexedDB === 'undefined') {
    defaultStore = null;
    return defaultStore;
  }
  defaultStore = {
    get: (key) => idbTransaction('readonly', (store) => store.get(key)),
    set: async (key, value) => {
      await idbTransaction('readwrite', (store) => store.put(value, key));
    },
    remove: async (key) => {
      await idbTransaction('readwrite', (store) => store.delete(key));
    },
    clearAll: async () => {
      await idbTransaction('readwrite', (store) => store.clear());
    },
  };
  return defaultStore;
}

/** Store em memória para teste (mesma interface do IndexedDB). */
export function memoryTransactionCacheStore(): TransactionCacheStore & {
  data: Map<string, unknown>;
} {
  const data = new Map<string, unknown>();
  return {
    data,
    get: async (key) => data.get(key),
    set: async (key, value) => {
      data.set(key, value);
    },
    remove: async (key) => {
      data.delete(key);
    },
    clearAll: async () => {
      data.clear();
    },
  };
}

// ---------------------------------------------------------------------------
// Validação de forma da hidratação
// ---------------------------------------------------------------------------

const TX_TYPES = new Set(['income', 'expense', 'transfer']);
const PAYMENT_TYPES = new Set(['credit', 'debit']);

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isOptionalString(value: unknown): boolean {
  return value === undefined || value === null || typeof value === 'string';
}

function isOptionalBool(value: unknown): boolean {
  return value === undefined || value === null || typeof value === 'boolean';
}

function isDateLike(value: unknown): boolean {
  // Forma revivida do cache ({seconds, nanoseconds}) também vale:
  // toDateValue não a conhece, então checa explicitamente.
  if (
    value &&
    typeof value === 'object' &&
    typeof (value as Record<string, unknown>).seconds === 'number' &&
    typeof (value as Record<string, unknown>).nanoseconds === 'number'
  ) {
    return true;
  }
  return toDateValue(value) !== null;
}

function isOptionalDate(value: unknown): boolean {
  return value === undefined || value === null || isDateLike(value);
}

/**
 * Forma mínima para uma transação hidratada ser confiável. Cache
 * parcial/adulterado é pior que cache nenhum: com watermark, o
 * documento que falta nunca seria buscado e o saldo ficaria errado em
 * silêncio. Qualquer item inválido descarta a coleção inteira.
 */
export function isValidCachedTransaction(
  item: unknown,
  userId: string
): item is Transaction {
  if (!item || typeof item !== 'object') return false;
  const tx = item as Record<string, unknown>;
  return (
    typeof tx.id === 'string' &&
    tx.id.length > 0 &&
    tx.userId === userId &&
    typeof tx.accountId === 'string' &&
    tx.accountId.length > 0 &&
    isFiniteNumber(tx.amount) &&
    typeof tx.type === 'string' &&
    TX_TYPES.has(tx.type) &&
    typeof tx.paymentType === 'string' &&
    PAYMENT_TYPES.has(tx.paymentType) &&
    typeof tx.category === 'string' &&
    typeof tx.description === 'string' &&
    isDateLike(tx.date) &&
    isOptionalDate(tx.dueDate) &&
    isOptionalDate(tx.paidAt) &&
    isOptionalDate(tx.createdAt) &&
    isOptionalDate(tx.updatedAt) &&
    isOptionalBool(tx.isPaid) &&
    isOptionalBool(tx.isRecurring) &&
    isOptionalString(tx.groupId) &&
    isOptionalString(tx.invoiceAccountId) &&
    isOptionalString(tx.invoiceDueDate) &&
    (tx.installment === undefined || tx.installment === null || isFiniteNumber(tx.installment)) &&
    (tx.totalInstallments === undefined ||
      tx.totalInstallments === null ||
      isFiniteNumber(tx.totalInstallments)) &&
    (tx.splits === undefined ||
      tx.splits === null ||
      (Array.isArray(tx.splits) &&
        tx.splits.every(
          (split) =>
            split &&
            typeof split === 'object' &&
            typeof (split as Record<string, unknown>).category === 'string' &&
            isFiniteNumber((split as Record<string, unknown>).amount)
        ))) &&
    // Tombstone nunca é persistido; se apareceu, o payload não é nosso.
    (tx.deletedAt === undefined || tx.deletedAt === null)
  );
}

/** Documento excluído (tombstone): fora da tela/cache, avança cursor. */
export function isTransactionTombstone(data: Record<string, unknown>): boolean {
  return data.deletedAt !== undefined && data.deletedAt !== null;
}

/**
 * Ordem da tela: data desc (a query antiga era `orderBy('date','desc')`).
 * Watermark/reconciliação entregam em ordem de `updatedAt`/arbitrária;
 * ordenar aqui mantém lista, faturas e dedup com o comportamento de
 * antes. Empate estável por id para não piscar entre snapshots.
 */
export function sortTransactions(transactions: readonly Transaction[]): Transaction[] {
  return [...transactions].sort((a, b) => {
    const aTime = toDateValue(a.date)?.getTime() ?? 0;
    const bTime = toDateValue(b.date)?.getTime() ?? 0;
    if (aTime !== bTime) return bTime - aTime;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

/** Aplica docChanges do listener (added/modified/removed/tombstone). */
export function applyTransactionDocChanges(
  current: readonly Transaction[],
  changes: readonly TransactionDocChange[]
): Transaction[] {
  const next = applyInvestmentDocChanges(current, changes);
  return next === current ? (current as Transaction[]) : sortTransactions(next);
}

/** Reconcilia com o conjunto autoritativo da sincronização completa. */
export function reconcileTransactionSnapshot(
  current: readonly Transaction[],
  docs: readonly TransactionDoc[]
): Transaction[] {
  const next = reconcileInvestmentSnapshot(current, docs);
  return sortTransactions(next);
}

/** Decide full × watermark nesta abertura (mesma máquina dos investimentos). */
export function planTransactionSync(
  meta: TransactionCacheMeta,
  options: { now?: number; forceFull?: boolean } = {}
): TransactionSyncPlan {
  return planInvestmentSync(meta, options);
}

// ---------------------------------------------------------------------------
// Leitura/gravação do payload por usuário
// ---------------------------------------------------------------------------

interface CachePayload {
  version: number;
  userId: string;
  savedAt: number;
  cursor: InvestmentWatermark | null;
  lastFullSyncAt: number | null;
  cursorlessReconciled?: boolean;
  items: unknown[];
}

const DATE_FIELDS = ['date', 'dueDate', 'paidAt', 'createdAt', 'updatedAt'] as const;

function reviveTransactionDates(tx: Transaction): Transaction {
  const out: Record<string, unknown> = { ...(tx as unknown as Record<string, unknown>) };
  for (const field of DATE_FIELDS) {
    const value = out[field];
    if (
      value &&
      typeof value === 'object' &&
      !(value instanceof Date) &&
      typeof (value as Record<string, unknown>).seconds === 'number'
    ) {
      const seconds = (value as Record<string, unknown>).seconds as number;
      const nanoseconds = (value as Record<string, unknown>).nanoseconds;
      out[field] = new Date(
        seconds * 1000 + (typeof nanoseconds === 'number' ? nanoseconds / 1_000_000 : 0)
      );
    }
  }
  return out as unknown as Transaction;
}

function cacheKey(userId: string): string {
  return `v1:${userId}`;
}

function isValidCursor(value: unknown): value is InvestmentWatermark {
  if (!value || typeof value !== 'object') return false;
  const wm = value as Record<string, unknown>;
  return (
    typeof wm.seconds === 'number' &&
    Number.isInteger(wm.seconds) &&
    wm.seconds >= 0 &&
    wm.seconds <= 253_402_300_799 &&
    typeof wm.nanoseconds === 'number' &&
    Number.isInteger(wm.nanoseconds) &&
    wm.nanoseconds >= 0 &&
    wm.nanoseconds < 1_000_000_000 &&
    (wm.seconds > 0 || wm.nanoseconds > 0)
  );
}

/**
 * Hidrata as transações salvas deste usuário (vazio se não houver).
 * Payload/itens corrompidos viram estado de recuperação (sync
 * completa), nunca confiança silenciosa num cursor podre.
 */
export async function loadTransactionCache(
  store: TransactionCacheStore | null,
  userId: string,
  options: { now?: number; flagStorage?: FlagStorage | null } = {}
): Promise<LoadedTransactionCache> {
  const now = options.now ?? Date.now();
  if (!store || !userId) return { transactions: [], meta: EMPTY_META };
  if (isTransactionCachePersistSuppressed(options.flagStorage)) {
    // Logout anterior não conseguiu apagar (ou outra aba): descarta.
    void store.remove(cacheKey(userId)).catch(() => undefined);
    return { transactions: [], meta: EMPTY_META };
  }
  let raw: unknown;
  try {
    raw = await store.get(cacheKey(userId));
  } catch {
    return { transactions: [], meta: EMPTY_META };
  }
  if (raw === undefined || raw === null) return { transactions: [], meta: EMPTY_META };
  const parsed = raw as Partial<CachePayload>;
  if (
    typeof parsed !== 'object' ||
    parsed.version !== PAYLOAD_VERSION ||
    parsed.userId !== userId ||
    !Array.isArray(parsed.items) ||
    parsed.items.length > MAX_TRANSACTION_CACHE_ITEMS ||
    !isFiniteNumber(parsed.savedAt) ||
    parsed.savedAt <= 0
  ) {
    return { transactions: [], meta: corruptMeta('invalid-payload') };
  }
  const transactions: Transaction[] = [];
  const seenIds = new Set<string>();
  for (const rawItem of parsed.items) {
    const item = decodeCacheValue(rawItem);
    if (!isValidCachedTransaction(item, userId) || seenIds.has(item.id)) {
      return { transactions: [], meta: corruptMeta('invalid-items') };
    }
    seenIds.add(item.id);
    transactions.push(item);
  }
  const lastFullSyncAt =
    isFiniteNumber(parsed.lastFullSyncAt) &&
    parsed.lastFullSyncAt > 0 &&
    parsed.lastFullSyncAt <= now + WATERMARK_MAX_FUTURE_SKEW_MS
      ? parsed.lastFullSyncAt
      : null;
  let cursor: InvestmentWatermark | null = null;
  let corruption: InvestmentCacheCorruption | null = null;
  if (parsed.cursor !== null && parsed.cursor !== undefined) {
    if (!isValidCursor(parsed.cursor)) corruption = 'invalid-cursor';
    else if (isFutureWatermark(parsed.cursor, now)) corruption = 'future-cursor';
    else if (lastFullSyncAt === null) corruption = 'invalid-cursor';
    else cursor = parsed.cursor;
  } else if (
    parsed.lastFullSyncAt !== null &&
    parsed.lastFullSyncAt !== undefined &&
    lastFullSyncAt === null
  ) {
    corruption = 'invalid-cursor';
  }
  return {
    // Datas revivem como Date: a UI faz `new Date(tx.date)` no
    // fallback de Timestamp, e {seconds, nanoseconds} viraria
    // Invalid Date em lista/filtros/faturas.
    transactions: sortTransactions(transactions.map(reviveTransactionDates)),
    meta: {
      savedAt: parsed.savedAt,
      cursor,
      lastFullSyncAt: corruption ? null : lastFullSyncAt,
      cursorlessReconciled:
        parsed.cursorlessReconciled === true &&
        cursor === null &&
        lastFullSyncAt !== null &&
        corruption === null,
      hasCache: true,
      corruption,
    },
  };
}

export interface SaveTransactionCacheOptions {
  cursor: InvestmentWatermark | null;
  lastFullSyncAt: number | null;
  cursorlessReconciled?: boolean;
  maxChars?: number;
  flagStorage?: FlagStorage | null;
}

/**
 * Persiste transações + cursor/reconciliação. Retorna false sem lançar
 * se o store falhar ou o teto estourar; em qualquer falha o cache
 * velho é removido — itens/cursor antigos fariam a próxima abertura
 * confiar num watermark que já não corresponde aos dados.
 */
export async function saveTransactionCache(
  store: TransactionCacheStore | null,
  userId: string,
  transactions: readonly Transaction[],
  options: SaveTransactionCacheOptions,
  now: number = Date.now()
): Promise<boolean> {
  if (!store || !userId) return false;
  if (isTransactionCachePersistSuppressed(options.flagStorage)) return false;
  const key = cacheKey(userId);
  const discardOldCache = async () => {
    try {
      await store.remove(key);
    } catch {
      // Nada mais a fazer; sem payload a próxima abertura sincroniza completo.
    }
  };
  try {
    if (transactions.length > MAX_TRANSACTION_CACHE_ITEMS) {
      await discardOldCache();
      return false;
    }
    const lastFullSyncAt =
      isFiniteNumber(options.lastFullSyncAt) &&
      options.lastFullSyncAt > 0 &&
      options.lastFullSyncAt <= now + WATERMARK_MAX_FUTURE_SKEW_MS
        ? options.lastFullSyncAt
        : null;
    const cursor =
      options.cursor &&
      isValidCursor(options.cursor) &&
      !isFutureWatermark(options.cursor, now) &&
      lastFullSyncAt !== null
        ? options.cursor
        : null;
    const payload: CachePayload = {
      version: PAYLOAD_VERSION,
      userId,
      savedAt: now,
      cursor,
      lastFullSyncAt,
      ...(options.cursorlessReconciled && cursor === null && lastFullSyncAt !== null
        ? { cursorlessReconciled: true }
        : {}),
      items: transactions.map((tx) => encodeCacheValue(tx)),
    };
    // Estimativa de tamanho sem serializar duas vezes no caminho comum:
    // o JSON é o que o teto mede (IndexedDB guarda o objeto, mas a
    // ordem de grandeza é a mesma).
    if (JSON.stringify(payload).length > (options.maxChars ?? MAX_TRANSACTION_CACHE_CHARS)) {
      await discardOldCache();
      return false;
    }
    await store.set(key, payload);
    return true;
  } catch {
    await discardOldCache();
    return false;
  }
}
