/**
 * Cache local + leitura incremental real dos investimentos.
 *
 * Como a leitura cobrada cai de verdade:
 *
 * 1. **Watermark (`updatedAt > cursor`)** — depois da primeira
 *    sincronização completa, o listener de cada coleção
 *    (`investments`/`investmentOperations`) ouve só
 *    `where('userId','==',uid) + where('updatedAt','>',cursor) +
 *    orderBy('updatedAt')`. O cursor é o maior `updatedAt` confirmado
 *    pelo servidor (menos uma folga de 100 ms, ver
 *    `WATERMARK_OVERLAP_MS`), salvo por usuário/coleção junto do cache
 *    local. Reabrir a tela cobra só os documentos alterados desde o
 *    cursor (mínimo de 1 leitura por query), não a coleção inteira.
 *    É isto — e não o cache persistente do Firestore — que economiza
 *    na reabertura típica: pela regra de billing, listener desconectado
 *    por mais de 30 minutos é cobrado como query nova sobre o conjunto
 *    de resultados; com a query de watermark esse conjunto é só o que
 *    mudou. O cache persistente (IndexedDB, `src/firebase.ts`) continua
 *    útil para offline e para reconexões dentro de 30 minutos.
 * 2. **Cache local (localStorage)** — hidrata a tela instantaneamente e
 *    mantém a carteira visível, com aviso, se o listener falhar (ex.:
 *    cota `resource-exhausted`). Sozinho ele não reduz cobrança; quem
 *    reduz é a query de watermark sobre os dados que ele guarda.
 *
 * Deleções usam **tombstone**: excluir grava `deletedAt` +
 * `updatedAt: serverTimestamp()` em vez de apagar o documento, então a
 * exclusão feita em outro aparelho/API entra pela query de watermark e
 * remove o item do cache. Como rede de segurança (cliente antigo que
 * apaga de verdade ou grava sem `updatedAt`, relógio adulterado etc.),
 * há **reconciliação completa periódica** (a cada
 * `FULL_RECONCILIATION_INTERVAL_MS`) e **manual** (botão
 * "Sincronizar tudo" na tela): listener sem watermark, conjunto
 * autoritativo do servidor substitui o cache.
 *
 * Primeira vez / legado: sem cache, cache v1 (sem cursor) ou nenhum
 * documento com `updatedAt` => sincronização completa; o cursor nasce
 * dela. Documentos legados sem `updatedAt` que já estão no cache
 * continuam válidos: toda escrita atual (app com `serverTimestamp()`,
 * API v1) carimba `updatedAt`, então qualquer alteração/exclusão
 * futura deles entra pelo watermark; o que escapar disso a
 * reconciliação periódica corrige.
 *
 * Módulo puro: não importa Firebase nem acessa rede. O storage é
 * injetável para teste; no app é o `localStorage` do navegador.
 */

import type { Investment, InvestmentOperation } from './investments';

export interface InvestmentCacheStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

export type InvestmentCacheCollection = 'assets' | 'operations';

/** Cursor de watermark: maior `updatedAt` confirmado (precisão de ns). */
export interface InvestmentWatermark {
  seconds: number;
  nanoseconds: number;
}

export interface InvestmentCollectionCacheMeta {
  /** Epoch ms da última persistência confirmada pelo servidor. */
  savedAt: number | null;
  cursor: InvestmentWatermark | null;
  /** Epoch ms da última reconciliação completa confirmada. */
  lastFullSyncAt: number | null;
  /** Havia payload válido deste usuário/coleção no aparelho. */
  hasCache: boolean;
}

export interface LoadedInvestmentCache {
  assets: Investment[];
  operations: InvestmentOperation[];
  assetsMeta: InvestmentCollectionCacheMeta;
  operationsMeta: InvestmentCollectionCacheMeta;
  /** Atalhos de `assetsMeta.savedAt` / `operationsMeta.savedAt`. */
  assetsSavedAt: number | null;
  operationsSavedAt: number | null;
}

/**
 * Payload v2: itens + cursor + última reconciliação. A chave continua
 * `v1` para o payload antigo ser lido (hidrata a tela) e migrado na
 * primeira persistência; v1 não tem cursor, então força sync completa.
 */
const CACHE_PAYLOAD_VERSION = 2;
const KEY_PREFIX = 'vidi:investments-cache';
/**
 * Tetos de segurança do JSON gravado. O localStorage costuma limitar
 * ~5 MB por origem (compartilhado com os caches de cotações/índices);
 * acima disso preferimos descartar o cache a estourar a cota e quebrar
 * os outros caches. Vale teto por coleção E teto total das duas.
 * A carteira atual (47 ativos + ~1.140 operações) fica bem abaixo.
 */
export const MAX_CACHE_COLLECTION_CHARS = 3_000_000;
export const MAX_CACHE_TOTAL_CHARS = 4_000_000;
/** Reconciliação completa automática quando a última passa disto. */
export const FULL_RECONCILIATION_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * Folga subtraída do cursor ao avançar. A query é `updatedAt > cursor`;
 * sem folga, um documento gravado no mesmo instante (ns) do maior já
 * visto, mas fora daquele snapshot, ficaria para trás para sempre.
 * Com 100 ms de folga ele é relido na próxima abertura (custo: os
 * documentos alterados nos últimos 100 ms antes do cursor, em geral
 * 1) e o cursor continua estável entre aberturas sem mudança.
 */
export const WATERMARK_OVERLAP_MS = 100;

export function investmentCacheKey(userId: string, collection: InvestmentCacheCollection): string {
  return `${KEY_PREFIX}:v1:${userId}:${collection}`;
}

/**
 * Flag de "cache limpo no logout" no próprio localStorage (compartilhado
 * entre abas): o flush de desmontagem de qualquer aba — inclusive outra
 * aba que só percebe o logout pelo `onAuthStateChanged` — consulta a
 * flag antes de gravar e não ressuscita o cache apagado. A flag sai na
 * próxima montagem da tela já logada (`resumeInvestmentCachePersist`).
 */
function clearedFlagKey(userId: string): string {
  return `${KEY_PREFIX}:cleared:${userId}`;
}

export function isInvestmentCachePersistSuppressed(
  storage: InvestmentCacheStorage | null,
  userId: string
): boolean {
  if (!storage || !userId) return false;
  try {
    return storage.getItem(clearedFlagKey(userId)) !== null;
  } catch {
    return false;
  }
}

/**
 * Logout: apaga o cache local de investimentos do usuário e arma a flag
 * que vence o flush de desmontagem. O IndexedDB do Firestore é limpo à
 * parte em `src/firebase.ts` (exige `terminate()` + reload).
 */
export function clearInvestmentCache(
  storage: InvestmentCacheStorage | null,
  userId: string,
  now: number = Date.now()
): void {
  if (!storage || !userId) return;
  try {
    // Flag primeiro: se algo falhar no meio, nenhum flush regrava.
    storage.setItem(clearedFlagKey(userId), String(now));
  } catch {
    // Sem flag, ao menos tenta remover os dados abaixo.
  }
  for (const collection of ['assets', 'operations'] as const) {
    try {
      storage.removeItem?.(investmentCacheKey(userId, collection));
    } catch {
      // Storage indisponível: nada mais a fazer aqui.
    }
  }
}

/** Tela montada já logada: persistir volta a ser permitido. */
export function resumeInvestmentCachePersist(
  storage: InvestmentCacheStorage | null,
  userId: string
): void {
  if (!storage || !userId) return;
  try {
    storage.removeItem?.(clearedFlagKey(userId));
  } catch {
    // Se a flag não sair, o cache só não persiste nesta sessão.
  }
}

/** localStorage do navegador, ou null fora dele / se o acesso falhar. */
export function defaultInvestmentCacheStorage(): InvestmentCacheStorage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Serialização (Timestamp do Firestore não sobrevive ao JSON puro)
// ---------------------------------------------------------------------------

const TIMESTAMP_MARKER = '__vidiTimestamp';

interface TimestampLike {
  seconds: number;
  nanoseconds: number;
}

function timestampParts(value: unknown): TimestampLike | null {
  if (value instanceof Date) {
    const ms = value.getTime();
    if (!Number.isFinite(ms)) return null;
    const seconds = Math.floor(ms / 1000);
    return { seconds, nanoseconds: (ms - seconds * 1000) * 1_000_000 };
  }
  if (!value || typeof value !== 'object') return null;
  const obj = value as Record<string, unknown>;
  // Timestamp do SDK (web ou admin): tem toDate() e seconds/nanoseconds.
  // Detectar antes de recursar: os campos internos não são enumeráveis
  // da forma esperada e o JSON puro perderia a data.
  if (
    typeof obj.toDate === 'function' &&
    typeof obj.seconds === 'number' &&
    typeof obj.nanoseconds === 'number'
  ) {
    return { seconds: obj.seconds, nanoseconds: obj.nanoseconds };
  }
  if (typeof obj._seconds === 'number' && typeof obj._nanoseconds === 'number') {
    return { seconds: obj._seconds, nanoseconds: obj._nanoseconds };
  }
  // Forma já revivida do cache ({seconds, nanoseconds} e nada mais):
  // regrava como Timestamp para o round-trip ser estável.
  const keys = Object.keys(obj);
  if (
    keys.length === 2 &&
    typeof obj.seconds === 'number' &&
    typeof obj.nanoseconds === 'number'
  ) {
    return { seconds: obj.seconds, nanoseconds: obj.nanoseconds };
  }
  return null;
}

/** Converte um valor (com Timestamps/Dates aninhados) em JSON seguro. */
export function encodeCacheValue(value: unknown): unknown {
  const ts = timestampParts(value);
  if (ts) return { [TIMESTAMP_MARKER]: [ts.seconds, ts.nanoseconds] };
  if (Array.isArray(value)) return value.map((item) => encodeCacheValue(item));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (entry === undefined) continue;
      out[key] = encodeCacheValue(entry);
    }
    return out;
  }
  return value;
}

/**
 * Inverso de `encodeCacheValue`. Timestamp volta como
 * `{ seconds, nanoseconds }` puro — formato que `toDate()` de
 * `services/investments` já entende, sem precisar do SDK aqui.
 */
export function decodeCacheValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => decodeCacheValue(item));
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const marker = obj[TIMESTAMP_MARKER];
    if (
      Object.keys(obj).length === 1 &&
      Array.isArray(marker) &&
      typeof marker[0] === 'number' &&
      typeof marker[1] === 'number'
    ) {
      return { seconds: marker[0], nanoseconds: marker[1] };
    }
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(obj)) {
      out[key] = decodeCacheValue(entry);
    }
    return out;
  }
  return value;
}

/** Stringify estável (chaves ordenadas) para comparar documentos. */
function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries
      .map(([key, entry]) => `${JSON.stringify(key)}:${stableStringify(entry)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/**
 * Igualdade profunda entre dois documentos, normalizando Timestamp/Date/
 * forma revivida do cache para a mesma representação. É o que permite
 * reaproveitar a referência do objeto em memória quando o snapshot traz
 * um documento idêntico ao já exibido (ex.: snapshot do IndexedDB logo
 * após hidratar do localStorage).
 */
export function cacheValuesEqual(a: unknown, b: unknown): boolean {
  return stableStringify(encodeCacheValue(a)) === stableStringify(encodeCacheValue(b));
}

// ---------------------------------------------------------------------------
// Watermark
// ---------------------------------------------------------------------------

function isValidWatermark(value: unknown): value is InvestmentWatermark {
  if (!value || typeof value !== 'object') return false;
  const wm = value as Record<string, unknown>;
  return (
    typeof wm.seconds === 'number' &&
    Number.isFinite(wm.seconds) &&
    typeof wm.nanoseconds === 'number' &&
    Number.isInteger(wm.nanoseconds) &&
    wm.nanoseconds >= 0 &&
    wm.nanoseconds < 1_000_000_000
  );
}

/** `updatedAt` (Timestamp/Date/forma do cache/ISO) -> watermark, ou null. */
export function watermarkFromValue(value: unknown): InvestmentWatermark | null {
  const parts = timestampParts(value);
  if (parts && isValidWatermark(parts)) return parts;
  if (typeof value === 'string' || typeof value === 'number') {
    const ms = typeof value === 'number' ? value : Date.parse(value);
    if (Number.isFinite(ms)) return watermarkFromValue(new Date(ms));
  }
  return null;
}

export function compareWatermarks(
  a: InvestmentWatermark,
  b: InvestmentWatermark
): number {
  if (a.seconds !== b.seconds) return a.seconds < b.seconds ? -1 : 1;
  if (a.nanoseconds !== b.nanoseconds) return a.nanoseconds < b.nanoseconds ? -1 : 1;
  return 0;
}

export function watermarksEqual(
  a: InvestmentWatermark | null,
  b: InvestmentWatermark | null
): boolean {
  if (a === null || b === null) return a === b;
  return compareWatermarks(a, b) === 0;
}

function subtractOverlap(wm: InvestmentWatermark): InvestmentWatermark {
  const overlapNs = WATERMARK_OVERLAP_MS * 1_000_000;
  let { seconds, nanoseconds } = wm;
  nanoseconds -= overlapNs;
  while (nanoseconds < 0) {
    seconds -= 1;
    nanoseconds += 1_000_000_000;
  }
  return { seconds, nanoseconds };
}

/**
 * Avança o cursor a partir dos `updatedAt` de um snapshot confirmado
 * pelo servidor (quem chama garante isso; snapshot de cache/pendente
 * nunca avança). Sem candidato maior que o cursor atual, devolve o
 * próprio cursor — é o que torna a abertura sem mudanças estável.
 */
export function advanceWatermark(
  cursor: InvestmentWatermark | null,
  updatedAtValues: readonly unknown[]
): InvestmentWatermark | null {
  let max: InvestmentWatermark | null = null;
  for (const value of updatedAtValues) {
    const wm = watermarkFromValue(value);
    if (wm && (!max || compareWatermarks(wm, max) > 0)) max = wm;
  }
  if (!max) return cursor;
  const next = subtractOverlap(max);
  if (cursor && compareWatermarks(next, cursor) <= 0) return cursor;
  return next;
}

export type InvestmentSyncMode = 'full' | 'watermark';

export interface InvestmentSyncPlan {
  mode: InvestmentSyncMode;
  reason: 'no-cache' | 'legacy-no-cursor' | 'periodic' | 'manual' | 'watermark';
  cursor: InvestmentWatermark | null;
}

/**
 * Decide como ouvir a coleção nesta abertura:
 * - sem cache válido, cache legado sem cursor ou reconciliação vencida
 *   (7 dias) / pedida manualmente => completa;
 * - com cursor e reconciliação em dia => só `updatedAt > cursor`.
 */
export function planInvestmentSync(
  meta: InvestmentCollectionCacheMeta,
  options: { now?: number; forceFull?: boolean } = {}
): InvestmentSyncPlan {
  const now = options.now ?? Date.now();
  if (options.forceFull) return { mode: 'full', reason: 'manual', cursor: meta.cursor };
  if (!meta.hasCache) return { mode: 'full', reason: 'no-cache', cursor: null };
  if (!meta.cursor) return { mode: 'full', reason: 'legacy-no-cursor', cursor: null };
  if (
    meta.lastFullSyncAt === null ||
    now - meta.lastFullSyncAt >= FULL_RECONCILIATION_INTERVAL_MS
  ) {
    return { mode: 'full', reason: 'periodic', cursor: meta.cursor };
  }
  return { mode: 'watermark', reason: 'watermark', cursor: meta.cursor };
}

/** Documento excluído (tombstone): fora da tela/cache, mas avança cursor. */
export function isInvestmentTombstone(data: Record<string, unknown>): boolean {
  return data.deletedAt !== undefined && data.deletedAt !== null;
}

// ---------------------------------------------------------------------------
// Validação de forma da hidratação
// ---------------------------------------------------------------------------

const ASSET_TYPES = new Set(['stock', 'fii', 'etf', 'fund', 'fixed_income', 'crypto', 'other']);
const OPERATION_TYPES = new Set(['buy', 'sell', 'adjust', 'income', 'corporate', 'derivative']);

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isTimestampLike(value: unknown): boolean {
  return watermarkFromValue(value) !== null;
}

function isOptionalTimestamp(value: unknown): boolean {
  return value === undefined || value === null || isTimestampLike(value);
}

/**
 * Forma mínima para um ativo hidratado ser confiável. Cache parcial ou
 * adulterado é pior que cache nenhum: com watermark, o documento que
 * falta nunca seria buscado. Por isso qualquer item inválido descarta
 * a coleção inteira (sync completa) em vez de filtrar item a item.
 */
export function isValidCachedAsset(item: unknown, userId: string): item is Investment {
  if (!item || typeof item !== 'object') return false;
  const asset = item as Record<string, unknown>;
  return (
    typeof asset.id === 'string' &&
    asset.id.length > 0 &&
    asset.userId === userId &&
    typeof asset.name === 'string' &&
    asset.name.length > 0 &&
    typeof asset.type === 'string' &&
    ASSET_TYPES.has(asset.type) &&
    (asset.ticker === undefined || asset.ticker === null || typeof asset.ticker === 'string') &&
    (asset.nickname === undefined ||
      asset.nickname === null ||
      typeof asset.nickname === 'string') &&
    (asset.manualValue === undefined ||
      asset.manualValue === null ||
      isFiniteNumber(asset.manualValue)) &&
    isOptionalTimestamp(asset.manualValueAt) &&
    isOptionalTimestamp(asset.createdAt) &&
    isOptionalTimestamp(asset.updatedAt) &&
    // Tombstone nunca é persistido; se apareceu, o payload não é nosso.
    (asset.deletedAt === undefined || asset.deletedAt === null)
  );
}

export function isValidCachedOperation(
  item: unknown,
  userId: string
): item is InvestmentOperation {
  if (!item || typeof item !== 'object') return false;
  const op = item as Record<string, unknown>;
  return (
    typeof op.id === 'string' &&
    op.id.length > 0 &&
    op.userId === userId &&
    typeof op.investmentId === 'string' &&
    op.investmentId.length > 0 &&
    typeof op.type === 'string' &&
    OPERATION_TYPES.has(op.type) &&
    isTimestampLike(op.date) &&
    isFiniteNumber(op.quantity) &&
    isFiniteNumber(op.unitPrice) &&
    isFiniteNumber(op.amount) &&
    isOptionalTimestamp(op.createdAt) &&
    isOptionalTimestamp(op.updatedAt) &&
    (op.deletedAt === undefined || op.deletedAt === null)
  );
}

// ---------------------------------------------------------------------------
// Leitura/gravação do cache por usuário
// ---------------------------------------------------------------------------

interface CachePayload {
  version: number;
  userId: string;
  savedAt: number;
  cursor?: InvestmentWatermark | null;
  lastFullSyncAt?: number | null;
  items: unknown[];
}

const EMPTY_META: InvestmentCollectionCacheMeta = {
  savedAt: null,
  cursor: null,
  lastFullSyncAt: null,
  hasCache: false,
};

function loadCollection<T extends { id: string; userId: string }>(
  storage: InvestmentCacheStorage | null,
  userId: string,
  collection: InvestmentCacheCollection,
  validate: (item: unknown, userId: string) => item is T
): { items: T[]; meta: InvestmentCollectionCacheMeta } {
  if (!storage || !userId) return { items: [], meta: EMPTY_META };
  try {
    const raw = storage.getItem(investmentCacheKey(userId, collection));
    if (!raw) return { items: [], meta: EMPTY_META };
    const parsed = JSON.parse(raw) as Partial<CachePayload> | null;
    if (
      !parsed ||
      (parsed.version !== 1 && parsed.version !== CACHE_PAYLOAD_VERSION) ||
      parsed.userId !== userId ||
      !Array.isArray(parsed.items) ||
      parsed.items.length > 100_000 ||
      !isFiniteNumber(parsed.savedAt) ||
      parsed.savedAt <= 0
    ) {
      return { items: [], meta: EMPTY_META };
    }
    const cursor =
      parsed.version === CACHE_PAYLOAD_VERSION && isValidWatermark(parsed.cursor)
        ? parsed.cursor
        : null;
    const lastFullSyncAt =
      parsed.version === CACHE_PAYLOAD_VERSION &&
      isFiniteNumber(parsed.lastFullSyncAt) &&
      parsed.lastFullSyncAt > 0
        ? parsed.lastFullSyncAt
        : null;
    // Cursor sem reconciliação registrada não é confiável (payload
    // inconsistente): trata como legado e sincroniza completo.
    const items: T[] = [];
    const seenIds = new Set<string>();
    for (const rawItem of parsed.items) {
      const item = decodeCacheValue(rawItem);
      if (!validate(item, userId) || seenIds.has(item.id)) {
        return { items: [], meta: EMPTY_META };
      }
      seenIds.add(item.id);
      items.push(item);
    }
    return {
      items,
      meta: {
        savedAt: parsed.savedAt,
        cursor: lastFullSyncAt === null ? null : cursor,
        lastFullSyncAt,
        hasCache: true,
      },
    };
  } catch {
    // JSON corrompido / storage indisponível: trata como sem cache.
    return { items: [], meta: EMPTY_META };
  }
}

/** Hidrata ativos e operações salvos deste usuário (vazio se não houver). */
export function loadInvestmentCache(
  storage: InvestmentCacheStorage | null,
  userId: string
): LoadedInvestmentCache {
  const assets = loadCollection<Investment>(storage, userId, 'assets', isValidCachedAsset);
  const operations = loadCollection<InvestmentOperation>(
    storage,
    userId,
    'operations',
    isValidCachedOperation
  );
  return {
    assets: assets.items,
    operations: operations.items,
    assetsMeta: assets.meta,
    operationsMeta: operations.meta,
    assetsSavedAt: assets.meta.savedAt,
    operationsSavedAt: operations.meta.savedAt,
  };
}

export interface SaveInvestmentCacheOptions {
  cursor: InvestmentWatermark | null;
  lastFullSyncAt: number | null;
  /** Injetáveis para teste; padrão são os tetos do módulo. */
  maxCollectionChars?: number;
  maxTotalChars?: number;
}

/**
 * Persiste uma coleção do usuário com cursor/reconciliação. Retorna
 * false (sem lançar) se o storage estiver indisponível/cheio ou os
 * tetos estourarem — cache é otimização, nunca pode quebrar a tela.
 * Em qualquer falha de persistência o cache velho da coleção é
 * REMOVIDO: manter itens/cursor antigos faria a próxima abertura
 * confiar num watermark que já não corresponde aos dados salvos.
 * Com a flag de logout armada, não grava nem remove nada.
 */
export function saveInvestmentCacheCollection(
  storage: InvestmentCacheStorage | null,
  userId: string,
  collection: InvestmentCacheCollection,
  items: readonly { id: string; userId: string }[],
  options: SaveInvestmentCacheOptions,
  now: number = Date.now()
): boolean {
  if (!storage || !userId) return false;
  if (isInvestmentCachePersistSuppressed(storage, userId)) return false;
  const key = investmentCacheKey(userId, collection);
  const discardOldCache = () => {
    try {
      storage.removeItem?.(key);
    } catch {
      // Nada mais a fazer; a próxima sync completa se o payload sumir
      // ou o cursor não bater com os itens.
    }
  };
  try {
    const payload: CachePayload = {
      version: CACHE_PAYLOAD_VERSION,
      userId,
      savedAt: now,
      cursor: options.cursor,
      lastFullSyncAt: options.lastFullSyncAt,
      items: items.map((item) => encodeCacheValue(item)),
    };
    const raw = JSON.stringify(payload);
    const maxCollection = options.maxCollectionChars ?? MAX_CACHE_COLLECTION_CHARS;
    const maxTotal = options.maxTotalChars ?? MAX_CACHE_TOTAL_CHARS;
    if (raw.length > maxCollection) {
      discardOldCache();
      return false;
    }
    const otherCollection: InvestmentCacheCollection =
      collection === 'assets' ? 'operations' : 'assets';
    const otherRaw = storage.getItem(investmentCacheKey(userId, otherCollection));
    if (raw.length + (otherRaw?.length ?? 0) > maxTotal) {
      discardOldCache();
      return false;
    }
    storage.setItem(key, raw);
    return true;
  } catch {
    discardOldCache();
    return false;
  }
}

// ---------------------------------------------------------------------------
// Aplicação incremental de snapshots
// ---------------------------------------------------------------------------

export interface InvestmentDocChange {
  type: 'added' | 'modified' | 'removed';
  id: string;
  /** Dados do documento (sem o id); ausente em 'removed'. */
  data?: Record<string, unknown>;
}

export interface InvestmentDoc {
  id: string;
  data: Record<string, unknown>;
}

function docToItem<T extends { id: string }>(doc: InvestmentDoc): T {
  return { ...doc.data, id: doc.id } as T;
}

/**
 * Aplica `snapshot.docChanges()` sobre o estado atual:
 * - added: entra no fim; se o id já existe (snapshot inicial após
 *   hidratar do cache traz tudo como 'added'), substitui no lugar;
 * - modified: substitui no lugar, preservando a ordem;
 * - removed e tombstone (`deletedAt`): sai da lista.
 * Documento com conteúdo idêntico ao atual mantém a referência antiga,
 * e se nada mudou de fato a própria lista atual é devolvida (mesma
 * referência) para o React não re-renderizar à toa.
 */
export function applyInvestmentDocChanges<T extends { id: string }>(
  current: readonly T[],
  changes: readonly InvestmentDocChange[]
): T[] {
  if (changes.length === 0) return current as T[];
  const indexById = new Map<string, number>();
  current.forEach((item, index) => indexById.set(item.id, index));
  const next: (T | null)[] = [...current];
  let changed = false;

  for (const change of changes) {
    const existingIndex = indexById.get(change.id);
    const isRemoval =
      change.type === 'removed' || (change.data !== undefined && isInvestmentTombstone(change.data));
    if (isRemoval) {
      if (existingIndex !== undefined && next[existingIndex] !== null) {
        next[existingIndex] = null;
        indexById.delete(change.id);
        changed = true;
      }
      continue;
    }
    if (!change.data) continue;
    const item = docToItem<T>({ id: change.id, data: change.data });
    if (existingIndex !== undefined && next[existingIndex] !== null) {
      if (!cacheValuesEqual(next[existingIndex], item)) {
        next[existingIndex] = item;
        changed = true;
      }
    } else {
      indexById.set(change.id, next.length);
      next.push(item);
      changed = true;
    }
  }

  if (!changed) return current as T[];
  return next.filter((item): item is T => item !== null);
}

/**
 * Reconcilia o estado com o conjunto autoritativo de uma sincronização
 * completa confirmada pelo servidor: documento ausente (apagado de
 * verdade por cliente antigo) e tombstone saem; idênticos reaproveitam
 * a referência atual.
 */
export function reconcileInvestmentSnapshot<T extends { id: string }>(
  current: readonly T[],
  docs: readonly InvestmentDoc[]
): T[] {
  const liveDocs = docs.filter((doc) => !isInvestmentTombstone(doc.data));
  const currentById = new Map<string, T>();
  for (const item of current) currentById.set(item.id, item);
  let identical = liveDocs.length === current.length;
  const next = liveDocs.map((doc, index) => {
    const item = docToItem<T>(doc);
    const existing = currentById.get(doc.id);
    if (existing && cacheValuesEqual(existing, item)) {
      if (current[index] !== existing) identical = false;
      return existing;
    }
    identical = false;
    return item;
  });
  return identical ? (current as T[]) : next;
}

// ---------------------------------------------------------------------------
// Máquina de estados da sincronização (cota mantém o cache na tela)
// ---------------------------------------------------------------------------

export type InvestmentSyncErrorKind = 'quota' | 'offline' | 'index' | 'other';

export interface InvestmentSyncState {
  status: 'syncing' | 'synced' | 'error';
  mode: InvestmentSyncMode;
  errorKind: InvestmentSyncErrorKind | null;
  /** Última confirmação do servidor (epoch ms); null = nunca nesta cópia. */
  savedAt: number | null;
}

export type InvestmentSyncEvent =
  | { type: 'start'; mode: InvestmentSyncMode }
  | { type: 'cache-snapshot' }
  | { type: 'server-confirmed'; savedAt: number }
  | { type: 'error'; error: unknown };

export function initialInvestmentSyncState(
  mode: InvestmentSyncMode,
  savedAt: number | null
): InvestmentSyncState {
  return { status: 'syncing', mode, errorKind: null, savedAt };
}

/**
 * Transições por coleção:
 * - start: (re)ouvindo, ainda sem confirmação do servidor;
 * - cache-snapshot: snapshot só do IndexedDB — NÃO confirma nada,
 *   savedAt não avança;
 * - server-confirmed: snapshot do servidor (mesmo metadata-only, ex.:
 *   `fromCache` virando false) — sincronizado, savedAt avança;
 * - error: listener morreu (cota/offline/índice/outro) — dados em
 *   cache continuam na tela com aviso; savedAt fica no último ok.
 */
export function transitionInvestmentSync(
  state: InvestmentSyncState,
  event: InvestmentSyncEvent
): InvestmentSyncState {
  switch (event.type) {
    case 'start':
      return { ...state, status: 'syncing', mode: event.mode, errorKind: null };
    case 'cache-snapshot':
      return state;
    case 'server-confirmed':
      return { ...state, status: 'synced', errorKind: null, savedAt: event.savedAt };
    case 'error':
      return { ...state, status: 'error', errorKind: classifyInvestmentSyncError(event.error) };
  }
}

function errorCode(error: unknown): string {
  if (error && typeof error === 'object' && 'code' in error) {
    return String((error as { code?: unknown }).code || '').toLowerCase();
  }
  return '';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message.toLowerCase() : '';
}

export function isFirestoreQuotaError(error: unknown): boolean {
  return classifyInvestmentSyncError(error) === 'quota';
}

export function classifyInvestmentSyncError(error: unknown): InvestmentSyncErrorKind {
  const code = errorCode(error);
  const message = errorMessage(error);
  if (code.includes('resource-exhausted') || message.includes('quota')) return 'quota';
  if (code.includes('failed-precondition') && message.includes('index')) return 'index';
  if (
    code.includes('unavailable') ||
    code.includes('deadline-exceeded') ||
    code.includes('network')
  ) {
    return 'offline';
  }
  return 'other';
}

function formatSavedAt(savedAt: number | null | undefined): string {
  if (!savedAt || !Number.isFinite(savedAt)) return '';
  const date = new Date(savedAt);
  if (Number.isNaN(date.getTime())) return '';
  return ` (salvos neste aparelho em ${date.toLocaleString('pt-BR')})`;
}

/**
 * Mensagem para falha do listener. Com dados em cache, a tela continua
 * mostrando a carteira e o aviso diz que ela pode estar desatualizada;
 * sem cache, explica que não há cópia local para exibir.
 */
export function investmentSyncErrorMessage(
  error: unknown,
  options: { hasCachedData: boolean; cachedAt?: number | null }
): string {
  const kind = classifyInvestmentSyncError(error);
  if (options.hasCachedData) {
    const when = formatSavedAt(options.cachedAt);
    if (kind === 'quota') {
      return `Cota de leituras do Firestore atingida. Exibindo seus investimentos salvos neste aparelho${when}; eles podem estar desatualizados até a cota resetar.`;
    }
    if (kind === 'offline') {
      return `Sem conexão com o Firestore agora. Exibindo seus investimentos salvos neste aparelho${when}; eles podem estar desatualizados.`;
    }
    if (kind === 'index') {
      return `Índice de sincronização ainda não publicado no Firestore. Exibindo seus investimentos salvos neste aparelho${when}; a sincronização completa temporária pode demorar.`;
    }
    return `Não foi possível sincronizar agora. Exibindo seus investimentos salvos neste aparelho${when}; eles podem estar desatualizados.`;
  }
  if (kind === 'quota') {
    return 'Cota de leituras do Firestore atingida e ainda não há cópia dos investimentos salva neste aparelho. Tente novamente após o reset da cota.';
  }
  if (kind === 'index') {
    return 'Índice de sincronização ainda não publicado no Firestore e ainda não há cópia dos investimentos salva neste aparelho.';
  }
  return 'Não foi possível carregar seus investimentos agora. Tente novamente em instantes.';
}

// ---------------------------------------------------------------------------
// Simulação de leituras cobradas (modelo de billing do Firestore)
// ---------------------------------------------------------------------------

export interface ListenerReadSimulationInput {
  assetCount: number;
  operationCount: number;
  /** Quantas vezes a tela de investimentos é aberta no período. */
  opens: number;
  /**
   * Documentos adicionados/alterados/excluídos (tombstone) entre uma
   * abertura e outra (média, somando as duas coleções).
   */
  changedPerOpen?: number;
  /**
   * Aberturas separadas por mais de 30 minutos de desconexão (o caso
   * típico). Pela regra de billing, listener com persistência
   * desconectado por >30 min é cobrado como query nova sobre todo o
   * conjunto de resultados — é por isso que o cache persistente
   * sozinho NÃO economiza entre aberturas espaçadas, e a query de
   * watermark sim (o conjunto dela é só o que mudou).
   */
  disconnectOver30Min?: boolean;
  /** Reconciliações completas no período além da primeira abertura. */
  fullReconciliations?: number;
}

export interface ListenerReadSimulation {
  docsPerOpen: number;
  /** Query da coleção inteira a cada abertura (sem watermark). */
  readsFullQueryEveryOpen: number;
  /**
   * Só cache persistente (IndexedDB), query inteira: economiza apenas
   * se a reconexão for dentro de 30 minutos; acima disso, cobra tudo.
   */
  readsPersistentCacheOnly: number;
  /**
   * Watermark: 1ª abertura completa; seguintes cobram os alterados
   * (+ mínimo de 1 leitura por query vazia, 2 queries) e as
   * reconciliações completas do período.
   */
  readsWithWatermark: number;
  savedReadsVsFull: number;
  savedPctVsFull: number;
}

/**
 * Estima leituras cobradas pelos dois listeners no modelo de billing
 * do Firestore. É simulação, não medição: depende de o cache local
 * sobreviver (limpeza do navegador, troca de aparelho = abertura
 * completa de novo), de outros listeners do app e de escritas sem
 * `updatedAt` de clientes antigos (corrigidas na reconciliação).
 * A hidratação via localStorage não entra na conta — economiza tempo
 * de tela, não leitura. Queries com um único campo de intervalo não
 * pagam entradas de índice à parte.
 */
export function simulateInvestmentListenerReads(
  input: ListenerReadSimulationInput
): ListenerReadSimulation {
  const docsPerOpen =
    Math.max(0, Math.floor(input.assetCount)) + Math.max(0, Math.floor(input.operationCount));
  const opens = Math.max(0, Math.floor(input.opens));
  const changedPerOpen = Math.min(
    docsPerOpen,
    Math.max(0, Math.floor(input.changedPerOpen ?? 0))
  );
  const over30 = input.disconnectOver30Min ?? true;
  const fullReconciliations = Math.min(
    Math.max(0, opens - 1),
    Math.max(0, Math.floor(input.fullReconciliations ?? 0))
  );
  // Por abertura incremental: alterados + 1 da query que vier vazia
  // (mínimo de 1 leitura por query; são 2 queries).
  const incrementalPerOpen = Math.max(2, changedPerOpen + 1);

  const readsFullQueryEveryOpen = docsPerOpen * opens;
  const readsPersistentCacheOnly =
    opens === 0
      ? 0
      : over30
        ? readsFullQueryEveryOpen
        : docsPerOpen + changedPerOpen * (opens - 1);
  const readsWithWatermark =
    opens === 0
      ? 0
      : docsPerOpen +
        fullReconciliations * docsPerOpen +
        incrementalPerOpen * (opens - 1 - fullReconciliations);
  const savedReadsVsFull = readsFullQueryEveryOpen - readsWithWatermark;
  return {
    docsPerOpen,
    readsFullQueryEveryOpen,
    readsPersistentCacheOnly,
    readsWithWatermark,
    savedReadsVsFull,
    savedPctVsFull:
      readsFullQueryEveryOpen > 0 ? (savedReadsVsFull / readsFullQueryEveryOpen) * 100 : 0,
  };
}
